import type { ReactNode } from "react";
import type { ApplicationIdentity } from "./application-identity.js";

/** Continuous squircle tile shared by all bundled Morphz applications. */
const SQUIRCLE_PATH =
  "M64 0C88 0 100 0 110 5.5C116 8.8 119.2 12 122.5 18C128 28 128 40 128 64S128 100 122.5 110C119.2 116 116 119.2 110 122.5C100 128 88 128 64 128S28 128 18 122.5C12 119.2 8.8 116 5.5 110C0 100 0 88 0 64S0 28 5.5 18C8.8 12 12 8.8 18 5.5C28 0 40 0 64 0Z";

type EmblemSpec = {
  field: readonly [string, string];
  meshA: string;
  meshB: string;
  shadow: string;
  accent: string;
};

const EMBLEM_SPECS: Record<ApplicationIdentity, EmblemSpec> = {
  dialogue: {
    field: ["#3c9be8", "#2768cf"],
    meshA: "#7ee4ff",
    meshB: "#5a63f5",
    shadow: "#14428a",
    accent: "#226ed4",
  },
  inbox: {
    field: ["#ee7572", "#cc4862"],
    meshA: "#ffb78e",
    meshB: "#d94688",
    shadow: "#7c2036",
    accent: "#cf495d",
  },
  objects: {
    field: ["#7c6ee6", "#5848cc"],
    meshA: "#bfa6ff",
    meshB: "#58c9f5",
    shadow: "#32227e",
    accent: "#5c4cd4",
  },
  projects: {
    field: ["#3ec28c", "#218e6b"],
    meshA: "#8ef0be",
    meshB: "#259cb0",
    shadow: "#125740",
    accent: "#208c68",
  },
  terminal: {
    field: ["#5a6e87", "#35455c"],
    meshA: "#8ea8c7",
    meshB: "#2d5f78",
    shadow: "#192436",
    accent: "#6ce8c4",
  },
  monitor: {
    field: ["#29adb8", "#1c7b96"],
    meshA: "#7af0f2",
    meshB: "#2d68c4",
    shadow: "#0e495c",
    accent: "#1b8096",
  },
  code: {
    field: ["#237c99", "#244a87"],
    meshA: "#43dbc2",
    meshB: "#4d65d9",
    shadow: "#102c5e",
    accent: "#176485",
  },
  routines: {
    field:["#ff9966","#c33a62"],meshA:"#ffe283",meshB:"#ff613c",shadow:"#941b51",accent:"#d44631",
  },
  cognition: {
    field: ["#5c6ee0", "#4348bf"],
    meshA: "#6ee8ff",
    meshB: "#9b6df7",
    shadow: "#242c78",
    accent: "#436be0",
  },
  collaborators: {
    field: ["#df6b9e", "#ad3d78"],
    meshA: "#ffc2df",
    meshB: "#7a52d4",
    shadow: "#6e1c4a",
    accent: "#b84380",
  },
  keychain: {
    field: ["#d9a441", "#9b6b1f"],
    meshA: "#ffe59c",
    meshB: "#d97a3a",
    shadow: "#6e420b",
    accent: "#a86d16",
  },
  browser: {
    field: ["#4790e8", "#2b5cb8"],
    meshA: "#79dcff",
    meshB: "#4e56e0",
    shadow: "#183775",
    accent: "#ea5c6c",
  },
  reader: {
    field: ["#eba049", "#cf7234"],
    meshA: "#ffde8a",
    meshB: "#e35d52",
    shadow: "#7a3b14",
    accent: "#e35e4f",
  },
  studio: {
    field: ["#ac75e8", "#7948bf"],
    meshA: "#e4baff",
    meshB: "#5a68e8",
    shadow: "#3f2070",
    accent: "#7c52cc",
  },
  writing: {
    field: ["#2bb8a8", "#1a8488"],
    meshA: "#82f5d8",
    meshB: "#236bb5",
    shadow: "#0c5258",
    accent: "#178886",
  },
};

