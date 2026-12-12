import type { ReactNode } from "react";
import type { ApplicationIdentity } from "./application-identity.js";

/** Continuous squircle tile shared by all 11 bundled Morphz applications. */
const SQUIRCLE_PATH =
  "M64 0C88 0 100 0 110 5.5C116 8.8 119.2 12 122.5 18C128 28 128 40 128 64S128 100 122.5 110C119.2 116 116 119.2 110 122.5C100 128 88 128 64 128S28 128 18 122.5C12 119.2 8.8 116 5.5 110C0 100 0 88 0 64S0 28 5.5 18C8.8 12 12 8.8 18 5.5C28 0 40 0 64 0Z";

type EmblemSpec = {
  field: readonly [string, string, string];
  sun: string;
  useFold?: boolean;
  usePearl?: boolean;
};

const EMBLEM_SPECS: Record<ApplicationIdentity, EmblemSpec> = {
  dialogue: {
    field: ["#54d2ff", "#1a96ff", "#1458e0"],
    sun: "#e6ffff",
    usePearl: true,
  },
  inbox: {
    field: ["#ff9060", "#ff5557", "#d72352"],
    sun: "#fff2bb",
    usePearl: true,
  },
  objects: {
    field: ["#998aff", "#6353ee", "#3f28b5"],
    sun: "#e6ffff",
  },
  projects: {
    field: ["#62e4af", "#1fbb85", "#007561"],
    sun: "#e8ffb4",
    useFold: true,
  },
  terminal: {
    field: ["#566883", "#2b354e", "#10172a"],
    sun: "#d5f3ff",
  },
  monitor: {
    field: ["#127b98", "#095066", "#072439"],
    sun: "#b8ffff",
  },
  cognition: {
    field: ["#667dff", "#3544c2", "#251665"],
    sun: "#bcfcff",
  },
  browser: {
    field: ["#38bdf8", "#1d6ce0", "#122f8a"],
    sun: "#e6fbff",
  },
  reader: {
    field: ["#ffca50", "#ff902b", "#eb5018"],
    sun: "#ffffcf",
    useFold: true,
  },
  studio: {
    field: ["#d899ff", "#9951fa", "#5a21bc"],
    sun: "#fff8fc",
    useFold: true,
    usePearl: true,
  },
  writing: {
    field: ["#56ead2", "#0bb7a8", "#006c79"],
    sun: "#f0ffd6",
  },
};

