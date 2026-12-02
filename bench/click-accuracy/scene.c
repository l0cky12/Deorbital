/* Throwaway: draws one test screen with real GTK3 widgets on whatever X display
 * DISPLAY points at, then prints {"id","instruction","bbox"} for the click target
 * in root-window pixels. Build: gcc scene.c -o scene $(pkg-config --cflags --libs gtk+-3.0) */
#include <gtk/gtk.h>
#include <stdio.h>
#include <stdlib.h>

#define W 1280
#define H 800

typedef struct { const char *id, *instruction; GtkWidget *target; GtkWidget *menu; } Scene;
static GtkWidget *root;
static Scene S;

static GtkWidget *frame_at(int x, int y, int w, int h) {
  GtkWidget *box = gtk_box_new(GTK_ORIENTATION_VERTICAL, 10);
  gtk_widget_set_size_request(box, w, h);
  gtk_style_context_add_class(gtk_widget_get_style_context(box), "card");
  gtk_container_set_border_width(GTK_CONTAINER(box), 18);
  gtk_fixed_put(GTK_FIXED(root), box, x, y);
  return box;
}
static GtkWidget *label(GtkWidget *box, const char *t, gboolean bold) {
  GtkWidget *l = gtk_label_new(NULL);
  char *m = g_markup_printf_escaped(bold ? "<b>%s</b>" : "%s", t);
  gtk_label_set_markup(GTK_LABEL(l), m); g_free(m);
  gtk_label_set_xalign(GTK_LABEL(l), 0); gtk_label_set_line_wrap(GTK_LABEL(l), TRUE);
  gtk_label_set_max_width_chars(GTK_LABEL(l), 40);
  gtk_box_pack_start(GTK_BOX(box), l, FALSE, FALSE, 0);
  return l;
}
static GtkWidget *btn_row(GtkWidget *box, GtkAlign a) {
  GtkWidget *r = gtk_box_new(GTK_ORIENTATION_HORIZONTAL, 8);
  gtk_widget_set_halign(r, a);
  gtk_box_pack_end(GTK_BOX(box), r, FALSE, FALSE, 0);
  return r;
}
static GtkWidget *btn(GtkWidget *row, const char *t) {
  GtkWidget *b = gtk_button_new_with_label(t);
  gtk_box_pack_start(GTK_BOX(row), b, FALSE, FALSE, 0);
  return b;
}

static void s01(void) { S.instruction = "Click the Save button to keep the changes.";
  GtkWidget *f = frame_at(420, 260, 440, 190); label(f, "Save changes?", TRUE);
  label(f, "Your changes to report.txt will be lost if you do not save them.", FALSE);
  GtkWidget *r = btn_row(f, GTK_ALIGN_END); btn(r, "Don't save"); btn(r, "Cancel"); S.target = btn(r, "Save"); }
static void s02(void) { S.instruction = "Click Cancel so the file is not deleted.";
  GtkWidget *f = frame_at(40, 560, 420, 170); label(f, "Delete file?", TRUE);
  label(f, "photo-2026.png will be moved to the trash.", FALSE);
  GtkWidget *r = btn_row(f, GTK_ALIGN_END); S.target = btn(r, "Cancel"); btn(r, "Delete"); }
static void s03(void) { S.instruction = "Open the Edit menu.";
  GtkWidget *f = frame_at(0, 0, W, 300); gtk_container_set_border_width(GTK_CONTAINER(f), 0);
  GtkWidget *mb = gtk_menu_bar_new(); gtk_box_pack_start(GTK_BOX(f), mb, FALSE, FALSE, 0);
  const char *n[] = {"File", "Edit", "View", "Help"};
  for (int i = 0; i < 4; i++) { GtkWidget *mi = gtk_menu_item_new_with_label(n[i]); gtk_menu_shell_append(GTK_MENU_SHELL(mb), mi); if (i == 1) S.target = mi; } }
static void s04(void) { S.instruction = "Click Save As… in the open File menu.";
  GtkWidget *f = frame_at(0, 0, W, 300); gtk_container_set_border_width(GTK_CONTAINER(f), 0);
  GtkWidget *mb = gtk_menu_bar_new(); gtk_box_pack_start(GTK_BOX(f), mb, FALSE, FALSE, 0);
  GtkWidget *file = gtk_menu_item_new_with_label("File"); gtk_menu_shell_append(GTK_MENU_SHELL(mb), file);
  GtkWidget *edit = gtk_menu_item_new_with_label("Edit"); gtk_menu_shell_append(GTK_MENU_SHELL(mb), edit);
  GtkWidget *menu = gtk_menu_new(); gtk_menu_item_set_submenu(GTK_MENU_ITEM(file), menu);
  const char *n[] = {"New", "Open…", "Save", "Save As…", "Quit"};
  for (int i = 0; i < 5; i++) { GtkWidget *mi = gtk_menu_item_new_with_label(n[i]); gtk_menu_shell_append(GTK_MENU_SHELL(menu), mi); if (i == 3) S.target = mi; }
  gtk_widget_show_all(menu); S.menu = file; }
