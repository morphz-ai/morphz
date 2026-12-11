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

export function BrowserNicknameDialog({
  name,
  nickname,
  save,
  close,
}: {
  name: string;
  nickname: string;
  save(value: string): Promise<void>;
  close(): void;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(nickname);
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
            await save(value);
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
          <DialogTitle id={`${id}-title`}>给当前浏览器命名</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <DialogDescription id={`${id}-help`}>
            名称会显示在执行节点列表。留空恢复为 {name}。
          </DialogDescription>
          <Input
            ref={input}
            aria-label="浏览器名称"
            aria-describedby={`${id}-help`}
            maxLength={browserNicknameLimit}
            placeholder="例如：书房 Mac"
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
          <Button type="submit" variant="primary" className="primary" disabled={saving}>
            {saving ? "保存中…" : "保存"}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
