import type { CommentDiscussionController } from "../../../../../packages/core/src/comment-discussion-controller.js";
import type {
  Artifact,
  Workspace,
} from "../../../../../packages/core/src/model.js";
import type { TextQuote } from "../../../../../packages/core/src/text-quotes.js";
import type { WorkspaceClient } from "../../client.js";
import type { InspectorPanelContribution } from "../../host/inspector-contributions.js";
import type { QuotePoint } from "../../text-quote-dom.js";
import { objectAnnotationItems, useObjectAnnotations, type ObjectAnnotationResult } from "./ObjectAnnotations.js";
import { UnifiedAnnotationsView } from "./UnifiedAnnotationsView.js";
import { t } from "../../i18n/index.js";

export const ANNOTATIONS_INSPECTOR_PANEL_ID = "annotations";

type RetainedProps = Pick<AnnotationsInspectorContributionInput, 'artifact' | 'revision' | 'client'> & {
  authorName: (id: string) => string;
};

// No current-conversation discussion controller or canvas jumps for a background document.
function RetainedAnnotations({ artifact, revision, client, authorName }: RetainedProps) {
  const { annotationResult } = useObjectAnnotations({ artifact, collaborationVisible: true, client });
  return <UnifiedAnnotationsView artifact={artifact} revision={revision} client={client}
    objectAnnotations={{ result: annotationResult, items: objectAnnotationItems(artifact, annotationResult), authorName }} />;
}

export function retainedAnnotationsContribution(props: RetainedProps): InspectorPanelContribution {
  return {
    ...getAnnotationsTab(),
    render: () => <RetainedAnnotations key={props.artifact.id} {...props} />,
  };
}

function getAnnotationsTab() {
  return {
    id: ANNOTATIONS_INSPECTOR_PANEL_ID,
    appId: 'core.objects',
    label: t("library.annotations.tabLabel"),
    icon: 'annotations',
    order: 10,
  } as const;
}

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
    ...getAnnotationsTab(),
    tooltip:
      unreadCount > 0
        ? t("library.annotations.tabTooltipUnread", { count: unreadCount })
        : t("library.annotations.tabLabel"),
    badgeCount: unreadCount,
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