function renderExtraDefs(identity: ApplicationIdentity, p: (name: string) => string): ReactNode {
  switch (identity) {
    case "dialogue":
      return (
        <>
          <linearGradient id={p("reply")} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#ceffff" />
            <stop offset="0.5" stopColor="#79deff" />
            <stop offset="1" stopColor="#50abff" />
          </linearGradient>
          <linearGradient id={p("dot")} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#1653dc" />
            <stop offset="1" stopColor="#2a9aff" />
          </linearGradient>
        </>
      );
    case "objects":
      return (
        <>
          <linearGradient id={p("page-a")} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#4035de" />
            <stop offset="0.5" stopColor="#768aff" />
            <stop offset="1" stopColor="#56dfff" />
          </linearGradient>
          <linearGradient id={p("page-b")} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#7479fb" />
            <stop offset="0.5" stopColor="#a7adff" />
            <stop offset="1" stopColor="#c7faff" />
          </linearGradient>
          <linearGradient id={p("page-c")} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#ffffff" />
            <stop offset="0.5" stopColor="#f9faff" />
            <stop offset="1" stopColor="#e1eaff" />
          </linearGradient>
        </>
      );
    case "projects":
      return (
        <>
          <linearGradient id={p("tab")} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#c9fff0" />
            <stop offset="0.5" stopColor="#49ddad" />
            <stop offset="1" stopColor="#0c8c75" />
          </linearGradient>
          <linearGradient id={p("front")} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#ffffff" />
            <stop offset="0.5" stopColor="#8ef7d9" />
            <stop offset="1" stopColor="#2cd3aa" />
          </linearGradient>
        </>
      );
    case "terminal":
      return (
        <linearGradient id={p("screen")} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#27354a" />
          <stop offset="0.5" stopColor="#111727" />
          <stop offset="1" stopColor="#090e1c" />
        </linearGradient>
      );
    case "monitor":
      return (
        <>
          <linearGradient id={p("signal")} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#64ffdb" stopOpacity="0.85" />
            <stop offset="0.5" stopColor="#35ffc3" stopOpacity="0.43" />
            <stop offset="1" stopColor="#4bf6ff" stopOpacity="0" />
          </linearGradient>
          <linearGradient id={p("current")} x1="0" y1="0.5" x2="1" y2="0.5">
            <stop offset="0" stopColor="#70edff" />
            <stop offset="0.5" stopColor="#bfffff" />
            <stop offset="1" stopColor="#aaff92" />
          </linearGradient>
        </>
      );
    case "cognition":
      return (
        <>
          <linearGradient id={p("wing")} x1="0.2" y1="0" x2="0.7" y2="1">
            <stop offset="0" stopColor="#cfffff" />
            <stop offset="0.3333" stopColor="#84faff" />
            <stop offset="0.6667" stopColor="#32cbe8" />
            <stop offset="1" stopColor="#9a89ff" />
          </linearGradient>
          <linearGradient id={p("tail")} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#786efe" />
            <stop offset="0.5" stopColor="#b2c7ff" />
            <stop offset="1" stopColor="#e3f5ff" />
          </linearGradient>
        </>
      );
    case "browser":
      return (
        <>
          <radialGradient id={p("ocean")} cx="0.32" cy="0.22" r="0.88">
            <stop offset="0" stopColor="#4de2ff" />
            <stop offset="0.5" stopColor="#1d7ff2" />
            <stop offset="1" stopColor="#0c39a8" />
          </radialGradient>
          <linearGradient id={p("needle-n")} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#ff9166" />
            <stop offset="1" stopColor="#ff3b60" />
          </linearGradient>
          <linearGradient id={p("needle-s")} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#ffffff" />
            <stop offset="1" stopColor="#bfd8fa" />
          </linearGradient>
        </>
      );
    case "reader":
      return (
        <>
          <linearGradient id={p("leaf-a")} x1="0" y1="0.5" x2="1" y2="0.5">
            <stop offset="0" stopColor="#fff7df" />
            <stop offset="0.3333" stopColor="#ffffff" />
            <stop offset="0.6667" stopColor="#fff9e5" />
            <stop offset="1" stopColor="#f5c182" />
          </linearGradient>
          <linearGradient id={p("leaf-b")} x1="0" y1="0.5" x2="1" y2="0.5">
            <stop offset="0" stopColor="#fff7df" />
            <stop offset="0.3333" stopColor="#ffffff" />
            <stop offset="0.6667" stopColor="#fffdf6" />
            <stop offset="1" stopColor="#f5d2a5" />
          </linearGradient>
          <linearGradient id={p("ribbon")} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#d63322" />
            <stop offset="0.5" stopColor="#ff6745" />
            <stop offset="1" stopColor="#ef3423" />
          </linearGradient>
        </>
      );
    case "studio":
      return (
        <linearGradient id={p("slate")} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#534881" />
          <stop offset="1" stopColor="#241344" />
        </linearGradient>
      );
    case "writing":
      return (
        <>
          <linearGradient id={p("plume")} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#ffffff" />
            <stop offset="0.5" stopColor="#ffffff" />
            <stop offset="1" stopColor="#e0ffff" />
          </linearGradient>
          <linearGradient id={p("under")} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#deffff" />
            <stop offset="0.5" stopColor="#8fede4" />
            <stop offset="1" stopColor="#5ad4ce" />
          </linearGradient>
          <linearGradient id={p("tip")} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#ffe794" />
            <stop offset="0.5" stopColor="#ffa525" />
            <stop offset="1" stopColor="#fff2ad" />
          </linearGradient>
        </>
      );
    case "inbox":
      return (
        <linearGradient id={p("progress")} x1="0" y1="0" x2=".65" y2="1">
          <stop offset="0" stopColor="#fff2c8" />
          <stop offset="1" stopColor="#ff98af" />
        </linearGradient>
      );
  }
}

