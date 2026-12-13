/**
 * StockOracle Pro — Client-Side Chart Indicator Calculations
 * High-performance, zero-dependency streaming indicator computation
 */

export function calculateSMA(candles, period = 20) {
  if (!candles || candles.length < period) return [];
  const result = [];
  let sum = 0;
  for (let i = 0; i < candles.length; i++) {
    const val = Number(candles[i].close || 0);
    sum += val;
    if (i >= period) {
      sum -= Number(candles[i - period].close || 0);
    }
    if (i >= period - 1) {
      result.push({
        time: candles[i].time,
        value: Number((sum / period).toFixed(2)),
      });
    }
  }
  return result;
}

export function calculateEMA(candles, period = 20) {
  if (!candles || candles.length < period) return [];
  const result = [];
  const k = 2 / (period + 1);
  let ema = Number(candles[0].close || 0);

  // Initialize with SMA
  let initialSum = 0;
  for (let i = 0; i < period; i++) {
    initialSum += Number(candles[i].close || 0);
  }
  ema = initialSum / period;
  result.push({
    time: candles[period - 1].time,
    value: Number(ema.toFixed(2)),
  });

  for (let i = period; i < candles.length; i++) {
    const close = Number(candles[i].close || 0);
    ema = close * k + ema * (1 - k);
    result.push({
      time: candles[i].time,
      value: Number(ema.toFixed(2)),
    });
  }
  return result;
}

export function calculateBollingerBands(candles, period = 20, stdDevMultiplier = 2) {
  if (!candles || candles.length < period) return { upper: [], middle: [], lower: [] };
  const upper = [];
  const middle = [];
  const lower = [];

  let sum = 0;
  let sumSq = 0;

  // Initialize initial window
  for (let i = 0; i < period; i++) {
    const val = Number(candles[i].close || 0);
    sum += val;
    sumSq += val * val;
  }

  const mean0 = sum / period;
  const var0 = Math.max(0, (sumSq / period) - (mean0 * mean0));
  const stdDev0 = Math.sqrt(var0);
  const time0 = candles[period - 1].time;
  middle.push({ time: time0, value: Number(mean0.toFixed(2)) });
  upper.push({ time: time0, value: Number((mean0 + stdDev0 * stdDevMultiplier).toFixed(2)) });
  lower.push({ time: time0, value: Number((mean0 - stdDev0 * stdDevMultiplier).toFixed(2)) });

  // Slide window in O(1) per step
  for (let i = period; i < candles.length; i++) {
    const oldVal = Number(candles[i - period].close || 0);
    const newVal = Number(candles[i].close || 0);

    sum += newVal - oldVal;
    sumSq += (newVal * newVal) - (oldVal * oldVal);

    const mean = sum / period;
    const variance = Math.max(0, (sumSq / period) - (mean * mean));
    const stdDev = Math.sqrt(variance);

    const time = candles[i].time;
    middle.push({ time, value: Number(mean.toFixed(2)) });
    upper.push({ time, value: Number((mean + stdDev * stdDevMultiplier).toFixed(2)) });
    lower.push({ time, value: Number((mean - stdDev * stdDevMultiplier).toFixed(2)) });
  }

  return { upper, middle, lower };
}

export function calculateRSI(candles, period = 14) {
  if (!candles || candles.length <= period) return [];
  const result = [];
  let gains = 0;
  let losses = 0;

  for (let i = 1; i <= period; i++) {
    const diff = Number(candles[i].close) - Number(candles[i - 1].close);
    if (diff >= 0) gains += diff;
    else losses -= diff;
  }

  let avgGain = gains / period;
  let avgLoss = losses / period;

  let rs = avgLoss === 0 ? 100 : avgGain / avgLoss;
  let rsi = 100 - (100 / (1 + rs));
  result.push({ time: candles[period].time, value: Number(rsi.toFixed(2)) });

  for (let i = period + 1; i < candles.length; i++) {
    const diff = Number(candles[i].close) - Number(candles[i - 1].close);
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;

    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;

    rs = avgLoss === 0 ? 100 : avgGain / avgLoss;
    rsi = 100 - (100 / (1 + rs));
    result.push({ time: candles[i].time, value: Number(rsi.toFixed(2)) });
  }

  return result;
}

