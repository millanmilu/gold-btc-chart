// Lightweight Charts can replace the active point or append one without
// rebuilding the entire time scale. Keep a snapshot to distinguish real tail
// changes from prepends, replay seeks, parameter changes and history repairs.
const appliedData = new WeakMap();
const mutableTails = new WeakSet();

function samePoint(a, b) {
  return a.time === b.time && a.value === b.value && a.color === b.color;
}

export function syncIndicatorSeriesData(series, data) {
  if (!series) return;
  const next = Array.isArray(data) ? data : [];
  const previous = appliedData.get(series);
  if (previous?.length && (next.length === previous.length || next.length === previous.length + 1)) {
    const prefix = next.length > previous.length ? previous.length : previous.length - 1;
    let index = 0;
    while (index < prefix && samePoint(previous[index], next[index])) index += 1;
    if (index === prefix) {
      const tail = next.at(-1);
      if (next.length > previous.length || !samePoint(previous.at(-1), tail)) {
        const canUpdate = next.length > previous.length
          ? tail.time > previous.at(-1).time
          : tail.time === previous.at(-1).time;
        if (canUpdate) {
          series.update(tail);
          appliedData.set(series, next);
          mutableTails.delete(series);
          return;
        }
      } else {
        return;
      }
    }
  }
  if (!next.length && previous?.length === 0) return;
  series.setData(next);
  appliedData.set(series, next);
  mutableTails.delete(series);
}

// Update only a point already represented in the full data snapshot.
export function updateIndicatorTail(series, point) {
  let data = appliedData.get(series);
  const tail = data?.at(-1);
  if (!tail || tail.time !== point.time || tail.value === point.value) return;
  series.update(point);
  if (!mutableTails.has(series)) {
    data = data.slice();
    appliedData.set(series, data);
    mutableTails.add(series);
  }
  data[data.length - 1] = point;
}
