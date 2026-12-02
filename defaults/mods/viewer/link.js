// Cmd/Ctrl-click on an image or .glb/.gltf path in a terminal opens it in the viewer.
import { openInViewer } from "./open.js";

export function handleLink({ link, source }) {
  if (link.kind !== "file" || !link.path) return "pass";
  openInViewer({ path: link.path, on: source.machine, tab: source.tab, pane: source.pane });
  return "handled";
}