export function calculateMACD(candles, fastPeriod = 12, slowPeriod = 26, signalPeriod = 9) {
  if (!candles || candles.length < slowPeriod + signalPeriod) return { macd: [], signal: [], histogram: [] };
  
  const fastEMA = calculateEMA(candles, fastPeriod);
  const slowEMA = calculateEMA(candles, slowPeriod);

  // Align slow and fast
  const macdLine = [];
  const slowMap = new Map(slowEMA.map(s => [s.time, s.value]));

  fastEMA.forEach(f => {
    if (slowMap.has(f.time)) {
      macdLine.push({
        time: f.time,
        close: f.value - slowMap.get(f.time),
      });
    }
  });

  const signalLine = calculateEMA(macdLine, signalPeriod);
  const signalMap = new Map(signalLine.map(s => [s.time, s.value]));

  const macd = [];
  const signal = [];
  const histogram = [];

  macdLine.forEach(m => {
    if (signalMap.has(m.time)) {
      const sigVal = signalMap.get(m.time);
      const histVal = m.close - sigVal;
      macd.push({ time: m.time, value: Number(m.close.toFixed(2)) });
      signal.push({ time: m.time, value: Number(sigVal.toFixed(2)) });
      histogram.push({
        time: m.time,
        value: Number(histVal.toFixed(2)),
        color: histVal >= 0 ? '#10B981' : '#EF5350',
      });
    }
  });

  return { macd, signal, histogram, hist: histogram };
}

export function calculateALMA(candles, windowSize = 9, offset = 0.85, sigma = 6) {
  if (!candles || candles.length < windowSize) return [];
  const result = [];
  const m = Math.floor(offset * (windowSize - 1));
  const s = windowSize / sigma;

  const weights = [];
  let norm = 0;
  for (let i = 0; i < windowSize; i++) {
    const w = Math.exp(-Math.pow(i - m, 2) / (2 * Math.pow(s, 2)));
    weights.push(w);
    norm += w;
  }

  for (let i = windowSize - 1; i < candles.length; i++) {
    let sum = 0;
    for (let j = 0; j < windowSize; j++) {
      sum += Number(candles[i - windowSize + 1 + j].close || 0) * weights[j];
    }
    result.push({
      time: candles[i].time,
      value: Number((sum / norm).toFixed(2)),
    });
  }

  return result;
}

export function calculateHeikinAshi(candles) {
  if (!candles || candles.length === 0) return [];
  const haCandles = [];

  for (let i = 0; i < candles.length; i++) {
    const cur = candles[i];
    const haClose = (Number(cur.open) + Number(cur.high) + Number(cur.low) + Number(cur.close)) / 4;
    let haOpen = Number(cur.open);
    if (i > 0) {
      haOpen = (haCandles[i - 1].open + haCandles[i - 1].close) / 2;
    }
    const haHigh = Math.max(Number(cur.high), haOpen, haClose);
    const haLow = Math.min(Number(cur.low), haOpen, haClose);

    haCandles.push({
      time: cur.time,
      open: Number(haOpen.toFixed(2)),
      high: Number(haHigh.toFixed(2)),
      low: Number(haLow.toFixed(2)),
      close: Number(haClose.toFixed(2)),
      volume: cur.volume,
    });
  }

  return haCandles;
}

export function calculateKeyLevels(candles, lookback = 50) {
  if (!candles || candles.length < lookback) return [];
  const recent = candles.slice(-lookback);
  let highest = -Infinity;
  let lowest = Infinity;

  recent.forEach(c => {
    if (Number(c.high) > highest) highest = Number(c.high);
    if (Number(c.low) < lowest) lowest = Number(c.low);
  });

  const mid = (highest + lowest) / 2;
  return [
    { label: 'Resistance (High)', title: 'Resistance', price: Number(highest.toFixed(2)), color: '#EF5350' },
    { label: 'Equilibrium (Mid)', title: 'Equilibrium', price: Number(mid.toFixed(2)), color: '#F59E0B' },
    { label: 'Support (Low)', title: 'Support', price: Number(lowest.toFixed(2)), color: '#10B981' },
  ];
}

