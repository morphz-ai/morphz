import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildExecutionTargetLabelMap,
  buildToolTimeline,
  executionTargetIds,
  executionTargetLabel,
  filterRevokedEdgeTargets,
  isCloudSandboxTarget,
  isLocalExecutionTargetReady,
  nextCloudSandboxSleepCheckAtMs,
  resolveCloudSandboxPhase,
  resolveExecutionTargetStatus,
  toolCallTargetIds,
  type ToolTimelineEvent,
} from '../src/app/executionTools.ts'
import { assistantToolCalls } from '../src/app/presentation.ts'

const rejectedBatchId = 'context_tx_batch_rejected'
function rejectedContextBatch(attempt: string, ids: string[], explicitReceiptIds = false): ToolTimelineEvent[] {
  const route = { context_id: 'context-test', session_id: 'session-test', attempt_id: attempt }
  return [{
    timestamp: '2026-09-18T15:46:32.724Z',
    topic: 'chat/assistant_call',
    payload: {
      ...route,
      tool_calls: ids.map(id => ({ id, type: 'function', function: {
        name: 'context_tx', arguments: JSON.stringify({ transaction: `(context-tx (base-version 577) (reason "${id}"))` }),
      } })),
      rejected_context_tx_ids: ids,
      continuation_tool_calls: [{ id: rejectedBatchId, type: 'function', function: {
        name: 'context_tx', arguments: '{"runtime_rejected_batch":true,"status":"budget-exhausted"}',
      } }],
    },
  }, {
    timestamp: '2026-09-18T15:46:32.733Z',
    topic: 'runtime/tool_calls_selected',
    payload: { ...route, calls: [], requested_count: ids.length, rejected_count: ids.length },
  }, {
    timestamp: '2026-09-18T15:46:32.739Z',
    type: 'tool_output',
    topic: 'chat/tool_output',
    payload: {
      ...route, tool_call_id: rejectedBatchId, tool_name: 'context_tx', tool_status: 'rejected',
      context_tx_status: 'budget-exhausted', text: `CONTEXT_TX_BUDGET_EXHAUSTED: ${attempt}`,
      ...(explicitReceiptIds ? { rejected_context_tx_ids: ids } : {}),
    },
  }]
}

test('historical Context budget rejection is one rejected request, not a running request plus a synthetic call', () => {
  const events = rejectedContextBatch('activation-a', ['call-original'])
  // The view uses assistantToolCalls for the card count, not the timeline size.
  assert.deepEqual(assistantToolCalls(events[0].payload).map(call => call.id), ['call-original'])
  const timeline = buildToolTimeline(events)
  assert.equal(timeline.length, 1)
  assert.equal(timeline[0].id, 'call-original')
  assert.equal(timeline[0].status, 'rejected')
  assert.equal(timeline[0].result, 'CONTEXT_TX_BUDGET_EXHAUSTED: activation-a')
  assert.equal(timeline[0].timestamp, events[0].timestamp)
  assert.match(timeline[0].arguments, /base-version 577/)
})

test('two genuinely requested Context transactions remain two rejected calls', () => {
  const events = rejectedContextBatch('activation-a', ['call-one', 'call-two'], true)
  assert.equal(assistantToolCalls(events[0].payload).length, 2)
  const timeline = buildToolTimeline(events)
  assert.deepEqual(timeline.map(call => [call.id, call.status]), [
    ['call-one', 'rejected'], ['call-two', 'rejected'],
  ])
  assert.notEqual(timeline[0].arguments, timeline[1].arguments)
})

