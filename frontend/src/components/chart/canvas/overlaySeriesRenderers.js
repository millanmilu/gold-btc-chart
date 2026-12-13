import { syncIndicatorSeriesData } from '../../../utils/indicatorSeriesSync';
import { sanitizeCandles, sanitizeSeriesData } from '../../../utils/chartHelpers';
import { calculateById } from '../../../utils/indicatorEngine';
import { detectSMC } from '../../../utils/marketStructure';
import { resolveOverlayData } from './chartSeriesFactory';
import { calculateCustomIndicator } from '../../../utils/customIndicatorEngine';

function runOverlayEngine(def, candles) {
  if (!def.engineId || !Array.isArray(candles) || candles.length === 0) return null;
  try {
    const res = calculateById(def.engineId, candles, def.params || {});
    return res && res.valid && res.points ? res.points : null;
  } catch {
    return null;
  }
}

function fieldSeriesData(candles, field) {
  if (!field) return [];
  return sanitizeSeriesData(
    candles
      .filter((c) => c[field] != null && !isNaN(Number(c[field])))
      .map((c) => ({ time: c.time, value: Number(c[field]) })),
  );
}

function storeSeriesSnapshot(engineValueRef, id, data) {
  if (!engineValueRef?.current) return;
  if (!data.length) {
    delete engineValueRef.current[id];
    return;
  }
  const byTime = new Map(data.map((p) => [p.time, p.value]));
  engineValueRef.current[id] = { byTime, latest: data[data.length - 1].value };
}

function storeKeyedSnapshot(engineValueRef, id, subList, seriesDataBySub) {
  if (!engineValueRef?.current) return;
  const byTime = new Map();
  let latestTime;
  subList.forEach((sub, idx) => {
    const key = sub.engineKey || sub.field;
    if (!key) return;
    const pts = seriesDataBySub[idx] || [];
    for (const pt of pts) {
      let entry = byTime.get(pt.time);
      if (!entry) {
        entry = {};
        byTime.set(pt.time, entry);
      }
      entry[key] = pt.value;
      if (latestTime === undefined || pt.time > latestTime) latestTime = pt.time;
    }
  });
  if (byTime.size > 0) {
    engineValueRef.current[id] = { byTime, latest: byTime.get(latestTime) };
  } else {
    delete engineValueRef.current[id];
  }
}

