import React, { useEffect, useRef, forwardRef, useImperativeHandle, useCallback, useMemo } from 'react';
import { CrosshairMode } from 'lightweight-charts';
import { safeCreateChart } from '../../utils/safeChart';
import { Eye, EyeOff, X } from 'lucide-react';
import { calculateById } from '../../utils/indicatorEngine';
import { syncIndicatorSeriesData } from '../../utils/indicatorSeriesSync';
import useStore from '../../store/useStore';
import { getChartBaseOptions, getThemeTokens } from '../../utils/theme';
import { loadChartSettings, subscribeChartSettings, applyPaneChartOptions } from '../../utils/chartSettings';
import { findChartPointAtTime, PRICE_AXIS_WIDTH, sanitizeSeriesData } from '../../utils/chartHelpers';

/**
 * OscillatorPane — Universal Sub-Pane for All Oscillator Types
 * Synchronized with the main price chart via visible logical range and crosshair.
 *
 * Values are either read directly from server-computed candle fields
 * (`definition.field` / `signalField`), or computed client-side via the modular
 * engine (`definition.engineId` + `definition.params`).
 *
 * Supported oscType values:
 *   rsi | macd | stoch | stoch_rsi | cci | williams_r | mfi | obv | adx | atr |
 *   elder_ray | cmf | roc | momentum | trix | hist_vol | std_dev | bb_width |
 *   choppiness | rel_volume | volume_delta | cvd
 */

const OSC_CONFIG = {
  rsi:          { label: 'RSI (14)',         color: '#A855F7', hasSignal: false, hasBands: [70, 30], bandColors: ['rgba(239,83,80,0.5)','rgba(16,185,129,0.5)'], zeroLine: false },
  macd:         { label: 'MACD (12,26,9)',   color: '#06B6D4', hasSignal: true,  hasBands: null,     zeroLine: true  },
  stoch:        { label: 'Stoch (14,3)',     color: '#3B82F6', hasSignal: true,  hasBands: [80, 20], bandColors: ['rgba(239,83,80,0.5)','rgba(16,185,129,0.5)'], zeroLine: false },
  stoch_rsi:    { label: 'StochRSI',         color: '#60A5FA', hasSignal: true,  hasBands: [80, 20], bandColors: ['rgba(239,83,80,0.4)','rgba(16,185,129,0.4)'], zeroLine: false },
  cci:          { label: 'CCI (20)',         color: '#F97316', hasSignal: false, hasBands: [100,-100], bandColors: ['rgba(239,83,80,0.5)','rgba(16,185,129,0.5)'], zeroLine: true  },
  williams_r:   { label: 'Williams %R',      color: '#EC4899', hasSignal: false, hasBands: [-20,-80], bandColors: ['rgba(239,83,80,0.5)','rgba(16,185,129,0.5)'], zeroLine: false },
  mfi:          { label: 'MFI (14)',         color: '#06B6D4', hasSignal: false, hasBands: [80, 20], bandColors: ['rgba(239,83,80,0.5)','rgba(16,185,129,0.5)'], zeroLine: false },
  obv:          { label: 'OBV',              color: '#10B981', hasSignal: false, hasBands: null,     zeroLine: true  },
  adx:          { label: 'ADX (14)',         color: '#FBBF24', hasSignal: true,  hasBands: [[25,'rgba(251,191,36,0.3)']], zeroLine: false },
  atr:          { label: 'ATR (14)',         color: '#FB923C', hasSignal: false, hasBands: null,     zeroLine: false },
  elder_ray:    { label: 'Elder Ray',        color: '#34D399', hasSignal: true,  hasBands: null,     zeroLine: true  },
  cmf:          { label: 'CMF (20)',         color: '#38BDF8', hasSignal: false, hasBands: null,     zeroLine: true  },
  roc:          { label: 'ROC (10)',         color: '#14B8A6', hasSignal: false, hasBands: null,     zeroLine: true  },
  momentum:     { label: 'Momentum (10)',    color: '#F59E0B', hasSignal: false, hasBands: null,     zeroLine: true  },
  trix:         { label: 'TRIX (15)',        color: '#C084FC', hasSignal: false, hasBands: null,     zeroLine: true  },
  hist_vol:     { label: 'Hist Vol %',       color: '#38BDF8', hasSignal: false, hasBands: null,     zeroLine: false },
  std_dev:      { label: 'StdDev (20)',      color: '#94A3B8', hasSignal: false, hasBands: null,     zeroLine: false },
  bb_width:     { label: 'BB Width %',       color: '#818CF8', hasSignal: false, hasBands: null,     zeroLine: false },
  choppiness:   { label: 'Choppiness (14)',  color: '#F472B6', hasSignal: false, hasBands: [61.8, 38.2], bandColors: ['rgba(239,83,80,0.5)','rgba(16,185,129,0.5)'], zeroLine: false },
  rel_volume:   { label: 'Rel Volume (20)',  color: '#34D399', hasSignal: false, hasBands: [[1,'rgba(255,255,255,0.3)']], zeroLine: false },
  volume_delta: { label: 'Vol Delta (est)',  color: '#F87171', hasSignal: false, hasBands: null,     zeroLine: true  },
  cvd:          { label: 'CVD (est)',        color: '#E879F9', hasSignal: false, hasBands: null,     zeroLine: true  },
};