export function detectPatterns(candles) {
  if (!candles || candles.length < 5) return [];
  const markers = [];
  const n = candles.length;

  for (let i = 2; i < n; i++) {
    const c1 = candles[i - 2];
    const c2 = candles[i - 1];
    const c3 = candles[i];

    const c1Close = Number(c1.close);
    const c1Open = Number(c1.open);
    const c2Close = Number(c2.close);
    const c2Open = Number(c2.open);
    const c2High = Number(c2.high);
    const c2Low = Number(c2.low);

    const c3Close = Number(c3.close);
    const c3Open = Number(c3.open);
    const c3High = Number(c3.high);
    const c3Low = Number(c3.low);

    const body3 = Math.abs(c3Close - c3Open);
    const range3 = c3High - c3Low || 0.01;
    const upperShadow3 = c3High - Math.max(c3Close, c3Open);
    const lowerShadow3 = Math.min(c3Close, c3Open) - c3Low;

    const body2 = Math.abs(c2Close - c2Open);
    const range2 = c2High - c2Low || 0.01;

    // 1. Bullish Engulfing
    if (c2Close < c2Open && c3Close > c3Open && c3Open <= c2Close && c3Close >= c2Open) {
      markers.push({
        time: c3.time,
        position: 'belowBar',
        color: '#10B981',
        shape: 'arrowUp',
        text: 'Bullish Engulfing',
      });
      continue;
    }

    // 2. Bearish Engulfing
    if (c2Close > c2Open && c3Close < c3Open && c3Open >= c2Close && c3Close <= c2Open) {
      markers.push({
        time: c3.time,
        position: 'aboveBar',
        color: '#EF5350',
        shape: 'arrowDown',
        text: 'Bearish Engulfing',
      });
      continue;
    }

    // 3. Morning Star (3-Bar Bullish Reversal)
    if (c1Close < c1Open && body2 < range2 * 0.35 && c3Close > c3Open && c3Close > (c1Open + c1Close) / 2) {
      markers.push({
        time: c3.time,
        position: 'belowBar',
        color: '#F59E0B',
        shape: 'arrowUp',
        text: 'Morning Star',
      });
      continue;
    }

    // 4. Evening Star (3-Bar Bearish Reversal)
    if (c1Close > c1Open && body2 < range2 * 0.35 && c3Close < c3Open && c3Close < (c1Open + c1Close) / 2) {
      markers.push({
        time: c3.time,
        position: 'aboveBar',
        color: '#A855F7',
        shape: 'arrowDown',
        text: 'Evening Star',
      });
      continue;
    }

    // 5. Bullish Harami (Inside bar after down candle)
    if (c2Close < c2Open && c3Close > c3Open && c3Open >= c2Close && c3Close <= c2Open) {
      markers.push({
        time: c3.time,
        position: 'belowBar',
        color: '#06B6D4',
        shape: 'arrowUp',
        text: 'Bullish Harami',
      });
      continue;
    }

    // 6. Bearish Harami (Inside bar after up candle)
    if (c2Close > c2Open && c3Close < c3Open && c3Open <= c2Close && c3Close >= c2Open) {
      markers.push({
        time: c3.time,
        position: 'aboveBar',
        color: '#F97316',
        shape: 'arrowDown',
        text: 'Bearish Harami',
      });
      continue;
    }

    // 7. Hammer (Long lower shadow, small body at top, after downward move)
    if (lowerShadow3 >= 2 * body3 && upperShadow3 <= body3 * 0.25 && c2Close < c1Close) {
      markers.push({
        time: c3.time,
        position: 'belowBar',
        color: '#22C55E',
        shape: 'arrowUp',
        text: 'Hammer',
      });
      continue;
    }

    // 8. Inverted Hammer (Long upper shadow, small body at bottom)
    if (upperShadow3 >= 2 * body3 && lowerShadow3 <= body3 * 0.25 && c2Close < c1Close) {
      markers.push({
        time: c3.time,
        position: 'belowBar',
        color: '#34D399',
        shape: 'arrowUp',
        text: 'Inverted Hammer',
      });
      continue;
    }

    // 9. Shooting Star (Long upper shadow at peak of upward move)
    if (upperShadow3 >= 2 * body3 && lowerShadow3 <= body3 * 0.25 && c2Close > c1Close) {
      markers.push({
        time: c3.time,
        position: 'aboveBar',
        color: '#E11D48',
        shape: 'arrowDown',
        text: 'Shooting Star',
      });
      continue;
    }

    // 10. Hanging Man (Long lower shadow at peak of upward move)
    if (lowerShadow3 >= 2 * body3 && upperShadow3 <= body3 * 0.25 && c2Close > c1Close) {
      markers.push({
        time: c3.time,
        position: 'aboveBar',
        color: '#FB7185',
        shape: 'arrowDown',
        text: 'Hanging Man',
      });
      continue;
    }

    // 11. Dragonfly Doji (No body, long lower shadow)
    if (body3 <= range3 * 0.08 && lowerShadow3 >= range3 * 0.65) {
      markers.push({
        time: c3.time,
        position: 'belowBar',
        color: '#38BDF8',
        shape: 'circle',
        text: 'Dragonfly Doji',
      });
      continue;
    }

    // 12. Gravestone Doji (No body, long upper shadow)
    if (body3 <= range3 * 0.08 && upperShadow3 >= range3 * 0.65) {
      markers.push({
        time: c3.time,
        position: 'aboveBar',
        color: '#FB923C',
        shape: 'circle',
        text: 'Gravestone Doji',
      });
      continue;
    }

    // 13. Standard Doji (Body <= 10% of total range)
    if (body3 <= range3 * 0.10) {
      markers.push({
        time: c3.time,
        position: c3Close >= c2Close ? 'belowBar' : 'aboveBar',
        color: '#CBD5E1',
        shape: 'circle',
        text: 'Doji',
      });
    }
  }

  // Return last 25 patterns for high-clarity on chart without cluttering
  return markers.slice(-25);
}

