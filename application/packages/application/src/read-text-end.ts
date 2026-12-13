import { DomainError } from "../../core/src/model.js";

// Preserve Reader and Desktop UTF-16 offsets. Never strand half an emoji across pages.
export function readTextEnd(text: string, offset: number, limit: number) {
  if (offset > text.length || /^[\uDC00-\uDFFF]$/.test(text.charAt(offset)))
    throw new DomainError("invalid", "文字偏移超出范围或位于字符中间。");
  let end = Math.min(text.length, offset + limit);
  if (end < text.length && /[\uD800-\uDBFF]/.test(text.charAt(end - 1)))
    end += end === offset + 1 ? 1 : -1;
  return end;
}
