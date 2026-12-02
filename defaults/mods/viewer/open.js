// Opens an image or 3D model in the viewer: in the tab's viewer pane if it has one, else a new
// pane beside the focused one (or a new tab when no pane has focus). Shared by link.js and mods.
import { focused, panes, run, setShared } from "herdr";

const IMAGE = /\.(png|jpe?g|gif|webp|bmp|ico|tiff?|svg)$/i;
const MODEL = /\.(glb|gltf)$/i;

/** "image", "model", or null for files the viewer doesn't show. */
export function kindOf(path) {
  return IMAGE.test(path) ? "image" : MODEL.test(path) ? "model" : null;
}

export function openInViewer({ path, on = null, tab = null, pane = null }) {
  const f = focused();
  tab ??= f?.tab ?? null;
  pane ??= f?.pane ?? null;
  const viewer = tab && panes().find((p) => p.mod === "viewer" && p.tab === tab);
  if (viewer) {
    setShared("viewer.open", { path, on, tab, at: Date.now(), id: `${Date.now()}-${Math.random().toString(36).slice(2)}` });
    run("pane.focus", { pane: viewer.pane });
    return;
  }
  if (pane) run("pane.split", { direction: "right", pane, mod: "viewer", props: { tab, file: path, on } });
  else run("tab.new", { mod: "viewer", props: { file: path, on } });
}
