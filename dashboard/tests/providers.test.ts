import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { groupModelUsageByAlias, groupPhysicalEvaluations, type ModelUsageRecord } from '../src/app/providerEvaluations.ts'
import { isProviderAccountVisible } from '../src/app/providerWorkflow.ts'

const providersSource = readFileSync(
  new URL('../src/pages/ProvidersPage.tsx', import.meta.url),
  'utf8',
)
const providerWorkflowSource = readFileSync(
  new URL('../src/app/providerWorkflow.ts', import.meta.url),
  'utf8',
)
const appSource = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
const zhCatalog = readFileSync(new URL('../src/i18n/locales/zh.json', import.meta.url), 'utf8')

function attempt(eventId: string, timestamp: string, routeId: string, routeRevision: string): ModelUsageRecord {
  return {
    event_id: eventId,
    timestamp,
    context_id: 'context-a',
    session_id: 'session-a',
    attempt_id: `attempt-${eventId}`,
    model: 'physical-model-alpha',
    model_binding: {
      requested_alias: 'coding-primary',
      route_id: routeId,
      route_revision: routeRevision,
      provider_instance_id: 'openai-subscription',
      auth_account_id: 'openai-personal',
      physical_model: 'physical-model-alpha',
      protocol: 'openai-responses',
      provider_adapter: 'openai-codex',
      provider_adapter_version: '1',
      endpoint: 'https://example.invalid/v1',
      capabilities: [],
    },
    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
  }
}

test('physical evaluations stay grouped across logical routes and revisions', () => {
  const groups = groupPhysicalEvaluations([
    attempt('old', '2026-08-01T00:00:00Z', 'coding-primary', 'r1'),
    attempt('new', '2026-08-02T00:00:00Z', 'coding-fallback', 'r2'),
  ])

  assert.equal(groups.length, 1)
  assert.equal(groups[0].attempts, 2)
  assert.equal(groups[0].totalTokens, 30)
  assert.equal(groups[0].latest.event_id, 'new')
  assert.equal(groups[0].latest.model_binding?.route_revision, 'r2')
})

test('model usage is shown once per stable alias while retaining physical paths', () => {
  const legacy = attempt('legacy', '2026-07-31T00:00:00Z', 'legacy-route', 'r0')
  delete legacy.model_binding
  legacy.model = 'coding-primary'

  const groups = groupModelUsageByAlias([
    legacy,
    attempt('old', '2026-08-01T00:00:00Z', 'coding-primary', 'r1'),
    attempt('new', '2026-08-02T00:00:00Z', 'coding-fallback', 'r2'),
  ])

  assert.equal(groups.length, 1)
  assert.equal(groups[0].alias, 'coding-primary')
  assert.equal(groups[0].attempts, 3)
  assert.equal(groups[0].totalTokens, 45)
  assert.equal(groups[0].paths.length, 2)
})

test('API-key setup is protocol based and does not invent provider brands', () => {
  const oauthCatalog = providersSource.match(/const OAUTH_SETUP_PRESETS:[\s\S]*?\n\]/)?.[0] ?? ''
  const protocols = providersSource.match(/const API_PROTOCOLS = \[[\s\S]*?\n\]/)?.[0] ?? ''

  assert.doesNotMatch(oauthCatalog, /openrouter/i, 'OpenRouter must not pretend to be a native OAuth subscription')
  assert.doesNotMatch(providersSource, /API_SETUP_PRESETS|apiPresets|id: 'openrouter'/)
  assert.match(protocols, /openai-responses/)
  assert.match(protocols, /openai-chat/)
  assert.match(protocols, /anthropic-messages/)
  assert.match(protocols, /gemini-content/)
  assert.match(providersSource, /'\/api\/admin\/providers\/discover-models'/)
  assert.match(providersSource, /response\.models\.map|discoveredModels\.map/)
  assert.match(providersSource, /buildProviderCatalogSetupPayload/)
  assert.match(providerWorkflowSource, /display_alias: explicitAlias \|\| previousRoute\?\.display_alias/)
})

test('API-key accounts expose a complete named lifecycle', () => {
  assert.match(providersSource, /providers\.accountName/)
  assert.match(providersSource, /requestedSetup\.name\.trim\(\)/)
  assert.match(providersSource, /displayName: kind === 'auth_account'/)
  assert.match(providersSource, /body = \{ \.\.\.body, label: displayName \}/)
  assert.match(providersSource, /'PATCH'/)
  assert.match(providersSource, /'DELETE'/)
  assert.match(providersSource, /providers\.deleteAccountTitle/)
  assert.match(providersSource, /!record\.oauth/)
})

