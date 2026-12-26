import assert from 'node:assert/strict'
import test from 'node:test'
import { formatIoData, inspectIoMessage, isResponseAnnotationsPayload, presentIoMessage } from '../src/app/sessionIo.ts'
import { conversationEventKind, conversationEventLane, extractAssistantCallAnnotations, selectConversationEvents } from '../src/app/presentation.ts'

test('the generic inspector preserves numeric lexemes and does not execute content', () => {
  assert.equal(formatIoData({type:'number', value:'9007199254740993123456789'}), '9007199254740993123456789')
  assert.equal(formatIoData({type:'number', value:'1.0'}), '1.0')
  assert.equal(formatIoData({type:'string', value:'<script>bad()</script>'}), '"<script>bad()</script>"')
  assert.throws(() => formatIoData({type:'number', value:'1;bad()'}))
})

test('input, output and old chat are distinct without hiding typed results', () => {
  assert.equal(inspectIoMessage({text:'legacy'}), null)
  const message = {format:{id:'third.party',version:'2'}, content:{encoding:'json',value:{type:'object',value:{hello:{type:'string',value:'world'}}}}}
  assert.equal(inspectIoMessage({session_io:{request:{message}}})?.format, 'third.party@2')
  assert.equal(inspectIoMessage({io_message:message})?.text, '{\n  "hello": "world"\n}')
  assert.equal(conversationEventKind('session/io_output', {}), 'agent')
  assert.equal(conversationEventKind('session/io_state', {}), 'system')
})

test('immutable resource metadata is inspectable without evaluating a URL or exposing storage paths', () => {
  const resource_id = 'io-resource:ZXhhbXBsZQ'
  const message = {format:{id:'morphz.data',version:'1'},content:{encoding:'resource',resource_id}}
  const payload = {session_io:{request:{message},binding:{resources:[{original_resource_id:resource_id,name:'<script>bad()</script>',sha256:'exact-digest',size_bytes:12}]}}}
  const view = inspectIoMessage(payload)
  assert.equal(view?.encoding,'resource')
  assert.ok(view?.text.includes('exact-digest'))
  assert.ok(view?.text.includes('<script>bad()</script>'))
  assert.ok(!view?.text.includes('not supported'))

  const presented = presentIoMessage(payload)
  assert.ok(presented)
  assert.equal(presented.body.kind, 'resource')
  const byKey = new Map(presented.body.entries.map(entry => [entry.key, entry.value]))
  assert.deepEqual(byKey.get('resource_id'), { kind: 'string', value: resource_id })
  assert.deepEqual(byKey.get('name'), { kind: 'string', value: '<script>bad()</script>' })
  assert.deepEqual(byKey.get('sha256'), { kind: 'string', value: 'exact-digest' })
  assert.deepEqual(byKey.get('size_bytes'), { kind: 'number', lexeme: '12' })
})

test('generic presenter decomposes morphz.application.input@1 without schema hardcoding', () => {
  const payload = {
    session_io: {
      request: {
        message: {
          format: { id: 'morphz.application.input', version: '1' },
          content: {
            encoding: 'json',
            value: {
              type: 'object',
              value: {
                author_actant_id: { type: 'string', value: 'local-human' },
                input_id: { type: 'string', value: '76dcf62a-144b-4004-bdad-362ef500572d' },
                text: { type: 'string', value: '请把最终 BP 再认真核对一遍。' },
                workspace_id: { type: 'string', value: 'desk-eb79c7abe4ec9e4389245fbaff6460b' },
              },
            },
          },
        },
      },
    },
  }
  const presented = presentIoMessage(payload)
  assert.ok(presented)
  assert.equal(presented.format, 'morphz.application.input@1')
  assert.equal(presented.chat, false)
  assert.equal(presented.body.kind, 'object')
  assert.equal(presented.body.primaryKey, 'text')
  assert.equal(presented.body.primaryText, '请把最终 BP 再认真核对一遍。')
  assert.deepEqual(presented.body.fields, [])
  assert.deepEqual(
    presented.body.metadata.map(entry => entry.key),
    ['author_actant_id', 'input_id', 'workspace_id'],
  )
  assert.ok(presented.rawText.includes('"author_actant_id"'))
})

