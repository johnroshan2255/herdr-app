// Views images (zoom, fit, pan) and 3D models (.glb/.gltf, orbit with the mouse) in a pane.
// Images draw natively; models use the built-in browser with mods/viewer/web/model.html.
// Props: { file, on?, tab? }. Other mods open files with ./open.js.
import { View, div, svg, image } from "gpui-kit";
import { WebView } from "gpui-component";
import { v_flex, h_flex } from "gpui-base";
import { props, focused, shared, theme, settings, window, appHome, home, exec, pickFiles, browserRun } from "herdr";
import { kindOf } from "./open.js";

const REQUEST_TTL = 10000;
const claimed = globalThis[Symbol.for("herdr.viewer.claimed")] ??= new Set();
const ZOOMS = [0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 6, 8, 12, 16];

const baseName = (path) => path.split(/[\\/]/).pop() || path;
const shortPath = (path) => { const h = home(); return h && path.startsWith(h) ? "~" + path.slice(h.length) : path; };
// herdrfile://localhost/<path>, each segment encoded; Windows drive paths keep "C:".
function fileUrl(path) {
  const parts = path.replace(/\\/g, "/").split("/").map((p, i) => (i === 0 && /^[A-Za-z]:$/.test(p)) ? p : encodeURIComponent(p));
  const joined = parts.join("/");
  return `herdrfile://localhost${joined.startsWith("/") ? "" : "/"}${joined}`;
}

