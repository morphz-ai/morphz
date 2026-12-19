import { t } from "./i18n/index.js";

const notice = document.querySelector("output")!;
for (const row of document.querySelectorAll(".addresses > div")) {
  const code = row.querySelector("code")!;
  const button = row.querySelector("button")!;
  let reset: number | undefined;
  button.onclick = async () => {
    const address = code.textContent;
    try {
      await navigator.clipboard.writeText(address);
      notice.textContent = t("common_a.browserExtension.copiedNotice", {
        address,
      });
      button.textContent = t("common_a.browserExtension.copied");
    } catch {
      window.getSelection()?.selectAllChildren(code);
      notice.textContent = t("common_a.browserExtension.manualCopyNotice");
      button.textContent = t("common_a.browserExtension.manualCopy");
    }
    clearTimeout(reset);
    reset = window.setTimeout(
      () => (button.textContent = t("common_a.browserExtension.copy")),
      2000,
    );
  };
}