static void s05(void) { S.instruction = "Click the Email field so you can type your address.";
  GtkWidget *f = frame_at(380, 200, 520, 330); label(f, "Sign in", TRUE);
  label(f, "Email", FALSE); S.target = gtk_entry_new(); gtk_box_pack_start(GTK_BOX(f), S.target, FALSE, FALSE, 0);
  label(f, "Password", FALSE); GtkWidget *p = gtk_entry_new(); gtk_entry_set_visibility(GTK_ENTRY(p), FALSE); gtk_box_pack_start(GTK_BOX(f), p, FALSE, FALSE, 0);
  btn(btn_row(f, GTK_ALIGN_END), "Sign in"); }
static void s06(void) { S.instruction = "Click the search box.";
  GtkWidget *f = frame_at(0, 0, W, 60); GtkWidget *r = gtk_box_new(GTK_ORIENTATION_HORIZONTAL, 12); gtk_box_pack_start(GTK_BOX(f), r, FALSE, FALSE, 0);
  label(r, "Inbox", TRUE); btn(r, "Compose"); btn(r, "Refresh");
  GtkWidget *sp = gtk_label_new(""); gtk_widget_set_hexpand(sp, TRUE); gtk_box_pack_start(GTK_BOX(r), sp, TRUE, TRUE, 0);
  S.target = gtk_search_entry_new(); gtk_widget_set_size_request(S.target, 240, -1); gtk_box_pack_end(GTK_BOX(r), S.target, FALSE, FALSE, 0); }
static void s07(void) { S.instruction = "Close the dialog with its × button.";
  GtkWidget *f = frame_at(360, 220, 560, 300); gtk_container_set_border_width(GTK_CONTAINER(f), 0);
  GtkWidget *hb = gtk_box_new(GTK_ORIENTATION_HORIZONTAL, 8); gtk_container_set_border_width(GTK_CONTAINER(hb), 8);
  gtk_style_context_add_class(gtk_widget_get_style_context(hb), "titlebar");
  GtkWidget *t = gtk_label_new(NULL); gtk_label_set_markup(GTK_LABEL(t), "<b>Welcome</b>"); gtk_box_pack_start(GTK_BOX(hb), t, TRUE, TRUE, 0);
  S.target = gtk_button_new_with_label("×"); gtk_widget_set_valign(S.target, GTK_ALIGN_CENTER); gtk_box_pack_end(GTK_BOX(hb), S.target, FALSE, FALSE, 0);
  gtk_box_pack_start(GTK_BOX(f), hb, FALSE, FALSE, 0);
  GtkWidget *c = gtk_box_new(GTK_ORIENTATION_VERTICAL, 8); gtk_container_set_border_width(GTK_CONTAINER(c), 18); gtk_box_pack_start(GTK_BOX(f), c, TRUE, TRUE, 0);
  label(c, "Thanks for installing the app. Take the quick tour or close this window to start.", FALSE); btn(btn_row(c, GTK_ALIGN_END), "Start tour"); }
static void s08(void) { S.instruction = "Tick the Remember me checkbox.";
  GtkWidget *f = frame_at(820, 120, 380, 260); label(f, "Preferences", TRUE);
  const char *n[] = {"Send usage reports", "Remember me", "Start at login"};
  for (int i = 0; i < 3; i++) { GtkWidget *c = gtk_check_button_new_with_label(n[i]); gtk_widget_set_halign(c, GTK_ALIGN_START); gtk_box_pack_start(GTK_BOX(f), c, FALSE, FALSE, 0); if (i == 1) S.target = c; } }
static void s09(void) { S.instruction = "Choose the Large text size.";
  GtkWidget *f = frame_at(120, 420, 380, 240); label(f, "Text size", TRUE);
  GtkWidget *g = NULL; const char *n[] = {"Small", "Medium", "Large"};
  for (int i = 0; i < 3; i++) { GtkWidget *r = gtk_radio_button_new_with_label_from_widget(GTK_RADIO_BUTTON(g), n[i]); if (!g) g = r; gtk_widget_set_halign(r, GTK_ALIGN_START); gtk_box_pack_start(GTK_BOX(f), r, FALSE, FALSE, 0); if (i == 2) S.target = r; } }
