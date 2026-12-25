import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { virtualTypeScriptSnapshot } from "./virtual-typescript.js";
import {
  NodeFlags,
  SyntaxKind,
  isFunctionDeclaration,
  isIdentifier,
  isImportDeclaration,
  isNamedImports,
  isObjectBindingPattern,
  isCallExpression,
  isStringLiteral,
  isVariableDeclaration,
  isVariableStatement,
  isTryStatement,
  isShorthandPropertyAssignment,
  isPrefixUnaryExpression,
  isPostfixUnaryExpression,
  type Node,
  type Identifier,
} from "typescript/unstable/ast";
import { fixedSubmissionHashes } from "./exchange-submission-9122ad28.js";
import { conversationZh } from "../../apps/web/src/i18n/messages/zh/conversation.js";
const submissionMessages = {
  "conversation.submit.invalidOriginalRef": "原件引用无效，草稿已保留。",
  "conversation.submit.supplementNoLocalFiles":
    "定向补充不支持本地执行文件；草稿已保留。",
  "conversation.submit.saveFailed": "保存失败，草稿已保留。",
  "conversation.submit.checkSupplementFirst":
    "请先核对当前补充的送达结果，再切换目标。",
  "conversation.submit.supplementScopeUnconfirmed":
    "此执行的补充范围尚未确认，请刷新活动后重试。草稿已保留。",
  "conversation.submit.invalidOriginalScope": "原件工作范围无效，草稿已保留。",
  "conversation.submit.changedOriginalScope": "原件工作范围已有变化，草稿已保留。",
  "conversation.submit.appTargetMismatch":
    "应用目标与原件工作范围不一致，草稿已保留。",
  "conversation.submit.existingOtherRequest":
    "原输入中已有其他来源或专用请求，草稿已保留。",
  "conversation.submit.existingSpecialRequest": "原输入中已有专用请求，草稿已保留。",
} as const;
for (const [key, expected] of Object.entries(submissionMessages)) {
  assert.equal(
    conversationZh[key as keyof typeof submissionMessages],
    expected,
    "submission message matches original literal: " + key,
  );
}
export const submissionOwnerText = readFileSync(
  new URL(
    "../../apps/web/src/host/exchange-submission-commands.ts",
    import.meta.url,
  ),
  "utf8",
);
const fixedText = readFileSync(
  new URL("./exchange-submission-9122ad28.ts", import.meta.url),
  "utf8",
);
const ownerPath = "./host/exchange-submission-commands.js";
export function parseSubmission(text: string) {
  const file = "/submission/App.tsx",
    config = "/submission/tsconfig.json";
  const snapshot = virtualTypeScriptSnapshot(
    "/submission",
    {
      [file]: text,
      [config]: JSON.stringify({
        compilerOptions: { noLib: true, noResolve: true, jsx: "preserve" },
        files: ["App.tsx"],
      }),
    },
    config,
  );
  try {
    const project = snapshot.getProject(config)!;
    assert.equal(
      project.program.getSyntacticDiagnostics().length,
      0,
      "valid parsed submission source",
    );
    const source = project.program.getSourceFile(file)!;
    const nodes: Node[] = [],
      names: Identifier[] = [];
    function walk(node: Node) {
      nodes.push(node);
      if (isIdentifier(node)) names.push(node);
      node.forEachChild((child) => {
        walk(child);
      });
    }
    walk(source);
    const resolved = project.checker.getSymbolAtLocation(names);
    return {
      source,
      nodes,
      symbols: new Map(names.map((node, i) => [node, resolved[i]?.id])),
    };
  } finally {
    snapshot.dispose();
  }
}
export function submissionSyntax(node: Node): unknown {
  if (
    isCallExpression(node) &&
    node.arguments.length === 1 &&
    isIdentifier(node.expression) &&
    node.expression.text === "t" &&
    isStringLiteral(node.arguments[0]!) &&
    Object.hasOwn(submissionMessages, node.arguments[0]!.text)
  ) {
    return [
      SyntaxKind.StringLiteral,
      0,
      JSON.stringify(
        submissionMessages[
          node.arguments[0]!.text as keyof typeof submissionMessages
        ],
      ),
    ];
  }
  if (isPrefixUnaryExpression(node) || isPostfixUnaryExpression(node))
    return [node.kind, node.operator, submissionSyntax(node.operand)];
  const children: unknown[] = [];
  node.forEachChild((child) => {
    children.push(submissionSyntax(child));
  });
  return [
    node.kind,
    node.flags &
      (NodeFlags.Const |
        NodeFlags.Let |
        NodeFlags.Using |
        NodeFlags.OptionalChain),
    children.length ? children : node.getText(),
  ];
}
function oneFunction(parsed: ReturnType<typeof parseSubmission>, name: string) {
  const found = parsed.nodes
    .filter(isFunctionDeclaration)
    .filter((node) => node.name?.text === name);
  assert.equal(found.length, 1, "single function " + name);
  assert.ok(found[0]!.body);
  return found[0]!;
}
export function fixedSubmissionDeclarations() {
  const fixed = parseSubmission(fixedText);
  return Object.fromEntries(
    (["send", "supplement"] as const).map((name) => {
      const value = oneFunction(fixed, name).getText();
      assert.equal(
        createHash("sha256").update(value).digest("hex"),
        fixedSubmissionHashes[name],
        "fixed Git9122 whole algorithm " + name,
      );
      return [name, value];
    }),
  ) as Record<"send" | "supplement", string>;
}
type SubmissionProfile = "historical" | "cognitive" | "browser-files" | "request-settings";
// Literal historical ports stay independent of the current source. Only the
// explicitly selected cognitive profile adds its one trusted surface capture.
const captureText =
  "function createExchangeSubmissionCommands({ render, client, profile, feedback, dictationControls, drafts: draftPorts, exchange, inspector, onNotice: setNotice, focusAfterSupplement }: ExchangeSubmissionCommandOptions) {\nconst { project, selectedConversation, selectedDraft, draft, sending, uploadingDrafts, contextKey, conversationId, workspace: state, emptyDraft, artifact, activeInstance, browserPage, readingExpected, currentReading, canAuthorizeDirectories, directoryScope, directoryState, rightInspector } = render;\nconst { sendPending, currentContext, setSending, setInputErrors, setRevealedInputs, setAnnotationRefresh } = feedback;\nconst { replace: setDraft, update: updateDraft } = draftPorts;\nconst { setMobileCollaboration, showSentInput, requestSentInputFocus, showInput } = exchange;\nconst { openCollaboration, closeInspector } = inspector;\nreturn { send, supplement };\n}";