test('generic presenter keeps non-metadata structured objects visible on morphz.application.input@17', () => {
  const payload = {
    session_io: {
      request: {
        message: {
          format: { id: 'morphz.application.input', version: '17' },
          content: {
            encoding: 'json',
            value: {
              type: 'object',
              value: {
                author_actant_id: { type: 'string', value: 'local-human' },
                input_id: { type: 'string', value: 'in-17' },
                workspace_id: { type: 'string', value: 'ws-1' },
                text: { type: 'string', value: '微信上发来的需求' },
                channel_origin: {
                  type: 'object',
                  value: {
                    channel: { type: 'string', value: 'wechat' },
                    account_id: { type: 'string', value: 'acct-1' },
                    peer_name: { type: 'string', value: 'Eric' },
                  },
                },
              },
            },
          },
        },
      },
    },
  }
  const presented = presentIoMessage(payload)
  assert.ok(presented)
  assert.equal(presented.body.kind, 'object')
  assert.equal(presented.body.primaryText, '微信上发来的需求')
  assert.deepEqual(presented.body.fields.map(entry => entry.key), ['channel_origin'])
  assert.deepEqual(
    presented.body.metadata.map(entry => entry.key),
    ['author_actant_id', 'input_id', 'workspace_id'],
  )
})

test('response annotations decode generically while still routing to progress execution lane', () => {
  const payload = {
    io_message: {
      format: { id: 'morphz.response.annotations', version: '1' },
      content: {
        encoding: 'json',
        value: {
          type: 'object',
          value: {
            execution: {
              type: 'object',
              value: {
                title: { type: 'string', value: '核对融资材料' },
                progress: { type: 'string', value: '本机路径未能打开，正在检查已连接的资料来源。' },
                result: { type: 'string', value: '已定位可用副本。' },
              },
            },
            calls: {
              type: 'array',
              value: [
                {
                  type: 'object',
                  value: {
                    index: { type: 'number', value: '0' },
                    intent: { type: 'string', value: '确认已授权资料读取方式。' },
                  },
                },
              ],
            },
            observations: {
              type: 'array',
              value: [
                {
                  type: 'object',
                  value: {
                    ref: { type: 'string', value: 'obs-1' },
                    result: { type: 'string', value: '当前会话仅允许读取项目附件。' },
                  },
                },
              ],
            },
          },
        },
      },
    },
  }
  assert.equal(isResponseAnnotationsPayload(payload), true)
  const presented = presentIoMessage(payload)
  assert.ok(presented)
  assert.equal(presented.body.kind, 'object')
  assert.equal(presented.body.primaryText, undefined)
  assert.deepEqual(presented.body.fields.map(entry => entry.key), ['execution', 'calls', 'observations'])
  const callsEntry = presented.body.fields.find(entry => entry.key === 'calls')
  assert.deepEqual(callsEntry?.value, {
    kind: 'array',
    items: [
      {
        kind: 'object',
        entries: [
          { key: 'index', value: { kind: 'number', lexeme: '0' } },
          { key: 'intent', value: { kind: 'string', value: '确认已授权资料读取方式。' } },
        ],
      },
    ],
  })
  assert.ok(presented.rawText.includes('"progress"'))
  assert.equal(conversationEventKind('session/io_output', payload), 'progress')
  assert.equal(conversationEventLane('session/io_output', payload), 'execution_output')
  assert.equal(conversationEventKind('session/io_output', { io_message: { format: { id: 'third.party', version: '1' }, content: { encoding: 'utf8', value: 'ok' } } }), 'agent')
  assert.equal(conversationEventLane('session/io_output', { io_message: { format: { id: 'third.party', version: '1' }, content: { encoding: 'utf8', value: 'ok' } } }), 'dialogue')
})

