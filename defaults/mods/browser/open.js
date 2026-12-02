// Opens a URL in the built-in browser: in the tab's browser pane if it has one, else a new pane
// beside the focused one (or a new tab when no pane has focus). Shared by link.js and other mods.
import { focused, panes, run, setShared } from "herdr";

export function openInBrowser({ url, tab = null, pane = null }) {
  const f = focused();
  tab ??= f?.tab ?? null;
  pane ??= f?.pane ?? null;
  const browser = tab && panes().find((p) => p.mod === "browser" && p.tab === tab);
  if (browser) {
    // The browser copy in that tab picks the request up from its timer.
    setShared("browser.open", { url, tab, at: Date.now(), id: `${Date.now()}-${Math.random().toString(36).slice(2)}` });
    run("pane.focus", { pane: browser.pane });
    return;
  }
  if (pane) run("pane.split", { direction: "right", pane, mod: "browser", props: { tab, url } });
  else run("tab.new", { mod: "browser", props: { url } });
}