test('unfinished OAuth attempts are not rendered as accounts', () => {
  assert.match(providersSource, /filter\(\(\[, record\]\) => isProviderAccountVisible\(record\)\)/)
  assert.equal(isProviderAccountVisible({ oauth: true, authenticated: false }), false)
  assert.equal(isProviderAccountVisible({ oauth: true, authenticated: false, state: { status: 'revoked' } }), false)
  assert.doesNotMatch(providersSource, /unfinishedLogin|groupProviderAccounts/)
})

test('disabled OAuth accounts remain visible and can be re-enabled without logging in again', () => {
  for (const authenticated of [true, false]) {
    assert.equal(isProviderAccountVisible({ oauth: true, authenticated, state: { status: 'disabled' } }), true)
  }
  assert.equal(isProviderAccountVisible({ oauth: true, authenticated: true, state: { status: 'ready' } }), true)
  assert.equal(isProviderAccountVisible({ oauth: false, authenticated: false, state: { status: 'disabled' } }), true)
  assert.match(providersSource, /record\.effective_enabled \? 'disable' : 'enable'/)
})

test('account tests report progress and results beside the account that started them', () => {
  assert.match(providersSource, /resolveAccountDiagnosticPresentation/)
  assert.match(providerWorkflowSource, /activeAccountId !== input\.accountId/)
  assert.match(providersSource, /providers\.testingAccount/)
  assert.match(providersSource, /providers\.testSucceeded/)
  assert.match(providersSource, /providers\.testFailed/)
  assert.match(providersSource, /currentAccountDiagnostic\.elapsed_ms/)
  assert.match(providersSource, /currentAccountDiagnostic\.discovered_models\.length/)
})

test('authenticated accounts discover and explicitly enable models outside the login form', () => {
  assert.match(providersSource, /openAccountModels/)
  assert.match(providersSource, /providers\.manageModels/)
  assert.match(providersSource, /\/api\/admin\/providers\/accounts\/\$\{encodeURIComponent\(accountId\)\}\/refresh-models/)
  assert.match(providersSource, /\/api\/admin\/providers\/accounts\/\$\{encodeURIComponent\(modelEditor\.accountId\)\}\/models/)
  assert.match(providersSource, /providers\.modelCapacityAdvanced/)
  assert.match(providersSource, /providers\.modelAliasOptional/)
  assert.match(providersSource, /buildEnabledModelSelections/)
  assert.match(providerWorkflowSource, /alias: option\.alias\.trim\(\) \|\| undefined/)
  assert.match(providersSource, /placeholder=\{t\('providers\.notProvided'\)\}/)
  assert.match(providersSource, /onModelCatalogChanged/)
  assert.match(providersSource, /Promise\.all\(\[refresh\(\), onModelCatalogChanged\?\.\(\)\]\)/)
  assert.match(appSource, /onModelCatalogChanged=\{reloadRuntimeStatus\}/)
  assert.match(appSource, /setStatus\(await DASHBOARD_API\.get<RuntimeStatus>\('\/api\/admin\/status'\)\)/)
})

