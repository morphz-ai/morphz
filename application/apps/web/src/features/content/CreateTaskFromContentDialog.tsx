import { useEffect, useRef, useState } from "react";
import type { Workspace } from "../../../../../packages/core/src/model.js";
import type { WorkspaceClient } from "../../client.js";
import { actorName } from "../../client.js";
import { projectDisplayLabel } from "../../project-display-label.js";
import {
  isBuiltinMorphzAgent,
  isCollaboratorActantId,
  isCollaboratorAssignableToProject,
} from "../../collaborators/collaborator-helpers.js";
import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  FieldError,
  Input,
  Select,
  Textarea,
} from "../../components/ui/index.js";

/** Create a task anchored in the content item's project and link it via work_relations ('uses'). */
export function CreateTaskFromContentDialog({
  open,
  content,
  state,
  client,
  onClose,
  onCreated,
  onNotice,
}: {
  open: boolean;
  content: { id: string; title: string; projectId: string; kind: string };
  state: Workspace;
  client: WorkspaceClient;
  onClose(): void;
  onCreated(taskId: string): void;
  onNotice(text: string): void;
}) {
  const defaultTitle = `跟进：${content.title}`.slice(0, 180);
  const project = state.projects.find((p) => p.id === content.projectId);
  const projectTitle = projectDisplayLabel(project) ?? "当前空间";
  const currentActantId =
    client.boot?.actantId ??
    state.actants.find((a) => a.kind === "human")?.id ??
    "";
  const agentActant = state.actants.find(
    (a) =>
      isBuiltinMorphzAgent(a.id) &&
      (!project || project.members.includes(a.principalId)),
  );
  const assignableCollaboratorPrincipals = new Set(
    client.collaborators
      .filter((c) => isCollaboratorAssignableToProject(c, project))
      .map((c) => c.principalId),
  );
  const assigneeOptions = state.actants.filter(
    (a) =>
      a.id === currentActantId ||
      assignableCollaboratorPrincipals.has(a.principalId) ||
      (a.kind === "agent" &&
        (!project || project.members.includes(a.principalId))) ||
      (a.kind === "human" &&
        (!project || project.members.includes(a.principalId))),
  );

  const [title, setTitle] = useState(defaultTitle);
  const [description, setDescription] = useState("");
  const [assigneeId, setAssigneeId] = useState(
    agentActant?.id || currentActantId,
  );
  const [dueDate, setDueDate] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const createdTaskIdRef = useRef<string | null>(null);
  const titleRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setTitle(`跟进：${content.title}`.slice(0, 180));
    setDescription("");
    setAssigneeId(agentActant?.id || currentActantId);
    setDueDate("");
    setError("");
    setBusy(false);
    createdTaskIdRef.current = null;
  }, [open, content.id, content.title, agentActant?.id, currentActantId]);

  async function submit(openAfter: boolean) {
    const cleanTitle = title.trim();
    if (!cleanTitle || busy || !client.online) return;
    setBusy(true);
    setError("");
    try {
      let taskId = createdTaskIdRef.current;
      if (!taskId) {
        const receipt = await client.execute({
          type: "create-artifact",
          projectId: content.projectId,
          title: cleanTitle,
          content: {
            kind: "task",
            description: description.trim(),
            assigneeId: assigneeId || currentActantId,
            model: null,
            reasoningEffort: null,
            priority: "normal",
            assignment: "proposed",
            execution: "planned",
            delivery: "none",
            dueDate: dueDate || null,
            scheduledFor: null,
            snoozeUntil: null,
            notBefore: null,
            everySeconds: null,
            runRequested: 0,
            dependsOnIds: [],
            watchSourceIds: [],
            resultIds: [],
          },
        });
        taskId = receipt.entityId;
        createdTaskIdRef.current = taskId;
      }
      await client.execute({
        type: "link-artifacts",
        fromId: taskId,
        toId: content.id,
        relation: "uses",
      });
      onNotice(`已创建关联事项：${cleanTitle}`);
      onClose();
      if (openAfter) {
        onCreated(taskId);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "创建关联事项失败。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      size="sm"
      initialFocus={titleRef}
      aria-label="基于此资料新建事项"
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <DialogHeader>
        <DialogTitle>基于此资料新建事项</DialogTitle>
        <DialogClose aria-label="关闭新建事项弹窗" onClick={onClose} />
      </DialogHeader>
      <DialogBody className="flex flex-col gap-3">
        <DialogDescription className="m-0 text-xs text-muted-foreground">
          将在「{projectTitle}」中创建事项并自动关联资料「{content.title}」。
        </DialogDescription>
        <label className="field">
          <span>事项标题</span>
          <Input
            ref={titleRef}
            aria-label="关联事项标题"
            maxLength={180}
            disabled={busy || Boolean(createdTaskIdRef.current)}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => {
              if (
                e.key === "Enter" &&
                !e.nativeEvent.isComposing &&
                e.keyCode !== 229
              ) {
                e.preventDefault();
                void submit(true);
              }
            }}
          />
        </label>
        <label className="field">
          <span>事项说明</span>
          <Textarea
            aria-label="关联事项说明"
            rows={3}
            disabled={busy || Boolean(createdTaskIdRef.current)}
            placeholder="补充目标、交付要求或要核对的问题…"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </label>
        <div className="grid grid-cols-2 gap-3">
          <label className="field">
            <span>负责人</span>
            <Select
              aria-label="关联事项负责人"
              disabled={busy || Boolean(createdTaskIdRef.current)}
              value={assigneeId}
              onChange={(e) => setAssigneeId(e.target.value)}
            >
              {assigneeOptions
                .filter((a) => !isCollaboratorActantId(a.id))
                .map((a) => (
                  <option key={a.id} value={a.id}>
                    {actorName(state, a.id)}
                  </option>
                ))}
              {assigneeOptions.some((a) => isCollaboratorActantId(a.id)) && (
                <optgroup label="协作伙伴">
                  {assigneeOptions
                    .filter((a) => isCollaboratorActantId(a.id))
                    .map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))}
                </optgroup>
              )}
            </Select>
          </label>
          <label className="field">
            <span>截止日期</span>
            <Input
              type="date"
              aria-label="关联事项截止日期"
              disabled={busy || Boolean(createdTaskIdRef.current)}
              value={dueDate}
              onChange={(e) => setDueDate(e.target.value)}
            />
          </label>
        </div>
        {error && <FieldError>{error}</FieldError>}
      </DialogBody>
      <DialogFooter>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={busy}
          onClick={onClose}
        >
          取消
        </Button>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={busy || !title.trim() || !client.online}
          onClick={() => void submit(false)}
        >
          仅创建
        </Button>
        <Button
          type="button"
          variant="primary"
          size="sm"
          disabled={busy || !title.trim() || !client.online}
          onClick={() => void submit(true)}
        >
          {busy ? "创建中…" : "创建并打开"}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
