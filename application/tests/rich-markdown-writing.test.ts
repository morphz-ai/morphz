import assert from "node:assert/strict";
import test from "node:test";
import { Schema } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { DecorationSet } from "@tiptap/pm/view";
import {
  GHOST_TEXT_PLUGIN_KEY,
  GhostTextExtension,
  extractProseMirrorPlainMap,
  findQuotePmRange,
  plainRangeToPmRange,
  pmPosToPlainOffset,
} from "../apps/web/src/features/content/rich-markdown-writing.js";

const testSchema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { content: "inline*", group: "block", parseDOM: [{ tag: "p" }], toDOM: () => ["p", 0] },
    heading: {
      attrs: { level: { default: 1 } },
      content: "inline*",
      group: "block",
      parseDOM: [{ tag: "h1" }],
      toDOM: (n) => [`h${n.attrs.level}`, 0],
    },
    bullet_list: {
      content: "list_item+",
      group: "block",
      parseDOM: [{ tag: "ul" }],
      toDOM: () => ["ul", 0],
    },
    list_item: {
      content: "paragraph+",
      defining: true,
      parseDOM: [{ tag: "li" }],
      toDOM: () => ["li", 0],
    },
    text: { group: "inline" },
    hard_break: {
      inline: true,
      group: "inline",
      selectable: false,
      parseDOM: [{ tag: "br" }],
      toDOM: () => ["br"],
    },
  },
  marks: {
    bold: {
      parseDOM: [{ tag: "strong" }],
      toDOM: () => ["strong", 0],
    },
  },
});

test("extractProseMirrorPlainMap maps formatted blocks, empty paragraphs, and lists cleanly", () => {
  const s = testSchema;
  const doc = s.nodes.doc.create(null, [
    s.nodes.heading.create({ level: 1 }, s.text("第一章")),
    s.nodes.paragraph.create(null),
    s.nodes.paragraph.create(null, [
      s.text("包含 "),
      s.text("加粗文字", [s.marks.bold.create()]),
      s.text(" 与普通内容。"),
    ]),
    s.nodes.bullet_list.create(null, [
      s.nodes.list_item.create(null, s.nodes.paragraph.create(null, s.text("列表条目一"))),
      s.nodes.list_item.create(null, s.nodes.paragraph.create(null, s.text("列表条目二"))),
    ]),
  ]);

  const map = extractProseMirrorPlainMap(doc);
  assert.equal(
    map.plainText,
    "第一章\n\n包含 加粗文字 与普通内容。\n列表条目一\n列表条目二",
  );

  const boldIdx = map.plainText.indexOf("加粗文字");
  const range = plainRangeToPmRange(map, boldIdx, boldIdx + "加粗文字".length);
  assert.equal(doc.textBetween(range.from, range.to, "\n"), "加粗文字");
  assert.equal(pmPosToPlainOffset(map, range.from), boldIdx);
  assert.equal(pmPosToPlainOffset(map, range.to), boldIdx + "加粗文字".length);
});

test("findQuotePmRange picks the nearest occurrence of repeated quotes", () => {
  const s = testSchema;
  const doc = s.nodes.doc.create(null, [
    s.nodes.paragraph.create(null, s.text("清晨的街道。重复句子。")),
    s.nodes.paragraph.create(null, s.text("午后的咖啡店。重复句子。")),
  ]);

  const map = extractProseMirrorPlainMap(doc);
  const secondIdx = map.plainText.lastIndexOf("重复句子。");
  const range = findQuotePmRange(doc, "重复句子。", secondIdx - 2);
  assert.ok(range);
  assert.equal(pmPosToPlainOffset(map, range.from), secondIdx);
  assert.equal(doc.textBetween(range.from, range.to, "\n"), "重复句子。");
  assert.equal(findQuotePmRange(doc, "不存在的引文", 0), null);
});

test("GhostTextExtension stores, maps across edits, and clears ghost text plugin state", () => {
  const s = testSchema;
  const doc = s.nodes.doc.create(null, [
    s.nodes.paragraph.create(null, s.text("今天天气")),
  ]);
  const plugins = GhostTextExtension.config.addProseMirrorPlugins!.call({
    name: "richMarkdownGhostText",
    options: {},
    storage: {},
    editor: {} as never,
    type: null,
    parent: undefined,
  });
  const ghostPlugin = plugins[0]!;
  let state = EditorState.create({ doc, plugins: [ghostPlugin] });

  const endPos = state.doc.content.size - 1;
  state = state.apply(
    state.tr.setMeta(GHOST_TEXT_PLUGIN_KEY, { pos: endPos, text: "真不错。" }),
  );
  assert.deepEqual(GHOST_TEXT_PLUGIN_KEY.getState(state), {
    pos: endPos,
    text: "真不错。",
  });
  const decos = ghostPlugin.spec.props?.decorations?.call(
    {} as never,
    state,
  ) as DecorationSet;
  assert.equal(decos.find().length, 1);
  assert.equal(decos.find()[0]!.from, endPos);

  // Inserting before the ghost anchor advances the decoration position monotonically.
  state = state.apply(state.tr.insertText("似乎", 1, 1));
  assert.equal(GHOST_TEXT_PLUGIN_KEY.getState(state)?.pos, endPos + 2);

  state = state.apply(state.tr.setMeta(GHOST_TEXT_PLUGIN_KEY, null));
  assert.equal(GHOST_TEXT_PLUGIN_KEY.getState(state), null);
});
