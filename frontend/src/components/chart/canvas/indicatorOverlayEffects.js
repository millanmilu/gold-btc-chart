import { updateIndicatorTail } from '../../../utils/indicatorSeriesSync';
import { renderOverlayIndicator, renderSmcIndicator } from './overlaySeriesRenderers';

export function updateIndicatorOverlays({
  chartInstanceRef,
  indicatorSeriesRef,
  smcSeriesRef,
  engineValueRef,
  resetLegendRef,
  settingsRef,
  syncScalePlacement,
  hiddenIndicators,
  overlayIndicators,
  smcIndicators,
  candles,
}) {
  const chart = chartInstanceRef.current;
  if (!chart || chart.__isDisposed) return;
  const hasData = Boolean(candles?.length);

  const currentSeriesMap = indicatorSeriesRef.current;

  const renderedIds = new Set(hasData ? overlayIndicators.map((def) => def.id) : []);

  // 1. Remove inactive, interval-disabled or stale series
  Object.keys(currentSeriesMap).forEach((id) => {
    if (!renderedIds.has(id)) {
      const item = currentSeriesMap[id];
      if (Array.isArray(item)) {
        item.forEach((s) => { try { chart.removeSeries(s); } catch {} });
      } else if (item) {
        try { chart.removeSeries(item); } catch {}
      }
      delete currentSeriesMap[id];
      if (engineValueRef?.current) delete engineValueRef.current[id];
    }
  });

  // Remove SMC overlays that are no longer active
  const renderedSmcIds = new Set(hasData ? smcIndicators.map((def) => def.id) : []);
  Object.keys(smcSeriesRef.current).forEach((id) => {
    if (!renderedSmcIds.has(id)) {
      const group = smcSeriesRef.current[id];
      (group?.lineSeries || []).forEach((s) => { try { chart.removeSeries(s); } catch {} });
      delete smcSeriesRef.current[id];
    }
  });

  if (!hasData) return;

  // 2. Render active overlay indicators (Moving Averages, Bands, Levels, Supertrend, PSAR, Ichimoku)
  overlayIndicators.forEach((def) => {
    renderOverlayIndicator(chart, def, candles, currentSeriesMap, hiddenIndicators, engineValueRef);
  });

  // 3. Render Market Structure / SMC overlays
  smcIndicators.forEach((def) => {
    renderSmcIndicator(chart, def, candles, smcSeriesRef, hiddenIndicators);
  });

  resetLegendRef.current();
  syncScalePlacement(settingsRef.current);
}

export function updateLiveOverlayIndicators(candle, seriesMap, snapshots, hiddenIndicators) {
  for (const [id, snapshot] of Object.entries(snapshots)) {
    const state = snapshot.liveSma;
    const series = seriesMap[id];
    if (!state || state.time !== candle.time || !series || hiddenIndicators.includes(id)) continue;
    const value = Number(((state.total + Number(candle.close)) / state.period).toFixed(2));
    if (!Number.isFinite(value) || value === snapshot.latest) continue;
    try {
      updateIndicatorTail(series, { time: candle.time, value });
      snapshot.byTime.set(candle.time, value);
      snapshot.latest = value;
    } catch {}
  }
}