test('rejection receipts resolve only their exact attempt and leave independent work running', () => {
  const first = rejectedContextBatch('activation-a', ['call-one'])
  const second = rejectedContextBatch('activation-b', ['call-two'])
  // Interleaved requests, with only the second receipt available.
  const pending = buildToolTimeline([first[0], second[0], second[2]])
  assert.equal(pending.find(call => call.id === 'call-one')?.status, 'running')
  assert.equal(pending.find(call => call.id === 'call-two')?.status, 'rejected')
  const finished = buildToolTimeline([first[0], second[0], second[2], first[2]])
  assert.equal(finished.length, 2)
  assert.equal(finished.find(call => call.id === 'call-one')?.result, 'CONTEXT_TX_BUDGET_EXHAUSTED: activation-a')
  assert.equal(finished.find(call => call.id === 'call-two')?.result, 'CONTEXT_TX_BUDGET_EXHAUSTED: activation-b')
})

test('late history loading recovers original arguments without reverting a rejection', () => {
  const events = rejectedContextBatch('activation-a', ['call-original'])
  const timeline = buildToolTimeline([events[2], events[0]])
  assert.equal(timeline.length, 1)
  assert.equal(timeline[0].status, 'rejected')
  assert.match(timeline[0].arguments, /base-version 577/)
})

test('new rejection receipts retain original identity when the request page is absent', () => {
  const events = rejectedContextBatch('activation-a', ['call-original'], true)
  const timeline = buildToolTimeline([events[2]])
  assert.equal(timeline.length, 1)
  assert.equal(timeline[0].id, 'call-original')
  assert.equal(timeline[0].status, 'rejected')
})

test('missing rejection lineage is not guessed from the tool name or nearby timestamp', () => {
  const events = rejectedContextBatch('activation-a', ['call-original'])
  delete events[0].payload.rejected_context_tx_ids
  const timeline = buildToolTimeline(events)
  assert.equal(timeline.find(call => call.id === 'call-original')?.status, 'running')
  assert.equal(timeline.find(call => call.id === rejectedBatchId)?.status, 'rejected')
  assert.equal(assistantToolCalls(events[0].payload).length, 2)
})

test('rejection lineage never crosses Context or Session boundaries', () => {
  for (const field of ['context_id', 'session_id', 'attempt_id']) {
    const events = rejectedContextBatch('activation-a', ['call-original'], true)
    events[2].payload[field] = 'another-route'
    const timeline = buildToolTimeline(events)
    assert.equal(timeline.find(call => call.id === 'call-original')?.status, 'running')
  }
})

test('selection lineage and activation routes recover historical receipts without the Assistant page', () => {
  const events = rejectedContextBatch('activation-a', ['call-original'])
  events[1].payload.rejected_context_tx_ids = ['call-original']
  for (const event of events) {
    event.payload.activation_id = event.payload.attempt_id
    delete event.payload.attempt_id
  }
  assert.deepEqual(buildToolTimeline(events.slice(1)).map(call => [call.id, call.status]), [
    ['call-original', 'rejected'],
  ])
})

test('a lookalike continuation is not hidden without the Runtime batch marker', () => {
  const events = rejectedContextBatch('activation-a', ['call-original'])
  events[0].payload.continuation_tool_calls = [{
    id: rejectedBatchId, name: 'context_tx', arguments: '{"transaction":"(context-tx)"}',
  }]
  assert.equal(assistantToolCalls(events[0].payload).length, 2)
})

test('a batch receipt cannot relabel a physical tool even with claimed rejection IDs', () => {
  const events = rejectedContextBatch('activation-a', ['call-original'], true)
  events[0].payload.tool_calls = [{ id: 'call-original', name: 'read', arguments: '{"path":"evidence"}' }]
  const timeline = buildToolTimeline(events)
  assert.equal(timeline.find(call => call.id === 'call-original')?.status, 'running')
  assert.equal(timeline.find(call => call.id === rejectedBatchId)?.status, 'rejected')
})

