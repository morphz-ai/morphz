const UNZOOMED_WIDTH_TOLERANCE_PX = 2
const KEYBOARD_SETTLE_DELAYS_MS = [120, 360, 600]
const KEYBOARD_SHRINK_THRESHOLD_PX = 80
const OSCILLATION_WINDOW_MS = 500
const OSCILLATION_LIMIT = 4
const OSCILLATION_DEBOUNCE_MS = 150
const SCROLL_SUPPRESS_MS = 300

function usableVisualViewport(target: Window): VisualViewport | undefined {
  const viewport = target.visualViewport
  if (!viewport) return undefined

  // A desktop-style mobile viewport can start at a scale other than one. Width
  // distinguishes that case from intentional pinch zoom without overriding an
  // accessibility gesture.
  return viewport.width + UNZOOMED_WIDTH_TOLERANCE_PX >= target.innerWidth
    ? viewport
    : undefined
}

function isEditableElement(node: Element | null | undefined): boolean {
  if (!node) return false
  const tag = node.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  return Boolean((node as { isContentEditable?: boolean }).isContentEditable)
}

function isTouchOnlyViewport(target: Window): boolean {
  try {
    return Boolean(target.matchMedia?.('(hover: none) and (pointer: coarse)')?.matches)
  } catch {
    return false
  }
}

/** Avoid popping up the soft keyboard uninvited when opening or switching views on touch phones. */
export function shouldAutoFocusTextInput(target: Window = window): boolean {
  return !isTouchOnlyViewport(target)
}

/** Submit on bare Enter on desktop; treat Enter as a newline on touch-only mobile keyboards. */
export function shouldSubmitOnEnter(target: Window = window): boolean {
  return !isTouchOnlyViewport(target)
}

export interface DashboardViewportMetrics {
  top: number
  left: number
  width: number
  height: number
}

export function dashboardViewportMetrics(target: Window): DashboardViewportMetrics {
  const viewport = usableVisualViewport(target)
  if (!viewport) {
    return { top: 0, left: 0, width: target.innerWidth, height: target.innerHeight }
  }
  return {
    top: Math.max(0, viewport.offsetTop),
    left: Math.max(0, viewport.offsetLeft),
    width: viewport.width,
    height: viewport.height,
  }
}

