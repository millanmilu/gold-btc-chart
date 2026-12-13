/**
 * Format volume into readable K / L / Cr
 */
function formatVolume(vol) {
  if (vol == null || isNaN(vol) || vol <= 0) return '—';
  if (vol >= 10000000) return `${(vol / 10000000).toFixed(2)}Cr`;
  if (vol >= 100000) return `${(vol / 100000).toFixed(2)}L`;
  if (vol >= 1000) return `${(vol / 1000).toFixed(1)}K`;
  return vol.toLocaleString();
}

/**
 * Decimals for price display (axis labels + OHLC legend), TradingView-style:
 * Spot Gold (XAUUSD/GOLD) always uses 2 decimals so sub-dollar ticks render;
 * large crypto prices (BTC) drop noisy decimals, smaller ones keep 1-2.
 */
function decimalsForPrice(value, isCrypto = true, isGold = false) {
  if (isGold) return 2;
  if (!isCrypto) return 0;
  const a = Math.abs(Number(value) || 0);
  if (a >= 1000) return 0;
  if (a >= 100) return 1;
  return 2;
}

function resolveEngineSnapshot(engineData, time) {
  if (engineData == null) return null;
  if (typeof engineData === 'number') return engineData;
  if (engineData.byTime instanceof Map && time != null) return engineData.byTime.get(time);
  return engineData.latest !== undefined ? engineData.latest : engineData;
}

/**
 * Format indicator value for display in the legend badge
 */
function formatIndicatorValue(def, candle, currSym = '$', engineData = null) {
  if (!candle || !def) return '—';
  const eng = resolveEngineSnapshot(engineData, candle.time);
  const engNum = typeof eng === 'number' ? eng : eng?.value;

  if (def.type === 'overlay') {
    const val = engineData ? engNum : candle[def.field];
    if (val == null || isNaN(Number(val))) return '—';
    return `${currSym}${Number(val).toFixed(2)}`;
  }
  if (def.type === 'overlay_supertrend') {
    const val = engineData ? engNum : candle[def.field];
    if (val == null || isNaN(Number(val))) return '—';
    const rawDir = engineData ? eng?.direction : candle[def.dirField];
    const isBull = Number(rawDir) === 1;
    return `${isBull ? '▲' : '▼'} ${currSym}${Number(val).toFixed(2)}`;
  }
  if (def.type === 'overlay_psar') {
    const val = engineData ? engNum : candle[def.field];
    if (val == null || isNaN(Number(val))) return '—';
    return `${currSym}${Number(val).toFixed(2)}`;
  }
  if (def.type === 'overlay_ichimoku') {
    const t = engineData ? eng?.tenkan : candle.ichimoku_tenkan;
    const k = engineData ? eng?.kijun : candle.ichimoku_kijun;
    if (t == null || isNaN(Number(t))) return '—';
    return `T:${Number(t).toFixed(1)} K:${Number(k || 0).toFixed(1)}`;
  }
  if (def.type === 'overlay_multi') {
    if (def.subLines && def.subLines.length >= 3) {
      const pick = (sub) => engineData ? eng?.[sub.engineKey || sub.field] : candle[sub.field];
      const u = pick(def.subLines[0]);
      const m = pick(def.subLines[1]);
      const l = pick(def.subLines[2]);
      if (m != null && !isNaN(Number(m))) {
        return `M:${Number(m).toFixed(1)} U:${Number(u).toFixed(1)} L:${Number(l).toFixed(1)}`;
      }
    }
    const u = (engineData ? eng?.upper : candle.bb_upper);
    const m = (engineData ? eng?.middle : candle.bb_middle);
    const l = (engineData ? eng?.lower : candle.bb_lower);
    if (m == null || isNaN(Number(m))) return '—';
    return `B:${Number(m).toFixed(1)} U:${Number(u).toFixed(1)} L:${Number(l).toFixed(1)}`;
  }
  if (def.type === 'levels') {
    if (def.id === 'fibonacci') {
      const f50 = (engineData ? eng?.fib500 : candle.fib_500);
      const f61 = (engineData ? eng?.fib618 : candle.fib_618);
      if (f50 == null || isNaN(Number(f50))) return '—';
      return `50%:${Number(f50).toFixed(1)} 61.8%:${Number(f61 || 0).toFixed(1)}`;
    }
    const p = (engineData ? eng?.pivot : candle.pivot);
    const r1 = candle.r1 ?? eng?.r1;
    const s1 = candle.s1 ?? eng?.s1;
    if (p == null || isNaN(Number(p))) return '—';
    return `P:${Number(p).toFixed(1)} R1:${Number(r1 || 0).toFixed(1)} S1:${Number(s1 || 0).toFixed(1)}`;
  }
  const generic = def.field && candle[def.field] != null ? candle[def.field] : engNum;
  return generic != null && !isNaN(Number(generic)) ? Number(generic).toFixed(2) : '—';
}

export { formatVolume, decimalsForPrice, formatIndicatorValue };
