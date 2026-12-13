/* Feeds the evdev listener a held Ctrl+Shift+D released in each order. GNOME's
 * portal sends no Deactivated when a modifier comes up before D, so in Hold this
 * listener's KEY_UP is what stops the recording: not while the chord is held,
 * and as soon as the first of its keys is released. */
#define main listener_main
#include "../../resources/linux-key-listener.c"
#undef main

static void press_chord(void) {
    handle_key_event(KEY_LEFTCTRL, 1);
    handle_key_event(KEY_LEFTSHIFT, 1);
    handle_key_event(KEY_D, 1);
    handle_key_event(KEY_D, 2); /* autorepeat while held */
    printf("-- held\n");
}

int main(void) {
    parse_hotkey("Control+Shift+D");

    press_chord();
    handle_key_event(KEY_LEFTCTRL, 0); /* Ctrl first: Mutter sends nothing */
    printf("-- first key up\n");
    handle_key_event(KEY_D, 0);
    handle_key_event(KEY_LEFTSHIFT, 0);

    press_chord();
    handle_key_event(KEY_LEFTSHIFT, 0); /* Shift first */
    printf("-- first key up\n");
    handle_key_event(KEY_LEFTCTRL, 0);
    handle_key_event(KEY_D, 0);

    press_chord();
    handle_key_event(KEY_D, 0); /* D first: Mutter sends Deactivated too */
    printf("-- first key up\n");
    handle_key_event(KEY_LEFTSHIFT, 0);
    handle_key_event(KEY_LEFTCTRL, 0);
    return 0;
}
