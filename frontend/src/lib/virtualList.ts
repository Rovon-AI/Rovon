export interface VirtualWindow {
  startIndex: number;
  endIndex: number;
  totalHeight: number;
}

/**
 * Compute the visible slice `[startIndex, endIndex)` for a fixed-height virtualized list.
 */
export function computeVirtualWindow(
  scrollTop: number,
  viewportHeight: number,
  totalCount: number,
  rowHeight: number,
  overscan: number,
): VirtualWindow {
  if (totalCount <= 0 || rowHeight <= 0) {
    return { startIndex: 0, endIndex: 0, totalHeight: 0 };
  }

  const safeScrollTop = Math.max(0, scrollTop);
  const safeViewport = Math.max(rowHeight, viewportHeight);
  const visibleStart = Math.floor(safeScrollTop / rowHeight);
  const visibleEnd = Math.ceil((safeScrollTop + safeViewport) / rowHeight);

  const startIndex = Math.max(0, visibleStart - overscan);
  const endIndex = Math.min(totalCount, visibleEnd + overscan);

  return {
    startIndex,
    endIndex,
    totalHeight: totalCount * rowHeight,
  };
}

/**
 * Return the minimum scroll offset needed to bring `index` into view, or `null` if already visible.
 */
export function computeScrollTargetForIndex(
  index: number,
  scrollTop: number,
  viewportHeight: number,
  rowHeight: number,
): number | null {
  if (index < 0 || rowHeight <= 0 || viewportHeight <= 0) {
    return null;
  }

  const itemTop = index * rowHeight;
  const itemBottom = itemTop + rowHeight;
  const viewBottom = scrollTop + viewportHeight;

  if (itemTop < scrollTop) {
    return itemTop;
  }
  if (itemBottom > viewBottom) {
    return Math.max(0, itemBottom - viewportHeight);
  }
  return null;
}

/**
 * Compute the scrollTop offset that places `index` flush at the top edge of the list.
 */
export function computePinnedTopScrollOffset(index: number, rowHeight: number): number {
  if (index <= 0 || rowHeight <= 0) {
    return 0;
  }
  return index * rowHeight;
}