const cognitiveCaptureText = captureText
  .replace(
    "currentReading, canAuthorizeDirectories",
    "currentReading, cognitiveSurface, canAuthorizeDirectories",
  )
  .replace(
    "client, profile, feedback",
    "client, profile, evaluation, feedback",
  );
const browserFilesCaptureText = cognitiveCaptureText.replace(
  "evaluation, feedback",
  "evaluation, prepareBrowserFiles, prepareBrowserDefault, feedback",
);
const requestSettingsCaptureText = browserFilesCaptureText
  .replace(
    "currentReading, cognitiveSurface, canAuthorizeDirectories",
    "currentReading, cognitiveSurface, cognitiveSurfaceContext, canAuthorizeDirectories",
  )
  .replace(
    "evaluation, prepareBrowserFiles",
    "evaluation, replies, lastOrdinaryInput, execution, prepareBrowserFiles",
  );
export const submissionAppAdapter =
  "const { send, supplement } = createExchangeSubmissionCommands({\nrender: { project, selectedConversation, selectedDraft, draft, sending, uploadingDrafts, contextKey, conversationId, workspace: state, emptyDraft, artifact, activeInstance, browserPage, readingExpected, currentReading, canAuthorizeDirectories, directoryScope, directoryState, rightInspector },\nclient, profile,\nfeedback: { sendPending, currentContext, setSending, setInputErrors, setRevealedInputs, setAnnotationRefresh },\ndictationControls,\ndrafts: { replace: setDraft, update: updateDraft },\nexchange: { setMobileCollaboration, showSentInput, requestSentInputFocus, showInput },\ninspector: { openCollaboration, closeInspector },\nonNotice: setNotice,\nfocusAfterSupplement: () => requestAnimationFrame(() => input.current?.focus({ preventScroll: true })),\n});";
export const cognitiveSubmissionAppAdapter = submissionAppAdapter
  .replace(
    "currentReading, canAuthorizeDirectories",
    "currentReading, cognitiveSurface, canAuthorizeDirectories",
  )
  .replace(
    "client, profile,",
    "client, profile, evaluation: sessionEvaluation.enabled ? { prepareInput: sessionEvaluation.prepareInput } : undefined,",
  );