test('Assistant Calls are joined to durable Tool Outputs by tool_call_id', () => {
  const timeline = buildToolTimeline([{
    timestamp: '2026-07-28T02:35:10Z',
    topic: 'chat/assistant_call',
    payload: {
      tool_calls: [{
        id: 'call-read',
        type: 'function',
        function: { name: 'read', arguments: '{"path":"chapters/005.md"}' },
      }, {
        id: 'call-list',
        type: 'function',
        function: { name: 'list_files', arguments: '{"path":"chapters"}' },
      }],
    },
  }, {
    timestamp: '2026-07-28T02:35:11Z',
    topic: 'chat/tool_output',
    payload: {
      tool_call_id: 'call-read',
      tool_name: 'read',
      tool_status: 'success',
      text: 'chapter body',
    },
  }, {
    timestamp: '2026-07-28T02:35:12Z',
    topic: 'chat/tool_output',
    payload: {
      tool_call_id: 'call-list',
      tool_name: 'list_files',
      tool_status: 'error',
      text: 'directory unavailable',
    },
  }])

  assert.deepEqual(timeline.map(call => ({
    id: call.id,
    name: call.name,
    status: call.status,
    result: call.result,
  })), [{
    id: 'call-read',
    name: 'read',
    status: 'success',
    result: 'chapter body',
  }, {
    id: 'call-list',
    name: 'list_files',
    status: 'error',
    result: 'directory unavailable',
  }])
})

test('a selected call remains running until its Tool Output arrives', () => {
  assert.equal(buildToolTimeline([{
    timestamp: '2026-07-28T02:35:10Z',
    topic: 'runtime/tool_calls_selected',
    payload: {
      calls: [{ id: 'call-pending', name: 'exec', arguments: '{"command":"cargo test"}' }],
    },
  }])[0]?.status, 'running')
})

test('a successful background launch remains running until its durable Job terminates', () => {
  const launchEvents = [{
    timestamp: '2026-08-18T14:32:00Z',
    topic: 'chat/assistant_call',
    payload: {
      tool_calls: [{
        id: 'call-background',
        type: 'function',
        function: { name: 'exec', arguments: '{"command":"./morphz exec benchmark","background":true}' },
      }],
    },
  }, {
    timestamp: '2026-08-18T14:32:01Z',
    type: 'tool_output',
    topic: 'chat/tool_output',
    payload: {
      tool_call_id: 'call-background',
      tool_name: 'exec',
      tool_status: 'success',
      execution: 'background',
      task_id: 'job-background',
      task_status: 'running',
      text: 'background task started',
    },
  }]

  const running = buildToolTimeline(launchEvents)
  assert.equal(running.length, 1)
  assert.equal(running[0]?.status, 'running')
  assert.equal(running[0]?.backgroundTaskId, 'job-background')

  const completed = buildToolTimeline([...launchEvents, {
    timestamp: '2026-08-18T14:42:01Z',
    type: 'tool_output',
    topic: 'chat/tool_output',
    payload: {
      tool_call_id: 'call-background:background',
      tool_name: 'exec/background',
      tool_status: 'succeeded',
      task_id: 'job-background',
      task_status: 'succeeded',
      text: 'background task completed',
    },
  }])
  assert.equal(completed.length, 1)
  assert.equal(completed[0]?.id, 'call-background')
  assert.equal(completed[0]?.status, 'succeeded')
  assert.equal(completed[0]?.result, 'background task completed')
})

