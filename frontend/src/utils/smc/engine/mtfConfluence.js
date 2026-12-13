/**
 * MTF evidence shares confirmed structure, zone formation and lifecycle rules
 * with the chart engine. Time-keyed frames are resolved in one place.
 */
import { resolveMtfFrames } from './mtfAnalyzer.js';
import { detectBosChoch } from '../../marketStructure.js';
import { detectSMCOrderBlocks } from './orderBlockDetector.js';
import { detectSMCFVGs } from './fvgDetector.js';
import { detectMitigation } from './mitigationDetector.js';
import { atr } from '../selection/smcObjects.js';

// Legacy factor-only callers keep their historical API.
export function aggregateCandles(candles, factor) {
  if (!Array.isArray(candles) || !Number.isInteger(factor) || factor < 1) return [];
  const out = [];
  for (let i = 0; i + factor <= candles.length; i += factor) {
    const group = candles.slice(i, i + factor);
    if (group.some((c) => ['open', 'high', 'low', 'close'].some((key) => c[key] == null || !Number.isFinite(Number(c[key]))))) continue;
    out.push({ time: group.at(-1).time, open: Number(group[0].open),
      close: Number(group.at(-1).close), high: Math.max(...group.map((c) => Number(c.high))),
      low: Math.min(...group.map((c) => Number(c.low))) });
  }
  return out;
}

function efficiencyTrend(candles) {
  if (candles.length < 8) return { bias: 'neutral', confidence: 0 };
  const start = Math.max(0, candles.length - 9);
  const net = Number(candles.at(-1).close) - Number(candles[start].close);
  let range = 0;
  for (let i = start + 1; i < candles.length; i++) {
    const { high, low } = candles[i];
    const previous = Number(candles[i - 1].close);
    range += Math.max(high - low, Math.abs(high - previous), Math.abs(low - previous));
  }
  const efficiency = Math.abs(net) / range;
  if (!Number.isFinite(efficiency)) return { bias: 'neutral', confidence: 0 };
  return { bias: efficiency < 0.15 ? 'neutral' : net > 0 ? 'bullish' : 'bearish',
    confidence: Math.min(100, Math.round(efficiency * 100)) };
}

export function analyzeMTFConfluence(candles = [], options = {}) {
  const { structureFactor, htfFactor, structureCandles: medium, htfCandles: higher, coverage } =
    resolveMtfFrames(candles, options, options.interval || options.sourceInterval, options.mtfCandles);
  const mediumTrend = efficiencyTrend(medium);
  const higherTrend = efficiencyTrend(higher);
  const timeframes = [
    { factor: structureFactor, role: 'structure', label: options.structureTf || `${structureFactor}x`, ...mediumTrend },
    { factor: htfFactor, role: 'htf', label: options.htf || `${htfFactor}x`, ...higherTrend },
  ];
  const base = { source: coverage.source, structureFactor, htfFactor, coverage, timeframes };
  if (candles.length < 8 || !coverage.ready) return {
    ...base, bias: 'neutral', alignment: 'neutral', alignmentScore: 0, confidence: 0,
    structure: null, zones: [], premiumDiscount: null, priceInHtfZone: null,
    components: { trend: 0, structure: 0, zones: 0, premiumDiscount: 0 },
  };

  const rawBreak = detectBosChoch(higher, 2).at(-1);
  const latestBreak = rawBreak ? { ...rawBreak, direction: rawBreak.direction === 'bull' ? 'bullish' : 'bearish' } : null;
  const zones = detectMitigation(higher, [
    ...detectSMCOrderBlocks(higher, { lookback: 60, maxActiveOBs: 6, minDisplacement: 0.35 }).blocks,
    ...detectSMCFVGs(higher, { minGapAtr: 0.15, maxGaps: 6 }).gaps,
  ]).filter((z) => !['filled', 'mitigated', 'invalidated'].includes(z.state));

  const rows = higher.slice(-30);
  const swingHigh = Math.max(...rows.map((c) => Number(c.high)));
  const swingLow = Math.min(...rows.map((c) => Number(c.low)));
  const lastClose = Number(candles.at(-1).close);
  const equilibrium = (swingHigh + swingLow) / 2;
  const premiumDiscount = swingHigh > swingLow && Number.isFinite(lastClose) ? {
    swingHigh, swingLow, equilibrium,
    zone: lastClose > equilibrium ? 'premium' : lastClose < equilibrium ? 'discount' : 'equilibrium',
    position: (lastClose - swingLow) / (swingHigh - swingLow),
  } : null;

  // Preserve the documented 1-ATR proximity scoring, but label NEAR honestly.
  const tolerance = atr(higher, 10) || 0;
  const inside = zones.find((z) => lastClose >= z.bottom && lastClose <= z.top);
  const near = inside || zones.find((z) => lastClose >= z.bottom - tolerance && lastClose <= z.top + tolerance);
  const priceInHtfZone = near ? { ...near, interaction: inside ? 'inside' : 'near' } : null;
  const aligned = mediumTrend.bias !== 'neutral' && mediumTrend.bias === higherTrend.bias;
  const bias = aligned ? mediumTrend.bias : 'neutral';
  const components = {
    trend: aligned ? 1 : mediumTrend.bias !== 'neutral' && higherTrend.bias !== 'neutral' ? 0.5 : 0,
    structure: bias !== 'neutral' && latestBreak?.direction === bias ? 1 : 0,
    zones: bias !== 'neutral' && priceInHtfZone?.direction === bias ? 1 : 0,
    premiumDiscount: (bias === 'bullish' && premiumDiscount?.zone === 'discount')
      || (bias === 'bearish' && premiumDiscount?.zone === 'premium') ? 1 : 0,
  };
  return {
    ...base, bias,
    alignment: aligned ? bias : mediumTrend.bias !== 'neutral' && higherTrend.bias !== 'neutral' ? 'mixed' : 'neutral',
    confidence: aligned ? Math.round((mediumTrend.confidence + higherTrend.confidence) / 2) : 0,
    alignmentScore: Math.round(components.trend * 40 + components.structure * 25 + components.zones * 20 + components.premiumDiscount * 15),
    structure: latestBreak, zones, premiumDiscount, priceInHtfZone, components,
  };
}

export default { analyzeMTFConfluence, aggregateCandles };
