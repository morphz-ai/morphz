import type { CommentDiscussionController } from "../../../../../packages/core/src/comment-discussion-controller.js";
import type {
  Artifact,
  Workspace,
} from "../../../../../packages/core/src/model.js";
import type { TextQuote } from "../../../../../packages/core/src/text-quotes.js";
import type { WorkspaceClient } from "../../client.js";
import type { InspectorPanelContribution } from "../../host/inspector-contributions.js";
import type { QuotePoint } from "../../text-quote-dom.js";
import type { ObjectAnnotationResult } from "./ObjectAnnotations.js";
import { UnifiedAnnotationsView } from "./UnifiedAnnotationsView.js";

export const ANNOTATIONS_INSPECTOR_PANEL_ID = "annotations";

export type AnnotationsInspectorContributionInput = {
  artifact: Artifact;
  revision: number;
  client: WorkspaceClient;
  commentDiscussions?: {
    controller: CommentDiscussionController<TextQuote>;
    enabled: boolean;
    version: number;
    unread: ReadonlyMap<string, string>;
    openItem: (id: string, quote: TextQuote, anchorPoint?: QuotePoint) => void;
  };
  objectAnnotations: {
    result: ObjectAnnotationResult | null;
    items: Workspace["annotations"];
    authorName: (actantId: string) => string;
  };
  marksRefreshKey?: number;
  onJumpToMark?: (markId: string) => void;
  unreadCount?: number;
};

/** Adapts the unified object annotations panel into a standard right-inspector platform contribution. */
export function createAnnotationsInspectorContribution(
  input: AnnotationsInspectorContributionInput,
): InspectorPanelContribution {
  const unreadCount = input.unreadCount ?? 0;
  return {
    id: ANNOTATIONS_INSPECTOR_PANEL_ID,
    appId: "core.objects",
    label: "批注",
    tooltip:
      unreadCount > 0 ? `批注 · ${unreadCount} 条未读讨论` : "批注",
    icon: "annotations",
    badgeCount: unreadCount,
    order: 10,
    render: () => (
      <UnifiedAnnotationsView
        artifact={input.artifact}
        revision={input.revision}
        client={input.client}
        commentDiscussions={input.commentDiscussions}
        objectAnnotations={input.objectAnnotations}
        marksRefreshKey={input.marksRefreshKey}
        onJumpToMark={input.onJumpToMark}
      />
    ),
  };
}