test('a truncated Runtime preview never replaces complete Assistant Call arguments', () => {
  const completeArguments = JSON.stringify({
    content: 'x'.repeat(6_000),
    mode: 'create',
    path: 'chapters/012.md',
  })
  const timeline = buildToolTimeline([{
    timestamp: '2026-07-28T02:35:10Z',
    topic: 'chat/assistant_call',
    payload: {
      tool_calls: [{
        id: 'call-write',
        type: 'function',
        function: { name: 'write', arguments: completeArguments },
      }],
    },
  }, {
    timestamp: '2026-07-28T02:35:11Z',
    topic: 'runtime/tool_calls_selected',
    payload: {
      calls: [{
        id: 'call-write',
        name: 'write',
        arguments: '{\n  "content": "xxxxxxxx\n… <参数预览已截断，共 6049 字符>',
        arguments_chars: 6049,
        truncated: true,
      }],
    },
  }, {
    timestamp: '2026-07-28T02:35:12Z',
    type: 'tool_output',
    topic: 'chat/tool_output',
    payload: {
      tool_call_id: 'call-write',
      tool_name: 'write',
      tool_status: 'success',
      text: 'created chapters/012.md',
    },
  }])

  assert.equal(timeline[0]?.arguments, completeArguments)
  assert.equal(timeline[0]?.truncated, undefined)
  assert.equal(JSON.parse(timeline[0]?.arguments ?? '{}').path, 'chapters/012.md')
})

test('domain-specific Runtime Tool Outputs terminate the selected call', () => {
  const timeline = buildToolTimeline([{
    timestamp: '2026-07-28T02:35:10Z',
    type: 'assistant_call',
    topic: 'runtime/tool_calls_selected',
    payload: {
      calls: [{
        id: 'call-transfer',
        name: 'transfer',
        arguments: '{"source":{"path":"build.zip"},"destination":{"target_id":"target-server","path":"/tmp/build.zip"}}',
      }],
    },
  }, {
    timestamp: '2026-07-28T02:35:12Z',
    type: 'tool_output',
    topic: 'runtime/artifact_transfer_completed',
    payload: {
      tool_call_id: 'call-transfer',
      tool_name: 'transfer',
      tool_status: 'success',
      text: 'transfer completed',
    },
  }])

  assert.equal(timeline[0]?.status, 'success')
  assert.equal(timeline[0]?.result, 'transfer completed')
})

test('persisted continuation calls recover a completed list_skills result', () => {
  const timeline = buildToolTimeline([{
    timestamp: '2026-07-28T02:35:10Z',
    type: 'assistant_call',
    topic: 'chat/assistant_call',
    payload: {
      continuation_tool_calls: [{
        id: 'call-list-skills',
        type: 'function',
        function: { name: 'list_skills', arguments: '{}' },
      }],
    },
  }, {
    timestamp: '2026-07-28T02:35:11Z',
    type: 'tool_output',
    topic: 'chat/tool_output',
    payload: {
      tool_call_id: 'call-list-skills',
      tool_name: 'list_skills',
      tool_status: 'success',
      text: 'agent-reach\nsmart-search',
    },
  }])

  assert.deepEqual(timeline.map(call => ({
    name: call.name,
    status: call.status,
    result: call.result,
  })), [{
    name: 'list_skills',
    status: 'success',
    result: 'agent-reach\nsmart-search',
  }])
})

test('remote target identities are projected without labelling the local target', () => {
  assert.deepEqual(executionTargetIds('{"path":"src/lib.rs","target":"target-server"}'), ['target-server'])
  assert.deepEqual(executionTargetIds('{"path":"src/lib.rs","target":"target-default"}'), [])
  assert.deepEqual(executionTargetIds('{"path":"src/lib.rs"}'), [])
})

test('artifact transfer exposes both non-local endpoints', () => {
  assert.deepEqual(executionTargetIds(JSON.stringify({
    source: { target_id: 'target-default', path: 'dist/app' },
    destination: { target_id: 'target-server', path: '/srv/app' },
  })), ['target-server'])
})

test('managed SSH targets use their operator-facing SSH destination', () => {
  assert.equal(executionTargetLabel({
    id: 'target-ssh-internal',
    kind: 'managed_ssh',
    name: 'SSH featurize@workspace.featurize.cn:47557',
    metadata: {
      host: 'workspace.featurize.cn',
      user: 'featurize',
      port: 47_557,
    },
  }), 'featurize@workspace.featurize.cn:47557')
  assert.equal(executionTargetLabel({
    id: 'target-ssh-internal',
    kind: 'managed_ssh',
    name: 'SSH 39.102.208.61',
    metadata: {
      host: '39.102.208.61',
      user: 'shafreeck',
      port: 22,
    },
  }), 'shafreeck@39.102.208.61')
})

