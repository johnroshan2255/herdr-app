// Cmd/Ctrl-click on a source file path in a terminal opens it in the editor, at its line.
import { openInEditor } from "./open.js";

export function handleLink({ link, source }) {
  if (link.kind !== "file" || !link.path) return "pass";
  openInEditor({ path: link.path, on: source.machine, line: link.line ?? null, column: link.column ?? null, tab: source.tab, pane: source.pane });
  return "handled";
}
