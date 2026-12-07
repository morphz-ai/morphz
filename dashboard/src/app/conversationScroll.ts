export const PINNED_TO_BOTTOM_THRESHOLD_PX = 48
export const JUMP_TO_LATEST_THRESHOLD_PX = 140

export interface ScrollMetrics {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
}

export function distanceFromBottom(metrics: ScrollMetrics): number {
  return Math.max(0, metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight)
}

export function isPinnedToBottom(metrics: ScrollMetrics): boolean {
  return distanceFromBottom(metrics) < PINNED_TO_BOTTOM_THRESHOLD_PX
}

export function shouldShowJumpToLatest(
  metrics: ScrollMetrics,
  currentlyVisible: boolean,
): boolean {
  if (metrics.clientHeight <= 0 || metrics.scrollHeight <= metrics.clientHeight) {
    return false
  }
  const distance = distanceFromBottom(metrics)
  if (distance < PINNED_TO_BOTTOM_THRESHOLD_PX) return false
  if (distance >= JUMP_TO_LATEST_THRESHOLD_PX) return true
  return currentlyVisible
}
