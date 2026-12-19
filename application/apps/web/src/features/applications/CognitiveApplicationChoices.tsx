import { useId, useRef } from "react";
import { Check } from "lucide-react";
import {
  sameCognitiveAppApplicationTarget,
  type CognitiveAppApplicationTarget,
} from "../../../../../packages/core/src/cognitive-app-application-target.js";
import {
  cognitiveApplicationTargets,
  cognitiveAvailabilityReason,
  type CognitiveApplicationEntry,
} from "../../application-presentation.js";
import { ApplicationImage } from "../../ApplicationIcon.js";
import {
  Button,
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../components/ui/index.js";
import { t, useLocale } from "../../i18n/index.js";

/** The same explicit option content is used by Workbench, Launcher/Dock and
 * input association. It selects no first/default connection and performs no IO. */
export function CognitiveApplicationChoices({
  entries,
  current,
  disabledReason,
  purpose = "input",
  onChoose,
}: {
  entries: readonly CognitiveApplicationEntry[];
  current?: CognitiveAppApplicationTarget;
  disabledReason?: string;
  purpose?: "input" | "view";
  onChoose(target: CognitiveAppApplicationTarget): void;
}) {
  useLocale();
  return (
    <div className="cognitive-application-choices">
      <p className="cognitive-application-choices-help">
        {purpose === "view"
          ? t("applications.choices.helpView")
          : t("applications.choices.helpInput")}
      </p>
      {disabledReason && (
        <p role="status" className="text-xs text-muted-foreground">
          {disabledReason}
        </p>
      )}
      {entries.length === 0 && (
        <p role="status" className="text-xs text-muted-foreground">
          {t("applications.choices.empty")}
        </p>
      )}
      {entries.map((entry) => {
        const targets = cognitiveApplicationTargets(entry);
        const reason = disabledReason || cognitiveAvailabilityReason(entry);
        return (
          <section
            key={entry.key}
            aria-label={`${entry.metadata.title} ${entry.metadata.version}`}
          >
            <header>
              <span className="cognitive-application-choices-image">
                <ApplicationImage app={entry.metadata} />
              </span>
              <div>
                <h3>
                  {entry.metadata.title} <small>{entry.metadata.version}</small>
                </h3>
                <p>
                  {entry.gui === "absent"
                    ? t("applications.choices.guiAbsent")
                    : entry.gui === "available"
                      ? t("applications.choices.guiAvailable")
                      : t("applications.choices.guiUnavailable")}
                </p>
              </div>
            </header>
            {reason && (
              <p className="cognitive-application-choices-unavailable">
                {reason}
              </p>
            )}
            <ul>
              {entry.connections.map((connection) => {
                const target = targets.find(
                  (candidate) =>
                    candidate.connectionId === connection.connectionId,
                );
                const selected =
                  !!target &&
                  sameCognitiveAppApplicationTarget(current, target);
                return (
                  <li key={connection.connectionId}>
                    <Button
                      unstyled
                      type="button"
                      aria-label={t("applications.choices.connectionAria", {
                        action:
                          purpose === "view"
                            ? t("applications.choices.actionOpen")
                            : t("applications.choices.actionUse"),
                        title: entry.metadata.title,
                        version: entry.metadata.version,
                        connectionId: connection.connectionId,
                      })}
                      aria-pressed={selected}
                      disabled={!!reason || !target}
                      title={
                        reason ||
                        (connection.state === "active"
                          ? purpose === "view"
                            ? t("applications.choices.titleViewActive")
                            : t("applications.choices.titleInputActive")
                          : t("applications.choices.titleConnectionUnavailable"))
                      }
                      onClick={() => {
                        if (target && !reason) onChoose(target);
                      }}
                    >
                      <span>
                        <strong>{connection.dataAuthorityId}</strong>
                        <small>{connection.serviceId}</small>
                        <small>
                          {t("applications.choices.connectionLabel", {
                            connectionId: connection.connectionId,
                          })}
                          {connection.state === "active"
                            ? t("applications.choices.stateActiveSuffix")
                            : connection.state === "disabled"
                              ? t("applications.choices.stateDisabledSuffix")
                              : t("applications.choices.stateUnavailableSuffix")}
                        </small>
                      </span>
                      {selected && <Check aria-hidden="true" />}
                    </Button>
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

/** The actual App owns the captured identity/context and latest draft writer.
 * This temporary shared modal is presentation only, not a second selection store. */
export function CognitiveApplicationPicker({
  entries,
  current,
  disabledReason,
  purpose = "input",
  onChoose,
  onClear,
  onClose,
}: {
  entries: readonly CognitiveApplicationEntry[];
  current?: CognitiveAppApplicationTarget;
  disabledReason?: string;
  purpose?: "input" | "view";
  onChoose(target: CognitiveAppApplicationTarget): void;
  onClear?(): void;
  onClose(): void;
}) {
  useLocale();
  const id = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  return (
    <Dialog
      className="cognitive-application-picker"
      aria-labelledby={id}
      lightDismiss
      initialFocus={heading}
      onClose={onClose}
      size="md"
    >
      <DialogHeader>
        <DialogTitle id={id} ref={heading} tabIndex={-1}>
          {purpose === "view"
            ? t("applications.choices.pickerTitleView")
            : t("applications.choices.pickerTitleInput")}
        </DialogTitle>
        <DialogClose
          aria-label={t("applications.choices.pickerCloseAria")}
          onClick={onClose}
        />
      </DialogHeader>
      <div className="cognitive-application-picker-body">
        <CognitiveApplicationChoices
          entries={entries}
          current={current}
          disabledReason={disabledReason}
          purpose={purpose}
          onChoose={onChoose}
        />
      </div>
      {purpose === "input" && current && onClear && (
        <DialogFooter className="cognitive-application-picker-footer">
          <Button variant="secondary" onClick={onClear}>
            {t("applications.choices.clearSelection")}
          </Button>
        </DialogFooter>
      )}
    </Dialog>
  );
}