function renderExtraDefs(
  identity: ApplicationIdentity,
  spec: EmblemSpec,
  p: (name: string) => string,
): ReactNode {
  switch (identity) {
    case "objects":
      return (
        <linearGradient id={p("pane")} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor={spec.meshA} stopOpacity="0.65" />
          <stop offset="1" stopColor={spec.field[1]} stopOpacity="0.45" />
        </linearGradient>
      );
    case "monitor":
      return (
        <linearGradient id={p("signal")} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#ffffff" stopOpacity="0.42" />
          <stop offset="0.55" stopColor="#ffffff" stopOpacity="0.12" />
          <stop offset="1" stopColor="#ffffff" stopOpacity="0" />
        </linearGradient>
      );
    case "browser":
      return (
        <linearGradient id={p("needle-n")} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#ff9c8a" />
          <stop offset="1" stopColor={spec.accent} />
        </linearGradient>
      );
    case "reader":
      return (
        <linearGradient id={p("ribbon")} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#f58a76" />
          <stop offset="1" stopColor="#dc5548" />
        </linearGradient>
      );
    case "terminal":
      return (
        <linearGradient id={p("screen")} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#1b2538" stopOpacity="0.68" />
          <stop offset="1" stopColor="#0f1726" stopOpacity="0.78" />
        </linearGradient>
      );
    default:
      return null;
  }
}