static void s10(void) { S.instruction = "Open the Language dropdown.";
  GtkWidget *f = frame_at(440, 300, 420, 200); label(f, "Language", TRUE);
  S.target = gtk_combo_box_text_new(); gtk_combo_box_text_append_text(GTK_COMBO_BOX_TEXT(S.target), "English"); gtk_combo_box_text_append_text(GTK_COMBO_BOX_TEXT(S.target), "Español");
  gtk_combo_box_set_active(GTK_COMBO_BOX(S.target), 0); gtk_box_pack_start(GTK_BOX(f), S.target, FALSE, FALSE, 0); }
static void s11(void) { S.instruction = "Go to the Privacy tab.";
  GtkWidget *f = frame_at(300, 160, 680, 420); GtkWidget *nb = gtk_notebook_new(); gtk_box_pack_start(GTK_BOX(f), nb, TRUE, TRUE, 0);
  const char *n[] = {"General", "Network", "Privacy", "Advanced"};
  for (int i = 0; i < 4; i++) { GtkWidget *l = gtk_label_new(n[i]); GtkWidget *page = gtk_label_new("Settings go here."); gtk_notebook_append_page(GTK_NOTEBOOK(nb), page, l); if (i == 2) S.target = l; } }
static void s12(void) { S.instruction = "Go to the next step of the setup.";
  GtkWidget *f = frame_at(740, 520, 520, 260); label(f, "Step 2 of 4: Choose a folder", TRUE);
  label(f, "Pick where your backups should be stored.", FALSE);
  GtkWidget *r = gtk_box_new(GTK_ORIENTATION_HORIZONTAL, 8); gtk_box_pack_end(GTK_BOX(f), r, FALSE, FALSE, 0);
  btn(r, "Back"); GtkWidget *sp = gtk_label_new(""); gtk_box_pack_start(GTK_BOX(r), sp, TRUE, TRUE, 0); S.target = btn(r, "Next"); }
static void s13(void) { S.instruction = "Click the Forgot your password? link.";
  GtkWidget *f = frame_at(80, 80, 460, 280); label(f, "Welcome back", TRUE);
  GtkWidget *e = gtk_entry_new(); gtk_entry_set_placeholder_text(GTK_ENTRY(e), "Password"); gtk_box_pack_start(GTK_BOX(f), e, FALSE, FALSE, 0);
  S.target = gtk_link_button_new_with_label("https://example.invalid/reset", "Forgot your password?"); gtk_widget_set_halign(S.target, GTK_ALIGN_START); gtk_box_pack_start(GTK_BOX(f), S.target, FALSE, FALSE, 0);
  btn(btn_row(f, GTK_ALIGN_END), "Log in"); }
static void s14(void) { S.instruction = "Click Rename.";
  GtkWidget *f = frame_at(560, 140, 220, 360);
  const char *n[] = {"Open", "Open With…", "Rename", "Delete", "Properties"};
  for (int i = 0; i < 5; i++) { GtkWidget *b = gtk_button_new_with_label(n[i]); gtk_box_pack_start(GTK_BOX(f), b, FALSE, FALSE, 0); if (i == 2) S.target = b; } }
static void s15(void) { S.instruction = "Select the Documents folder.";
  GtkWidget *f = frame_at(40, 120, 300, 420); label(f, "Places", TRUE);
  GtkWidget *lb = gtk_list_box_new(); gtk_box_pack_start(GTK_BOX(f), lb, TRUE, TRUE, 0);
  const char *n[] = {"Home", "Desktop", "Documents", "Downloads", "Music", "Pictures"};
  for (int i = 0; i < 6; i++) { GtkWidget *l = gtk_label_new(n[i]); gtk_label_set_xalign(GTK_LABEL(l), 0); gtk_widget_set_margin_top(l, 6); gtk_widget_set_margin_bottom(l, 6);
    GtkWidget *row = gtk_list_box_row_new(); gtk_container_add(GTK_CONTAINER(row), l); gtk_list_box_insert(GTK_LIST_BOX(lb), row, -1); if (i == 2) S.target = row; } }
static void s16(void) { S.instruction = "Turn on the Wi-Fi switch.";
  GtkWidget *f = frame_at(820, 460, 400, 260); label(f, "Network", TRUE);
  const char *n[] = {"Wi-Fi", "Bluetooth", "Airplane mode"};
  for (int i = 0; i < 3; i++) { GtkWidget *r = gtk_box_new(GTK_ORIENTATION_HORIZONTAL, 8); gtk_box_pack_start(GTK_BOX(f), r, FALSE, FALSE, 4);
    label(r, n[i], FALSE); GtkWidget *sw = gtk_switch_new(); gtk_switch_set_active(GTK_SWITCH(sw), i == 1); gtk_box_pack_end(GTK_BOX(r), sw, FALSE, FALSE, 0); if (i == 0) S.target = sw; } }
