// Cmd/Ctrl-click on a local dev server URL (localhost, 127.0.0.1) opens it in the built-in browser.
// Widen the pattern in mod.json to send other sites here too.
import { openInBrowser } from "./open.js";

export function handleLink({ link, source }) {
  // localhost in a terminal on another machine is that machine's, not this one's.
  if (link.kind !== "url" || source.machine) return "pass";
  openInBrowser({ url: link.url, tab: source.tab, pane: source.pane });
  return "handled";
}
