import test from "node:test";
import assert from "node:assert/strict";
import { conversationZh } from "../apps/web/src/i18n/messages/zh/conversation.js";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import {
  submissionOwnerText,
  verifySubmissionConsumption,
  submissionSyntax,
} from "./fixtures/exchange-submission-contract.js";
import { API } from "typescript/unstable/sync";
import { createVirtualFileSystem } from "typescript/unstable/fs";
import {
  SyntaxKind,
  isArrayLiteralExpression,
  isArrowFunction,
  isAwaitExpression,
  isBinaryExpression,
  isBlock,
  isCallExpression,
  isConditionalExpression,
  isExpressionStatement,
  isFunctionDeclaration,
  isIdentifier,
  isIfStatement,
  isImportDeclaration,
  isNamedImports,
  isNewExpression,
  isObjectLiteralExpression,
  isParenthesizedExpression,
  isPropertyAssignment,
  isShorthandPropertyAssignment,
  isSpreadAssignment,
  isStringLiteral,
  isTryStatement,
  isTypeAliasDeclaration,
  isVariableDeclaration,
  isVariableStatement,
  type Identifier,
  type Node,
  type SourceFile,
} from "typescript/unstable/ast";

// A finite gate for this submission protocol and its real App callsite only.
// Runtime/Host remain authority, client owns outbox, and the consumed command
// owner owns preparation lock/feedback through App's unchanged registrations.
// Traces/browser tests, not this AST gate, prove
// outcomes, async scheduling, React effects or native/visual equivalence.
const oracleText = `
const conditions = [
  !asAnnotation && !captured.continuation && !captured.taskResult && !captured.scriptGeneration && !cognitive && !captured.reading && !captured.selection && !captured.textQuotes?.length && !captured.skipReading && readingExpected,
  !captured.continuation && canAuthorizeDirectories && (directoryState.scope !== directoryScope || !directoryState.ready),
  asAnnotation && (!artifact || !captured.selection || !captured.revision),
  !captured.continuation && (asAnnotation || captured.taskResult) && captured.attachments?.length,
  captured.continuation,
  captured.taskResult && !asAnnotation,
  asAnnotation && artifact && captured.selection && captured.revision
];
const context = {
  projectId: project.id, conversationId, firstConversation, artifact, activeInstance,
  browserPage, readingExpected, currentReading, cognitiveSurface, cognitiveSurfaceContext, canAuthorizeDirectories,
  directoryScope, directoryState, capabilities: {
    directedInput: client.boot?.capabilities.directedInput,
    conversationOnFirstInput: client.boot?.capabilities.conversationOnFirstInput,
    runtimeConfigured: client.boot?.runtime.configured,
  }
};
const ports = {
  execute: client.execute,
  prepareBrowserFiles,
  prepareBrowserDefault,
  profile: { flush: profile.flush, assertCurrentScope: profile.assertCurrentScope },
  evaluation,
  execution,
  interruption,
  isCurrentSurface: () => currentContext.current === key,
  originalInput: (id) => state!.inputs.find((input) => input.id === id),
  persistSupplement: (command) => updateDraft(key, (old) => ({ ...old, pendingSupplement: command, continuationFailure: undefined })),
  onInputStaged,
};
const onInputStaged = (inputId: string) => {
  rememberInput(inputId);
  staged = true;
  updateDraft(key, (current) => consumeComposerDraft(current, emptyDraft));
  setRevealedInputs((old) => ({ ...old, [conversationId]: inputId }));
  if (currentContext.current === key) { setMobileCollaboration(false); showSentInput(key); }
  sendPending.current = false; setSending(false);
};
const onResolved = (result) => {
  if (!staged && result.kind === "input" && currentContext.current === key) rememberInput(result.receipt.entityId);
  if (result.kind === "supplement") setRevealedInputs((old) => ({ ...old, [conversationId]: result.receipt.entityId }));
  else if (result.kind === "annotation") setAnnotationRefresh((value) => value + 1);
  if (!staged) updateDraft(key, (current) => consumeComposerDraft(current, emptyDraft));
  if (!staged && currentContext.current === key) {
    if (asAnnotation) { openCollaboration(); requestSentInputFocus(key); }
    else if (captured.continuation || !captured.taskResult) { setMobileCollaboration(false); showSentInput(key); }
  }
};
const onRejected = (e) => {
  if (staged) return;
  if (captured.continuation) {
    const reason = e instanceof RequestError && e.code === "work_closed" ? "closed"
      : e instanceof RequestError && e.status < 500 && e.status !== 408 ? "changed" : "unknown";
    updateDraft(key, (old) => ({ ...old, continuationFailure: reason, ...(reason !== "unknown" ? { pendingSupplement: undefined } : {}) }));
  }
  setInputErrors((old) => ({ ...old, [key]: e instanceof Error ? e.message : "保存失败，草稿已保留。" }));
};
const onSettled = () => { if (!staged) { sendPending.current = false; setSending(false); } };
const fallbackOriginal = captured.continuationSource ? undefined : ports.originalInput(captured.continuation.inputId);
const supplementSource = captured.continuationSource ?? (original ? {
  inputId: original.id, projectId: original.projectId,
  conversationId: discussionId(original), artifactId: original.artifactId,
  artifactRevision: original.artifactRevision, targetActantId: original.targetActantId,
} : undefined);
const sourceFields = { continuation: captured.continuation, projectId: source!.projectId,
  conversationId: source!.conversationId, artifactId: source!.artifactId,
  artifactRevision: source!.artifactRevision, selection: "", body: captured.body,
  targetActantId: source!.targetActantId };
function finalCallbacks() {
  try { ports.onResolved(result); } catch (error) { ports.onRejected(error); } finally { ports.onSettled(); }
}
function profileOrder() { await ports.profile.flush(); const initialSessionEvaluation = await ports.evaluation?.prepareInput(); ports.profile.assertCurrentScope(); if (!ports.isCurrentSurface()) throw new Error("工作范围已切换，草稿已保留，请回到原处发送。"); }
const evaluationFields = {
  ...(ports.evaluation
    ? {
      ...(initialSessionEvaluation ? { initialSessionEvaluation } : {}),
      ...(captured.requestEvaluation?.model ? { model: captured.requestEvaluation.model } : {}),
      ...(captured.requestEvaluation?.reasoningEffort ? { reasoningEffort: captured.requestEvaluation.reasoningEffort } : {}),
    }
    : { ...(captured.model ? { model: captured.model } : {}), ...(captured.reasoningEffort ? { reasoningEffort: captured.reasoningEffort } : {}) }),
};
const cognitiveFields = {
  // Reviewed builtin extension: only its selected resource reference, never a screen or authority.
  ...(inputApplicationReference(activeInstance, cognitive) ? { application: inputApplicationReference(activeInstance, cognitive) } : {}),
  ...(cognitiveObject ? { cognitiveObject } : {}),
  ...(cognitiveApplication ? { cognitiveApplication } : {}),
  ...(browserPage && !cognitive && activeInstance?.applicationId === "morphz.browser" ? { browser: { pageId: browserPage.pageId, epoch: browserPage.epoch, url: browserPage.url, title: browserPage.title } } : {}),
};
function executionFileAdmission() {
  const browserInput = captured.browserFiles?.length || captured.browserWorkspace;
  if (
    (browserInput || captured.executionFiles?.length) &&
    (captured.continuation || captured.taskResult || asAnnotation || artifact ||
      activeInstance || cognitive || captured.scriptGeneration)
  )
    throw new Error("当前输入不支持本地执行文件，请保留草稿并回到普通对话发送。");
}
async function executionFilePreparation() {
  if (browserInput && !ports.prepareBrowserFiles)
    throw new Error("浏览器工作区当前无法连接，文件和草稿已保留。");
  let connectedBrowser: void | string = undefined;
  if (!ports.execution?.executionTargetId && !browserInput && ports.prepareBrowserDefault) {
    try { connectedBrowser = await ports.prepareBrowserDefault(initialSessionEvaluation); } catch {}
  }
  const executionFiles = [
    ...(captured.executionFiles ?? []),
    ...(browserInput
      ? await ports.prepareBrowserFiles!(
          captured.browserFiles ?? [],
          captured.browserWorkspace,
          firstConversation ? initialSessionEvaluation : undefined,
        )
      : []),
  ];
  const taskDirectoryProofs = taskDirectoryProofsFor(executionFiles, captured.desktopFileSources);
  const fileTargets = new Set(executionFiles.map((file) => file.targetId));
  const selectedTarget = ports.execution?.executionTargetId;
  if (fileTargets.size > 1 ||
    (ports.execution?.targetExplicit && selectedTarget && fileTargets.size && !fileTargets.has(selectedTarget)))
    throw new Error("文件和执行节点不在同一处，请选用文件所在的节点。");
  const executionTargetId = executionFiles[0]?.targetId || selectedTarget || connectedBrowser;
  const interruptIfPending = await ports.interruption?.();
}
const executionSettings = {
  ...(executionTargetId ? { executionTargetId } : {}),
  ...(ports.execution?.permissionMode ? { permissionMode: ports.execution.permissionMode } : {}),
  ...(interruptIfPending ? { interruptIfPending } : {}),
};
const executionFilePayload = {
  ...(executionFiles.length ? { executionFiles } : {}),
  ...(taskDirectoryProofs.length ? { taskDirectoryProofs } : {}),
};
`;
type Parsed = {
  source: SourceFile;
  symbols: Map<Node, number>;
  parents: Map<Node, Node>;
};
function walk(node: Node, visit: (node: Node) => void) {
  visit(node);
  node.forEachChild((child) => walk(child, visit));
}
function parse(contents: Record<string, string>): Map<string, Parsed> {
  const directory = "/exchange-submission-boundary-fixtures";
  const config = `${directory}/tsconfig.json`;
  const files = Object.fromEntries(
    Object.entries(contents).map(([name, source]) => [
      `${directory}/${name}`,
      source,
    ]),
  );
  files[config] = JSON.stringify({
    compilerOptions: { noLib: true, noResolve: true, jsx: "preserve" },
    files: Object.keys(contents),
  });
  const api = new API({ cwd: directory, fs: createVirtualFileSystem(files) });
  try {
    const snapshot = api.updateSnapshot({ openProjects: [config] });
    try {
      const project = snapshot.getProject(config)!;
      assert.deepEqual(
        project.program.getSyntacticDiagnostics(),
        [],
        "Invalid fixtures cannot pass",
      );
      return new Map(
        Object.keys(contents).map((name) => {
          const source = project.program.getSourceFile(`${directory}/${name}`)!;
          const names: Identifier[] = [];
          const parents = new Map<Node, Node>();
          walk(source, (node) => {
            if (isIdentifier(node)) names.push(node);
            node.forEachChild((child) => {
              parents.set(child, node);
            });
          });
          const resolved = project.checker.getSymbolAtLocation(names);
          const symbols = new Map<Node, number>();
          names.forEach((node, index) => {
            // A shorthand property has its own property symbol; this protocol
            // needs the lexical value symbol, e.g. the actual awaited receipt.
            const parent = parents.get(node);
            const symbol =
              parent && isShorthandPropertyAssignment(parent)
                ? project.checker.getShorthandAssignmentValueSymbol(parent)
                : resolved[index];
            if (symbol) symbols.set(node, symbol.id);
          });
          return [name, { source, symbols, parents }];
        }),
      );
    } finally {
      snapshot.dispose();
    }
  } finally {
    api.close();
  }
}
function nodes(node: Node | undefined, match: (node: Node) => boolean): Node[] {
  const found: Node[] = [];
  if (node)
    walk(node, (child) => {
      if (match(child)) found.push(child);
    });
  return found;
}
function functions(node: Node, name: string) {
  return nodes(
    node,
    (child) => isFunctionDeclaration(child) && child.name?.text === name,
  ).filter(isFunctionDeclaration);
}
function variable(node: Node, name: string) {
  return nodes(
    node,
    (child) =>
      isVariableDeclaration(child) &&
      isIdentifier(child.name) &&
      child.name.text === name,
  ).filter(isVariableDeclaration);
}
function calls(node: Node | undefined, expression: string) {
  return nodes(
    node,
    (child) =>
      isCallExpression(child) && child.expression.getText() === expression,
  ).filter(isCallExpression);
}
function syntax(node: Node): unknown {
  if (
    isCallExpression(node) &&
    node.arguments.length === 1 &&
    isIdentifier(node.expression) &&
    node.expression.text === "t" &&
    isStringLiteral(node.arguments[0]!) &&
    node.arguments[0]!.text.startsWith("conversation.submit.") &&
    Object.hasOwn(conversationZh, node.arguments[0]!.text)
  ) {
    return [
      SyntaxKind.StringLiteral,
      JSON.stringify(
        conversationZh[
          node.arguments[0]!.text as keyof typeof conversationZh
        ],
      ),
    ];
  }
  if (isBlock(node) && node.statements.length === 0) return [node.kind, []];
  const children: unknown[] = [];
  node.forEachChild((child) => {
    children.push(syntax(child));
  });
  return [node.kind, children.length ? children : node.getText()];
}
function same(left: Node | undefined, right: Node | undefined) {
  return (
    !!left &&
    !!right &&
    JSON.stringify(syntax(left)) === JSON.stringify(syntax(right))
  );
}
function properties(node: Node | undefined) {
  const result = new Map<string, Node>();
  if (node && isObjectLiteralExpression(node))
    for (const prop of node.properties) {
      if (isPropertyAssignment(prop) && isIdentifier(prop.name))
        result.set(prop.name.text, prop.initializer);
      else if (isShorthandPropertyAssignment(prop) && isIdentifier(prop.name))
        result.set(prop.name.text, prop.name);
    }
  return result;
}
function operationFields(node: Node | undefined): string[] {
  if (node && isParenthesizedExpression(node))
    return operationFields(node.expression);
  if (node && isConditionalExpression(node))
    return operationFields(node.whenTrue).concat(
      operationFields(node.whenFalse),
    );
  if (!node || !isObjectLiteralExpression(node)) return [];
  return node.properties.flatMap((prop) => {
    if (isPropertyAssignment(prop) || isShorthandPropertyAssignment(prop))
      return [prop.name.getText()];
    if (isSpreadAssignment(prop)) {
      const expr = isParenthesizedExpression(prop.expression)
        ? prop.expression.expression
        : prop.expression;
      if (isConditionalExpression(expr))
        return operationFields(expr.whenTrue).concat(
          operationFields(expr.whenFalse),
        );
    }
    return ["<unreviewed-spread>"];
  });
}
function importedSymbols(parsed: Parsed, path: string) {
  const entries = new Map<string, number>();
  for (const statement of parsed.source.statements) {
    if (
      isImportDeclaration(statement) &&
      isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text === path &&
      statement.importClause?.namedBindings &&
      isNamedImports(statement.importClause.namedBindings)
    ) {
      for (const binding of statement.importClause.namedBindings.elements) {
        if (
          binding.isTypeOnly ||
          statement.importClause.phaseModifier === SyntaxKind.TypeKeyword
        )
          continue;
        const symbol = parsed.symbols.get(binding.name);
        if (symbol !== undefined)
          entries.set((binding.propertyName ?? binding.name).text, symbol);
      }
    }
  }
  return entries;
}
function importedCalls(
  parsed: Parsed,
  entries: Map<string, number>,
  name: string,
) {
  return nodes(
    parsed.source,
    (node) =>
      isCallExpression(node) &&
      isIdentifier(node.expression) &&
      entries.has(name) &&
      parsed.symbols.get(node.expression) === entries.get(name),
  ).filter(isCallExpression);
}
const oracle = parse({ "oracle.ts": oracleText }).get("oracle.ts")!.source;
const expected = (name: string) => variable(oracle, name)[0]!.initializer!;
const finalCallbacks = functions(
  oracle,
  "finalCallbacks",
)[0]!.body!.statements.filter(isTryStatement)[0]!;
assert.ok(finalCallbacks);
const conditionArray = expected("conditions");
assert.ok(isArrayLiteralExpression(conditionArray));
const expressionOracles = isArrayLiteralExpression(conditionArray)
  ? conditionArray.elements
  : [];