function renderForeground(
  identity: ApplicationIdentity,
  spec: EmblemSpec,
  p: (name: string) => string,
): ReactNode {
  const glassBack = `url(#${p("glass-back")})`;
  const glassFront = `url(#${p("glass-front")})`;
  const lift = `url(#${p("lift")})`;
  switch (identity) {
    case "dialogue":
      return (
        <>
          <g filter={lift}>
            <path
              d="M58 26H85C99.5 26 110 36 110 50C110 60 104 68 96.5 72L99.5 82.5Q100 85.5 97 84L83 76H58C44 76 35 66.5 35 51.5V50C35 36 44 26 58 26Z"
              fill={glassBack}
              stroke="#ffffff"
              strokeOpacity="0.45"
              strokeWidth="1.1"
            />
          </g>
          <g filter={lift}>
            <path
              d="M43 44H71C85.5 44 96 54 96 68.5C96 83 85.5 93 71 93H44L26.5 102Q23.5 103.5 24.5 100L28 87.5C21.5 83 18 76.5 18 68.5C18 54 28.5 44 43 44Z"
              fill={glassFront}
              stroke="#ffffff"
              strokeOpacity="0.72"
              strokeWidth="1.1"
            />
          </g>
          <circle cx="40.5" cy="68.5" r="4.6" fill={spec.accent} fillOpacity="0.82" />
          <circle cx="57" cy="68.5" r="4.6" fill={spec.accent} fillOpacity="0.82" />
          <circle cx="73.5" cy="68.5" r="4.6" fill={spec.accent} fillOpacity="0.82" />
        </>
      );
    case "inbox":
      return (
        <g filter={lift}>
          <circle cx="64" cy="64" r="37" fill="#ffffff" fillOpacity="0.12" />
          <path
            d="M100.5 64A36.5 36.5 0 1 1 77.5 30.1"
            stroke={glassBack}
            strokeWidth="11"
          />
          <path
            d="M42 66L57 81L97 38"
            stroke={glassFront}
            strokeWidth="13.5"
          />
        </g>
      );
    case "objects":
      return (
        <>
          <g filter={lift}>
            <rect
              x="24"
              y="25"
              width="66"
              height="72"
              rx="14"
              transform="rotate(-10 57 61)"
              fill={glassBack}
              stroke="#ffffff"
              strokeOpacity="0.45"
              strokeWidth="1.1"
            />
          </g>
          <g filter={lift} transform="rotate(4 69 66)">
            <rect
              x="35"
              y="29"
              width="68"
              height="74"
              rx="14"
              fill={glassFront}
              stroke="#ffffff"
              strokeOpacity="0.76"
              strokeWidth="1.1"
            />
            <rect
              x="44"
              y="38"
              width="50"
              height="33"
              rx="8"
              fill={`url(#${p("pane")})`}
              stroke="#ffffff"
              strokeOpacity="0.5"
              strokeWidth="0.9"
            />
            <path
              d="M44 59Q58 49 71 57T94 53V63Q94 71 86 71H52Q44 71 44 63Z"
              fill="#ffffff"
              fillOpacity="0.48"
            />
            <rect
              x="44"
              y="79"
              width="35"
              height="5.5"
              rx="2.75"
              fill={spec.accent}
              fillOpacity="0.68"
            />
            <rect
              x="44"
              y="89"
              width="22"
              height="5.5"
              rx="2.75"
              fill={spec.accent}
              fillOpacity="0.42"
            />
          </g>
        </>
      );
    case "projects":
      return (
        <g filter={lift}>
          <path
            d="M19 42Q19 31 30 31H47Q52 31 55.5 35.5L60.5 41H98Q109 41 109 52V86Q109 97 98 97H30Q19 97 19 86Z"
            fill={glassBack}
            stroke="#ffffff"
            strokeOpacity="0.52"
            strokeWidth="1.1"
          />
          <rect
            x="27"
            y="45.5"
            width="74"
            height="22"
            rx="6"
            fill="#ffffff"
            fillOpacity="0.34"
          />
          <path
            d="M19 60Q19 52 27 52H101Q109 52 109 60L106.5 87Q105.5 97 95.5 97H32.5Q22.5 97 21.5 87Z"
            fill={glassFront}
            stroke="#ffffff"
            strokeOpacity="0.78"
            strokeWidth="1.1"
          />
          <rect
            x="31"
            y="64"
            width="28"
            height="6"
            rx="3"
            fill={spec.accent}
            fillOpacity="0.68"
          />
        </g>
      );
    case "terminal":
      return (
        <>
          <g filter={lift}>
            <rect
              x="18"
              y="25"
              width="92"
              height="78"
              rx="16"
              fill={`url(#${p("screen")})`}
              stroke="#ffffff"
              strokeOpacity="0.48"
              strokeWidth="1.2"
            />
            <path d="M19 44H109" stroke="#ffffff" strokeOpacity="0.2" strokeWidth="1" />
            <circle cx="31" cy="35" r="2.8" fill="#ffffff" fillOpacity="0.64" />
            <circle cx="40.5" cy="35" r="2.8" fill="#ffffff" fillOpacity="0.46" />
            <circle cx="50" cy="35" r="2.8" fill="#ffffff" fillOpacity="0.3" />
          </g>
          <g filter={lift}>
            <path d="M35 58L55 72.5L35 87" stroke={glassFront} strokeWidth="9.5" />
            <path d="M67 86.5H91" stroke={spec.accent} strokeWidth="9.5" />
          </g>
        </>
      );
    case "monitor":
      return (
        <>
          <path d="M18 46H110M18 82H110" stroke="#ffffff" strokeOpacity="0.16" strokeWidth="1" />
          <path
            d="M14 74C26 74 27 45 38 45S49 89 60 89S73 32 85 32S94 67 108 67V112H14Z"
            fill={`url(#${p("signal")})`}
          />
          <g filter={lift}>
            <path
              d="M14 74C26 74 27 45 38 45S49 89 60 89S73 32 85 32S94 67 107 67"
              stroke={glassFront}
              strokeWidth="7.2"
            />
          </g>
          <circle cx="107" cy="67" r="8.5" fill="#ffffff" fillOpacity="0.34" />
          <circle cx="107" cy="67" r="5" fill="#ffffff" />
        </>
      );
    case "code":
      return (
        <g filter={lift} fill="none" strokeLinecap="round" strokeLinejoin="round" strokeWidth="10">
          <path d="M43 44 22 64l21 20" stroke={glassFront} />
          <path d="M85 44l21 20-21 20" stroke={glassFront} />
          <path d="M74 31 54 97" stroke="#89ffdb" />
        </g>
      );
    case "routines":
      return <g filter={lift}>
        <path d="M40 89a35 35 0 0 1 20-60M88 39a35 35 0 0 1-20 60" fill="none" stroke={glassBack} strokeWidth="9" strokeLinecap="round" />
        <path d="M49 20l14 8-11 13M79 108l-14-8 11-13" stroke={glassFront} strokeWidth="7" fill="none" strokeLinecap="round" strokeLinejoin="round"/>
        <path d="M70 34 43 68q-2 3 2 3h15l-5 22q-1 4 3 1L85 59q2-3-2-3H68l6-21q1-4-4-1Z" fill={glassFront}/>
      </g>;
    case "cognition":
      return (
        <>
          <g filter={lift}>
            <path
              d="M62 63C49 62 29 68 27 84C26 98 42 106 56 90C60 85 62 76 62 63Z"
              fill={glassBack}
              stroke="#ffffff"
              strokeOpacity="0.45"
              strokeWidth="1.1"
            />
            <path
              d="M66 63C79 62 99 68 101 84C102 98 86 106 72 90C68 85 66 76 66 63Z"
              fill={glassBack}
              stroke="#ffffff"
              strokeOpacity="0.45"
              strokeWidth="1.1"
            />
          </g>
          <g filter={lift}>
            <path
              d="M62 62C53 41 37 27 21 24C15 23 13 27 14 35C17 53 27 66 47 68C54 69 59 66 62 62Z"
              fill={glassFront}
              stroke="#ffffff"
              strokeOpacity="0.76"
              strokeWidth="1.1"
            />
            <path
              d="M66 62C75 41 91 27 107 24C113 23 115 27 114 35C111 53 101 66 81 68C74 69 69 66 66 62Z"
              fill={glassFront}
              stroke="#ffffff"
              strokeOpacity="0.76"
              strokeWidth="1.1"
            />
          </g>
          <path
            d="M27 36L43 49L64 64M43 49L37 78M101 36L85 49L64 64M85 49L91 78"
            stroke={spec.accent}
            strokeOpacity="0.42"
            strokeWidth="2.1"
          />
          <circle cx="27" cy="36" r="3.4" fill={spec.accent} fillOpacity="0.72" />
          <circle cx="43" cy="49" r="4" fill={spec.accent} fillOpacity="0.78" />
          <circle cx="37" cy="78" r="3.4" fill="#ffffff" fillOpacity="0.92" />
          <circle cx="101" cy="36" r="3.4" fill={spec.accent} fillOpacity="0.72" />
          <circle cx="85" cy="49" r="4" fill={spec.accent} fillOpacity="0.78" />
          <circle cx="91" cy="78" r="3.4" fill="#ffffff" fillOpacity="0.92" />
          <circle cx="64" cy="64" r="7.5" fill="#ffffff" fillOpacity="0.98" />
          <circle cx="64" cy="64" r="3.8" fill={spec.accent} />
        </>
      );
    case "collaborators":
      return (
        <>
          <g filter={lift}>
            <circle
              cx="84"
              cy="44"
              r="14"
              fill={glassBack}
              stroke="#ffffff"
              strokeOpacity="0.54"
              strokeWidth="1.2"
            />
            <path
              d="M64 95C64 78.5 72.5 70 84 70C95.5 70 104 78.5 104 95Z"
              fill={glassBack}
              stroke="#ffffff"
              strokeOpacity="0.54"
              strokeWidth="1.2"
            />
          </g>
          <g filter={lift}>
            <circle
              cx="47"
              cy="43"
              r="15.5"
              fill={glassFront}
              stroke="#ffffff"
              strokeOpacity="0.78"
              strokeWidth="1.2"
            />
            <path
              d="M23 98C23 79 33.5 68 47 68C60.5 68 71 79 71 98Z"
              fill={glassFront}
              stroke="#ffffff"
              strokeOpacity="0.78"
              strokeWidth="1.2"
            />
          </g>
          <path
            d="M60 44H71"
            stroke={spec.accent}
            strokeOpacity="0.72"
            strokeWidth="3.2"
          />
          <circle cx="65.5" cy="44" r="4" fill="#ffffff" fillOpacity="0.96" />
        </>
      );
    case "keychain":
      return (
        <>
          <g transform="rotate(-38 64 64)" filter={lift}>
            <circle
              cx="44"
              cy="64"
              r="21"
              fill={glassFront}
              stroke="#ffffff"
              strokeOpacity="0.86"
              strokeWidth="1.4"
            />
            <circle
              cx="44"
              cy="64"
              r="8.5"
              fill={spec.shadow}
              fillOpacity="0.46"
              stroke="#ffffff"
              strokeOpacity="0.58"
              strokeWidth="1.2"
            />
            <path
              d="M62 58H101C103.5 58 105.5 60 105.5 62.5V65.5C105.5 68 103.5 70 101 70H95V78.5C95 80.5 93.4 82 91.5 82H86.5C84.6 82 83 80.5 83 78.5V70H76V75.5C76 77.2 74.6 78.5 73 78.5H68.5C66.8 78.5 65.5 77.2 65.5 75.5V70H62Z"
              fill={glassBack}
              stroke="#ffffff"
              strokeOpacity="0.82"
              strokeWidth="1.2"
            />
          </g>
          <circle cx="48" cy="70" r="3" fill="#ffffff" fillOpacity="0.92" />
        </>
      );
    case "browser":
      return (
        <>
          <g filter={lift}>
            <circle
              cx="64"
              cy="64"
              r="42"
              fill={glassBack}
              stroke="#ffffff"
              strokeOpacity="0.54"
              strokeWidth="1.3"
            />
          </g>
          <path
            d="M64 26V32M64 96V102M26 64H32M96 64H102"
            stroke="#ffffff"
            strokeOpacity="0.72"
            strokeWidth="2.4"
          />
          <g transform="rotate(38 64 64)" filter={lift}>
            <path
              d="M64 25L75.5 64L64 103L52.5 64Z"
              fill={glassFront}
              stroke="#ffffff"
              strokeOpacity="0.82"
              strokeWidth="1.1"
            />
            <path d="M64 25L75.5 64H52.5Z" fill={`url(#${p("needle-n")})`} />
            <circle cx="64" cy="64" r="6.8" fill="#ffffff" fillOpacity="0.96" />
            <circle cx="64" cy="64" r="3.2" fill={spec.field[1]} />
          </g>
        </>
      );
    case "reader":
      return (
        <g filter={lift}>
          <path
            d="M17 42Q17 36 23 36Q44 33 64 43Q84 33 105 36Q111 36 111 42V89Q111 94 105 93Q85 89 67 97Q64 99 61 97Q43 89 23 93Q17 94 17 89Z"
            fill={glassBack}
            stroke="#ffffff"
            strokeOpacity="0.48"
            strokeWidth="1.1"
          />
          <path
            d="M23 36Q23 32 28 31.5Q46 28 64 40V93Q46 82 28 86Q23 87 23 82Z"
            fill={glassFront}
            stroke="#ffffff"
            strokeOpacity="0.76"
            strokeWidth="1.1"
          />
          <path
            d="M105 36Q105 32 100 31.5Q82 28 64 40V93Q82 82 100 86Q105 87 105 82Z"
            fill={glassFront}
            stroke="#ffffff"
            strokeOpacity="0.76"
            strokeWidth="1.1"
          />
          <path
            d="M81 30.5Q87.5 29 93.5 29.5V62L87.2 56.5L81 62.5Z"
            fill={`url(#${p("ribbon")})`}
          />
        </g>
      );
    case "studio":
      return (
        <g filter={lift}>
          <rect
            x="23"
            y="49"
            width="82"
            height="56"
            rx="9"
            fill={glassFront}
            stroke="#ffffff"
            strokeOpacity="0.76"
            strokeWidth="1.1"
          />
          <rect x="23" y="49" width="82" height="12" rx="1" fill={spec.accent} fillOpacity="0.52" />
          <path d="M32 49h11l8 12h-11Z" fill="#ffffff" fillOpacity="0.78" />
          <path d="M55 49h11l8 12h-11Z" fill="#ffffff" fillOpacity="0.78" />
          <path d="M78 49h11l8 12h-11Z" fill="#ffffff" fillOpacity="0.78" />
          <path
            d="M35 72H56M52 83H88M52 93H77"
            stroke={spec.accent}
            strokeOpacity="0.68"
            strokeWidth="4.6"
          />
          <g transform="rotate(-14 23 48)">
            <rect
              x="22"
              y="33"
              width="84"
              height="15"
              rx="4"
              fill={glassBack}
              stroke="#ffffff"
              strokeOpacity="0.54"
              strokeWidth="1.1"
            />
            <path d="M41 33h11l-9 15h-11Z" fill="#ffffff" fillOpacity="0.78" />
            <path d="M64 33h11l-9 15h-11Z" fill="#ffffff" fillOpacity="0.78" />
            <path d="M87 33h11l-9 15h-11Z" fill="#ffffff" fillOpacity="0.78" />
          </g>
          <circle cx="29" cy="49" r="3.4" fill="#ffffff" />
        </g>
      );
    case "writing":
      return (
        <>
          <path
            d="M24 98C39 92 52 99 70 95C82 92 94 94 103 91"
            stroke="#ffffff"
            strokeOpacity="0.56"
            strokeWidth="4.2"
          />
          <g filter={lift}>
            <path
              d="M97 22C74 23 53 36 42 58L36 81L58 76C80 65 94 45 97 22Z"
              fill={glassBack}
              stroke="#ffffff"
              strokeOpacity="0.46"
              strokeWidth="1.1"
            />
          </g>
          <g filter={lift} transform="rotate(44 54 66)">
            <path
              d="M54 31C64 46 69 61 66 76L57 93H51L42 76C39 61 44 46 54 31Z"
              fill={glassFront}
              stroke="#ffffff"
              strokeOpacity="0.78"
              strokeWidth="1.1"
            />
            <path
              d="M54 33V62"
              stroke={spec.accent}
              strokeOpacity="0.82"
              strokeWidth="2.6"
            />
            <circle cx="54" cy="65" r="4.2" fill={spec.accent} fillOpacity="0.82" />
          </g>
        </>
      );
  }
}

