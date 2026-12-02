// The built-in browser: an address bar over a system web view (WKWebView on macOS, WebView2 on
// Windows). Props: { url?, tab? }. Other mods open pages with ./open.js.
import { View, div, svg } from "gpui-kit";
import { WebView } from "gpui-component";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { props, focused, shared, theme, window, exec, nextCommand, browser, browserRun } from "herdr";

const REQUEST_TTL = 10000;
const claimed = globalThis[Symbol.for("herdr.browser.claimed")] ??= new Set();

// What was typed: a URL, a host to visit, or words to search for.
export function address(text) {
  const t = text.trim();
  if (!t) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(t) && !/^(localhost|[\w.-]+):\d+/i.test(t)) return t;
  if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?([/?#]|$)/i.test(t)) return `http://${t}`;
  if (!/\s/.test(t) && /^[\w-]+(\.[\w-]+)+(:\d+)?([/?#]|$)/.test(t)) return `https://${t}`;
  return `https://duckduckgo.com/?q=${encodeURIComponent(t)}`;
}

export default class Browser extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.tab = p.tab ?? focused()?.tab ?? null;
    this.id = `browser-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    this.url = p.url ? address(p.url) : null;
    this.page = null;
    this.input = InputState.new({ placeholder: "Search or enter an address", value: this.url ?? "" });
    this.input.on("submit", (_e, cx) => this.go(this.input.value(), cx));
    this.input.on("focus", () => { this.editing = true; });
    this.input.on("blur", () => { this.editing = false; });
    if (!this.url) this.input.focus();
    cx.timer.every(250, (cx) => this.tick(cx));
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "focus") this.url ? browserRun(this.id, "focus") : this.input.focus();
        else if (command === "reload") browserRun(this.id, "reload");
        else if (command === "address") this.input.focus();
        cx.notify();
      }
    });
  }

  async close() {
    browserRun(this.id, "close");
  }

  go(text, cx) {
    const url = address(text);
    if (!url) return;
    this.input.set_value(url);
    this.input.blur();
    if (this.url) browserRun(this.id, "go", url);
    else this.url = url; // The WebView element starts at it on its first paint.
    cx.notify();
  }

  // The page's live state, and requests from open.js for this tab.
  tick(cx) {
    const request = shared("browser.open");
    if (request && !claimed.has(request.id) && Date.now() - request.at < REQUEST_TTL && request.tab === this.tab) {
      claimed.add(request.id);
      this.go(request.url, cx);
    }
    if (!this.url) return;
    const page = browser(this.id);
    const changed = JSON.stringify(page) !== JSON.stringify(this.page);
    if (!changed) return;
    this.page = page;
    if (page?.url && !this.editing) this.input.set_value(page.url);
    cx.notify();
  }

  openOutside() {
    const url = this.page?.url || this.url;
    if (!url) return;
    const platform = window()?.platform;
    if (platform === "windows") exec("rundll32", ["url.dll,FileProtocolHandler", url]).catch(() => {});
    else exec(platform === "macos" ? "open" : "xdg-open", [url]).catch(() => {});
  }

  render(cx) {
    const t = theme(), loading = this.page?.loading;
    const icon = (id, file, onClick, enabled = true) => div().id(id).size(28).flex_none().flex().items_center().justify_center().rounded(6)
      .when(enabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click(onClick))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(svg(`mods/browser/${file}.svg`).size(15).text_color(enabled ? t.muted : t.dim));
    const live = Boolean(this.url);
    return v_flex().id("browser").size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(13)
      .child(h_flex().h(40).flex_none().px(6).gap(2).items_center().bg(t.chrome).border_b(1).border_color(t.border)
        .child(icon("browser-back", "chevron-left", () => browserRun(this.id, "back"), live))
        .child(icon("browser-forward", "chevron-right", () => browserRun(this.id, "forward"), live))
        .child(icon("browser-reload", loading ? "x" : "reload", () => browserRun(this.id, loading ? "stop" : "reload"), live))
        .child(div().id("browser-address").flex_1().min_w(0).h(28).mx(4).px(10).flex().items_center().rounded(7).border_1()
          .border_color(this.editing ? t.accent : t.border).bg(t.background).cursor_text()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(Input.new(this.input).h_full().w_full().text_size(12).text_color(t.foreground)))
        .child(icon("browser-devtools", "code", () => browserRun(this.id, "devtools"), live))
        .child(icon("browser-external", "external", () => this.openOutside(), live)))
      .when(loading, (el) => el.child(div().h(2).flex_none().bg(t.accent).loop("opacity", { from: 0.3, to: 1, period: 900 })))
      .child(live
        ? WebView.new(this.id, this.url).flex_1().min_h(0).w_full()
        : v_flex().flex_1().items_center().justify_center().gap(6).text_color(t.dim)
          .child(div().text_size(14).text_color(t.muted).child("Built-in browser"))
          .child(div().text_size(12).child("Type an address above, or Cmd/Ctrl-click a localhost link in a terminal.")));
  }
}