test('generic presenter preserves title, exact lexemes, untrusted strings, and safeguards id-only objects', () => {
  const doc = presentIoMessage({
    io_message: {
      format: { id: 'example.document', version: '1' },
      content: {
        encoding: 'json',
        value: {
          type: 'object',
          value: {
            title: { type: 'string', value: 'Structured delivery' },
            count: { type: 'number', value: '9007199254740993123456789' },
            precision: { type: 'number', value: '1.0' },
            untrusted: { type: 'string', value: '<script>window.fixtureExecuted = true</script>' },
            items: { type: 'array', value: [{ type: 'null' }, { type: 'boolean', value: true }] },
          },
        },
      },
    },
  })
  assert.ok(doc)
  assert.equal(doc.body.kind, 'object')
  assert.equal(doc.body.title, 'Structured delivery')
  assert.deepEqual(doc.body.fields.map(entry => entry.key), ['count', 'precision', 'untrusted', 'items'])
  assert.deepEqual(doc.body.fields[0].value, { kind: 'number', lexeme: '9007199254740993123456789' })
  assert.deepEqual(doc.body.fields[1].value, { kind: 'number', lexeme: '1.0' })
  assert.deepEqual(doc.body.fields[2].value, { kind: 'string', value: '<script>window.fixtureExecuted = true</script>' })

  const idOnly = presentIoMessage({
    io_message: {
      format: { id: 'third.party.ack', version: '1' },
      content: {
        encoding: 'json',
        value: {
          type: 'object',
          value: {
            request_id: { type: 'string', value: 'req-42' },
            workspace_id: { type: 'string', value: 'ws-9' },
          },
        },
      },
    },
  })
  assert.ok(idOnly)
  assert.equal(idOnly.body.kind, 'object')
  assert.deepEqual(idOnly.body.fields.map(entry => entry.key), ['request_id', 'workspace_id'])
  assert.deepEqual(idOnly.body.metadata, [])
})

test('generic presenter handles utf8, primitive root json, and corrupt/unsupported payloads safely', () => {
  const utf8 = presentIoMessage({
    io_message: { format: { id: 'third.party', version: '1' }, content: { encoding: 'utf8', value: 'hello world' } },
  })
  assert.equal(utf8?.body.kind, 'text')
  assert.equal(utf8?.body.text, 'hello world')

  const primitive = presentIoMessage({
    io_message: { format: { id: 'third.party.metric', version: '1' }, content: { encoding: 'json', value: { type: 'number', value: '42.00' } } },
  })
  assert.deepEqual(primitive?.body, { kind: 'value', value: { kind: 'number', lexeme: '42.00' } })

  const corrupt = presentIoMessage({
    io_message: { format: { id: 'morphz.response.annotations', version: '1' }, content: { encoding: 'json', value: { type: 'number', value: 'bad' } } },
  })
  assert.equal(corrupt?.body.kind, 'diagnostic')

  const unsupported = presentIoMessage({
    io_message: { format: { id: 'third.party', version: '1' }, content: { encoding: 'cbor', value: 'abc' } },
  })
  assert.equal(unsupported?.body.kind, 'diagnostic')
  assert.equal(presentIoMessage({ text: 'legacy' }), null)
})

