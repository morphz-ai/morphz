// Runs in an isolated world on Desktop and in the extension. It is serialized
// as one fixed function. No selector or JavaScript comes from the caller.
function pageAction(action, snapshotId) {
  // Installed only by the extension in its isolated world. Handback needs a
  // fresh snapshot even if the worker has not received the input event yet.
  if (
    action.control &&
    (globalThis.__morphzControl?.epoch !== action.control ||
      globalThis.__morphzControl.paused)
  )
    return { rejected: true, reason: "control_changed" };
  if (
    action.site &&
    (location.origin !== action.site ||
      (window !== window.top && !action.frame))
  )
    return { rejected: true, reason: "site_changed" };
  const previous = globalThis.__morphzBrowserSnapshot;
  const privateField =
    'input[type=password],[autocomplete~="one-time-code" i],[autocomplete~="current-password" i],[autocomplete~="new-password" i]';
  function login(state = previous) {
    state?.observer?.disconnect();
    delete globalThis.__morphzBrowserSnapshot;
    return { rejected: true, reason: "login_required" };
  }
  function needsLogin(root) {
    // Ignore hidden sign-in templates. Do not read the field or its value.
    const fields = root.querySelectorAll(
      ":is(" +
        privateField +
        "):not([hidden],[hidden] *,:disabled,input[type=hidden])",
    );
    for (const field of fields)
      if (
        field.getClientRects().length &&
        getComputedStyle(field).visibility === "visible"
      )
        return true;
    return false;
  }
  if ((action.site || action.foreground) && needsLogin(document)) return login();
  // Host-only probe. Handback must not take a snapshot of a sign-in form.
  if (action.site && action.type === "checkLogin") return { ready: true };
  function visible(el) {
    if (
      !el.isConnected ||
      el.hidden ||
      el.inert ||
      el.getAttribute("aria-hidden") === "true" ||
      el.matches(
        "script,style,template,noscript,head,input[type=hidden]," +
          privateField,
      )
    )
      return false;
    const style = getComputedStyle(el);
    return (
      style.display !== "none" &&
      style.visibility !== "hidden" &&
      style.visibility !== "collapse"
    );
  }
  function allowed(el) {
    const r = el.getBoundingClientRect();
    return (
      visible(el) &&
      r.width > 0 &&
      r.height > 0 &&
      !el.disabled &&
      !el.closest(
        '[inert],[hidden],[aria-hidden="true"],[aria-disabled="true"]',
      ) &&
      !el.matches(":disabled")
    );
  }
  function excerpt(value, length) {
    if (!value || value.length <= length) return value || "";
    return value.slice(0, length - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
  }
  function shortName(el) {
    // A large linked document or a label containing the entire form must
    // never cause an unbounded innerText read. Ignore editable contents.
    if (!el || el.isContentEditable || el.localName === "select") return "";
    const it = document.createTreeWalker(el, NodeFilter.SHOW_ALL);
    let out = "";
    for (let i = 0; i < 64 && out.length < 400; i++) {
      const next = it.nextNode();
      if (!next) break;
      if (
        next.nodeType === Node.TEXT_NODE &&
        !next.parentElement?.closest("script,style,[hidden],[aria-hidden=true]")
      )
        out += next.substringData(0, 401 - out.length);
    }
    return excerpt(out.trim(), 400);
  }
  function label(el) {
    const id = el.getAttribute("aria-labelledby")?.split(/\s+/, 1)[0];
    return excerpt(
      el.getAttribute("aria-label") ||
        shortName(id && el.getRootNode().getElementById(id)) ||
        shortName(el.labels?.[0]) ||
        shortName(el) ||
        el.alt ||
        el.placeholder ||
        el.name ||
        "",
      400,
    ).trim();
  }
  function role(el) {
    return (
      el.getAttribute("role") ||
      (el.matches("a[href]")
        ? "link"
        : el.matches(
              'button,input[type="button"],input[type=submit],input[type=reset]',
            )
          ? "button"
          : el.matches("select")
            ? el.multiple
              ? "listbox"
              : "combobox"
            : el.matches("input[type=checkbox],input[type=radio]")
              ? el.type
              : el.matches("input[type=search]")
                ? "searchbox"
                : el.matches("input,textarea") || el.isContentEditable
                  ? "textbox"
                  : el.localName)
    );
  }
  function signature(el) {
    return {
      label: label(el),
      role: role(el),
      type: el.type || "",
      url: el.href,
      form: el.form,
      action: el.formAction || el.form?.action,
      method: el.formMethod || el.form?.method,
      value: el.value,
      checked: el.checked,
      target: el.target || el.form?.target,
      name: el.name,
    };
  }
  function next(node, descend) {
    if (descend) {
      const child = node.shadowRoot?.firstChild || node.firstChild;
      if (child) return child;
    }
    while (node && node !== document.body) {
      if (node.nextSibling) return node.nextSibling;
      if (node.parentNode instanceof ShadowRoot) {
        const host = node.parentNode.host;
        // Traverse slotted light-DOM children after finishing the shadow tree.
        if (host?.firstChild) return host.firstChild;
        node = host;
      } else {
        node = node.parentNode;
      }
    }
    return null;
  }
  if (action.type === "wait") {
    // One bounded observation per relevant change, no synchronous spin or
    // background page polling. A partial miss is never a proof of absence.
    return new Promise((resolve) => {
      let scheduled = false,
        closed = false;
      const observedRoots = new WeakSet();
      const stop = (value) => {
        closed = true;
        observer.disconnect();
        clearTimeout(timer);
        resolve(value);
      };
      const observeTree = (root) => {
        if (!root || observedRoots.has(root)) return;
        observedRoots.add(root);
        observer.observe(root, {
          subtree: true,
          childList: true,
          attributes: true,
          characterData: true,
        });
      };
      const scanShadowRoots = (root, budget = 64) => {
        let count = 0;
        const walker = root.createTreeWalker
          ? root.createTreeWalker(root, NodeFilter.SHOW_ELEMENT)
          : null;
        if (!walker) return;
        let current = walker.nextNode();
        while (current && count++ < budget) {
          if (current.shadowRoot) {
            observeTree(current.shadowRoot);
            scanShadowRoots(current.shadowRoot, Math.max(8, budget - count));
          }
          current = walker.nextNode();
        }
      };
      const check = () => {
        scheduled = false;
        if (closed) return;
        try {
          scanShadowRoots(document);
          let cursor;
          let last;
          for (let i = 0; i < 16; i++) {
            const page = pageAction(
              {
                ...action,
                type: "snapshot",
                limit: 1,
                content: "controls",
                ...(cursor ? { cursor } : {}),
              },
              snapshotId,
            );
            last = page;
            if (page.rejected || page.elements?.length) {
              stop({ ...page, matched: !!page.elements?.length });
              return;
            }
            if (page.complete || !page.nextCursor) break;
            cursor = page.nextCursor;
          }
          if (last?.rejected) stop({ ...last, matched: false });
        } catch {
          stop({ rejected: true, reason: "document_changed" });
        }
      };
      const observer = new MutationObserver(() => {
        if (!scheduled) {
          scheduled = true;
          setTimeout(check, 32);
        }
      });
      observeTree(document);
      const timer = setTimeout(
        () => stop({ matched: false, reason: "timed_out" }),
        action.timeoutMs ?? 5000,
      );
      check();
    });
  }
  function choice(option) {
    const group = option.closest("optgroup");
    if (!visible(option) || (group && !visible(group))) return;
    const { label, value } = option;
    return {
      label: excerpt(label, 400),
      labelShortened: label.length > 400 || undefined,
      // Never return a prefix that could match a different option's value.
      value: value.length <= 1024 ? value : null,
      disabled:
        option.matches(":disabled") ||
        !!option.closest('[inert],[aria-disabled="true"]') ||
        undefined,
    };
  }
  if (action.type === "snapshot") {
    let state;
    if (action.cursor) {
      if (
        !previous ||
        previous.nextCursor !== action.cursor ||
        previous.url !== location.href ||
        previous.dirty ||
        previous.observer.takeRecords().length ||
        !previous.position?.isConnected
      )
        throw new Error("页面已变化或续读位置已过期，请重新读取。");
      if (
        ["role", "name", "limit", "content"].some(
          (k) => action[k] !== undefined && action[k] !== previous.filter[k],
        )
      )
        throw new Error("续读时不能更换筛选条件。");
      state = previous;
    } else {
      previous?.observer?.disconnect();
      if (!document.body || location.href.length > 4000)
        throw new Error("页面尚未就绪或地址过长。");
      const {
        role,
        name,
        limit = 48,
        content = role || name ? "controls" : "all",
      } = action;
      state = {
        url: location.href,
        position: document.body,
        offset: 0,
        filter: { role, name, limit, content },
      };
      state.observer = new MutationObserver(() => {
        state.dirty = true;
        state.observer.disconnect();
      });
      state.observe = (root) =>
        state.observer.observe(root, {
          subtree: true,
          childList: true,
          characterData: true,
          attributes: true,
          attributeFilter: [
            "hidden",
            "disabled",
            "aria-hidden",
            "aria-label",
            "aria-disabled",
            "href",
            "role",
            "type",
          ],
        });
      state.observe(document.body);
    }
    const filter = state.filter;
    const output = {
      snapshotId,
      url: location.href,
      title: excerpt(document.title, 500),
      text: "",
      elements: [],
      untrusted: true,
    };
    state.id = snapshotId;
    state.entries = [];
    state.nextCursor = null;
    const bytes = new TextEncoder();
    const length = (value) => bytes.encode(JSON.stringify(value)).length;
    let remaining = 43500 - length(output);
    let choicesLeft = 48;
    if (remaining < 6000) throw new Error("页面地址超出读取预算。");
    // Store only the next node and the current page of controls. Bounded
    // traversal also applies to empty results and highly selective filters.
    for (let visited = 0; state.position && visited < 1536; visited++) {
      const node = state.position;
      const element = node.nodeType === Node.ELEMENT_NODE;
      const descend = element && visible(node);
      if (descend && node.shadowRoot) {
        if ((action.site || action.foreground) && needsLogin(node.shadowRoot)) return login(state);
        state.observe(node.shadowRoot);
      }
      if (
        descend &&
        filter.content !== "text" &&
        node.matches(
          'button,a[href],input,textarea,select,[contenteditable="true"],[contenteditable=""],[contenteditable="plaintext-only"],[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=radio],[role=option],[role=switch],[role=combobox],[role=textbox],[role=searchbox],[role=slider],iframe',
        ) &&
        (!filter.role || filter.role === role(node)) &&
        allowed(node) &&
        (!node.matches("input[type=file]") || action.filesAllowed)
      ) {
        const sig = signature(node);
        if (
          !filter.name ||
          sig.label.toLowerCase().includes(filter.name.toLowerCase())
        ) {
          const row = {
            ref: "e" + state.entries.length,
            tag: node.localName,
            type: excerpt(sig.type, 80),
            role: excerpt(sig.role, 80),
            label: sig.label,
            href:
              node instanceof HTMLAnchorElement
                ? excerpt(node.href, 1024)
                : undefined,
            checked: node.matches("input[type=radio],input[type=checkbox]")
              ? node.checked
              : undefined,
          };
          const entry = { el: node, sig };
          if (node instanceof HTMLSelectElement) {
            // A long menu continues on the same snapshot cursor as the page.
            // Keep only this slice and bind it to these exact option nodes.
            const start = state.optionOffset || 0;
            const count = node.options.length;
            const selected = node.options[node.selectedIndex];
            if (selected) row.selected = choice(selected)?.label;
            row.options = [];
            row.optionOffset = start;
            row.optionCount = count;
            row.moreOptions = false;
            entry.choices = [];
            let room = remaining - length(row) - 1;
            if (room < 0) break;
            let i = start;
            for (; i < count && choicesLeft; i++, choicesLeft--) {
              const option = node.options[i];
              const data = choice(option);
              if (data) {
                const size = length(data) + 1;
                if (size > room) break;
                room -= size;
                row.options.push(data);
              }
              entry.choices.push({ index: i, option, data });
            }
            if (i === start && i < count) break;
            row.moreOptions = i < count;
            entry.partial = start > 0 || row.moreOptions;
            entry.count = count;
            state.optionOffset = i < count ? i : 0;
          }
          const cost = length(row) + 1;
          if (cost > remaining) break;
          state.entries.push(entry);
          output.elements.push(row);
          remaining -= cost;
          if (state.optionOffset) break;
        }
      }
      if (node.nodeType === Node.TEXT_NODE && filter.content !== "controls") {
        const rest = node.length - state.offset;
        const room = Math.min(
          16000 - output.text.length,
          Math.floor((remaining - 4) / 6),
        );
        if (rest > 0 && room < 2) break;
        let chunk = node.substringData(state.offset, Math.min(room, rest));
        if (rest > room) chunk = chunk.replace(/[\uD800-\uDBFF]$/, "");
        if (chunk.length) {
          const text = chunk + (chunk.length >= rest ? "\n" : "");
          output.text += text;
          remaining -= length(text) - 2;
          state.offset += chunk.length;
          if (state.offset < node.length) break;
        }
        state.offset = 0;
      }
      state.optionOffset = 0;
      state.position = next(
        node,
        descend && (filter.content === "text" || node.localName !== "select"),
      );
      if (state.entries.length >= filter.limit || remaining < 192) break;
    }
    if (state.position) state.nextCursor = snapshotId;
    else state.observer.disconnect();
    output.nextCursor = state.nextCursor;
    output.complete = !state.position;
    globalThis.__morphzBrowserSnapshot = state;
    return output;
  }
  if (
    !previous ||
    previous.id !== action.snapshotId ||
    previous.url !== location.href
  )
    throw new Error("页面快照已过期，请重新读取。");
  const entry = previous.entries[Number(action.ref.slice(1))],
    el = entry?.el;
  if (!el || !allowed(el)) throw new Error("目标已变化，请重新读取页面。");
  const sig = signature(el);
  if (Object.keys(sig).some((k) => sig[k] !== entry.sig[k]))
    throw new Error("目标已变化，请重新读取页面。");
  const summary = { label: sig.label, tag: el.localName, url: location.href };
  if (action.type === "inspect" && action.control) {
    if (!el.matches("a[href]") || new URL(el.href).origin !== action.site)
      return { rejected: true, reason: "outside_site" };
    return { source: el.href };
  }
  if (action.type === "inspect") return summary;
  if (action.type === "source") {
    if (
      !el.matches("a[href]") ||
      el.href !== action.url ||
      new URL(el.href).origin !== action.site
    )
      return { rejected: true, reason: "resource_changed" };
    return { source: el.href };
  }
  const submits =
    el.form &&
    (el.type === "submit" || el.type === "image" || action.key === "Enter");
  if (action.site) {
    if (
      sig.url &&
      typeof sig.url === "string" &&
      new URL(sig.url, location.href).origin !== action.site
    )
      return { rejected: true, reason: "outside_site" };
    if (
      submits &&
      new URL(el.getAttribute("formaction") || el.form.action, location.href)
        .origin !== action.site
    )
      return { rejected: true, reason: "outside_site" };
    if (
      submits &&
      !["submit", "publish"].includes(action.mode) &&
      action.type !== "scroll"
    )
      return { rejected: true, reason: "submit_requires_authorization" };
    if (
      el.matches("input[type=file]") &&
      !["upload", "resolveFile", "prepareUpload"].includes(action.type)
    )
      return { rejected: true, reason: "file_requires_authorization" };
  }
  previous.observer.disconnect();
  delete globalThis.__morphzBrowserSnapshot;
  if (action.precise) {
    if (action.frame || window !== window.top)
      return { rejected: true, reason: "top_frame_required" };
    el.scrollIntoView({
      block: "center",
      inline: "nearest",
      behavior: "instant",
    });
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2,
      y = r.top + r.height / 2;
    const hit = el.getRootNode().elementFromPoint(x, y);
    if (hit !== el && !el.contains(hit))
      return { rejected: true, reason: "occluded" };
    if (action.type === "key") {
      el.focus({ preventScroll: true });
      if (el.getRootNode().activeElement !== el)
        return { rejected: true, reason: "focus_changed" };
    }
    return { x, y };
  }
  if (action.type === "scroll") {
    el.scrollIntoView({
      block: "center",
      inline: "nearest",
      behavior: "instant",
    });
    return { ...summary, scrolled: true };
  }
  if (action.type === "key") {
    el.focus({ preventScroll: true });
    if (el.getRootNode().activeElement !== el)
      return { rejected: true, reason: "focus_changed" };
    const key = action.key === "Space" ? " " : action.key;
    const event = { key, bubbles: true, cancelable: true, composed: true };
    const accepted = el.dispatchEvent(new KeyboardEvent("keydown", event));
    if (accepted && el.isConnected && el.getRootNode().activeElement === el) {
      if (
        (action.key === "Enter" || action.key === "Space") &&
        el.matches("a[href],button,input[type=checkbox],input[type=radio]")
      )
        el.click();
      else if (
        action.key === "Enter" &&
        el.form &&
        el instanceof HTMLInputElement
      )
        el.form.requestSubmit();
    }
    el.dispatchEvent(new KeyboardEvent("keyup", event));
    return { ...summary, dispatched: true, native: false };
  }
  if (action.type === "drag") {
    const other = previous.entries[Number(action.toRef.slice(1))];
    if (!other || !allowed(other.el) || other.el.matches("input[type=file]"))
      return { rejected: true, reason: "endpoint_changed" };
    const end = signature(other.el);
    if (Object.keys(end).some((k) => end[k] !== other.sig[k]))
      return { rejected: true, reason: "endpoint_changed" };
    const dataTransfer = new DataTransfer();
    const send = (node, name) =>
      node.dispatchEvent(
        new DragEvent(name, {
          bubbles: true,
          cancelable: true,
          composed: true,
          dataTransfer,
        }),
      );
    let dropped = false;
    if (send(el, "dragstart")) {
      send(other.el, "dragenter");
      if (!send(other.el, "dragover") && allowed(other.el)) {
        send(other.el, "drop");
        dropped = true;
      }
      send(el, "dragend");
    }
    return { ...summary, dropped };
  }
  if (action.type === "resolveFile") {
    if (!el.matches("input[type=file]")) throw new Error("需要文件输入框。");
    return el;
  }
  if (action.type === "prepareUpload" && action.control) {
    if (
      !el.matches("input[type=file]") ||
      (el.form && new URL(el.form.action).origin !== action.site)
    )
      return { rejected: true, reason: "file_input_changed" };
    globalThis.__morphzControl.file = {
      el,
      id: action.operation,
      name: action.filename,
      parts: [],
      action: el.form?.action,
    };
    return { ready: true };
  }
  if (action.type === "fill") {
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      if (
        el.readOnly ||
        (el instanceof HTMLInputElement &&
          ![
            "text",
            "search",
            "url",
            "email",
            "tel",
            "number",
            "date",
            "time",
            "datetime-local",
            "month",
            "week",
          ].includes(el.type))
      )
        throw new Error("这个字段不能由 Agent 填写。");
      const proto =
        el instanceof HTMLInputElement
          ? HTMLInputElement.prototype
          : HTMLTextAreaElement.prototype;
      const old = el.value;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(
        el,
        action.value,
      );
      const expected = action.value.replace(/\r\n?/g, "\n");
      const matches =
        el.value === expected ||
        (el instanceof HTMLInputElement &&
          el.type === "number" &&
          el.value !== "" &&
          Number(el.value) === Number(expected)) ||
        (el instanceof HTMLInputElement &&
          el.type === "email" &&
          el.value === expected.trim());
      if (!matches) {
        el.value = old;
        throw new Error("字段不能接受此值。");
      }
    } else if (el instanceof HTMLSelectElement) {
      const { choices, count, partial } = entry;
      if (el.options.length !== count)
        return { rejected: true, reason: "options_changed" };
      for (const { index, option, data } of choices) {
        if (
          el.options[index] !== option ||
          JSON.stringify(choice(option)) !== JSON.stringify(data)
        )
          return { rejected: true, reason: "options_changed" };
      }
      let matches = choices.filter(({ data }) => data?.value === action.value);
      if (!matches.length) {
        // An unseen option may have the same label or an exact value match.
        if (partial)
          return { rejected: true, reason: "use_value_from_current_options" };
        matches = choices.filter(
          ({ data }) =>
            data && !data.labelShortened && data.label === action.value,
        );
      }
      if (matches.length > 1)
        return { rejected: true, reason: "ambiguous_option" };
      if (!matches.length || matches[0].data.disabled)
        return { rejected: true, reason: "unavailable_option" };
      el.selectedIndex = matches[0].index;
    } else if (el.isContentEditable) {
      el.focus?.({ preventScroll: true });
      el.dispatchEvent?.(
        new InputEvent("beforeinput", {
          bubbles: true,
          cancelable: true,
          inputType: "insertText",
          data: action.value,
        }),
      );
      el.textContent = action.value;
    }
    else throw new Error("这个对象不是输入框。");
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return {
      ...summary,
      filled: true,
      note: "已填写，网页可能已自动保存。请重新读取并核对。",
    };
  }
  if (action.type === "click") {
    el.click();
    return {
      ...summary,
      dispatched: true,
      note: "已点击，请重新读取页面核对结果。",
    };
  }
  throw new Error("不支持这个浏览器动作。");
}
// Read only the user's current selection. Running in an isolated world gives the
// page no IPC or Node access. Nothing is sent to a model until the Human submits.
function pageSelection(reveal) {
  const normalized = (text) => text.replace(/\s+/g, " ").trim();
  function selectMatchingRange(range) {
    if (!range) return false;
    const selection = getSelection();
    const previous = Array.from({ length: selection.rangeCount }, (_, i) =>
      selection.getRangeAt(i).cloneRange(),
    );
    selection.removeAllRanges();
    selection.addRange(range);
    // Use the same rendered-text semantics as capture: DOM textContent both
    // includes hidden nodes and omits line breaks between block elements.
    if (normalized(selection.toString()) === normalized(reveal.text))
      return true;
    selection.removeAllRanges();
    previous.forEach((saved) => selection.addRange(saved));
    return false;
  }
  function rangeAt(start, end) {
    if (start < 0 || end <= start) return null;
    const walker = document.createTreeWalker(
        document.body,
        NodeFilter.SHOW_TEXT,
      ),
      range = document.createRange();
    let count = 0,
      began = false,
      node;
    while ((node = walker.nextNode())) {
      const length = node.textContent.length;
      if (!began && start < count + length) {
        range.setStart(node, start - count);
        began = true;
      }
      if (began && end <= count + length) {
        range.setEnd(node, end - count);
        return range;
      }
      count += length;
    }
    return null;
  }
  if (reveal) {
    const all = document.body?.textContent || "";
    let range =
      reveal.anchor && rangeAt(reveal.anchor.start, reveal.anchor.end);
    if (!selectMatchingRange(range)) {
      const start = all.indexOf(reveal.text);
      if (start < 0 || all.indexOf(reveal.text, start + 1) >= 0)
        return { found: false };
      range = rangeAt(start, start + reveal.text.length);
      if (!selectMatchingRange(range)) return { found: false };
    }
    const node = range.startContainer;
    (node.nodeType === Node.ELEMENT_NODE
      ? node
      : node.parentElement
    )?.scrollIntoView({ block: "center" });
    return { found: true };
  }
  if (
    document.activeElement?.matches('input,textarea,[contenteditable="true"]')
  )
    return null;
  const selection = getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1)
    return null;
  const range = selection.getRangeAt(0),
    // Selection reflects rendered text. Range.toString() also includes hidden
    // style/script nodes when a native paragraph selection crosses them.
    text = selection.toString().trim();
  if (
    !text ||
    text.length > 30000 ||
    !document.body?.contains(range.commonAncestorContainer)
  )
    return null;
  const before = range.cloneRange();
  before.selectNodeContents(document.body);
  before.setEnd(range.startContainer, range.startOffset);
  const start = before.toString().length;
  before.setEnd(range.endContainer, range.endOffset);
  const end = before.toString().length;
  const rect = Array.from(range.getClientRects())
    .filter((r) => r.height && r.bottom > 0 && r.top < innerHeight)
    .at(-1);
  if (!rect) return null;
  return {
    text,
    title: document.title.slice(0, 500) || location.host,
    url: location.href,
    anchor: {
      start,
      end,
      prefix: "",
      suffix: "",
    },
    point: { x: rect.right, y: rect.bottom },
    viewport: { width: innerWidth, height: innerHeight },
  };
}
module.exports = { pageAction, pageSelection };
