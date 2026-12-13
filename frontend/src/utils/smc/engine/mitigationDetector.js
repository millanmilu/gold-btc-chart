import { updateLifecycle } from '../selection/smcLifecycle.js';

// Cards, alerts and SVG share one lifecycle. Touch != full fill/invalidation.
export function detectMitigation(candles, zones = []) {
  return zones.map((zone) => {
    const type = String(zone.type || zone.rawType || '');
    const kind = /fvg/i.test(type) ? 'fvg' : /_ob|order.?block/i.test(type) ? 'ob' : null;
    if (!kind) return zone;
    const [evolved] = updateLifecycle([{
      ...zone, kind, createdTime: zone.time,
      direction: /bear/i.test(type) ? 'bearish' : 'bullish',
    }], candles);
    return { ...evolved, mitigation: Math.min(1, evolved.fillPct || 0) };
  });
}
