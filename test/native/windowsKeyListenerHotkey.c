/* Checks what the Windows listener watches for each hotkey. A part it can't map
 * must refuse the whole hotkey: watched as its modifiers alone, Control+num0
 * would start dictation on every Ctrl shortcut. */
#define main WindowsKeyListenerMain
#include "../../resources/windows-key-listener.c"
#undef main

// Not assert(): a build with NDEBUG would turn every check into a no-op.
static int failures = 0;
#define EXPECT(condition)                                                     \
    do {                                                                      \
        if (!(condition)) {                                                   \
            fprintf(stderr, "FAIL line %d: %s\n", __LINE__, #condition);      \
            failures++;                                                       \
        }                                                                     \
    } while (0)

enum { MODS_NONE = 0, MODS_CTRL = 1, MODS_ALT = 2, MODS_SHIFT = 4, MODS_WIN = 8 };

static int RequiredModifiers(void) {
    return (g_requireCtrl ? MODS_CTRL : 0) | (g_requireAlt ? MODS_ALT : 0) |
           (g_requireShift ? MODS_SHIFT : 0) | (g_requireWin ? MODS_WIN : 0);
}

// `vk` 0 means the hotkey is its modifiers alone.
static void CheckHotkey(int line, const char* hotkey, DWORD vk, int modifiers) {
    if (!ParseHotkey(hotkey)) {
        fprintf(stderr, "FAIL line %d: '%s' was refused\n", line, hotkey);
        failures++;
        return;
    }
    if (g_targetVk != vk || RequiredModifiers() != modifiers ||
        g_useModifiersOnly != (vk == 0)) {
        fprintf(stderr,
                "FAIL line %d: '%s' watches VK=0x%02lX modifiers=%d modifiersOnly=%d, "
                "expected VK=0x%02lX modifiers=%d\n",
                line, hotkey, g_targetVk, RequiredModifiers(), g_useModifiersOnly, vk,
                modifiers);
        failures++;
    }
}
#define EXPECT_HOTKEY(hotkey, vk, modifiers) CheckHotkey(__LINE__, hotkey, vk, modifiers)

static void CheckRefused(int line, const char* hotkey) {
    if (ParseHotkey(hotkey)) {
        fprintf(stderr, "FAIL line %d: '%s' was accepted (VK=0x%02lX modifiers=%d)\n", line,
                hotkey, g_targetVk, RequiredModifiers());
        failures++;
        return;
    }
    // A refusal leaves nothing from this hotkey or the one before it.
    if (g_targetVk != 0 || RequiredModifiers() != MODS_NONE || g_useModifiersOnly) {
        fprintf(stderr, "FAIL line %d: refusing '%s' left a hotkey set\n", line, hotkey);
        failures++;
    }
}
#define EXPECT_REFUSED(hotkey) CheckRefused(__LINE__, hotkey)

// Every key name the hotkey picker stores (CODE_TO_KEY in HotkeyInput.tsx),
// spelled as it stores them. Letters, digits and F1-F24 are checked in loops.
static const KeyName PICKER_KEYS[] = {
    { "`", VK_OEM_3 },          { "-", VK_OEM_MINUS },        { "=", VK_OEM_PLUS },
    { "[", VK_OEM_4 },          { "]", VK_OEM_6 },            { "\\", VK_OEM_5 },
    { ";", VK_OEM_1 },          { "'", VK_OEM_7 },            { ",", VK_OEM_COMMA },
    { ".", VK_OEM_PERIOD },     { "/", VK_OEM_2 },
    { "Space", VK_SPACE },      { "Esc", VK_ESCAPE },         { "Tab", VK_TAB },
    { "Enter", VK_RETURN },     { "Backspace", VK_BACK },
    { "Up", VK_UP },            { "Down", VK_DOWN },
    { "Left", VK_LEFT },        { "Right", VK_RIGHT },
    { "Insert", VK_INSERT },    { "Delete", VK_DELETE },
    { "Home", VK_HOME },        { "End", VK_END },
    { "PageUp", VK_PRIOR },     { "PageDown", VK_NEXT },
    { "Pause", VK_PAUSE },      { "Scrolllock", VK_SCROLL },
    { "PrintScreen", VK_SNAPSHOT }, { "Numlock", VK_NUMLOCK },
    { "num0", VK_NUMPAD0 },     { "num1", VK_NUMPAD1 },       { "num2", VK_NUMPAD2 },
    { "num3", VK_NUMPAD3 },     { "num4", VK_NUMPAD4 },       { "num5", VK_NUMPAD5 },
    { "num6", VK_NUMPAD6 },     { "num7", VK_NUMPAD7 },       { "num8", VK_NUMPAD8 },
    { "num9", VK_NUMPAD9 },
    { "numadd", VK_ADD },       { "numsub", VK_SUBTRACT },    { "nummult", VK_MULTIPLY },
    { "numdiv", VK_DIVIDE },    { "numdec", VK_DECIMAL },
    { "MediaPlayPause", VK_MEDIA_PLAY_PAUSE },
    { "MediaStop", VK_MEDIA_STOP },
    { "MediaNextTrack", VK_MEDIA_NEXT_TRACK },
    { "MediaPreviousTrack", VK_MEDIA_PREV_TRACK },
    // A lone modifier is stored by side, and only the right side.
    { "RightControl", VK_RCONTROL }, { "RightAlt", VK_RMENU },
    { "RightShift", VK_RSHIFT },     { "RightSuper", VK_RWIN },
};

static void TestPickerKeys(void) {
    char name[8];
    for (size_t i = 0; i < sizeof(PICKER_KEYS) / sizeof(PICKER_KEYS[0]); i++) {
        EXPECT_HOTKEY(PICKER_KEYS[i].name, PICKER_KEYS[i].vk, MODS_NONE);
    }
    for (char c = 'A'; c <= 'Z'; c++) {
        snprintf(name, sizeof(name), "%c", c);
        EXPECT_HOTKEY(name, (DWORD)c, MODS_NONE);
    }
    for (char c = '0'; c <= '9'; c++) {
        snprintf(name, sizeof(name), "%c", c);
        EXPECT_HOTKEY(name, (DWORD)c, MODS_NONE);
    }
    for (int n = 1; n <= 24; n++) {
        snprintf(name, sizeof(name), "F%d", n);
        EXPECT_HOTKEY(name, (DWORD)(VK_F1 + n - 1), MODS_NONE);
    }
}

static void TestChords(void) {
    // Each of these used to be watched as its modifiers alone.
    EXPECT_HOTKEY("Control+num0", VK_NUMPAD0, MODS_CTRL);
    EXPECT_HOTKEY("Control+Shift+numadd", VK_ADD, MODS_CTRL | MODS_SHIFT);
    EXPECT_HOTKEY("Alt+Enter", VK_RETURN, MODS_ALT);
    EXPECT_HOTKEY("Super+MediaPlayPause", VK_MEDIA_PLAY_PAUSE, MODS_WIN);
    EXPECT_HOTKEY("Control+Alt+MediaNextTrack", VK_MEDIA_NEXT_TRACK, MODS_CTRL | MODS_ALT);

    EXPECT_HOTKEY("Alt+Delete", VK_DELETE, MODS_ALT);
    EXPECT_HOTKEY("Control+PrintScreen", VK_SNAPSHOT, MODS_CTRL);
    EXPECT_HOTKEY("Control+Shift+Up", VK_UP, MODS_CTRL | MODS_SHIFT);
    EXPECT_HOTKEY("Control+Shift+Space", VK_SPACE, MODS_CTRL | MODS_SHIFT);
    EXPECT_HOTKEY("CommandOrControl+F13", VK_F13, MODS_CTRL);
    EXPECT_HOTKEY("Super+Shift+R", 'R', MODS_WIN | MODS_SHIFT);
    EXPECT_HOTKEY("Control+Shift+K", 'K', MODS_CTRL | MODS_SHIFT);

    // Only a hotkey made of nothing but modifiers is modifier-only.
    EXPECT_HOTKEY("Control+Super", 0, MODS_CTRL | MODS_WIN);
    EXPECT_HOTKEY("Control+Alt", 0, MODS_CTRL | MODS_ALT);
    EXPECT_HOTKEY("Control+Super+Alt+Shift", 0, MODS_CTRL | MODS_WIN | MODS_ALT | MODS_SHIFT);
}

static void TestAliases(void) {
    EXPECT_HOTKEY("Return", VK_RETURN, MODS_NONE);
    EXPECT_HOTKEY("Ins", VK_INSERT, MODS_NONE);
    EXPECT_HOTKEY("Del", VK_DELETE, MODS_NONE);
    EXPECT_HOTKEY("Escape", VK_ESCAPE, MODS_NONE);
    EXPECT_HOTKEY("Print", VK_SNAPSHOT, MODS_NONE);
    EXPECT_HOTKEY("Control+ArrowUp", VK_UP, MODS_CTRL);
    EXPECT_HOTKEY("Capslock", VK_CAPITAL, MODS_NONE);
    EXPECT_HOTKEY("Backquote", VK_OEM_3, MODS_NONE);
    EXPECT_HOTKEY("VolumeUp", VK_VOLUME_UP, MODS_NONE);
    EXPECT_HOTKEY("VolumeDown", VK_VOLUME_DOWN, MODS_NONE);
    EXPECT_HOTKEY("VolumeMute", VK_VOLUME_MUTE, MODS_NONE);
    EXPECT_HOTKEY("RightCtrl", VK_RCONTROL, MODS_NONE);
    EXPECT_HOTKEY("RightWin", VK_RWIN, MODS_NONE);
    // Names and modifiers match ignoring case, and spaces around a part.
    EXPECT_HOTKEY("control+NUM0", VK_NUMPAD0, MODS_CTRL);
    EXPECT_HOTKEY("ctrl+shift+f11", VK_F11, MODS_CTRL | MODS_SHIFT);
    EXPECT_HOTKEY(" Control + Up ", VK_UP, MODS_CTRL);
}

static void TestRefusals(void) {
    char tooLong[300];

    EXPECT_REFUSED("Control+Foo");
    EXPECT_REFUSED("Foo");
    EXPECT_REFUSED("Control+Shift+Plus");
    EXPECT_REFUSED("LeftControl+Shift");
    EXPECT_REFUSED("Control+Super+Fn");

    // Empty parts: these used to drop the part and keep the modifiers.
    EXPECT_REFUSED("");
    EXPECT_REFUSED("Control+");
    EXPECT_REFUSED("+Up");
    EXPECT_REFUSED("Control++Up");
    EXPECT_REFUSED("Control+ +Up");

    // No raw VK codes: atoi("65") was 'A', atoi("123abc") VK_F12.
    EXPECT_REFUSED("0x41");
    EXPECT_REFUSED("65");
    EXPECT_REFUSED("123abc");
    EXPECT_REFUSED("Control+0x70");

    // One regular key: the hook can't watch two.
    EXPECT_REFUSED("Control+A+B");
    EXPECT_REFUSED("num0+num1");

    // Refused whole rather than cut short to a different hotkey.
    memset(tooLong, 'A', sizeof(tooLong) - 1);
    memcpy(tooLong, "Control+", 8);
    tooLong[sizeof(tooLong) - 1] = '\0';
    EXPECT_REFUSED(tooLong);

    // A refusal clears the hotkey parsed before it.
    EXPECT_HOTKEY("Control+Shift+Up", VK_UP, MODS_CTRL | MODS_SHIFT);
    EXPECT_REFUSED("Control+Shift+Foo");
}

static void TestExitCode(void) {
    // The app reads exit code 2 as a hotkey the listener can't watch, not a
    // blocked listener (windowsKeyManager.js UNRECOGNIZED_KEY_EXIT_CODE).
    char* unknownKeyArgs[] = {"windows-key-listener", "Control+Foo", NULL};
    char* emptyPartArgs[] = {"windows-key-listener", "Control+", NULL};
    EXPECT(WindowsKeyListenerMain(2, unknownKeyArgs) == 2);
    EXPECT(WindowsKeyListenerMain(2, emptyPartArgs) == 2);
}

int main(void) {
    TestPickerKeys();
    TestChords();
    TestAliases();
    TestRefusals();
    TestExitCode();
    if (failures == 0) printf("windows-key-listener hotkey parsing: all checks passed\n");
    return failures == 0 ? 0 : 1;
}
