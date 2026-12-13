/** Current close-to-zone distance in ATR units; points inside the band are 0. */
export function distanceAtrToZone(candles = [], zone, period = 14) {
  if (!Array.isArray(candles) || !zone) return NaN;
  const rows = candles.slice(-(Math.max(1, period) + 1));
  if (rows.length < 2) return NaN;
  const ranges = [];
  for (let i = 1; i < rows.length; i++) {
    const high = Number(rows[i]?.high);
    const low = Number(rows[i]?.low);
    const previous = Number(rows[i - 1]?.close);
    if (![high, low, previous].every(Number.isFinite)) continue;
    ranges.push(Math.max(high - low, Math.abs(high - previous), Math.abs(low - previous)));
  }
  const atr = ranges.length ? ranges.reduce((sum, value) => sum + value, 0) / ranges.length : NaN;
  const close = Number(rows.at(-1)?.close);
  const top = Number(zone.top);
  const bottom = Number(zone.bottom);
  if (!(atr > 0) || ![close, top, bottom].every(Number.isFinite)) return NaN;
  const low = Math.min(top, bottom);
  const high = Math.max(top, bottom);
  const gap = close < low ? low - close : close > high ? close - high : 0;
  return gap / atr;
}
