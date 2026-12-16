import { assistantCallIntents, type StreamEvent } from '../../core/src/live-conversation.js';
import type { MonitorRequestNote } from '../../core/src/monitor.js';
import { internalModelOutput } from '../../core/src/model-publication.js';

const reasons = new Map(Object.entries({
  disabled: '未启用增量', unsupported_shape: '请求形式不支持增量', missing_measurement: '缺少测量',
  critical_projection: '上下文水位临界', recovery: '恢复执行', policy_changed: '策略变化',
  initial: '首次构建', directory_unavailable: '目录不可用', seed_unavailable: '基线不可用',
  contract_changed: '协议变化', pressure_changed: '水位变化', retired: '记录已退役',
  source_unavailable: '来源不可用', cross_turn_blocked: '无法跨轮复用', directory_changed: '目录变化',
  observation_changed: '观察变化', projection_changed: '投影变化', mind_projection_changed: '认知投影变化',
  lineage_unavailable: '复用链不可用', mind_receipt_missing: '缺少认知回执',
  mind_receipt_mismatch: '认知回执不匹配', missing_commit_source: '缺少提交来源',
  invalid_history: '历史无效', missing_media: '缺少媒体', missing_output: '缺少输出',
  block_limit: '分块上限', reuse: '沿用基线', append_mind: '追加认知', budget: '预算限制',
  late_budget: '最终预算限制', work_escalation: '进入工作状态',
}));
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};

// This is a local pre-request decision, not a provider cache miss attribution.
function transportHint(shadow: unknown): string | null {
  const view = obj(obj(shadow).view);
  const reason = typeof view.delta_reason === 'string' ? reasons.get(view.delta_reason) : undefined;
  const mode = view.new_seed === true ? '新建基线' : view.delta === true ? '增量' : null;
  return [mode, reason, view.retry === true ? '重试' : null].filter(Boolean).join(' · ') || null;
}

type Lookup = Pick<MonitorRequestNote, 'contextId' | 'sessionId' | 'usageEventId'>;
type Source = { event: StreamEvent; input_event?: StreamEvent | null };
export async function readRequestNote(key: Lookup, read: (id: string) => Promise<Source | null>): Promise<MonitorRequestNote> {
  const result: MonitorRequestNote = { ...key, tab: 'request-note', annotation: null, transport: null };
  const usage = await read(key.usageEventId);
  const u = usage?.event.payload;
  if (!usage || !u || usage.event.id !== key.usageEventId || usage.event.topic !== 'runtime/model_usage' ||
      usage.event.type !== 'runtime_control' || u.session_id !== key.sessionId || u.context_id !== key.contextId ||
      typeof u.attempt_id !== 'string' || `model_usage_${u.attempt_id}` !== key.usageEventId ||
      internalModelOutput(usage.event, usage.input_event)) return result;
  result.transport = transportHint(u.context_shadow);
  const id = `call_${u.attempt_id}`;
  const call = await read(id);
  if (!call || call.event.id !== id || call.event.type !== 'agent_call' || call.event.topic !== 'chat/assistant_call' ||
      internalModelOutput(call.event, call.input_event)) return result;
  const p = call.event.payload;
  if (p.model_output_visibility !== 'public' || p.context_id !== key.contextId || p.session_id !== key.sessionId ||
      (p.model_attempt_id ?? p.attempt_id) !== u.attempt_id || p.response_annotations !== 'on' ||
      typeof p.thread_id !== 'string' || !p.thread_id || !Number.isSafeInteger(p.thread_generation) ||
      (p.thread_generation as number) < 0 ||
      ['thread_id','thread_generation','activation_id','root_turn_id'].some(field => u[field] != null && u[field] !== p[field])) return result;
  const bundle = obj(p.response_annotation_bundle);
  const same = (scope: unknown) => obj(scope).execution_id === p.thread_id && obj(scope).generation === p.thread_generation;
  if (bundle.protocol !== 'on' || !same(bundle.scope) || !Array.isArray(bundle.records)) return result;
  // Continuation copies can carry different argument representations for the
  // same call. Validate against the original call list, never concatenate them.
  const calls = Array.isArray(p.tool_calls) && p.tool_calls.length ? p.tool_calls :
    Array.isArray(p.continuation_tool_calls) ? p.continuation_tool_calls : [];
  const intents = assistantCallIntents(call.event, calls);
  const texts = new Set<string>();
  let progress = '';
  for (const raw of bundle.records) {
    const r = obj(raw), source = obj(r.source);
    if (!same(r.scope) || r.protocol !== 'on' || r.effective !== true || source.event_id !== id ||
        source.attempt_id !== u.attempt_id || typeof r.value !== 'string') continue;
    const value = r.value.trim();
    if (r.kind === 'intent' && typeof r.call_id === 'string' && intents.get(r.call_id) === value) texts.add(value);
    if (r.kind === 'execution.progress' && value && [...value].length <= 256) progress = value;
  }
  const text = [...texts].join('；') || progress;
  result.annotation = [...text].length > 256 ? [...text].slice(0,255).join('') + '…' : text || null;
  return result;
}
