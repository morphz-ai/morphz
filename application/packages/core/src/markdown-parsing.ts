import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkCjkFriendly from "remark-cjk-friendly/parseOnly";
import type { PluggableList } from "unified";
import { readableAutolinks } from "./markdown-autolinks.js";
export { normalizeMathDelimiters } from "./markdown-math.js";

/** Grammar shared by message rendering and authoritative quote validation.
 * Each surface retains its own navigation, remote media and HTML policies. */
export const markdownRemarkPlugins: PluggableList = [
  remarkGfm,
  remarkMath,
  remarkCjkFriendly,
  readableAutolinks,
];