/**
 * UTC calendar-day key for a candle time — accepts epoch seconds, epoch ms,
 * or ISO date strings. Returns null when the time is not a usable timestamp
 * (e.g. bare array indices), so callers keep cumulative behaviour.
 */
function vwapDayKey(time) {
  let ms = null;
  if (typeof time === 'number' && isFinite(time)) ms = time < 1e12 ? time * 1000 : time;
  else if (typeof time === 'string') { const parsed = Date.parse(time); if (!isNaN(parsed)) ms = parsed; }
  else if (time instanceof Date) ms = time.getTime();
  if (ms == null || !isFinite(ms)) return null;
  const d = new Date(ms);
  return d.getUTCFullYear() * 10000 + d.getUTCMonth() * 100 + d.getUTCDate();
}

export function calculateVWAP(candles) {
  if (!candles || candles.length === 0) return [];
  const result = [];
  let cumVol = 0;
  let cumVolPrice = 0;
  let prevDay = null;

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const vol = Number(c.volume || 1);
    const typPrice = (Number(c.high) + Number(c.low) + Number(c.close)) / 3;
    // Session anchoring: reset cumulators at each calendar-day boundary so
    // VWAP tracks the current session instead of the entire chart history.
    const day = vwapDayKey(c.time);
    if (day != null && prevDay != null && day !== prevDay) {
      cumVol = 0;
      cumVolPrice = 0;
    }
    if (day != null) prevDay = day;
    cumVol += vol;
    cumVolPrice += typPrice * vol;
    result.push({
      time: c.time,
      value: Number((cumVolPrice / (cumVol || 1)).toFixed(2)),
    });
  }
  return result;
}

export function calculateSupertrend(candles, period = 10, multiplier = 3) {
  if (!candles || candles.length < period) return [];
  const tr = [];
  for (let i = 0; i < candles.length; i++) {
    if (i === 0) {
      tr.push(Number(candles[i].high) - Number(candles[i].low));
    } else {
      const h = Number(candles[i].high);
      const l = Number(candles[i].low);
      const prevC = Number(candles[i - 1].close);
      tr.push(Math.max(h - l, Math.abs(h - prevC), Math.abs(l - prevC)));
    }
  }

  let sumTr = 0;
  for (let i = 0; i < period; i++) sumTr += tr[i];
  const atr = [sumTr / period];
  for (let i = period; i < candles.length; i++) {
    const val = (atr[atr.length - 1] * (period - 1) + tr[i]) / period;
    atr.push(val);
  }

  const result = [];
  let trend = 1;
  let upperBand = 0;
  let lowerBand = 0;

  for (let i = period - 1; i < candles.length; i++) {
    const c = candles[i];
    const curAtr = atr[i - (period - 1)];
    const hl2 = (Number(c.high) + Number(c.low)) / 2;

    let basicUpper = hl2 + multiplier * curAtr;
    let basicLower = hl2 - multiplier * curAtr;

    const prevClose = i > 0 ? Number(candles[i - 1].close) : Number(c.close);

    if (basicUpper < upperBand || prevClose > upperBand) upperBand = basicUpper;
    if (basicLower > lowerBand || prevClose < lowerBand) lowerBand = basicLower;

    if (trend === 1 && Number(c.close) < lowerBand) {
      trend = -1;
    } else if (trend === -1 && Number(c.close) > upperBand) {
      trend = 1;
    }

    result.push({
      time: c.time,
      value: Number((trend === 1 ? lowerBand : upperBand).toFixed(2)),
      direction: trend, // 1=bullish green, -1=bearish red
    });
  }
  return result;
}

