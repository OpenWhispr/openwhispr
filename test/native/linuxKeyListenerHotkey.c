/* Prints what the evdev listener watches for each hotkey. A part it can't map
 * must refuse the whole hotkey: watched as its modifiers alone, Control+Up
 * would start dictation on every Ctrl shortcut. */
#define main listener_main
#include "../../resources/linux-key-listener.c"
#undef main

#define CODE(key) { key, #key }
static const struct { int code; const char *name; } CODE_NAMES[] = {
    CODE(KEY_UP), CODE(KEY_DOWN), CODE(KEY_LEFT), CODE(KEY_RIGHT),
    CODE(KEY_ENTER), CODE(KEY_BACKSPACE), CODE(KEY_DELETE), CODE(KEY_INSERT),
    CODE(KEY_SYSRQ), CODE(KEY_NUMLOCK), CODE(KEY_SCROLLLOCK), CODE(KEY_CAPSLOCK),
    CODE(KEY_KP0), CODE(KEY_KP9), CODE(KEY_KPDOT), CODE(KEY_KPPLUS),
    CODE(KEY_KPMINUS), CODE(KEY_KPASTERISK), CODE(KEY_KPSLASH),
    CODE(KEY_PLAYPAUSE), CODE(KEY_STOPCD), CODE(KEY_NEXTSONG), CODE(KEY_PREVIOUSSONG),
    CODE(KEY_D), CODE(KEY_SPACE), CODE(KEY_GRAVE), CODE(KEY_F8), CODE(KEY_F13),
    CODE(KEY_RIGHTALT),
};

static const char *code_name(int code) {
    for (size_t i = 0; i < sizeof(CODE_NAMES) / sizeof(CODE_NAMES[0]); i++) {
        if (CODE_NAMES[i].code == code) return CODE_NAMES[i].name;
    }
    return "?";
}

static void show(const char *hotkey) {
    if (parse_hotkey(hotkey) != 0) {
        printf("%s: refused\n", hotkey);
        return;
    }
    printf("%s:", hotkey);
    if (require_ctrl) printf(" ctrl");
    if (require_alt) printf(" alt");
    if (require_shift) printf(" shift");
    if (require_super) printf(" super");
    if (use_modifiers_only) printf(" modifiers-only\n");
    else printf(" %s\n", code_name(target_key));
}

static void show_device(const char *label, int code) {
    unsigned char bits[KEY_BITS_SIZE];
    memset(bits, 0, sizeof(bits));
    bits[code / 8] |= 1 << (code % 8);
    printf("%s: %s\n", label, watches_device_keys(bits) ? "watched" : "skipped");
}

int main(void) {
    /* Names the hotkey picker stores (HotkeyInput.tsx). */
    show("Control+Up");
    show("Control+Shift+Down");
    show("Alt+Left");
    show("Super+Right");
    show("Control+Enter");
    show("Control+Backspace");
    show("Control+Delete");
    show("Insert");
    show("Control+PrintScreen");
    show("Numlock");
    show("Scrolllock");
    show("num0");
    show("Control+num9");
    show("numdec");
    show("numadd");
    show("numsub");
    show("nummult");
    show("numdiv");
    show("MediaPlayPause");
    show("MediaStop");
    show("MediaNextTrack");
    show("MediaPreviousTrack");

    /* Electron spellings of the same keys. */
    show("Control+ArrowUp");
    show("Control+Return");
    show("Control+Del");
    show("Capslock");

    /* Keys mapped before, unchanged. */
    show("Control+D");
    show("Control+Shift+Space");
    show("`");
    show("F8");
    show("CommandOrControl+F13");
    show("RightAlt");
    show("Control + Up");

    /* Only a hotkey of nothing but modifiers is modifier-only. */
    show("Control+Super");
    show("Control+Alt");

    /* Anything else is refused, never watched as its modifiers. */
    show("Control+Foo");
    show("Control+Shift+Plus");
    show("LeftControl+Shift");
    show("Control+");
    show("Control++Up");
    show("Control+Super+Fn");
    show("");

    /* A refused hotkey leaves nothing behind for the next one. */
    parse_hotkey("Control+Shift+Super+Foo");
    printf("after refusal: ctrl=%d shift=%d super=%d key=%d\n", require_ctrl, require_shift,
           require_super, target_key);

    /* Media keys come from a node with no letter keys. */
    parse_hotkey("MediaPlayPause");
    show_device("media node, MediaPlayPause", KEY_PLAYPAUSE);
    show_device("keyboard, MediaPlayPause", KEY_A);
    parse_hotkey("F8");
    show_device("media node, F8", KEY_PLAYPAUSE);
    parse_hotkey("Control+Super");
    show_device("media node, Control+Super", KEY_PLAYPAUSE);

    /* The listener exits before opening any device, with the code the app reads
     * as a hotkey it can't watch. */
    char *refused[] = { "linux-key-listener", "Control+Foo", NULL };
    printf("exit: %d\n", listener_main(2, refused));
    return 0;
}
