// Opens a file in the editor: in the tab's editor pane if it has one, else a new pane beside
// the focused one (or a new tab when no pane has focus). Shared by link.js and other mods.
import { focused, panes, run, setShared } from "herdr";

export function openInEditor({ path, on = null, line = null, column = null, tab = null, pane = null }) {
  const f = focused();
  tab ??= f?.tab ?? null;
  pane ??= f?.pane ?? null;
  const request = { path, on, line, column, tab, at: Date.now(), id: `${Date.now()}-${Math.random().toString(36).slice(2)}` };
  const editor = tab && panes().find((p) => p.mod === "editor" && p.tab === tab);
  if (editor) {
    // The editor copy in that tab picks the request up on its next render.
    setShared("editor.open", request);
    run("pane.focus", { pane: editor.pane });
    return;
  }
  const props = { tab, file: path, on, line, column };
  if (pane) run("pane.split", { direction: "right", pane, mod: "editor", props });
  else run("tab.new", { mod: "editor", props });
}