export function renderOverlayIndicator(chart, def, candles, currentSeriesMap, hiddenIndicators, engineValueRef) {
  const id = def.id;
  const isHidden = hiddenIndicators.includes(id);

  if (def.isUserCustom) {
    const plots = calculateCustomIndicator(def.customScript, candles);
    let seriesList = currentSeriesMap[id];
    if (!Array.isArray(seriesList)) seriesList = [];
    while (seriesList.length > plots.length) {
      const series = seriesList.pop();
      try { chart.removeSeries(series); } catch {}
    }
    plots.forEach((plot, index) => {
      if (!seriesList[index]) {
        seriesList[index] = chart.addLineSeries({
          color: plot.color,
          lineWidth: 1.5,
          priceLineVisible: false,
          lastValueVisible: true,
          title: plot.title,
        });
      }
      seriesList[index].applyOptions({
        visible: !isHidden,
        color: plot.color,
        title: plot.title,
      });
      const data = sanitizeSeriesData(plot.data);
      try { syncIndicatorSeriesData(seriesList[index], data); } catch {}
      if (index === 0) storeSeriesSnapshot(engineValueRef, id, data);
    });
    currentSeriesMap[id] = seriesList;
    return;
  }

  // ── Standard single-line overlay (SMA, EMA, WMA, HMA, KAMA, ALMA, VWAP) ───
  if (def.type === 'overlay') {
    let series = currentSeriesMap[id];
    if (!series) {
      series = chart.addLineSeries({
        color: def.color,
        lineWidth: def.lineWidth || 1.5,
        lineStyle: def.lineStyle ?? 0,
        priceLineVisible: false,
        lastValueVisible: true,
        title: def.shortName,
      });
      currentSeriesMap[id] = series;
    }
    series.applyOptions({
      visible: !isHidden,
      color: def.color,
      lineWidth: def.lineWidth || 1.5,
      lineStyle: def.lineStyle ?? 0,
    });
    const data = resolveOverlayData(def, candles);
    storeSeriesSnapshot(engineValueRef, id, data);
    try {
      syncIndicatorSeriesData(series, data);
      const snapshot = engineValueRef?.current[id];
      const period = Number(def.params?.period);
      const last = candles.at(-1);
      if (snapshot && def.engineId === 'sma' && Number.isInteger(period)
          && period > 0 && period <= candles.length && data.at(-1)?.time === last.time) {
        let total = 0;
        for (let i = candles.length - period; i < candles.length - 1; i += 1) {
          total += Number(candles[i].close);
        }
        snapshot.liveSma = { time: last.time, period, total };
      }
    } catch {}
    return;
  }

  // ── Multi-line overlay (Bollinger Bands, Keltner Channels, Donchian) ──────
  if (def.type === 'overlay_multi') {
    let seriesList = currentSeriesMap[id];
    if (!seriesList) {
      seriesList = def.subLines.map((sub) =>
        chart.addLineSeries({
          color: sub.color,
          lineWidth: 1,
          lineStyle: sub.style || 0,
          priceLineVisible: false,
          lastValueVisible: false,
          title: `${def.shortName} ${sub.label}`,
        }),
      );
      currentSeriesMap[id] = seriesList;
    }
    const enginePts = runOverlayEngine(def, candles);
    const dataBySub = def.subLines.map((sub, idx) => {
      const s = seriesList[idx];
      s.applyOptions({ visible: !isHidden, color: sub.color });
      const raw = enginePts && sub.engineKey && Array.isArray(enginePts[sub.engineKey])
        ? sanitizeSeriesData(enginePts[sub.engineKey])
        : fieldSeriesData(candles, sub.field);
      try { syncIndicatorSeriesData(s, raw); } catch {}
      return raw;
    });
    storeKeyedSnapshot(engineValueRef, id, def.subLines, dataBySub);
    return;
  }

  // ── Key Levels overlay (Classic Pivot Points, Fibonacci Retracement) ──────
  if (def.type === 'levels') {
    let seriesList = currentSeriesMap[id];
    if (!seriesList) {
      seriesList = def.levels.map((lvl) =>
        chart.addLineSeries({
          color: lvl.color,
          lineWidth: 1,
          lineStyle: 2,
          priceLineVisible: false,
          lastValueVisible: true,
          title: lvl.label,
        }),
      );
      currentSeriesMap[id] = seriesList;
    }
    const enginePts = runOverlayEngine(def, candles);
    const dataByLvl = def.levels.map((lvl, idx) => {
      const s = seriesList[idx];
      s.applyOptions({ visible: !isHidden, color: lvl.color });
      const raw = enginePts && lvl.engineKey && Array.isArray(enginePts[lvl.engineKey])
        ? sanitizeSeriesData(enginePts[lvl.engineKey])
        : fieldSeriesData(candles, lvl.field);
      try { syncIndicatorSeriesData(s, raw); } catch {}
      return raw;
    });
    storeKeyedSnapshot(engineValueRef, id, def.levels, dataByLvl);
    return;
  }

  // ── Supertrend — continuous line + reversal BUY/SELL markers ──────────────
  if (def.type === 'overlay_supertrend') {
    let stSeries = currentSeriesMap[id];
    if (!stSeries) {
      stSeries = chart.addLineSeries({
        color: '#10B981',
        lineWidth: 2,
        priceLineVisible: false,
        lastValueVisible: true,
        title: 'Supertrend',
      });
      currentSeriesMap[id] = stSeries;
    }
    stSeries.applyOptions({ visible: !isHidden });

    const enginePts = runOverlayEngine(def, candles);
    const sourceRows = Array.isArray(enginePts) && enginePts.length
      ? enginePts
      : sanitizeCandles(candles)
          .filter((c) => c[def.field] != null && !isNaN(Number(c[def.field])))
          .map((c) => ({
            time: c.time,
            value: Number(c[def.field]),
            direction: Number(c[def.dirField]),
          }));

    const stData = sanitizeSeriesData(sourceRows.map((p) => ({ time: p.time, value: p.value })));
    try { syncIndicatorSeriesData(stSeries, stData); } catch {}

    if (sourceRows.length > 0) {
      const latest = sourceRows[sourceRows.length - 1];
      stSeries.applyOptions({ color: Number(latest.direction) === -1 ? '#EF5350' : '#10B981' });
      const byTime = new Map(sourceRows.map((p) => [p.time, { value: p.value, direction: p.direction }]));
      engineValueRef.current[id] = { byTime, latest };
    }

    const markers = [];
    let prevDir = null;
    sourceRows.forEach((p) => {
      if (p.direction == null || isNaN(Number(p.direction))) return;
      const dir = Number(p.direction);
      if (prevDir !== null && dir !== prevDir) {
        markers.push({
          time: p.time,
          position: dir === 1 ? 'belowBar' : 'aboveBar',
          color: dir === 1 ? '#10B981' : '#EF5350',
          shape: dir === 1 ? 'arrowUp' : 'arrowDown',
          text: dir === 1 ? 'BUY' : 'SELL',
          size: 1,
        });
      }
      prevDir = dir;
    });
    try { stSeries.setMarkers(markers); } catch {}
    return;
  }

  // ── Parabolic SAR — amber dotted trailing stop line ───────────────────────
  if (def.type === 'overlay_psar') {
    let psarSeries = currentSeriesMap[id];
    if (!psarSeries) {
      psarSeries = chart.addLineSeries({
        color: '#F59E0B',
        lineWidth: 1,
        lineStyle: 1,
        priceLineVisible: false,
        lastValueVisible: true,
        title: 'PSAR',
      });
      currentSeriesMap[id] = psarSeries;
    }
    psarSeries.applyOptions({ visible: !isHidden });
    const enginePts = runOverlayEngine(def, candles);
    const psarData = Array.isArray(enginePts) && enginePts.length
      ? sanitizeSeriesData(enginePts.map((p) => ({ time: p.time, value: p.value })))
      : fieldSeriesData(candles, def.field);
    storeSeriesSnapshot(engineValueRef, id, psarData);
    try { syncIndicatorSeriesData(psarSeries, psarData); } catch {}
    return;
  }

  // ── Ichimoku Cloud — 5 lines ──────────────────────────────────────────────
  if (def.type === 'overlay_ichimoku') {
    let ichiList = currentSeriesMap[id];
    if (!ichiList) {
      ichiList = def.subLines.map((sub) =>
        chart.addLineSeries({
          color: sub.color,
          lineWidth: sub.label.includes('Senkou') ? 1 : 1.5,
          lineStyle: sub.label === 'Chikou' ? 2 : 0,
          priceLineVisible: false,
          lastValueVisible: false,
          title: sub.label,
        }),
      );
      currentSeriesMap[id] = ichiList;
    }
    const enginePts = runOverlayEngine(def, candles);
    const dataBySub = def.subLines.map((sub, idx) => {
      const s = ichiList[idx];
      s.applyOptions({ visible: !isHidden, color: sub.color });
      const raw = enginePts && sub.engineKey && Array.isArray(enginePts[sub.engineKey])
        ? sanitizeSeriesData(enginePts[sub.engineKey])
        : fieldSeriesData(candles, sub.field);
      try { syncIndicatorSeriesData(s, raw); } catch {}
      return raw;
    });
    storeKeyedSnapshot(engineValueRef, id, def.subLines, dataBySub);
  }
}

