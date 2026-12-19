import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import type {
  ApiConnectionSettings,
  ModelSettingsAction,
} from "../../../packages/core/src/model-settings.js";
import { Button, Checkbox, Input } from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";

const protocolNames = {
  "openai-responses": "OpenAI Responses",
  "openai-chat": "OpenAI Chat Completions",
  "anthropic-messages": "Anthropic Messages",
  "gemini-content": "Gemini",
};

export function ApiConnectionEditor({
  connection,
  label,
  busy,
  onSave,
  onReload,
}: {
  connection: ApiConnectionSettings;
  label: string;
  busy: boolean;
  onSave: (action: ModelSettingsAction) => Promise<boolean>;
  onReload: () => void;
}) {
  useLocale();
  const [baseUrl, setBaseUrl] = useState(connection.baseUrl);
  const [key, setKey] = useState("");
  const [endpointConfirmed, setEndpointConfirmed] = useState(false);
  const [keyConfirmed, setKeyConfirmed] = useState(false);
  useEffect(() => {
    setBaseUrl(connection.baseUrl);
  }, [connection.baseUrl]);
  const target = {
    accountId: connection.accountId,
    expectedVersion: connection.version,
  };
  return (
    <section
      className="model-connection-editor"
      aria-label={t("settings.apiConnection.ariaLabel", { label })}
    >
      <div className="model-settings-section-heading">
        <div>
          <strong>{label}</strong>
          <small className="muted">{protocolNames[connection.protocol]}</small>
        </div>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          className="secondary-action"
          disabled={busy}
          onClick={onReload}
        >
          <RefreshCw size={14} />
          {t("settings.apiConnection.reload")}
        </Button>
      </div>
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          if (
            busy ||
            (connection.endpointAccounts.length > 1 && !endpointConfirmed)
          )
            return;
          await onSave({ action: "api-endpoint", ...target, baseUrl });
        }}
      >
        <label
          htmlFor="edit-api-base-url"
          className="text-[12px] text-muted-foreground"
        >
          {t("settings.apiConnection.baseUrlLabel")}
        </label>
        <div className="model-connection-field">
          <Input
            id="edit-api-base-url"
            type="url"
            required
            className="flex-1 basis-[180px]"
            value={baseUrl}
            disabled={busy}
            maxLength={2048}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setBaseUrl(e.target.value)}
          />
          <Button
            type="submit"
            variant="secondary"
            className="secondary-action"
            disabled={
              busy ||
              !baseUrl.trim() ||
              baseUrl.trim().replace(/\/$/, "") === connection.baseUrl ||
              (connection.endpointAccounts.length > 1 && !endpointConfirmed)
            }
          >
            {t("settings.apiConnection.saveEndpoint")}
          </Button>
        </div>
        {baseUrl.trim().replace(/\/$/, "") !== connection.baseUrl && (
          <small className="muted">
            {t("settings.apiConnection.endpointWarning")}
          </small>
        )}
        {connection.endpointAccounts.length > 1 && (
          <label className="model-shared-confirm">
            <Checkbox
              checked={endpointConfirmed}
              disabled={busy}
              onChange={(e) => setEndpointConfirmed(e.target.checked)}
            />
            {t("settings.apiConnection.sharedEndpointConfirm", {
              accounts: connection.endpointAccounts.join(
                t("settings.listSeparator"),
              ),
            })}
          </label>
        )}
      </form>
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          if (
            busy ||
            !key.trim() ||
            !connection.keyEditable ||
            (connection.keyAccounts.length > 1 && !keyConfirmed)
          )
            return;
          if (await onSave({ action: "api-key", ...target, apiKey: key }))
            setKey("");
        }}
      >
        <label
          htmlFor="edit-api-key"
          className="text-[12px] text-muted-foreground"
        >
          API Key
        </label>
        <div className="model-connection-field">
          <Input
            id="edit-api-key"
            type="password"
            className="flex-1 basis-[180px]"
            value={key}
            disabled={busy || !connection.keyEditable}
            maxLength={16384}
            autoComplete="new-password"
            spellCheck={false}
            placeholder={t("settings.apiConnection.keyPlaceholder")}
            onChange={(e) => setKey(e.target.value)}
          />
          <Button
            type="submit"
            variant="secondary"
            className="secondary-action"
            disabled={
              busy ||
              !key.trim() ||
              !connection.keyEditable ||
              (connection.keyAccounts.length > 1 && !keyConfirmed)
            }
          >
            {t("settings.apiConnection.updateKey")}
          </Button>
        </div>
        {connection.keyUnavailableReason && (
          <small className="muted">{connection.keyUnavailableReason}</small>
        )}
        {connection.keyAccounts.length > 1 && (
          <label className="model-shared-confirm">
            <Checkbox
              checked={keyConfirmed}
              disabled={busy}
              onChange={(e) => setKeyConfirmed(e.target.checked)}
            />
            {t("settings.apiConnection.sharedKeyConfirm", {
              accounts: connection.keyAccounts.join(t("settings.listSeparator")),
            })}
          </label>
        )}
      </form>
      <small className="muted">
        {t("settings.apiConnection.footerNote")}
      </small>
    </section>
  );
}
