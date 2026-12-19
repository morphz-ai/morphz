import { BrandMark } from "./BrandMark.js";
import { ProfileAvatar } from "./ProfileAvatar.js";
import { Button } from "./components/ui/index.js";
import type { SubjectLogoState, SubjectView } from "./subject-sidebar-model.js";
import { t, useLocale } from "./i18n/index.js";

export function SubjectLogo({
  presence,
  onOpen,
  name = "Morphz",
  avatarSrc,
  avatarPosterSrc,
  avatarAnimated = false,
  allowMotion = true,
}: {
  presence: SubjectLogoState;
  onOpen(view: SubjectView): void;
  name?: string;
  avatarSrc?: string;
  avatarPosterSrc?: string;
  avatarAnimated?: boolean;
  allowMotion?: boolean;
}) {
  useLocale();
  const action =
    presence.view === "permissions"
      ? t("common_a.subjectLogo.actionPermissions")
      : t("common_a.subjectLogo.actionActivity");
  return (
    <Button
      unstyled
      className="wordmark agent-presence"
      data-state={presence.state}
      data-working={presence.working}
      data-processing={presence.processing || undefined}
      aria-label={t("common_a.subjectLogo.ariaLabel", {
        name,
        label: presence.label,
        action,
      })}
      title={t("common_a.subjectLogo.title", {
        label: presence.label,
        action,
      })}
      onClick={() => onOpen(presence.view)}
    >
      <span className="agent-presence-mark" aria-hidden="true">
        {avatarSrc ? (
          <ProfileAvatar
            name={name}
            src={avatarSrc}
            posterSrc={avatarPosterSrc}
            animated={avatarAnimated}
            allowMotion={allowMotion}
            size={28}
            state={
              presence.state === "unknown" ? "unavailable" : presence.state
            }
          />
        ) : (
          <BrandMark lively />
        )}
      </span>
      <span className="wordmark-label">{name}</span>
    </Button>
  );
}