export function renderSmcIndicator(chart, def, candles, smcSeriesRef, hiddenIndicators) {
  const id = def.id;
  const isHidden = hiddenIndicators.includes(id);
  let group = smcSeriesRef.current[id];
  if (!group) {
    group = { lineSeries: [] };
    smcSeriesRef.current[id] = group;
  }

  const items = detectSMC(def.smcType, candles, def.params || {});
  const lines = [];

  items.forEach((item) => {
    if (item.top != null && item.bottom != null) {
      const zoneColor = item.color || def.color;
      lines.push({ price: item.top, color: zoneColor, label: item.label, lineWidth: 1, lineStyle: 2 });
      lines.push({ price: item.bottom, color: zoneColor, label: undefined, lineWidth: 1, lineStyle: 2 });
    } else if (item.price != null && isFinite(Number(item.price))) {
      lines.push({ price: item.price, color: item.color || def.color, label: item.label, lineWidth: 1, lineStyle: 2 });
    }
  });

  const lineSeries = group.lineSeries;
  while (lineSeries.length > lines.length) {
    const s = lineSeries.pop();
    try { chart.removeSeries(s); } catch {}
  }
  while (lineSeries.length < lines.length) {
    const s = chart.addLineSeries({ color: '#888', lineWidth: 1, lineStyle: 2, priceLineVisible: false, lastValueVisible: false });
    lineSeries.push(s);
  }
  lineSeries.forEach((s, idx) => {
    const cfgLine = lines[idx];
    if (!cfgLine) return;
    s.applyOptions({
      color: cfgLine.color,
      lineWidth: cfgLine.lineWidth,
      lineStyle: cfgLine.lineStyle,
      lastValueVisible: false,
      priceLineVisible: false,
      visible: !isHidden,
    });
    try {
      const safeRange = sanitizeSeriesData([
        { time: candles[0].time, value: cfgLine.price },
        { time: candles[candles.length - 1].time, value: cfgLine.price },
      ]);
      if (safeRange.length > 0) syncIndicatorSeriesData(s, safeRange);
    } catch {}
    try { s.setMarkers([]); } catch {}
  });
}
