import React, { useEffect, useRef, useState } from 'react';
import { isCryptoSymbol, getSessionBucketStart } from '../../utils/chartHelpers';

const INTERVAL_SECONDS = {
  '1s': 1,
  '30s': 30,
  '1m': 60,
  '5m': 300,
  '15m': 900,
  '30m': 1800,
  '1h': 3600,
  '4h': 14400,
};

function getSessionState(interval, selectedSymbol, activeCandle) {
  const now = Date.now();
  const crypto = isCryptoSymbol(selectedSymbol);
  if (interval === '1d') {
    if (crypto) {
      const start = Math.floor(now / 86400000) * 86400000;
      return { end: start + 86400000, closed: false };
    }
    const istNow = new Date(now + 5.5 * 3600000);
    const seconds = istNow.getUTCHours() * 3600 + istNow.getUTCMinutes() * 60 + istNow.getUTCSeconds();
    const open = 9 * 3600 + 15 * 60;
    const close = 15 * 3600 + 30 * 60;
    if (istNow.getUTCDay() === 0 || istNow.getUTCDay() === 6 || seconds < open || seconds >= close) {
      return { end: null, closed: true };
    }
    const dayStart = Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate());
    return { end: dayStart - 5.5 * 3600000 + close * 1000, closed: false };
  }

  const duration = INTERVAL_SECONDS[interval] || 60;
  const timestamp = typeof activeCandle?.time === 'number' ? activeCandle.time * 1000 : now;
  const end = timestamp + duration * 1000;
  if (!crypto) {
    const istNow = new Date(now + 5.5 * 3600000);
    const seconds = istNow.getUTCHours() * 3600 + istNow.getUTCMinutes() * 60 + istNow.getUTCSeconds();
    const open = 9 * 3600 + 15 * 60;
    const close = 15 * 3600 + 30 * 60;
    if (istNow.getUTCDay() === 0 || istNow.getUTCDay() === 6 || seconds < open || seconds >= close) {
      return { end: null, closed: true };
    }
  }
  if (end <= now) {
    // Fall back to the live session grid (09:15-anchored for NSE) — NOT the
    // epoch grid, which disagrees with session buckets for 30m/1h/4h.
    const bucketStart = getSessionBucketStart(interval, now, crypto);
    return { end: (bucketStart + duration) * 1000, closed: false };
  }
  return { end, closed: false };
}

function formatRemaining(milliseconds) {
  const seconds = Math.max(0, Math.ceil(milliseconds / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  return hours > 0
    ? `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`
    : `${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`;
}

export default function CandleCountdown({ chartRef, activeCandleRef, selectedSymbol, interval, currentPrice, showPrice, axisSide }) {
  const badgeRef = useRef(null);
  const priceTextRef = useRef(null);
  const showPriceRef = useRef(showPrice);
  showPriceRef.current = showPrice;
  const priceRef = useRef(currentPrice);
  priceRef.current = currentPrice;
  const [label, setLabel] = useState('MARKET CLOSED');
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const updateLabel = () => {
      const { end, closed } = getSessionState(interval, selectedSymbol, activeCandleRef?.current);
      const isClosed = closed || !end;
      setLabel(isClosed ? 'MARKET CLOSED' : formatRemaining(end - Date.now()));
      setVisible(!isClosed);
    };
    updateLabel();
    const timer = window.setInterval(updateLabel, 1000);
    return () => window.clearInterval(timer);
  }, [activeCandleRef, interval, selectedSymbol]);

  useEffect(() => {
    const badge = badgeRef.current;
    if (!visible || !badge?.parentElement) return;
    let paneHeight = badge.parentElement.clientHeight;
    const resize = new ResizeObserver(([entry]) => { paneHeight = entry.contentRect.height; });
    resize.observe(badge.parentElement);
    const badgeHeight = (showPrice ? 2 : 1) * 14 + 6;
    let frame;
    let previous;
    let ownedSeries;
    const restorePriceLabel = () => {
      try { ownedSeries?.applyOptions({ lastValueVisible: showPriceRef.current }); } catch {}
      ownedSeries = null;
    };
    const position = () => {
      const api = chartRef?.current;
      const chart = api?.getChart();
      const series = api?.getCandleSeries();
      const candle = activeCandleRef?.current;
      const price = candle?.close ?? priceRef.current;
      const y = api?.getPriceCoordinate(price);
      if (ownedSeries && ownedSeries !== series) restorePriceLabel();

      const plotHeight = chart ? paneHeight - chart.timeScale().height() : 0;
      if (series && Number.isFinite(y) && y >= 0 && y < plotHeight) {
        if (showPrice && series.options().lastValueVisible) {
          series.applyOptions({ lastValueVisible: false });
          ownedSeries = series;
        }
        const color = candle ? (candle.close >= candle.open ? '#16786f' : '#b9404a') : '#46566c';
        const width = chart.priceScale(axisSide).width();
        const top = Math.max(0, Math.min(y - badgeHeight / 2, plotHeight - badgeHeight));
        if (priceTextRef.current && (previous?.price !== price || previous?.series !== series)) {
          priceTextRef.current.textContent = series.priceFormatter().format(price);
        }
        if (previous?.color !== color) badge.style.backgroundColor = color;
        if (previous?.width !== width) badge.style.width = `${width}px`;
        if (previous?.top !== top) badge.style.top = `${top}px`;
        if (!previous) badge.style.display = 'block';
        previous = { price, series, color, width, top };
      } else if (previous) {
        badge.style.display = 'none';
        previous = null;
        restorePriceLabel();
      }
      frame = requestAnimationFrame(position);
    };
    frame = requestAnimationFrame(position);
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      restorePriceLabel();
    };
  }, [activeCandleRef, chartRef, visible, showPrice, axisSide]);

  if (!visible) return null;
  return (
    <div
      ref={badgeRef}
      style={{
        position: 'absolute', [axisSide]: 0, display: 'none',
        textAlign: 'center', padding: '3px 0', borderRadius: 3,
        color: '#fff', fontSize: 11, lineHeight: '14px',
        fontVariantNumeric: 'tabular-nums', pointerEvents: 'none', zIndex: 18,
      }}
    >
      {showPrice && <div ref={priceTextRef} style={{ fontWeight: 600 }} />}
      {label}
    </div>
  );
}