export function installDashboardViewportGuard(
  target: Window = window,
  root: HTMLElement = document.documentElement,
): () => void {
  const viewport = target.visualViewport
  let animationFrame: number | undefined
  let debounceTimer: number | undefined
  const settleTimers = new Set<number>()
  let lastApplied: DashboardViewportMetrics | null = null
  const recentWrites: number[] = []
  let suppressScrollUntilMs = 0
  let pendingRestoreOrigin = false
  let wasKeyboardOpen = false

  const applyMetrics = () => {
    const raw = dashboardViewportMetrics(target)
    const editableFocused = isEditableElement(target.document?.activeElement)
    const keyboardOpen = target.innerHeight - raw.height > KEYBOARD_SHRINK_THRESHOLD_PX
    const keyboardClosed = wasKeyboardOpen && !keyboardOpen
    wasKeyboardOpen = keyboardOpen
    if (keyboardClosed && !editableFocused) {
      pendingRestoreOrigin = true
    }
    const next: DashboardViewportMetrics = {
      // Only follow visual viewport offsets while editing or when the soft
      // keyboard noticeably shrinks the viewport; otherwise iOS Safari's
      // collapsing URL bar can feed non-zero offsets back into `position: fixed`.
      top: editableFocused || keyboardOpen ? Math.round(raw.top) : 0,
      left: editableFocused || keyboardOpen ? Math.round(raw.left) : 0,
      width: Math.round(raw.width),
      height: Math.round(raw.height),
    }

    if (
      lastApplied
      && lastApplied.top === next.top
      && lastApplied.left === next.left
      && lastApplied.width === next.width
      && lastApplied.height === next.height
    ) {
      return
    }

    if (!lastApplied || lastApplied.top !== next.top) {
      root.style.setProperty('--morphz-visual-top', `${next.top}px`)
    }
    if (!lastApplied || lastApplied.left !== next.left) {
      root.style.setProperty('--morphz-visual-left', `${next.left}px`)
    }
    if (!lastApplied || lastApplied.width !== next.width) {
      root.style.setProperty('--morphz-visual-width', `${next.width}px`)
    }
    if (!lastApplied || lastApplied.height !== next.height) {
      root.style.setProperty('--morphz-visual-height', `${next.height}px`)
    }
    lastApplied = next

    const now = Date.now()
    recentWrites.push(now)
    while (recentWrites.length > 0 && now - recentWrites[0]! > OSCILLATION_WINDOW_MS) {
      recentWrites.shift()
    }
  }

  const restoreOrigin = () => {
    // Only snap stale scroll back to (0, 0) once editing has finished. Calling
    // `scrollTo(0, 0)` from resize/scroll handlers triggers an infinite layout
    // & visualViewport resize flicker loop in mobile Safari.
    const usable = usableVisualViewport(target)
    const raw = dashboardViewportMetrics(target)
    const keyboardOpen = target.innerHeight - raw.height > KEYBOARD_SHRINK_THRESHOLD_PX
    if (
      !isEditableElement(target.document?.activeElement)
      && usable
      && !keyboardOpen
      && (target.scrollX !== 0 || target.scrollY !== 0 || usable.offsetTop > 0 || usable.offsetLeft > 0)
    ) {
      suppressScrollUntilMs = Date.now() + SCROLL_SUPPRESS_MS
      target.scrollTo(0, 0)
    }
  }

  const flush = () => {
    const shouldRestoreOrigin = pendingRestoreOrigin
    pendingRestoreOrigin = false
    applyMetrics()
    if (shouldRestoreOrigin || pendingRestoreOrigin) {
      pendingRestoreOrigin = false
      restoreOrigin()
    }
  }

  const scheduleSync = (shouldRestoreOrigin: boolean) => {
    pendingRestoreOrigin = pendingRestoreOrigin || shouldRestoreOrigin
    const now = Date.now()
    while (recentWrites.length > 0 && now - recentWrites[0]! > OSCILLATION_WINDOW_MS) {
      recentWrites.shift()
    }
    if (recentWrites.length >= OSCILLATION_LIMIT || debounceTimer !== undefined) {
      if (animationFrame !== undefined) {
        target.cancelAnimationFrame(animationFrame)
        animationFrame = undefined
      }
      if (debounceTimer !== undefined) target.clearTimeout(debounceTimer)
      debounceTimer = target.setTimeout(() => {
        debounceTimer = undefined
        flush()
      }, OSCILLATION_DEBOUNCE_MS)
      return
    }
    if (animationFrame !== undefined) target.cancelAnimationFrame(animationFrame)
    animationFrame = target.requestAnimationFrame(() => {
      animationFrame = undefined
      flush()
    })
  }

  const onViewportChange = () => scheduleSync(false)
  const onScrollChange = () => {
    if (Date.now() < suppressScrollUntilMs) return
    scheduleSync(false)
  }

  const settleAfterFocus = () => {
    scheduleSync(true)
    for (const delay of KEYBOARD_SETTLE_DELAYS_MS) {
      const timer = target.setTimeout(() => {
        settleTimers.delete(timer)
        scheduleSync(true)
      }, delay)
      settleTimers.add(timer)
    }
  }

  target.addEventListener('resize', onViewportChange)
  target.addEventListener('orientationchange', settleAfterFocus)
  target.addEventListener('scroll', onScrollChange)
  target.document.addEventListener('focusin', onViewportChange)
  target.document.addEventListener('focusout', settleAfterFocus)
  viewport?.addEventListener('resize', onViewportChange)
  viewport?.addEventListener('scroll', onScrollChange)
  flush()

  return () => {
    pendingRestoreOrigin = false
    if (animationFrame !== undefined) target.cancelAnimationFrame(animationFrame)
    if (debounceTimer !== undefined) target.clearTimeout(debounceTimer)
    for (const timer of settleTimers) target.clearTimeout(timer)
    target.removeEventListener('resize', onViewportChange)
    target.removeEventListener('orientationchange', settleAfterFocus)
    target.removeEventListener('scroll', onScrollChange)
    target.document.removeEventListener('focusin', onViewportChange)
    target.document.removeEventListener('focusout', settleAfterFocus)
    viewport?.removeEventListener('resize', onViewportChange)
    viewport?.removeEventListener('scroll', onScrollChange)
    root.style.removeProperty('--morphz-visual-top')
    root.style.removeProperty('--morphz-visual-left')
    root.style.removeProperty('--morphz-visual-width')
    root.style.removeProperty('--morphz-visual-height')
  }
}