export function renderApplicationEmblemSvg({
  identity,
  paintPrefix,
}: {
  identity: ApplicationIdentity;
  paintPrefix: string;
}) {
  const spec = EMBLEM_SPECS[identity];
  const p = (name: string) => `${paintPrefix}-${name}`;
  return (
    <svg
      viewBox="0 0 128 128"
      className="application-emblem"
      data-application-identity={identity}
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="none"
      strokeWidth="0"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <defs>
        {/* Main background gradient must remain the first child of <defs> for paint probes. */}
        <linearGradient id={p("color")} x1=".18" y1="0" x2=".82" y2="1">
          <stop offset="0" stopColor={spec.field[0]} />
          <stop offset="1" stopColor={spec.field[1]} />
        </linearGradient>
        <clipPath id={p("tile")}>
          <path d={SQUIRCLE_PATH} />
        </clipPath>
        <radialGradient id={p("mesh-a")} cx="0.14" cy="0.12" r="0.82">
          <stop offset="0" stopColor={spec.meshA} stopOpacity="0.82" />
          <stop offset="0.6" stopColor={spec.meshA} stopOpacity="0.2" />
          <stop offset="1" stopColor={spec.meshA} stopOpacity="0" />
        </radialGradient>
        <radialGradient id={p("mesh-b")} cx="0.88" cy="0.92" r="0.84">
          <stop offset="0" stopColor={spec.meshB} stopOpacity="0.76" />
          <stop offset="0.65" stopColor={spec.meshB} stopOpacity="0.18" />
          <stop offset="1" stopColor={spec.meshB} stopOpacity="0" />
        </radialGradient>
        <linearGradient id={p("rim")} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#ffffff" stopOpacity="0.64" />
          <stop offset="0.28" stopColor="#ffffff" stopOpacity="0.16" />
          <stop offset="0.7" stopColor="#ffffff" stopOpacity="0.05" />
          <stop offset="1" stopColor="#ffffff" stopOpacity="0.2" />
        </linearGradient>
        <linearGradient id={p("glass-back")} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#ffffff" stopOpacity="0.56" />
          <stop offset="1" stopColor="#ffffff" stopOpacity="0.32" />
        </linearGradient>
        <linearGradient id={p("glass-front")} x1=".18" y1="0" x2=".82" y2="1">
          <stop offset="0" stopColor="#ffffff" stopOpacity="0.98" />
          <stop offset="1" stopColor="#eef5ff" stopOpacity="0.88" />
        </linearGradient>
        <filter
          id={p("lift")}
          x="-50%"
          y="-50%"
          width="200%"
          height="200%"
          colorInterpolationFilters="sRGB"
        >
          <feDropShadow dx="0" dy="4" stdDeviation="3.5" floodColor={spec.shadow} floodOpacity="0.22" />
        </filter>
        {renderExtraDefs(identity, spec, p)}
      </defs>
      <g clipPath={`url(#${p("tile")})`}>
        <path d={SQUIRCLE_PATH} fill={`url(#${p("color")})`} />
        <path d={SQUIRCLE_PATH} fill={`url(#${p("mesh-a")})`} />
        <path d={SQUIRCLE_PATH} fill={`url(#${p("mesh-b")})`} />
        {renderForeground(identity, spec, p)}
        <path d={SQUIRCLE_PATH} stroke={`url(#${p("rim")})`} strokeWidth={2} />
      </g>
    </svg>
  );
}
