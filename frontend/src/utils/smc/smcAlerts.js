/**
 * StockOracle Pro — SMC Pro event alerts.
 *
 * Pure diff over two consecutive analyzeSMC() results plus a small React hook
 * that surfaces newly detected SMC events (BOS/CHoCH breaks, liquidity
 * sweeps, FVG fills, OB invalidations) as toasts and keeps a rolling feed
 * for the detail panel.
 */

import React from 'react';
import toast from 'react-hot-toast';

const breakKey = (b) => `break-${b.time}-${b.direction}-${b.price}`;
const sweepKey = (s) => `sweep-${s.sweptAt ?? s.time}-${s.direction}-${s.price}`;

function zoneKey(zone, kind) {
  if (!zone || typeof zone !== 'object') return null;
  const type = zone.type || zone.rawType || zone.kind || kind;
  const time = zone.confirmedTime ?? zone.time ?? 'na';
  const top = Number(zone.top);
  const bottom = Number(zone.bottom);
  return `${kind}|${type}|${time}|${Number.isFinite(top) ? top : 'na'}|${Number.isFinite(bottom) ? bottom : 'na'}`;
}

function zoneMap(analysis, kind) {
  const map = new Map();
  const zones = Array.isArray(analysis?.mitigatedZones) ? analysis.mitigatedZones : [];
  zones.forEach((zone) => {
    const type = String(zone?.type || zone?.rawType || zone?.kind || '').toLowerCase();
    const matches = kind === 'fvg' ? /fvg|imbalance/.test(type) : /ob|order.?block/.test(type);
    if (!matches) return;
    const key = zoneKey(zone, kind);
    if (key) map.set(key, zone);
  });
  return map;
}

/**
 * Diff two consecutive analyses into new events. Pure — no state.
 * @param {Object|null} previous previous analysis (or null = first run, no events)
 * @param {Object|null} next current analysis
 * @returns {Array} [{ id, kind, text, time }]
 */
export function diffSmcEvents(previous, next) {
  if (!previous || !next) return [];
  const events = [];

  const priorBreaks = new Set((previous.swings?.bos || []).map(breakKey));
  for (const nextBreak of next.swings?.bos || []) {
    if (priorBreaks.has(breakKey(nextBreak))) continue;
    const type = String(nextBreak.type || 'BOS').toUpperCase();
    events.push({
      id: breakKey(nextBreak),
      kind: /choch/i.test(type) ? 'choch' : 'bos',
      text: `${type} (${['bear', 'bearish'].includes(nextBreak.direction) ? 'bearish' : 'bullish'}) @ ${Number(nextBreak.price)?.toFixed(2)}`,
      time: nextBreak.time,
    });
  }

  const priorSweeps = new Set((previous.liquidity?.sweeps || []).map(sweepKey));
  for (const nextSweep of next.liquidity?.sweeps || []) {
    if (priorSweeps.has(sweepKey(nextSweep))) continue;
    events.push({
      id: sweepKey(nextSweep),
      kind: 'sweep',
      text: `Liquidity sweep (${nextSweep.direction === 'bearish' ? 'buy-side' : 'sell-side'})`,
      time: nextSweep.sweptAt ?? nextSweep.time,
    });
  }

  const transitions = [
    { kind: 'fvg', terminal: ['filled', 'invalidated'], eventKind: 'fvg_fill', label: 'FVG filled' },
    { kind: 'ob', terminal: ['invalidated'], eventKind: 'ob_invalidated', label: 'Order block invalidated' },
  ];
  for (const transition of transitions) {
    const previousZones = zoneMap(previous, transition.kind);
    const nextZones = zoneMap(next, transition.kind);
    for (const [key, nextZone] of nextZones) {
      const previousZone = previousZones.get(key);
      if (!previousZone || previousZone.state === nextZone.state) continue;
      if (!transition.terminal.includes(String(nextZone.state).toLowerCase())) continue;
      if (transition.terminal.includes(String(previousZone.state).toLowerCase())) continue;
      events.push({
        id: `${transition.eventKind}-${key}`,
        kind: transition.eventKind,
        text: `${transition.label} (${Number(nextZone.top).toFixed(2)}–${Number(nextZone.bottom).toFixed(2)})`,
        time: nextZone.eventTime ?? nextZone.confirmedTime ?? nextZone.time ?? null,
      });
    }
  }

  // Loading more history changes array indices, not the time of an event.
  // Boundary-inclusive: a break confirmed exactly at the prior asOf bar is a
  // real new event, not backfill spam.
  return events.filter((event) => previous.asOfTime == null || event.time >= previous.asOfTime);
}

export function advanceSmcAlertTracker(previous, { analysis, scope, enabled = true, isReplaying = false, settingsKey = '' }) {
  const fullScope = settingsKey ? `${scope}|${settingsKey}` : scope;
  if (!enabled || isReplaying || !analysis) return { scope: fullScope, analysis: null, seen: [], events: [] };
  if (!previous?.analysis || previous.scope !== fullScope) return { scope: fullScope, analysis, seen: [], events: [] };
  const seen = new Set(previous.seen);
  const events = diffSmcEvents(previous.analysis, analysis).filter((event) => !seen.has(event.id));
  events.forEach((event) => seen.add(event.id));
  return { scope, analysis, seen: [...seen].slice(-1000), events };
}

const KIND_META = {
  bos: { icon: '📈', color: '#94A3B8' },
  choch: { icon: '⚠️', color: '#F59E0B' },
  sweep: { icon: '🎯', color: '#FBBF24' },
  fvg_fill: { icon: '🧩', color: '#93C5FD' },
  ob_invalidated: { icon: '🚫', color: '#F87171' },
};

export function smcEventMeta(kind) {
  return KIND_META[kind] || { icon: '•', color: '#94A3B8' };
}

/**
 * React hook: watch consecutive analyses and toast new SMC events.
 * Returns the rolling feed (newest first, capped) for the detail panel.
 */
export function useSmcEventAlerts({ analysis, symbol, interval, enabled = true, isReplaying = false, feedCap = 20, settingsKey = '' }) {
  const [feed, setFeed] = React.useState([]);
  const prevRef = React.useRef(null);

  React.useEffect(() => {
    const scope = `${symbol}|${interval}`;
    const previous = prevRef.current;
    const next = advanceSmcAlertTracker(previous, { analysis, scope, enabled, isReplaying, settingsKey });
    prevRef.current = next;
    if (!previous?.analysis || previous.scope !== scope || !enabled || isReplaying) setFeed([]);
    const fresh = next.events;
    if (!fresh.length) return undefined;
    const now = Date.now();

    setFeed((current) => [...fresh.map((event) => ({ ...event, at: now, symbol, interval })), ...current].slice(0, feedCap));
    for (const event of fresh) {
      try {
        toast(`SMC event (context only) · ${symbol} ${interval}: ${event.text}`, {
          id: `${scope}|${event.id}`,
          duration: 6000,
        });
      } catch {}
    }
    return undefined;
  }, [analysis, enabled, isReplaying, symbol, interval, feedCap, settingsKey]);

  return feed;
}

export default { diffSmcEvents, smcEventMeta, useSmcEventAlerts };
