// Virtualization math for the message list (R41.5: responsive past 1,000 messages). Only the
// messages in and near the viewport are rendered; the rest are space, sized by their measured
// height or an estimate until they've been measured.

/** Prefix sums: `offsets[i]` is where item `i` starts, `offsets[count]` the total height. */
export function computeOffsets(count: number, heightOf: (index: number) => number): Float64Array {
  const offsets = new Float64Array(count + 1);
  for (let index = 0; index < count; index++) offsets[index + 1] = (offsets[index] ?? 0) + heightOf(index);
  return offsets;
}

/** The first item whose bottom is below `y`. */
export function indexAt(offsets: Float64Array, y: number): number {
  const count = offsets.length - 1;
  let low = 0;
  let high = Math.max(0, count - 1);
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((offsets[middle + 1] ?? 0) <= y) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** The items to render: those overlapping the viewport, plus `overscan` pixels above and below. End is exclusive. */
export function visibleRange(options: { readonly offsets: Float64Array; readonly scrollTop: number; readonly viewport: number; readonly overscan: number }): { readonly start: number; readonly end: number } {
  const { offsets, scrollTop, viewport, overscan } = options;
  const count = offsets.length - 1;
  if (count <= 0) return { start: 0, end: 0 };
  const start = indexAt(offsets, Math.max(0, scrollTop - overscan));
  const end = Math.min(count, indexAt(offsets, scrollTop + viewport + overscan) + 1);
  return { start, end };
}
