export async function importReaderSmokeFile(page, file) {
  const library = page.getByRole("region", { name: "阅读书库", exact: true });
  // The empty-state CTA has the same name. Exercise the persistent library
  // action without making click success depend on whether the catalog is empty.
  const [picker] = await Promise.all([
    page.waitForEvent("filechooser", { timeout: 10_000 }),
    library
      .locator(".reader-library-header")
      .getByRole("button", { name: "导入读物", exact: true })
      .click({ timeout: 10_000 }),
  ]);
  await picker.setFiles(file);
}