// ── Stochastic RSI ────────────────────────────────────────────────────────────
export function calculateStochRSI(candles, rsiPeriod = 14, stochPeriod = 14, kPeriod = 3, dPeriod = 3) {
  if (!candles || candles.length <= rsiPeriod) return { k: [], d: [] };
  const rsi = calculateRSI(candles, rsiPeriod);
  if (rsi.length === 0) return { k: [], d: [] };

  // Build RSI value array aligned with candle indices
  const rsiVals = rsi.map(r => r.value);
  const kArr = [];

  for (let i = 0; i < rsiVals.length; i++) {
    const start = Math.max(0, i - stochPeriod + 1);
    const window = rsiVals.slice(start, i + 1);
    const min = Math.min(...window);
    const max = Math.max(...window);
    const denom = max - min;
    kArr.push(denom === 0 ? 50 : ((rsiVals[i] - min) / denom) * 100);
  }

  // Smooth %K with k_period SMA
  const kSmoothed = [];
  for (let i = 0; i < kArr.length; i++) {
    const start = Math.max(0, i - kPeriod + 1);
    const sum = kArr.slice(start, i + 1).reduce((a, b) => a + b, 0);
    kSmoothed.push(sum / (i - start + 1));
  }

  // %D = SMA of %K
  const dArr = [];
  for (let i = 0; i < kSmoothed.length; i++) {
    const start = Math.max(0, i - dPeriod + 1);
    const sum = kSmoothed.slice(start, i + 1).reduce((a, b) => a + b, 0);
    dArr.push(sum / (i - start + 1));
  }

  const k = rsi.map((r, i) => ({ time: r.time, value: Number(kSmoothed[i].toFixed(2)) }));
  const d = rsi.map((r, i) => ({ time: r.time, value: Number(dArr[i].toFixed(2)) }));
  return { k, d };
}

// ── Chaikin Money Flow (CMF) ──────────────────────────────────────────────────
export function calculateCMF(candles, period = 20) {
  if (!candles || candles.length === 0) return [];
  const result = [];
  const mfvArr = candles.map(c => {
    const hl = Number(c.high) - Number(c.low);
    if (hl === 0) return 0;
    const mfm = ((Number(c.close) - Number(c.low)) - (Number(c.high) - Number(c.close))) / hl;
    return mfm * Number(c.volume || 0);
  });
  const volArr = candles.map(c => Number(c.volume || 0));

  for (let i = 0; i < candles.length; i++) {
    const start = Math.max(0, i - period + 1);
    let sumMFV = 0, sumVol = 0;
    for (let j = start; j <= i; j++) {
      sumMFV += mfvArr[j];
      sumVol += volArr[j];
    }
    result.push({
      time: candles[i].time,
      value: Number((sumVol === 0 ? 0 : sumMFV / sumVol).toFixed(4)),
    });
  }
  return result;
}

// ── Elder Ray Index ────────────────────────────────────────────────────────────
export function calculateElderRay(candles, emaPeriod = 13) {
  if (!candles || candles.length < emaPeriod) return { bull: [], bear: [] };
  const ema = calculateEMA(candles, emaPeriod);
  const emaMap = new Map(ema.map(e => [e.time, e.value]));
  const bull = [];
  const bear = [];
  candles.forEach(c => {
    const emaVal = emaMap.get(c.time);
    if (emaVal == null) return;
    bull.push({ time: c.time, value: Number((Number(c.high) - emaVal).toFixed(2)) });
    bear.push({ time: c.time, value: Number((Number(c.low) - emaVal).toFixed(2)) });
  });
  return { bull, bear };
}

