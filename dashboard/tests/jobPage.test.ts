import assert from 'node:assert/strict'
import test from 'node:test'
import { mergeJobPage } from '../src/app/jobPage.ts'

test('Job head invalidations preserve accepted older pages and committed revisions', () => {
  const before = [
    { id: 'head', revision: 5, status: 'cancelled' },
    { id: 'older', revision: 2, status: 'succeeded' },
  ]
  const next = mergeJobPage(
    before,
    [
      { id: 'new', revision: 1, status: 'queued' },
      { id: 'head', revision: 4, status: 'running' },
    ],
    true,
  )
  assert.deepEqual(
    next.map(row => row.id),
    ['new', 'head', 'older'],
  )
  assert.equal(next[1].status, 'cancelled')
  assert.deepEqual(
    mergeJobPage(next, [{ id: 'page-2', revision: 1, status: 'succeeded' }]).map(row => row.id),
    ['new', 'head', 'older', 'page-2'],
  )
})

test('invalid Job receipts cannot become accepted state', () => {
  for (const revision of [0, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1])
    assert.throws(() => mergeJobPage([], [{ id: 'job', revision }]))
})
