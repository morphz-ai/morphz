import assert from 'node:assert/strict'
import test from 'node:test'
import {
  JUMP_TO_LATEST_THRESHOLD_PX,
  PINNED_TO_BOTTOM_THRESHOLD_PX,
  distanceFromBottom,
  isPinnedToBottom,
  shouldShowJumpToLatest,
} from '../src/app/conversationScroll.ts'

test('distanceFromBottom and isPinnedToBottom clamp negative overshoot and enforce 48px floor', () => {
  assert.equal(distanceFromBottom({ scrollTop: 950, scrollHeight: 1000, clientHeight: 100 }), 0)
  assert.equal(distanceFromBottom({ scrollTop: 400, scrollHeight: 1000, clientHeight: 400 }), 200)
  assert.equal(isPinnedToBottom({ scrollTop: 553, scrollHeight: 1000, clientHeight: 400 }), true)
  assert.equal(
    isPinnedToBottom({
      scrollTop: 1000 - 400 - PINNED_TO_BOTTOM_THRESHOLD_PX,
      scrollHeight: 1000,
      clientHeight: 400,
    }),
    false,
  )
})

test('shouldShowJumpToLatest hides on unscrollable or hidden containers and applies hysteresis', () => {
  // Hidden mobile lane (`display: none`) reports 0x0.
  assert.equal(shouldShowJumpToLatest({ scrollTop: 0, scrollHeight: 0, clientHeight: 0 }, true), false)
  // Short conversations that fit within one viewport never show the button.
  assert.equal(shouldShowJumpToLatest({ scrollTop: 0, scrollHeight: 500, clientHeight: 600 }, true), false)

  // Scrolling up past 140px reveals the jump button.
  const farAbove = {
    scrollTop: 2000 - 600 - JUMP_TO_LATEST_THRESHOLD_PX,
    scrollHeight: 2000,
    clientHeight: 600,
  }
  assert.equal(shouldShowJumpToLatest(farAbove, false), true)

  // In the 48..140px band, visibility remains stable instead of flickering.
  const hysteresisBand = { scrollTop: 2000 - 600 - 90, scrollHeight: 2000, clientHeight: 600 }
  assert.equal(shouldShowJumpToLatest(hysteresisBand, false), false)
  assert.equal(shouldShowJumpToLatest(hysteresisBand, true), true)

  // Scrolling back within 48px hides the button again.
  const nearBottom = {
    scrollTop: 2000 - 600 - (PINNED_TO_BOTTOM_THRESHOLD_PX - 1),
    scrollHeight: 2000,
    clientHeight: 600,
  }
  assert.equal(shouldShowJumpToLatest(nearBottom, true), false)
})