export default class Viewer extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.tab = p.tab ?? focused()?.tab ?? null;
    this.page = `viewer-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    this.box = { width: 0, height: 0 };
    this.show(p.file ?? null, p.on ?? null);
    cx.timer.every(200, (cx) => {
      this.takeRequest(cx);
      // Images load off the main thread and the pane isn't woken when one is ready,
      // so it repaints itself for a few seconds after a new one is shown.
      if (this.settle > 0) { this.settle -= 1; cx.notify(); }
    });
  }

  async close() {
    browserRun(this.page, "close");
  }

  show(file, on) {
    if (this.kind === "model" && file !== this.file) {
      // A new model gets a new page: the WebView starts at its URL.
      browserRun(this.page, "close");
      this.page = `viewer-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    }
    this.file = file;
    this.on = on;
    this.kind = file ? kindOf(file) : null;
    this.zoom = null; // Fit.
    this.settle = this.kind === "image" ? 25 : 0;
  }

  takeRequest(cx) {
    const request = shared("viewer.open");
    if (!request || claimed.has(request.id) || Date.now() - request.at > REQUEST_TTL || request.tab !== this.tab) return;
    claimed.add(request.id);
    this.show(request.path, request.on ?? null);
    cx.notify();
  }

  setZoom(zoom, cx) {
    this.zoom = zoom === null ? null : Math.min(16, Math.max(0.05, zoom));
    cx.notify();
  }

  step(direction, cx) {
    const now = this.zoom ?? 1;
    const next = direction > 0 ? ZOOMS.find((z) => z > now + 0.001) : [...ZOOMS].reverse().find((z) => z < now - 0.001);
    this.setZoom(next ?? now, cx);
  }

  reveal() {
    const platform = window()?.platform;
    if (platform === "macos") exec("open", ["-R", this.file]).catch(() => {});
    else if (platform === "windows") exec("explorer", [`/select,${this.file.replace(/\//g, "\\")}`]).catch(() => {});
    else exec("xdg-open", [this.file.replace(/[\\/][^\\/]*$/, "")]).catch(() => {});
  }

  imageBody(t) {
    // The pane's size (window px, so divided by the app zoom) less the header and the path line.
    const scale = Number(settings().zoom) || 1;
    const width = this.box.width / scale, height = Math.max(0, this.box.height / scale - 58);
    const fit = this.zoom === null;
    const picture = image(this.file).id("viewer-image");
    const area = div().id("viewer-scroll").flex_1().min_h(0).relative().bg(t.canvas ?? t.background);
    return (fit ? area.overflow_hidden() : area.overflow_x_scroll().overflow_y_scroll())
      .on_scroll_wheel((e, cx) => {
        if (!(e.modifiers.platform || e.modifiers.control)) return;
        this.setZoom((this.zoom ?? 1) * (e.delta.y > 0 ? 1.1 : 1 / 1.1), cx);
        cx.stop_propagation();
      })
      .on_pinch((e, cx) => { this.setZoom((this.zoom ?? 1) * (1 + e.delta), cx); cx.stop_propagation(); })
      // Explicit sizes, with min sizes zeroed: an image's automatic minimum size follows its
      // shape, which would otherwise stretch it past the area.
      .child(fit
        // Fitted: the picture takes the area's measured size and draws inside it, keeping its shape.
        ? (width > 0 ? picture.w(width).h(height).min_w(0).min_h(0).flex_none() : picture.size_full().min_w(0).min_h(0))
        // Zoomed: that size scaled, and the area scrolls.
        : picture.w(width * this.zoom).h(height * this.zoom).min_w(0).min_h(0).flex_none());
  }

  render(cx) {
    const t = theme();
    const button = (id, label, onClick, on = false) => div().id(id).h(24).px(8).flex().items_center().rounded(6).cursor_pointer().text_size(12)
      .text_color(on ? t.foreground : t.muted).when(on, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(onClick).child(label);
    const header = h_flex().h(36).flex_none().px(10).gap(6).items_center().bg(t.chrome).border_b(1).border_color(t.border)
      .child(div().flex_1().min_w(0).truncate().text_size(12).child(this.file ? baseName(this.file) : "Viewer"))
      .when(this.kind === "image", (el) => el
        .child(button("viewer-out", "−", (_e, cx) => this.step(-1, cx)))
        .child(div().w(44).text_size(11).text_color(t.dim).text_center().child(this.zoom === null ? "Fit" : `${Math.round(this.zoom * 100)}%`))
        .child(button("viewer-in", "+", (_e, cx) => this.step(1, cx)))
        .child(button("viewer-fit", "Fit", (_e, cx) => this.setZoom(null, cx), this.zoom === null))
        .child(button("viewer-2x", "2×", (_e, cx) => this.setZoom(2, cx), this.zoom === 2)))
      .when(Boolean(this.file) && !this.on, (el) => el.child(button("viewer-reveal", "Reveal", () => this.reveal())));

    let body;
    if (!this.file) body = this.note(t, "Nothing to view", "Click an image or a .glb model in Files.")
      .child(button("viewer-pick", "Open file…", (_e, cx) => cx.spawn(async (cx) => {
        const files = await pickFiles({ prompt: "View" }).catch(() => null);
        if (files?.[0]) { this.show(files[0], null); cx.notify(); }
      })));
    else if (this.on) body = this.note(t, "This file is on another machine", "The viewer shows files on this computer for now.");
    else if (this.kind === "image") body = this.imageBody(t);
    else if (this.kind === "model") {
      const page = `${fileUrl(`${appHome()}/mods/viewer/web/model.html`)}?src=${encodeURIComponent(fileUrl(this.file))}&bg=${encodeURIComponent(t.background)}&fg=${encodeURIComponent(t.foreground)}`;
      body = WebView.new(this.page, page).flex_1().min_h(0).w_full();
    } else body = this.note(t, "Can't view this file", "Images and .glb/.gltf models open here.");

    return v_flex().id("viewer").size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(13)
      .on_size_change((size, cx) => { this.box = size; cx.notify(); })
      .child(header)
      .child(body)
      .when(Boolean(this.file), (el) => el.child(div().h(22).flex_none().px(10).flex().items_center().border_t(1).border_color(t.border)
        .text_size(11).text_color(t.dim).truncate().child((this.on ? `${this.on}:` : "") + shortPath(this.file))));
  }

  note(t, title, detail) {
    return v_flex().flex_1().items_center().justify_center().gap(6).text_color(t.dim)
      .child(div().text_size(14).text_color(t.muted).child(title))
      .child(div().text_size(12).child(detail));
  }
}
