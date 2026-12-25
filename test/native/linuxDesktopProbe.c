#include <assert.h>
#include <poll.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/types.h>
#include <unistd.h>

#include "pixels.h"

typedef int Display, Window, Pixmap, XImage;
typedef struct { unsigned long red_mask, green_mask, blue_mask; } Visual;
typedef struct { int width, height, class, map_state, border_width; Visual *visual; } XWindowAttributes;
enum { None = 0, False = 0, IsViewable = 1, InputOutput = 2, MAX_SCOPED_RECTS = 32 };
static int g_last_x11_error;
static Window windows[67];
static bool ambiguous, redirected;
static Visual visual = {0xff0000, 0xff00, 0xff};
static XImage pixels;
#define DefaultRootWindow(dpy) 99
#define DisplayWidth(dpy, screen) 4
#define DisplayHeight(dpy, screen) 4
#define XFree(data) ((void)0)
#define XSync(dpy, discard) ((void)0)
#define XDestroyImage(image) ((void)0)
#define XFreePixmap(dpy, pixmap) ((void)0)
#define XGetPixel(image, x, y) (*(image))
#define XGetImage(dpy, pixmap, ...) read_pixels(pixmap)
static bool XQueryTree(Display *d, Window win, Window *r, Window *p, Window **list, unsigned *n) {
    *list = windows;
    *n = 67;
    return true;
}
static bool XGetWindowAttributes(Display *d, Window win, XWindowAttributes *attr) {
    *attr = (XWindowAttributes){2, 2, InputOutput, IsViewable, 0, &visual};
    return true;
}
static bool XTranslateCoordinates(Display *d, Window win, Window root, int x, int y,
                                  int *rx, int *ry, Window *child) {
    *rx = *ry = 1;
    return true;
}
static bool read_x11_window_pid(Display *d, Window win, pid_t *pid) {
    *pid = win;
    return true;
}
static bool find_window_client_pid(Display *d, Window win, int depth, pid_t *pid, Window *client) {
    *client = win;
    return read_x11_window_pid(d, win, pid);
}
static void read_proc_comm(pid_t pid, char *out, size_t cap) {
    snprintf(out, cap, "%s", pid == 1 ? "editor" : "editor-helper");
}
static void read_x11_wm_class(Display *d, Window win, char *out, size_t cap) {
    snprintf(out, cap, "%s", win == 1 || (ambiguous && win == 2) ? "Notes" : "NotesTips");
}
static bool read_proc_starttime(pid_t pid, char *out, size_t cap) {
    snprintf(out, cap, "start-%d", pid);
    return true;
}
static Pixmap name_client(Display *d, Window client) { return redirected ? 100 + client : None; }
#define load_window_pixmap(dpy) name_client
static XImage *read_pixels(Pixmap id) {
    pixels = id == 101 ? 0x0000ff : 0xff0000;
    return &pixels;
}
static bool capture_x11_root_rgb(Display *d, RgbImage *out) {
    assert(false && "root contains 66 foreign overlays, including one arriving during capture");
    return false;
}
#include "scope.h"

#define HAVE_XINPUT2
typedef unsigned long Time;
typedef int KeyCode, gint, AtspiAccessible, AtspiText, AtspiEditableText, AtspiAction, GError;
typedef struct {
    int evtype, deviceid, sourceid, detail;
    Time time;
    struct { int mask_len; unsigned char *mask; } valuators;
    double *raw_values;
} XIRawEvent;
typedef struct { struct { int type, extension; XIRawEvent *data; } xcookie; } XEvent;
typedef struct { int mods; } XkbStateRec;
enum { XI_RawKeyPress, XI_RawButtonPress, XI_RawMotion, GenericEvent, TAKEOVER_MOVE_PX = 14,
       ControlMask = 1, Mod1Mask = 2, Mod4Mask = 4, Success = 0, MAX_STDIN_LINE_BYTES = 64 };
static int g_running = 1, queued, submissions, draft_caret, escapes;
static bool interrupt_insert, deny_caret;
static char draft[64];
static XIRawEvent key = {.evtype = XI_RawKeyPress, .detail = 9, .sourceid = 7};
#define XPending(dpy) queued
#define XGetEventData(dpy, cookie) true
#define XFreeEventData(dpy, cookie) ((void)0)
#define XkbGetState(dpy, use, state) Success
#define XIMaskIsSet(mask, axis) 0
#define poll(input, count, timeout) 0
#define json_get_string(...) ((void)0)
static void XNextEvent(Display *d, XEvent *event) {
    key.time += 120;
    event->xcookie.type = GenericEvent;
    event->xcookie.extension = 4;
    event->xcookie.data = &key;
    --queued;
}
static void write_json_line(const char *line) {
    if (strstr(line, "escape_down")) ++escapes;
}
#define atspi_accessible_get_editable_text_iface(target) target
#define atspi_accessible_get_text_iface(target) target
#define atspi_accessible_get_action_iface(target) target
#define atspi_text_get_n_selections(field, err) 0
#define atspi_text_get_caret_offset(field, err) draft_caret
#define atspi_text_set_caret_offset(field, offset, err) (!deny_caret && (draft_caret = (offset)))
#define atspi_action_do_action(act, index, err) (++submissions)
#define g_utf8_strlen(text, len) strlen(text)
#define g_clear_error(error) ((void)0)
#define g_object_unref(obj) ((void)0)
static bool atspi_editable_text_insert_text(int *edit, int at, const char *text, int len, GError **err) {
    memmove(draft + at + len, draft + at, strlen(draft + at) + 1);
    memcpy(draft + at, text, len);
    if (interrupt_insert) queued = 2;
    return true;
}
#include "insert.h"

int main(void) {
    Display display = 1;
    for (int i = 0; i < 67; ++i) windows[i] = i + 1;
    for (int attempt = 0; attempt < 3; ++attempt) {
        ambiguous = attempt == 0;
        redirected = attempt == 2;
        RgbImage frame = {0};
        PixelRect allowed[MAX_SCOPED_RECTS];
        int count = 0;
        pid_t pid = 0;
        char start[64] = {0};
        const char *hold;
        bool ok = capture_scoped_or_root_rgb(&display, "Notes", &pid, start, sizeof(start),
                                             &frame, allowed, &count, &hold);
        if (ambiguous) assert(!ok && !strcmp(hold, "scoped_app_ambiguous"));
        else if (!redirected) assert(!ok && !strcmp(hold, "scoped_capture_unavailable"));
        else {
            assert(ok && pid == 1 && count == 1 && frame.rgb[17] == 255);
            for (int i = 0; i < 16; ++i) assert(frame.rgb[i * 3] == 0);
        }
        free_rgb_image(&frame);
    }
    char commands[64] = "";
    size_t length = 0;
    PendingCommands pending = {commands, &length, commands, true};
    xi_opcode = 4;
    esc_keycode = 9;
    int field = 1;
    for (int attempt = 0; attempt < 3; ++attempt) {
        strcpy(draft, "Start end");
        draft_caret = 6;
        interrupt_insert = attempt == 0;
        deny_caret = attempt == 1;
        const char *reason = insert_background_text(&display, &pending, &field, "one ", true);
        assert(!strcmp(draft, "Start one end"));
        if (interrupt_insert) assert(!strcmp(reason, "text_inserted_aborted") && escapes == 2);
        else if (deny_caret) assert(!strcmp(reason, "text_inserted_caret_failed"));
        else assert(!reason && draft_caret == 10);
        assert(submissions == (attempt == 2));
    }
}
