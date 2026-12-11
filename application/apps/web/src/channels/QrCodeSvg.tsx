import { useMemo } from "react";
import { encode } from "uqr";

/** Renders any QR URL payload as a crisp single-path inline SVG with an ISO quiet zone. */
export function QrCodeSvg({
  value,
  label = "扫码登录二维码",
  size = 220,
}: {
  value: string;
  label?: string;
  size?: number;
}) {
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
          alt={label}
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
        无法渲染该登录二维码，请刷新二维码重试。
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
        aria-label={label}
        shapeRendering="crispEdges"
      >
        <path d={encoded.path} fill="currentColor" />
      </svg>
    </div>
  );
}