const fmt = (v, d = 2) => (v != null && !isNaN(Number(v))) ? Number(v).toFixed(d) : '—';

function arr(points) {
  if (!points) return [];
  if (Array.isArray(points)) return points;
  if (Array.isArray(points.main)) return points.main;
  return [];
}

function fieldPoints(candles, field) {
  if (!field) return [];
  return sanitizeSeriesData(candles
    .filter((c) => c[field] != null && !isNaN(Number(c[field])))
    .map((c) => ({ time: c.time, value: Number(c[field]) })));
}

function sanitizePts(points) {
  return sanitizeSeriesData(Array.isArray(points) ? points : []);
}

function alignToCandles(candles, pts) {
  if (!Array.isArray(candles) || !candles.length) return [];
  const byTime = new Map();
  if (Array.isArray(pts)) {
    for (const p of pts) {
      if (p && p.time != null && p.value != null && Number.isFinite(Number(p.value))) {
        byTime.set(p.time, Number(p.value));
      }
    }
  }
  if (byTime.size === 0) return [];
  return candles.map((c) => {
    const val = byTime.get(c.time);
    return val !== undefined ? { time: c.time, value: val } : { time: c.time };
  });
}

function alignResult(candles, result) {
  return {
    main: alignToCandles(candles, result.main),
    signal: result.signal ? alignToCandles(candles, result.signal) : undefined,
    signal2: result.signal2 ? alignToCandles(candles, result.signal2) : undefined,
    hist: result.hist ? alignToCandles(candles, result.hist) : undefined,
  };
}

function mapColorBars(points, colorFn) {
  if (!Array.isArray(points)) return [];
  return points.map((p) => (
    p && p.value != null && Number.isFinite(Number(p.value))
      ? { time: p.time, value: Number(p.value), color: colorFn(Number(p.value)) }
      : { time: p.time }
  ));
}

/**
 * Resolve the full series data for an oscillator. Returns
 * { main, signal, signal2, hist } aligned 1:1 to `candles` via whitespace items.
 */
