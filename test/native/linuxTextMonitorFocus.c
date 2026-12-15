#define _GNU_SOURCE
#include <atspi/atspi.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* A stubbed AT-SPI tree, kept off the real desktop and bus. Nodes are plain
 * GObjects; their children, states, text, role and embedded objects are object
 * data. */
static GObject *node_new(AtspiRole role) {
  GObject *node = g_object_new(G_TYPE_OBJECT, NULL);
  g_object_set_data(node, "role", GINT_TO_POINTER(role));
  g_object_set_data_full(node, "children", g_ptr_array_new_with_free_func(g_object_unref),
                         (GDestroyNotify)g_ptr_array_unref);
  return node;
}
static void node_add(GObject *parent, GObject *child) {
  g_ptr_array_add(g_object_get_data(parent, "children"), child);
}
static void node_set_state(GObject *node, AtspiStateType state) {
  AtspiStateSet *states = g_object_get_data(node, "states");
  if (!states) {
    states = atspi_state_set_new(NULL);
    g_object_set_data_full(node, "states", states, g_object_unref);
  }
  atspi_state_set_add(states, state);
}
static void node_set_text(GObject *node, const char *text) {
  g_object_set_data_full(node, "text", g_strdup(text), g_free);
}

static GObject *desktop;

static int fixture_atspi_init(void) { return 0; }
static void fixture_atspi_set_timeout(gint timeout, gint startup_timeout) {}
static AtspiAccessible *fixture_get_desktop(gint index) {
  return (AtspiAccessible *)g_object_ref(desktop);
}
static gint fixture_child_count(AtspiAccessible *object, GError **error) {
  return (gint)((GPtrArray *)g_object_get_data(G_OBJECT(object), "children"))->len;
}
static AtspiAccessible *fixture_child(AtspiAccessible *object, gint index, GError **error) {
  GPtrArray *children = g_object_get_data(G_OBJECT(object), "children");
  if (index < 0 || (guint)index >= children->len) return NULL;
  return (AtspiAccessible *)g_object_ref(g_ptr_array_index(children, index));
}
static AtspiStateSet *fixture_state_set(AtspiAccessible *object) {
  AtspiStateSet *states = g_object_get_data(G_OBJECT(object), "states");
  return states ? g_object_ref(states) : atspi_state_set_new(NULL);
}
static gint fixture_process_id(AtspiAccessible *object, GError **error) { return 4242; }
static AtspiRole fixture_role(AtspiAccessible *object, GError **error) {
  return (AtspiRole)GPOINTER_TO_INT(g_object_get_data(G_OBJECT(object), "role"));
}
static AtspiText *fixture_text_iface(AtspiAccessible *object) {
  return g_object_get_data(G_OBJECT(object), "text") ? (AtspiText *)g_object_ref(object) : NULL;
}
static gint fixture_character_count(AtspiText *text, GError **error) {
  return (gint)g_utf8_strlen(g_object_get_data(G_OBJECT(text), "text"), -1);
}
static gchar *fixture_text(AtspiText *text, gint start, gint end, GError **error) {
  if (g_object_get_data(G_OBJECT(text), "fail")) {
    g_set_error_literal(error, g_quark_from_static_string("fixture"), 1, "fixture read failure");
    return NULL;
  }
  const char *value = g_object_get_data(G_OBJECT(text), "text");
  const char *from = g_utf8_offset_to_pointer(value, start);
  const char *to = g_utf8_offset_to_pointer(value, end);
  return g_strndup(from, to - from);
}
static AtspiHypertext *fixture_hypertext_iface(AtspiAccessible *object) {
  return (AtspiHypertext *)g_object_ref(object);
}
static gint fixture_link_index(AtspiHypertext *hypertext, gint offset, GError **error) {
  const char *text = g_object_get_data(G_OBJECT(hypertext), "text");
  gint index = 0;
  for (gint i = 0; i < offset; i++, text = g_utf8_next_char(text)) {
    if (g_utf8_get_char(text) == 0xfffc) index++;
  }
  return g_utf8_get_char(text) == 0xfffc ? index : -1;
}
static AtspiHyperlink *fixture_link(AtspiHypertext *hypertext, gint index, GError **error) {
  return (AtspiHyperlink *)fixture_child((AtspiAccessible *)hypertext, index, error);
}
static AtspiAccessible *fixture_link_object(AtspiHyperlink *link, gint index, GError **error) {
  return (AtspiAccessible *)g_object_ref(link);
}

