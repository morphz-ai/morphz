import { useEffect, useRef, useState } from "react";
import type { Workspace } from "../../../../../packages/core/src/model.js";
import type { WorkspaceClient } from "../../client.js";
import { actorName } from "../../client.js";
import { projectDisplayLabel } from "../../project-display-label.js";
import {
  buildTaskAssigneeOptions,
  isBuiltinMorphzAgent,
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
import { t, useLocale } from "../../i18n/index.js";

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
  useLocale();
  const defaultTitle = t("library.taskDialog.defaultTitle", {
    title: content.title,
  }).slice(0, 180);
  const project = state.projects.find((p) => p.id === content.projectId);
  const projectTitle =
    projectDisplayLabel(project) ?? t("library.taskDialog.currentSpace");
  const currentActantId =
    client.boot?.actantId ??
    state.actants.find((a) => a.kind === "human")?.id ??
    "";
  const agentActant = state.actants.find(
    (a) =>
      isBuiltinMorphzAgent(a.id) &&
      (!project || project.members.includes(a.principalId)),
  );
  const assigneeOptions = buildTaskAssigneeOptions({
    actants: state.actants,
    collaborators: client.collaborators,
    project,
    currentActantId,
  });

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
    setTitle(
      t("library.taskDialog.defaultTitle", { title: content.title }).slice(
        0,
        180,
      ),
    );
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
            assigneeId: assigneeId || null,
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
      onNotice(t("library.taskDialog.createdNotice", { title: cleanTitle }));
      onClose();
      if (openAfter) {
        onCreated(taskId);
      }
    } catch (e) {
      setError(
        e instanceof Error ? e.message : t("library.taskDialog.createFailed"),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      size="sm"
      initialFocus={titleRef}
      aria-label={t("library.taskDialog.title")}
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <DialogHeader>
        <DialogTitle>{t("library.taskDialog.title")}</DialogTitle>
        <DialogClose
          aria-label={t("library.taskDialog.closeAria")}
          onClick={onClose}
        />
      </DialogHeader>
      <DialogBody className="flex flex-col gap-3">
        <DialogDescription className="m-0 text-xs text-muted-foreground">
          {t("library.taskDialog.description", {
            project: projectTitle,
            title: content.title,
          })}
        </DialogDescription>
        <label className="field">
          <span>{t("library.taskDialog.fieldTitle")}</span>
          <Input
            ref={titleRef}
            aria-label={t("library.taskDialog.fieldTitleAria")}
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
          <span>{t("library.taskDialog.fieldDesc")}</span>
          <Textarea
            aria-label={t("library.taskDialog.fieldDescAria")}
            rows={3}
            disabled={busy || Boolean(createdTaskIdRef.current)}
            placeholder={t("library.taskDialog.fieldDescPlaceholder")}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </label>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="field">
            <span>{t("library.taskDialog.fieldAssignee")}</span>
            <Select
              aria-label={t("library.taskDialog.fieldAssigneeAria")}
              disabled={busy || Boolean(createdTaskIdRef.current)}
              value={assigneeId}
              onChange={(e) => setAssigneeId(e.target.value)}
            >
              <option value="">{t("library.common.unassigned")}</option>
              {assigneeOptions.members.map((a) => (
                <option key={a.id} value={a.id}>
                  {actorName(state, a.id)}
                </option>
              ))}
              {assigneeOptions.collaborators.length > 0 && (
                <optgroup label={t("library.common.collaborators")}>
                  {assigneeOptions.collaborators.map((a) => (
                    <option key={a.id} value={a.id} disabled={a.disabled}>
                      {a.name}
                    </option>
                  ))}
                </optgroup>
              )}
            </Select>
          </label>
          <label className="field">
            <span>{t("library.taskDialog.fieldDueDate")}</span>
            <Input
              type="date"
              aria-label={t("library.taskDialog.fieldDueDateAria")}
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
          {t("library.common.cancel")}
        </Button>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={busy || !title.trim() || !client.online}
          onClick={() => void submit(false)}
        >
          {t("library.taskDialog.createOnly")}
        </Button>
        <Button
          type="button"
          variant="primary"
          size="sm"
          disabled={busy || !title.trim() || !client.online}
          onClick={() => void submit(true)}
        >
          {busy
            ? t("library.taskDialog.creating")
            : t("library.taskDialog.createAndOpen")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
