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

export const resourceNames = {
  content: "资料",
  task: "事项",
  project: "项目",
  conversation: "对话",
};

type ResourceActions = {
  open: (ref: ResourceAddress) => Promise<void>;
  source: (ref:SourceRequest)=>Promise<void>;
  notify: (message: string) => void;
};

const Actions = createContext<ResourceActions | null>(null);

/** Keep Markdown consumers stable as the workspace streams new messages. */
export function ResourceActionsProvider({
  children,
  open,
  source,
  notify,
}: ResourceActions & { children: ReactNode }) {
  const current = useRef({ open, source, notify });
  useLayoutEffect(() => {
    current.current = { open, source, notify };
  }, [open, source, notify]);
  const [actions] = useState<ResourceActions>(() => ({
    open: (ref) => current.current.open(ref),
    source: (ref) => current.current.source(ref),
    notify: (message) => current.current.notify(message),
  }));
  return <Actions.Provider value={actions}>{children}</Actions.Provider>;
}

export function useResourceActions() {
  return useContext(Actions);
}

export function useSourceOption() {
  const actions = useResourceActions();
  return (ref: SourceRequest) => ({
    id: "reference-source",
    label: "回到原消息",
    title: "定位到最初提出需求的消息",
    icon: <MessageSquareReply size={15} aria-hidden />,
    onSelect: () => actions?.source(ref),
  });
}

export function useCopyReference() {
  const actions = useResourceActions();
  return function copyOption(ref: ResourceAddress, rawId = false) {
    const pinned = ref.kind === "content" && ref.revision !== undefined;
    const label = rawId
      ? "复制资料 ID"
      : pinned
        ? "复制此版本链接"
        : "复制链接";
    const name = rawId
      ? "资料 ID"
      : pinned
        ? "此版本链接"
        : resourceNames[ref.kind] + "链接";
    return {
      id: rawId ? "copy-id" : pinned ? "copy-version-link" : "copy-link",
      label,
      title: rawId ? label : label + " · 仅有权限的人可打开",
      icon: rawId ? <Copy size={15} /> : <Link2 size={15} />,
      async onSelect() {
        try {
          await copyText(rawId ? ref.id : resourceAddress(ref));
          actions?.notify("已复制" + name);
        } catch {
          actions?.notify(name + "复制失败，请重试。");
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