function resolveSeries(oscType, definition, candles) {
  if (!candles?.length) return { main: [], signal: [], signal2: [], hist: [] };

  const def = definition || {};
  const engineId = def.engineId;

  let engine = null;
  if (engineId) {
    const res = calculateById(engineId, candles, def.params || {});
    if (res.valid && res.points) engine = res.points;
  }

  switch (oscType) {
    case 'macd': {
      if (engine) {
        return alignResult(candles, {
          main: sanitizePts(arr(engine.macd)),
          signal: sanitizePts(arr(engine.signal)),
          hist: sanitizePts(arr(engine.histogram || engine.hist)),
        });
      }
      return alignResult(candles, {
        main: fieldPoints(candles, def.field || 'macd'),
        signal: fieldPoints(candles, def.signalField || 'macd_signal'),
        hist: fieldPoints(candles, def.histField || 'macd_hist'),
      });
    }
    case 'stoch':
    case 'stoch_rsi': {
      if (engine && engine.k) {
        return alignResult(candles, { main: sanitizePts(arr(engine.k)), signal: sanitizePts(arr(engine.d)) });
      }
      const kField = oscType === 'stoch' ? (def.field || 'stoch_k') : (def.field || 'stoch_rsi_k');
      const dField = oscType === 'stoch' ? (def.signalField || 'stoch_d') : (def.signalField || 'stoch_rsi_d');
      return alignResult(candles, { main: fieldPoints(candles, kField), signal: fieldPoints(candles, dField) });
    }
    case 'adx': {
      if (engine && engine.adx) {
        return alignResult(candles, {
          main: sanitizePts(arr(engine.adx)),
          signal: sanitizePts(arr(engine.plusDI)),
          signal2: sanitizePts(arr(engine.minusDI)),
        });
      }
      return alignResult(candles, {
        main: fieldPoints(candles, def.field || 'adx'),
        signal: fieldPoints(candles, def.plusDIField || 'plus_di'),
        signal2: fieldPoints(candles, def.minusDIField || 'minus_di'),
      });
    }
    case 'elder_ray': {
      if (engine && (engine.bull || engine.bear)) {
        return alignResult(candles, {
          main: sanitizePts(arr(engine.bull)),
          signal: sanitizePts(arr(engine.bear)),
        });
      }
      return alignResult(candles, {
        main: fieldPoints(candles, def.field || 'elder_bull'),
        signal: fieldPoints(candles, def.signalField || 'elder_bear'),
      });
    }
    case 'cmf': {
      const main = engine ? sanitizePts(arr(engine)) : fieldPoints(candles, def.field || 'cmf');
      return alignResult(candles, { main, hist: main });
    }
    default:
      return alignResult(candles, {
        main: engine ? sanitizePts(arr(engine)) : fieldPoints(candles, def.field || oscType),
      });
  }
}