static void s17(void) { S.instruction = "Send the message by clicking Send.";
  GtkWidget *f = frame_at(300, 150, 680, 400); label(f, "New message", TRUE);
  GtkWidget *tv = gtk_text_view_new(); gtk_widget_set_size_request(tv, -1, 220); gtk_box_pack_start(GTK_BOX(f), tv, TRUE, TRUE, 0);
  GtkWidget *r = btn_row(f, GTK_ALIGN_END); btn(r, "Discard"); S.target = btn(r, "Send"); }
static void s18(void) { S.instruction = "Click Reject all in the cookie banner.";
  GtkWidget *f = frame_at(0, 660, W, 140); gtk_container_set_border_width(GTK_CONTAINER(f), 20);
  label(f, "We use cookies to improve this site. You can accept them all, reject the optional ones, or choose.", FALSE);
  GtkWidget *r = btn_row(f, GTK_ALIGN_START); btn(r, "Accept all"); S.target = btn(r, "Reject all"); btn(r, "Manage"); }
static void s19(void) { S.instruction = "Dismiss the error by clicking OK.";
  GtkWidget *f = frame_at(340, 280, 600, 260); label(f, "Could not open the file", TRUE);
  label(f, "The file is in a format this program does not recognise, or it may have been damaged during download. Try downloading it again.", FALSE);
  S.target = btn(btn_row(f, GTK_ALIGN_END), "OK"); }
static void s20(void) { S.instruction = "Add one more to the quantity with the + button.";
  GtkWidget *f = frame_at(900, 40, 340, 180); label(f, "Quantity", TRUE);
  GtkWidget *r = gtk_box_new(GTK_ORIENTATION_HORIZONTAL, 10); gtk_box_pack_start(GTK_BOX(f), r, FALSE, FALSE, 0);
  btn(r, "−"); GtkWidget *q = gtk_label_new("2"); gtk_box_pack_start(GTK_BOX(r), q, FALSE, FALSE, 8); S.target = btn(r, "+"); }

static void (*SCENES[])(void) = {s01,s02,s03,s04,s05,s06,s07,s08,s09,s10,s11,s12,s13,s14,s15,s16,s17,s18,s19,s20};

static gboolean report(gpointer d) {
  GtkAllocation a; GdkWindow *gw = gtk_widget_get_window(S.target); int ox = 0, oy = 0;
  gtk_widget_get_allocation(S.target, &a); gdk_window_get_origin(gw, &ox, &oy);
  printf("{\"id\":\"%s\",\"instruction\":\"%s\",\"bbox\":{\"x\":%d,\"y\":%d,\"w\":%d,\"h\":%d}}\n", S.id, S.instruction, ox + a.x, oy + a.y, a.width, a.height);
  fflush(stdout); return G_SOURCE_REMOVE;
}
static gboolean open_menu(gpointer d) {
  GtkWidget *menu = gtk_menu_item_get_submenu(GTK_MENU_ITEM(S.menu));
  gtk_menu_popup_at_widget(GTK_MENU(menu), S.menu, GDK_GRAVITY_SOUTH_WEST, GDK_GRAVITY_NORTH_WEST, NULL);
  g_timeout_add(300, report, NULL); return G_SOURCE_REMOVE;
}
int main(int argc, char **argv) {
  gtk_init(&argc, &argv);
  int n = argc > 1 ? atoi(argv[1]) : 0; if (n < 1 || n > 20) { fprintf(stderr, "usage: scene 1..20\n"); return 2; }
  char id[8]; snprintf(id, sizeof id, "%02d", n); S.id = g_strdup(id);
  GtkCssProvider *css = gtk_css_provider_new();
  gtk_css_provider_load_from_data(css, "window { background: #3b5b7a; } .card { background: #f6f5f4; border: 1px solid #888; border-radius: 6px; } * { font-size: 14px; }", -1, NULL);
  gtk_style_context_add_provider_for_screen(gdk_screen_get_default(), GTK_STYLE_PROVIDER(css), GTK_STYLE_PROVIDER_PRIORITY_USER);
  GtkWidget *win = gtk_window_new(GTK_WINDOW_TOPLEVEL);
  gtk_window_set_decorated(GTK_WINDOW(win), FALSE); gtk_window_set_default_size(GTK_WINDOW(win), W, H); gtk_window_move(GTK_WINDOW(win), 0, 0);
  root = gtk_fixed_new(); gtk_container_add(GTK_CONTAINER(win), root);
  SCENES[n - 1](); gtk_widget_show_all(win);
  if (S.menu) g_timeout_add(500, open_menu, NULL); else g_timeout_add(500, report, NULL);
  gtk_main(); return 0;
}
