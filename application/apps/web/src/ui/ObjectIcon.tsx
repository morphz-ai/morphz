import {
  FileText,
  BookOpen,
  Image,
  CircleCheck,
  Globe,
  Table2,
} from "lucide-react";
import type { Content } from "../../../../packages/core/src/model.js";
import { t } from "../i18n/index.js";

export const kindLabel = {
  get document() {
    return t("common_b.objectKind.document");
  },
  get image() {
    return t("common_b.objectKind.image");
  },
  get task() {
    return t("common_b.objectKind.task");
  },
  pdf: "PDF",
  get publication() {
    return t("common_b.objectKind.publication");
  },
  get website() {
    return t("common_b.objectKind.website");
  },
  get interactive() {
    return t("common_b.objectKind.interactive");
  },
};
export function ObjectIcon({ kind }: { kind: Content["kind"] }) {
  const Icon = {
    document: FileText,
    image: Image,
    task: CircleCheck,
    pdf: FileText,
    publication: BookOpen,
    website: Globe,
    interactive: Table2,
  }[kind];
  return <Icon size={16} />;
}
