/** A candidate has no authority over a later document revision or caret. */
export class EditorState {
  constructor() {
    this.revision = 0;
    this.composing = false;
    this.candidate = null;
  }
  invalidate() {
    this.revision++;
    this.candidate = null;
  }
  begin(text, caret) {
    return { text, caret, revision: this.revision };
  }
  show(anchor, text, committed, currentText, currentCaret) {
    if (
      this.composing ||
      anchor.revision !== this.revision ||
      anchor.text !== currentText ||
      anchor.caret !== currentCaret
    )
      return false;
    this.candidate = { anchor, text, committed };
    return true;
  }
  acceptance(text, caret, selectionEnd) {
    const candidate = this.candidate;
    if (
      !candidate?.committed ||
      !candidate.text ||
      this.composing ||
      caret !== selectionEnd ||
      candidate.anchor.revision !== this.revision ||
      candidate.anchor.text !== text ||
      candidate.anchor.caret !== caret
    )
      return null;
    return candidate.text;
  }
}
