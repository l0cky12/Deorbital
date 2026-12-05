//! The window has no frame: no title and no bar. The page fills it, and three small translucent
//! buttons (minimize, maximize or restore, close) float over its top-right corner. They are GTK
//! widgets, so the page gets no way to move, resize or close the window.

use gtk::prelude::*;
use tauri::WebviewWindow;

const BUTTON: u32 = 28;
const GAP: u32 = 6;
const MARGIN: u32 = 8;

/// What the buttons take at the window's top-right corner, in CSS pixels, with 8 to spare. The page
/// keeps its own controls clear of it through `--window-controls` and `--window-controls-h`.
pub const RESERVED_WIDTH: u32 = 3 * BUTTON + 2 * GAP + MARGIN + 8;
pub const RESERVED_HEIGHT: u32 = MARGIN + BUTTON + 8;

fn style() -> String {
    format!(
        "
.deorbital-controls {{ margin: {MARGIN}px {MARGIN}px 0 0; }}
.deorbital-controls button {{
  min-width: {BUTTON}px; min-height: {BUTTON}px; padding: 0; border: 0; border-radius: 999px;
  box-shadow: none; text-shadow: none;
  background-image: none; background-color: alpha(@theme_bg_color, 0.55);
  color: @theme_fg_color;
}}
.deorbital-controls button:hover {{ background-color: alpha(@theme_bg_color, 0.92); }}
.deorbital-controls button:active {{ background-color: @theme_bg_color; }}
.deorbital-controls button.close:hover {{ background-color: #e5484d; color: #ffffff; }}
.deorbital-controls button:focus {{ box-shadow: inset 0 0 0 2px alpha(@theme_selected_bg_color, 0.9); }}
"
    )
}

/// The script (`controls.js`) that sets the two variables on every page.
pub fn page_script() -> String {
    include_str!("controls.js")
        .replace("__WIDTH__", &RESERVED_WIDTH.to_string())
        .replace("__HEIGHT__", &RESERVED_HEIGHT.to_string())
}

/// Hyprland ignores a client's request to minimize, so there the window hides instead. The launcher
/// picked again, or a click on a notification, brings it back (`bring_forward` in `main.rs`).
fn hides_to_minimize(hyprland_signature: Option<std::ffi::OsString>) -> bool {
    hyprland_signature.is_some_and(|signature| !signature.is_empty())
}

fn minimize_window(window: &gtk::ApplicationWindow) {
    if hides_to_minimize(std::env::var_os("HYPRLAND_INSTANCE_SIGNATURE")) {
        window.hide();
    } else {
        window.iconify();
    }
}

fn name(button: &gtk::Button, label: &str) {
    if let Some(accessible) = button.accessible() {
        gtk::atk::prelude::AtkObjectExt::set_name(&accessible, label);
    }
}

fn button(icon: &str, label: &str) -> (gtk::Button, gtk::Image) {
    let image = gtk::Image::from_icon_name(Some(icon), gtk::IconSize::Menu);
    let button = gtk::Button::new();
    button.add(&image);
    button.set_relief(gtk::ReliefStyle::None);
    button.set_focus_on_click(false);
    button.set_tooltip_text(Some(label));
    name(&button, label);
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
        .load_from_data(style().as_bytes())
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

    let controls = gtk::Box::new(gtk::Orientation::Horizontal, GAP as i32);
    controls.style_context().add_class("deorbital-controls");
    // The buttons sit at the physical right edge, where the page reserves room, in every locale.
    controls.set_direction(gtk::TextDirection::Ltr);
    controls.set_halign(gtk::Align::End);
    controls.set_valign(gtk::Align::Start);
    controls.pack_start(&minimize, false, false, 0);
    controls.pack_start(&maximize, false, false, 0);
    controls.pack_start(&close, false, false, 0);

    {
        let w = gtk_window.clone();
        minimize.connect_clicked(move |_| minimize_window(&w));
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
            let restorable = state
                .new_window_state()
                .contains(gtk::gdk::WindowState::MAXIMIZED);
            let (icon, label) = if restorable {
                ("window-restore-symbolic", "Restore")
            } else {
                ("window-maximize-symbolic", "Maximize")
            };
            maximize_icon.set_from_icon_name(Some(icon), gtk::IconSize::Menu);
            maximize.set_tooltip_text(Some(label));
            name(&maximize, label);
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
    gtk_window.add(&overlay);
    overlay.show_all();
    // Moving the page out of its box dropped the keyboard focus it took when the window was built.
    page.grab_focus();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn minimize_hides_the_window_only_under_hyprland() {
        assert!(hides_to_minimize(Some("abc123_1700000000_42".into())));
        assert!(!hides_to_minimize(Some("".into())));
        assert!(!hides_to_minimize(None));
    }

    #[test]
    fn the_page_script_sets_both_variables_to_the_reserved_size() {
        let script = page_script();
        assert!(!script.contains("__"), "every placeholder is filled");
        assert!(script.contains(&format!("--window-controls: {RESERVED_WIDTH}px")));
        assert!(script.contains(&format!("--window-controls-h: {RESERVED_HEIGHT}px")));
    }
}
