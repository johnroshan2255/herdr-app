//! The built-in browser: the system's web view (WKWebView on macOS, WebView2 on Windows) placed
//! over the window where a mod draws a `WebView` element (`import { WebView } from
//! "gpui-component"`). GPUI can't draw web pages, so a page is a native child view on top of the
//! window: it follows its element's bounds on every paint, shows only while the mod copy that drew
//! it is on screen (`set_shown`, from the window's render: cached views repaint without running
//! paint code, so painting alone can't tell), and hides under dialogs and popups, which GPUI draws
//! beneath it. Mods drive pages with `browser(id)` and `browserRun(id, action, url?)`.
//! Linux has no web view here; the element draws a note.

use std::sync::Arc;

use gpui::{AnyElement, IntoElement as _, ParentElement as _, Refineable as _, Styled as _, div};
use gpui_shell::{
    ArgumentDescriptor, ArgumentSchema, COMPONENT_REGISTRY_API_VERSION, ComponentArgument, ComponentDescriptor, ComponentMaterializer,
    ComponentPayload, ComponentRegistry, ConstructorDescriptor, DEFAULT_COMPONENT_MODULE, FrozenComponentRegistry, MaterializeRequest,
};

pub use platform::{release_focus, run, set_shown, state};

const DOC: &str = "A web page in the built-in browser (macOS and Windows; Linux shows a note). `id` names the page for \
    `browser(id)` and `browserRun(id, action, url?)` from \"herdr\"; `url` is where it starts. Size it like a div \
    (`.flex_1()`, `.size_full()`). It is a native view drawn over the window: it shows while this mod is on screen \
    and hides under dialogs and popups. Close it with `browserRun(id, \"close\")` in the view's `close()`.";

struct Spec {
    id: String,
    url: String,
}

/// The components Herdr adds to every mod's runtime: `WebView`.
pub fn components() -> FrozenComponentRegistry {
    let mut registry = ComponentRegistry::new(COMPONENT_REGISTRY_API_VERSION, DEFAULT_COMPONENT_MODULE).expect("component registry");
    let arguments = vec![ArgumentDescriptor::new("id", ArgumentSchema::String), ArgumentDescriptor::new("url", ArgumentSchema::String)];
    let constructor = ConstructorDescriptor::new("WebView", arguments, |args| match args {
        [ComponentArgument::String(id), ComponentArgument::String(url)] => Ok(ComponentPayload::new(Spec { id: id.clone(), url: url.clone() })),
        _ => Err("WebView.new(id, url) takes two strings".into()),
    });
    registry
        .register(ComponentDescriptor::new("WebView", Arc::new(Materializer)).with_documentation(DOC).with_constructors(vec![constructor]).with_methods(Vec::new()))
        .expect("WebView component");
    registry.freeze().expect("component registry")
}

struct Materializer;

impl ComponentMaterializer for Materializer {
    fn materialize(&self, mut request: MaterializeRequest<'_>) -> anyhow::Result<AnyElement> {
        let spec = request.payload().downcast_ref::<Spec>().ok_or_else(|| anyhow::anyhow!("WebView: unexpected payload"))?;
        let (id, url) = (spec.id.clone(), spec.url.clone());
        let mut frame = div();
        frame.style().refine(&request.take_style());
        Ok(frame.child(platform::element(id, url)).into_any_element())
    }
}

#[cfg(any(target_os = "macos", windows))]
mod platform {
    use std::cell::RefCell;
    use std::collections::{HashMap, HashSet};
    use std::rc::Rc;

    use gpui::{AnyElement, App, Bounds, EntityId, IntoElement as _, Pixels, Styled as _, Window, canvas};
    use serde_json::{Value, json};
    use wry::dpi::{LogicalPosition, LogicalSize};
    use wry::{NewWindowResponse, PageLoadEvent, Rect, WebContext, WebView, WebViewBuilder};

    #[derive(Default)]
    struct Page {
        url: String,
        title: String,
        loading: bool,
        /// A link that asked for a new window (target=_blank): it opens here instead.
        open: Option<String>,
    }

    struct Slot {
        view: WebView,
        /// The mod view that last drew it.
        owner: EntityId,
        bounds: Bounds<Pixels>,
        shown: bool,
        page: Rc<RefCell<Page>>,
    }

    #[derive(Default)]
    struct Shown {
        views: HashSet<EntityId>,
        /// A dialog or popup is open: GPUI would draw it under the pages.
        covered: bool,
    }

    thread_local! {
        static SLOTS: RefCell<HashMap<String, Slot>> = RefCell::default();
        static SHOWN: RefCell<Shown> = RefCell::default();
        static CONTEXT: RefCell<Option<WebContext>> = const { RefCell::new(None) };
    }

