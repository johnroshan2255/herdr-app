// A code editor pane: open files as tabs, edit with syntax highlighting, save with Cmd/Ctrl+S.
// Opened by Files, by Cmd/Ctrl-clicking a path in a terminal (link.js), or from the palette.
// Props: { tab?, file?, on?, line?, column? }. Other mods open files with ./open.js.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState } from "gpui-base";
import {
  props, focused, shared, theme, settings, window, exec, readTextFile, writeTextFile,
  watchFolder, pickFiles, appHome, home, checking, nextCommand,
} from "herdr";
import * as fs from "fs/promises";

const LANG = {
  ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", cjs: "js", toml: "yaml", jsonc: "json", json5: "json",
  svelte: "html", vue: "html", astro: "html", htm: "html", mdx: "md", markdown: "md", yml: "yaml", zsh: "sh", bash: "sh",
  fish: "sh", h: "c", hh: "cpp", hpp: "cpp", cc: "cpp", cxx: "cpp", mm: "objc", m: "objc", scss: "css", sass: "css", less: "css",
};
const SYNTAX = (t) => ({ keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6, boolean: t.ansi6 });
const REQUEST_TTL = 10000;

// Requests are shared (persisted) values; remember which ones a copy already took so each opens once.
const claimed = globalThis[Symbol.for("herdr.editor.claimed")] ??= new Set();

const baseName = (path) => path.split(/[\\/]/).pop() || path;
const dirName = (path) => path.replace(/[\\/][^\\/]*$/, "") || "/";
function language(path) {
  const name = baseName(path).toLowerCase();
  if (!name.includes(".") || name.startsWith(".")) return name.replace(/^\./, "");
  const ext = name.split(".").pop();
  return LANG[ext] ?? ext;
}
function shortPath(path) {
  const h = home();
  return h && path.startsWith(h) ? "~" + path.slice(h.length) : path;
}
// UTF-16 offset of a 1-based line and column.
function offsetOf(text, line, column) {
  let at = 0;
  for (let n = 1; n < line; n++) {
    const next = text.indexOf("\n", at);
    if (next < 0) return text.length;
    at = next + 1;
  }
  const end = text.indexOf("\n", at);
  return Math.min(end < 0 ? text.length : end, at + Math.max(0, (column ?? 1) - 1));
}
function hash(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, "0");
}

// Remote machines have no writeTextFile: send base64 chunks through sh, then copy over the file
// (cat keeps its inode and permissions). Chunks stay well under Linux's 128 KiB argument limit.
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function base64(text) {
  const bytes = [];
  for (let i = 0; i < text.length; i++) {
    let c = text.codePointAt(i);
    if (c > 0xffff) i++;
    if (c < 0x80) bytes.push(c);
    else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else bytes.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  const out = [];
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out.push(B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + (i + 1 < bytes.length ? B64[(n >> 6) & 63] : "=") + (i + 2 < bytes.length ? B64[n & 63] : "="));
  }
  return out.join("");
}
async function writeRemote(path, text, expected, on) {
  const temp = `${path}.herdr-edit-${Date.now()}`;
  const data = base64(text), CHUNK = 64000;
  const append = 'd=-d; printf "" | base64 -d >/dev/null 2>&1 || d=-D; printf %s "$2" | base64 $d >> "$1"';
  try {
    if (!data.length) await check(exec("sh", ["-c", ': > "$1"', "edit", temp], { on }));
    for (let i = 0; i < data.length; i += CHUNK) {
      await check(exec("sh", ["-c", append, "edit", temp, data.slice(i, i + CHUNK)], { on }));
    }
    const now = await readTextFile(path, { on });
    if (now !== expected) throw new Error("The file changed outside Herdr. Reload before saving; your draft is still here.");
    await check(exec("sh", ["-c", 'cat "$1" > "$2"', "edit", temp, path], { on }));
  } finally {
    await exec("sh", ["-c", 'rm -f "$1"', "edit", temp], { on }).catch(() => {});
  }
}
async function check(result) {
  const r = await result;
  if (r.code !== 0) throw new Error(r.stderr.trim() || `exit ${r.code}`);
  return r;
}

