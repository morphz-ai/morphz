import { useId } from "react";
import {
  Activity,
  BookOpen,
  Braces,
  FileText,
  Film,
  Globe,
  Layers2,
  SquareTerminal,
} from "lucide-react";
import type { ApplicationCatalogEntry } from "../../../packages/core/src/applications.js";
import {
  applicationIdentities,
  applicationIdentity,
  type ApplicationIdentity,
} from "./application-identity.js";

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
  const field = `${id}-field`;
  const palette = applicationIdentities[identity];
  return (
    <svg
      viewBox="0 0 64 64"
      className="application-emblem"
      data-application-identity={identity}
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="none"
      strokeWidth="0"
    >
      <defs>
        <linearGradient
          id={field}
          x1="0"
          y1="0"
          x2="48"
          y2="64"
          gradientUnits="userSpaceOnUse"
        >
          <stop stopColor={palette.field[0]} />
          <stop offset="1" stopColor={palette.field[1]} />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="16" fill={`url(#${field})`} />
      {identity === "dialogue" ? (
        <>
          <path
            d="M27 16h16a8 8 0 0 1 8 8v10a8 8 0 0 1-8 8h-3l-6 5v-5h-7a8 8 0 0 1-8-8V24a8 8 0 0 1 8-8Z"
            fill={palette.foreground[1]}
          />
          <path
            d="M19 22h17a8 8 0 0 1 8 8v10a8 8 0 0 1-8 8H24l-7 5v-5a8 8 0 0 1-6-7.7V30a8 8 0 0 1 8-8Z"
            fill={palette.foreground[0]}
          />
          <circle cx="22.5" cy="35" r="2.2" fill={palette.field[1]} />
          <circle cx="29.5" cy="35" r="2.2" fill={palette.field[1]} />
          <circle cx="36.5" cy="35" r="2.2" fill={palette.field[1]} />
        </>
      ) : identity === "inbox" ? (
        <>
          <rect
            x="14"
            y="14"
            width="36"
            height="36"
            rx="8"
            fill={palette.foreground[1]}
          />
          <path
            d="M14 33h10.5a3.5 3.5 0 0 1 3.1 1.9 5 5 0 0 0 8.8 0 3.5 3.5 0 0 1 3.1-1.9H50v9a8 8 0 0 1-8 8H22a8 8 0 0 1-8-8v-9Z"
            fill={palette.foreground[0]}
          />
          <path
            d="M23.5 23.2 26.2 20.6l3.6 3.6 8.4-8.4 2.7 2.7-11.1 11.1-6.3-6.4Z"
            fill={palette.field[1]}
          />
        </>
      ) : identity === "objects" ? (
        <>
          <rect
            x="17"
            y="13"
            width="30"
            height="10"
            rx="4"
            fill={palette.foreground[1]}
          />
          <rect
            x="13"
            y="19"
            width="38"
            height="32"
            rx="7"
            fill={palette.foreground[0]}
          />
          <rect
            x="20"
            y="27"
            width="24"
            height="3.2"
            rx="1.6"
            fill={palette.field[1]}
          />
          <rect
            x="20"
            y="34.5"
            width="18"
            height="3.2"
            rx="1.6"
            fill={palette.field[1]}
          />
          <rect
            x="20"
            y="42"
            width="12"
            height="3.2"
            rx="1.6"
            fill={palette.field[1]}
          />
        </>
      ) : identity === "projects" ? (
        <>
          <path
            d="M12 20a5 5 0 0 1 5-5h11.5l4.2 4.5H47a5 5 0 0 1 5 5V44a6 6 0 0 1-6 6H18a6 6 0 0 1-6-6V20Z"
            fill={palette.foreground[1]}
          />
          <rect
            x="12"
            y="24"
            width="40"
            height="26"
            rx="6"
            fill={palette.foreground[0]}
          />
          <rect
            x="19"
            y="31"
            width="18"
            height="3.2"
            rx="1.6"
            fill={palette.field[1]}
          />
          <rect
            x="19"
            y="38"
            width="11"
            height="3.2"
            rx="1.6"
            fill={palette.field[1]}
          />
        </>
      ) : identity === "terminal" ? (
        <>
          <path
            d="m15 21 4-4 15 15-15 15-4-4 11-11Z"
            fill={palette.foreground[0]}
          />
          <rect
            x="35"
            y="41"
            width="14"
            height="5"
            rx="2.5"
            fill={palette.foreground[1]}
          />
        </>
      ) : identity === "monitor" ? (
        <>
          <rect
            x="11"
            y="15"
            width="42"
            height="34"
            rx="7"
            fill={palette.foreground[1]}
          />
          <rect
            x="15"
            y="19"
            width="34"
            height="26"
            rx="4"
            fill={palette.field[1]}
          />
          <path
            d="M17 33h6.4l3.8-10.2 5.4 17.6 4.7-12.1 2.7 4.7H47v3.4h-8.9l-1.3-2.3-4.6 11.7-5.5-17.8-2.1 8.4H17Z"
            fill={palette.foreground[0]}
          />
        </>
      ) : identity === "browser" ? (
        <>
          <circle cx="32" cy="32" r="21" fill={palette.foreground[0]} />
          <path d="M43.5 20.5 35.5 35.5 28.5 28.5Z" fill={palette.field[1]} />
          <path
            d="M20.5 43.5 28.5 28.5 35.5 35.5Z"
            fill={palette.foreground[1]}
          />
        </>
      ) : identity === "reader" ? (
        <>
          <path
            d="M12 17.5c6-2.5 12.5-1.1 18.5 2.5v29.5c-6-3.6-12.5-5-18.5-2.5V17.5Z"
            fill={palette.foreground[0]}
          />
          <path
            d="M52 17.5c-6-2.5-12.5-1.1-18.5 2.5v29.5c6-3.6 12.5-5 18.5-2.5V17.5Z"
            fill={palette.foreground[1]}
          />
        </>
      ) : identity === "writing" ? (
        <>
          <path d="M20 12h20a4 4 0 0 1 4 4v32a4 4 0 0 1-4 4H20a4 4 0 0 1-4-4V16a4 4 0 0 1 4-4Z" fill={palette.foreground[0]} />
          <rect x="23" y="21" width="13" height="2.5" rx="1.25" fill={palette.field[1]} />
          <rect x="23" y="28" width="8" height="2.5" rx="1.25" fill={palette.field[1]} />
          <rect x="23" y="35" width="5" height="2.5" rx="1.25" fill={palette.field[1]} />
          <path d="m34 38 16-16 5 5-16 16-7 2 2-7Z" fill={palette.foreground[1]} />
        </>
      ) : (
        <>
          {/* A screenplay stack: scene heading/action at the left, then the
              indented character/dialogue pair. No film-production imagery or
              tiny lettering; the same filled artwork also scales to Dock/tabs. */}
          <rect
            x="13"
            y="15"
            width="32"
            height="39"
            rx="3.5"
            fill={palette.foreground[1]}
          />
          <path
            d="M22 10h18l10 10v28a3 3 0 0 1-3 3H22a3 3 0 0 1-3-3V13a3 3 0 0 1 3-3Z"
            fill={palette.foreground[0]}
          />
          <path d="M40 10v7a3 3 0 0 0 3 3h7Z" fill={palette.foreground[1]} />
          <rect
            x="25"
            y="24"
            width="18"
            height="3"
            rx="1.5"
            fill={palette.field[1]}
          />
          <rect
            x="25"
            y="30"
            width="18"
            height="2.5"
            rx="1.25"
            fill={palette.field[1]}
          />
          <rect
            x="31"
            y="38"
            width="9"
            height="2.5"
            rx="1.25"
            fill={palette.field[1]}
          />
          <rect
            x="28"
            y="44"
            width="15"
            height="2.5"
            rx="1.25"
            fill={palette.field[1]}
          />
        </>
      )}
    </svg>
  );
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
  }[app.icon];
  return <Icon aria-hidden />;
}
