import { useState, useEffect, useRef } from 'react';
import useStore from '../store/useStore';
import { getWsUrl } from '../utils/api';
import {
  POPULAR_STOCKS, emitLiveTick, isCryptoSymbol, isGoldSymbol,
  getBinanceSpotStreamSymbol, aggregateOneSecondCandles,
} from '../utils/chartHelpers';

export function useWebSocket(onMessage) {
  const wsRef = useRef(null);
  const [connected, setConnected] = useState(false);
  const onMessageRef = useRef(onMessage);
  const retryDelayRef = useRef(1000);
  const pingIntervalRef = useRef(null);

  const selectedSymbol = useStore((s) => s.selectedSymbol);
  const setWsConnected = useStore((s) => s.setWsConnected);
  const setWsLiveData = useStore((s) => s.setWsLiveData);
  const setLivePrice = useStore((s) => s.setLivePrice);

  useEffect(() => {
    onMessageRef.current = onMessage;
  }, [onMessage]);

  const sendSubscription = (ws, symbol) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      const symList = Array.from(
        new Set([
          symbol?.toUpperCase().trim() || 'XAUUSD',
          ...POPULAR_STOCKS,
        ])
      ).filter(Boolean);
      ws.send(JSON.stringify({ subscribe: symList }));
    } catch {}
  };

  useEffect(() => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN && selectedSymbol) {
      sendSubscription(wsRef.current, selectedSymbol);
    }
  }, [selectedSymbol]);

  useEffect(() => {
    let active = true;
    const url = getWsUrl();

    const connect = () => {
      if (!active) return;
      try {
        const ws = new WebSocket(url);
        wsRef.current = ws;

        ws.onopen = () => {
          if (!active) {
            ws.close();
            return;
          }
          setConnected(true);
          setWsConnected(true);
          retryDelayRef.current = 1000;
          const currentSym = useStore.getState().selectedSymbol || 'XAUUSD';
          sendSubscription(ws, currentSym);

          if (pingIntervalRef.current) clearInterval(pingIntervalRef.current);
          pingIntervalRef.current = setInterval(() => {
            if (ws.readyState === WebSocket.OPEN) {
              try { ws.send(JSON.stringify({ type: 'ping' })); } catch {}
            }
          }, 25000);
        };

        ws.onclose = () => {
          setConnected(false);
          setWsConnected(false);
          if (pingIntervalRef.current) clearInterval(pingIntervalRef.current);
          if (active) {
            const nextDelay = Math.min(retryDelayRef.current * 1.5, 10000);
            retryDelayRef.current = nextDelay;
            setTimeout(connect, nextDelay);
          }
        };

        ws.onerror = () => ws.close();

        ws.onmessage = (e) => {
          if (!active) return;
          try {
            const data = JSON.parse(e.data);
            if (data && data.type !== 'pong' && data.ticker && data.price != null) {
              const isDirectBtc = !isGoldSymbol(data.ticker) && isCryptoSymbol(data.ticker)
                && cryptoWsRef.current && cryptoWsRef.current.readyState === WebSocket.OPEN;
              // Keep BTC header quote updated from Binance when direct stream is active
              if (isDirectBtc && String(data.ticker).toUpperCase() === useStore.getState().selectedSymbol) {
                return;
              }
              setLivePrice(data.ticker, data);
              if (data.is_live) {
                setWsLiveData(true);
              }
              emitLiveTick(data);
              onMessageRef.current?.(data);
            }
          } catch {}
        };
      } catch {
        if (active) {
          setTimeout(connect, retryDelayRef.current);
        }
      }
    };

    connect();

    return () => {
      active = false;
      if (pingIntervalRef.current) clearInterval(pingIntervalRef.current);
      wsRef.current?.close();
      setConnected(false);
      setWsConnected(false);
    };
  }, [setWsConnected, setWsLiveData, setLivePrice]);

  // Direct sub-second Binance stream for BTC
  const cryptoWsRef = useRef(null);
  const selectedInterval = useStore((s) => s.selectedInterval || '1m');

  useEffect(() => {
    const s = (selectedSymbol || '').toUpperCase().trim();
    const spotStreamSymbol = getBinanceSpotStreamSymbol(s);
    const isBtcStream = isCryptoSymbol(s) && !!spotStreamSymbol;

    if (!isBtcStream) {
      if (cryptoWsRef.current) {
        try { cryptoWsRef.current.close(); } catch {}
        cryptoWsRef.current = null;
      }
      return;
    }

    let active = true;
    let ws = null;
    let reconnectTimer = null;

    const binanceKlineMap = {
      '1s': '1s', '30s': '1s', '1m': '1m', '5m': '5m',
      '15m': '15m', '30m': '30m', '1h': '1h', '4h': '4h', '1d': '1d',
    };
    const bInterval = binanceKlineMap[selectedInterval] || '1m';
    let active30sBucket = null;
    let oneSecondBars = [];

    let latest24h = { open: null, high: null, low: null, prevClose: null, changePct: 0.0, vol: 0 };

    const streams = `${spotStreamSymbol}@ticker/${spotStreamSymbol}@kline_${bInterval}`;
    const cryptoWsUrls = [
      `wss://stream.binance.com:9443/stream?streams=${streams}`,
      `wss://stream.binance.com:443/stream?streams=${streams}`,
      `wss://data-stream.binance.vision/stream?streams=${streams}`,
    ];
    let urlIdx = 0;
    let backoffMs = 2000;
    const BACKOFF_MAX = 30000;

    const connectCryptoWs = () => {
      if (!active) return;
      try {
        const streamUrl = cryptoWsUrls[urlIdx % cryptoWsUrls.length];
        let didOpen = false;
        let gotMessage = false;
        ws = new WebSocket(streamUrl);
        cryptoWsRef.current = ws;

        ws.onopen = () => { didOpen = true; };

        ws.onmessage = (e) => {
          if (!active) return;
          if (!gotMessage) { gotMessage = true; backoffMs = 2000; }
          try {
            const msg = JSON.parse(e.data);
            const stream = msg.stream || '';
            const data = msg.data;
            if (!data) return;

            if (stream.includes('@ticker')) {
              const ltp = parseFloat(data.c);
              const dayOpen = parseFloat(data.o);
              const dayHigh = parseFloat(data.h);
              const dayLow = parseFloat(data.l);
              const prevClose = parseFloat(data.x || data.o);
              const changePct = parseFloat(data.P);
              const vol = parseFloat(data.v);

              latest24h = {
                open: !isNaN(dayOpen) ? dayOpen : ltp,
                high: !isNaN(dayHigh) ? dayHigh : ltp,
                low: !isNaN(dayLow) ? dayLow : ltp,
                prevClose: !isNaN(prevClose) ? prevClose : ltp,
                changePct: !isNaN(changePct) ? changePct : 0.0,
                vol: !isNaN(vol) ? vol : 0,
              };

              if (!isNaN(ltp) && ltp > 0) {
                const existingCandle = useStore.getState().livePrices?.BTC?.liveCandle;
                const tickVolume = existingCandle?.volume != null ? existingCandle.volume : latest24h.vol;
                const tickPayload = {
                  ticker: 'BTC',
                  price: ltp,
                  open: latest24h.open,
                  high: latest24h.high,
                  low: latest24h.low,
                  close: latest24h.prevClose,
                  change_pct: latest24h.changePct,
                  volume: tickVolume,
                  is_live: true,
                };
                setLivePrice('BTC', tickPayload);
                setWsLiveData(true);
                emitLiveTick(tickPayload);
                onMessageRef.current?.(tickPayload);
              }
            } else if (stream.includes('@kline')) {
              const k = data.k;
              if (k) {
                const openTimeMs = k.t;
                const isIntraday = selectedInterval !== '1d';
                const chartTime = isIntraday
                  ? Math.floor(openTimeMs / 1000)
                  : new Date(Number(openTimeMs) + 5.5 * 3600 * 1000).toISOString().substring(0, 10);

                const cClose = parseFloat(k.c);
                const cOpen = parseFloat(k.o);
                const cHigh = parseFloat(k.h);
                const cLow = parseFloat(k.l);
                const cVol = parseFloat(k.v);

                if (!isNaN(cClose) && cClose > 0) {
                  let liveCandle = {
                    time: chartTime,
                    open: !isNaN(cOpen) ? cOpen : cClose,
                    high: !isNaN(cHigh) ? cHigh : cClose,
                    low: !isNaN(cLow) ? cLow : cClose,
                    close: cClose,
                    volume: !isNaN(cVol) ? cVol : 0,
                    isClosed: Boolean(k.x),
                  };

                  if (selectedInterval === '30s') {
                    const secondBarTime = Math.floor(Number(openTimeMs) / 1000);
                    const bucket = Math.floor(secondBarTime / 30) * 30;
                    if (bucket !== active30sBucket) {
                      active30sBucket = bucket;
                      oneSecondBars = [];
                    }
                    const secondBar = { ...liveCandle, time: secondBarTime };
                    const existingIndex = oneSecondBars.findIndex((bar) => bar.time === secondBarTime);
                    if (existingIndex >= 0) oneSecondBars[existingIndex] = secondBar;
                    else oneSecondBars.push(secondBar);
                    liveCandle = aggregateOneSecondCandles(oneSecondBars, bucket);
                    if (!liveCandle) return;
                  }

                  const tickPayload = {
                    ticker: 'BTC',
                    price: cClose,
                    open: latest24h.open || cOpen,
                    high: Math.max(latest24h.high || cHigh, cHigh),
                    low: Math.min(latest24h.low || cLow, cLow),
                    close: latest24h.prevClose || cOpen,
                    change_pct: latest24h.changePct,
                    volume: latest24h.vol || cVol,
                    is_live: true,
                    liveCandle,
                  };

                  setLivePrice('BTC', tickPayload);
                  setWsLiveData(true);
                  emitLiveTick(tickPayload);
                  onMessageRef.current?.(tickPayload);
                }
              }
            }
          } catch {}
        };

        ws.onerror = () => {
          try { ws.close(); } catch {}
        };

        ws.onclose = () => {
          if (active) {
            if (!didOpen) urlIdx += 1;
            const wait = Math.min(backoffMs + Math.random() * 1000, BACKOFF_MAX);
            backoffMs = Math.min(backoffMs * 1.6, BACKOFF_MAX);
            reconnectTimer = setTimeout(connectCryptoWs, wait);
          }
        };
      } catch {}
    };

    connectCryptoWs();

    return () => {
      active = false;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (ws) {
        try { ws.close(); } catch {}
      }
      cryptoWsRef.current = null;
    };
  }, [selectedSymbol, selectedInterval, setLivePrice, setWsLiveData]);

  return connected;
}
