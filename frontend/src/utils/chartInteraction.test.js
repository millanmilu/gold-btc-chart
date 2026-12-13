import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findChartPointAtTime } from './chartHelpers.js';
import { syncIndicatorSeriesData, updateIndicatorTail } from './indicatorSeriesSync.js';
import { formatIndicatorValue } from '../components/chart/canvas/chartFormat.js';
import { processMoveImpl } from '../components/chart-tools/drawingToolMoveProcess.js';

test('indicator series replace the open point and append new points without full history writes', () => {
  const calls = [];
  const series = {
    setData: (data) => calls.push(['set', data.map((p) => p.time)]),
    update: (point) => calls.push(['update', point.time, point.value]),
  };
  const initial = [{ time: 1, value: 10 }, { time: 2, value: 20 }];
  syncIndicatorSeriesData(series, initial);
  updateIndicatorTail(series, { time: 2, value: 21 });
  assert.equal(initial[1].value, 20);
  syncIndicatorSeriesData(series, [{ time: 1, value: 10 }, { time: 2, value: 21 }, { time: 3, value: 30 }]);
  syncIndicatorSeriesData(series, [{ time: 1, value: 10 }, { time: 2, value: 21 }, { time: 4, value: 31 }]);
  syncIndicatorSeriesData(series, [{ time: 1, value: 15 }, { time: 2, value: 21 }, { time: 4, value: 31 }]);
  syncIndicatorSeriesData(series, []);
  assert.deepEqual(calls, [
    ['set', [1, 2]], ['update', 2, 21], ['update', 3, 30],
    ['set', [1, 2, 4]], ['set', [1, 2, 4]], ['set', []],
  ]);
});

test('legend uses the plotted value and reports missing warmup values honestly', () => {
  const def = { type: 'overlay', field: 'sma' };
  const snapshot = { byTime: new Map([[2, 20]]), latest: 20 };
  assert.equal(formatIndicatorValue(def, { time: 2, sma: 99 }, '$', snapshot), '$20.00');
  assert.equal(formatIndicatorValue(def, { time: 1 }, '$', snapshot), '—');
  const daily = [{ time: '2026-12-01' }, { time: '2026-12-02', value: 7 }];
  assert.equal(findChartPointAtTime(daily, { year: 2026, month: 12, day: 2 }).value, 7);
  assert.equal(findChartPointAtTime(daily, '2026-12-03'), undefined);
});

test('rectangle resize keeps the original opposite corner when the dragged corner crosses it', () => {
  const rectangle = { id: 1, startLogical: 10, endLogical: 20, startPrice: 100, endPrice: 50 };
  let drawings = [rectangle];
  const ctx = {
    bodyGestureRef: { current: null },
    dragMovedRef: { current: false },
    dragSnapshotRef: { current: drawings },
    drawingsRef: { current: drawings },
    moveStateRef: { current: { draggingHandle: 'rect:0', selectedDrawingId: 1, dragStartPos: { x: 10, y: 100 } } },
    chartToCoord: (x, y) => ({ x, y }),
    coordToChart: (logical, price) => ({ logical, price }),
    resolvedLogical: (logical) => logical,
    findMagnetSnap: () => null,
    fracForLogical: (logical) => logical - Math.round(logical),
    timeForLogical: (logical) => logical * 60,
    setDrawings: (update) => { drawings = update(drawings); },
    setDragStartPos: () => {},
    setSnapIndicator: () => {},
    svgRectRef: { current: { left: 0, top: 0, measuredAt: performance.now() } },
    timeframeMs: 60000,
    interval: '1m',
  };
  processMoveImpl(10, 100, ctx);
  assert.equal(ctx.dragMovedRef.current, false);
  processMoveImpl(24, 40, ctx);
  processMoveImpl(28, 35, ctx);
  assert.deepEqual(
    [drawings[0].startLogical, drawings[0].startPrice, drawings[0].endLogical, drawings[0].endPrice],
    [20, 50, 28, 35],
  );
});