static int fixture_poll(useconds_t delay);
#define usleep fixture_poll
#define main text_monitor_main
#define atspi_init fixture_atspi_init
#define atspi_set_timeout fixture_atspi_set_timeout
#define atspi_get_desktop fixture_get_desktop
#define atspi_accessible_get_child_count fixture_child_count
#define atspi_accessible_get_child_at_index fixture_child
#define atspi_accessible_get_state_set fixture_state_set
#define atspi_accessible_get_process_id fixture_process_id
#define atspi_accessible_get_role fixture_role
#define atspi_accessible_get_text_iface fixture_text_iface
#define atspi_text_get_character_count fixture_character_count
#define atspi_text_get_text fixture_text
#define atspi_accessible_get_hypertext_iface fixture_hypertext_iface
#define atspi_hypertext_get_link_index fixture_link_index
#define atspi_hypertext_get_link fixture_link
#define atspi_hyperlink_get_object fixture_link_object
#include "../../resources/linux-text-monitor.c"
#undef main
#undef usleep

/* Change a node between the initial read and a single deterministic poll. */
static GObject *edit_target;
static const char *edit_value;
static int fixture_poll(useconds_t delay) {
  node_set_text(edit_target, edit_value);
  running = 0;
  return 0;
}

static char *run_monitor(void) {
  char *argv[] = {"linux-text-monitor", NULL};
  FILE *captured = tmpfile();
  int saved = dup(STDOUT_FILENO);
  fflush(stdout);
  dup2(fileno(captured), STDOUT_FILENO);
  running = edit_target != NULL;
  text_monitor_main(1, argv);
  edit_target = NULL;
  fflush(stdout);
  dup2(saved, STDOUT_FILENO);
  close(saved);
  rewind(captured);
  char lines[512];
  size_t len = fread(lines, 1, sizeof lines - 1, captured);
  lines[len] = '\0';
  fclose(captured);
  return g_strdup(g_strchomp(lines));
}

static int expect(const char *what, const char *expected) {
  char *actual = run_monitor();
  int ok = strcmp(actual, expected) == 0;
  if (!ok) fprintf(stderr, "%s: expected \"%s\", got \"%s\"\n", what, expected, actual);
  g_free(actual);
  return ok;
}