test('managed SSH target labels retain a readable legacy fallback', () => {
  assert.equal(executionTargetLabel({
    id: 'target-ssh-internal',
    kind: 'managed_ssh',
    name: 'SSH root@39.102.208.61:22',
  }), 'root@39.102.208.61')
})

test('hosted artifact-transfer-only target-default is never treated as ready local execution', () => {
  assert.equal(isLocalExecutionTargetReady(undefined), false)
  assert.equal(isLocalExecutionTargetReady({
    id: 'target-default',
    status: 'online',
    capabilities: ['transfer'],
    metadata: { availability: 'artifact_transfer_only' },
  }), false)
  assert.equal(isLocalExecutionTargetReady({
    id: 'target-default',
    status: 'online',
    capabilities: ['transfer'],
  }), false)
  assert.equal(isLocalExecutionTargetReady({
    id: 'target-default',
    status: 'online',
    capabilities: [],
  }), false)
  assert.equal(isLocalExecutionTargetReady({
    id: 'target-default',
    status: 'online',
    capabilities: ['exec', 'read', 'write', 'transfer'],
    metadata: { availability: 'disabled_by_configuration' },
  }), false)
  assert.equal(isLocalExecutionTargetReady({
    id: 'target-default',
    status: 'offline',
    capabilities: ['exec', 'read', 'write', 'transfer'],
  }), false)
  assert.equal(isLocalExecutionTargetReady({
    id: 'target-default',
    status: 'disabled',
    capabilities: ['exec', 'read', 'write', 'transfer'],
  }), false)
  assert.equal(isLocalExecutionTargetReady({
    id: 'target-default',
    status: 'online',
    capabilities: ['exec', 'read', 'write', 'transfer'],
  }), true)
})

test('edge execution target labels differentiate Cloud Sandbox, named hosts, and same-named computers', () => {
  const targets = [
    {
      id: 'target-node_mac1-workspace',
      kind: 'edge_node',
      name: 'Edge Workspace',
      platform: 'macos-aarch64',
      provider_node_id: 'node_mac1',
    },
    {
      id: 'target-node_sb1-workspace',
      kind: 'edge_node',
      name: 'Edge Workspace',
      platform: 'linux-x86_64',
      provider_node_id: 'node_sb1',
    },
    {
      id: 'target-node_mac2-workspace',
      kind: 'edge_node',
      name: 'mini-m4',
      platform: 'macos-aarch64',
      provider_node_id: 'node_a1b2',
    },
    {
      id: 'target-node_mac3-workspace',
      kind: 'edge_node',
      name: 'mini-m4',
      platform: 'macos-aarch64',
      provider_node_id: 'node_c3d4',
    },
    {
      id: 'target-node_lin1-workspace',
      kind: 'edge_node',
      name: 'build-box',
      platform: 'linux-x86_64',
      provider_node_id: 'node_e5f6',
    },
    {
      id: 'target-node_lin2-workspace',
      kind: 'edge_node',
      name: 'build-box',
      platform: 'macos-aarch64',
      provider_node_id: 'node_9988',
    },
  ]

  const nodeNamesById = new Map([
    ['node_mac1', 'Morphz Edge Node'],
    ['node_sb1', 'Cloud Sandbox'],
  ])
  const labels = buildExecutionTargetLabelMap(targets, {
    nodeNamesById,
    cloudSandboxNodeId: 'node_sb1',
  })

  assert.equal(labels.get('target-node_mac1-workspace'), 'Edge · mac1')
  assert.equal(labels.get('target-node_sb1-workspace'), 'Cloud Sandbox')
  assert.equal(labels.get('target-node_mac2-workspace'), 'mini-m4 · a1b2')
  assert.equal(labels.get('target-node_mac3-workspace'), 'mini-m4 · c3d4')
  assert.equal(labels.get('target-node_lin1-workspace'), 'build-box · Linux')
  assert.equal(labels.get('target-node_lin2-workspace'), 'build-box · macOS')
  assert.equal(
    executionTargetLabel(
      { id: 't-sb', kind: 'edge_node', name: 'Edge Workspace', platform: 'linux-x86_64', provider_node_id: 'node_sb_only' },
      { cloudSandboxNodeId: 'node_sb_only' },
    ),
    'Cloud Sandbox',
  )
})

