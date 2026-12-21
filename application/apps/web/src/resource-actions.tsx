import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Copy, Link2, MessageSquareReply } from "lucide-react";
import type {SourceRequest} from "../../../packages/core/src/object-reference.js";
import {
  resourceAddress,
  type ResourceAddress,
} from "../../../packages/core/src/resource-address.js";
import { copyText } from "./clipboard-text.js";
import { Button } from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";

export const resourceNames = {
  get content() {
    return t("common_b.resource.content");
  },
  get task() {
    return t("common_b.resource.task");
  },
  get project() {
    return t("common_b.resource.project");
  },
  get conversation() {
    return t("common_b.resource.conversation");
  },
};

export type LocalDocumentOpenRequest = {
  path?: string;
  localDocId?: string;
  projectId?: string;
  dirLocalDocId?: string;
};

type ResourceActions = {
  open: (ref: ResourceAddress) => Promise<void>;
  source: (ref:SourceRequest)=>Promise<void>;
  notify: (message: string) => void;
  openLocalDocument?: (request: LocalDocumentOpenRequest) => Promise<void>;
};

const Actions = createContext<ResourceActions | null>(null);

/** Keep Markdown consumers stable as the workspace streams new messages. */
export function ResourceActionsProvider({
  children,
  open,
  source,
  notify,
  openLocalDocument,
}: ResourceActions & { children: ReactNode }) {
  const current = useRef({ open, source, notify, openLocalDocument });
  useLayoutEffect(() => {
    current.current = { open, source, notify, openLocalDocument };
  }, [open, source, notify, openLocalDocument]);
  const [actions] = useState<ResourceActions>(() => ({
    open: (ref) => current.current.open(ref),
    source: (ref) => current.current.source(ref),
    notify: (message) => current.current.notify(message),
    openLocalDocument: (request) =>
      current.current.openLocalDocument
        ? current.current.openLocalDocument(request)
        : Promise.resolve(),
  }));
  return <Actions.Provider value={actions}>{children}</Actions.Provider>;
}

export function useResourceActions() {
  return useContext(Actions);
}

export function useSourceOption() {
  useLocale();
  const actions = useResourceActions();
  return (ref: SourceRequest) => ({
    id: "reference-source",
    label: t("common_b.resource.backToSource"),
    title: t("common_b.resource.backToSourceTitle"),
    icon: <MessageSquareReply size={15} aria-hidden />,
    onSelect: () => actions?.source(ref),
  });
}

export function useCopyReference() {
  useLocale();
  const actions = useResourceActions();
  return function copyOption(ref: ResourceAddress, rawId = false) {
    const pinned = ref.kind === "content" && ref.revision !== undefined;
    const label = rawId
      ? t("common_b.resource.copyContentId")
      : pinned
        ? t("common_b.resource.copyVersionLink")
        : t("common_b.resource.copyLink");
    const name = rawId
      ? t("common_b.resource.contentId")
      : pinned
        ? t("common_b.resource.versionLink")
        : t("common_b.resource.linkName", { name: resourceNames[ref.kind] });
    return {
      id: rawId ? "copy-id" : pinned ? "copy-version-link" : "copy-link",
      label,
      title: rawId ? label : t("common_b.resource.copyLinkTitle", { label }),
      icon: rawId ? <Copy size={15} /> : <Link2 size={15} />,
      async onSelect() {
        try {
          await copyText(rawId ? ref.id : resourceAddress(ref));
          actions?.notify(t("common_b.resource.copied", { name }));
        } catch {
          actions?.notify(t("common_b.resource.copyFailed", { name }));
        }
      },
    };
  };
}

export function CopyResourceButton({
  resource,
}: {
  resource: ResourceAddress;
}) {
  const copy = useCopyReference();
  const option = copy(resource);
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label={option.label}
      title={option.title}
      onClick={option.onSelect}
    >
      {option.icon}
    </Button>
  );
}
