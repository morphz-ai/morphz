import assert from 'node:assert/strict'
import test from 'node:test'
import { formatIoData, inspectIoMessage, isResponseAnnotationsPayload, parseResponseAnnotationsMessage } from '../src/app/sessionIo.ts'
import { conversationEventKind, conversationEventLane } from '../src/app/presentation.ts'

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
  const view = inspectIoMessage({session_io:{request:{message},binding:{resources:[{original_resource_id:resource_id,name:'<script>bad()</script>',sha256:'exact-digest',size_bytes:12}]}}})
  assert.equal(view?.encoding,'resource')
  assert.ok(view?.text.includes('exact-digest'))
  assert.ok(view?.text.includes('<script>bad()</script>'))
  assert.ok(!view?.text.includes('not supported'))
})

test('response annotations parse into structured human-readable fields and route to progress lane', () => {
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
  const parsed = parseResponseAnnotationsMessage(payload)
  assert.ok(parsed)
  assert.equal(parsed.version, '1')
  assert.equal(parsed.title, '核对融资材料')
  assert.equal(parsed.progress, '本机路径未能打开，正在检查已连接的资料来源。')
  assert.equal(parsed.result, '已定位可用副本。')
  assert.deepEqual(parsed.calls, [{ index: 0, intent: '确认已授权资料读取方式。' }])
  assert.deepEqual(parsed.observations, [{ ref: 'obs-1', result: '当前会话仅允许读取项目附件。' }])
  assert.ok(parsed.rawJson.includes('"progress"'))
  assert.equal(conversationEventKind('session/io_output', payload), 'progress')
  assert.equal(conversationEventLane('session/io_output', payload), 'execution_output')
  assert.equal(conversationEventKind('session/io_output', { io_message: { format: { id: 'third.party', version: '1' }, content: { encoding: 'utf8', value: 'ok' } } }), 'agent')
  assert.equal(conversationEventLane('session/io_output', { io_message: { format: { id: 'third.party', version: '1' }, content: { encoding: 'utf8', value: 'ok' } } }), 'dialogue')
})

test('empty or corrupt response annotation payloads fall back safely to null', () => {
  const empty = {
    io_message: {
      format: { id: 'morphz.response.annotations', version: '1' },
      content: { encoding: 'json', value: { type: 'object', value: {} } },
    },
  }
  const corrupt = {
    io_message: {
      format: { id: 'morphz.response.annotations', version: '1' },
      content: { encoding: 'json', value: { type: 'number', value: 'bad' } },
    },
  }
  assert.equal(parseResponseAnnotationsMessage(empty), null)
  assert.equal(parseResponseAnnotationsMessage(corrupt), null)
})
