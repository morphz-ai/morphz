import { expect, type Page } from "@playwright/test";

/** Launch can restore an existing original on the shared test Center. */
export async function showScriptLibrary(page: Page) {
  const search = page.getByLabel("查找剧本", { exact: true });
  const allScripts = page.getByRole("button", {
    name: "全部剧本",
    exact: true,
  });
  await expect(search.or(allScripts)).toBeVisible();
  if (await allScripts.isVisible()) await allScripts.click();
  await expect(search).toBeVisible();
}

/** The real Studio's compact auxiliary controls, not hidden tab click hacks. */
export async function selectScriptOption(page: Page, name: string | RegExp) {
  const control = page.getByRole("button", {
    name,
    exact: typeof name === "string",
  });
  if (!(await control.isVisible()))
    await page.getByRole("button", { name: /^(文稿选项|剧本选项)$/ }).click();
  await control.click();
}
