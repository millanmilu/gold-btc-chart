import { isValidChartTime, sanitizeCandles, sanitizeSeriesData } from '../../../utils/chartHelpers.js';
import { resolvePrecision } from '../../../utils/chartSettings.js';
import { decimalsForPrice } from './chartFormat.js';

export function syncCandlesData({
  candles,
  scope,
  activeCandleRef,
  isCrypto,
  isGold = false,
  syncSeriesPrecision,
  candleSeriesRef,
  chartInstanceRef,
  candlesRef,
  candlesMetaRef,
  settingsRef,
  chartTypeRef,
  resetLegendRef,
}) {
    const series = candleSeriesRef.current;
    if (!series) return;
    const clear = () => {
      if (candlesRef.current.length) series.setData([]);
      candlesRef.current = [];
      candlesMetaRef.current = { scope, firstTime: null, lastTime: null, length: 0 };
    };
    if (!Array.isArray(candles) || candles.length === 0) {
      clear();
      return;
    }

    // Captured BEFORE setData: prepend restore needs the pre-replace range.
    let preRange = null;
    try {
      preRange = chartInstanceRef.current && !chartInstanceRef.current.__isDisposed
        ? chartInstanceRef.current.timeScale().getVisibleLogicalRange()
        : null;
    } catch {}

    try {
      // Defense-in-depth: LiveChartView already sorts/dedupes and drops
      // stale live buckets, but any out-of-order bar here would throw
      // "Assertion failed: data must be asc ordered by time" and crash the
      // app. Sanitize so setData always receives strictly ascending data.
      // OHLC validity is re-checked here (not just in formatHistoryCandles):
      // live ticks / cache restores can carry NaN, zero or inverted
      // high/low through `candles` state, and a single corrupt bar poisons
      // the series PlotList / price-scale, surfacing one frame later as an
      // uncaught "Value is null" in SeriesBarColorer during paint.
      const rawFormatted = [];
      const active = activeCandleRef?.current;
      const lastIndex = candles.length - 1;
      for (const [index, row] of candles.entries()) {
        if (!row || !isValidChartTime(row.time)) continue;
        const c = index === lastIndex && active?.time === row.time ? active : row;
        const open = Number(c.open);
        const high = Number(c.high);
        const low = Number(c.low);
        const close = Number(c.close);
        if (!isFinite(open) || !isFinite(high) || !isFinite(low) || !isFinite(close)) continue;
        if (open <= 0 || high <= 0 || low <= 0 || close <= 0) continue;
        if (high < Math.max(open, close) || low > Math.min(open, close)) continue;
        rawFormatted.push({ time: c.time, open, high, low, close });
      }
      const formattedCandles = sanitizeCandles(rawFormatted);
      if (formattedCandles.length === 0) {
        clear();
        return;
      }

      if (['line', 'area', 'baseline'].includes(chartTypeRef.current)) {
        try {
          candleSeriesRef.current.setData(sanitizeSeriesData(
            formattedCandles.map(c => ({ time: c.time, value: Number(c.close) }))
          ));
        } catch {}
      } else {
        try {
          candleSeriesRef.current.setData(formattedCandles);
        } catch (e) {
          console.warn('Error setting chart data:', e);
        }
      }

      const byTime = new Map(formattedCandles.map((c) => [c.time, c]));
      candlesRef.current = candles
        .filter((c) => byTime.has(c.time))
        .map((c) => {
          const f = byTime.get(c.time);
          return { ...c, time: f.time, open: f.open, high: f.high, low: f.low, close: f.close };
        });
      // Ensure the imperative cache itself stays ascending (deduped above).
      candlesRef.current = sanitizeCandles(candlesRef.current);

      const totalBars = formattedCandles.length;
      const prev = candlesMetaRef.current;
      const newFirst = formattedCandles[0].time;
      const newLast = formattedCandles[totalBars - 1].time;
      const sameScope = prev.scope === scope;
      const prependShift = sameScope && newFirst < prev.firstTime
        ? formattedCandles.findIndex((c) => c.time === prev.firstTime)
        : 0;
      const isPrepend = prependShift > 0;
      const isSameDataset = sameScope && newFirst === prev.firstTime;
      candlesMetaRef.current = { scope, firstTime: newFirst, lastTime: newLast, length: totalBars };

      const chart = chartInstanceRef.current;
      if (chart && !chart.__isDisposed) {
        const scale = chart.timeScale();
        if (preRange && isPrepend) {
          // Anchor on the old first bar, even if a live bar rolled over or a
          // missing slot was repaired while the older page was in flight.
          scale.setVisibleLogicalRange({
            from: preRange.from + prependShift,
            to: preRange.to + prependShift,
          });
        } else if (!isSameDataset) {
          scale.setVisibleLogicalRange({
            from: totalBars - Math.min(totalBars, 80),
            to: totalBars + 4,
          });
          if (settingsRef.current.autoFitPrices !== false) {
            chart.priceScale(settingsRef.current.priceScalePosition || 'right').applyOptions({ autoScale: true });
          }
        } else if (preRange) {
          const span = preRange.to - preRange.from;
          const atRightEdge = preRange.to >= prev.length - 2;
          if (atRightEdge && newLast > prev.lastTime) {
            const shift = totalBars - prev.length;
            scale.setVisibleLogicalRange({ from: preRange.from + shift, to: preRange.to + shift });
          } else if (totalBars < preRange.from + 2) {
            // Replay stepped back beyond the visible range.
            scale.setVisibleLogicalRange({
              from: Math.max(0, totalBars - Math.round(span * 0.7)),
              to: totalBars + Math.round(span * 0.3),
            });
          } else {
            scale.setVisibleLogicalRange(preRange);
          }
        }
      }

      // Match axis decimals to asset (Gold always 2 decimals, BTC 0 decimals).
      const lastClose = formattedCandles[formattedCandles.length - 1]?.close;
      syncSeriesPrecision(resolvePrecision(settingsRef.current, decimalsForPrice(lastClose, isCrypto, isGold)));

      // Seed initial legend values
      resetLegendRef.current();
    } catch (err) {
      console.warn('Error setting chart data:', err);
    }
}
