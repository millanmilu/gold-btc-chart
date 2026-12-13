import test from 'node:test';
import assert from 'node:assert/strict';
import { advanceSmcAlertTracker, diffSmcEvents } from './smc/smcAlerts.js';

function analysis({ fvgState = 'active', obState = 'active' } = {}) {
  return {
    swings: { bos: [] },
    liquidity: { sweeps: [] },
    mitigatedZones: [
      { type: 'bullish_fvg', time: 10, confirmedTime: 11, top: 105, bottom: 100, state: fvgState },
      { type: 'bullish_ob', time: 20, confirmedTime: 22, top: 99, bottom: 95, state: obState },
    ],
  };
}

test('SMC alerts detect FVG and OB lifecycle transitions by stable zone identity', () => {
  const events = diffSmcEvents(analysis(), analysis({ fvgState: 'filled', obState: 'invalidated' }));
  assert.deepEqual(events.map((event) => event.kind).sort(), ['fvg_fill', 'ob_invalidated']);
});

test('SMC alerts do not fire for newly loaded historical zones', () => {
  const events = diffSmcEvents(null, analysis({ fvgState: 'filled', obState: 'invalidated' }));
  assert.deepEqual(events, []);
});

test('SMC alerts do not repeat an already terminal zone state', () => {
  const terminal = analysis({ fvgState: 'filled', obState: 'invalidated' });
  assert.deepEqual(diffSmcEvents(terminal, terminal), []);
});

test('partial fills and wick-mitigated OBs are not false terminal alerts', () => {
  assert.deepEqual(diffSmcEvents(analysis(), analysis({ fvgState: 'partial', obState: 'mitigated' })), []);
});

test('bear breaks have correct direction; backfill index shifts cannot emit events', () => {
  const before = { ...analysis(), asOfTime: 50, swings: { bos: [{ time: 40, index: 4, direction: 'bear', price: 99, type: 'BOS' }] } };
  const backfill = { ...before, swings: { bos: [{ ...before.swings.bos[0], index: 104 }] } };
  assert.deepEqual(diffSmcEvents(before, backfill), []);
  const next = { ...backfill, asOfTime: 60, swings: { bos: [...backfill.swings.bos,
    { time: 60, index: 105, direction: 'bear', price: 95, type: 'BOS' }] } };
  assert.match(diffSmcEvents(backfill, next)[0].text, /bearish/);
});

test('all new sweeps use sweep time, not swing origin or array order', () => {
  const next = { ...analysis(), liquidity: { sweeps: [
    { time: 2, sweptAt: 60, sweptIndex: 6, price: 99, direction: 'bullish' },
    { time: 1, sweptAt: 55, sweptIndex: 5, price: 110, direction: 'bearish' },
  ] } };
  assert.deepEqual(diffSmcEvents({ ...analysis(), asOfTime: 50 }, next).map((e) => e.time), [60, 55]);
});

test('tracker resets on replay/toggle/symbol/timeframe and suppresses duplicates', () => {
  const init = { analysis: analysis(), scope: 'BTC|1m' };
  const first = advanceSmcAlertTracker(null, init);
  const next = { ...analysis(), swings: { bos: [{ time: 60, index: 6, direction: 'bear', price: 90 }] } };
  const update = { analysis: next, scope: init.scope };
  const emitted = advanceSmcAlertTracker(first, update);
  assert.equal(emitted.events.length, 1);
  assert.equal(advanceSmcAlertTracker(emitted, update).events.length, 0);
  for (const reset of [{ scope: 'BTC|5m' }, { scope: 'ETH|1m' }, { enabled: false }, { isReplaying: true }]) {
    const state = advanceSmcAlertTracker(emitted, { ...update, ...reset });
    assert.deepEqual(state.events, []);
    assert.deepEqual(advanceSmcAlertTracker(state, update).events, []);
  }
});