int main(void) {
  /* A panel app listed first keeps a FOCUSED button in a window that isn't
   * active, as plasmashell does; the paste went to an editor whose ACTIVE
   * window has a focused rich-text field made of two paragraphs. */
  desktop = node_new(ATSPI_ROLE_DESKTOP_FRAME);
  GObject *panel = node_new(ATSPI_ROLE_APPLICATION);
  GObject *panel_window = node_new(ATSPI_ROLE_WINDOW);
  GObject *panel_button = node_new(ATSPI_ROLE_PUSH_BUTTON);
  node_set_state(panel_button, ATSPI_STATE_FOCUSED);
  node_add(panel_window, panel_button);
  node_add(panel, panel_window);
  node_add(desktop, panel);

  GObject *editor = node_new(ATSPI_ROLE_APPLICATION);
  GObject *editor_window = node_new(ATSPI_ROLE_FRAME);
  node_set_state(editor_window, ATSPI_STATE_ACTIVE);
  GObject *composer = node_new(ATSPI_ROLE_ENTRY);
  node_set_state(composer, ATSPI_STATE_FOCUSED);
  node_set_state(composer, ATSPI_STATE_EDITABLE);
  node_set_text(composer, "\xEF\xBF\xBC\xEF\xBF\xBC");
  GObject *first = node_new(ATSPI_ROLE_PARAGRAPH);
  node_set_text(first, "Hallo OpenWhispr");
  GObject *second = node_new(ATSPI_ROLE_PARAGRAPH);
  node_set_text(second, "zweite Zeile");
  node_add(composer, first);
  node_add(composer, g_object_ref(second));
  node_add(editor_window, g_object_ref(composer));
  node_add(editor, editor_window);
  node_add(desktop, editor);

  int valid = 1;
  char *both = g_base64_encode((const guchar *)"Hallo OpenWhispr\nzweite Zeile", 29);
  char *expected = g_strconcat("INITIAL_VALUE_B64:", both, NULL);
  valid &= expect("rich-text field in the active window", expected);
  g_free(expected);
  g_free(both);

  g_object_set_data(second, "fail", GINT_TO_POINTER(1));
  valid &= expect("unreadable paragraph", "NO_VALUE");
  g_object_set_data(second, "fail", NULL);

  node_set_text(composer, "plain field");
  valid &= expect("field without embedded objects", "INITIAL_VALUE:plain field");

  /* A missing Text interface on a later read must not look like a deletion. */
  node_set_text(composer, "Öffne \uFFFCWhispr");
  g_object_set_data(first, "role", GINT_TO_POINTER(ATSPI_ROLE_LINK));
  node_set_text(first, "Open");
  edit_target = first;
  edit_value = NULL;
  valid &= expect("lost Text interface", "INITIAL_VALUE:Öffne OpenWhispr");
  valid &= expect("missing Text interface at startup", "NO_VALUE");

  /* Keep a separator when returning to inline text, including on edits. */
  g_object_set_data(first, "role", GINT_TO_POINTER(ATSPI_ROLE_PARAGRAPH));
  node_set_text(first, "team");
  node_set_text(composer, "\uFFFCOpenWispr");
  edit_target = composer;
  edit_value = "\uFFFCOpenWhispr";
  valid &= expect("block followed by inline text",
                  "INITIAL_VALUE_B64:dGVhbQpPcGVuV2lzcHI=\nCHANGED_B64:dGVhbQpPcGVuV2hpc3By");

  node_set_text(first, "first");
  node_set_text(second, "\n");
  node_set_text(composer, "\uFFFC\uFFFClast");
  valid &= expect("blank paragraph", "INITIAL_VALUE_B64:Zmlyc3QKCmxhc3Q=");

  /* A stale chat message can be FOCUSED in the very same window (#3133).
   * Without a composer, never fall back to another app's stale text field. */
  GObject *stale = node_new(ATSPI_ROLE_ENTRY);
  node_set_state(stale, ATSPI_STATE_FOCUSED);
  node_set_state(stale, ATSPI_STATE_EDITABLE);
  node_set_text(stale, "inactive field");
  node_add(panel_window, stale);
  GPtrArray *children = g_object_get_data(editor_window, "children");
  g_ptr_array_remove(children, composer);
  GObject *message = node_new(ATSPI_ROLE_STATIC);
  node_set_state(message, ATSPI_STATE_FOCUSED);
  node_set_text(message, "stale message");
  node_add(editor_window, message);
  valid &= expect("no writable target in the active window", "NO_ELEMENT");
  node_add(editor_window, g_object_ref(composer));
  node_set_text(composer, "\uFFFC");
  node_set_text(first, "hola Shunade");
  edit_target = first;
  edit_value = "hola Sinead";
  valid &= expect("composer edit after stale focus", "INITIAL_VALUE:hola Shunade\nCHANGED:hola Sinead");
  edit_target = message;
  edit_value = "updated message";
  valid &= expect("ignore a chat update", "INITIAL_VALUE:hola Sinead");

  g_object_set_data(composer, "role", GINT_TO_POINTER(ATSPI_ROLE_PASSWORD_TEXT));
  valid &= expect("password field", "NO_ELEMENT");
  g_object_set_data(composer, "role", GINT_TO_POINTER(ATSPI_ROLE_TERMINAL));
  valid &= expect("terminal", "NO_ELEMENT");

  g_object_unref(second);
  g_object_unref(composer);
  g_object_unref(desktop);
  if (!valid) return 1;
  puts("AT-SPI text monitor focus and rich-text checks passed");
  return 0;
}
