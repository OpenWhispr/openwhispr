/* Feed the listener kernel-format events without requiring a keyboard or uinput. */
#define main listener_main
#include "../../resources/linux-key-listener.c"
#undef main
#include <assert.h>

static void key(int device, uint64_t ms, int code, int value) {
    struct input_event event = { .type = EV_KEY, .code = code, .value = value };
    event.input_event_sec = ms / 1000;
    event.input_event_usec = ms % 1000 * 1000;
    portal_key_event(device, &event);
}

int main(void) {
    portal_release = 1;
    device_count = 2;
    parse_hotkey("Ctrl+Shift+D");
    key(0, 10, KEY_LEFTCTRL, 1);
    key(0, 20, KEY_LEFTSHIFT, 1);
    key(0, 30, KEY_D, 1);
    key(0, 40, KEY_UP, 1);
    key(0, 50, KEY_UP, 0);
    key(1, 60, KEY_D, 1);
    key(1, 70, KEY_D, 0);
    key(1, 80, KEY_LEFTCTRL, 1);
    key(0, 90, KEY_LEFTCTRL, 0);
    assert(hotkey_active);
    key(1, 100, KEY_LEFTCTRL, 0);
    assert(!hotkey_active);
    key(0, 105, KEY_D, 0);

    /* Two different base keys sharing the portal's millisecond are ambiguous
     * whatever order the kernel records arrive in. Neither stroke is reported. */
    key(0, 110, KEY_LEFTCTRL, 1);
    key(0, 120, KEY_D, 1);
    key(0, 120, KEY_A, 1);
    key(0, 125, KEY_A, 0);
    key(0, 130, KEY_D, 0);
    key(0, 140, KEY_A, 1);
    key(0, 140, KEY_D, 1);
    key(0, 150, KEY_D, 0);
    key(0, 155, KEY_A, 0);

    key(0, UINT32_MAX - 5ULL, KEY_D, 1);
    key(0, UINT32_MAX + 20ULL, KEY_D, 0);
    assert(map_key_name("ArrowLeft") == KEY_LEFT);
    assert(map_key_name("Enter") == KEY_ENTER);
    assert(map_key_name("PrintScreen") == KEY_SYSRQ);

    parse_hotkey("LOGO+ALT+Page_Up");
    assert(target_key == KEY_PAGEUP && require_super && require_alt && !require_shift);
    parse_hotkey("CTRL+Page_Down");
    assert(target_key == KEY_PAGEDOWN && require_ctrl && !require_super);
    parse_hotkey("SHIFT+Scroll_Lock");
    assert(target_key == KEY_SCROLLLOCK && require_shift);
    parse_hotkey("CTRL+comma");
    assert(target_key == KEY_COMMA && require_ctrl && !require_shift);
    parse_hotkey("CTRL+SHIFT+grave");
    assert(target_key == KEY_GRAVE && require_shift);
    parse_hotkey("CTRL+asciitilde");
    assert(target_key == KEY_GRAVE && require_ctrl && require_shift);
    parse_hotkey("CTRL+at");
    assert(target_key == KEY_2 && is_required_modifier(KEY_LEFTSHIFT));
    parse_hotkey("ALT+question");
    assert(target_key == KEY_SLASH && require_alt && require_shift);
    parse_hotkey("CTRL+XF86Launch7");
    assert(target_key == 0);
    parse_hotkey("NUM+CTRL+d");
    assert(target_key == 0);

    portal_release = 0;
    parse_hotkey("Control+Super");
    assert(use_modifiers_only && require_ctrl && require_super);
    parse_hotkey("Ctrl+question");
    assert(target_key == 0 && !require_shift);
    return 0;
}