test('account model manager searches physical names and aliases without changing the saved option set', () => {
  assert.match(providersSource, /filterAccountModelOptions\(/)
  assert.match(providersSource, /providers\.searchModelsPlaceholder/)
  assert.match(providersSource, /providers\.modelSearchCount/)
  assert.match(providersSource, /visibleAccountModels\.map/)
  assert.match(providersSource, /buildEnabledModelSelections\(modelEditor\.options\)/)
  assert.match(providersSource, /providers\.noMatchingModels/)
})

test('provider capacity is copied from catalog fields without speculative copy', () => {
  assert.match(providersSource, /discovered_model_profiles/)
  assert.match(providersSource, /result\.discovered_model_profiles \?\? \{\}/)
  assert.match(zhCatalog, /服务目录返回的容量会直接填入/)
  assert.match(zhCatalog, /服务未提供/)
  assert.doesNotMatch(zhCatalog, /服务目录往往不提供可靠的容量信息/)
})

test('context encodings are offered per model according to Runtime capabilities', () => {
  assert.match(providersSource, /snapshot\.context_encodings \?\? \[\]/)
  assert.match(providersSource, /contextEncodings\.length > 0 &&/)
  assert.doesNotMatch(providersSource, /promptCacheAutomatic/)
  for (const mode of ['full', 'delta']) {
    assert.ok(providersSource.includes("contextEncodings.includes('" + mode + "') && <option value=\"" + mode + "\""))
  }
})

test('conversation selector renders the catalog display label, never the route control id', () => {
  assert.match(appSource, /status\?\.model_options/)
  assert.match(appSource, /<option key=\{option\.id\} value=\{option\.id\}>\{option\.label\}<\/option>/)
  assert.match(appSource, /className=\{`composer-model-control \$\{selectedModelOption \? 'ok' : ''\}`\}/)
  assert.match(appSource, /contextBudgetModelLabel/)
  assert.doesNotMatch(appSource, /className="model-control"/)
  assert.doesNotMatch(appSource, /\(status\?\.models \?\? \(status\?\.model/)
  assert.match(appSource, /model\.manageModels/)
  assert.match(appSource, /setView\('providers'\)/)
})

test('conversation model selection is persisted on the Session instead of mutating the Runtime default', () => {
  assert.match(appSource, /selectedSession\?\.model_alias \?\? '__runtime__'/)
  assert.match(appSource, /const modelAlias = model === '__runtime__' \? '' : model/)
  assert.match(
    appSource,
    /`\/api\/sessions\/\$\{encodeURIComponent\(selectedSessionId\)\}`,[\s\S]*?'PATCH',[\s\S]*?\{ model_alias: modelAlias \}/,
  )
  assert.match(appSource, /model\.runtimeDefault/)
})

test('conversation execution target is a persistent Session policy with Edge onboarding', () => {
  assert.match(appSource, /default_target_id\?: string \| null/)
  assert.match(appSource, /const changeExecutionTarget = async/)
  assert.match(
    appSource,
    /scopedSessionReadPath\([\s\S]*?`\/api\/sessions\/\$\{encodeURIComponent\(selectedSessionId\)\}\/policy`[\s\S]*?'PATCH'[\s\S]*?\{ default_target_id: value === '__runtime__' \? 'inherit' : value \}/,
  )
  assert.match(appSource, /value=\{selectedExecutionTargetId \?\? '__runtime__'\}/)
  assert.match(appSource, /target\.id !== 'target-default'/)
  assert.match(appSource, /resolveExecutionTargetStatus\(target, cloudSandbox, sandboxClockNowMs\)/)
  assert.match(appSource, /disabled=\{targetStatus === 'offline'\}/)
  assert.match(appSource, /inheritedExecutionTargetReady = isLocalExecutionTargetReady\(localExecutionTarget\)/)
  assert.match(appSource, /executionTargetNeedsOnboarding[\s\S]*?setView\('runtime'\)/)
  assert.match(appSource, /targetCatalogEpochRef/)
  assert.match(appSource, /runtime\.deviceRenameUnsupported/)
  assert.match(appSource, /filterRevokedEdgeTargets\(/)
  assert.match(appSource, /const renameExecutionNode[\s\S]*?void loadRuntimeCatalog\(\)\.catch/)
  assert.match(appSource, /const controlCloudSandbox[\s\S]*?void loadRuntimeCatalog\(\)\.catch/)
  assert.match(zhCatalog, /"connectHint": "[^"]*morphz-edge[^"]*"/)
})

test('RuntimePage excludes revoked edge node targets and shields active cloud sandbox node', () => {
  const runtimePageSource = readFileSync(
    new URL('../src/pages/RuntimePage.tsx', import.meta.url),
    'utf8',
  )
  assert.match(runtimePageSource, /filterRevokedEdgeTargets\(props\.executionTargets, revokedNodeIds\)/)
  assert.match(runtimePageSource, /node\.status !== 'revoked' && !isActiveSandboxNode/)
})

test('global overview exposes and directly persists each Session model policy', () => {
  const overviewSource = readFileSync(
    new URL('../src/pages/RuntimeOverviewPage.tsx', import.meta.url),
    'utf8',
  )
  assert.match(overviewSource, /model_alias\?: string \| null/)
  assert.match(overviewSource, /runtime-overview-session-model/)
  assert.match(overviewSource, /value=\{explicitModel \|\| '__runtime__'\}/)
  assert.match(overviewSource, /onChangeSessionModel\(sessionId, model\)/)
  assert.match(appSource, /session\.session\.id === updated\.id \? \{ \.\.\.session, session: updated \} : session/)
  assert.match(appSource, /onChangeSessionModel=\{persistSessionModel\}/)
})

test('evaluation model policy configures one default and an explicit Agent allowlist', () => {
  assert.match(providersSource, /\/api\/admin\/evaluation-model-policy/)
  assert.match(providersSource, /primary_model: primaryModel/)
  assert.match(providersSource, /allowed_evaluation_models: allowedEvaluationModels/)
  assert.match(providersSource, /model === primaryModel/)
  assert.match(providersSource, /disabled=\{savingEvaluationModelPolicy \|\| isPrimary\}/)
  assert.match(providersSource, /providers\.primaryAlwaysAllowed/)
  assert.match(providersSource, /physicalModels\.join\(' \/ '\)/)
  assert.match(providersSource, /Promise\.all\(\[refresh\(\), onModelCatalogChanged\?\.\(\)\]\)/)
})

test('reasoning selector follows the selected model native capability list', () => {
  assert.match(appSource, /selectedModelOption\?\.supported_reasoning_efforts/)
  assert.match(appSource, /reasoningEffortOptions\.includes\('high'\)/)
  assert.match(appSource, /const selectedReasoningEffort = resolveReasoningEffort\(\s*reasoningEffortOptions,\s*selectedSession\?\.reasoning_effort \?\? status\?\.reasoning_effort,\s*\)/)
  assert.doesNotMatch(appSource, /value="default"/)
  assert.doesNotMatch(appSource, /function inferredProviderReasoningEffort/)
  assert.doesNotMatch(appSource, /inferredProviderReasoningEffort\(/)
})

test('providers page configures system default reasoning effort without a default placeholder', () => {
  assert.match(providersSource, /api\.get<InferenceSnapshot>\('\/api\/admin\/inference'\)/)
  assert.match(providersSource, /api\.command\('\/api\/admin\/inference', 'PUT', \{[\s\S]*?model: inferenceSnapshot\.model,[\s\S]*?reasoning_effort: next,[\s\S]*?\}\)/)
  assert.match(providersSource, /aria-label=\{t\('providers\.defaultReasoning'\)\}/)
  assert.doesNotMatch(providersSource, /value="default"/)
})

test('dashboard exposes response annotation toggle in header and renders generic Session IO messages', () => {
  const sessionIoComponent = readFileSync(
    new URL('../src/components/SessionIoMessage.tsx', import.meta.url),
    'utf8',
  )
  assert.match(providersSource, /\/api\/admin\/response-annotations/)
  assert.match(providersSource, /expected_mode: responseAnnotationsMode/)
  assert.match(appSource, /\/api\/admin\/response-annotations/)
  assert.match(appSource, /expected_mode: responseAnnotationsMode/)
  assert.match(
    appSource,
    /className="runtime-side"[\s\S]*?reasoning-summary-toggle[\s\S]*?response-annotations-toggle/s,
  )
  assert.doesNotMatch(appSource, /composer-annotations-control/)
  assert.match(sessionIoComponent, /presentIoMessage/)
  assert.match(sessionIoComponent, /session-io-message/)
  assert.doesNotMatch(sessionIoComponent, /morphz\.response\.annotations/)
})

test('composer permission presets persist the complete Session policy immediately', () => {
  assert.match(appSource, /selectedSession\?\.permission_mode/)
  assert.match(
    appSource,
    /`\/api\/sessions\/\$\{encodeURIComponent\(selectedSessionId\)\}`,[\s\S]*?'PATCH',[\s\S]*?\{ permission_mode: value \}/,
  )
  assert.match(appSource, /<option value="auto_review">\{t\('permission\.autoApproval'\)\}<\/option>/)
  assert.match(appSource, /<option value="request_approval">\{t\('permission\.requestApproval'\)\}<\/option>/)
  assert.match(appSource, /<option value="full_access">\{t\('permission\.fullAccess'\)\}<\/option>/)
  assert.match(appSource, /sandbox_mode === 'workspace-write'[\s\S]*?status\?\.reviewer === 'auto_review'[\s\S]*?'request_approval'/)
  assert.match(zhCatalog, /"autoApproval": "自动审批"/)
  assert.match(zhCatalog, /"requestApproval": "请求审批"/)
})

test('automatic review model is selected from configured routes and hot-saved independently', () => {
  assert.match(providersSource, /snapshot\.reviewer === 'auto_review'/)
  assert.match(providersSource, /routes\.map\(\(\[routeId, route\]\)/)
  assert.match(providersSource, /\/api\/admin\/permissions\/auto-review-model/)
  assert.match(providersSource, /\{ model: reviewerModel \|\| null \}/)
  assert.match(providersSource, /providers\.autoReviewUseMainModel/)
  assert.match(zhCatalog, /仅用于权限审核；切换后不会改变对话模型/)
})

test('provider setup only presents OAuth services whose complete Runtime bootstrap is published', () => {
  assert.match(
    providersSource,
    /api\.get<OAuthSetupServicesResponse>\('\/api\/admin\/providers\/oauth\/services'\)/,
    'the Dashboard must query the authoritative one-click OAuth service catalog',
  )
  assert.match(
    providersSource,
    /setOAuthServicesError\(nextOAuthServices\.error\)/,
    'a missing or rejected service catalog must be visible instead of becoming an unexplained empty dialog',
  )
  assert.match(providersSource, /const registered = new Map\(snapshot\.auth_adapters/)
  assert.match(providersSource, /const services = new Map\(oauthSetupServices/)
})

test('ordinary OAuth setup reviews instructions before starting without exposing internal identifiers', () => {
  assert.match(providersSource, /onClick=\{\(\) => prepareOAuthSetup\(preset\)\}/)
  assert.match(providersSource, /const beginPreparedLogin/)
  assert.match(providersSource, /providers\.loginPreparationHint/)
  assert.match(providersSource, /providers\.generateDeviceCode/)
  assert.match(providersSource, /'\/api\/admin\/providers\/oauth\/start'/)
  assert.match(providersSource, /\{ service \}/)
  assert.match(providersSource, /window\.open\('about:blank'/)
  assert.doesNotMatch(
    providersSource.match(/const startOAuthSetup = async[\s\S]*?\n {2}const mutateAccount/)?.[0] ?? '',
    /providerId|accountId|routeId|physicalModel/,
    'ordinary OAuth setup must not manufacture catalog identifiers in the browser',
  )
  assert.doesNotMatch(
    providersSource.match(/const OAUTH_SETUP_PRESETS:[\s\S]*?\n\]/)?.[0] ?? '',
    /providerId|accountId|routeId|physicalModel|baseUrl/,
    'the browser OAuth catalog must contain service identities only',
  )
  assert.match(providersSource, /provider-oauth-progress/)
  assert.match(providersSource, /provider-oauth-inline-error/)
  assert.doesNotMatch(
    providersSource.match(/const OAUTH_SETUP_PRESETS:[\s\S]*?\n\]/)?.[0] ?? '',
    /id: 'codex-device'/,
    'device code is a Codex login method, not another Codex service',
  )
})

test('remote loopback OAuth submits the browser URL by state and explains both handoff paths', () => {
  assert.match(providersSource, /'\/api\/admin\/providers\/oauth\/callback'/)
  assert.match(providersSource, /\{ redirect_url: callbackResponse \}/)
  assert.match(providersSource, /providers\.remoteLoginCopy/)
  assert.match(providersSource, /providers\.runtimeBrowserOption/)
  assert.match(providersSource, /copyTextToClipboard\(challengeAuthorizationUrl\)/)
  assert.match(providersSource, /providers\.deviceLoginMethodHint/)
  assert.match(providersSource, /copyTextToClipboard\(challenge\.user_code\)/)
  assert.match(providersSource, /readTextFromClipboard\(\)/)
  assert.match(providersSource, /continueLogin\(callbackUrl\)/)
  assert.match(providersSource, /ssh -N -L/)
  assert.match(providersSource, /challenge\.callback_state/)
  assert.match(
    providersSource,
    /challenge\.callback_mode === 'loopback'/,
    'manual callback handoff must only be shown for desktop loopback clients',
  )
  assert.match(
    providersSource,
    /if \(manualCallback\) setChallengePollingSuspended\(true\)/,
    'manual callback submission must stop background polling from overwriting the actionable error',
  )
  assert.match(providersSource, /challengePollingSuspended \|\| busyAccount/)
})
