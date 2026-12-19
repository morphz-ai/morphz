import { useMemo } from "react";
import { encode } from "uqr";
import { t, useLocale } from "../i18n/index.js";

/** Renders any QR URL payload as a crisp single-path inline SVG with an ISO quiet zone. */
export function QrCodeSvg({
  value,
  label,
  size = 220,
}: {
  value: string;
  label?: string;
  size?: number;
}) {
  useLocale();
  const resolvedLabel = label ?? t("channels.qr.defaultLabel");
  const isImageData = value.startsWith("data:image/");

  const encoded = useMemo(() => {
    if (isImageData) {
      return { ok: true as const, viewSize: 0, path: "" };
    }
    try {
      const matrix = encode(value, { ecc: "M", border: 4 });
      const parts: string[] = [];
      for (let y = 0; y < matrix.size; y++) {
        const row = matrix.data[y]!;
        let x = 0;
        while (x < matrix.size) {
          if (!row[x]) {
            x++;
            continue;
          }
          const start = x;
          while (x < matrix.size && row[x]) {
            x++;
          }
          parts.push(`M${start} ${y}h${x - start}v1H${start}z`);
        }
      }
      return { ok: true as const, viewSize: matrix.size, path: parts.join("") };
    } catch {
      return { ok: false as const, viewSize: 0, path: "" };
    }
  }, [value, isImageData]);

  if (isImageData) {
    return (
      <div className="channel-qr-stage bg-white text-black">
        <img
          src={value}
          alt={resolvedLabel}
          width={size}
          height={size}
          className="block"
        />
      </div>
    );
  }

  if (!encoded.ok) {
    return (
      <p className="channel-qr-placeholder" role="alert">
        {t("channels.qr.renderFailed")}
      </p>
    );
  }

  return (
    <div className="channel-qr-stage bg-white text-black">
      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${encoded.viewSize} ${encoded.viewSize}`}
        role="img"
        aria-label={resolvedLabel}
        shapeRendering="crispEdges"
      >
        <path d={encoded.path} fill="currentColor" />
      </svg>
    </div>
  );
}
