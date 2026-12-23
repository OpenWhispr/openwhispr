/* Prints what the evdev listener watches for each hotkey. A part it can't map
 * must refuse the whole hotkey: watched as its modifiers alone, Control+Up
 * would start dictation on every Ctrl shortcut. */
#define main listener_main
#include "../../resources/linux-key-listener.c"
#undef main
#undef NDEBUG
#include <assert.h>

#define CODE(key) { key, #key }
static const struct { int code; const char *name; } CODE_NAMES[] = {
    CODE(KEY_UP), CODE(KEY_DOWN), CODE(KEY_LEFT), CODE(KEY_RIGHT),
    CODE(KEY_ENTER), CODE(KEY_BACKSPACE), CODE(KEY_DELETE), CODE(KEY_INSERT),
    CODE(KEY_SYSRQ), CODE(KEY_NUMLOCK), CODE(KEY_SCROLLLOCK), CODE(KEY_CAPSLOCK),
    CODE(KEY_KP0), CODE(KEY_KP9), CODE(KEY_KPDOT), CODE(KEY_KPPLUS),
    CODE(KEY_KPMINUS), CODE(KEY_KPASTERISK), CODE(KEY_KPSLASH),
    CODE(KEY_PLAYPAUSE), CODE(KEY_STOPCD), CODE(KEY_NEXTSONG), CODE(KEY_PREVIOUSSONG),
    CODE(KEY_D), CODE(KEY_SPACE), CODE(KEY_GRAVE), CODE(KEY_F8), CODE(KEY_F13),
    CODE(KEY_RIGHTALT), CODE(KEY_102ND),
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
    static const char *labels[] = { "ctrl", "alt", "shift", "super" };
    for (int i = 0; i < MODIFIER_COUNT; i++) {
        if (modifiers[i].required != OPTIONAL)
            printf(" %s%s", modifiers[i].required == RIGHT_SIDE ? "right-" : "", labels[i]);
    }
    if (!target_key) printf(" modifiers-only\n");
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
    show("Super+<");
    show("F8");
    show("CommandOrControl+F13");
    show("RightAlt");
    show("Control + Up");

    /* Only a hotkey of nothing but modifiers is modifier-only. */
    show("Control+Super");
    show("Control+Alt");

    /* Anything else is refused, never watched as its modifiers. */
    show("Control+Foo");
    show("Up+Down");
    show("RightControl+Up");
    show("Control+Shift+Plus");
    show("LeftControl+Shift");
    show("Control+");
    show("Control++Up");
    show("Control+Super+Fn");
    show("");

    /* A refused hotkey leaves nothing behind for the next one. */
    parse_hotkey("Control+Shift+Super+Foo");
    printf("after refusal: ctrl=%d shift=%d super=%d key=%d\n", modifiers[CTRL].required,
           modifiers[SHIFT].required, modifiers[SUPER].required, target_key);

    /* Media keys come from a node with no letter keys. */
    parse_hotkey("MediaPlayPause");
    show_device("media node, MediaPlayPause", KEY_PLAYPAUSE);
    show_device("keyboard, MediaPlayPause", KEY_A);
    parse_hotkey("F8");
    show_device("media node, F8", KEY_PLAYPAUSE);
    parse_hotkey("Control+Super");
    show_device("media node, Control+Super", KEY_PLAYPAUSE);

    parse_hotkey("Control+Enter");
    show_device("keypad Enter, Control+Enter", KEY_KPENTER);

    /* Drive the actual key state machine, including opposite-side and overlapping keys. */
    assert(parse_hotkey("Control+Shift+Up") == 0);
    handle_key_event(KEY_LEFTCTRL, 1);
    handle_key_event(KEY_LEFTSHIFT, 1);
    handle_key_event(KEY_T, 1);
    handle_key_event(KEY_T, 0);
    assert(!hotkey_active);
    handle_key_event(KEY_UP, 1);
    assert(hotkey_active);
    handle_key_event(KEY_UP, 0);
    assert(!hotkey_active);
    handle_key_event(KEY_LEFTSHIFT, 0);
    handle_key_event(KEY_LEFTCTRL, 0);

    assert(parse_hotkey("RightControl+Up") == 0);
    handle_key_event(KEY_UP, 1);
    assert(!hotkey_active);
    handle_key_event(KEY_UP, 0);
    handle_key_event(KEY_LEFTCTRL, 1);
    handle_key_event(KEY_UP, 1);
    assert(!hotkey_active);
    handle_key_event(KEY_UP, 0);
    handle_key_event(KEY_RIGHTCTRL, 1);
    handle_key_event(KEY_UP, 1);
    assert(hotkey_active);
    handle_key_event(KEY_RIGHTCTRL, 0);
    assert(!hotkey_active);
    handle_key_event(KEY_UP, 0);
    handle_key_event(KEY_LEFTCTRL, 0);

    assert(parse_hotkey("Control+Enter") == 0);
    handle_key_event(KEY_LEFTCTRL, 1);
    handle_key_event(KEY_KPENTER, 1);
    assert(hotkey_active);
    handle_key_event(KEY_ENTER, 1);
    handle_key_event(KEY_KPENTER, 0);
    assert(hotkey_active);
    handle_key_event(KEY_ENTER, 0);
    assert(!hotkey_active);
    handle_key_event(KEY_LEFTCTRL, 0);

    assert(parse_hotkey("RightAlt") == 0);
    handle_key_event(KEY_LEFTALT, 1);
    assert(!hotkey_active);
    handle_key_event(KEY_RIGHTALT, 1);
    assert(hotkey_active);
    handle_key_event(KEY_RIGHTALT, 0);
    assert(!hotkey_active);
    handle_key_event(KEY_LEFTALT, 0);

    assert(parse_hotkey("Control+Super") == 0);
    handle_key_event(KEY_RIGHTMETA, 1);
    assert(!hotkey_active);
    handle_key_event(KEY_LEFTCTRL, 1);
    assert(hotkey_active);
    handle_key_event(KEY_RIGHTMETA, 0);
    assert(!hotkey_active);
    handle_key_event(KEY_LEFTCTRL, 0);

    assert(parse_hotkey("PrintScreen") == 0);
    for (int i = 0; i < MODIFIER_COUNT; i++) {
        handle_key_event(modifiers[i].right, 1);
        handle_key_event(KEY_SYSRQ, 1);
        assert(!hotkey_active);
        handle_key_event(modifiers[i].right, 0);
        assert(!hotkey_active);
        handle_key_event(KEY_SYSRQ, 0);
    }

    handle_key_event(KEY_SYSRQ, 1);
    assert(hotkey_active);
    handle_key_event(KEY_LEFTCTRL, 1);
    handle_key_event(KEY_LEFTCTRL, 0);
    assert(hotkey_active);
    handle_key_event(KEY_SYSRQ, 0);
    assert(!hotkey_active);

    assert(parse_hotkey("Control+PrintScreen") == 0);
    handle_key_event(KEY_LEFTCTRL, 1);
    handle_key_event(KEY_LEFTSHIFT, 1);
    handle_key_event(KEY_SYSRQ, 1);
    assert(!hotkey_active);
    handle_key_event(KEY_SYSRQ, 0);
    handle_key_event(KEY_LEFTSHIFT, 0);
    handle_key_event(KEY_SYSRQ, 1);
    assert(hotkey_active);
    handle_key_event(KEY_LEFTCTRL, 0);
    assert(!hotkey_active);
    handle_key_event(KEY_SYSRQ, 0);

    unsigned char print_device[KEY_BITS_SIZE] = {0};
    print_device[KEY_SYSRQ / 8] |= 1 << (KEY_SYSRQ % 8);
    print_device[KEY_LEFTCTRL / 8] |= 1 << (KEY_LEFTCTRL % 8);
    print_device[KEY_LEFTSHIFT / 8] |= 1 << (KEY_LEFTSHIFT % 8);
    assert(hotkey_satisfied(print_device));

    /* A readable media node alone can serve MediaPlayPause but needs a
     * second readable device that supplies Control for the modified chord. */
    unsigned char readable[KEY_BITS_SIZE] = {0};
    readable[KEY_PLAYPAUSE / 8] |= 1 << (KEY_PLAYPAUSE % 8);
    assert(parse_hotkey("MediaPlayPause") == 0 && hotkey_satisfied(readable));
    assert(parse_hotkey("Control+MediaPlayPause") == 0 && !hotkey_satisfied(readable));
    readable[KEY_LEFTCTRL / 8] |= 1 << (KEY_LEFTCTRL % 8);
    assert(hotkey_satisfied(readable));
    char *check_refused[] = { "linux-key-listener", "--check", "Up+Down", NULL };
    assert(listener_main(3, check_refused) == EXIT_UNRECOGNIZED_KEY);

    /* The listener exits before opening any device, with the code the app reads
     * as a hotkey it can't watch. */
    char *refused[] = { "linux-key-listener", "Control+Foo", NULL };
    printf("exit: %d\n", listener_main(2, refused));
    return 0;
}
