import { openManuscripts, manuscriptLimit } from "./manuscripts.mjs";
import { requestWriting, writerSettings } from "./assistant.mjs";
import {
  completionRange,
  completionText,
  rebaseCompletion,
  reviewRange,
} from "./writing-range.mjs";

export function mountWriting({
  root = document,
  openStore = openManuscripts,
  request = requestWriting,
  settings = writerSettings,
  visible = () => !document.hidden,
  createEmptyOnOpen = true,
  editorInstanceId,
  saveDelayMs = 0,
  initialDocumentId = null,
  onActiveDocumentChange,
  onOpenInLibrary,
  onOpenReader,
  onAssociateProject,
} = {}) {
  const $ = (id) => root.getElementById(id);
  const lifetime = new AbortController();
  const active = () => !lifetime.signal.aborted && visible();

  const editor = $("document"),
    title = $("title"),
    projection = $("projection");
  const uuid = () => crypto.randomUUID();
  const editorId = editorInstanceId ?? uuid();
  const dateFormat = new Intl.DateTimeFormat("zh-CN", {
    month: "short",
    day: "numeric",
  });
  const countFormat = new Intl.NumberFormat("zh-CN");
  let db,
    current,
    savePromise,
    saveTimer,
    blocked,
    recovery,
    unsaved = false;
  let navigation = false;
  let directory;
  let pendingExternalOpenId = initialDocumentId || null;
  let revision = 0,
    composing = false,
    applying = false;
  let completion, completionTimer, editSelection, compositionSelection;
  let inspection, reviewResult, reviewError, reviewTimer, panel;
  let lastAutomaticFocus, unseen;
  let config;
  let preferences = {
    model: null,
    thinking: false,
    auto: false,
    review: false,
    measure: false,
  };
  let loaded = false;

  function setStatus(id, value, warning = false) {
    const node = $(id);
    node.textContent = value;
    node.dataset.tone = warning ? "warning" : "";
  }

  function activeDocumentSummary() {
    if (!current || !current.revision) return null;
    return {
      id: current.id,
      revision: current.revision,
      title:
        current.title || (title.value.trim() || "未命名文稿"),
      ...(current.projectId ? { projectId: current.projectId } : {}),
    };
  }

  function syncHostControls() {
    const summary = activeDocumentSummary();
    const canLink = Boolean(summary);
    const hasAnyHostAction =
      canLink &&
      Boolean(onOpenInLibrary || onOpenReader || onAssociateProject);
    const linksGroup = $("host-links");
    if (linksGroup) linksGroup.hidden = !hasAnyHostAction;
    const libBtn = $("open-in-library");
    if (libBtn) libBtn.hidden = !canLink || !onOpenInLibrary;
    const readerBtn = $("open-in-reader");
    if (readerBtn) readerBtn.hidden = !canLink || !onOpenReader;
    const assocBtn = $("associate-project");
    if (assocBtn) assocBtn.hidden = !canLink || !onAssociateProject;
    onActiveDocumentChange?.(summary);
  }

  function showSaved(message, warning = false) {
    setStatus("saved", message, warning);
    $("keep-draft").hidden = !blocked && !recovery;
  }

  function snapshot() {
    return {
      id: current.id,
      editor: editorId,
      revision: current.revision,
      command: uuid(),
      title: title.value,
      text: editor.value,
    };
  }

  function queueSave() {
    unsaved = true;
    if (saveDelayMs) {
      clearTimeout(saveTimer);
      try {
        db.stage?.(snapshot());
        showSaved("保存中");
        saveTimer = setTimeout(() => void flushSave(), saveDelayMs);
        return;
      } catch {
        // Fall through to the original save if the local draft cannot be staged.
      }
    }
    return flushSave();
  }

  function flushSave() {
    clearTimeout(saveTimer);
    if (savePromise || !unsaved || !current) return savePromise;
    savePromise = (async () => {
      showSaved("保存中");
      while (unsaved) {
        unsaved = false;
        const draft = snapshot();
        try {
          const result = await db.save(draft);
          if (result.status === "conflict") {
            blocked = draft;
            showSaved("有其他版本", true);
          } else {
            const firstSave = current.revision === 0;
            current.id = result.record.id;
            current.revision = result.record.revision;
            current.title = result.record.title;
            if (result.record.projectId) {
              current.projectId = result.record.projectId;
            }
            if (firstSave) await db.preference("active-document", current.id);
            blocked = null;
            showSaved(recovery ? "有待恢复草稿" : "已保存");
            syncHostControls();
          }
        } catch (error) {
          unsaved = true;
          showSaved(
            error.name === "QuotaExceededError"
              ? "存储空间不足"
              : "未保存，请导出",
            true,
          );
          break;
        }
      }
    })().finally(() => {
      savePromise = null;
    });
    return savePromise;
  }

  function renderEditor({ showCompletion = true } = {}) {
    const value = editor.value;
    const atAnchor = showCompletion && completion && atCompletion(completion);
    const text = atAnchor ? completionText(completion) : "";
    $("editor-stack").toggleAttribute("data-preview", Boolean(text));
    if (text) {
      const suggestion = document.createElement("span");
      suggestion.className = "ghost";
      suggestion.textContent = text;
      projection.replaceChildren(
        value.slice(0, completion.caret),
        suggestion,
        value.slice(completion.caret) + "\n",
      );
    } else {
      const content = value + "\n";
      if (projection.textContent !== content) projection.textContent = content;
    }
    $("accept").hidden = !text || !completion.committed;
    $("dismiss").hidden = !completion;
    $("ai-loading").hidden = !completion?.pending || !atAnchor || Boolean(text);
    $("suggest").disabled = !config || !value.trim() || composing;
  }

  function stopCompletion({ redraw = true } = {}) {
    clearTimeout(completionTimer);
    completionTimer = null;
    const previous = completion;
    completion = null;
    previous?.controller.abort();
    setStatus("writing-status", "");
    if (redraw) renderEditor();
  }

  function stopReview() {
    clearTimeout(reviewTimer);
    const previous = inspection;
    inspection = null;
    previous?.controller.abort();
  }

  function documentMetrics() {
    const chars = editor.value.replace(/\s/gu, "").length;
    $("count").textContent = chars ? countFormat.format(chars) + " 字符" : "";
  }

  async function openDocument(record, { focus = true } = {}) {
    if (!record || navigation) return;
    navigation = true;
    try {
      await flushSave();
      if (unsaved) throw new Error("正文还未保存。请先导出当前文稿。");
      const recovered = await db.recovery(record.id);
      stopCompletion();
      stopReview();
      blocked = null;
      recovery = recovered;
      current = {
        id: record.id,
        revision: record.revision,
        title: record.title,
        projectId: record.projectId,
      };
      revision++;
      reviewResult = reviewError = lastAutomaticFocus = unseen = null;
      title.value = record.title === "未命名文稿" ? "" : record.title;
      editor.value = record.text;
      editor.setSelectionRange(record.text.length, record.text.length);
      title.disabled = editor.disabled = false;
      if ($("library").open) $("library").close();
      $("canvas").scrollTop = 0;
      showSaved(recovery ? "有待恢复草稿" : record.revision ? "已保存" : "");
      documentMetrics();
      renderEditor();
      renderReview();
      syncHostControls();
      if (focus) editor.focus({ preventScroll: true });
      if (record.revision > 0)
        await db.preference("active-document", current.id);
    } finally {
      navigation = false;
    }
  }

  async function makeDocument(name = "", text = "") {
    const id = uuid();
    const saved = await db.save({
      id,
      editor: editorId,
      revision: 0,
      command: uuid(),
      title: name,
      text,
    });
    return { ...saved.record, text };
  }

  let searchDelay;
  function resetDirectory(query = "") {
    clearTimeout(searchDelay);
    directory = { next: null, loading: false, query };
    $("library-items").replaceChildren();
    $("more-documents").hidden = true;
    setStatus("library-status", "正在读取文稿…");
  }

  async function openLibrary() {
    $("library-search").hidden = !db.titleSearch;
    $("library-search").value = "";
    resetDirectory();
    $("library").showModal();
    if (db.titleSearch) $("library-search").focus();
    await listDocuments();
  }

  const filterLibrary = (event) => {
    resetDirectory(event.target.value.trim());
    if (!event.isComposing) searchDelay = setTimeout(listDocuments, 180);
  };
  $("library-search").addEventListener("input", filterLibrary);
  $("library-search").addEventListener("compositionend", filterLibrary);
  $("library-search").addEventListener("keydown", (event) => {
    if (event.isComposing || event.key !== "Escape" || !event.target.value)
      return;
    event.preventDefault();
    event.stopPropagation();
    event.target.value = "";
    resetDirectory();
    void listDocuments();
  });
  $("library").addEventListener("close", () => {
    if ($("library").open) return;
    clearTimeout(searchDelay);
    directory = null;
  });

  async function listDocuments() {
    const page = directory;
    if (!page || page.loading || !$("library").open || lifetime.signal.aborted)
      return;
    page.loading = true;
    $("more-documents").disabled = true;
    try {
      const result = await db.list(page.next, 20, page.query);
      if (directory !== page || !$("library").open || lifetime.signal.aborted)
        return;
      page.next = result.next;
      for (const entry of result.entries) {
        const li = document.createElement("li");
        const item = document.createElement("button");
        item.className = "tool library-item";
        item.setAttribute("aria-current", String(entry.id === current?.id));
        const name = document.createElement("span");
        name.className = "name";
        name.textContent = entry.title || "未命名文稿";
        item.title = name.textContent;
        const time = document.createElement("time");
        const modified = entry.modifiedAt ?? entry.updatedAt;
        time.dateTime = new Date(modified).toISOString();
        time.textContent = dateFormat.format(modified);
        time.title = new Date(modified).toLocaleString("zh-CN");
        if (entry.pinnedAt || entry.projectTitle) {
          const main = document.createElement("span");
          main.className = "library-item-main";
          if (entry.pinnedAt) {
            const pin = document.createElement("span");
            pin.className = "library-item-pin";
            pin.textContent = "置顶";
            main.append(pin);
          }
          main.append(name);
          if (entry.projectTitle) {
            const projectTag = document.createElement("span");
            projectTag.className = "library-item-project";
            projectTag.textContent = entry.projectTitle;
            main.append(projectTag);
          }
          item.append(main, time);
        } else {
          item.append(name, time);
        }
        item.addEventListener("click", () =>
          withLibrary(async () => {
            if (entry.id === current?.id) {
              $("library").close();
              editor.focus({ preventScroll: true });
              return;
            }
            const record = await db.read(entry.id);
            if (!record) throw new Error("找不到这篇文稿。");
            await openDocument(record);
          }),
        );
        li.append(item);
        $("library-items").append(li);
      }
      $("more-documents").textContent = "查看更多文稿";
      $("more-documents").hidden = !page.next;
      setStatus(
        "library-status",
        $("library-items").childElementCount
          ? ""
          : page.query
            ? "没有匹配的文稿"
            : "还没有保存的文稿",
      );
    } catch {
      if (directory === page && $("library").open) {
        setStatus("library-status", "暂时无法读取文稿目录。");
        $("more-documents").textContent = "重试";
        $("more-documents").hidden = false;
      }
    } finally {
      page.loading = false;
      if (directory === page) $("more-documents").disabled = false;
    }
  }

  async function withLibrary(task) {
    try {
      await task();
    } catch (error) {
      setStatus("library-status", error.message);
    }
  }

  function currentModel() {
    return config?.models.find((model) => model.alias === preferences.model);
  }

  function refreshSettings() {
    $("model").value = preferences.model ?? "";
    const available = currentModel();
    $("thinking").checked = preferences.thinking;
    $("thinking").disabled =
      !available || !(available.thinkingOn && available.thinkingOff);
    $("thinking-hint").textContent =
      !available || (available.thinkingOn && available.thinkingOff)
        ? "开启后可能需要更久。"
        : available.thinkingOn
          ? "这个模型只配置了开启思考。"
          : "这个模型只配置了关闭思考。";
    $("auto").checked = preferences.auto;
    $("auto-review").checked = preferences.review;
    $("measure").checked = preferences.measure;
    $("measurements").hidden =
      !preferences.measure || !$("measurements").childElementCount;
  }

  async function writePreferences() {
    stopCompletion();
    stopReview();
    renderReview();
    refreshSettings();
    try {
      await db.preference("settings", preferences);
      setStatus("settings-status", "");
    } catch {
      setStatus("settings-status", "本次设置可用，暂时无法保存。");
    }
  }

  function loadModels(value) {
    config = value;
    const options = value.models.map(({ alias }) => new Option(alias, alias));
    $("model").replaceChildren(...options);
    if (!currentModel()) {
      preferences.model = value.defaultModel;
    }
    constrainThinking();
    refreshSettings();
    renderEditor();
  }

  function constrainThinking() {
    const selected = currentModel();
    if (!selected?.thinkingOn) preferences.thinking = false;
    else if (!selected.thinkingOff) preferences.thinking = true;
  }

  function writeMetrics(data) {
    if (!preferences.measure) return;
    const time = (ms) =>
      ms === null ? "未取得" : (ms / 1000).toFixed(2) + " 秒";
    const tokens = (n) => (n === null ? "未取得" : countFormat.format(n));
    const fields = [
      ["本次模型", data.model],
      ["思考档位", data.configuredEffort],
      ["首次文字", time(data.firstTextMs)],
      ["候选完成", time(data.completeMs)],
      ["输入 Token", tokens(data.inputTokens)],
      ["其中缓存", tokens(data.cachedTokens)],
      ["输出 Token", tokens(data.outputTokens)],
      ["推理 Token", tokens(data.reasoningTokens)],
    ];
    $("measurements").replaceChildren(
      ...fields.flatMap(([label, value]) => {
        const dt = document.createElement("dt"),
          dd = document.createElement("dd");
        dt.textContent = label;
        dd.textContent = value;
        return [dt, dd];
      }),
    );
    $("measurements").hidden = false;
  }

  function payload(input, manual) {
    return {
      id: "writing-" + uuid(),
      scope: editorId + "/" + current.id,
      revision,
      model: preferences.model,
      thinking: preferences.thinking,
      metrics: manual && preferences.measure,
      ...input,
    };
  }

  function currentCaret() {
    return editor.selectionStart === editor.selectionEnd
      ? editor.selectionStart
      : null;
  }

  function completionEligible() {
    return (
      current &&
      currentModel() &&
      !composing &&
      active() &&
      root.activeElement === editor &&
      currentCaret() !== null &&
      editor.value.trim()
    );
  }

  function atCompletion(anchor) {
    return (
      completionEligible() &&
      current === anchor.manuscript &&
      editor.value === anchor.body &&
      currentCaret() === anchor.caret
    );
  }

  async function suggest(manual = false) {
    if (!completionEligible()) return;
    stopCompletion();
    const anchor = {
      manuscript: current,
      body: editor.value,
      caret: currentCaret(),
      text: "",
      typedPrefix: "",
      pending: true,
      committed: false,
      controller: new AbortController(),
    };
    completion = anchor;
    setStatus("writing-status", "正在补全");
    renderEditor();
    try {
      const range = completionRange(anchor.body, anchor.caret);
      await request(
        "complete",
        payload(range, manual),
        anchor.controller.signal,
        (frame) => {
          if (completion !== anchor) return;
          if (frame.type === "metrics") {
            writeMetrics(frame.metrics);
          } else if (frame.type === "preview" || frame.type === "candidate") {
            anchor.text = frame.text ?? "";
            anchor.committed = frame.type === "candidate";
            setStatus("writing-status", "");
            renderEditor();
          } else {
            anchor.text = "";
            anchor.pending = false;
            setStatus(
              "writing-status",
              frame.type === "empty" && manual ? "这次没有合适的候选" : "",
            );
            renderEditor();
          }
        },
      );
    } catch (error) {
      if (completion === anchor && !anchor.controller.signal.aborted) {
        anchor.text = "";
        setStatus("writing-status", error.message, true);
      }
    } finally {
      if (completion === anchor) {
        anchor.pending = false;
        if (!anchor.committed || !completionText(anchor)) completion = null;
        if ($("writing-status").textContent === "正在补全")
          setStatus("writing-status", "");
        renderEditor();
      }
    }
  }

  function scheduleCompletion() {
    clearTimeout(completionTimer);
    completionTimer = null;
    if (completion || !preferences.auto || !completionEligible()) return;
    const epoch = revision,
      caret = currentCaret();
    completionTimer = setTimeout(() => {
      completionTimer = null;
      if (
        !completion &&
        epoch === revision &&
        caret === currentCaret() &&
        completionEligible()
      )
        void suggest();
    }, 470);
  }

  function setPanel(value) {
    panel = value;
    if (panel && unseen) unseen[panel] = false;
    $("companion").hidden = !panel;
    if (panel) $("workspace").dataset.companion = panel;
    else delete $("workspace").dataset.companion;
    $("proof-tab").setAttribute("aria-pressed", String(panel === "proof"));
    $("ideas-tab").setAttribute("aria-pressed", String(panel === "ideas"));
    renderReview();
  }

  function renderReview() {
    const proof = panel === "proof";
    $("proof-dot").hidden = !unseen?.proof;
    $("ideas-dot").hidden = !unseen?.ideas;
    $("proof-tab").setAttribute(
      "aria-label",
      unseen?.proof ? "校对，有新建议" : "校对",
    );
    $("ideas-tab").setAttribute(
      "aria-label",
      unseen?.ideas ? "灵感，有新建议" : "灵感",
    );
    if (!panel) return;
    $("companion-title").textContent = proof ? "校对" : "灵感";
    $("review-scope").textContent =
      editor.selectionStart === editor.selectionEnd
        ? "光标所在段落"
        : "选中的文字";
    $("review").textContent = proof ? "校对这段" : "获取灵感";
    $("review").disabled =
      !config || Boolean(inspection) || !editor.value.trim();
    const list = $("review-items");
    list.replaceChildren();
    list.hidden = true;
    if (inspection) {
      setStatus("review-status", proof ? "正在查看这段文字…" : "正在构思…");
      return;
    }
    if (reviewError) {
      setStatus("review-status", reviewError, true);
      return;
    }
    if (!reviewResult) {
      setStatus(
        "review-status",
        proof
          ? "检查用词、逻辑和时间线，把需要核实的地方标出来。"
          : "从这段文字出发，看看接下来可以怎么写。",
      );
      return;
    }
    const { anchor, result } = reviewResult;
    const stale = revision !== anchor.revision;
    const items = proof ? result.findings : result.ideas;
    setStatus(
      "review-status",
      stale
        ? "文稿已修改，以下是此前的建议。"
        : proof && result.unmatched
          ? `有 ${result.unmatched} 条建议的引文与原稿不符，未列入。`
          : proof && !items.length
            ? "这段暂未发现需要提醒的地方。"
            : "",
    );
    for (const item of items) {
      const li = document.createElement("li");
      const kind = document.createElement("strong");
      kind.className = proof ? "review-kind" : "";
      kind.textContent = proof ? item.kind : item.title;
      li.append(kind);
      if (proof) {
        const locatable = !stale && item.start !== null;
        const quote = document.createElement(
          locatable ? "button" : "blockquote",
        );
        quote.className = "review-quote";
        quote.textContent = item.quote;
        if (locatable) {
          quote.title = "定位原文";
          quote.addEventListener("click", () => {
            if (current.id !== anchor.id || revision !== anchor.revision)
              return;
            const start = anchor.offset + item.start;
            if (
              editor.value.slice(start, start + item.quote.length) !==
              item.quote
            )
              return;
            if ($("workspace").clientWidth <= 680) setPanel(null);
            editor.focus();
            editor.setSelectionRange(start, start + item.quote.length);
            revealSelection(start);
          });
        }
        const detail = document.createElement("p");
        detail.textContent = item.detail;
        const note = document.createElement("p");
        note.className = "review-note";
        note.textContent = item.suggestion;
        li.append(quote, detail, note);
      } else {
        const description = document.createElement("p");
        description.textContent = item.text;
        li.append(description);
      }
      list.append(li);
    }
    list.hidden = !items.length;
  }

  function revealSelection(start) {
    const range = document.createRange();
    const text = projection.firstChild;
    if (!(text instanceof Text)) return;
    range.setStart(text, start);
    range.setEnd(text, start + 1);
    const area = $("canvas").getBoundingClientRect();
    const rect = range.getBoundingClientRect();
    if (rect.top < area.top + 16 || rect.bottom > area.bottom - 16)
      $("canvas").scrollTop += rect.top - area.top - area.height / 3;
  }

  async function review(manual, range) {
    if (!config || composing || !current || !active()) return;
    stopReview();
    reviewError = null;
    try {
      range ??= reviewRange(
        editor.value,
        editor.selectionStart,
        editor.selectionEnd,
      );
    } catch (error) {
      if (manual) reviewError = error.message;
      renderReview();
      return;
    }
    const anchor = {
      id: current.id,
      revision,
      offset: range.offset,
      controller: new AbortController(),
    };
    inspection = anchor;
    renderReview();
    try {
      await request(
        "review",
        payload(
          {
            text: range.text,
            caret: range.caret,
            end: range.end,
          },
          manual,
        ),
        anchor.controller.signal,
        (frame) => {
          if (
            inspection !== anchor ||
            current.id !== anchor.id ||
            revision !== anchor.revision
          )
            return;
          if (frame.type === "metrics") writeMetrics(frame.metrics);
          if (frame.type !== "review") return;
          reviewResult = { anchor, result: frame.result };
          unseen = {
            proof: panel !== "proof" && Boolean(frame.result.findings.length),
            ideas: panel !== "ideas" && Boolean(frame.result.ideas.length),
          };
        },
      );
    } catch (error) {
      if (inspection === anchor && !anchor.controller.signal.aborted)
        reviewError = error.message;
    } finally {
      if (inspection === anchor) {
        inspection = null;
        renderReview();
      }
    }
  }

  function scheduleReview() {
    clearTimeout(reviewTimer);
    if (!preferences.review || !completionEligible()) return;
    try {
      const range = reviewRange(editor.value, currentCaret(), currentCaret());
      const focus = range.text.slice(range.caret, range.end).trimEnd();
      if (
        focus.length < 16 ||
        !/[。！？.!?]['"’”」)\]]?$|[」”]$/u.test(focus) ||
        (currentCaret() < range.offset + range.end &&
          /\S/u.test(
            editor.value.slice(currentCaret(), range.offset + range.end),
          )) ||
        focus === lastAutomaticFocus
      )
        return;
      const epoch = revision;
      reviewTimer = setTimeout(() => {
        if (epoch !== revision || !active() || composing || !preferences.review)
          return;
        void review(false, range);
        lastAutomaticFocus = focus;
      }, 1850);
    } catch {
      // Empty and oversized selections remain available for deliberate review.
    }
  }

  function onEdit() {
    const selection = editSelection;
    editSelection = null;
    revision++;
    if (applying) stopCompletion({ redraw: false });
    else if (!composing) updateCompletion(selection);
    stopReview();
    reviewError = null;
    void queueSave();
    documentMetrics();
    renderEditor();
    renderReview();
    if (!composing) {
      if (!applying) scheduleCompletion();
      scheduleReview();
    }
  }

  function selectionRange() {
    return [editor.selectionStart, editor.selectionEnd];
  }

  function updateCompletion(selection) {
    if (!completion) return;
    const anchor = rebaseCompletion(
      completion,
      editor.value,
      selection,
      currentCaret(),
    );
    if (!anchor) stopCompletion({ redraw: false });
    else {
      Object.assign(completion, anchor);
      if (completion.committed && !completionText(completion))
        stopCompletion({ redraw: false });
    }
  }

  editor.addEventListener("beforeinput", () => {
    editSelection = selectionRange();
  });
  editor.addEventListener("input", onEdit);
  title.addEventListener("input", () => {
    void queueSave();
  });
  editor.addEventListener("compositionstart", () => {
    compositionSelection = selectionRange();
    composing = true;
    stopReview();
    renderEditor();
    renderReview();
  });
  editor.addEventListener("compositionend", () => {
    const selection = compositionSelection;
    compositionSelection = null;
    composing = false;
    updateCompletion(selection);
    renderEditor();
    scheduleCompletion();
    scheduleReview();
  });
  editor.addEventListener("pointerdown", () => {
    if ($("editor-stack").hasAttribute("data-preview"))
      renderEditor({ showCompletion: false });
  });
  editor.addEventListener("click", () => {
    if (completion) renderEditor();
  });
  editor.addEventListener("focus", renderEditor);
  editor.addEventListener("blur", renderEditor);
  function selectionChanged() {
    if (completion) renderEditor();
    if (panel)
      $("review-scope").textContent =
        currentCaret() === null ? "选中的文字" : "光标所在段落";
  }
  editor.addEventListener("selectionchange", selectionChanged);
  editor.addEventListener("select", selectionChanged);
  // Chromium can omit textarea selectionchange inside the Desktop shadow
  // root. Read the position after native keyboard navigation as well.
  editor.addEventListener("keyup", (event) => {
    if (/^(?:Arrow|Home$|End$|Page)/u.test(event.key)) selectionChanged();
  });
  editor.addEventListener("keydown", (event) => {
    if (event.isComposing || event.keyCode === 229 || composing) return;
    if (event.key === "Escape" && (completion || completionTimer)) {
      event.preventDefault();
      stopCompletion();
    }
    if (
      event.key !== "Tab" ||
      event.shiftKey ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      !completion?.committed ||
      !atCompletion(completion)
    )
      return;
    const text = completionText(completion);
    if (!text) return;
    event.preventDefault();
    applying = true;
    try {
      if (!document.execCommand("insertText", false, text))
        setStatus("writing-status", "这次未能插入候选。", true);
    } finally {
      applying = false;
    }
  });
  function suspend() {
    void flushSave();
    stopCompletion();
    stopReview();
    renderReview();
  }
  document.addEventListener(
    "visibilitychange",
    () => {
      if (!active()) suspend();
    },
    { signal: lifetime.signal },
  );
  $("suggest").addEventListener("pointerdown", (e) => e.preventDefault());
  $("suggest").addEventListener("click", () => {
    editor.focus({ preventScroll: true });
    void suggest(true);
  });
  $("dismiss").addEventListener("pointerdown", (e) => e.preventDefault());
  $("dismiss").addEventListener("click", () => stopCompletion());
  $("proof-tab").addEventListener("click", () =>
    setPanel(panel === "proof" ? null : "proof"),
  );
  $("ideas-tab").addEventListener("click", () =>
    setPanel(panel === "ideas" ? null : "ideas"),
  );
  $("close-companion").addEventListener("click", () => {
    setPanel(null);
    editor.focus({ preventScroll: true });
  });
  $("review").addEventListener("click", () => void review(true));
  $("documents").addEventListener("click", () => {
    if (loaded) void openLibrary();
  });
  $("open-in-library")?.addEventListener("click", () => {
    const doc = activeDocumentSummary();
    if (!doc || !onOpenInLibrary) return;
    void (async () => {
      await flushSave();
      const updated = activeDocumentSummary();
      if (updated) onOpenInLibrary(updated);
    })();
  });
  $("open-in-reader")?.addEventListener("click", () => {
    const doc = activeDocumentSummary();
    if (!doc || !onOpenReader) return;
    void (async () => {
      await flushSave();
      const updated = activeDocumentSummary();
      if (updated) onOpenReader(updated);
    })();
  });
  $("associate-project")?.addEventListener("click", () => {
    const doc = activeDocumentSummary();
    if (!doc || !onAssociateProject) return;
    onAssociateProject(doc);
  });
  $("more-documents").addEventListener("click", () => void listDocuments());
  $("new-document").addEventListener(
    "click",
    () =>
      void withLibrary(async () => {
        await openDocument(await makeDocument(), { focus: false });
        title.focus();
      }),
  );
  $("import-text").addEventListener("change", (event) => {
    const file = event.target.files[0];
    event.target.value = "";
    if (!file) return;
    void withLibrary(async () => {
      if (file.size > manuscriptLimit)
        throw new Error("这份文本超过 512 KB，请分篇导入。");
      const text = new TextDecoder("utf-8", { fatal: true }).decode(
        await file.arrayBuffer(),
      );
      const name = file.name.replace(/\.(md|txt)$/iu, "").slice(0, 120);
      await openDocument(
        await makeDocument(name, text.replace(/\r\n?/gu, "\n")),
      );
    });
  });
  $("export-text").addEventListener("click", () => {
    if (!current) return;
    const url = URL.createObjectURL(
      new Blob([editor.value], { type: "text/plain;charset=utf-8" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download =
      (title.value || "未命名文稿").replace(/[\\/:*?"<>|]/gu, "_") + ".txt";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  $("keep-draft").addEventListener("click", async () => {
    try {
      await flushSave();
      const draft = blocked ?? recovery;
      if (!draft) return;
      const record = await makeDocument(
        (draft.title.slice(0, 113) || "未命名文稿") + "（草稿）",
        draft.text,
      );
      await openDocument(record);
      await db.removeRecovery(draft);
    } catch {
      showSaved("草稿未另存，请导出", true);
    }
  });
  $("preferences").addEventListener("click", () => {
    if (!loaded) return;
    if (!config)
      void settings().then(loadModels, () =>
        setStatus("settings-status", "写作服务暂未连接。"),
      );
    $("settings").showModal();
  });
  $("model").addEventListener("change", () => {
    preferences.model = $("model").value;
    constrainThinking();
    void writePreferences();
  });
  for (const [id, key] of [
    ["thinking", "thinking"],
    ["auto", "auto"],
    ["auto-review", "review"],
    ["measure", "measure"],
  ]) {
    $(id).addEventListener("change", () => {
      preferences[key] = $(id).checked;
      void writePreferences();
    });
  }

  async function start() {
    try {
      db = await openStore();
      if (lifetime.signal.aborted) return;
      const stored = await db.preference("settings");
      if (stored) Object.assign(preferences, stored);
      else {
        try {
          preferences.thinking =
            localStorage.getItem("writing-completion.thinking") === "on";
        } catch {
          /* Defaults remain available without localStorage. */
        }
      }
      const activeId = await db.preference("active-document");
      const staged = await db.pendingDraft?.();
      const requestedId = pendingExternalOpenId;
      pendingExternalOpenId = null;
      const requestedRecord = requestedId ? await db.read(requestedId) : null;
      let activeRecord = null;
      if (!requestedRecord && activeId) {
        activeRecord = await db.read(activeId);
        if (!activeRecord) {
          await db.preference("active-document", null);
        }
      }
      const record =
        requestedRecord ??
        (staged?.revision ? await db.read(staged.id) : null) ??
        (staged && !staged.revision
          ? { id: staged.id, title: "", revision: 0, text: "" }
          : null) ??
        activeRecord ??
        (createEmptyOnOpen
          ? await makeDocument()
          : { id: uuid(), title: "", revision: 0, text: "" });
      if (lifetime.signal.aborted) return;
      await openDocument(record, { focus: Boolean(requestedRecord) });
      loaded = true;
      refreshSettings();
      void settings().then(loadModels, () => {
        /* 写作助手未连接时保持状态栏显示字数，点击设置或请求辅助时再提示。 */
      });
    } catch {
      showSaved("无法打开文稿存储", true);
    }
  }
  async function openDocumentById(id) {
    if (!id) return false;
    if (!loaded) {
      pendingExternalOpenId = id;
      return true;
    }
    if (current?.id === id && current.revision > 0) {
      await refreshActive();
      editor.focus({ preventScroll: true });
      return true;
    }
    try {
      await flushSave();
      if (unsaved) return false;
      const record = await db.read(id);
      if (!record || lifetime.signal.aborted) return false;
      await openDocument(record, { focus: true });
      return true;
    } catch {
      return false;
    }
  }
  async function refreshActive() {
    if (
      !loaded ||
      !current ||
      !current.revision ||
      navigation ||
      unsaved ||
      savePromise ||
      blocked ||
      lifetime.signal.aborted
    )
      return;
    const expectedId = current.id;
    try {
      const latest = await db.read(expectedId);
      if (
        lifetime.signal.aborted ||
        !current ||
        current.id !== expectedId ||
        unsaved ||
        savePromise ||
        blocked
      )
        return;
      if (!latest) {
        showSaved("原资料已不可用，请导出或另存", true);
        return;
      }
      const nextTitle = latest.title === "未命名文稿" ? "" : latest.title;
      if (
        latest.revision <= current.revision &&
        title.value === nextTitle &&
        editor.value === latest.text
      ) {
        if (latest.projectId && current.projectId !== latest.projectId) {
          current.projectId = latest.projectId;
          syncHostControls();
        }
        return;
      }
      const hadFocus = root.activeElement === editor;
      const startSel = hadFocus ? editor.selectionStart : editor.value.length;
      const endSel = hadFocus ? editor.selectionEnd : editor.value.length;
      stopCompletion();
      stopReview();
      current.revision = latest.revision;
      current.title = latest.title;
      current.projectId = latest.projectId;
      revision++;
      title.value = nextTitle;
      editor.value = latest.text;
      if (hadFocus) {
        const bound = latest.text.length;
        editor.setSelectionRange(
          Math.min(startSel, bound),
          Math.min(endSel, bound),
        );
      }
      documentMetrics();
      renderEditor();
      renderReview();
      showSaved("已保存");
      syncHostControls();
    } catch {
      // Transient refresh failures leave active editing untouched.
    }
  }
  void start();
  return {
    suspend,
    openDocumentById,
    refreshActive,
    close() {
      clearTimeout(searchDelay);
      lifetime.abort();
      suspend();
      void Promise.resolve(savePromise).finally(() => db?.close());
    },
  };
}

if (
  typeof document !== "undefined" &&
  document.querySelector('meta[name="writing-key"]') &&
  document.getElementById("workspace")
) {
  mountWriting();
}