function ownership(
  ownerText: string,
  appText: string,
  modelText: string,
  commandText = submissionOwnerText,
): string[] {
  // Check actual App import/capture/aliases without replacing the actual command
  // callbacks under test. The original protocol rules below now inspect them in
  // their real owner, not a synthesized original App or an omitted callsite.
  verifySubmissionConsumption(appText, commandText);
  const parsed = parse({
    "owner.ts": ownerText,
    "App.tsx": appText,
    "model.ts": modelText,
    "commands.ts": commandText,
  });
  const owner = parsed.get("owner.ts")!,
    app = parsed.get("commands.ts")!,
    model = parsed.get("model.ts")!;
  const failures = new Set<string>();
  const check = (valid: boolean, rule: string) => {
    if (!valid) failures.add(rule);
  };
  const runtime = new Map([
    ["../i18n/index.js", new Set(["t"])],
    ["../../../../packages/core/src/model.js", new Set(["discussionId"])],
    ["../../../../packages/core/src/execution-files.js", new Set(["taskDirectoryProofsFor"])],
    [
      "../../../../packages/core/src/text-quotes.js",
      new Set(["quotedInputText"]),
    ],
    [
      "../../../../packages/core/src/cognitive-app-object-locator.js",
      new Set(["parseCognitiveAppObjectLocator"]),
    ],
    [
      "../../../../packages/core/src/cognitive-app-application-target.js",
      new Set([
        "guardCognitiveAppApplicationCommand",
        "parseCognitiveAppApplicationTarget",
        "sameCognitiveAppApplicationTarget",
      ]),
    ],
    [
      "../../../../packages/core/src/cognitive-app-surface-context.js",
      new Set(["parseCognitiveSurfaceContext"]),
    ],
    [
      "../../../../packages/cognitive-app-sdk/src/protocol.js",
      new Set(["parseWireJson"]),
    ],
    [
      "../../../../packages/cognitive-app-sdk/src/domain-wire.js",
      new Set(["parseDomainAuthority"]),
    ],
    ["./work-surface.js", new Set(["cognitiveWorkSurfaceKey"])],
    [
      "./input-application-reference.js",
      new Set(["inputApplicationReference"]),
    ],
    ["./input-surface-association.js", new Set(["inputSurfaceContext"])],
  ]);
  const types = new Set([
    ...runtime.keys(),
    "../../../../packages/core/src/local-files.js",
    "../../../../packages/core/src/composer-preferences.js",
    "../../../../packages/core/src/session-permissions.js",
    "../reading-context-model.js",
    "./exchange-drafts.js",
    "../../../../packages/core/src/session-evaluation.js",
  ]);
  for (const statement of owner.source.statements) {
    check(
      isImportDeclaration(statement) ||
        isTypeAliasDeclaration(statement) ||
        isFunctionDeclaration(statement),
      "no-module-store-hooks-or-construction-effects",
    );
    if (!isImportDeclaration(statement)) continue;
    const path = isStringLiteral(statement.moduleSpecifier)
      ? statement.moduleSpecifier.text
      : "";
    const clause = statement.importClause,
      bindings = clause?.namedBindings;
    check(
      !!clause && !clause.name && !!bindings && isNamedImports(bindings),
      "explicit-owner-dependencies",
    );
    if (bindings && isNamedImports(bindings))
      for (const entry of bindings.elements) {
        check(
          clause?.phaseModifier === SyntaxKind.TypeKeyword || entry.isTypeOnly
            ? types.has(path)
            : !!runtime.get(path)?.has((entry.propertyName ?? entry.name).text),
          "owner-only-core-runtime-and-pure-type-dependencies",
        );
      }
  }
  for (const statement of model.source.statements) {
    check(
      isTypeAliasDeclaration(statement) ||
        (isImportDeclaration(statement) &&
          isStringLiteral(statement.moduleSpecifier) &&
          statement.moduleSpecifier.text ===
            "../../../packages/core/src/reader.js" &&
          statement.importClause?.phaseModifier === SyntaxKind.TypeKeyword),
      "reading-model-is-type-only-not-react-page",
    );
  }
  const submits = functions(owner.source, "submitExchangeDraft");
  const submit = submits[0];
  check(
    submits.length === 1 &&
      nodes(owner.source, isFunctionDeclaration).length === 1 &&
      submit?.modifiers?.some(
        (modifier) => modifier.kind === SyntaxKind.AsyncKeyword,
      ) === true,
    "one-stateless-async-submission-function",
  );
  const statements = submit?.body?.statements;
  const transaction = statements?.find(isTryStatement);
  check(
    !!statements &&
      statements.length === 2 &&
      isVariableStatement(statements[0]!) &&
      !!transaction &&
      statements[1] === transaction,
    "snapshot-unpack-then-one-execution-boundary",
  );
  const surfaceContext = calls(submit, "inputSurfaceContext");
  check(
    surfaceContext.length === 1 &&
      surfaceContext[0]!.arguments.map((arg) => arg.getText()).join(",") ===
        "context,captured" &&
      !!statements &&
      isVariableStatement(statements[0]!) &&
      statements[0]!.declarationList.declarations[0]?.initializer ===
        surfaceContext[0],
    "surface-unlink-policy-is-captured-once-before-admission",
  );
  if (transaction) {
    check(
      same(transaction.catchClause, finalCallbacks.catchClause) &&
        same(transaction.finallyBlock, finalCallbacks.finallyBlock),
      "synchronous-rejected-settled-callbacks-in-owner-boundary",
    );
    check(
      same(
        transaction.tryBlock.statements.at(-1),
        finalCallbacks.tryBlock.statements[0],
      ),
      "resolved-callback-before-return-and-finally",
    );
    // Reviewed finite source admission. This syntax fingerprint is not a
    // permission proof; independent controlled outcome tests cover old V1,
    // await mutation, getters and current target mismatch. All original
    // branch/receipt/async/command mutation gates remain below unchanged.
    const fullSequence = transaction.tryBlock.statements;
    check(
      fullSequence.length === 26 &&
        createHash("sha256")
          .update(
            JSON.stringify(fullSequence.slice(0, 17).map(submissionSyntax)),
          )
          .digest("hex") ===
          "c055cac35cc6d211ca32cbbb030ce7b467ce7511b387946ea64ce217f92657b0",
      "exact-cognitive-source-snapshot-admission-before-first-await",
    );
    const sequence = fullSequence.slice(17);
    const fileAdmission = functions(oracle, "executionFileAdmission")[0]!.body!.statements;
    check(
      fileAdmission.every((entry, index) => same(sequence[index + 4], entry)),
      "execution-files-reject-special-input-before-preparation-or-dispatch",
    );
    check(
      sequence.length === 9 && sequence.slice(0, 4).every(isIfStatement),
      "original-preflight-order-before-four-branches",
    );
    for (let index = 0; index < 4; index++) {
      const guard = sequence[index];
      check(
        !!guard &&
          isIfStatement(guard) &&
          same(guard.expression, expressionOracles[index]),
        "reading-directory-annotation-attachment-guards-unchanged",
      );
    }
    const branches: Node[] = [];
    let current: Node | undefined = sequence[7];
    for (let index = 0; index < 3; index++) {
      if (!current || !isIfStatement(current)) break;
      check(
        same(current.expression, expressionOracles[index + 4]),
        "four-exclusive-submission-branches-original-priority",
      );
      branches.push(current.thenStatement);
      current = current.elseStatement;
    }
    if (current) branches.push(current);
    check(
      branches.length === 4 &&
        branches.every(isBlock) &&
        calls(submit, "ports.execute").length === 4,
      "one-execute-per-branch-no-added-command",
    );
    const expectedKinds = ["supplement", "task-result", "annotation", "input"];
    const allowedFields = [
      "type,continuation,projectId,conversationId,artifactId,artifactRevision,selection,body,textQuotes,targetActantId,attachments",
      "type,taskId,expectedRevision,body",
      "type,artifactId,artifactRevision,quote,page,body",
      // The two mutually exclusive branches are explicit one-shot and legacy request.
      "type,dispatchMode,executionTargetId,permissionMode,interruptIfPending,initialSessionEvaluation,model,reasoningEffort,model,reasoningEffort,projectId,conversationId,newConversation,application,artifactId,artifactRevision,selection,cognitiveObject,cognitiveApplication,cognitiveSurface,reading,body,textQuotes,scriptGeneration,directories,attachments,executionFiles,taskDirectoryProofs,browser,intent,targetActantId",
    ];
    branches.forEach((branch, index) => {
      const execute = calls(branch, "ports.execute");
      check(
        execute.length === 1 &&
          !!owner.parents.get(execute[0]!) &&
          isAwaitExpression(owner.parents.get(execute[0]!)!),
        "each-execute-awaited-in-its-original-branch",
      );
      const result = nodes(
        branch,
        (node) => isBinaryExpression(node) && node.left.getText() === "result",
      ).filter(isBinaryExpression);
      const kind = properties(result[0]?.right).get("kind");
      check(
        result.length === 1 &&
          !!kind &&
          isStringLiteral(kind) &&
          kind.text === expectedKinds[index],
        "branch-result-facts-not-generic-success",
      );
      const receipt = variable(branch, "receipt")[0],
        delivered = properties(result[0]?.right).get("receipt");
      check(
        !!receipt &&
          isIdentifier(receipt.name) &&
          !!receipt.initializer &&
          isAwaitExpression(receipt.initializer) &&
          receipt.initializer.expression === execute[0] &&
          !!delivered &&
          isIdentifier(delivered) &&
          owner.symbols.get(receipt.name) !== undefined &&
          owner.symbols.get(receipt.name) === owner.symbols.get(delivered),
        "only-real-awaited-receipt-delivered-to-feedback",
      );
      const command =
        index === 0 ? variable(branch, "command")[0]?.initializer : undefined;
      const operation =
        command && isBinaryExpression(command)
          ? properties(command.right).get("operation")
          : execute[0]?.arguments[0];
      check(
        operationFields(operation).join(",") === allowedFields[index],
        "exact-operation-field-families-no-supplement-scope-escalation",
      );
      if (index === 0) {
        check(
          !!command &&
            isBinaryExpression(command) &&
            command.operatorToken.kind === SyntaxKind.QuestionQuestionToken &&
            command.left.getText() === "captured.pendingSupplement",
          "pending-command-short-circuit-no-new-retry-identity",
        );
        const actual = properties(operation);
        check(
          same(
            variable(branch, "original")[0]?.initializer,
            expected("fallbackOriginal"),
          ) &&
            same(
              variable(branch, "source")[0]?.initializer,
              expected("supplementSource"),
            ),
          "supplement-uses-original-request-not-current-surface",
        );
        for (const [name, value] of properties(expected("sourceFields")))
          check(
            same(actual.get(name), value),
            "supplement-uses-original-request-not-current-surface",
          );
        const persist = calls(branch, "ports.persistSupplement");
        check(
          persist.length === 1 &&
            persist[0]!.pos < execute[0]!.pos &&
            persist[0]!.arguments[0]?.getText() === "command" &&
            execute[0]!.arguments.map((arg) => arg.getText()).join(",") ===
              "command.operation,true,undefined,command.commandId",
          "supplement-persist-before-transport-no-staging-unlock",
        );
      } else if (index === 3) {
        check(
          !!operation &&
            isObjectLiteralExpression(operation) &&
            isObjectLiteralExpression(expected("evaluationFields")) &&
            same(
              operation.properties[5],
              (
                expected(
                  "evaluationFields",
                ) as import("typescript/unstable/ast").ObjectLiteralExpression
              ).properties[0],
            ),
          "session-default-admission-never-copies-draft-task-bindings",
        );
        const executionSettings = expected("executionSettings");
        check(
          !!operation && isObjectLiteralExpression(operation) &&
            isObjectLiteralExpression(executionSettings) &&
            executionSettings.properties.every((value, index) =>
              same(operation.properties[index + 2], value)),
          "only-captured-request-settings-on-ordinary-input",
        );
        const cognitiveFields = expected("cognitiveFields");
        check(
          isObjectLiteralExpression(cognitiveFields),
          "finite-cognitive-payload-oracle",
        );
        if (
          operation &&
          isObjectLiteralExpression(operation) &&
          isObjectLiteralExpression(cognitiveFields)
        )
          for (const [
            fieldIndex,
            expectedSpread,
          ] of cognitiveFields.properties.entries()) {
            const family = [
              "application",
              "cognitiveObject",
              "cognitiveApplication",
              "browser",
            ][fieldIndex]!;
            const candidates = operation.properties
              .filter(isSpreadAssignment)
              .filter((prop) => {
                const expr = isParenthesizedExpression(prop.expression)
                  ? prop.expression.expression
                  : prop.expression;
                return (
                  isConditionalExpression(expr) &&
                  operationFields(expr.whenTrue).includes(family)
                );
              });
            check(
              candidates.length === 1 && same(candidates[0], expectedSpread),
              "exact-cognitive-payload-no-implicit-harness-or-head",
            );
          }
        const flush = calls(branch, "ports.profile.flush"),
          evaluation = calls(branch, "ports.evaluation?.prepareInput"),
          scope = calls(branch, "ports.profile.assertCurrentScope"),
          surface = calls(branch, "ports.isCurrentSurface");
        check(
          flush.length === 1 &&
            evaluation.length === 1 &&
            scope.length === 1 &&
            surface.length === 1 &&
            isAwaitExpression(owner.parents.get(flush[0]!)!) &&
            isAwaitExpression(owner.parents.get(evaluation[0]!)!) &&
            flush[0]!.pos < evaluation[0]!.pos &&
            evaluation[0]!.pos < scope[0]!.pos &&
            scope[0]!.pos < surface[0]!.pos &&
            surface[0]!.pos < execute[0]!.pos &&
            operation!.pos > surface[0]!.pos,
          "normal-profile-flush-assert-current-before-operation-construction",
        );
        const original = functions(oracle, "profileOrder")[0]!.body!.statements;
        if (isBlock(branch)) {
          const filePreparation = functions(oracle, "executionFilePreparation")[0]!.body!.statements;
          check(
            filePreparation.every((entry, index) => same(branch.statements[[1, 4, 5, 6, 7, 8, 9, 10, 11, 12][index]!], entry)),
            "browser-files-prepared-once-only-for-admitted-root",
          );
          check(
            [2, 3, 13, 14].every((index, offset) =>
              same(branch.statements[index], original[offset])),
            "profile-await-and-current-surface-denial-not-ignored",
          );
        }
        const filePayload = expected("executionFilePayload");
        if (operation && isObjectLiteralExpression(operation) && isObjectLiteralExpression(filePayload)) {
          const matches = operation.properties.filter((prop) => operationFields(
            isSpreadAssignment(prop) ? prop.expression : undefined,
          ).some((name) => name === "executionFiles" || name === "taskDirectoryProofs"));
          check(matches.length === 2 && matches.every((prop, i) => same(prop, filePayload.properties[i])),
            "root-includes-only-its-prepared-execution-file-references");
        }
        check(
          execute[0]!.arguments
            .slice(1)
            .map((arg) => arg.getText())
            .join(",") ===
            "!!capabilities.runtimeConfigured,undefined,firstConversation?.inputId,ports.onInputStaged",
          "new-root-first-input-identity-and-client-staging-port",
        );
      } else
        check(
          execute[0]?.arguments.length === 1,
          "non-input-operation-preserves-default-gateway-options",
        );
    });
    check(
      calls(submit, "ports.profile.flush").length === 1 &&
        calls(submit, "ports.profile.assertCurrentScope").length === 1 &&
        calls(submit, "ports.isCurrentSurface").length === 1,
      "profile-only-for-new-root-not-directed-or-human-write",
    );
  }
  const imports = importedSymbols(
    owner,
    "../../../../packages/core/src/model.js",
  );
  check(
    importedCalls(owner, imports, "discussionId").length === 1 &&
      importedCalls(
        owner,
        importedSymbols(owner, "../../../../packages/core/src/text-quotes.js"),
        "quotedInputText",
      ).length === 2,
    "real-core-helper-imports-not-same-name-local-fakes",
  );
  for (const [path, names] of runtime)
    for (const name of names) {
      if (["discussionId", "quotedInputText"].includes(name)) continue;
      const bound = importedSymbols(owner, path).get(name);
      const actualCalls = submit ? calls(submit, name) : [];
      check(
        bound !== undefined &&
          actualCalls.length > 0 &&
          actualCalls.every(
            (call) =>
              isIdentifier(call.expression) &&
              owner.symbols.get(call.expression) === bound,
          ),
        "new-source-helpers-are-actual-bound-imports",
      );
    }
  const allowedCalls = new Set([
    "Object.getOwnPropertyDescriptor",
    "parseCognitiveAppObjectLocator",
    "guardCognitiveAppApplicationCommand",
    "parseCognitiveAppApplicationTarget",
    "sameCognitiveAppApplicationTarget",
    "parseWireJson",
    "parseDomainAuthority",
    "cognitiveWorkSurfaceKey",
    "inputApplicationReference",
    "parseCognitiveSurfaceContext",
    "inputSurfaceContext",
    "JSON.parse",
    "JSON.stringify",
    "currentReading?.capture",
    "structuredClone",
    "crypto.randomUUID",
    "discussionId",
    "quotedInputText",
    "ports.originalInput",
    "ports.persistSupplement",
    "ports.execute",
    "ports.prepareBrowserFiles!",
    "ports.prepareBrowserDefault",
    "ports.interruption",
    "executionFiles.map",
    "taskDirectoryProofsFor",
    "fileTargets.has",
    "ports.profile.flush",
    "ports.evaluation?.prepareInput",
    "ports.profile.assertCurrentScope",
    "ports.isCurrentSurface",
    "ports.onResolved",
    "ports.onRejected",
    "ports.onSettled",
    "t",
  ]);
  const portsParameter = submit?.parameters[4]?.name;
  const portsSymbol =
    portsParameter && isIdentifier(portsParameter)
      ? owner.symbols.get(portsParameter)
      : undefined;
  walk(owner.source, (node) => {
    if (isCallExpression(node)) {
      check(
        allowedCalls.has(node.expression.getText()),
        "no-direct-transport-storage-react-or-implicit-retry",
      );
      if (node.expression.getText().startsWith("ports."))
        check(
          portsSymbol !== undefined &&
            nodes(
              node.expression,
              (part) => isIdentifier(part) && part.text === "ports",
            ).every((part) => owner.symbols.get(part) === portsSymbol),
          "semantic-ports-use-real-supplied-parameter-not-local-fakes",
        );
    }
    if (isNewExpression(node))
      check(
        isIdentifier(node.expression) && ["Error", "Set"].includes(node.expression.text),
        "owner-no-service-store-or-extra-retry-construction",
      );
    check(
      ![
        SyntaxKind.ForStatement,
        SyntaxKind.ForInStatement,
        SyntaxKind.ForOfStatement,
        SyntaxKind.WhileStatement,
        SyntaxKind.DoStatement,
      ].includes(node.kind),
      "owner-no-implicit-command-retry-loop",
    );
    if (isIdentifier(node))
      check(
        ![
          "window",
          "document",
          "globalThis",
          "localStorage",
          "sessionStorage",
          "setTimeout",
          "setInterval",
          "fetch",
          "latestRef",
        ].includes(node.text),
        "owner-no-dom-outbox-or-latest-global-state",
      );
  });
  const host = functions(app.source, "createExchangeSubmissionCommands")[0];
  const send = host && functions(host, "send")[0];
  const entries = importedCalls(
    app,
    importedSymbols(app, "./submit-exchange-draft.js"),
    "submitExchangeDraft",
  );
  const entry = entries[0];
  check(
    entries.length === 1 &&
      !!send &&
      nodes(send, (node) => node === entry).length === 1,
    "one-real-imported-submission-entry-in-send",
  );
  const entryStatement = entry && app.parents.get(entry),
    lastStatement = send?.body?.statements.at(-1);
  check(
    !!entryStatement &&
      isAwaitExpression(entryStatement) &&
      !!lastStatement &&
      isExpressionStatement(lastStatement) &&
      app.parents.get(entryStatement) === lastStatement &&
      entry?.arguments.length === 5 &&
      entry.arguments
        .slice(0, 3)
        .map((arg) => arg.getText())
        .join(",") === "captured,asAnnotation,dispatchMode",
    "no-ui-cleanup-after-awaiting-submission-owner",
  );
  check(
    same(entry?.arguments[3], expected("context")),
    "captured-render-context-only-no-client-state-setter-bag",
  );
  const suppliedPorts = properties(entry?.arguments[4]);
  // Include the three UI callbacks after the shared ports, with no defaults.
  check(
    [...suppliedPorts.keys()].join(",") ===
      "execute,prepareBrowserFiles,prepareBrowserDefault,profile,evaluation,execution,interruption,isCurrentSurface,originalInput,persistSupplement,onInputStaged,onResolved,onRejected,onSettled",
    "complete-named-semantic-ports",
  );
  for (const [name, value] of properties(expected("ports")))
    check(
      same(suppliedPorts.get(name), value),
      "original-gateway-profile-current-key-and-pending-writer-seams",
    );
  for (const name of ["onResolved", "onRejected", "onSettled"]) {
    const callback = suppliedPorts.get(name);
    check(
      !!callback && isArrowFunction(callback) && same(callback, expected(name)),
      "synchronous-original-receipt-error-lock-feedback",
    );
  }
  check(
    !!send &&
      same(
        variable(send, "onInputStaged")[0]?.initializer,
        expected("onInputStaged"),
      ) &&
      variable(send, "staged")[0]?.initializer?.getText() === "false",
    "same-staged-closure-consumes-origin-and-releases-preparation-once",
  );
  check(
    calls(send, "client.execute").length === 0 &&
      calls(send, "profile.flush").length === 0 &&
      calls(send, "quotedInputText").length === 0,
    "app-send-does-not-duplicate-operation-protocol",
  );
  return [...failures];
}
const owner = readFileSync(
  new URL("../apps/web/src/host/submit-exchange-draft.ts", import.meta.url),
  "utf8",
);
const app = readFileSync(
  new URL("../apps/web/src/App.tsx", import.meta.url),
  "utf8",
);
const model = readFileSync(
  new URL("../apps/web/src/reading-context-model.ts", import.meta.url),
  "utf8",
);
function changed(source: string, before: string, after: string) {
  assert.equal(
    source.split(before).length - 1,
    1,
    `Fixture must change exactly one seam: ${before}`,
  );
  return source.replace(before, after);
}
function reject(
  ownerText: string,
  appText: string,
  rule: string,
  modelText = model,
  commandText = submissionOwnerText,
) {
  assert.ok(
    ownership(ownerText, appText, modelText, commandText).includes(rule),
    `Expected designated violation: ${rule}`,
  );
}
test("submission owner uses the real imported seam and preserves finite protocol boundaries", () => {
  assert.deepEqual(ownership(owner, app, model), []);
});
test("submission gate rejects detached browser file preparation and unbound references", () => {
  for (const [before, after, rule] of [
    ["(browserInput || captured.executionFiles?.length) &&", "browserInput &&",
      "execution-files-reject-special-input-before-preparation-or-dispatch"],
    ["            captured.browserFiles ?? [],", "            [],",
      "browser-files-prepared-once-only-for-admitted-root"],
    ["...(executionFiles.length ? { executionFiles } : {}),",
      "...(executionFiles.length ? { executionFiles: captured.executionFiles } : {}),",
      "root-includes-only-its-prepared-execution-file-references"],
  ] as const) {
    reject(changed(owner, before, after), app, rule);
  }
});
test("submission gate rejects dependency, global state, fake helper and callback boundary bypasses", () => {
  for (const [before, after, rule] of [
    [
      'import type { ReadingSurface } from "../reading-context-model.js";',
      'import { ReadingContext } from "../ReadingContext.js";',
      "owner-only-core-runtime-and-pure-type-dependencies",
    ],
    [
      "  const {\n    projectId,",
      "  localStorage.setItem('saved-input', 'x'); const {\n    projectId,",
      "snapshot-unpack-then-one-execution-boundary",
    ],
    [
      "    ports.onResolved(result);",
      "    await ports.onResolved(result);",
      "resolved-callback-before-return-and-finally",
    ],
    [
      "    ports.onRejected(error);",
      "    queueMicrotask(() => ports.onRejected(error));",
      "synchronous-rejected-settled-callbacks-in-owner-boundary",
    ],
    [
      "    ports.onSettled();",
      "",
      "synchronous-rejected-settled-callbacks-in-owner-boundary",
    ],
    [
      "    let result: ExchangeSubmissionResult;",
      "    const discussionId = () => 'other'; let result: ExchangeSubmissionResult;",
      "real-core-helper-imports-not-same-name-local-fakes",
    ],
    [
      "      const focus = currentReading?.capture();",
      "      new Map(); const focus = currentReading?.capture();",
      "owner-no-service-store-or-extra-retry-construction",
    ],
    [
      "      const original = captured.continuationSource\n        ? undefined\n        : ports.originalInput(captured.continuation.inputId);",
      "      const ports = { execute: async () => ({}) }; const original = captured.continuationSource\n        ? undefined\n        : ports.originalInput(captured.continuation.inputId);",
      "semantic-ports-use-real-supplied-parameter-not-local-fakes",
    ],
    [
      '      result = { kind: "annotation", receipt };',
      '      result = { kind: "annotation", receipt: { entityId: "made-up" } };',
      "only-real-awaited-receipt-delivered-to-feedback",
    ],
    [
      "      const receipt = await ports.execute(\n        command.operation,\n        true,\n        undefined,\n        command.commandId,\n      );",
      "      while (true) { const receipt = await ports.execute(\n        command.operation,\n        true,\n        undefined,\n        command.commandId,\n      ); }",
      "owner-no-implicit-command-retry-loop",
    ],
  ])
    reject(changed(owner, before!, after!), app, rule!);
  reject(
    owner + "\nconst latestRef = { current: null };",
    app,
    "no-module-store-hooks-or-construction-effects",
  );
  reject(
    owner,
    app,
    "reading-model-is-type-only-not-react-page",
    model + "\nimport { useState } from 'react';",
  );
});
test("submission gate rejects branch order, Profile ordering and frozen supplement violations", () => {
  for (const [before, after, rule] of [
    [
      "    if (captured.continuation) {",
      "    if (captured.taskResult) {",
      "four-exclusive-submission-branches-original-priority",
    ],
    [
      "      await ports.profile.flush();\n      const initialSessionEvaluation = await ports.evaluation?.prepareInput();",
      "      const initialSessionEvaluation = await ports.evaluation?.prepareInput();\n      await ports.profile.flush();",
      "normal-profile-flush-assert-current-before-operation-construction",
    ],
    [
      "      await ports.profile.flush();",
      "      void ports.profile.flush();",
      "normal-profile-flush-assert-current-before-operation-construction",
    ],
    [
      "const initialSessionEvaluation = await ports.evaluation?.prepareInput();",
      "const initialSessionEvaluation = ports.evaluation?.prepareInput();",
      "normal-profile-flush-assert-current-before-operation-construction",
    ],
    [
      "          ...(ports.evaluation",
      "          ...(false && ports.evaluation",
      "session-default-admission-never-copies-draft-task-bindings",
    ],
    [
      "      if (!ports.isCurrentSurface())",
      "      if (false && !ports.isCurrentSurface())",
      "profile-await-and-current-surface-denial-not-ignored",
    ],
    [
      "captured.pendingSupplement ??",
      "captured.pendingSupplement ||",
      "pending-command-short-circuit-no-new-retry-identity",
    ],
    [
      "          projectId: source!.projectId,",
      "          projectId,",
      "supplement-uses-original-request-not-current-surface",
    ],
    [
      "          continuation: captured.continuation,",
      "          continuation: captured.continuation, model: captured.model,",
      "exact-operation-field-families-no-supplement-scope-escalation",
    ],
    [
      "        command.commandId,",
      "        crypto.randomUUID(),",
      "supplement-persist-before-transport-no-staging-unlock",
    ],
    [
      "      ports.persistSupplement(command);",
      "",
      "supplement-persist-before-transport-no-staging-unlock",
    ],
    [
      "        ports.onInputStaged,",
      "        undefined,",
      "new-root-first-input-identity-and-client-staging-port",
    ],
  ])
    reject(changed(owner, before!, after!), app, rule!);
});
test("submission gate rejects fake command imports, context escape and changed UI feedback seams", () => {
  for (const [before, after, rule] of [
    [
      "    await submitExchangeDraft(",
      "    const submitExchangeDraft = async () => {}; await submitExchangeDraft(",
      "one-real-imported-submission-entry-in-send",
    ],
    [
      "        projectId: project.id,\n        conversationId,\n        firstConversation,",
      "        projectId: project.id,\n        conversationId,\n        firstConversation, client,",
      "captured-render-context-only-no-client-state-setter-bag",
    ],
    [
      "        onInputStaged,\n        onResolved:",
      "        onInputStaged, setSending,\n        onResolved:",
      "complete-named-semantic-ports",
    ],
    [
      "        onResolved: (result) => {",
      "        onResolved: async (result) => {",
      "synchronous-original-receipt-error-lock-feedback",
    ],
    [
      "        isCurrentSurface: () => currentContext.current === key,",
      "        isCurrentSurface: () => true,",
      "original-gateway-profile-current-key-and-pending-writer-seams",
    ],
    [
      "      staged = true;",
      "      staged = false;",
      "same-staged-closure-consumes-origin-and-releases-preparation-once",
    ],
    [
      "          if (staged) return;",
      "          if (false) return;",
      "synchronous-original-receipt-error-lock-feedback",
    ],
    [
      "        execute: client.execute,",
      "        execute: async () => ({ entityId: 'made-up' }),",
      "original-gateway-profile-current-key-and-pending-writer-seams",
    ],
  ])
    reject(
      owner,
      app,
      rule!,
      model,
      changed(submissionOwnerText, before!, after!),
    );
});
test("submission gate rejects cognitive source dropping, current-head substitution and implicit Harness", () => {
  for (const [before, after, rule] of [
    [
      "parseCognitiveAppObjectLocator(slot.value)",
      "parseCognitiveAppObjectLocator(cognitiveSource.locator)",
      "exact-cognitive-source-snapshot-admission-before-first-await",
    ],
    [
      "...(cognitiveObject ? { cognitiveObject } : {}),",
      "...(cognitiveObject ? {} : {}),",
      "exact-operation-field-families-no-supplement-scope-escalation",
    ],
    [
      "...(cognitiveObject ? { cognitiveObject } : {}),",
      "...(cognitiveObject ? { cognitiveObject: cognitiveSource.locator } : {}),",
      "exact-cognitive-payload-no-implicit-harness-or-head",
    ],
    [
      "...(inputApplicationReference(activeInstance, cognitive)",
      "...(inputApplicationReference(activeInstance, false)",
      "exact-cognitive-payload-no-implicit-harness-or-head",
    ],
    [
      "application: inputApplicationReference(\n                  activeInstance,\n                  cognitive,\n                )",
      "application: { id: 'another-application', version: '1.0.0' }",
      "exact-cognitive-payload-no-implicit-harness-or-head",
    ],
    [
      "      !captured.scriptGeneration &&\n      !cognitive &&",
      "      !captured.scriptGeneration &&",
      "reading-directory-annotation-attachment-guards-unchanged",
    ],
    [
      "          continuation: captured.continuation,",
      "          continuation: captured.continuation, cognitiveObject,",
      "exact-operation-field-families-no-supplement-scope-escalation",
    ],
    [
      'import { parseWireJson } from "../../../../packages/cognitive-app-sdk/src/protocol.js";',
      'import { parseWireJson as forgedParser } from "../../../../packages/cognitive-app-sdk/src/protocol.js";',
      "new-source-helpers-are-actual-bound-imports",
    ],
  ])
    reject(changed(owner, before!, after!), app, rule!);
  assert.throws(
    () =>
      ownership(
        owner,
        app,
        model,
        changed(
          submissionOwnerText,
          "guardCognitiveAppInputCommand({ operation: draft });",
          "void draft.cognitiveObject;",
        ),
      ),
    { message: /exact cognitive own-slot guard/ },
  );
  for (const [before, after, rule] of [
    [
      "parseCognitiveAppApplicationTarget(applicationSlot.value)",
      "applicationSlot.value",
      "exact-cognitive-source-snapshot-admission-before-first-await",
    ],
    [
      "...(cognitiveApplication ? { cognitiveApplication } : {}),",
      "",
      "exact-operation-field-families-no-supplement-scope-escalation",
    ],
    [
      "...(cognitiveApplication ? { cognitiveApplication } : {}),",
      "...(cognitiveApplication ? { cognitiveApplication: captured.cognitiveApplication } : {}),",
      "exact-cognitive-payload-no-implicit-harness-or-head",
    ],
    [
      "!captured.continuation && applicationSlot?.value !== undefined",
      "applicationSlot?.value !== undefined",
      "exact-cognitive-source-snapshot-admission-before-first-await",
    ],
    [
      "sameCognitiveAppApplicationTarget(cognitiveApplication, {",
      "sameCognitiveAppApplicationTarget(cognitiveApplication, cognitiveApplication, {",
      "exact-cognitive-source-snapshot-admission-before-first-await",
    ],
    [
      "          continuation: captured.continuation,",
      "          continuation: captured.continuation, cognitiveApplication,",
      "exact-operation-field-families-no-supplement-scope-escalation",
    ],
  ]) {
    // An exact additive target recipe never changes the historical witness or
    // grants a general parser/import/extra payload exception.
    reject(changed(owner, before!, after!), app, rule!);
  }
  assert.throws(
    () =>
      ownership(
        owner,
        app,
        model,
        changed(
          submissionOwnerText,
          "guardCognitiveAppApplicationCommand({ operation: draft });",
          "void draft.cognitiveApplication;",
        ),
      ),
    { message: /exact cognitive own-slot guard/ },
  );
});
test("submission gate permits formatting and unrelated UI owners outside the migrated protocol", () => {
  assert.deepEqual(
    ownership(
      owner.replaceAll("  ", "    "),
      app +
        "\nfunction unrelated() { const state = useState(false); return state; }",
      model,
    ),
    [],
  );
});
