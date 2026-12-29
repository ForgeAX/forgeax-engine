export type PinnedSortablePage = {
  readonly id: string;
  readonly closable?: boolean;
};

export function isPinnedPageTab(page: Pick<PinnedSortablePage, 'closable'>): boolean {
  return page.closable === false;
}

/** Keep pinned (non-closable) tabs in a contiguous left group while preserving relative order. */
export function sortPinnedPagesFirst<T extends PinnedSortablePage>(pages: readonly T[]): T[] {
  const pinned: T[] = [];
  const regular: T[] = [];
  for (const page of pages) {
    if (isPinnedPageTab(page)) pinned.push(page);
    else regular.push(page);
  }
  return [...pinned, ...regular];
}

/** Prevent dragging regular tabs ahead of pinned tabs or pinned tabs into the scrollable zone. */
export function clampPageReorderIndex<T extends PinnedSortablePage>(
  pages: readonly T[],
  pageId: string,
  toIndex: number,
): number {
  const fromIndex = pages.findIndex((page) => page.id === pageId);
  if (fromIndex < 0) return -1;
  const fromPage = pages[fromIndex];
  if (!fromPage) return -1;
  const pinnedCount = pages.reduce((count, page) => count + (isPinnedPageTab(page) ? 1 : 0), 0);
  const clampedTarget = Math.max(0, Math.min(pages.length - 1, toIndex));
  if (isPinnedPageTab(fromPage)) {
    return Math.min(clampedTarget, Math.max(0, pinnedCount - 1));
  }
  return Math.max(clampedTarget, pinnedCount);
}

/** Compute exact sticky `left` pixel offsets for consecutive pinned tabs in a horizontal scroll strip. */
export function computePinnedTabOffsets(
  widths: readonly number[],
  gapPx = 0,
): { offsets: number[]; totalWidth: number } {
  const safeGap = Number.isFinite(gapPx) && gapPx > 0 ? gapPx : 0;
  const offsets: number[] = [];
  let cursor = 0;
  for (let index = 0; index < widths.length; index += 1) {
    offsets.push(cursor);
    const rawWidth = widths[index] ?? 0;
    const width = Number.isFinite(rawWidth) && rawWidth > 0 ? rawWidth : 0;
    cursor += width + (index < widths.length - 1 ? safeGap : 0);
  }
  return { offsets, totalWidth: cursor };
}