test('extractAssistantCallAnnotations verifies scope, uniqueness, and effective flags fail-closed', () => {
  const calls = [
    { id: 'call-1', name: 'read' },
    { id: 'call-2', name: 'search' },
    { id: 'call-dup', name: 'recall' },
  ]
  const payload = {
    response_annotations: 'on',
    thread_id: 'thread-1',
    thread_generation: 2,
    response_annotation_bundle: {
      protocol: 'on',
      scope: { execution_id: 'thread-1', generation: 2 },
      records: [
        { kind: 'execution.title', effective: true, protocol: 'on', scope: { execution_id: 'thread-1', generation: 2 }, value: '核实原始出处' },
        { kind: 'execution.progress', effective: true, protocol: 'on', scope: { execution_id: 'thread-1', generation: 2 }, value: '先确认仓库直接链接的原文。' },
        { kind: 'execution.result', effective: true, protocol: 'on', scope: { execution_id: 'thread-1', generation: 2 }, value: '已完成初步核对。' },
        { kind: 'observation.result', effective: true, protocol: 'on', scope: { execution_id: 'thread-1', generation: 2 }, observation_ref: '@e100', value: '旧版链接已失效。' },
        { kind: 'intent', call_id: 'call-1', effective: true, protocol: 'on', scope: { execution_id: 'thread-1', generation: 2 }, value: '读取仓库 README。' },
        { kind: 'intent', call_id: 'call-2', effective: false, protocol: 'on', scope: { execution_id: 'thread-1', generation: 2 }, value: '不应生效。' },
        { kind: 'intent', call_id: 'call-2', effective: true, protocol: 'on', scope: { execution_id: 'thread-1', generation: 1 }, value: '错误代次。' },
        { kind: 'intent', call_id: 'call-dup', effective: true, protocol: 'on', scope: { execution_id: 'thread-1', generation: 2 }, value: '第一条。' },
        { kind: 'intent', call_id: 'call-dup', effective: true, protocol: 'on', scope: { execution_id: 'thread-1', generation: 2 }, value: '冲突第二条。' },
      ],
    },
  }
  const parsed = extractAssistantCallAnnotations(payload, calls)
  assert.ok(parsed)
  assert.equal(parsed.title, '核实原始出处')
  assert.equal(parsed.progress, '先确认仓库直接链接的原文。')
  assert.equal(parsed.result, '已完成初步核对。')
  assert.deepEqual(parsed.observations, [{ ref: '@e100', text: '旧版链接已失效。' }])
  assert.equal(parsed.callIntents.get('call-1'), '读取仓库 README。')
  assert.equal(parsed.callIntents.has('call-2'), false)
  assert.equal(parsed.callIntents.has('call-dup'), false)

  assert.equal(
    extractAssistantCallAnnotations({ ...payload, thread_generation: 3 }, calls),
    null,
  )
  assert.equal(
    extractAssistantCallAnnotations({ ...payload, response_annotations: 'off' }, calls),
    null,
  )
})

test('selectConversationEvents folds mirrored response annotations while preserving standalone outputs', () => {
  const annotationMessage = {
    io_message: {
      format: { id: 'morphz.response.annotations', version: '1' },
      content: {
        encoding: 'json',
        value: {
          type: 'object',
          value: {
            execution: { type: 'object', value: { progress: { type: 'string', value: '进度' } } },
          },
        },
      },
    },
  }
  const annotatedCall = {
    id: 'call_evt_1',
    topic: 'chat/assistant_call',
    payload: {
      thread_id: 'thread-1',
      thread_generation: 1,
      response_annotations: 'on',
      tool_calls: [{ id: 'tc-1', function: { name: 'read', arguments: '{}' } }],
      response_annotation_bundle: {
        protocol: 'on',
        scope: { execution_id: 'thread-1', generation: 1 },
        records: [
          { kind: 'intent', call_id: 'tc-1', effective: true, protocol: 'on', scope: { execution_id: 'thread-1', generation: 1 }, value: '核对文件。' },
        ],
      },
    },
  }
  const terminalCall = {
    id: 'call_evt_terminal',
    topic: 'chat/assistant_call',
    payload: {
      ...annotatedCall.payload,
      terminal_outcome: true,
    },
  }
  const mirroredOutput = {
    id: 'io_mirrored',
    topic: 'session/io_output',
    payload: { ...annotationMessage, source_event_id: 'call_evt_1' },
  }
  const terminalOutput = {
    id: 'io_terminal',
    topic: 'session/io_output',
    payload: { ...annotationMessage, source_event_id: 'call_evt_terminal' },
  }
  const standaloneOutput = {
    id: 'io_standalone',
    topic: 'session/io_output',
    payload: annotationMessage,
  }
  const thirdPartyOutput = {
    id: 'io_third_party',
    topic: 'session/io_output',
    payload: {
      source_event_id: 'call_evt_1',
      io_message: { format: { id: 'third.party', version: '1' }, content: { encoding: 'utf8', value: 'ok' } },
    },
  }

  const selected = selectConversationEvents([
    annotatedCall,
    terminalCall,
    mirroredOutput,
    terminalOutput,
    standaloneOutput,
    thirdPartyOutput,
  ])
  assert.deepEqual(
    selected.map(event => event.id),
    ['call_evt_1', 'call_evt_terminal', 'io_terminal', 'io_standalone', 'io_third_party'],
  )
})
