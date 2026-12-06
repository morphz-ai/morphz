import assert from 'node:assert/strict'
import test from 'node:test'

import {
  dashboardViewportMetrics,
  installDashboardViewportGuard,
  shouldAutoFocusTextInput,
} from '../src/app/dashboardViewport.ts'

test('Dashboard bounds itself to the unzoomed visual viewport', () => {
  const target = {
    innerWidth: 390,
    innerHeight: 844,
    visualViewport: {
      width: 390,
      height: 503.75,
      offsetTop: 287.5,
      offsetLeft: 0,
    },
  } as Window

  assert.deepEqual(dashboardViewportMetrics(target), {
    top: 287.5,
    left: 0,
    width: 390,
    height: 503.75,
  })
})

test('Dashboard does not reinterpret an intentional pinch zoom as keyboard chrome', () => {
  const target = {
    innerWidth: 390,
    innerHeight: 844,
    visualViewport: {
      width: 260,
      height: 560,
      offsetTop: 120,
      offsetLeft: 45,
    },
  } as Window

  assert.deepEqual(dashboardViewportMetrics(target), {
    top: 0,
    left: 0,
    width: 390,
    height: 844,
  })
})

test('installDashboardViewportGuard avoids redundant writes, scrollTo feedback loops, and rapid oscillation', () => {
  type Listener = () => void
  const winListeners = new Map<string, Set<Listener>>()
  const docListeners = new Map<string, Set<Listener>>()
  const vpListeners = new Map<string, Set<Listener>>()
  let rafId = 1
  const pendingRafs = new Map<number, () => void>()
  let timerId = 1
  const pendingTimers = new Map<number, () => void>()

  const styleWrites: Array<{ prop: string; value: string }> = []
  let scrollToCalls = 0
  let activeTag = ''
  const fakeWindow = {
    innerWidth: 390,
    innerHeight: 844,
    scrollX: 0,
    scrollY: 0,
    visualViewport: {
      width: 390,
      height: 844,
      offsetTop: 12,
      offsetLeft: 0,
      addEventListener: (name: string, fn: Listener) => {
        const set = vpListeners.get(name) ?? new Set()
        set.add(fn)
        vpListeners.set(name, set)
      },
      removeEventListener: (name: string, fn: Listener) => {
        vpListeners.get(name)?.delete(fn)
      },
    },
    document: {
      get activeElement() {
        return activeTag ? { tagName: activeTag } : null
      },
      addEventListener: (name: string, fn: Listener) => {
        const set = docListeners.get(name) ?? new Set()
        set.add(fn)
        docListeners.set(name, set)
      },
      removeEventListener: (name: string, fn: Listener) => {
        docListeners.get(name)?.delete(fn)
      },
    },
    addEventListener: (name: string, fn: Listener) => {
      const set = winListeners.get(name) ?? new Set()
      set.add(fn)
      winListeners.set(name, set)
    },
    removeEventListener: (name: string, fn: Listener) => {
      winListeners.get(name)?.delete(fn)
    },
    requestAnimationFrame: (cb: () => void) => {
      const id = rafId++
      pendingRafs.set(id, cb)
      return id
    },
    cancelAnimationFrame: (id: number) => {
      pendingRafs.delete(id)
    },
    setTimeout: (cb: () => void) => {
      const id = timerId++
      pendingTimers.set(id, cb)
      return id
    },
    clearTimeout: (id: number) => {
      pendingTimers.delete(id)
    },
    scrollTo: () => {
      scrollToCalls += 1
      fakeWindow.scrollX = 0
      fakeWindow.scrollY = 0
      for (const fn of winListeners.get('scroll') ?? []) fn()
    },
  } as unknown as Window

  const fakeRoot = {
    style: {
      setProperty: (prop: string, value: string) => { styleWrites.push({ prop, value }) },
      removeProperty: () => {},
    },
  } as unknown as HTMLElement

  const flushRafs = () => {
    const batch = [...pendingRafs.entries()]
    pendingRafs.clear()
    for (const [, fn] of batch) fn()
  }

  const cleanup = installDashboardViewportGuard(fakeWindow, fakeRoot)
  // Initial mount ignores non-keyboard toolbar offsetTop=12 and writes integer pixels once.
  assert.deepEqual(styleWrites, [
    { prop: '--morphz-visual-top', value: '0px' },
    { prop: '--morphz-visual-left', value: '0px' },
    { prop: '--morphz-visual-width', value: '390px' },
    { prop: '--morphz-visual-height', value: '844px' },
  ])
  styleWrites.length = 0

  // Sub-pixel / duplicate resizes and window scrolls while focused never call scrollTo or rewrite unchanged values.
  activeTag = 'TEXTAREA'
  for (const fn of docListeners.get('focusin') ?? []) fn()
  flushRafs()
  assert.deepEqual(styleWrites, [{ prop: '--morphz-visual-top', value: '12px' }])
  styleWrites.length = 0

  fakeWindow.scrollY = 20
  ;(fakeWindow as unknown as { visualViewport: { height: number } }).visualViewport.height = 844.4
  for (const fn of vpListeners.get('resize') ?? []) fn()
  flushRafs()
  assert.equal(styleWrites.length, 0)
  assert.equal(scrollToCalls, 0)

  // Blur + focusout restores origin once and ignores recursive scroll events during cooldown.
  // Even if a resize event arrives before the scheduled rAF runs, the pending origin restore
  // is preserved instead of being overwritten by `scheduleSync(false)`.
  activeTag = ''
  for (const fn of docListeners.get('focusout') ?? []) fn()
  ;(fakeWindow as unknown as { visualViewport: { height: number } }).visualViewport.height = 845
  for (const fn of vpListeners.get('resize') ?? []) fn()
  flushRafs()
  assert.equal(scrollToCalls, 1)

  // Rapid alternating height oscillation hits oscillation damper and stops immediate rAF thrashing.
  for (let i = 0; i < 6; i++) {
    ;(fakeWindow as unknown as { visualViewport: { height: number } }).visualViewport.height = i % 2 === 0 ? 700 : 844
    for (const fn of vpListeners.get('resize') ?? []) fn()
    flushRafs()
  }
  assert.ok(styleWrites.length <= 5, `expected oscillation damper to cap writes, got ${styleWrites.length}`)
  assert.ok(pendingTimers.size > 0, 'expected debounced settle timer while oscillating')

  cleanup()
})

test('shouldAutoFocusTextInput suppresses auto-focus on coarse touch screens and allows desktop', () => {
  assert.equal(
    shouldAutoFocusTextInput({ matchMedia: () => ({ matches: true }) } as unknown as Window),
    false,
  )
  assert.equal(
    shouldAutoFocusTextInput({ matchMedia: () => ({ matches: false }) } as unknown as Window),
    true,
  )
})