test('resolveCloudSandboxPhase and nextCloudSandboxSleepCheckAtMs model idle-sleep locally without polling', () => {
  const baseTimeMs = Date.parse('2026-12-07T03:00:00.000Z')
  const idleSleepMs = 600_000

  assert.equal(resolveCloudSandboxPhase(null, baseTimeMs), 'disabled')
  assert.equal(resolveCloudSandboxPhase({ available: true, enabled: false, running: false }, baseTimeMs), 'disabled')
  assert.equal(
    resolveCloudSandboxPhase({
      available: true,
      enabled: true,
      running: false,
      lastActivityAt: '2026-12-07T03:00:00.000Z',
      idleSleepMs,
    }, baseTimeMs),
    'sleeping',
  )

  const runningSandbox = {
    available: true,
    enabled: true,
    running: true,
    nodeId: 'node_sb1',
    lastActivityAt: '2026-12-07T03:00:00.000Z',
    idleSleepMs,
  }
  assert.equal(resolveCloudSandboxPhase(runningSandbox, baseTimeMs + 599_000), 'running')
  assert.equal(resolveCloudSandboxPhase(runningSandbox, baseTimeMs + idleSleepMs + 1_999), 'running')
  assert.equal(resolveCloudSandboxPhase(runningSandbox, baseTimeMs + idleSleepMs + 2_000), 'sleeping')

  // Missing idleSleepMs or lastActivityAt never prematurely flips a running sandbox to sleeping.
  assert.equal(resolveCloudSandboxPhase({ available: true, enabled: true, running: true }, baseTimeMs + 9_999_999), 'running')

  assert.equal(nextCloudSandboxSleepCheckAtMs(runningSandbox, baseTimeMs + 10_000), baseTimeMs + idleSleepMs + 2_000)
  assert.equal(nextCloudSandboxSleepCheckAtMs(runningSandbox, baseTimeMs + idleSleepMs + 2_000), null)
  assert.equal(nextCloudSandboxSleepCheckAtMs({ ...runningSandbox, running: false }, baseTimeMs), null)
  assert.equal(nextCloudSandboxSleepCheckAtMs({ ...runningSandbox, enabled: false }, baseTimeMs), null)
})