// ── Parabolic SAR ─────────────────────────────────────────────────────────────
export function calculatePSAR(candles, start = 0.02, increment = 0.02, max = 0.2) {
  if (!candles || candles.length < 2) return [];
  const result = [];
  let bull = true;
  let af = start;
  let ep = Number(candles[0].high);
  let psar = Number(candles[0].low);

  result.push({ time: candles[0].time, value: Number(psar.toFixed(2)), direction: 1 });

  for (let i = 1; i < candles.length; i++) {
    const prevLow = Number(candles[Math.max(0, i - 1)].low);
    const prevLow2 = Number(candles[Math.max(0, i - 2)].low);
    const prevHigh = Number(candles[Math.max(0, i - 1)].high);
    const prevHigh2 = Number(candles[Math.max(0, i - 2)].high);
    const curHigh = Number(candles[i].high);
    const curLow = Number(candles[i].low);

    if (bull) {
      psar = psar + af * (ep - psar);
      psar = Math.min(psar, prevLow, prevLow2);
      if (curLow < psar) {
        bull = false;
        psar = ep;
        ep = curLow;
        af = start;
        result.push({ time: candles[i].time, value: Number(psar.toFixed(2)), direction: -1 });
      } else {
        if (curHigh > ep) { ep = curHigh; af = Math.min(af + increment, max); }
        result.push({ time: candles[i].time, value: Number(psar.toFixed(2)), direction: 1 });
      }
    } else {
      psar = psar - af * (psar - ep);
      psar = Math.max(psar, prevHigh, prevHigh2);
      if (curHigh > psar) {
        bull = true;
        psar = ep;
        ep = curHigh;
        af = start;
        result.push({ time: candles[i].time, value: Number(psar.toFixed(2)), direction: 1 });
      } else {
        if (curLow < ep) { ep = curLow; af = Math.min(af + increment, max); }
        result.push({ time: candles[i].time, value: Number(psar.toFixed(2)), direction: -1 });
      }
    }
  }
  return result;
}

// ── ADX + DI ──────────────────────────────────────────────────────────────────
export function calculateADX(candles, period = 14) {
  if (!candles || candles.length < period) return { adx: [], plusDI: [], minusDI: [] };
  const trArr = [], pmArr = [], nmArr = [];

  for (let i = 0; i < candles.length; i++) {
    const h = Number(candles[i].high), l = Number(candles[i].low), c = Number(candles[i].close);
    const pc = i > 0 ? Number(candles[i - 1].close) : c;
    const ph = i > 0 ? Number(candles[i - 1].high) : h;
    const pl = i > 0 ? Number(candles[i - 1].low) : l;
    trArr.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
    const up = h - ph, dn = pl - l;
    pmArr.push(up > dn && up > 0 ? up : 0);
    nmArr.push(dn > up && dn > 0 ? dn : 0);
  }

  const adx = [], plusDI = [], minusDI = [];
  for (let i = 0; i < candles.length; i++) {
    const s = Math.max(0, i - period + 1);
    let trSum = 0, pmSum = 0, nmSum = 0;
    for (let j = s; j <= i; j++) { trSum += trArr[j]; pmSum += pmArr[j]; nmSum += nmArr[j]; }
    const pdi = trSum > 0 ? (pmSum / trSum) * 100 : 0;
    const ndi = trSum > 0 ? (nmSum / trSum) * 100 : 0;
    const dx = (pdi + ndi) > 0 ? (Math.abs(pdi - ndi) / (pdi + ndi)) * 100 : 0;
    plusDI.push({ time: candles[i].time, value: Number(pdi.toFixed(2)) });
    minusDI.push({ time: candles[i].time, value: Number(ndi.toFixed(2)) });
    adx.push({ time: candles[i].time, value: Number(dx.toFixed(2)) });
  }

  // Smooth ADX with period SMA
  const adxSmoothed = adx.map((a, i) => {
    const s = Math.max(0, i - period + 1);
    const sum = adx.slice(s, i + 1).reduce((acc, v) => acc + v.value, 0);
    return { time: a.time, value: Number((sum / (i - s + 1)).toFixed(2)) };
  });

  return { adx: adxSmoothed, plusDI, minusDI };
}

