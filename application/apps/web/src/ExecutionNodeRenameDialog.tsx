import { useId, useRef, useState } from "react";
import { browserNicknameLimit } from "../../../packages/browser-edge/src/presentation.js";
import {
  Button,
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
} from "./components/ui/index.js";

export function ExecutionNodeRenameDialog({
  defaultName,
  initialName,
  save,
  close,
}: {
  defaultName: string;
  initialName: string;
  save(value: string): Promise<void>;
  close(): void;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(initialName);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  return (
    <Dialog
      size="sm"
      aria-labelledby={`${id}-title`}
      initialFocus={input}
      busy={saving}
      onClose={close}
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={async (event) => {
          event.preventDefault();
          if (saving) return;
          setSaving(true);
          setError("");
          try {
            await save(value.trim());
            close();
          } catch (error) {
            setError(
              error instanceof Error
                ? error.message
                : "未能保存浏览器名称，请重试。",
            );
          } finally {
            setSaving(false);
          }
        }}
      >
        <DialogHeader>
          <DialogTitle id={`${id}-title`}>重命名执行节点</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <DialogDescription id={`${id}-help`}>
            清空可恢复默认名称。
          </DialogDescription>
          <Input
            ref={input}
            aria-label="节点名称"
            aria-describedby={`${id}-help`}
            maxLength={browserNicknameLimit}
            placeholder={defaultName}
            value={value}
            onChange={(event) => setValue(event.currentTarget.value)}
            autoComplete="off"
            disabled={saving}
          />
          {error && (
            <div role="alert" className="form-error">
              {error}
            </div>
          )}
        </DialogBody>
        <DialogFooter>
          <Button
            type="button"
            variant="secondary"
            disabled={saving}
            onClick={close}
          >
            取消
          </Button>
          <Button
            type="submit"
            variant="primary"
            className="primary"
            disabled={saving}
          >
            {saving ? "保存中…" : "保存"}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