test('resolveExecutionTargetStatus distinguishes online, sleeping Cloud Sandbox, disabled, and offline devices', () => {
  const baseTimeMs = Date.parse('2026-12-07T03:00:00.000Z')
  const sandboxTarget = {
    id: 'target-node_sb1-workspace',
    kind: 'edge_node',
    status: 'offline',
    provider_node_id: 'node_sb1',
  }
  const macTarget = {
    id: 'target-node_mac1-workspace',
    kind: 'edge_node',
    status: 'offline',
    provider_node_id: 'node_mac1',
  }

  const runningSandbox = {
    available: true,
    enabled: true,
    running: true,
    nodeId: 'node_sb1',
    lastActivityAt: '2026-12-07T03:00:00.000Z',
    idleSleepMs: 600_000,
  }
  const sleepingSandbox = { ...runningSandbox, running: false }

  assert.equal(isCloudSandboxTarget(sandboxTarget, runningSandbox), true)
  assert.equal(isCloudSandboxTarget(macTarget, runningSandbox), false)

  // Enabled running sandbox overrides stale target status until target list catches up.
  assert.equal(resolveExecutionTargetStatus(sandboxTarget, runningSandbox, baseTimeMs + 5_000), 'online')
  // Sleeping sandbox or elapsed local idle window resolves cleanly to 'sleeping'.
  assert.equal(resolveExecutionTargetStatus({ ...sandboxTarget, status: 'online' }, sleepingSandbox, baseTimeMs + 5_000), 'sleeping')
  assert.equal(resolveExecutionTargetStatus({ ...sandboxTarget, status: 'online' }, runningSandbox, baseTimeMs + 602_000), 'sleeping')
  // Explicitly disabled by operator remains offline even if sandbox is enabled.
  assert.equal(resolveExecutionTargetStatus({ ...sandboxTarget, status: 'disabled' }, runningSandbox, baseTimeMs + 5_000), 'offline')
  // Non-sandbox targets follow Runtime status directly.
  assert.equal(resolveExecutionTargetStatus(macTarget, runningSandbox, baseTimeMs + 5_000), 'offline')
  assert.equal(resolveExecutionTargetStatus({ ...macTarget, status: 'online' }, runningSandbox, baseTimeMs + 5_000), 'online')
  assert.equal(resolveExecutionTargetStatus(undefined, runningSandbox, baseTimeMs), 'offline')
})

test('filterRevokedEdgeTargets removes orphaned offline targets for revoked nodes while keeping explicit session selection', () => {
  const targets = [
    { id: 'target-default', kind: 'local' },
    { id: 'target-node_live-workspace', kind: 'edge_node', provider_node_id: 'node_live' },
    { id: 'target-node_revoked-workspace', kind: 'edge_node', provider_node_id: 'node_revoked' },
    { id: 'target-node_selected_revoked-workspace', kind: 'edge_node', provider_node_id: 'node_selected_revoked' },
    { id: 'target-ssh-1', kind: 'managed_ssh' },
  ]
  const revokedNodeIds = new Set(['node_revoked', 'node_selected_revoked'])

  assert.deepEqual(
    filterRevokedEdgeTargets(targets, revokedNodeIds).map(item => item.id),
    ['target-default', 'target-node_live-workspace', 'target-ssh-1'],
  )
  assert.deepEqual(
    filterRevokedEdgeTargets(targets, revokedNodeIds, 'target-node_selected_revoked-workspace').map(item => item.id),
    ['target-default', 'target-node_live-workspace', 'target-node_selected_revoked-workspace', 'target-ssh-1'],
  )
})

test('implicit remote read and search calls inherit resolved target_id from Tool Output', () => {
  const timeline = buildToolTimeline([{
    timestamp: '2026-12-07T00:30:00Z',
    topic: 'chat/assistant_call',
    payload: {
      tool_calls: [{
        id: 'call-read-implicit',
        type: 'function',
        function: { name: 'read', arguments: '{"path":"/workspace/ch13.txt"}' },
      }, {
        id: 'call-search-implicit',
        type: 'function',
        function: { name: 'search', arguments: '{"query":"书肆"}' },
      }],
    },
  }, {
    timestamp: '2026-12-07T00:30:01Z',
    type: 'tool_output',
    topic: 'chat/tool_output',
    payload: {
      tool_call_id: 'call-read-implicit',
      tool_name: 'read',
      target_id: 'target-edge-sandbox',
      tool_status: 'success',
      text: 'ok',
    },
  }, {
    timestamp: '2026-12-07T00:30:02Z',
    type: 'tool_output',
    topic: 'chat/tool_output',
    payload: {
      tool_call_id: 'call-search-implicit',
      tool_name: 'search',
      target_id: 'target-edge-sandbox',
      tool_status: 'success',
      text: 'ok',
    },
  }])

  assert.deepEqual(toolCallTargetIds(timeline[0]!), ['target-edge-sandbox'])
  assert.deepEqual(toolCallTargetIds(timeline[1]!), ['target-edge-sandbox'])
})