const browserFilesAppAdapter = cognitiveSubmissionAppAdapter.replace(
  "client, profile,",
  "client, profile, prepareBrowserFiles: executionComposer.prepareBrowserFiles, prepareBrowserDefault: executionComposer.prepareBrowserDefault,",
);
const requestSettingsAppAdapter = browserFilesAppAdapter
  .replace("({\nrender:", "({\nlastOrdinaryInput, render:")
  .replace("render: { project,", "render: { project: codeActiveProject,")
  .replace("selectedDraft, draft,", "selectedDraft, draft: mergedComposerDraft,")
  .replace(
    "currentReading, cognitiveSurface, canAuthorizeDirectories",
    "currentReading, cognitiveSurface, cognitiveSurfaceContext: cognitiveView.requested ? cognitiveSurfaceContext : null, canAuthorizeDirectories",
  )
  .replace("evaluation: sessionEvaluation.enabled ? { prepareInput: sessionEvaluation.prepareInput } : undefined,", `
    evaluation: sessionEvaluation.enabled ? { prepareInput: sessionEvaluation.prepareInput } : undefined,
    replies,
    execution: {
      targetExplicit: composerPreferences.values.target != null,
      executionTargetId: requestSettings?.workspace.targetId ??
        (composerPreferences.values.target && !composerPreferences.values.target.startsWith("@")
          ? composerPreferences.values.target
          : executionComposer.currentBrowserTargetId),
      permissionMode:
        (canChooseRequestApproval &&
          !(requestSettings && !requestSettings.canUpdate && requestSettings.readOnlyReason !== "not_started"))
          ? composerPreferences.values.approval ??
            (requestSettings?.permissionMode === "custom" ? undefined : requestSettings?.permissionMode) ??
            (selectedDraft ? "request_approval" : undefined)
          : undefined,
    },
  `);
const requestCapture = `function expectedRequestCapture() {
  const ordinary = !asAnnotation && !captured.continuation && !captured.taskResult;
  const preceding =
    ordinary && dispatchMode === "interrupt" && lastOrdinaryInput?.current?.key === key
      ? lastOrdinaryInput.current.id
      : undefined;
  const interruption = captureComposerInterruption(preceding, replies);
  const rememberInput = (id: string) => {
    if (ordinary && lastOrdinaryInput)
      lastOrdinaryInput.current = dispatchMode === "interrupt" ? { key, id } : undefined;
  };
}`;
const rememberStaged = "rememberInput(inputId);";
const rememberAcknowledged =
  'if (!staged && result.kind === "input" && currentContext.current === key) rememberInput(result.receipt.entityId);';
const browserFilesComposer = `const executionComposer = useComposerExecutionFiles(
  client,
  project && client.boot && !draft.continuation && !draft.annotation &&
    !draft.taskResult && !draft.cognitiveObject && !draft.cognitiveApplication &&
    !draft.scriptGeneration && !artifact && !activeInstance
    ? { centerId: client.boot.centerId, principalId: client.boot.principalId,
        projectId: project.id, conversationId, firstInputId: selectedDraft?.inputId }
    : undefined,
  draft,
  (change) => updateDraft(contextKey, change),
  selectedConversation?.title || project.title,
);`;
const cognitiveSlotGuard = `function expectedGuard() {
  try {
    guardCognitiveAppInputCommand({ operation: draft });
    guardCognitiveAppApplicationCommand({ operation: draft });
  } catch {
    setInputErrors((old) => ({ ...old, [contextKey]: "原件引用无效，草稿已保留。" }));
    return;
  }
}`;
// Approved independent length admission is checked before removing it for the
// immutable original-command comparison. The old Git witness stays unchanged.
const lengthAdmission = `function expectedLengthAdmission() {
  const lengthError = exchangeDraftLengthError(draft, !!(asAnnotation && artifact && draft.selection && draft.revision));
  if (lengthError) {
    setInputErrors((old) => ({ ...old, [contextKey]: lengthError }));
    return;
  }
}`;
const directedFileAdmission = `function expectedDirectedFileAdmission() {
  if (captured.continuation) {
    asAnnotation = false;
    if (captured.browserFiles?.length || captured.browserWorkspace || captured.executionFiles?.length) {
      setInputErrors((old) => ({ ...old, [key]: "定向补充不支持本地执行文件；草稿已保留。" }));
      return;
    }
  }
}`;