    pub fn element(id: String, url: String) -> AnyElement {
        canvas(|_, _, _| (), move |bounds, (), window, cx| place(&id, &url, bounds, window, cx)).size_full().into_any_element()
    }

    fn visible(owner: EntityId) -> bool {
        SHOWN.with_borrow(|s| !s.covered && s.views.contains(&owner))
    }

    fn rect(bounds: Bounds<Pixels>) -> Rect {
        let (x, y) = (f32::from(bounds.origin.x) as f64, f32::from(bounds.origin.y) as f64);
        let (w, h) = (f32::from(bounds.size.width).max(0.) as f64, f32::from(bounds.size.height).max(0.) as f64);
        Rect { position: LogicalPosition::new(x, y).into(), size: LogicalSize::new(w, h).into() }
    }

    fn place(id: &str, url: &str, bounds: Bounds<Pixels>, window: &mut Window, _cx: &mut App) {
        let owner = window.current_view();
        tracing::trace!("browser: {id} painted by {owner:?}");
        SLOTS.with_borrow_mut(|slots| {
            if !slots.contains_key(id) {
                // Not for a copy that isn't on screen (`herdr-app check` renders without a window).
                if !visible(owner) {
                    return;
                }
                match build(url, bounds, window) {
                    Ok((view, page)) => {
                        tracing::debug!("browser: created {id} at {url}");
                        slots.insert(id.to_owned(), Slot { view, owner, bounds, shown: true, page });
                    }
                    Err(error) => {
                        tracing::warn!("browser: cannot create a web view: {error}");
                        return;
                    }
                }
            }
            let slot = slots.get_mut(id).expect("slot");
            slot.owner = owner;
            if slot.bounds != bounds {
                slot.bounds = bounds;
                let _ = slot.view.set_bounds(rect(bounds));
            }
            apply(slot);
        });
    }

    fn build(url: &str, bounds: Bounds<Pixels>, window: &Window) -> wry::Result<(WebView, Rc<RefCell<Page>>)> {
        let page = Rc::new(RefCell::new(Page { url: url.to_owned(), loading: true, ..Page::default() }));
        let (load, title, open) = (page.clone(), page.clone(), page.clone());
        CONTEXT.with_borrow_mut(|context| {
            // Cookies and storage (WebView2 keeps them here; WKWebView uses the system's store).
            let context = context.get_or_insert_with(|| WebContext::new(Some(crate::mods::app_dir().join("browser"))));
            let mut builder = WebViewBuilder::new_with_web_context(context);
            // Herdr's own pages (a mod's viewer) read the person's files through `herdrfile://`;
            // pages from the web get no such protocol, and a local page can't leave for the web.
            if url.starts_with(FILE_SCHEME) {
                builder = builder
                    .with_asynchronous_custom_protocol("herdrfile".into(), |_, request, responder| {
                        std::thread::spawn(move || responder.respond(serve_file(request.uri().path())));
                    })
                    .with_navigation_handler(|url| url.starts_with(FILE_SCHEME) || url.starts_with("http://herdrfile.localhost/") || url == "about:blank");
            }
            let view = builder
                .with_url(url)
                .with_bounds(rect(bounds))
                .with_devtools(true)
                .with_accept_first_mouse(true)
                .with_on_page_load_handler(move |event, url| {
                    let mut page = load.borrow_mut();
                    page.loading = matches!(event, PageLoadEvent::Started);
                    page.url = url;
                })
                .with_document_title_changed_handler(move |text| {
                    tracing::debug!("browser: title {text:?}");
                    title.borrow_mut().title = text;
                })
                .with_new_window_req_handler(move |url, _| {
                    open.borrow_mut().open = Some(url);
                    NewWindowResponse::Deny
                })
                .build_as_child(window)?;
            Ok((view, page))
        })
    }

    const FILE_SCHEME: &str = "herdrfile://";

    /// A file for a local page: `herdrfile://localhost/<absolute path>`, percent-encoded (Windows
    /// serves it as `http://herdrfile.localhost/C:/...`).
    fn serve_file(path: &str) -> wry::http::Response<Vec<u8>> {
        let decoded = percent_decode(path);
        // "/C:/x" on Windows is "C:/x".
        let local = match decoded.as_bytes() {
            [b'/', drive, b':', ..] if drive.is_ascii_alphabetic() => &decoded[1..],
            _ => decoded.as_str(),
        };
        let response = wry::http::Response::builder().header("Cache-Control", "no-store");
        match std::fs::read(local) {
            Ok(bytes) => {
                tracing::debug!("browser: served {local} ({} bytes)", bytes.len());
                response.header("Content-Type", mime(local)).body(bytes)
            }
            Err(error) => {
                tracing::debug!("browser: can't serve {local}: {error}");
                response.status(404).header("Content-Type", "text/plain").body(error.to_string().into_bytes())
            }
        }
        .unwrap_or_else(|_| wry::http::Response::new(Vec::new()))
    }

