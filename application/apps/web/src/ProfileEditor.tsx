import {
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import { Camera, ChevronRight } from "lucide-react";
import {
  defaultAgentProfile,
  defaultHumanProfile,
  profileCustomStyleEnabled,
  avatarMaximumBytes,
  profileHasConfiguredFields,
  type AgentProfileData,
  type HumanProfileData,
  type ProfileSubject,
} from "../../../packages/core/src/profile.js";
import { ProfileAvatar, type ProfileAvatarState } from "./ProfileAvatar.js";
import { HumanAvatar } from "./HumanAvatar.js";
import type { ProfileController } from "./useProfile.js";
import { PersistentDetails } from "./PersistentDetails.js";
import { RequestError } from "./application-transport.js";
import {
  Button,
  Checkbox,
  Input,
  Radio,
  Slider,
  Switch,
  Textarea,
} from "./components/ui/index.js";
import { t, translate, useLocale } from "./i18n/index.js";
import { SettingsRow } from "./features/settings/SettingsPrimitives.js";

function getTraits() {
  return [
    {
      key: "humor" as const,
      label: t("settings.profile.trait.humor.label"),
      low: t("settings.profile.trait.humor.low"),
      high: t("settings.profile.trait.humor.high"),
      values: [
        t("settings.profile.trait.humor.0"),
        t("settings.profile.trait.humor.1"),
        t("settings.profile.trait.humor.2"),
        t("settings.profile.trait.humor.3"),
        t("settings.profile.trait.humor.4"),
        t("settings.profile.trait.humor.5"),
      ],
    },
    {
      key: "rigor" as const,
      label: t("settings.profile.trait.rigor.label"),
      low: t("settings.profile.trait.rigor.low"),
      high: t("settings.profile.trait.rigor.high"),
      values: [
        t("settings.profile.trait.rigor.0"),
        t("settings.profile.trait.rigor.1"),
        t("settings.profile.trait.rigor.2"),
        t("settings.profile.trait.rigor.3"),
        t("settings.profile.trait.rigor.4"),
        t("settings.profile.trait.rigor.5"),
      ],
    },
    {
      key: "warmth" as const,
      label: t("settings.profile.trait.warmth.label"),
      low: t("settings.profile.trait.warmth.low"),
      high: t("settings.profile.trait.warmth.high"),
      values: [
        t("settings.profile.trait.warmth.0"),
        t("settings.profile.trait.warmth.1"),
        t("settings.profile.trait.warmth.2"),
        t("settings.profile.trait.warmth.3"),
        t("settings.profile.trait.warmth.4"),
        t("settings.profile.trait.warmth.5"),
      ],
    },
    {
      key: "verbosity" as const,
      label: t("settings.profile.trait.verbosity.label"),
      low: t("settings.profile.trait.verbosity.low"),
      high: t("settings.profile.trait.verbosity.high"),
      values: [
        t("settings.profile.trait.verbosity.0"),
        t("settings.profile.trait.verbosity.1"),
        t("settings.profile.trait.verbosity.2"),
        t("settings.profile.trait.verbosity.3"),
        t("settings.profile.trait.verbosity.4"),
        t("settings.profile.trait.verbosity.5"),
      ],
    },
  ] as const;
}

function getStyles() {
  return [
    { value: "natural" as const, label: t("settings.profile.style.natural") },
    { value: "concise" as const, label: t("settings.profile.style.concise") },
    {
      value: "thoughtful" as const,
      label: t("settings.profile.style.thoughtful"),
    },
    { value: "direct" as const, label: t("settings.profile.style.direct") },
  ] as const;
}

export function ProfileEditor({
  profile,
  subject,
  state = "idle",
  stateLabel,
  allowMotion = true,
  variant = "sidebar",
  onBusy,
}: {
  profile: ProfileController;
  subject: ProfileSubject;
  state?: ProfileAvatarState;
  stateLabel?: string;
  allowMotion?: boolean;
  variant?: "sidebar" | "settings";
  onBusy?: (busy: boolean) => void;
}) {
  useLocale();
  const traits = getTraits();
  const styles = getStyles();
  const actual = profile.snapshot?.[subject];
  const auto = profile.autosave[subject];
  const data: AgentProfileData | HumanProfileData =
    auto.data ??
    actual?.data ??
    (subject === "agent" ? defaultAgentProfile : defaultHumanProfile);
  const enabled = auto.enabled ?? actual?.enabled ?? false;
  const textIntent = useRef({ data, enabled });
  textIntent.current = { data, enabled };
  const [avatarBusy, setBusy] = useState(false);
  const [avatarError, setError] = useState("");
  const [avatarConflict, setConflict] = useState<"avatar">();
  const [editingName, setEditingName] = useState(false);
  const [editingAddress, setEditingAddress] = useState(false);
  const [compositionValues, setCompositionValues] = useState<
    Partial<Record<"name" | "preferredAddress", string>>
  >({});
  const activeTextEdit = useRef(new Set<"name" | "preferredAddress">());
  const editEpoch = useRef(0);
  const composingText = useRef(new Set<"name" | "preferredAddress">());
  const blurredComposition = useRef(new Set<"name" | "preferredAddress">());
  const busy = avatarBusy || auto.saving;
  const conflict = avatarConflict || auto.conflict;
  const error = avatarError || auto.error;
  const activateText = profile.textActivation[subject];
  // Like the save queue, an intermediate empty name retains the last
  // confirmed name; only explicitly ending an empty edit clears it.
  const hasConfiguration = (next: AgentProfileData | HumanProfileData) =>
    profileHasConfiguredFields({
      ...next,
      name:
        next.name === null
          ? null
          : next.name.trim() || actual?.data.name || null,
    });
  const configured = hasConfiguration(data);
  // Retained choices with enabled=false are an explicit opt-out, not a
  // request to activate the whole Profile when another field is selected.
  const canActivate = () =>
    textIntent.current.enabled ||
    (!hasConfiguration(textIntent.current.data) &&
      (subject === "human" || actual?.revision === 0));
  const Heading = subject === "agent" ? "h3" : "h2";
  const headingText =
    subject === "agent"
      ? t("settings.profile.heading.agent")
      : t("settings.profile.heading.human");
  const avatarPending = useRef<
    | {
        file: File;
        commandId: string;
        expectedRevision: number;
      }
    | undefined
  >(undefined);
  const clearPending = useRef<
    { commandId: string; expectedRevision: number } | undefined
  >(undefined);
  const fileInput = useRef<HTMLInputElement>(null);
  const id = useId();
  // An in-flight save must not interrupt typing or a slider gesture. Avatar
  // writes still have their independent, versioned permission boundary.
  const editable =
    !!actual?.available && actual.editable && !avatarBusy && !conflict;
  const urls = profile.media[subject];
  const avatar = actual?.avatar;
  const animated = (avatar?.media?.frames ?? 1) > 1;
  useEffect(() => {
    onBusy?.(busy);
    return () => onBusy?.(false);
  }, [busy, onBusy]);
  const change = (
    update:
      | AgentProfileData
      | HumanProfileData
      | ((
          current: AgentProfileData | HumanProfileData,
        ) => AgentProfileData | HumanProfileData),
    nextEnabled = textIntent.current.enabled,
    delay = 0,
    allowEmpty = false,
  ) => {
    setError("");
    const next =
      typeof update === "function" ? update(textIntent.current.data) : update;
    const configured = hasConfiguration(next);
    const effectiveEnabled =
      subject === "agent" || configured || allowEmpty ? nextEnabled : false;
    textIntent.current = { data: next, enabled: effectiveEnabled };
    profile.edit(subject, next, effectiveEnabled, delay);
  };
  const textChange = (
    field: "name" | "preferredAddress" | "customStyle",
    value: string,
  ) => {
    if (field !== "customStyle" && !activeTextEdit.current.has(field)) return;
    if (field !== "customStyle" && composingText.current.has(field)) {
      // Provisional IME text is an editing draft, not consent to persist a
      // temporary empty name/address or partial composition.
      setCompositionValues((current) => ({ ...current, [field]: value }));
      return;
    }
    const firstValue =
      !!value.trim() &&
      canActivate() &&
      (activateText.has(field) || !hasConfiguration(textIntent.current.data));
    if (value.trim()) activateText.delete(field);
    change(
      (current) => ({ ...current, [field]: value }),
      firstValue ? true : textIntent.current.enabled,
      450,
      true,
    );
  };
  const flushText = () => void profile.flush(subject).catch(() => {});
  const selectCustomStyle = (checked: boolean) => {
    if (checked && canActivate()) activateText.add("customStyle");
    else activateText.delete("customStyle");
    // A field's use and its retained authoring text are separate. The Host
    // atomically persists this choice with the effective ROM projection.
    const agent = textIntent.current.data as AgentProfileData;
    const next = {
      ...agent,
      customStyle: agent.customStyle ?? (checked ? "" : null),
      customStyleEnabled: checked,
    };
    change(
      next,
      checked && hasConfiguration(next)
        ? canActivate()
        : textIntent.current.enabled,
      0,
      checked && textIntent.current.enabled,
    );
    if (checked)
      requestAnimationFrame(() =>
        document.getElementById(`${id}-customStyle`)?.focus(),
      );
  };
  const openText = (field: "name" | "preferredAddress") => {
    // Opening a personal detail is presentation only: a fallback name must
    // never turn into a configured field or an instruction to the model.
    activeTextEdit.current.add(field);
    const epoch = ++editEpoch.current;
    if (field === "name") setEditingName(true);
    else setEditingAddress(true);
    requestAnimationFrame(() => {
      if (editEpoch.current === epoch && activeTextEdit.current.has(field))
        document.getElementById(`${id}-${field}`)?.focus();
    });
  };
  const clearCompositionValue = (field: "name" | "preferredAddress") => {
    setCompositionValues((current) => {
      if (!(field in current)) return current;
      const next = { ...current };
      delete next[field];
      return next;
    });
  };
  const finishText = (
    field: "name" | "preferredAddress",
    value: string,
    { unsetBlank = false, restoreFocus = true } = {},
  ) => {
    // Closing a focused editor can itself dispatch blur and an IME's final
    // change. Mark it closed synchronously, before React hides the input.
    if (!activeTextEdit.current.delete(field)) return;
    const epoch = ++editEpoch.current;
    composingText.current.delete(field);
    blurredComposition.current.delete(field);
    clearCompositionValue(field);
    if (unsetBlank && !value.trim()) {
      activateText.delete(field);
      change((current) => ({ ...current, [field]: null }));
    }
    flushText();
    if (field === "name") setEditingName(false);
    else setEditingAddress(false);
    // Pointer/Tab departure belongs to the next control, not this editor.
    if (restoreFocus) {
      const trigger = document.getElementById(`${id}-${field}-edit`);
      const input = document.getElementById(`${id}-${field}`);
      requestAnimationFrame(() => {
        if (
          editEpoch.current === epoch &&
          trigger?.isConnected &&
          [document.body, input, trigger].includes(
            document.activeElement as HTMLElement,
          )
        )
          trigger.focus();
      });
    }
  };
  const blurText = (field: "name" | "preferredAddress", value: string) => {
    if (!activeTextEdit.current.has(field)) return;
    if (composingText.current.has(field)) {
      blurredComposition.current.add(field);
      return;
    }
    finishText(field, value, { unsetBlank: true, restoreFocus: false });
  };
  const endComposition = (
    field: "name" | "preferredAddress",
    value: string,
  ) => {
    if (!activeTextEdit.current.has(field)) return;
    composingText.current.delete(field);
    clearCompositionValue(field);
    // The final composition text must reach the existing queue before an
    // earlier focus departure flushes it. Never clear a provisional IME value.
    textChange(field, value);
    if (blurredComposition.current.delete(field))
      finishText(field, value, { unsetBlank: true, restoreFocus: false });
  };
  const textKey = (
    e: KeyboardEvent<HTMLInputElement>,
    field: "name" | "preferredAddress",
  ) => {
    if (!activeTextEdit.current.has(field)) return;
    if (e.key === "Escape") {
      // A native dialog's cancel is a default action, not event bubbling.
      // Composition may consume Escape without dismissing personal details.
      e.preventDefault();
      e.stopPropagation();
    }
    if (
      (e.key === "Enter" || e.key === "Escape") &&
      !e.nativeEvent.isComposing &&
      !composingText.current.has(field)
    ) {
      e.preventDefault();
      // Escape ends editing; it does not pretend to undo a durable autosave.
      // Drafts and unknown/error receipts remain owned by the scoped queue.
      finishText(field, e.currentTarget.value, {
        unsetBlank: e.key === "Enter",
      });
    }
  };
  async function upload(file?: File) {
    clearPending.current = undefined;
    if (file)
      avatarPending.current = {
        file,
        commandId: crypto.randomUUID(),
        expectedRevision: avatar?.revision ?? 0,
      };
    const request = avatarPending.current;
    if (!request) return;
    setBusy(true);
    setError("");
    try {
      if (request.file.size > avatarMaximumBytes)
        throw new Error(t("settings.profile.error.avatarTooLarge"));
      await profile.setAvatar(
        subject,
        request.file,
        request.commandId,
        request.expectedRevision,
      );
      avatarPending.current = undefined;
    } catch (e) {
      if (
        e instanceof RequestError &&
        e.status === 409 &&
        e.code === "conflict"
      )
        setConflict("avatar");
      setError(
        e instanceof Error
          ? e.message
          : t("settings.profile.error.uploadFailed"),
      );
    } finally {
      setBusy(false);
      if (fileInput.current) fileInput.current.value = "";
    }
  }
  async function clearAvatar() {
    if (!avatar) return;
    clearPending.current ??= {
      commandId: crypto.randomUUID(),
      expectedRevision: avatar.revision,
    };
    setBusy(true);
    setError("");
    try {
      await profile.clearAvatar(
        subject,
        clearPending.current.commandId,
        clearPending.current.expectedRevision,
      );
      clearPending.current = undefined;
    } catch (e) {
      if (
        e instanceof RequestError &&
        e.status === 409 &&
        e.code === "conflict"
      )
        setConflict("avatar");
      setError(
        e instanceof Error
          ? e.message
          : t("settings.profile.error.removeFailed"),
      );
    } finally {
      setBusy(false);
    }
  }
  async function resolveConflict(keepChanges: boolean) {
    if (!avatarConflict) {
      await profile
        .resolveConflict(subject, keepChanges ? "overwrite" : "reload")
        .catch(() => {});
      return;
    }
    setBusy(true);
    try {
      const latest = await profile.refresh();
      if (!latest)
        throw new Error(t("settings.profile.error.readUnavailable"));
      {
        const fresh = latest[subject].avatar;
        if (keepChanges && avatarPending.current)
          avatarPending.current = {
            ...avatarPending.current,
            commandId: crypto.randomUUID(),
            expectedRevision: fresh.revision,
          };
        else avatarPending.current = undefined;
        if (keepChanges && clearPending.current && fresh.media)
          clearPending.current = {
            commandId: crypto.randomUUID(),
            expectedRevision: fresh.revision,
          };
        else clearPending.current = undefined;
        // Adopting the latest baseline is an explicit choice, not a write.
        // The retained upload/removal still requires its own retry click.
        setError(
          avatarPending.current || clearPending.current
            ? t("settings.profile.notice.avatarReloaded")
            : "",
        );
      }
      setConflict(undefined);
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : t("settings.profile.error.readFailed"),
      );
    } finally {
      setBusy(false);
    }
  }
  const agent = subject === "agent" ? (data as AgentProfileData) : undefined;
  const human = subject === "human" ? (data as HumanProfileData) : undefined;
  const displayName =
    actual?.data.name ||
    (subject === "agent" ? "Morphz" : t("settings.profile.defaultHumanName"));
  const confirmedAgent =
    subject === "agent"
      ? (actual?.data as AgentProfileData | undefined)
      : undefined;
  const expression =
    confirmedAgent && actual?.enabled
      ? [
          ...traits.flatMap((trait) => {
            const level = confirmedAgent.traits[trait.key];
            return level === null ? [] : [trait.values[level]];
          }),
          ...styles
            .filter((style) => style.value === confirmedAgent.speechStyle)
            .map((style) => style.label),
          ...(profileCustomStyleEnabled(confirmedAgent) &&
          confirmedAgent.customStyle
            ? [confirmedAgent.customStyle]
            : []),
        ]
      : [];
  const expressionText = expression.join(" · ");
  const confirmedAddress =
    subject === "human"
      ? (actual?.data as HumanProfileData | undefined)?.preferredAddress
      : null;
  const usageLabel =
    subject === "agent"
      ? t("settings.profile.usage.agent")
      : t("settings.profile.usage.human");
  const usageDesc =
    subject === "agent"
      ? t("settings.profile.usage.agentDesc")
      : t("settings.profile.usage.humanDesc");
  const isSettingsVariant = variant === "settings";
  const usageToggle = isSettingsVariant ? null : (
    <label
      className="personality-master"
      title={
        subject === "agent"
          ? t("settings.profile.usage.agentTitle")
          : t("settings.profile.usage.humanTitle")
      }
    >
      <span className="profile-visually-hidden">{usageLabel}</span>
      <Checkbox
        unstyled
        aria-label={usageLabel}
        checked={subject === "agent" ? enabled : configured && enabled}
        disabled={!editable || (subject === "human" && !configured)}
        onChange={(e) => {
          activateText.clear();
          change((current) => current, e.target.checked);
        }}
      />
    </label>
  );
  const usageRow = isSettingsVariant ? (
    <SettingsRow
      as="label"
      className="personality-usage-row"
      label={usageLabel}
      description={usageDesc}
      control={
        <Switch
          aria-label={usageLabel}
          checked={subject === "agent" ? enabled : configured && enabled}
          disabled={!editable || (subject === "human" && !configured)}
          onChange={(e) => {
            activateText.clear();
            change((current) => current, e.target.checked);
          }}
        />
      }
    />
  ) : null;
  if (profile.accessDenied)
    return (
      <section
        className="personality-profile"
        aria-label={
          subject === "agent"
            ? t("settings.profile.aria.agent")
            : t("settings.profile.aria.human")
        }
      >
        {human && (
          <div className="personality-heading">
            <Heading>{headingText}</Heading>
          </div>
        )}
        <div className="personality-read-error" role="status">
          {(profile.error ===
          translate("zh-CN", "settings.profile.error.serviceUnavailable")
            ? t("settings.profile.error.serviceUnavailable")
            : profile.error) || t("settings.profile.accessRevoked")}
          <Button
            variant="secondary"
            size="sm"
            disabled={profile.loading}
            onClick={() => void profile.refresh().catch(() => {})}
          >
            {t("settings.profile.retry")}
          </Button>
        </div>
      </section>
    );
  return (
    <section
      className={`personality-profile${isSettingsVariant ? " is-settings-card" : ""}`}
      aria-label={
        subject === "agent"
          ? t("settings.profile.aria.agent")
          : t("settings.profile.aria.human")
      }
      aria-busy={busy}
      data-profile-use={subject === "agent" ? enabled : configured && enabled}
    >
      {human && !isSettingsVariant && (
        <div className="personality-heading">
          <Heading>{headingText}</Heading>
          {usageToggle}
        </div>
      )}
      <div className="personality-identity">
        <div className="personality-portrait">
          {subject === "agent" ? (
            <ProfileAvatar
              name={displayName}
              label={stateLabel}
              state={state}
              src={urls?.original}
              posterSrc={urls?.poster}
              animated={animated}
              allowMotion={allowMotion}
              size={64}
            />
          ) : (
            <HumanAvatar
              name={displayName}
              src={urls?.original}
              posterSrc={urls?.poster}
              animated={animated}
              allowMotion={allowMotion}
              size={64}
            />
          )}
          <Button
            unstyled
            className="personality-camera"
            type="button"
            aria-label={
              subject === "agent"
                ? t("settings.profile.uploadAvatar.agent")
                : t("settings.profile.uploadAvatar.human")
            }
            title={t("settings.profile.uploadAvatar.title")}
            disabled={
              !editable || busy || !profile.snapshot?.avatarUploadAvailable
            }
            onClick={() => fileInput.current?.click()}
          >
            <Camera size={14} aria-hidden="true" />
          </Button>
          <input
            hidden
            type="file"
            ref={fileInput}
            accept="image/png,image/jpeg,image/gif,image/webp"
            onChange={(e) => void upload(e.currentTarget.files?.[0])}
          />
        </div>
        <div className="personality-name">
          <Button
            unstyled
            id={`${id}-name-edit`}
            className="personality-name-display"
            type="button"
            aria-label={
              subject === "agent"
                ? t("settings.profile.editName.agent")
                : t("settings.profile.editName.human")
            }
            title={displayName}
            hidden={editingName}
            disabled={!editable}
            onClick={() => openText("name")}
          >
            <span>{displayName}</span>
          </Button>
          <div className="personality-inline-editor" hidden={!editingName}>
            <Input
              unstyled
              id={`${id}-name`}
              aria-label={
                subject === "agent"
                  ? t("settings.profile.nameAria.agent")
                  : t("settings.profile.nameAria.human")
              }
              data-configured={data.name !== null}
              maxLength={40}
              value={compositionValues.name ?? data.name ?? ""}
              disabled={!editable}
              placeholder={
                subject === "agent"
                  ? "Morphz"
                  : t("settings.profile.namePlaceholder.human")
              }
              onChange={(e) => textChange("name", e.target.value)}
              onBlur={(e) => blurText("name", e.currentTarget.value)}
              onCompositionStart={() => composingText.current.add("name")}
              onCompositionEnd={(e) =>
                endComposition("name", e.currentTarget.value)
              }
              onKeyDown={(e) => textKey(e, "name")}
            />
          </div>
          {avatar?.media && (
            <Button
              variant="link"
              size="xs"
              className="personality-text-action text-muted-foreground hover:text-ink"
              disabled={!editable || busy}
              onClick={() => void clearAvatar()}
            >
              {t("settings.profile.removeAvatar")}
            </Button>
          )}
        </div>
        {agent && !isSettingsVariant && usageToggle}
      </div>
      {usageRow}
      {human && (
        <div className="personality-field">
          <Button
            unstyled
            id={`${id}-preferredAddress-edit`}
            className="personality-detail-display"
            type="button"
            aria-label={t("settings.profile.editAddress")}
            hidden={editingAddress}
            disabled={!editable}
            onClick={() => openText("preferredAddress")}
          >
            <span>{t("settings.profile.addressLabel")}</span>
            <span>
              {confirmedAddress || t("settings.profile.addressUnset")}
            </span>
          </Button>
          <div
            className="personality-inline-editor personality-address-editor"
            hidden={!editingAddress}
          >
            <label htmlFor={`${id}-preferredAddress`}>
              {t("settings.profile.addressLabel")}
            </label>
            <Input
              unstyled
              id={`${id}-preferredAddress`}
              aria-label={t("settings.profile.addressAria")}
              data-configured={human.preferredAddress !== null}
              maxLength={40}
              value={
                compositionValues.preferredAddress ??
                human.preferredAddress ??
                ""
              }
              placeholder={t("settings.profile.addressPlaceholder")}
              disabled={!editable}
              onChange={(e) => textChange("preferredAddress", e.target.value)}
              onBlur={(e) =>
                blurText("preferredAddress", e.currentTarget.value)
              }
              onCompositionStart={() =>
                composingText.current.add("preferredAddress")
              }
              onCompositionEnd={(e) =>
                endComposition("preferredAddress", e.currentTarget.value)
              }
              onKeyDown={(e) => textKey(e, "preferredAddress")}
            />
          </div>
        </div>
      )}
      {agent && (
        <PersistentDetails
          className="personality-preferences"
          storageScope={profile.interfaceScope}
          preferenceKey="profile:agent:expression"
        >
          <summary data-has-expression={!!expressionText}>
            <span>{t("settings.profile.expressionHeading")}</span>
            {expressionText && (
              <span className="personality-expression" title={expressionText}>
                {expressionText}
              </span>
            )}
            <ChevronRight size={14} aria-hidden="true" />
          </summary>
          <div className="personality-preferences-editor">
            <div className="personality-traits">
              {traits.map((trait) => {
                const level = agent.traits[trait.key];
                return (
                  <div
                    className="personality-trait"
                    data-configured={level !== null}
                    key={trait.key}
                  >
                    <span className="personality-trait-heading">
                      <span>{trait.label}</span>
                      {level !== null && (
                        <span className="personality-trait-value">
                          <output htmlFor={`${id}-${trait.key}`}>
                            <span>{trait.values[level]}</span>
                            <b>{level}</b>
                          </output>
                        </span>
                      )}
                      <label className="personality-optional">
                        <span className="profile-visually-hidden">
                          {level === null
                            ? t("settings.profile.unset")
                            : t("settings.profile.set")}
                        </span>
                        <Checkbox
                          unstyled
                          aria-label={t("settings.profile.setTraitAria", {
                            trait: trait.label,
                          })}
                          checked={level !== null}
                          disabled={!editable}
                          onChange={(e) =>
                            change(
                              (current) => ({
                                ...current,
                                traits: {
                                  ...(current as AgentProfileData).traits,
                                  [trait.key]: e.target.checked ? 0 : null,
                                },
                              }),
                              e.target.checked
                                ? canActivate()
                                : textIntent.current.enabled,
                            )
                          }
                        />
                      </label>
                    </span>
                    {level !== null && (
                      <>
                        <Slider
                          unstyled
                          id={`${id}-${trait.key}`}
                          aria-label={t("settings.profile.traitDegreeAria", {
                            trait: trait.label,
                          })}
                          aria-valuetext={t("settings.profile.traitValueText", {
                            level,
                            label: trait.values[level] ?? "",
                          })}
                          min={0}
                          max={5}
                          step={1}
                          value={level}
                          disabled={!editable}
                          style={
                            {
                              "--trait-fill": `${level * 20}%`,
                            } as CSSProperties
                          }
                          onChange={(e) =>
                            change(
                              (current) => ({
                                ...current,
                                traits: {
                                  ...(current as AgentProfileData).traits,
                                  [trait.key]: Number(e.target.value),
                                },
                              }),
                              textIntent.current.enabled,
                              300,
                            )
                          }
                          onPointerUp={flushText}
                          onBlur={flushText}
                        />
                        <span className="personality-trait-ends">
                          <span>{trait.low}</span>
                          <span>{trait.high}</span>
                        </span>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
            <fieldset className="personality-speaking" disabled={!editable}>
              <legend>{t("settings.profile.speechStyle")}</legend>
              <div>
                <label>
                  <Radio
                    unstyled
                    name={`${id}-style`}
                    checked={agent.speechStyle === null}
                    onChange={() =>
                      change((current) => ({ ...current, speechStyle: null }))
                    }
                  />
                  <span>{t("settings.profile.unset")}</span>
                </label>
                {styles.map((style) => (
                  <label key={style.value}>
                    <Radio
                      unstyled
                      name={`${id}-style`}
                      value={style.value}
                      checked={agent.speechStyle === style.value}
                      onChange={() =>
                        change(
                          (current) => ({
                            ...current,
                            speechStyle: style.value,
                          }),
                          (textIntent.current.data as AgentProfileData)
                            .speechStyle === null
                            ? canActivate()
                            : textIntent.current.enabled,
                        )
                      }
                    />
                    <span>{style.label}</span>
                  </label>
                ))}
              </div>
            </fieldset>
            <div
              className="personality-custom"
              data-expanded={profileCustomStyleEnabled(agent)}
            >
              <label
                className="personality-optional"
                htmlFor={`${id}-customStyle-use`}
              >
                <span>{t("settings.profile.customStyle")}</span>
                <Checkbox
                  unstyled
                  id={`${id}-customStyle-use`}
                  aria-label={t("settings.profile.customStyleToggleAria")}
                  aria-controls={`${id}-customStyle`}
                  checked={profileCustomStyleEnabled(agent)}
                  disabled={!editable}
                  onChange={(e) => selectCustomStyle(e.target.checked)}
                />
              </label>
              <Textarea
                id={`${id}-customStyle`}
                aria-label={t("settings.profile.customStyleAria")}
                data-configured={agent.customStyle !== null}
                maxLength={500}
                rows={3}
                className="mt-3"
                hidden={!profileCustomStyleEnabled(agent)}
                disabled={!editable || !profileCustomStyleEnabled(agent)}
                value={agent.customStyle ?? ""}
                placeholder={t("settings.profile.customStylePlaceholder")}
                onChange={(e) => textChange("customStyle", e.target.value)}
                onBlur={flushText}
              />
            </div>
          </div>
        </PersistentDetails>
      )}
      {!actual?.editable && actual?.available && (
        <p className="muted">{t("settings.profile.managedByAdmin")}</p>
      )}
      {(!actual?.available || profile.error || profile.media.error) && (
        <div className="personality-read-error" role="status">
          {profile.loading
            ? t("settings.profile.loading")
            : (profile.error ===
              translate("zh-CN", "settings.profile.error.serviceUnavailable")
                ? t("settings.profile.error.serviceUnavailable")
                : profile.error) ||
              profile.media.error ||
              t("settings.profile.connectToEdit")}
          <Button
            variant="secondary"
            size="sm"
            disabled={busy || profile.loading}
            onClick={() => void profile.refresh().catch(() => {})}
          >
            {t("settings.profile.retry")}
          </Button>
        </div>
      )}
      <span
        className="personality-save-state"
        role="status"
        aria-live="polite"
      >
        {busy
          ? t("settings.profile.state.saving")
          : auto.dirty
            ? t("settings.profile.state.dirty")
            : actual?.revision
              ? t("settings.profile.state.saved")
              : ""}
      </span>
      {error && (
        <div
          className="personality-error form-error flex flex-wrap items-center gap-2"
          role="alert"
        >
          {error}
          {conflict && (
            <span className="personality-conflict-actions">
              <Button
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={() => void resolveConflict(false)}
              >
                {t("settings.profile.useLatest")}
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={busy}
                onClick={() => void resolveConflict(true)}
              >
                {t("settings.profile.keepChanges")}
              </Button>
            </span>
          )}
          {!conflict && avatarPending.current && (
            <Button
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => void upload()}
            >
              {t("settings.profile.retryUpload")}
            </Button>
          )}
          {!conflict && clearPending.current && (
            <Button
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => void clearAvatar()}
            >
              {t("settings.profile.retryRemove")}
            </Button>
          )}
          {!conflict && auto.error && (
            <Button
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => void profile.retry(subject).catch(() => {})}
            >
              {t("settings.profile.retrySave")}
            </Button>
          )}
        </div>
      )}
    </section>
  );
}
