export function SkyBackdrop() {
  return (
    <div className="os-sky-art" aria-hidden="true">
      <svg className="os-sky-art__left" viewBox="0 0 420 260" fill="none">
        <defs>
          <pattern id="sky-dither-l" width="6" height="6" patternUnits="userSpaceOnUse">
            <rect x="0" y="0" width="2" height="2" fill="currentColor" opacity="0.28" />
            <rect x="3" y="3" width="2" height="2" fill="currentColor" opacity="0.18" />
          </pattern>
        </defs>
        <path
          d="M-20 198 C14 148 56 122 108 122 C136 86 184 72 232 92 C264 78 308 92 328 128 C362 132 392 154 402 184 L402 216 L-20 216 Z"
          fill="url(#sky-dither-l)"
        />
        <line x1="0" y1="168" x2="360" y2="168" stroke="currentColor" strokeOpacity="0.24" strokeWidth="1" />
        <line x1="112" y1="40" x2="112" y2="232" stroke="currentColor" strokeOpacity="0.22" strokeWidth="1" />
        <g stroke="currentColor" strokeOpacity="0.32" strokeWidth="1">
          <line x1="64" y1="162" x2="64" y2="168" />
          <line x1="88" y1="164" x2="88" y2="168" />
          <line x1="136" y1="164" x2="136" y2="168" />
          <line x1="160" y1="162" x2="160" y2="168" />
          <line x1="184" y1="164" x2="184" y2="168" />
          <line x1="208" y1="162" x2="208" y2="168" />
          <line x1="232" y1="164" x2="232" y2="168" />
          <line x1="256" y1="162" x2="256" y2="168" />
        </g>
      </svg>

      <svg className="os-sky-art__right" viewBox="0 0 420 260" fill="none">
        <defs>
          <pattern id="sky-dither-r" width="6" height="6" patternUnits="userSpaceOnUse">
            <rect x="0" y="0" width="2" height="2" fill="currentColor" opacity="0.28" />
            <rect x="3" y="3" width="2" height="2" fill="currentColor" opacity="0.18" />
          </pattern>
        </defs>
        <path
          d="M40 182 C54 146 92 126 136 128 C164 88 220 74 274 96 C308 78 364 86 392 122 L430 122 L430 212 L40 212 Z"
          fill="url(#sky-dither-r)"
        />
        <line x1="48" y1="132" x2="420" y2="132" stroke="currentColor" strokeOpacity="0.24" strokeWidth="1" />
        <line x1="308" y1="26" x2="308" y2="230" stroke="currentColor" strokeOpacity="0.22" strokeWidth="1" />
        <g stroke="currentColor" strokeOpacity="0.32" strokeWidth="1">
          <line x1="140" y1="126" x2="140" y2="132" />
          <line x1="164" y1="128" x2="164" y2="132" />
          <line x1="188" y1="126" x2="188" y2="132" />
          <line x1="212" y1="128" x2="212" y2="132" />
          <line x1="236" y1="126" x2="236" y2="132" />
          <line x1="260" y1="128" x2="260" y2="132" />
          <line x1="284" y1="126" x2="284" y2="132" />
          <line x1="332" y1="126" x2="332" y2="132" />
          <line x1="356" y1="128" x2="356" y2="132" />
        </g>
      </svg>
    </div>
  );
}