// Unsaved edits survive closing the pane or quitting: kept under the app folder, restored when
// the same file opens again unchanged on disk.
const draftDir = () => `${appHome()}/editor-drafts`;
const draftPath = (buf) => `${draftDir()}/${hash(JSON.stringify([buf.on, buf.path]))}.json`;
async function saveDraft(buf) {
  if (!buf.state || checking()) return;
  await fs.mkdir(draftDir(), { recursive: true });
  await fs.writeFile(draftPath(buf), JSON.stringify({ path: buf.path, on: buf.on, base: buf.disk, text: buf.state.value(), at: Date.now() }));
}
async function readDraft(buf) {
  try { return JSON.parse(await fs.readFile(draftPath(buf), "utf8")); } catch { return null; }
}
const dropDraft = (buf) => fs.unlink(draftPath(buf)).catch(() => {});

export default class EditorPane extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.tab = p.tab ?? focused()?.tab ?? null;
    this.buffers = [];
    this.active = null;
    this.wrap = false;
    this.handle = cx.focus_handle();
    if (p.file) this.open({ path: p.file, on: p.on ?? null, line: p.line, column: p.column }, cx);
    cx.timer.every(1000, (cx) => this.tick(cx));
    cx.timer.every(200, (cx) => this.takeRequest(cx));
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "focus") this.focus();
        else if (command === "save") await this.save(this.current(), cx);
        cx.notify();
      }
    });
  }

  async close() {
    await Promise.all(this.buffers.filter((b) => b.dirty).map((b) => saveDraft(b).catch(() => {})));
  }

  current() { return this.buffers.find((b) => b.key === this.active) ?? null; }

  focus() {
    const buf = this.current();
    if (buf?.state) buf.state.focus();
    else this.handle.focus();
  }

  // Opens (or switches to) a file and puts the cursor at its line.
  open({ path, on = null, line = null, column = null }, cx) {
    const key = JSON.stringify([on, path]);
    let buf = this.buffers.find((b) => b.key === key);
    if (!buf) {
      buf = { key, path, on, name: baseName(path), state: null, disk: null, clean: null, crlf: false, dirty: false, loading: true };
      const at = this.buffers.findIndex((b) => b.key === this.active);
      this.buffers.splice(at < 0 ? this.buffers.length : at + 1, 0, buf);
      this.load(buf, cx);
    } else {
      this.recheck(buf, cx);
    }
    buf.goto = line ? { line, column } : buf.goto;
    this.activate(buf, cx);
  }

  activate(buf, cx) {
    this.active = buf.key;
    this.confirm = null;
    this.goto(buf);
    if (buf.state) buf.state.focus();
    this.watch(cx);
    cx.notify();
  }

  goto(buf) {
    if (!buf.state || !buf.goto) return;
    const at = offsetOf(buf.state.value(), buf.goto.line, buf.goto.column);
    buf.state.set_selected_range({ start: at, end: at });
    buf.goto = null;
  }

  load(buf, cx) {
    cx.spawn(async (cx) => {
      try {
        const text = await readTextFile(buf.path, { on: buf.on });
        if (!this.buffers.includes(buf)) return;
        if (text === null) { buf.error = "This file doesn't exist yet. Saving creates it."; buf.disk = null; this.attach(buf, "", cx); return; }
        if (text.includes("\0")) { buf.error = "Binary file: it can't be edited as text."; return; }
        buf.disk = text;
        buf.crlf = text.includes("\r\n");
        const draft = await readDraft(buf);
        const restore = draft && draft.base === text && draft.text !== text;
        this.attach(buf, restore ? draft.text : text, cx, text);
        if (restore) buf.restored = true;
        buf.error = null;
      } catch (e) {
        const message = String(e?.message ?? e);
        buf.error = /1 MiB/.test(message) ? "This file is over 1 MB, too large to open in the editor."
          : /UTF-8/i.test(message) ? "Binary file: it can't be edited as text." : `Can't open this file: ${message}`;
      } finally {
        buf.loading = false;
        cx.notify();
      }
    });
  }

  attach(buf, value, cx, clean = value) {
    const t = theme(), s = settings();
    buf.clean = clean;
    buf.state = EditorState.new({ language: language(buf.path), value, font_family: s.font_family, soft_wrap: this.wrap, syntax: SYNTAX(t) });
    const indent = /^( {2,8}|\t)\S/m.exec(value)?.[1];
    if (indent === "\t") buf.state.set_tab_size(4, true);
    else if (indent?.length === 4) buf.state.set_tab_size(4, false);
    buf.dirty = value !== clean;
    buf.state.on("change", (_e, cx) => {
      const v = buf.state.value(), dirty = v.length !== buf.clean.length || v !== buf.clean;
      buf.drafted = false;
      if (dirty !== buf.dirty) { buf.dirty = dirty; if (!dirty) dropDraft(buf); cx.notify(); }
    });
    if (buf.key === this.active) { this.goto(buf); buf.state.focus(); }
  }

  // Re-reads a file from disk: takes the new text if the buffer is clean, else flags a conflict.
  recheck(buf, cx) {
    if (!buf.state || buf.loading || buf.checking) return;
    buf.checking = true;
    cx.spawn(async (cx) => {
      try {
        const text = await readTextFile(buf.path, { on: buf.on });
        if (text === buf.disk) { buf.deleted = false; return; }
        if (text === null) { buf.deleted = buf.disk !== null; return; }
        buf.deleted = false;
        if (buf.dirty) { buf.conflict = true; return; }
        this.reload(buf, text);
      } catch { /* unreadable now; keep what we have */ } finally {
        buf.checking = false;
        cx.notify();
      }
    });
  }

  reload(buf, text) {
    const range = buf.state.selected_range();
    buf.disk = buf.clean = text;
    buf.crlf = text.includes("\r\n");
    buf.conflict = false;
    buf.state.set_value(text);
    const end = Math.min(range.end, text.length);
    buf.state.set_selected_range({ start: Math.min(range.start, end), end });
    buf.dirty = false;
    buf.restored = false;
    dropDraft(buf);
  }

  async save(buf, cx, { overwrite = false } = {}) {
    if (!buf?.state || buf.saving) return;
    let text = buf.state.value();
    if (buf.crlf) text = text.replace(/\r?\n/g, "\r\n");
    buf.saving = true;
    buf.note = null;
    cx.notify();
    try {
      const expected = overwrite ? await readTextFile(buf.path, { on: buf.on }) : buf.disk;
      if (buf.on) await writeRemote(buf.path, text, expected, buf.on);
      else await writeTextFile(buf.path, text, expected);
      buf.disk = text;
      buf.clean = buf.state.value();
      buf.dirty = buf.conflict = buf.deleted = buf.restored = false;
      buf.error = null;
      dropDraft(buf);
    } catch (e) {
      const message = String(e?.message ?? e);
      if (/changed/.test(message)) buf.conflict = true;
      else buf.note = `Save failed: ${message}`;
    } finally {
      buf.saving = false;
      cx.notify();
    }
  }

  closeBuffer(buf, cx, { force = false } = {}) {
    if (buf.dirty && !force) { this.confirm = buf.key; this.active = buf.key; cx.notify(); return; }
    if (force) dropDraft(buf);
    const at = this.buffers.indexOf(buf);
    this.buffers.splice(at, 1);
    buf.state?.release();
    if (this.active === buf.key) {
      const next = this.buffers[Math.min(at, this.buffers.length - 1)];
      this.active = next?.key ?? null;
      if (next) this.activate(next, cx);
    }
    this.confirm = null;
    this.watch(cx);
    cx.notify();
  }

  setWrap(wrap) {
    this.wrap = wrap;
    for (const b of this.buffers) b.state?.set_soft_wrap(wrap);
  }

  // Follows the folder of the shown local file; remote files are polled in tick().
  watch(cx) {
    const buf = this.current(), dir = buf && !buf.on ? dirName(buf.path) : null;
    if (this.watching?.dir === dir) return;
    this.watching?.pending?.cancel();
    this.watching = dir ? { dir } : null;
    if (!dir) return;
    const watching = this.watching;
    cx.spawn(async (cx) => {
      try {
        while (this.watching === watching) {
          watching.pending = watchFolder(dir);
          const paths = await watching.pending;
          if (this.watching !== watching) return;
          // Event paths can name the folder by another spelling (macOS reports /private/var for
          // /var), so any change re-reads this folder's open files: a cheap compare with the disk.
          if (paths.length) for (const b of this.buffers) if (!b.on && dirName(b.path) === dir) this.recheck(b, cx);
        }
      } catch {
        if (this.watching === watching) this.watching = null;
      }
    });
  }

  tick(cx) {
    const now = Date.now(), active = window()?.active !== false;
    const buf = this.current();
    if (buf?.on && active && now - (buf.polled ?? 0) > 5000) { buf.polled = now; this.recheck(buf, cx); }
    // Coming back to the window: anything may have changed while the watch was idle.
    if (active && this.wasActive === false && buf && !buf.on) this.recheck(buf, cx);
    this.wasActive = active;
    if (now - (this.drafted ?? 0) > 5000) {
      this.drafted = now;
      for (const b of this.buffers) if (b.dirty && !b.drafted) { b.drafted = true; saveDraft(b).catch(() => { b.drafted = false; }); }
    }
  }

  // Requests from open.js for this tab. Read from a timer, not render: opening notifies and starts
  // work that must outlive the frame.
  takeRequest(cx) {
    const request = shared("editor.open");
    if (!request || claimed.has(request.id) || Date.now() - request.at > REQUEST_TTL) return;
    if (request.tab !== this.tab) return;
    claimed.add(request.id);
    this.open(request, cx);
  }

  pick(cx) {
    cx.spawn(async (cx) => {
      const files = await pickFiles({ prompt: "Open", multiple: true }).catch(() => null);
      for (const path of files ?? []) this.open({ path }, cx);
      cx.notify();
    });
  }

  render(cx) {
    const t = theme(), s = settings(), buf = this.current();
    const mac = window()?.platform === "macos";
    const names = new Map();
    for (const b of this.buffers) names.set(b.name, (names.get(b.name) ?? 0) + 1);

    const button = (id, label, onClick, primary = false) => div().id(id).h(24).px(10).flex().items_center().rounded(6).cursor_pointer().text_size(12)
      .when(primary, (el) => el.bg(t.solid).text_color(t.solid_foreground)).when(!primary, (el) => el.border_1().border_color(t.border).text_color(t.muted))
      .hover((st) => st.opacity(0.85))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(onClick).child(label);
    const banner = (id, text, color, actions) => v_flex().id(id).flex_none().px(12).py(8).gap(6).border_b(1).border_color(t.border).bg(t.raised)
      .child(div().text_size(12).text_color(color).child(text))
      .when(actions.length > 0, (el) => el.child(h_flex().gap(6).children(actions)));

    const tabs = h_flex().id("editor-tabs").h(36).flex_none().overflow_x_scroll().bg(t.chrome).border_b(1).border_color(t.border)
      .children(this.buffers.map((b, i) => {
        const on = b.key === this.active;
        const label = names.get(b.name) > 1 ? `${b.name} · ${baseName(dirName(b.path))}` : b.name;
        return h_flex().id(`editor-tab-${i}`).h_full().flex_none().pl(12).pr(6).gap(6).items_center().cursor_pointer().border_r(1).border_color(t.border)
          .bg(on ? t.background : t.chrome).text_color(on ? t.foreground : t.muted).hover((st) => st.text_color(t.foreground))
          .on_click((_e, cx) => this.activate(b, cx))
          .on_mouse_down("middle", (_e, cx) => this.closeBuffer(b, cx))
          .child(svg("mods/editor/file.svg").size(13).flex_none().text_color(t.dim))
          .child(div().max_w(220).truncate().text_size(12).child(label))
          .child(div().id(`editor-close-${i}`).size(18).flex().items_center().justify_center().rounded(4).hover((st) => st.bg(t.hover))
            .on_click((_e, cx) => { cx.stop_propagation(); this.closeBuffer(b, cx); })
            .child(b.dirty ? div().size(8).rounded(4).bg(t.foreground) : svg("mods/editor/x.svg").size(12).text_color(t.dim)));
      }))
      .child(div().id("editor-open").h_full().px(12).flex().items_center().cursor_pointer().text_color(t.dim).hover((st) => st.text_color(t.foreground))
        .on_click((_e, cx) => this.pick(cx)).child("+"));

    const status = buf?.saving ? "Saving…" : buf?.dirty ? "Modified" : buf?.state ? "Saved" : "";
    const info = buf && h_flex().h(26).flex_none().px(12).gap(10).items_center().border_b(1).border_color(t.border).text_size(11).text_color(t.dim)
      .child(div().flex_1().min_w(0).truncate().child((buf.on ? `${buf.on}:` : "") + shortPath(buf.path)))
      .child(div().child(language(buf.path)))
      .child(div().id("editor-wrap").cursor_pointer().text_color(this.wrap ? t.foreground : t.dim).hover((st) => st.text_color(t.foreground))
        .on_click((_e, cx) => { this.setWrap(!this.wrap); cx.notify(); }).child("Wrap"))
      .child(div().text_color(buf.dirty ? t.blocked : t.dim).child(status))
      .when(Boolean(buf.state), (el) => el.child(button("editor-save", mac ? "Save ⌘S" : "Save Ctrl+S", (_e, cx) => this.save(buf, cx), buf.dirty)));

    const banners = [];
    if (buf && this.confirm === buf.key) banners.push(banner("editor-confirm", `Save changes to ${buf.name} before closing?`, t.foreground, [
      button("confirm-save", "Save", (_e, cx) => cx.spawn(async (cx) => { await this.save(buf, cx); if (!buf.dirty) this.closeBuffer(buf, cx); }), true),
      button("confirm-discard", "Don't save", (_e, cx) => this.closeBuffer(buf, cx, { force: true })),
      button("confirm-cancel", "Cancel", (_e, cx) => { this.confirm = null; cx.notify(); }),
    ]));
    if (buf?.conflict) banners.push(banner("editor-conflict", "This file changed on disk while you had unsaved edits.", t.blocked, [
      button("conflict-reload", "Reload from disk", (_e, cx) => cx.spawn(async (cx) => {
        const text = await readTextFile(buf.path, { on: buf.on }).catch(() => null);
        if (text !== null) this.reload(buf, text);
        cx.notify();
      })),
      button("conflict-overwrite", "Keep mine and save", (_e, cx) => this.save(buf, cx, { overwrite: true }), true),
    ]));
    if (buf?.deleted) banners.push(banner("editor-deleted", "This file was deleted on disk. Saving creates it again.", t.blocked, []));
    if (buf?.restored) banners.push(banner("editor-restored", "Restored unsaved changes from your last session.", t.muted, [
      button("restored-discard", "Discard them", (_e, cx) => cx.spawn(async (cx) => {
        const text = await readTextFile(buf.path, { on: buf.on }).catch(() => null);
        if (text !== null) this.reload(buf, text);
        cx.notify();
      })),
    ]));
    if (buf?.note) banners.push(banner("editor-note", buf.note, t.ansi1, [button("note-ok", "OK", (_e, cx) => { buf.note = null; cx.notify(); })]));
    if (buf?.error && buf.state) banners.push(banner("editor-info", buf.error, t.muted, []));

    const body = buf?.state
      ? Editor.new(buf.state).font_family(s.font_family).text_size(s.font_size).flex_1().min_h(0)
      : buf
        ? div().p(16).text_color(t.dim).child(buf.loading ? "Loading…" : buf.error ?? "")
        : v_flex().flex_1().items_center().justify_center().gap(10).text_color(t.dim)
          .child(div().text_size(14).text_color(t.muted).child("No file open"))
          .child(div().text_size(12).child(`Click a file in Files, or ${mac ? "⌘" : "Ctrl"}-click a path in a terminal.`))
          .child(button("editor-pick", "Open file…", (_e, cx) => this.pick(cx), true));

    return v_flex().id("editor").size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(13)
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        const cmd = mac ? e.modifiers.platform : e.modifiers.control;
        if (cmd && !e.modifiers.alt && e.key === "s") { this.save(this.current(), cx); cx.stop_propagation(); }
      })
      .on_drop((e, cx) => { for (const path of e.paths ?? []) this.open({ path }, cx); cx.notify(); })
      .when(this.buffers.length > 0, (el) => el.child(tabs))
      .when(Boolean(info), (el) => el.child(info))
      .children(banners)
      .child(body);
  }
}
