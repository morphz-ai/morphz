import { BrandMark } from "./BrandMark.js";
import { t, useLocale } from "./i18n/index.js";

/** Product-family navigation belongs to Web chrome, not the embedded Desktop app. */
function publishedDestination(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))) {
      return url.toString();
    }
  } catch {
    // A site without a verified public deployment must not offer a dead link.
  }
  return null;
}

export function ProductBridge({ productHomeUrl, officialUrl }: { productHomeUrl?: string; officialUrl?: string }) {
  useLocale();
  const productHome = publishedDestination(productHomeUrl);
  const official = publishedDestination(officialUrl);
  return (
    <div className="product-bridge" aria-label={t("shell.productBridge.ariaLabel")}>
      <span><BrandMark /> {t("shell.productBridge.currentMyAgent")}</span>
      {productHome ? <a href={productHome} target="_blank" rel="noopener noreferrer">{t("shell.productBridge.productAndOss")} <b aria-hidden="true">↗</b></a> : <small>{t("shell.productBridge.productHomePending")}</small>}
      {official && <a href={official} target="_blank" rel="noopener noreferrer">{t("shell.productBridge.officialMorphz")} <b aria-hidden="true">↗</b></a>}
      <small>{t("shell.productBridge.isolationNote")}</small>
    </div>
  );
}
