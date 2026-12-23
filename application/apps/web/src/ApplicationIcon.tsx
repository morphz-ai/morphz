import { useId } from "react";
import {
  Zap,
  Activity,
  BookOpen,
  Braces,
  Brain,
  FileText,
  Film,
  Globe,
  KeyRound,
  Layers2,
  SquareTerminal,
  Users,
} from "lucide-react";
import type { ApplicationCatalogEntry } from "../../../packages/core/src/applications.js";
import {
  applicationIdentities,
  applicationIdentity,
  type ApplicationIdentity,
} from "./application-identity.js";
import { renderApplicationEmblemSvg } from "./application-icon-art.js";

/** One application-drawer image for both launch surfaces, distinct from
 * workspace navigation. Its blue/violet field borrows the app identity palette. */
export function ApplicationLauncherIcon() {
  const id = useId();
  const field = `${id}-collection`;
  return (
    <svg
      viewBox="0 0 24 24"
      className="application-launcher-symbol"
      fill="none"
      stroke="none"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id={field} x2=".75" y2="1">
          <stop stopColor={applicationIdentities.browser.field[0]} />
          <stop offset="1" stopColor={applicationIdentities.studio.field[1]} />
        </linearGradient>
      </defs>
      <rect width="24" height="24" rx="6" fill={`url(#${field})`} />
      {[7, 12, 17].flatMap((cy) =>
        [7, 12, 17].map((cx) => (
          <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r="1.3" fill="#ffffff" />
        )),
      )}
    </svg>
  );
}

function ApplicationEmblem({ identity }: { identity: ApplicationIdentity }) {
  // Every surface scales this same artwork; paint-server IDs stay instance-local.
  const id = useId();
  return renderApplicationEmblemSvg({ identity, paintPrefix: id });
}

/** All sizes use the same application image, not a separately styled control
 * symbol. Presentation stays accepted for existing consumers; only their CSS
 * sets size. Author images and unknown applications keep the original path. */
export function AppIcon({
  app,
}: {
  app: ApplicationCatalogEntry;
  presentation?: "symbol" | "tile";
}) {
  return <ApplicationImage app={app} identity={applicationIdentity(app)} />;
}

/** Author images and declared fallback symbols need no UI-only manifest.
 * Trusted bundled consumers alone supply a verified built-in identity. */
export function ApplicationImage({
  app,
  identity,
}: {
  app: Pick<ApplicationCatalogEntry, "icon" | "iconImage">;
  identity?: ApplicationIdentity;
}) {
  if (app.iconImage) return <img src={app.iconImage} alt="" />;
  if (identity) return <ApplicationEmblem identity={identity} />;
  const Icon = {
    layers: Layers2,
    document: FileText,
    globe: Globe,
    code: Braces,
    book: BookOpen,
    film: Film,
    terminal: SquareTerminal,
    activity: Activity,
    routines: Zap,
    cognition: Brain,
    collaborators: Users,
    key: KeyRound,
  }[app.icon];
  return <Icon aria-hidden />;
}
