// What the `browser` and `files` terminal commands open (scripts/bin), as a small popup:
//   herdr-app do mod.open '{"name":"open","props":{"action":"browser","url":"3000","terminal":"<HC_TERMINAL_ID>"}}'
//   herdr-app do mod.open '{"name":"open","props":{"action":"files","paths":["/abs/path"],"terminal":"<HC_TERMINAL_ID>"}}'
// browser: the built-in browser beside that terminal (a bare port is localhost:<port>).
// files: each path opens where it belongs (images and 3D models in the viewer, other files in the
// editor, a folder as a new space). With no paths it asks with the system picker: on macOS for a
// file or a folder at once; on Windows and Linux the picker takes one kind, so File… or Folder….
import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { props, closeOverlay, panes, spaces, focused, run, setShared, theme, window, exec, pickFiles, pickFolder } from "herdr";

const VIEWABLE = /\.(png|jpe?g|gif|webp|bmp|ico|tiff?|svg|glb|gltf)$/i;
const baseName = (path) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;
const requestId = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`;

// The terminal the command ran in (else the focused pane), and the machine its space is on.
function origin(terminal) {
  const pane = terminal ? panes().find((p) => p.terminal === terminal || p.terminal?.endsWith(`/${terminal}`)) : null;
  const f = focused();
  const space = spaces().find((s) => s.active);
  return { tab: pane?.tab ?? f?.tab ?? null, pane: pane?.pane ?? f?.pane ?? null, on: space?.machine ?? null };
}

// Into the tab's `mod` pane when it has one (that copy takes the request from shared `<mod>.open`),
// else a new pane beside the terminal, else a new tab.
function openIn(mod, request, at, props) {
  const existing = at.tab && panes().find((p) => p.mod === mod && p.tab === at.tab);
  if (existing) {
    setShared(`${mod}.open`, { ...request, tab: at.tab, at: Date.now(), id: requestId() });
    run("pane.focus", { pane: existing.pane });
  } else if (at.pane) run("pane.split", { direction: "right", pane: at.pane, mod, props: { tab: at.tab, ...props } });
  else run("tab.new", { mod, props });
}

function openPath(path, isFolder, at, on) {
  if (isFolder) run("space.new", { folder: path, name: baseName(path), ...(on ? { machine: on } : {}) });
  else if (VIEWABLE.test(path)) openIn("viewer", { path, on }, at, { file: path, on });
  else openIn("editor", { path, on }, at, { file: path, on });
}

export default class Open extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.at = origin(p.terminal ?? null);
    this.handle = cx.focus_handle();
    this.picking = false;
    this.note = null;
    if (p.action === "browser") {
      const raw = String(p.url ?? "").trim();
      const url = /^\d{2,5}$/.test(raw) ? `localhost:${raw}` : raw;
      // The popup closes first so the new pane takes focus.
      cx.timer.after(0, () => { this.close(); openIn("browser", { url: url || null }, this.at, { url: url || null }); });
    } else if (Array.isArray(p.paths) && p.paths.length) {
      cx.timer.after(0, () => {
        this.close();
        // [path, isFolder] pairs, from the command (it knows what's a folder on its machine).
        for (const [path, isFolder] of p.paths) openPath(path, Boolean(isFolder), this.at, this.at.on);
      });
    } else if (window()?.platform === "macos") {
      cx.timer.after(0, (cx) => this.pick(true, cx));
    }
  }

  close() {
    closeOverlay(props()?.overlay);
  }

  // folders: true lets the picker choose a folder too (on macOS, files as well).
  pick(folders, cx) {
    if (this.picking) return;
    this.picking = true;
    cx.notify();
    const mac = window()?.platform === "macos";
    cx.spawn(async (cx) => {
      let paths = null;
      try {
        paths = folders && !mac
          ? await pickFolder({ prompt: "Open" }).then((p) => (p ? [p] : null))
          : await pickFiles({ prompt: "Open", folders });
      } catch (error) {
        this.picking = false;
        this.note = String(error?.message ?? error);
        cx.notify();
        return;
      }
      // The picker is on this computer. Elsewhere a folder picker returns folders; on macOS one
      // picker returns either, so each path is checked. All before closing: closing ends this task.
      const picked = [];
      for (const path of paths ?? []) {
        picked.push([path, folders && (!mac || (await exec("test", ["-d", path]).catch(() => null))?.code === 0)]);
      }
      this.close();
      for (const [path, folder] of picked) openPath(path, folder, this.at, null);
    });
  }

  render() {
    const t = theme();
    const p = props() ?? {};
    const mac = window()?.platform === "macos";
    const button = (id, text, primary, action) => h_flex().id(id).h(32).px(14).items_center().rounded(8)
      .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground).text_size(12.5).font_medium().cursor_pointer()
      .hover((s) => s.opacity(0.88)).on_click(action).child(text);
    const picking = p.action !== "browser" && !(Array.isArray(p.paths) && p.paths.length);
    return v_flex().id("open").track_focus(this.handle)
      .on_key_down((e, cx) => { if (e.key === "escape") { this.close(); cx.stop_propagation(); } })
      .w_full().p(18).gap(12).bg(t.popover).text_color(t.foreground)
      .child(h_flex().items_center()
        .child(div().flex_1().text_size(15).font_semibold().child(p.action === "browser" ? "Opening the browser…" : "Open a file or folder"))
        .child(div().text_size(11).text_color(t.dim).child("Esc")))
      .when(picking, (el) => el
        .child(div().text_size(12).text_color(t.dim).child(this.picking
          ? "Choose in the picker…"
          : "Files open in the editor (images and 3D models in the viewer); a folder opens as a new space."))
        .when(Boolean(this.note), (el) => el.child(div().text_size(12).text_color(t.danger ?? t.foreground).child(this.note)))
        .when(!this.picking, (el) => el.child(h_flex().gap(8).justify_end()
          .child(button("open-cancel", "Cancel", false, () => this.close()))
          .when(mac, (el) => el.child(button("open-any", "Choose…", true, (_e, cx) => this.pick(true, cx))))
          .when(!mac, (el) => el
            .child(button("open-folder", "Folder…", false, (_e, cx) => this.pick(true, cx)))
            .child(button("open-file", "File…", true, (_e, cx) => this.pick(false, cx)))))));
  }
}
