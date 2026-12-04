//! The window has no frame: no title and no bar. The page fills it, and three small translucent
//! buttons (minimize, maximize or restore, close) float over its top-right corner. They are GTK
//! widgets, so the page gets no way to move, resize or close the window.

use gtk::prelude::*;
use tauri::WebviewWindow;

/// Width the buttons take at the window's right edge, in CSS pixels. The page keeps its own top-right
/// controls clear of it through `--window-controls` (see `page_script`).
const RESERVED_WIDTH: u32 = 112;

const STYLE: &str = "
.deorbital-controls { margin: 8px 8px 0 0; }
.deorbital-controls button {
  min-width: 28px; min-height: 28px; padding: 0; border: 0; border-radius: 999px;
  box-shadow: none; text-shadow: none;
  background-image: none; background-color: alpha(@theme_bg_color, 0.55);
  color: @theme_fg_color;
}
.deorbital-controls button:hover { background-color: alpha(@theme_bg_color, 0.92); }
.deorbital-controls button:active { background-color: @theme_bg_color; }
.deorbital-controls button.close:hover { background-color: #e5484d; color: #ffffff; }
.deorbital-controls button:focus { box-shadow: inset 0 0 0 2px alpha(@theme_selected_bg_color, 0.9); }
";

/// Script that tells the page how much room the buttons take. It sets one CSS variable and nothing
/// else; the page reads no state from the window and calls nothing.
pub fn page_script() -> String {
    format!(
        "(() => {{ try {{ const sheet = new CSSStyleSheet(); sheet.replaceSync(':root {{ --window-controls: {RESERVED_WIDTH}px; }}'); document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]; }} catch {{}} }})();"
    )
}

fn button(icon: &str, label: &str) -> (gtk::Button, gtk::Image) {
    let image = gtk::Image::from_icon_name(Some(icon), gtk::IconSize::Menu);
    let button = gtk::Button::new();
    button.add(&image);
    button.set_relief(gtk::ReliefStyle::None);
    button.set_focus_on_click(false);
    button.set_tooltip_text(Some(label));
    if let Some(accessible) = button.accessible() {
        gtk::atk::prelude::AtkObjectExt::set_name(&accessible, label);
    }
    (button, image)
}

/// Puts the page in an overlay that is the window's only child, with the three buttons over its
/// top-right corner. Run once, on the main thread, right after the window is built.
pub fn install(window: &WebviewWindow) -> Result<(), String> {
    let gtk_window = window.gtk_window().map_err(|e| e.to_string())?;
    let vbox = window.default_vbox().map_err(|e| e.to_string())?;
    let page = vbox
        .children()
        .into_iter()
        .next()
        .ok_or("the window holds no page")?;

    let provider = gtk::CssProvider::new();
    provider
        .load_from_data(STYLE.as_bytes())
        .map_err(|e| e.to_string())?;
    if let Some(screen) = gtk::gdk::Screen::default() {
        gtk::StyleContext::add_provider_for_screen(
            &screen,
            &provider,
            gtk::STYLE_PROVIDER_PRIORITY_APPLICATION,
        );
    }

    let (minimize, _) = button("window-minimize-symbolic", "Minimize");
    let (maximize, maximize_icon) = button("window-maximize-symbolic", "Maximize");
    let (close, _) = button("window-close-symbolic", "Close");
    close.style_context().add_class("close");

    let controls = gtk::Box::new(gtk::Orientation::Horizontal, 6);
    controls.style_context().add_class("deorbital-controls");
    controls.set_halign(gtk::Align::End);
    controls.set_valign(gtk::Align::Start);
    controls.pack_start(&minimize, false, false, 0);
    controls.pack_start(&maximize, false, false, 0);
    controls.pack_start(&close, false, false, 0);

    {
        let w = gtk_window.clone();
        minimize.connect_clicked(move |_| w.iconify());
    }
    {
        let w = gtk_window.clone();
        maximize.connect_clicked(move |_| {
            if w.is_maximized() {
                w.unmaximize();
            } else {
                w.maximize();
            }
        });
    }
    {
        let w = gtk_window.clone();
        close.connect_clicked(move |_| w.close());
    }
    {
        let maximize = maximize.clone();
        gtk_window.connect_window_state_event(move |_, state| {
            let (icon, label) = if state
                .new_window_state()
                .contains(gtk::gdk::WindowState::MAXIMIZED)
            {
                ("window-restore-symbolic", "Restore")
            } else {
                ("window-maximize-symbolic", "Maximize")
            };
            maximize_icon.set_from_icon_name(Some(icon), gtk::IconSize::Menu);
            maximize.set_tooltip_text(Some(label));
            gtk::glib::Propagation::Proceed
        });
    }

    // Tauri's border-resize handler expects the page's parent's parent to be the window, so the
    // overlay replaces the window's default box instead of sitting inside it.
    let overlay = gtk::Overlay::new();
    vbox.remove(&page);
    gtk_window.remove(&vbox);
    overlay.add(&page);
    overlay.add_overlay(&controls);
    overlay.set_overlay_pass_through(&controls, true);
    gtk_window.add(&overlay);
    overlay.show_all();
    Ok(())
}