export default forwardRef(function OscillatorPane({
  oscType = 'rsi',
  definition = null,
  candles = [],
  isHidden = false,
  onToggleHide = () => {},
  onClose = () => {},
  onVisibleRangeChange = () => {},
  onCrosshairMove = () => {},
  getMainVisibleRange = null,
}, ref) {
  const containerRef   = useRef(null);
  const chartRef       = useRef(null);
  const seriesRefs     = useRef({});
  const seriesDataRef  = useRef({ main: [] });
  const syncedHairRef  = useRef(null);
  const isHoveringRef  = useRef(false);
  const candlesRef     = useRef(candles);
  const mainRangeRef   = useRef(getMainVisibleRange);
  mainRangeRef.current = getMainVisibleRange;
  // Fresh panes emit a full-history range on setData — suppress the mount
  // echo so opening an oscillator never resets the main chart zoom.
  const paneMountedAtRef = useRef(Date.now());
  const updatingDataRef = useRef(false);
  const theme = useStore(s => s.theme);
  const tk = getThemeTokens(theme);
  const cfg = OSC_CONFIG[oscType] || OSC_CONFIG.rsi;
  // TradingView Style tab: definition color/width/style overrides win over static config.
  const effColor = definition?.color || cfg.color;
  const effWidth = definition?.lineWidth ?? 1.5;
  const effStyle = definition?.lineStyle ?? 0;

  useEffect(() => {
    try {
      const base = getChartBaseOptions(theme);
      chartRef.current?.applyOptions({
        layout: { background: { type: 'solid', color: 'transparent' }, textColor: base.layout.textColor },
        grid: base.grid,
        rightPriceScale: { borderColor: base.rightPriceScale.borderColor, textColor: base.rightPriceScale.textColor },
        timeScale: { borderColor: base.timeScale.borderColor, textColor: base.timeScale.textColor },
      });
    } catch {}
  }, [theme]);

  // Chart Settings (scale placement / grid / crosshair / axis text) must
  // apply to stacked panes too, otherwise the axis moves without them.
  useEffect(() => subscribeChartSettings((s) => applyPaneChartOptions(chartRef.current, s, theme, Object.values(seriesRefs.current || {}))), [theme]);

  // DOM refs for zero-latency legend updates
  const val1Ref  = useRef(null);
  const val2Ref  = useRef(null);
  const val3Ref  = useRef(null);

  useEffect(() => { candlesRef.current = candles; }, [candles]);

  const updateLegend = useCallback((candle) => {
    if (!candle) return;
    const sd = seriesDataRef.current || {};
    const seriesAt = (list) => findChartPointAtTime(list, candle.time)?.value;
    const valOf = (field, list) => list?.length ? seriesAt(list) : candle[field];

    if (oscType === 'rsi' || oscType === 'mfi') {
      const v = valOf(oscType, sd.main);
      if (val1Ref.current) {
        val1Ref.current.textContent = fmt(v);
        const n = Number(v);
        val1Ref.current.style.color = n >= 70 ? '#EF5350' : n <= 30 ? '#10B981' : cfg.color;
      }
    } else if (oscType === 'macd') {
      const macdV = valOf('macd', sd.main);
      const sigV = valOf('macd_signal', sd.signal);
      const histV = valOf('macd_hist', sd.hist);
      if (val1Ref.current) val1Ref.current.textContent = fmt(macdV);
      if (val2Ref.current) val2Ref.current.textContent = fmt(sigV);
      if (val3Ref.current) {
        const h = Number(histV);
        val3Ref.current.textContent = histV != null ? `${h >= 0 ? '+' : ''}${fmt(histV)}` : '—';
        val3Ref.current.style.color = h >= 0 ? '#26A69A' : '#EF5350';
      }
    } else if (oscType === 'stoch' || oscType === 'stoch_rsi') {
      const kField = oscType === 'stoch' ? 'stoch_k' : 'stoch_rsi_k';
      const dField = oscType === 'stoch' ? 'stoch_d' : 'stoch_rsi_d';
      if (val1Ref.current) val1Ref.current.textContent = fmt(valOf(kField, sd.main));
      if (val2Ref.current) val2Ref.current.textContent = fmt(valOf(dField, sd.signal));
    } else if (oscType === 'cci') {
      const v = valOf('cci', sd.main);
      if (val1Ref.current) {
        val1Ref.current.textContent = fmt(v);
        val1Ref.current.style.color = Number(v) >= 100 ? '#EF5350' : Number(v) <= -100 ? '#10B981' : cfg.color;
      }
    } else if (oscType === 'williams_r') {
      const v = valOf('williams_r', sd.main);
      if (val1Ref.current) {
        val1Ref.current.textContent = fmt(v);
        val1Ref.current.style.color = Number(v) >= -20 ? '#EF5350' : Number(v) <= -80 ? '#10B981' : cfg.color;
      }
    } else if (oscType === 'obv') {
      if (val1Ref.current) {
        const v = Number(valOf('obv', sd.main));
        val1Ref.current.textContent = !isFinite(v) ? '—' : Math.abs(v) >= 1e6 ? `${(v/1e6).toFixed(1)}M` : Math.abs(v) >= 1e3 ? `${(v/1e3).toFixed(0)}K` : fmt(v, 0);
      }
    } else if (oscType === 'adx') {
      if (val1Ref.current) val1Ref.current.textContent = fmt(valOf('adx', sd.main));
      if (val2Ref.current) val2Ref.current.textContent = fmt(valOf('plus_di', sd.signal));
      if (val3Ref.current) val3Ref.current.textContent = fmt(valOf('minus_di', sd.signal2));
    } else if (oscType === 'atr') {
      if (val1Ref.current) val1Ref.current.textContent = fmt(valOf('atr', sd.main));
    } else if (oscType === 'elder_ray') {
      if (val1Ref.current) val1Ref.current.textContent = fmt(valOf('elder_bull', sd.main));
      if (val2Ref.current) val2Ref.current.textContent = fmt(valOf('elder_bear', sd.signal));
    } else if (oscType === 'cmf') {
      const v = valOf('cmf', sd.main);
      if (val1Ref.current) {
        val1Ref.current.textContent = fmt(v, 4);
        val1Ref.current.style.color = Number(v) >= 0 ? '#10B981' : '#EF5350';
      }
    } else {
      if (val1Ref.current) val1Ref.current.textContent = fmt(seriesAt(sd.main));
    }
  }, [oscType, cfg.color, definition]);

  const resetLegendToLatest = useCallback(() => {
    const latest = candlesRef.current.length > 0 ? candlesRef.current[candlesRef.current.length - 1] : null;
    if (latest) updateLegend(latest);
    else for (const ref of [val1Ref, val2Ref, val3Ref]) {
      if (ref.current) ref.current.textContent = '—';
    }
  }, [updateLegend]);

  useImperativeHandle(ref, () => ({
    setVisibleLogicalRange: (range) => {
      if (chartRef.current && !chartRef.current.__isDisposed && range) {
        try { chartRef.current.timeScale().setVisibleLogicalRange(range); } catch {}
      }
    },
    setSyncedCrosshair: ({ x, time, source }) => {
      if (source === oscType) return;
      if (x != null && x > 0) {
        if (syncedHairRef.current) { syncedHairRef.current.style.left = `${x}px`; syncedHairRef.current.style.display = 'block'; }
        isHoveringRef.current = true;
        if (time && candlesRef.current.length > 0) {
          const matched = findChartPointAtTime(candlesRef.current, time);
          if (matched) updateLegend(matched);
        }
      } else {
        if (syncedHairRef.current) syncedHairRef.current.style.display = 'none';
        isHoveringRef.current = false;
        resetLegendToLatest();
      }
    },
    getChart: () => (chartRef.current && !chartRef.current.__isDisposed ? chartRef.current : null),
  }), [oscType, updateLegend, resetLegendToLatest]);

  // Chart creation
  useEffect(() => {
    if (!containerRef.current) return;
    let disposed = false;

    const base = getChartBaseOptions(theme);
    const chart = safeCreateChart(containerRef.current, {
      height: 130,
      layout: { background: { type: 'solid', color: 'transparent' }, textColor: base.layout.textColor, fontFamily: "'Trebuchet MS', Roboto, Ubuntu, sans-serif", fontSize: 10 },
      grid: base.grid,
      rightPriceScale: { borderColor: base.rightPriceScale.borderColor, textColor: base.rightPriceScale.textColor, scaleMargins: { top: 0.12, bottom: 0.12 }, autoScale: true, alignLabels: true, minimumWidth: PRICE_AXIS_WIDTH },
      timeScale: { visible: false, borderColor: base.timeScale.borderColor, lockVisibleTimeRangeOnResize: true, rightOffset: 12, barSpacing: 9, minBarSpacing: 0.5, shiftVisibleRangeOnNewBar: false },
      crosshair: { mode: CrosshairMode.Normal, vertLine: { color: '#787B86', width: 1, style: 2, labelBackgroundColor: theme === 'light' ? '#787B86' : '#363C4E' }, horzLine: { color: '#787B86', width: 1, style: 2, labelBackgroundColor: theme === 'light' ? '#787B86' : '#363C4E' } },
      handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
      handleScale: { mouseWheel: true, pinch: true, axisPressedMouseMove: true, axisDoubleClickReset: true },
      kineticScroll: { touch: true, mouse: true },
    });
    chartRef.current = chart;

    const refs = {};

    // Main line or histogram series
    if (oscType === 'elder_ray') {
      refs.main = chart.addHistogramSeries({ color: 'rgba(16,185,129,0.75)', title: 'Bull Power', priceFormat: { type: 'price', precision: 2, minMove: 0.05 } });
      refs.signal = chart.addHistogramSeries({ color: 'rgba(239,83,80,0.75)', title: 'Bear Power', priceFormat: { type: 'price', precision: 2, minMove: 0.05 } });
    } else {
      const precision = oscType === 'obv' || oscType === 'cvd' || oscType === 'volume_delta' ? 0 : oscType === 'cmf' || oscType === 'trix' ? 4 : oscType === 'roc' || oscType === 'momentum' ? 2 : 1;
      const minMove = precision === 0 ? 1 : precision === 4 ? 0.0001 : 0.1;
      refs.main = chart.addLineSeries({ color: effColor, lineWidth: effWidth, lineStyle: effStyle, priceFormat: { type: 'price', precision, minMove } });
    }

    // Add reference bands
    if (cfg.hasBands) {
      cfg.hasBands.forEach((lvl, idx) => {
        const price = Array.isArray(lvl) ? lvl[0] : lvl;
        const color = Array.isArray(lvl) ? lvl[1] : (cfg.bandColors ? cfg.bandColors[idx] : 'rgba(255,255,255,0.15)');
        refs.main.createPriceLine({ price, color, lineWidth: 1, lineStyle: 2, axisLabelVisible: true });
      });
    }

    // Zero line
    if (cfg.zeroLine) {
      refs.main.createPriceLine({ price: 0, color: 'rgba(255,255,255,0.25)', lineWidth: 1, lineStyle: 1, axisLabelVisible: false });
    }

    // Signal line (stoch D, MACD signal, ADX DI+)
    if (cfg.hasSignal && oscType !== 'elder_ray') {
      if (oscType === 'macd') {
        refs.signal = chart.addLineSeries({ color: '#F97316', lineWidth: 1.5, title: 'Signal' });
        refs.hist = chart.addHistogramSeries({ priceFormat: { type: 'volume' } });
      } else if (oscType === 'adx') {
        refs.signal = chart.addLineSeries({ color: '#10B981', lineWidth: 1, title: '+DI' });
        refs.signal2 = chart.addLineSeries({ color: '#EF5350', lineWidth: 1, title: '-DI' });
      } else {
        refs.signal = chart.addLineSeries({ color: '#F97316', lineWidth: 1, lineStyle: 2, title: 'Signal' });
      }
    }

    // CMF histogram
    if (oscType === 'cmf') {
      refs.hist = chart.addHistogramSeries({ priceFormat: { type: 'price', precision: 4, minMove: 0.0001 } });
    }

    // Volume delta histogram overlaid (single histogram for delta)
    if (oscType === 'volume_delta') {
      refs.main = chart.addHistogramSeries({ priceFormat: { type: 'price', precision: 0, minMove: 1 } });
    }

    seriesRefs.current = refs;
    applyPaneChartOptions(chart, loadChartSettings(), theme, Object.values(refs));

    chart.timeScale().subscribeVisibleLogicalRangeChange((range) => {
      if (!range || updatingDataRef.current) return;
      try { if (containerRef.current && containerRef.current.clientWidth <= 0) return; } catch {}
      if (Date.now() - paneMountedAtRef.current < 500) return;
      onVisibleRangeChange(range, oscType);
    });
    chart.subscribeCrosshairMove((param) => {
      if (!param.point || !param.time) {
        isHoveringRef.current = false;
        if (syncedHairRef.current) syncedHairRef.current.style.display = 'none';
        resetLegendToLatest();
        onCrosshairMove({ x: null, time: null, source: oscType });
        return;
      }
      isHoveringRef.current = true;
      onCrosshairMove({ x: param.point.x, time: param.time, source: oscType });
      const matched = findChartPointAtTime(candlesRef.current, param.time);
      if (matched) updateLegend(matched);
    });

    const ro = new ResizeObserver((entries) => {
      if (disposed) return;
      for (const e of entries) {
        if (e.contentRect.width > 0) { try { chart.applyOptions({ width: e.contentRect.width }); } catch {} }
      }
    });
    ro.observe(containerRef.current);

    return () => { disposed = true; ro.disconnect(); try { chart.remove(); } catch {} chartRef.current = null; seriesRefs.current = {}; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [oscType]);

  // Data update
  const seriesData = useMemo(() => resolveSeries(oscType, definition, candles), [oscType, definition, candles]);

  useEffect(() => {
    if (!chartRef.current || chartRef.current.__isDisposed) return;
    let frame;
    const refs = seriesRefs.current;
    const { main, signal, signal2, hist } = seriesData;
    seriesDataRef.current = { main, signal, signal2, hist };

    updatingDataRef.current = true;
    try {
      const set = (series, data) => { if (series) { try { syncIndicatorSeriesData(series, data); } catch {} } };

      if (oscType === 'elder_ray') {
        set(refs.main, mapColorBars(main, () => 'rgba(16,185,129,0.7)'));
        set(refs.signal, mapColorBars(signal, () => 'rgba(239,83,80,0.7)'));
      } else if (oscType === 'macd') {
        set(refs.main, main);
        set(refs.signal, signal);
        if (refs.hist) {
          set(refs.hist, mapColorBars(hist, (v) => (v >= 0 ? 'rgba(38,166,154,0.7)' : 'rgba(239,83,80,0.7)')));
        }
      } else if (oscType === 'cmf') {
        set(refs.main, main);
        if (refs.hist) {
          set(refs.hist, mapColorBars(hist, (v) => (v >= 0 ? 'rgba(16,185,129,0.55)' : 'rgba(239,83,80,0.55)')));
        }
      } else if (oscType === 'volume_delta') {
        set(refs.main, mapColorBars(main, (v) => (v >= 0 ? 'rgba(16,185,129,0.7)' : 'rgba(239,83,80,0.7)')));
      } else if (oscType === 'cvd') {
        set(refs.main, main);
      } else if (oscType === 'adx') {
        set(refs.main, main);
        set(refs.signal, signal);
        set(refs.signal2, signal2);
      } else {
        set(refs.main, main);
        set(refs.signal, signal);
      }

      // Visibility + live style (TradingView Style tab)
      Object.values(refs).forEach(s => { try { s?.applyOptions({ visible: !isHidden }); } catch {} });
      try { refs.main?.applyOptions({ color: effColor, lineWidth: effWidth, lineStyle: effStyle }); } catch {}
      resetLegendToLatest();
      const syncRange = mainRangeRef.current?.();
      if (syncRange && chartRef.current && !chartRef.current.__isDisposed) {
        try { chartRef.current.timeScale().setVisibleLogicalRange(syncRange); } catch {}
        frame = requestAnimationFrame(() => {
          updatingDataRef.current = true;
          try {
            const latestRange = mainRangeRef.current?.();
            if (latestRange && chartRef.current && !chartRef.current.__isDisposed) {
              chartRef.current.timeScale().setVisibleLogicalRange(latestRange);
            }
          } catch {} finally { updatingDataRef.current = false; }
        });
      }
    } catch {} finally { updatingDataRef.current = false; }
    return () => { if (frame != null) cancelAnimationFrame(frame); };
  }, [seriesData, oscType, isHidden, effColor, effWidth, effStyle, resetLegendToLatest]);

  // Legend HUD content based on oscType — labels use theme-aware muted tone
  // (hardcoded slate-400 #94A3B8 is unreadable on white in light mode).
  const labelColor = tk.legendMuted;
  const subLabelColor = theme === 'light' ? '#475569' : '#64748B';
  const subLabel = { color: subLabelColor, fontSize: '0.62rem' };
  const renderLegend = () => {
    const dot = <div style={{ width: 7, height: 7, borderRadius: '50%', backgroundColor: cfg.color, flexShrink: 0 }} />;
    const single = (showDot = true) => (
      <>
        {showDot && dot}
        <span style={{ fontWeight: 700, color: labelColor }}>{cfg.label}</span>
        <span ref={val1Ref} style={{ fontWeight: 800, color: cfg.color, minWidth: 40 }}>—</span>
      </>
    );

    if (oscType === 'rsi' || oscType === 'mfi' || oscType === 'atr' || oscType === 'obv' || oscType === 'cci' || oscType === 'williams_r' || oscType === 'cmf') {
      return single();
    }
    if (oscType === 'macd') {
      return <>
        {dot}
        <span style={{ fontWeight: 700, color: labelColor }}>MACD</span>
        <span style={subLabel}>MACD:</span>
        <strong ref={val1Ref} style={{ color: '#06B6D4' }}>—</strong>
        <span style={subLabel}>Sig:</span>
        <strong ref={val2Ref} style={{ color: '#F97316' }}>—</strong>
        <span style={subLabel}>H:</span>
        <strong ref={val3Ref} style={{ color: '#26A69A' }}>—</strong>
      </>;
    }
    if (oscType === 'stoch' || oscType === 'stoch_rsi') {
      return <>
        {dot}
        <span style={{ fontWeight: 700, color: labelColor }}>{cfg.label}</span>
        <span style={subLabel}>%K:</span>
        <strong ref={val1Ref} style={{ color: cfg.color }}>—</strong>
        <span style={subLabel}>%D:</span>
        <strong ref={val2Ref} style={{ color: '#F97316' }}>—</strong>
      </>;
    }
    if (oscType === 'adx') {
      return <>
        {dot}
        <span style={{ fontWeight: 700, color: labelColor }}>ADX</span>
        <span ref={val1Ref} style={{ fontWeight: 800, color: '#FBBF24', minWidth: 28 }}>—</span>
        <span style={{ color: '#10B981', fontSize: '0.62rem' }}>+DI</span>
        <strong ref={val2Ref} style={{ color: '#10B981' }}>—</strong>
        <span style={{ color: '#EF5350', fontSize: '0.62rem' }}>-DI</span>
        <strong ref={val3Ref} style={{ color: '#EF5350' }}>—</strong>
      </>;
    }
    if (oscType === 'elder_ray') {
      return <>
        {dot}
        <span style={{ fontWeight: 700, color: labelColor }}>Elder Ray</span>
        <span style={subLabel}>Bull:</span>
        <strong ref={val1Ref} style={{ color: '#10B981' }}>—</strong>
        <span style={subLabel}>Bear:</span>
        <strong ref={val2Ref} style={{ color: '#EF5350' }}>—</strong>
      </>;
    }
    // Engine-only oscillators (roc, momentum, trix, hist_vol, std_dev, bb_width, choppiness, rel_volume, volume_delta, cvd)
    return single();
  };

  return (
    <div
      style={{ position: 'relative', width: '100%', height: 130, backgroundColor: tk.paneBg, borderTop: `1px solid ${tk.paneBorder}`, flexShrink: 0 }}
      onMouseLeave={() => {
        isHoveringRef.current = false;
        if (syncedHairRef.current) syncedHairRef.current.style.display = 'none';
        resetLegendToLatest();
        onCrosshairMove({ x: null, time: null, source: oscType });
      }}
    >
      {/* Synced hairline */}
      <div ref={syncedHairRef} style={{ position: 'absolute', top: 0, bottom: 0, width: 1, borderLeft: '1px dashed #787B86', pointerEvents: 'none', display: 'none', zIndex: 14 }} />

      {/* Legend HUD — TradingView transparent style */}
      <div style={{ position: 'absolute', top: 4, left: 10, zIndex: 15, display: 'inline-flex', alignItems: 'center', gap: 5, padding: 0, backgroundColor: 'transparent', border: 0, fontSize: 12, fontFamily: "-apple-system, BlinkMacSystemFont, 'Trebuchet MS', Roboto, sans-serif", color: isHidden ? '#787B86' : tk.legendText, opacity: isHidden ? 0.6 : 1 }}>
        {renderLegend()}
        <button onClick={(e) => { e.stopPropagation(); onToggleHide(oscType); }} title={isHidden ? 'Show' : 'Hide'} style={{ background: 'transparent', border: 'none', color: '#787B86', cursor: 'pointer', padding: 2, display: 'flex', alignItems: 'center', borderRadius: 2, marginLeft: 2 }} onMouseEnter={e => e.currentTarget.style.color=tk.legendText} onMouseLeave={e => e.currentTarget.style.color='#787B86'}>
          {isHidden ? <EyeOff size={12} /> : <Eye size={12} />}
        </button>
        <button onClick={(e) => { e.stopPropagation(); onClose(oscType); }} style={{ background: 'transparent', border: 'none', color: '#787B86', cursor: 'pointer', padding: 2, display: 'flex', alignItems: 'center', borderRadius: 2 }} title={`Close ${oscType.toUpperCase()} pane`} onMouseEnter={e => e.currentTarget.style.color='#EF5350'} onMouseLeave={e => e.currentTarget.style.color='#787B86'}>
          <X size={12} />
        </button>
      </div>

      <div ref={containerRef} style={{ width: '100%', height: '100%' }} />
    </div>
  );
});