function renderForeground(identity: ApplicationIdentity, p: (name: string) => string): ReactNode {
  switch (identity) {
    case "dialogue":
      return (
        <>
          <g filter={`url(#${p("lift")})`}>
            <path
              d="M63 25H82C99 25 110 36 110 51C110 60 106 67 100 72L103 83Q103 86 100 85L85 77H63C47 77 37 66 37 51S47 25 63 25Z"
              fill={`url(#${p("reply")})`}
              stroke="#dcffff"
              strokeWidth="1.2"
            />
          </g>
          <g filter={`url(#${p("lift")})`}>
            <path
              d="M46 43H65C82 43 94 54 94 70S82 97 65 97H47L29 106Q26 107 27 104L30 92C22 87 18 80 18 70C18 54 30 43 46 43Z"
              fill={`url(#${p("pearl")})`}
              stroke="#ffffff"
              strokeWidth="1"
            />
          </g>
          <circle cx="39" cy="70" r="5.2" fill={`url(#${p("dot")})`} />
          <circle cx="56" cy="70" r="5.2" fill={`url(#${p("dot")})`} />
          <circle cx="73" cy="70" r="5.2" fill={`url(#${p("dot")})`} />
        </>
      );
    case "inbox":
      return (
        <g filter={`url(#${p("lift")})`}>
          <path d="M102 65A39 39 0 1 1 77 27" stroke={`url(#${p("progress")})`} strokeWidth="10" />
          <path d="M40 66L57 82L104 32" stroke={`url(#${p("pearl")})`} strokeWidth="13" />
        </g>
      );
    case "objects":
      return (
        <g filter={`url(#${p("lift")})`}>
          <rect x="23" y="27" width="66" height="75" rx="9" transform="rotate(-14 56 64)" fill={`url(#${p("page-b")})`} />
          <rect x="33" y="20" width="67" height="80" rx="10" fill="#bdf7ff" />
          <g transform="rotate(11 69 68)">
            <rect x="36" y="28" width="68" height="80" rx="10" fill={`url(#${p("page-c")})`} />
            <rect x="43" y="35" width="54" height="43" rx="6" fill={`url(#${p("page-a")})`} />
            <circle cx="83" cy="47" r="6" fill="#fff8b1" />
            <path d="M43 67L56 55Q58 53 60 55L69 65L76 59Q78 57 80 59L97 73Q97 78 91 78H49Q43 78 43 72Z" fill="#eef4ff" />
            <path d="M47 90H76" stroke="#695ae5" strokeWidth="5" />
          </g>
        </g>
      );
    case "projects":
      return (
        <g filter={`url(#${p("lift")})`}>
          <path
            d="M18 40Q18 30 28 30H46Q51 30 54 34L60 40H100Q110 40 110 50V87Q110 98 99 98H29Q18 98 18 87Z"
            fill={`url(#${p("tab")})`}
            stroke="#c6ffeb"
            strokeWidth="1"
          />
          <g transform="rotate(-6 64 63)">
            <rect x="28" y="43" width="71" height="47" rx="5" fill="#ffcf70" />
          </g>
          <g filter={`url(#${p("fold")})`}>
            <rect x="26" y="46" width="76" height="39" rx="4" fill="#f5fff9" />
          </g>
          <g filter={`url(#${p("fold")})`}>
            <path
              d="M18 59Q17 52 25 52H103Q111 52 110 59L107 89Q106 98 97 98H31Q22 98 21 89Z"
              fill={`url(#${p("front")})`}
              stroke="#effffd"
              strokeWidth="1"
            />
          </g>
          <rect x="31" y="64" width="27" height="6" rx="3" fill="#099377" />
        </g>
      );
    case "terminal":
      return (
        <>
          <g filter={`url(#${p("lift")})`}>
            <rect
              x="13.5"
              y="24.5"
              width="101"
              height="79"
              rx="13"
              fill={`url(#${p("screen")})`}
              stroke="#96abc1"
              strokeWidth="1.4"
            />
            <path d="M15 44H113" opacity="0.28" stroke="#a5bddd" strokeWidth="1" />
            <circle cx="26" cy="35" r="3.1" fill="#fb8071" />
            <circle cx="36" cy="35" r="3.1" fill="#ffcb66" />
            <circle cx="46" cy="35" r="3.1" fill="#61de9e" />
          </g>
          <path d="M33 56L54 73L33 90" stroke="#ddf5ff" strokeWidth="10" />
          <path d="M68 89H93" stroke="#63ffcd" strokeWidth="10" />
        </>
      );
    case "monitor":
      return (
        <>
          <path d="M22 17V111M17 22H111" opacity="0.17" stroke="#6ef8f4" strokeWidth="1" />
          <path d="M36 17V111M17 36H111" opacity="0.17" stroke="#6ef8f4" strokeWidth="1" />
          <path d="M50 17V111M17 50H111" opacity="0.17" stroke="#6ef8f4" strokeWidth="1" />
          <path d="M64 17V111M17 64H111" opacity="0.17" stroke="#6ef8f4" strokeWidth="1" />
          <path d="M78 17V111M17 78H111" opacity="0.17" stroke="#6ef8f4" strokeWidth="1" />
          <path d="M92 17V111M17 92H111" opacity="0.17" stroke="#6ef8f4" strokeWidth="1" />
          <path d="M106 17V111M17 106H111" opacity="0.17" stroke="#6ef8f4" strokeWidth="1" />
          <path d="M14 75C27 75 26 44 37 44S47 90 58 90S72 29 84 29S93 68 110 68V112H14Z" fill={`url(#${p("signal")})`} />
          <g filter={`url(#${p("lift")})`}>
            <path d="M14 75C27 75 26 44 37 44S47 90 58 90S72 29 84 29S93 68 110 68" opacity="0.55" stroke="#016473" strokeWidth="10" />
            <path d="M14 75C27 75 26 44 37 44S47 90 58 90S72 29 84 29S93 68 110 68" stroke={`url(#${p("current")})`} strokeWidth="6.6" />
          </g>
          <circle cx="110" cy="68" r="6.4" fill="#ffffff" stroke="#49ffcb" strokeWidth="2" />
        </>
      );
    case "cognition":
      return (
        <g filter={`url(#${p("lift")})`}>
          <path
            d="M60 59C51 43 36 31 21 27C16 26 14 29 15 36C17 51 21 62 34 68C27 74 26 86 32 95C38 103 50 100 60 78Z"
            fill={`url(#${p("wing")})`}
            stroke="#cbfaff"
            strokeWidth="1.3"
          />
          <path d="M60 66L34 68Q23 74 32 95Q44 111 60 78Z" fill={`url(#${p("tail")})`} />
          <path
            d="M23 37L42 49L64 69L34 68L42 49M64 69L39 89L34 68"
            opacity="0.86"
            stroke="#202580"
            strokeWidth="3.8"
          />
          <circle cx="24" cy="38" r="4.4" fill="#252579" />
          <circle cx="24" cy="38" r="2.464" fill="#ffffff" />
          <circle cx="42" cy="49" r="5.7" fill="#252579" />
          <circle cx="42" cy="49" r="3.192" fill="#ffffff" />
          <circle cx="35" cy="68" r="4.7" fill="#252579" />
          <circle cx="35" cy="68" r="2.632" fill="#ffffff" />
          <circle cx="39" cy="89" r="5.2" fill="#252579" />
          <circle cx="39" cy="89" r="2.912" fill="#ffffff" />
          <g transform="translate(128 0) scale(-1 1)">
            <path
              d="M60 59C51 43 36 31 21 27C16 26 14 29 15 36C17 51 21 62 34 68C27 74 26 86 32 95C38 103 50 100 60 78Z"
              fill={`url(#${p("wing")})`}
              stroke="#cbfaff"
              strokeWidth="1.3"
            />
            <path d="M60 66L34 68Q23 74 32 95Q44 111 60 78Z" fill={`url(#${p("tail")})`} />
            <path
              d="M23 37L42 49L64 69L34 68L42 49M64 69L39 89L34 68"
              opacity="0.86"
              stroke="#202580"
              strokeWidth="3.8"
            />
            <circle cx="24" cy="38" r="4.4" fill="#252579" />
            <circle cx="24" cy="38" r="2.464" fill="#ffffff" />
            <circle cx="42" cy="49" r="5.7" fill="#252579" />
            <circle cx="42" cy="49" r="3.192" fill="#ffffff" />
            <circle cx="35" cy="68" r="4.7" fill="#252579" />
            <circle cx="35" cy="68" r="2.632" fill="#ffffff" />
            <circle cx="39" cy="89" r="5.2" fill="#252579" />
            <circle cx="39" cy="89" r="2.912" fill="#ffffff" />
          </g>
          <circle cx="64" cy="69" r="8.8" fill="#ffffff" stroke="#242783" strokeWidth="3.8" />
          <circle cx="64" cy="69" r="4" fill="#38c9ff" />
        </g>
      );
    case "browser":
      return (
        <>
          {/* Translucent glass bezel + deep meridian globe, simplified for crisp 16px/22px rendering */}
          <g filter={`url(#${p("lift")})`}>
            <circle
              cx="64"
              cy="64"
              r="45"
              fill="#dff8ff"
              fillOpacity="0.18"
              stroke="#e4f8ff"
              strokeOpacity="0.82"
              strokeWidth="2"
            />
            <circle cx="64" cy="64" r="39" fill={`url(#${p("ocean")})`} />
          </g>
          <path
            d="M25 64H103M64 25V103M64 25C36 41 36 87 64 103C92 87 92 41 64 25ZM31 44Q64 56 97 44M31 84Q64 72 97 84"
            opacity="0.58"
            stroke="#c4fcff"
            strokeWidth="2.1"
          />
          <path
            d="M64 27V33M64 95V101M27 64H33M95 64H101"
            opacity="0.92"
            stroke="#ffffff"
            strokeWidth="2.6"
          />
          <g transform="rotate(35 64 64)">
            <g filter={`url(#${p("lift")})`}>
              <path
                d="M64 24L75 64L64 104L53 64Z"
                fill="#ffffff"
                stroke="#ffffff"
                strokeWidth="1.4"
              />
              <path d="M64 24L75 64H53Z" fill={`url(#${p("needle-n")})`} />
              <path d="M64 104V64H75Z" fill={`url(#${p("needle-s")})`} />
              <circle cx="64" cy="64" r="7.2" fill="#ffffff" stroke="#133380" strokeWidth="2.4" />
              <circle cx="64" cy="64" r="3.6" fill="#2ee6ff" />
            </g>
          </g>
        </>
      );
    case "reader":
      return (
        <g filter={`url(#${p("lift")})`}>
          <path
            d="M15 40Q15 37 19 37Q42 33 64 44Q86 33 109 37Q113 37 113 40V93Q113 97 109 96Q87 92 69 101Q64 105 59 101Q41 92 19 96Q15 97 15 93Z"
            fill="#af3818"
            stroke="#ffd38c"
            strokeWidth="1.5"
          />
          <path d="M19 38Q42 32 64 44Q86 32 109 38V93Q86 88 64 99Q42 88 19 93Z" fill="#ffd38c" />
          <path
            d="M23 35Q23 32 26 31Q44 26 64 39V96Q45 84 26 89Q23 90 23 87Z"
            fill={`url(#${p("leaf-a")})`}
          />
          <g transform="translate(128 0) scale(-1 1)">
            <path
              d="M23 35Q23 32 26 31Q44 26 64 39V96Q45 84 26 89Q23 90 23 87Z"
              fill={`url(#${p("leaf-b")})`}
            />
          </g>
          <path d="M64 40V95" opacity="0.36" stroke="#b85823" strokeWidth="1" />
          <path d="M24 33Q43 26 64 39Q82 27 104 32" stroke="#ffffff" strokeWidth="1.6" />
          <g filter={`url(#${p("fold")})`}>
            <path d="M81 31Q87 29 93 29.5V64L87 58L81 65Z" fill={`url(#${p("ribbon")})`} />
          </g>
        </g>
      );
    case "studio":
      return (
        <g filter={`url(#${p("lift")})`}>
          <rect
            x="23"
            y="49"
            width="82"
            height="56"
            rx="9"
            fill={`url(#${p("pearl")})`}
            stroke="#ffffff"
            strokeWidth="1"
          />
          <rect x="23" y="49" width="82" height="12" rx="1" fill="#271657" />
          <path d="M32 49h11l8 12h-11Z" fill="#eeeaff" />
          <path d="M55 49h11l8 12h-11Z" fill="#eeeaff" />
          <path d="M78 49h11l8 12h-11Z" fill="#eeeaff" />
          <path d="M35 72H56M52 83H88M52 93H77" stroke="#7740dc" strokeWidth="4.5" />
          <g transform="rotate(-14 23 48)">
            <g filter={`url(#${p("fold")})`}>
              <rect
                x="22"
                y="33"
                width="84"
                height="15"
                rx="3"
                fill={`url(#${p("slate")})`}
                stroke="#e4cbff"
                strokeWidth="1"
              />
              <path d="M41 33h11l-9 15h-11Z" fill="#ffffff" />
              <path d="M64 33h11l-9 15h-11Z" fill="#ffffff" />
              <path d="M87 33h11l-9 15h-11Z" fill="#ffffff" />
            </g>
          </g>
          <circle cx="29" cy="49" r="4.7" fill="#9884cd" stroke="#ded2ff" strokeWidth="1" />
          <circle cx="29" cy="49" r="2" fill="#ffffff" />
        </g>
      );
    case "writing":
      return (
        <>
          <path
            d="M21 98C26 89 39 88 38 93C36 101 23 105 27 99C32 91 45 100 52 99C65 97 60 90 72 92Q84 94 99 92"
            opacity="0.84"
            stroke="#034664"
            strokeWidth="3.4"
          />
          <g filter={`url(#${p("lift")})`}>
            <path
              d="M34 86C41 63 53 37 80 27Q94 21 107 20Q106 40 94 52L82 56L90 56Q84 64 74 69L63 70L69 72Q57 80 34 86Z"
              fill={`url(#${p("plume")})`}
              stroke="#f6ffff"
              strokeWidth="1"
            />
            <path
              d="M34 86Q68 48 107 20Q106 40 94 52L82 56L90 56Q84 64 74 69L63 70L69 72Q57 80 34 86Z"
              fill={`url(#${p("under")})`}
            />
            <path d="M28 95Q59 49 98 27" opacity="0.64" stroke="#08797a" strokeWidth="2.4" />
            <path d="M28 93Q59 48 98 27" stroke="#ffffff" strokeWidth="2.2" />
            <path d="M25 98L32 77L44 85Z" fill={`url(#${p("tip")})`} />
            <path d="M26 97L34 86" stroke="#8a5214" strokeWidth="1.7" />
            <circle cx="34" cy="86" r="1.85" fill="#855117" />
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
  // Keep the original dialogue painting. The other glyphs need a deeper
  // midtone to stay legible against the highlight at Dock scale.
  const inset = identity !== "dialogue";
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
        <linearGradient id={p("color")} x1=".34" y1="0" x2=".63" y2="1">
          <stop offset="0" stopColor={spec.field[0]} />
          <stop offset="0.5" stopColor={spec.field[1]} />
          <stop offset="1" stopColor={spec.field[2]} />
        </linearGradient>
        <clipPath id={p("tile")}>
          <path d={SQUIRCLE_PATH} />
        </clipPath>
        <filter
          id={p("lift")}
          x="-60%"
          y="-65%"
          width="220%"
          height="240%"
          colorInterpolationFilters="sRGB"
        >
          <feDropShadow dx="0" dy="5" stdDeviation="4" floodColor="#080b30" floodOpacity="0.29" />
        </filter>
        {spec.useFold && (
          <filter
            id={p("fold")}
            x="-60%"
            y="-65%"
            width="220%"
            height="240%"
            colorInterpolationFilters="sRGB"
          >
            <feDropShadow dx="0" dy="2" stdDeviation="1.65" floodColor="#080b30" floodOpacity="0.29" />
          </filter>
        )}
        <radialGradient id={p("sun")} cx="0.28" cy="-0.12" r="0.83">
          <stop offset="0" stopColor={spec.sun} stopOpacity="0.44" />
          <stop offset="1" stopColor={spec.sun} stopOpacity="0" />
        </radialGradient>
        <radialGradient id={p("bounce")} cx="0.74" cy="1.28" r="0.59">
          <stop offset="0" stopColor={spec.sun} stopOpacity="0.16" />
          <stop offset="1" stopColor={spec.sun} stopOpacity="0" />
        </radialGradient>
        <radialGradient id={p("edge")} cx="0.5" cy="0.38" r="0.75">
          <stop offset="0" stopColor="#080935" stopOpacity="0" />
          <stop offset="0.7" stopColor="#080935" stopOpacity="0" />
          <stop offset="1" stopColor="#080935" stopOpacity="0.13" />
        </radialGradient>
        <linearGradient id={p("rim")} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#ffffff" stopOpacity="0.7" />
          <stop offset="0.2" stopColor="#ffffff" stopOpacity="0.27" />
          <stop offset="0.67" stopColor="#ffffff" stopOpacity="0.1" />
          <stop offset="1" stopColor="#ffffff" stopOpacity="0.19" />
        </linearGradient>
        {spec.usePearl && (
          <linearGradient id={p("pearl")} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#ffffff" />
            <stop offset="0.4" stopColor="#ffffff" />
            <stop offset="1" stopColor="#e5f0ff" />
          </linearGradient>
        )}
        {inset && (
          <linearGradient id={p("depth")} x1=".15" y1="0" x2=".6" y2="1">
            <stop offset="0" stopColor="#131932" stopOpacity="0.08" />
            <stop offset=".6" stopColor="#0d0926" stopOpacity="0.47" />
            <stop offset="1" stopColor="#0d0926" stopOpacity="0.08" />
          </linearGradient>
        )}
        {renderExtraDefs(identity, p)}
      </defs>
      <g clipPath={`url(#${p("tile")})`}>
        <path d={SQUIRCLE_PATH} fill={`url(#${p("color")})`} />
        <path d={SQUIRCLE_PATH} fill={`url(#${p("sun")})`} />
        <path d={SQUIRCLE_PATH} fill={`url(#${p("bounce")})`} />
        <path d={SQUIRCLE_PATH} fill={`url(#${p("edge")})`} />
        {inset && <path d={SQUIRCLE_PATH} fill={`url(#${p("depth")})`} />}
        {renderForeground(identity, p)}
        <path d={SQUIRCLE_PATH} stroke={`url(#${p("rim")})`} strokeWidth={inset ? 4 : 2.5} />
      </g>
    </svg>
  );
}