export function verifySubmissionCommands(
  text = submissionOwnerText,
  algorithms = true,
  current = false,
  profile: SubmissionProfile = "request-settings",
) {
  assert.ok(["historical", "cognitive", "browser-files", "request-settings"].includes(profile));
  const cognitive = profile !== "historical";
  const parsed = parseSubmission(text),
    factory = oneFunction(parsed, "createExchangeSubmissionCommands");
  assert.deepEqual(
    factory.modifiers?.map((node) => node.kind),
    [SyntaxKind.ExportKeyword],
    "synchronous inert submission factory",
  );
  const expected = oneFunction(
    parseSubmission(
      profile === "historical" ? captureText
        : profile === "cognitive" ? cognitiveCaptureText
        : profile === "request-settings" ? requestSettingsCaptureText : browserFilesCaptureText,
    ),
    "createExchangeSubmissionCommands",
  );
  const captures = factory.body!.statements.filter(
    (node) => !isFunctionDeclaration(node),
  );
  assert.deepEqual(
    [factory.parameters.map(submissionSyntax), captures.map(submissionSyntax)],
    [
      expected.parameters.map(submissionSyntax),
      expected.body!.statements.map(submissionSyntax),
    ],
    "exact borrowed captures and direct public commands",
  );
  const runtime = [
    ...(profile === "request-settings"
      ? [
          ["./composer-interruption.js", "captureComposerInterruption"],
          ["../i18n/index.js", "t"],
        ]
      : []),
    ["../composer-drafts.js", "consumeComposerDraft"],
    ["../application-transport.js", "RequestError"],
    ["./submit-exchange-draft.js", "submitExchangeDraft"],
    ...(cognitive
      ? [["./exchange-draft-validation.js", "exchangeDraftLengthError"]]
      : []),
    ...(cognitive
      ? [
          [
            "../../../../packages/core/src/cognitive-app-object-locator.js",
            "guardCognitiveAppInputCommand",
          ],
          [
            "../../../../packages/core/src/cognitive-app-application-target.js",
            "guardCognitiveAppApplicationCommand",
          ],
        ]
      : []),
  ];
  const actualRuntime: string[][] = [];
  for (const statement of parsed.source.statements) {
    if (!current)
      assert.ok(
        isImportDeclaration(statement) ||
          statement.kind === SyntaxKind.TypeAliasDeclaration ||
          statement === factory,
        "finite inert submission module",
      );
    if (
      !isImportDeclaration(statement) ||
      statement.importClause?.phaseModifier === SyntaxKind.TypeKeyword
    )
      continue;
    const named = statement.importClause?.namedBindings;
    assert.ok(named && isNamedImports(named), "named runtime dependencies");
    actualRuntime.push([
      statement.moduleSpecifier.getText().slice(1, -1),
      named.elements.map((node) => node.getText()).join(","),
    ]);
  }
  if (!current)
    assert.deepEqual(
      actualRuntime,
      runtime,
      "only existing submission runtime dependencies",
    );
  if (current) {
    for (const [path, name] of runtime) {
      const declarations = parsed.source.statements
        .filter(isImportDeclaration)
        .filter(
          (node) =>
            node.moduleSpecifier.getText().slice(1, -1) === path &&
            node.importClause?.phaseModifier !== SyntaxKind.TypeKeyword,
        );
      const bindings = declarations.flatMap((node) => {
        const named = node.importClause?.namedBindings;
        return named && isNamedImports(named)
          ? named.elements.filter(
              (item) =>
                !item.isTypeOnly &&
                (item.propertyName?.text ?? item.name.text) === name,
            )
          : [];
      });
      assert.equal(bindings.length, 1, "actual submission dependency " + name);
      const id = parsed.symbols.get(bindings[0]!.name);
      assert.ok(id !== undefined);
      for (const node of parsed.nodes
        .filter(isIdentifier)
        .filter(
          (node) =>
            node.text === name &&
            node.getStart() >= factory.getStart() &&
            node.end <= factory.end &&
            (name !== "t" ||
              (isCallExpression(node.parent) &&
                node.parent.expression === node)),
        ))
        assert.equal(
          parsed.symbols.get(node),
          id,
          "called submission dependency " + name,
        );
    }
  }
  const old = fixedSubmissionDeclarations();
  assert.deepEqual(
    factory
      .body!.statements.filter(isFunctionDeclaration)
      .map((node) => node.name?.text),
    ["send", "supplement"],
    "complete two-command owner",
  );
  for (const name of ["send", "supplement"] as const) {
    let source = oneFunction(parsed, name).getText();
    if (name === "send" && cognitive) {
      // Validate the complete finite new guard and single source carry first.
      // Only then remove those exact additions to compare the unchanged
      // complete algorithm with the immutable Git9122 witness.
      const candidate = parseSubmission(source),
        fn = oneFunction(candidate, name);
      const guards = fn.body!.statements.filter(isTryStatement);
      assert.equal(guards.length, 1, "one cognitive own-slot pre-spread guard");
      const expectedGuard = oneFunction(
        parseSubmission(cognitiveSlotGuard),
        "expectedGuard",
      ).body!.statements[0]!;
      assert.deepEqual(
        submissionSyntax(guards[0]!),
        submissionSyntax(expectedGuard),
        "exact cognitive own-slot guard",
      );
      const statements = fn.body!.statements;
      const lengthStatements = statements.slice(2, 4);
      assert.deepEqual(
        lengthStatements.map(submissionSyntax),
        oneFunction(
          parseSubmission(lengthAdmission),
          "expectedLengthAdmission",
        ).body!.statements.map(submissionSyntax),
        "exact length admission before dictation, Profile or persistence",
      );
      assert.equal(
        statements.indexOf(guards[0]!),
        1,
        "cognitive guard after old admission before original shallow spread",
      );
      const carries = candidate.nodes
        .filter(isShorthandPropertyAssignment)
        .filter(
          (node) =>
            isIdentifier(node.name) && node.name.text === "cognitiveSurface",
        );
      assert.equal(carries.length, 1, "one exact cognitive source carry");
      const evaluations = candidate.nodes
        .filter(isShorthandPropertyAssignment)
        .filter((node) => node.name.getText() === "evaluation");
      assert.equal(
        evaluations.length,
        1,
        "one optional Session evaluation admission port",
      );
      const submissions = candidate.nodes
        .filter(isCallExpression)
        .filter((node) => node.expression.getText() === "submitExchangeDraft");
      assert.equal(submissions.length, 1);
      assert.ok(
        submissions[0]!.arguments[3]!.getStart() < carries[0]!.getStart() &&
          submissions[0]!.arguments[3]!.end > carries[0]!.end,
        "source only carried in captured submit context",
      );
      assert.ok(
        submissions[0]!.arguments[4]!.getStart() < evaluations[0]!.getStart() &&
          submissions[0]!.arguments[4]!.end > evaluations[0]!.end,
        "Session settings are only drained through the supplied submission port",
      );
      assert.equal(
        source[evaluations[0]!.end],
        ",",
        "Session port original tuple separator",
      );
      assert.equal(
        source[carries[0]!.end],
        ",",
        "source carry has original tuple separator",
      );
      const edits: { start: number; end: number; replacement?: string }[] = [
        ...lengthStatements.map((node) => ({
          start: node.getStart(),
          end: node.end,
        })),
        { start: guards[0]!.getStart(), end: guards[0]!.end },
        { start: carries[0]!.getStart(), end: carries[0]!.end + 1 },
        { start: evaluations[0]!.getStart(), end: evaluations[0]!.end + 1 },
      ];
      if (profile === "browser-files" || profile === "request-settings") {
        for (const name of ["prepareBrowserFiles", "prepareBrowserDefault"]) {
          const matching = candidate.nodes.filter(isShorthandPropertyAssignment)
            .filter((node) => node.name.getText() === name);
          const port = matching[0];
          assert.ok(matching.length === 1 && port &&
            port.parent === submissions[0]!.arguments[4] && source[port.end] === ",",
            "one supplied Browser input preparation port " + name);
          edits.push({ start: port.getStart(), end: port.end + 1 });
        }
        const capturedAdmission = statements[0]!.getText();
        const literal = capturedAdmission.match(/&&\s*!draft\.browserFiles\?\.length\s*&&\s*!draft\.browserWorkspace\s*&&\s*!draft\.executionFiles\?\.length/g);
        assert.equal(literal?.length, 1, "one typed local file or workspace input admission");
        const at = statements[0]!.getStart() + capturedAdmission.indexOf(literal![0]!);
        edits.push({ start: at, end: at + literal![0]!.length });
        const expectedDirected = oneFunction(parseSubmission(directedFileAdmission),
          "expectedDirectedFileAdmission").body!.statements[0]!;
        const directed = statements.find((node) => node.getText().startsWith("if (captured.continuation)"));
        assert.ok(directed, "original directed admission");
        assert.deepEqual(submissionSyntax(directed), submissionSyntax(expectedDirected),
          "directed local-file refusal does not stage or change a frozen command");
        edits.push({ start: directed.getStart(), end: directed.end,
          replacement: "if (captured.continuation) asAnnotation = false;" });
      }
      if (profile === "request-settings") {
        const surfaceCtxMatches = candidate.nodes
          .filter(isShorthandPropertyAssignment)
          .filter(
            (node) =>
              isIdentifier(node.name) &&
              node.name.text === "cognitiveSurfaceContext",
          );
        const surfaceCtx = surfaceCtxMatches[0];
        assert.ok(
          surfaceCtxMatches.length === 1 &&
            surfaceCtx &&
            surfaceCtx.parent === submissions[0]!.arguments[3] &&
            source[surfaceCtx.end] === ",",
          "one exact cognitive surface context carry inside captured submit context",
        );
        edits.push({ start: surfaceCtx.getStart(), end: surfaceCtx.end + 1 });
        const expected = oneFunction(parseSubmission(requestCapture), "expectedRequestCapture").body!.statements;
        const start = statements.findIndex((node) =>
          node.getText().startsWith("const ordinary ="),
        );
        assert.ok(start > 0 && statements[start - 1]!.getText() === "let staged = false;");
        const captures = statements.slice(start, start + expected.length);
        assert.deepEqual(captures.map(submissionSyntax), expected.map(submissionSyntax),
          "conditional interruption captures only the current composer's accepted predecessor");
        for (const node of captures)
          edits.push({ start: node.getStart(), end: node.end });
        for (const name of ["execution", "interruption"]) {
          const port = candidate.nodes.filter(isShorthandPropertyAssignment)
            .find((node) => node.name.getText() === name);
          assert.ok(port && port.parent === submissions[0]!.arguments[4] && source[port.end] === ",");
          edits.push({ start: port.getStart(), end: port.end + 1 });
        }
        for (const line of [rememberStaged, rememberAcknowledged]) {
          const syntax = submissionSyntax(parseSubmission(line).source.statements[0]!);
          const matches = candidate.nodes.filter((node) => node.kind ===
            (line.startsWith("if") ? SyntaxKind.IfStatement : SyntaxKind.ExpressionStatement) &&
            JSON.stringify(submissionSyntax(node)) === JSON.stringify(syntax));
          assert.equal(matches.length, 1, "approved capture of the accepted ordinary input");
          edits.push({ start: matches[0]!.getStart(), end: matches[0]!.end });
        }
      }
      for (const edit of edits.sort((a, b) => b.start - a.start))
        source = source.slice(0, edit.start) + (edit.replacement ?? "") +
          source.slice(edit.end);
    }
    if (name === "send" && profile === "historical") {
      const candidate = parseSubmission(source),
        fn = oneFunction(candidate, name);
      assert.equal(
        fn.body!.statements.filter(isTryStatement).length,
        0,
        "historical send has no cognitive pre-spread guard",
      );
      assert.equal(
        candidate.nodes
          .filter(isShorthandPropertyAssignment)
          .filter((node) => node.name.getText() === "cognitiveSurface").length,
        0,
        "historical send has no cognitive source carry",
      );
    }
    if (name === "supplement") {
      assert.equal(
        source.split("focusAfterSupplement();").length,
        2,
        "one deferred DOM focus port",
      );
      source = source.replace(
        "focusAfterSupplement();",
        "requestAnimationFrame(() => input.current?.focus({ preventScroll: true }));",
      );
    }
    // The Git9122 send witness stays immutable. Supplement intentionally no
    // longer requires its original message in the visible history window.
    // Pin that reviewed current algorithm separately; historical operands still
    // compare to their complete immutable Git9122 algorithm. The mutation matrix
    // and owner/route/draft behavior tests still reject any unreviewed change.
    if (algorithms && name === "supplement" && cognitive) {
      // c9917472 closes the temporary overlay on this one local refusal path
      // so the retained draft and its error are reachable. Owners, guards and
      // all other statements still compare to the original reviewed algorithm.
      const refused =
        'if (!original && !source) {\n      if (rightInspector.mode === "overlay") closeInspector();';
      assert.equal(
        source.split(refused).length,
        2,
        "exact overlay refusal transition",
      );
      source = source.replace(refused, "if (!original && !source) {");
      assert.equal(
        createHash("sha256")
          .update(
            JSON.stringify(
              submissionSyntax(oneFunction(parseSubmission(source), name)),
            ),
          )
          .digest("hex"),
        "f2b8e0ccfa251f3d4c9396fca70529e0f0bf596cc593681024b3f87961b44857",
        "reviewed Thread supplement algorithm 2026-10-27",
      );
    } else if (algorithms)
      assert.deepEqual(
        submissionSyntax(oneFunction(parseSubmission(source), name)),
        submissionSyntax(oneFunction(parseSubmission(old[name]), name)),
        "whole original submission algorithm " + name,
      );
  }
}
function checkedConsumption(
  appText: string,
  ownerText: string,
  algorithms: boolean,
  current = false,
  profile: SubmissionProfile = "request-settings",
  currentAppOrder = current,
) {
  verifySubmissionCommands(ownerText, algorithms, current, profile);
  const parsed = parseSubmission(appText);
  if (current)
    for (const declaration of parsed.nodes.filter(isVariableDeclaration)) {
      if (
        !isIdentifier(declaration.name) ||
        !declaration.initializer ||
        !isIdentifier(declaration.initializer) ||
        !(declaration.parent.flags & NodeFlags.Const)
      )
        continue;
      const id = parsed.symbols.get(declaration.name),
        value = parsed.symbols.get(declaration.initializer);
      if (id === undefined || value === undefined) continue;
      for (const node of parsed.nodes.filter(isIdentifier))
        if (parsed.symbols.get(node) === id) parsed.symbols.set(node, value);
    }
  const imports = parsed.source.statements
    .filter(isImportDeclaration)
    .filter(
      (node) => node.moduleSpecifier.getText().slice(1, -1) === ownerPath,
    );
  assert.equal(imports.length, 1, "one actual submission import");
  const declaration = imports[0]!,
    named = declaration.importClause?.namedBindings;
  assert.ok(named && isNamedImports(named));
  assert.deepEqual(
    named.elements.map((node) => node.propertyName?.text ?? node.name.text),
    ["createExchangeSubmissionCommands"],
    "actual imported submission factory",
  );
  assert.notEqual(
    declaration.importClause?.phaseModifier,
    SyntaxKind.TypeKeyword,
  );
  const binding = parsed.symbols.get(named.elements[0]!.name);
  assert.ok(binding !== undefined);
  const workspace = oneFunction(parsed, "WorkspaceApp");
  let filesConstruction: Node | undefined;
  if (profile === "browser-files" || profile === "request-settings") {
    const fileImports = parsed.source.statements.filter(isImportDeclaration)
      .filter((node) => node.moduleSpecifier.getText().slice(1, -1) === "./composer-execution-files.js")
      .flatMap((node) => {
        const named = node.importClause?.namedBindings;
        return named && isNamedImports(named) &&
          node.importClause?.phaseModifier !== SyntaxKind.TypeKeyword
          ? named.elements.filter((item) => !item.isTypeOnly &&
              (item.propertyName ?? item.name).text === "useComposerExecutionFiles")
          : [];
      });
    assert.equal(fileImports.length, 1, "real composer file owner import");
    const fileBinding = parsed.symbols.get(fileImports[0]!.name);
    assert.ok(fileBinding !== undefined);
    const fileCalls = parsed.nodes.filter(isCallExpression).filter((node) =>
      isIdentifier(node.expression) && parsed.symbols.get(node.expression) === fileBinding);
    const fileCall = fileCalls[0];
    assert.ok(fileCalls.length === 1 && fileCall &&
      isVariableDeclaration(fileCall.parent) && fileCall.parent.initializer === fileCall,
      "one composer file owner with a direct render binding");
    filesConstruction = fileCall.parent.parent.parent;
    assert.ok(isVariableStatement(filesConstruction) &&
      filesConstruction.parent === workspace.body &&
      filesConstruction.declarationList.declarations.length === 1 &&
      filesConstruction.declarationList.flags & NodeFlags.Const,
      "composer file owner belongs directly to WorkspaceApp");
    const expectedFiles = parseSubmission(browserFilesComposer).source.statements[0]!;
    assert.deepEqual(submissionSyntax(filesConstruction), submissionSyntax(expectedFiles),
      "composer file owner receives only the current admitted conversation and originating draft writer");
  }
  const calls = parsed.nodes
    .filter(isCallExpression)
    .filter(
      (node) =>
        isIdentifier(node.expression) &&
        parsed.symbols.get(node.expression) === binding &&
        (!current ||
          (node.getStart() > workspace.getStart() && node.end < workspace.end)),
    );
  assert.equal(calls.length, 1, "one real borrowed submission call");
  const call = calls[0]!;
  assert.ok(
    isVariableDeclaration(call.parent) &&
      call.parent.initializer === call &&
      isObjectBindingPattern(call.parent.name),
    "direct send supplement aliases",
  );
  const statement = call.parent.parent.parent;
  assert.ok(
    isVariableStatement(statement) &&
      statement.parent === workspace.body &&
      statement.declarationList.declarations.length === 1 &&
      statement.declarationList.flags & NodeFlags.Const,
    "render-local submission call",
  );
  const aliases = call.parent.name;
  assert.ok(isObjectBindingPattern(aliases));
  assert.deepEqual(
    aliases.elements.map((node) => node.getText()),
    ["send", "supplement"],
    "two original direct aliases",
  );
  // Selection is explicit, not inferred from a candidate's borrowed fields.
  // Neither profile may silently accept the other profile's consumer.
  const expected = parseSubmission(
    profile === "historical"
      ? submissionAppAdapter
      : profile === "cognitive" ? cognitiveSubmissionAppAdapter
        : profile === "request-settings" ? requestSettingsAppAdapter : browserFilesAppAdapter,
  ).nodes.filter(isCallExpression)[0]!;
  assert.equal(call.typeArguments?.length ?? 0, 0, "no submission type bridge");
  assert.equal(call.arguments.length, 1);
  assert.deepEqual(
    submissionSyntax(call.arguments[0]!),
    submissionSyntax(expected.arguments[0]!),
    "exact captured submission ports",
  );
  const siblings = workspace.body!.statements,
    index = siblings.indexOf(statement);
  assert.ok(
    currentAppOrder
      ? index > 0 &&
          siblings.some(
            (node) =>
              node.end <= statement.getStart() &&
              node.getText().includes("} = subjectInspector;"),
          ) &&
          siblings.some(
            (node) =>
              node.getStart() >= statement.end &&
              node.getText().startsWith("const agentName"),
          )
      : index > 0 &&
          (filesConstruction === undefined ||
            siblings[index - 1] === filesConstruction) &&
          isVariableStatement(siblings[index - (filesConstruction ? 2 : 1)]!) &&
          siblings[index - (filesConstruction ? 2 : 1)]!.getText().includes("} = subjectInspector;") &&
          isVariableStatement(siblings[index + 1]!) &&
          siblings[index + 1]!.getText().startsWith("const agentName"),
    "late constructor after inspector aliases before agentName",
  );
  for (const alias of aliases.elements) {
    const name = alias.name;
    assert.ok(name && isIdentifier(name));
    const id = parsed.symbols.get(name);
    for (const node of parsed.nodes
      .filter(isCallExpression)
      .map((node) => node.expression)
      .filter(isIdentifier)
      .filter((node) => node.text === name.text))
      assert.equal(
        parsed.symbols.get(node),
        id,
        "actual direct submission consumer " + name.text,
      );
  }
  assert.equal(
    parsed.nodes
      .filter(isFunctionDeclaration)
      .filter(
        (node) =>
          ["send", "supplement"].includes(node.name?.text ?? "") &&
          (!current ||
            (node.getStart() > workspace.getStart() &&
              node.end < workspace.end)),
      ).length,
    0,
    "no old duplicate submission body",
  );
  if (!current)
    assert.equal(
      parsed.nodes
        .filter(isIdentifier)
        .filter((node) => parsed.symbols.get(node) === binding).length,
      2,
      "factory import only directly consumed once",
    );
  return { parsed, statement, declaration };
}
// Finite source contract, not visual/API proof. Validate actual production first;
// restore only this seam for the existing unchanged whole-App hashes/counts.
export function expandSubmissionConsumption(
  appText: string,
  ownerText = submissionOwnerText,
  profile: SubmissionProfile = "request-settings",
) {
  const { parsed, statement, declaration } = checkedConsumption(
    appText,
    ownerText,
    true,
    false,
    profile,
  );
  const old = fixedSubmissionDeclarations(),
    image = oneFunction(parsed, "importImage");
  const edits = [
    { start: statement.getStart(), end: statement.end, value: "" },
    {
      start: image.getStart(),
      end: image.getStart(),
      value: old.send + "\n" + old.supplement + "\n",
    },
    {
      start: declaration.getStart(),
      end: declaration.end,
      value:
        'import { submitExchangeDraft } from "./host/submit-exchange-draft.js";',
    },
  ];
  const originals = [
    [
      "../../../packages/core/src/model.js",
      'import { spaceKind, inConversation, discussionId, applicationFor } from "../../../packages/core/src/model.js";',
      'import { spaceKind, inConversation, discussionId, applicationFor, type InputDispatchMode } from "../../../packages/core/src/model.js";',
    ],
    [
      "./composer-drafts.js",
      'import { composeArtifactDrafts, replaceComposerSurface, updateComposerDraft } from "./composer-drafts.js";',
      'import { composeArtifactDrafts, consumeComposerDraft, replaceComposerSurface, updateComposerDraft } from "./composer-drafts.js";',
    ],
  ];
  for (const [module, expected, value] of originals) {
    const imports = parsed.source.statements
      .filter(isImportDeclaration)
      .filter(
        (node) => node.importClause?.phaseModifier !== SyntaxKind.TypeKeyword,
      )
      .filter((node) => node.moduleSpecifier.getText().slice(1, -1) === module);
    assert.equal(
      imports.length,
      1,
      "original submission import seam " + module,
    );
    assert.deepEqual(
      submissionSyntax(imports[0]!),
      submissionSyntax(parseSubmission(expected!).source.statements[0]!),
      "only unused submission symbol removed " + module,
    );
    edits.push({
      start: imports[0]!.getStart(),
      end: imports[0]!.end,
      value: value!,
    });
  }
  const desktop = parsed.source.statements
    .filter(isImportDeclaration)
    .filter(
      (node) => node.moduleSpecifier.getText().slice(1, -1) === "./desktop.js",
    );
  assert.equal(desktop.length, 1);
  for (const module of [
    "../../../packages/core/src/continuation.js",
    "./application-transport.js",
  ])
    assert.equal(
      parsed.source.statements
        .filter(isImportDeclaration)
        .filter(
          (node) => node.moduleSpecifier.getText().slice(1, -1) === module,
        ).length,
      0,
      "unused import is absent " + module,
    );
  edits.push({
    start: desktop[0]!.getStart(),
    end: desktop[0]!.getStart(),
    value:
      'import type { InputContinuation } from "../../../packages/core/src/continuation.js";\nimport { RequestError } from "./application-transport.js";\n',
  });
  let result = appText;
  for (const edit of edits.sort((a, b) => b.start - a.start))
    result = result.slice(0, edit.start) + edit.value + result.slice(edit.end);
  return result;
}
export function verifySubmissionConsumption(
  appText: string,
  ownerText = submissionOwnerText,
) {
  checkedConsumption(appText, ownerText, false, false, "request-settings", true);
}

// Raw-current seam only: no inverse, whole-App hash or module inventory.
// Default peers also require cognitive ports; archived inverses opt into the
// separate historical profile rather than borrowing the current candidate.
export function verifyRawSubmissionConsumption(
  appText: string,
  ownerText = submissionOwnerText,
) {
  checkedConsumption(appText, ownerText, true, true);
}
