import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ContextUsageProjection,
  contextCapacityPresentation,
  contextUsageFromEvent,
  contextUsageSnapshot,
  formatContextCapacity,
  latestContextUsage,
  requestedInputTokens,
} from '../../application/packages/core/src/context-usage.ts'

const scope = { contextId: 'ctx', sessionId: 'session', model: 'chosen' }
const timestamp = '2026-12-13T00:00:00Z'
const route = { context_id: scope.contextId, session_id: scope.sessionId }
const queued = (attempt: string, sequence: number) => ({
  topic: 'runtime/model_attempt_state',
  timestamp,
  sequence,
  payload: {
    ...route,
    attempt_id: attempt,
    state: 'queued',
    context_token_budget: { model: scope.model },
    pressure: {
      token_model: 'physical',
      token_scope: 'full-work-prompt',
      token_accuracy: 'usage-calibrated-estimate',
      estimated_tokens: 167145,
    },
  },
})
const receipt = (attempt: string, sequence: number, input: number) => ({
  topic: 'runtime/model_usage',
  timestamp,
  sequence,
  payload: {
    ...route,
    attempt_id: attempt,
    model: 'physical',
    model_binding: { requested_alias: scope.model, physical_model: 'physical', endpoint: 'private' },
    usage: {
      input_tokens: input,
      cached_input_tokens: 120000,
      output_tokens: 351,
      total_tokens: input + 351,
      raw: 'private',
    },
  },
})

test('Dashboard and Desktop use one input measurement before and after reconnect', () => {
  const a = queued('a', 1),
    b = queued('b', 2)
  const late = receipt('a', 5, 99999),
    current = receipt('b', 4, 184331)
  const snapshot = latestContextUsage(
    contextUsageSnapshot(
      [a, b],
      [late, current].map(({ payload, sequence }) => ({ ...payload, timestamp, sequence })),
    ),
    scope,
  )!
  assert.equal(snapshot.accuracy, 'exact')
  assert.equal(snapshot.providerReported, true)
  assert.equal(snapshot.sequence, 2)
  assert.equal(snapshot.inputTokens, 184331)
  assert.equal(formatContextCapacity(snapshot.inputTokens), '180K')
  assert.doesNotMatch(JSON.stringify(snapshot), /private|cached_input_tokens|output_tokens/)
  for (const stream of [
    [a, b, current, late],
    [b, a, late, current],
    [current, late, a, b],
    [a, current, b, late, b],
  ]) {
    const projection = new ContextUsageProjection()
    for (const event of stream) projection.observe(event)
    assert.deepEqual(latestContextUsage(projection.values(), scope), snapshot)
  }
  const pending = contextUsageFromEvent(b)
  assert.equal(latestContextUsage([pending, contextUsageFromEvent(late)], scope)?.inputTokens, 167145)
  assert.equal(latestContextUsage([pending, contextUsageFromEvent(current)], scope)?.inputTokens, 184331)
})

test('Missing receipts, partial usage, other sessions and invalid counts never replace an estimate', () => {
  const a = queued('a', 1),
    result = receipt('a', 2, 0)
  const projection = new ContextUsageProjection()
  projection.observe(a)
  for (const payload of [
    { ...result.payload, usage: { output_tokens: 351, total_tokens: 22222 } },
    { ...result.payload, usage: { input_tokens: -1 } },
    { ...result.payload, usage: { input_tokens: 0.3 } },
    { ...result.payload, usage: { input_tokens: Number.MAX_SAFE_INTEGER + 1 } },
    { ...result.payload, context_id: 'other' },
    { ...result.payload, session_id: 'other' },
    { ...result.payload, attempt_id: 'other' },
    { ...result.payload, model_binding: { requested_alias: 'other', physical_model: 'another' } },
  ])
    projection.observe({ ...result, payload })
  assert.equal(latestContextUsage(projection.values(), scope)?.accuracy, 'usage-calibrated-estimate')
  assert.equal(contextUsageFromEvent({ ...result, topic: 'chat/reply' }), null)
  projection.observe(result)
  assert.equal(latestContextUsage(projection.values(), scope)?.inputTokens, 0)
  assert.equal(latestContextUsage(projection.values(), { ...scope, model: 'missing' }), null)
})

test('A Provider can measure a request even when the local counter was unavailable', () => {
  const first = queued('a', 1),
    next = queued('b', 3)
  const unmeasured = { ...next, payload: { ...next.payload, pressure: undefined } }
  const actual = receipt('b', 4, 91)
  for (const events of [[first, unmeasured, actual], [first, actual, unmeasured], [actual]]) {
    const projection = new ContextUsageProjection()
    for (const event of events) projection.observe(event)
    assert.equal(latestContextUsage(projection.values(), scope)?.inputTokens, 91)
  }
})

test('Total capacity is displayed in binary K. The input ceiling deducts the allowance exactly once', () => {
  for (const reserve of [null, 16384, 32768]) {
    const input = 262144 - (reserve ?? 0)
    const budget = {
      windowTokens: 262144,
      physicalInputTokens: input,
      inputTokens: input,
      outputTokens: reserve,
    }
    const full = contextCapacityPresentation(budget, 184331)
    assert.equal(formatContextCapacity(full.totalTokens!), '256K')
    assert.equal(full.inputRatio, 184331 / 262144)
    const requested = requestedInputTokens('128', full.reservedTokens)
    const saved = contextCapacityPresentation({ ...budget, inputTokens: requested }, 0)
    assert.equal(saved.totalTokens, 131072)
    assert.equal(saved.remainingTokens, 131072 - (reserve ?? 0))
  }
})

test('An output cap without a shared window does not change the input limit when reopening or saving', () => {
  const budget = {
    windowTokens: null,
    physicalInputTokens: 1048576,
    inputTokens: 1048576,
    outputTokens: 65536,
  }
  const full = contextCapacityPresentation(budget, 169651)
  assert.equal(full.totalTokens, 1048576)
  assert.equal(full.reservedRatio, 0)
  const requested = requestedInputTokens('256', full.reservedTokens)
  assert.equal(requested, 262144)
  const saved = contextCapacityPresentation({ ...budget, inputTokens: requested }, 169651)
  assert.equal(formatContextCapacity(saved.totalTokens!), '256K')
  assert.equal(formatContextCapacity(saved.remainingTokens!), '90.3K')
})