test('running physical call keeps complete arguments from assistant_call and target_id from selection preview', () => {
  const completeArgs = JSON.stringify({ path: '/workspace/ch14.txt', content: 'x'.repeat(5_000) })
  const timeline = buildToolTimeline([{
    timestamp: '2026-12-07T00:31:00Z',
    topic: 'chat/assistant_call',
    payload: {
      tool_calls: [{
        id: 'call-write-running',
        type: 'function',
        function: { name: 'write', arguments: completeArgs },
      }],
    },
  }, {
    timestamp: '2026-12-07T00:31:01Z',
    topic: 'runtime/tool_calls_selected',
    payload: {
      calls: [{
        id: 'call-write-running',
        name: 'write',
        arguments: '{"path":"/workspace/ch14.txt","content":"truncated"',
        arguments_chars: 5030,
        truncated: true,
        target_id: 'target-edge-sandbox',
      }],
    },
  }])

  assert.equal(timeline.length, 1)
  assert.equal(timeline[0]?.status, 'running')
  assert.equal(timeline[0]?.arguments, completeArgs)
  assert.deepEqual(toolCallTargetIds(timeline[0]!), ['target-edge-sandbox'])
})

test('local target-default execution does not display a remote badge, while deduplicating transfer endpoints and out-of-order pages', () => {
  const localTimeline = buildToolTimeline([{
    timestamp: '2026-12-07T00:32:00Z',
    type: 'tool_output',
    topic: 'chat/tool_output',
    payload: {
      tool_call_id: 'call-local-read',
      tool_name: 'read',
      target_id: 'target-default',
      tool_status: 'success',
      text: 'ok',
    },
  }])
  assert.deepEqual(toolCallTargetIds(localTimeline[0]!), [])

  const transferAndOutOfOrder = buildToolTimeline([{
    timestamp: '2026-12-07T00:32:02Z',
    type: 'tool_output',
    topic: 'runtime/artifact_transfer_completed',
    payload: {
      tool_call_id: 'call-transfer-dedup',
      tool_name: 'transfer',
      target_id: 'target-dest',
      source: { target_id: 'target-src', path: '/a' },
      destination: { target_id: 'target-dest', path: '/b' },
      tool_status: 'success',
      text: 'done',
    },
  }, {
    timestamp: '2026-12-07T00:32:01Z',
    topic: 'chat/assistant_call',
    payload: {
      tool_calls: [{
        id: 'call-transfer-dedup',
        type: 'function',
        function: {
          name: 'transfer',
          arguments: '{"source":{"target_id":"target-src","path":"/a"},"destination":{"target_id":"target-dest","path":"/b"}}',
        },
      }],
    },
  }, {
    timestamp: '2026-12-07T00:32:04Z',
    type: 'tool_output',
    topic: 'chat/tool_output',
    payload: {
      tool_call_id: 'call-out-of-order',
      tool_name: 'read',
      target_id: 'target-edge-mac',
      tool_status: 'success',
      text: 'ok',
    },
  }, {
    timestamp: '2026-12-07T00:32:03Z',
    topic: 'chat/assistant_call',
    payload: {
      tool_calls: [{
        id: 'call-out-of-order',
        type: 'function',
        function: { name: 'read', arguments: '{"path":"/tmp/x"}' },
      }],
    },
  }])

  const transfer = transferAndOutOfOrder.find(item => item.id === 'call-transfer-dedup')!
  const outOfOrder = transferAndOutOfOrder.find(item => item.id === 'call-out-of-order')!
  assert.deepEqual(toolCallTargetIds(transfer), ['target-src', 'target-dest'])
  assert.deepEqual(toolCallTargetIds(outOfOrder), ['target-edge-mac'])
})
