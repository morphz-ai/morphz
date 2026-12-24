export async function importReaderSmokeFile(page, file) {
  await page.getByRole("region", { name: "阅读书库", exact: true }).waitFor();
  // The persistent import button is portaled into the topbar while the
  // empty-state CTA uses a distinct label ("导入第一份读物").
  const [picker] = await Promise.all([
    page.waitForEvent("filechooser", { timeout: 10_000 }),
    page
      .getByRole("button", { name: "导入读物", exact: true })
      .click({ timeout: 10_000 }),
  ]);
  await picker.setFiles(file);
}
