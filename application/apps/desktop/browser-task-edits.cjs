// Isolated task-window preload. Report a one-way "document edited" signal,
// never the field, its contents, or an API exposed to the website.
const { ipcRenderer } = require("electron");

if (process.isMainFrame) {
  const report = () => {
    for (const type of ["input", "change", "drop"])
      window.removeEventListener(type, report, true);
    ipcRenderer.send("browser:task-edited");
  };
  for (const type of ["input", "change", "drop"])
    window.addEventListener(type, report, true);
}
