import { AppWindow } from "lucide-react";
import type { BrowserBrand } from "../../../packages/browser-edge/src/presentation.js";
import chrome from "./assets/browser-brands/chrome.png";
import edge from "./assets/browser-brands/edge.png";
import firefox from "./assets/browser-brands/firefox.png";
import opera from "./assets/browser-brands/opera.png";
import safari from "./assets/browser-brands/safari.png";

const icons = {
  Chrome: chrome,
  Edge: edge,
  Firefox: firefox,
  Opera: opera,
  Safari: safari,
} satisfies Record<BrowserBrand, string>;

export function ComposerBrowserIcon({
  brand,
  online,
}: {
  brand?: BrowserBrand;
  online?: boolean;
}) {
  return brand ? (
    <img
      src={icons[brand]}
      alt=""
      width={16}
      height={16}
      className="composer-target-icon composer-browser-brand"
      data-browser-brand={brand}
      data-online={online}
    />
  ) : (
    <AppWindow
      className="composer-target-icon"
      data-online={online}
      aria-hidden="true"
    />
  );
}
