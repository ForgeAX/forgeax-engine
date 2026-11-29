/** Follow the panel's enabled import action before supplying saved content. */
export async function importRuntimeContent(page, panel, files) {
  const chooser = page.waitForEvent('filechooser');
  await panel.getByRole('button', { name: 'Import content', exact: true }).click();
  await (await chooser).setFiles(files);
}

/** Register the native download listener before the single actionable click. */
export async function saveRuntimeContent(page, panel, options = {}) {
  const button = panel.getByRole('button', { name: 'Save content', exact: true });
  const [download] = await Promise.all([
    page.waitForEvent('download', options),
    button.click(),
  ]);
  return download;
}

/** Open the optional runtime tools through the Content Browser menu. */
export async function openRuntimeContent(page) {
  await page.getByRole('button', { name: 'Content Browser settings', exact: true }).click();
  await page.getByRole('button', { name: 'Runtime asset tools', exact: true }).click();
}
