export type DesktopAppearanceState = {
  revision: number;
  material: "sidebar" | "solid";
  active: boolean;
  reducedTransparency: boolean;
  highContrast: boolean;
};
import type { WritingFrame, WritingModels, WritingRequest } from "../../writing/public/app.mjs";
export type BrowserView = {
  pageId: string;
  surface: { partition: string; src: string };
  artifactId: string | null;
  projectId?: string;
  canGoBack?: boolean;
  canGoForward?: boolean;
  loading: boolean;
  epoch: string;
  url: string;
  title: string;
  granted: boolean;
  visible: boolean;
  error: string;
  pending: { id: string; label: string; action: string } | null;
};
export type BrowserStateFrame = {
  generation: number;
  sequence: number;
  pageId: string | null;
  value: BrowserView | null;
};
declare global {
  interface Window {
    morphzDesktop?: {
      application?: {
        invoke(
          request: import("../../../packages/core/src/application-api.js").ApplicationInvocation,
        ): Promise<
          import("../../../packages/core/src/application-api.js").ApplicationReply
        >;
        cancel(id: string): void;
        subscribe(
          id: string,
          scope:
            | {
                projectId: string;
                conversationId: string;
                discussionId?: string;
                kind?: "platform";
              }
            | import("../../../packages/core/src/workspace-changes.js").WorkspaceChangeScope
            | import("../../../packages/core/src/comment-discussions.js").DiscussionReplyNoticeScope
            | import("zod").infer<
                typeof import("../../../packages/core/src/terminal.js").terminalChangeScopeSchema
              >,
          generation: string,
        ): Promise<void>;
        unsubscribe(id: string): void;
        onStream(
          callback: (event: {
            id: string;
            closed?: boolean;
            value?:
              | import("../../../packages/core/src/live-conversation.js").ConversationStream
              | import("../../../packages/core/src/workspace-changes.js").WorkspaceChange
              | import("../../../packages/core/src/comment-discussions.js").DiscussionReplyNotices
              | import("../../../packages/core/src/terminal.js").TerminalChange;
          }) => void,
        ): () => void;
      };
      scriptExports?: {
        save(request: {
          centerId: string;
          principalId: string;
          contentId: string;
          productionId: string;
          exportId: string;
        }): Promise<
          | { status: "cancelled"; exportId: string }
          | {
              status: "saved";
              exportId: string;
              filename: string;
              bytes: number;
              sha256: string;
              warning?: "temporary-file-cleanup-failed";
            }
        >;
      };
      writing?: {
        settings(generation: string): Promise<WritingModels>;
        request(generation: string, kind: "complete" | "review", input: WritingRequest): Promise<void>;
        cancel(generation: string, id: string): void;
        onFrame(callback: (frame: WritingFrame) => void): () => void;
      };
      messageImages?: {
        copy(request: {
          centerId: string;
          principalId: string;
          createdAt: string;
          pictures: { mime: "image/png"; data: string }[];
        }): Promise<{ status: "copied"; count: number }>;
        save(request: {
          centerId: string;
          principalId: string;
          createdAt: string;
          pictures: { mime: "image/png"; data: string }[];
        }): Promise<{ status: "saved" | "cancelled"; count: number }>;
      };
      appearance?: {
        setMode(
          mode: "system" | "light" | "dark",
        ): Promise<DesktopAppearanceState>;
        onChange(callback: (state: DesktopAppearanceState) => void): () => void;
      };
      openExternal?(url: string): Promise<void>;
      openLocalFile?(path: string): Promise<{ action: "opened" | "revealed" }>;
      directories?: {
        choose(
          projectId: string,
          conversationId: string,
        ): Promise<
          | import("../../../packages/core/src/local-files.js").DirectoryGrant
          | null
        >;
      };
      files?: {
        choose(
          projectId: string,
          kind: "file" | "directory",
        ): Promise<
          | import("../../../packages/core/src/local-files.js").LocalFileView
          | null
        >;
        read(request: {
          projectId: string;
          grantId: string;
          path: string;
        }): Promise<
          import("../../../packages/core/src/local-files.js").LocalFileView
        >;
        revoke(request: { projectId: string; grantId: string }): Promise<void>;
      };
      capture: {
        select(options?: {
          hideWindow?: boolean;
        }): Promise<{ mime: "image/png"; data: string } | null>;
        cancel(): Promise<void>;
      };
      voice: {
        requestMicrophone(): Promise<boolean>;
        cancelMicrophone(): Promise<void>;
      };
      browser: {
        open(
          target: string | { projectId: string; url: string },
        ): Promise<BrowserView>;
        state(): Promise<BrowserView | null>;
        onState?(callback: (frame: BrowserStateFrame) => void): () => void;
        navigate(pageId: string, url: string): Promise<BrowserView>;
        control(
          pageId: string,
          action:
            | "grant"
            | "takeover"
            | "back"
            | "forward"
            | "reload"
            | "approve"
            | "reject",
        ): Promise<BrowserView>;
        visibility(pageId: string, visible: boolean): Promise<void>;
        onInput?(callback: () => void): () => void;
        onShortcut?(
          callback: (payload: {
            action: "focus-address" | "reload";
            pageId?: string;
          }) => void,
        ): () => void;
        onSelection?(
          callback: (
            selection: null | {
              text: string;
              title: string;
              url: string;
              projectId: string;
              pageId: string;
              epoch: string;
              point: { x: number; y: number };
              viewport: { width: number; height: number };
              anchor: import("../../../packages/core/src/text-quotes.js").TextQuote["anchor"];
            },
          ) => void,
        ): () => void;
        reveal?(
          pageId: string,
          request: {
            url: string;
            text: string;
            anchor?: import("../../../packages/core/src/text-quotes.js").TextQuote["anchor"];
          },
        ): Promise<{ found: boolean }>;
        close(pageId: string): Promise<void>;
      };
    };
  }
}