// ── Ichimoku Cloud (Tenkan, Kijun, Senkou A/B, Chikou) ────────────────────────
export function calculateIchimoku(candles, tenkanPeriod = 9, kijunPeriod = 26, senkouPeriod = 52) {
  if (!candles?.length) return { tenkan: [], kijun: [], senkouA: [], senkouB: [], chikou: [] };
  const midpoint = (endIdx, period) => {
    const start = Math.max(0, endIdx - period + 1);
    let hi = -Infinity;
    let lo = Infinity;
    for (let j = start; j <= endIdx; j++) {
      const h = Number(candles[j].high);
      const l = Number(candles[j].low);
      if (h > hi) hi = h;
      if (l < lo) lo = l;
    }
    return (hi + lo) / 2;
  };
  const tenkan = [];
  const kijun = [];
  const senkouA = [];
  const senkouB = [];
  const chikou = [];
  const shift = Math.max(1, Number(kijunPeriod) || 26);

  for (let i = 0; i < candles.length; i++) {
    const t = candles[i].time;
    const tVal = midpoint(i, tenkanPeriod);
    const kVal = midpoint(i, kijunPeriod);
    tenkan.push({ time: t, value: Number(tVal.toFixed(2)) });
    kijun.push({ time: t, value: Number(kVal.toFixed(2)) });

    // Senkou spans shifted forward onto available history slots (no future out-of-bounds keys)
    const srcIdx = i - shift;
    if (srcIdx >= 0) {
      const aVal = (midpoint(srcIdx, tenkanPeriod) + midpoint(srcIdx, kijunPeriod)) / 2;
      const bVal = midpoint(srcIdx, senkouPeriod);
      senkouA.push({ time: t, value: Number(aVal.toFixed(2)) });
      senkouB.push({ time: t, value: Number(bVal.toFixed(2)) });
    }
    if (i + shift < candles.length) {
      chikou.push({ time: t, value: Number(Number(candles[i + shift].close).toFixed(2)) });
    }
  }
  return { tenkan, kijun, senkouA, senkouB, chikou };
}

// ── Classic Pivot Points (Rolling Lookback) ───────────────────────────────────
export function calculatePivotPoints(candles, lookback = 1) {
  if (!candles || candles.length < 2) return { r2: [], r1: [], pivot: [], s1: [], s2: [] };
  const lb = Math.max(1, Math.min(30, Math.floor(Number(lookback) || 1)));
  const r2 = [];
  const r1 = [];
  const pivot = [];
  const s1 = [];
  const s2 = [];
  for (let i = 1; i < candles.length; i++) {
    const start = Math.max(0, i - lb);
    let hi = -Infinity;
    let lo = Infinity;
    for (let j = start; j < i; j++) {
      hi = Math.max(hi, Number(candles[j].high));
      lo = Math.min(lo, Number(candles[j].low));
    }
    const cl = Number(candles[i - 1].close);
    const p = (hi + lo + cl) / 3;
    const t = candles[i].time;
    pivot.push({ time: t, value: Number(p.toFixed(2)) });
    r1.push({ time: t, value: Number((2 * p - lo).toFixed(2)) });
    s1.push({ time: t, value: Number((2 * p - hi).toFixed(2)) });
    r2.push({ time: t, value: Number((p + (hi - lo)).toFixed(2)) });
    s2.push({ time: t, value: Number((p - (hi - lo)).toFixed(2)) });
  }
  return { r2, r1, pivot, s1, s2 };
}

// ── Rolling Fibonacci Retracement ─────────────────────────────────────────────
export function calculateFibonacci(candles, period = 50) {
  if (!candles?.length) return { fib236: [], fib382: [], fib500: [], fib618: [] };
  const p = Math.max(5, Math.floor(Number(period) || 50));
  const fib236 = [];
  const fib382 = [];
  const fib500 = [];
  const fib618 = [];
  for (let i = 0; i < candles.length; i++) {
    const start = Math.max(0, i - p + 1);
    let hi = -Infinity;
    let lo = Infinity;
    for (let j = start; j <= i; j++) {
      hi = Math.max(hi, Number(candles[j].high));
      lo = Math.min(lo, Number(candles[j].low));
    }
    const span = hi - lo;
    const t = candles[i].time;
    fib236.push({ time: t, value: Number((hi - span * 0.236).toFixed(2)) });
    fib382.push({ time: t, value: Number((hi - span * 0.382).toFixed(2)) });
    fib500.push({ time: t, value: Number((hi - span * 0.5).toFixed(2)) });
    fib618.push({ time: t, value: Number((hi - span * 0.618).toFixed(2)) });
  }
  return { fib236, fib382, fib500, fib618 };
}