    fn mime(path: &str) -> &'static str {
        let ext = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
        match ext.as_str() {
            "html" | "htm" => "text/html; charset=utf-8",
            "js" | "mjs" => "text/javascript; charset=utf-8",
            "css" => "text/css; charset=utf-8",
            "json" | "gltf" => "application/json",
            "glb" => "model/gltf-binary",
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "webp" => "image/webp",
            "gif" => "image/gif",
            "svg" => "image/svg+xml",
            "ktx2" => "image/ktx2",
            "wasm" => "application/wasm",
            _ => "application/octet-stream",
        }
    }

    fn percent_decode(text: &str) -> String {
        let bytes = text.as_bytes();
        let mut out = Vec::with_capacity(bytes.len());
        let mut i = 0;
        while i < bytes.len() {
            let hex = |b: u8| (b as char).to_digit(16).map(|d| d as u8);
            if bytes[i] == b'%'
                && let (Some(h), Some(l)) = (bytes.get(i + 1).copied().and_then(hex), bytes.get(i + 2).copied().and_then(hex))
            {
                out.push(h << 4 | l);
                i += 3;
            } else {
                out.push(bytes[i]);
                i += 1;
            }
        }
        String::from_utf8_lossy(&out).into_owned()
    }

    fn apply(slot: &mut Slot) {
        let show = visible(slot.owner);
        if show != slot.shown {
            slot.shown = show;
            tracing::debug!("browser: page {}", if show { "shown" } else { "hidden" });
            let _ = slot.view.set_visible(show);
            if !show {
                // A hidden page must not keep the keyboard.
                let _ = slot.view.focus_parent();
            }
        }
        if let Some(url) = slot.page.borrow_mut().open.take() {
            let _ = slot.view.load_url(&url);
        }
    }

    /// The mod views on screen now, and whether a dialog or popup covers the window.
    pub fn set_shown(views: HashSet<EntityId>, covered: bool) {
        let changed = SHOWN.with_borrow_mut(|s| {
            let changed = s.covered != covered || s.views != views;
            *s = Shown { views, covered };
            changed
        });
        if changed {
            tracing::debug!("browser: {} mod views shown, covered: {covered}", SHOWN.with_borrow(|s| s.views.len()));
            SLOTS.with_borrow_mut(|slots| slots.values_mut().for_each(apply));
        }
    }

    /// A press on the window takes the keyboard back from a page (Windows doesn't on its own).
    pub fn release_focus() {
        SLOTS.with_borrow(|slots| {
            for slot in slots.values() {
                let _ = slot.view.focus_parent();
            }
        });
    }

    /// `browser(id)`: the page's address, title and whether it's loading; null before it shows.
    pub fn state(id: &str) -> Option<Value> {
        SLOTS.with_borrow_mut(|slots| {
            let slot = slots.get_mut(id)?;
            apply(slot);
            let page = slot.page.borrow();
            Some(json!({ "url": page.url, "title": page.title, "loading": page.loading }))
        })
    }

    /// `browserRun(id, action, url?)`.
    pub fn run(id: &str, action: &str, url: Option<&str>) -> Result<(), String> {
        SLOTS.with_borrow_mut(|slots| {
            if action == "close" {
                slots.remove(id);
                return Ok(());
            }
            let Some(slot) = slots.get(id) else { return Ok(()) };
            let view = &slot.view;
            let result = match action {
                "go" => view.load_url(url.ok_or("browserRun(id, \"go\", url) needs a url")?),
                "back" => view.evaluate_script("history.back()"),
                "forward" => view.evaluate_script("history.forward()"),
                "reload" => view.reload(),
                "stop" => view.evaluate_script("window.stop()"),
                "focus" => view.focus(),
                "devtools" => {
                    view.open_devtools();
                    Ok(())
                }
                other => return Err(format!("browserRun: unknown action {other:?}")),
            };
            result.map_err(|e| e.to_string())
        })
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
mod platform {
    use gpui::{AnyElement, EntityId, IntoElement as _, ParentElement as _, Styled as _, div};
    use serde_json::Value;
    use std::collections::HashSet;

    pub fn element(_id: String, _url: String) -> AnyElement {
        div().size_full().flex().items_center().justify_center().child("The built-in browser runs on macOS and Windows.").into_any_element()
    }
    pub fn set_shown(_views: HashSet<EntityId>, _covered: bool) {}
    pub fn release_focus() {}
    pub fn state(_id: &str) -> Option<Value> {
        None
    }
    pub fn run(_id: &str, _action: &str, _url: Option<&str>) -> Result<(), String> {
        Ok(())
    }
}
