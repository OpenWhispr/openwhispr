/**
 * Windows Key Listener for Push-to-Talk
 *
 * Uses Windows Low-Level Keyboard Hook to detect key up/down events.
 * Accepts a hotkey such as "F8" or "Control+Shift+Space" as its argument, and
 * exits with code 2 when a part of it names no key it knows.
 * Outputs "KEY_DOWN" and "KEY_UP" to stdout.
 *
 * Compile with: cl /O2 windows-key-listener.c /Fe:windows-key-listener.exe user32.lib
 * Or with MinGW: gcc -O2 windows-key-listener.c -o windows-key-listener.exe -luser32
 */

#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static HHOOK g_hook = NULL;
static DWORD g_targetVk = 0;
static BOOL g_isKeyDown = FALSE;

// Modifier key requirements
static BOOL g_requireCtrl = FALSE;
static BOOL g_requireAlt = FALSE;
static BOOL g_requireShift = FALSE;
static BOOL g_requireWin = FALSE;
static BOOL g_useModifiersOnly = FALSE;
static BOOL g_ctrlDown = FALSE;
static BOOL g_altDown = FALSE;
static BOOL g_shiftDown = FALSE;
static BOOL g_leftWinDown = FALSE;
static BOOL g_rightWinDown = FALSE;
static BOOL g_altGrCtrlDown = FALSE;

// Its own exit code, so windowsKeyManager.js reads a hotkey this listener can't
// watch apart from a listener Windows blocked, and doesn't start it again.
#define EXIT_UNRECOGNIZED_KEY 2

// On AltGr layouts (e.g. AZERTY) Windows sends a synthetic Left Ctrl before
// every Right Alt press, marked by 0x200 in its scan code. It is not a Ctrl
// press, so AltGr must not satisfy a Ctrl+Alt hotkey. See #2762.
static BOOL IsAltGrCtrl(const KBDLLHOOKSTRUCT* kbd) {
    return kbd->vkCode == VK_LCONTROL && (kbd->scanCode & 0x200);
}

static BOOL IsCtrlVk(DWORD vkCode) {
    return vkCode == VK_CONTROL || vkCode == VK_LCONTROL || vkCode == VK_RCONTROL;
}

static BOOL IsAltVk(DWORD vkCode) {
    return vkCode == VK_MENU || vkCode == VK_LMENU || vkCode == VK_RMENU;
}

static BOOL IsShiftVk(DWORD vkCode) {
    return vkCode == VK_SHIFT || vkCode == VK_LSHIFT || vkCode == VK_RSHIFT;
}

static BOOL IsWinVk(DWORD vkCode) {
    return vkCode == VK_LWIN || vkCode == VK_RWIN;
}

static void UpdateModifierState(DWORD vkCode, BOOL isKeyDown) {
    if (IsCtrlVk(vkCode)) {
        g_ctrlDown = isKeyDown;
        return;
    }

    if (IsAltVk(vkCode)) {
        g_altDown = isKeyDown;
        return;
    }

    if (IsShiftVk(vkCode)) {
        g_shiftDown = isKeyDown;
        return;
    }

    if (vkCode == VK_LWIN) {
        g_leftWinDown = isKeyDown;
        return;
    }

    if (vkCode == VK_RWIN) {
        g_rightWinDown = isKeyDown;
    }
}

static BOOL IsRequiredModifierEvent(DWORD vkCode) {
    return (g_requireCtrl && IsCtrlVk(vkCode)) ||
           (g_requireAlt && IsAltVk(vkCode)) ||
           (g_requireShift && IsShiftVk(vkCode)) ||
           (g_requireWin && IsWinVk(vkCode));
}

// Sync tracked modifier state with actual key state for keys that are NOT
// the current hook event. GetAsyncKeyState() is unreliable for the key that
// triggered the current hook callback, but accurate for all other keys.
// This corrects stale state caused by missed key-up events (e.g. Win+L lock).
static void SyncModifierState(DWORD currentVkCode) {
    // GetAsyncKeyState reports AltGr's synthetic Left Ctrl as held, so it is
    // read per side and Left Ctrl is ignored while that synthetic press is down.
    if (!IsCtrlVk(currentVkCode))
        g_ctrlDown = (GetAsyncKeyState(VK_RCONTROL) & 0x8000) != 0 ||
                     ((GetAsyncKeyState(VK_LCONTROL) & 0x8000) != 0 && !g_altGrCtrlDown);
    if (!IsAltVk(currentVkCode))
        g_altDown = (GetAsyncKeyState(VK_MENU) & 0x8000) != 0;
    if (!IsShiftVk(currentVkCode))
        g_shiftDown = (GetAsyncKeyState(VK_SHIFT) & 0x8000) != 0;
    if (currentVkCode != VK_LWIN)
        g_leftWinDown = (GetAsyncKeyState(VK_LWIN) & 0x8000) != 0;
    if (currentVkCode != VK_RWIN)
        g_rightWinDown = (GetAsyncKeyState(VK_RWIN) & 0x8000) != 0;
}

static BOOL AreRequiredModifiersPressed(void) {
    if (g_requireCtrl && !g_ctrlDown) return FALSE;
    if (g_requireAlt && !g_altDown) return FALSE;
    if (g_requireShift && !g_shiftDown) return FALSE;
    if (g_requireWin && !(g_leftWinDown || g_rightWinDown)) return FALSE;
    return TRUE;
}

typedef struct {
    const char* name;
    DWORD vk;
} KeyName;

// The named keys the hotkey picker (HotkeyInput.tsx) stores, plus Electron's
// accelerator aliases for them, matched ignoring case. Single characters are
// mapped in ParseKeyCode.
static const KeyName KEY_NAMES[] = {
    { "F1", VK_F1 },   { "F2", VK_F2 },   { "F3", VK_F3 },   { "F4", VK_F4 },
    { "F5", VK_F5 },   { "F6", VK_F6 },   { "F7", VK_F7 },   { "F8", VK_F8 },
    { "F9", VK_F9 },   { "F10", VK_F10 }, { "F11", VK_F11 }, { "F12", VK_F12 },
    { "F13", VK_F13 }, { "F14", VK_F14 }, { "F15", VK_F15 }, { "F16", VK_F16 },
    { "F17", VK_F17 }, { "F18", VK_F18 }, { "F19", VK_F19 }, { "F20", VK_F20 },
    { "F21", VK_F21 }, { "F22", VK_F22 }, { "F23", VK_F23 }, { "F24", VK_F24 },

    { "Space", VK_SPACE },
    { "Escape", VK_ESCAPE },        { "Esc", VK_ESCAPE },
    { "Tab", VK_TAB },
    // The picker stores the numpad's Enter as Enter too: both send VK_RETURN.
    { "Enter", VK_RETURN },         { "Return", VK_RETURN },
    { "Backspace", VK_BACK },
    { "Delete", VK_DELETE },        { "Del", VK_DELETE },
    { "Insert", VK_INSERT },        { "Ins", VK_INSERT },
    { "Home", VK_HOME },
    { "End", VK_END },
    { "PageUp", VK_PRIOR },
    { "PageDown", VK_NEXT },
    { "Up", VK_UP },                { "ArrowUp", VK_UP },
    { "Down", VK_DOWN },            { "ArrowDown", VK_DOWN },
    { "Left", VK_LEFT },            { "ArrowLeft", VK_LEFT },
    { "Right", VK_RIGHT },          { "ArrowRight", VK_RIGHT },
    { "Pause", VK_PAUSE },
    { "PrintScreen", VK_SNAPSHOT }, { "Print", VK_SNAPSHOT },
    { "ScrollLock", VK_SCROLL },
    { "NumLock", VK_NUMLOCK },
    { "CapsLock", VK_CAPITAL },
    { "Backquote", VK_OEM_3 },
    { "Minus", VK_OEM_MINUS },
    { "Equal", VK_OEM_PLUS },

    // Only with Num Lock on: with it off, Windows sends the navigation keys
    // instead (num0 as Insert), which Electron's globalShortcut doesn't match in
    // Tap either.
    { "num0", VK_NUMPAD0 }, { "num1", VK_NUMPAD1 }, { "num2", VK_NUMPAD2 },
    { "num3", VK_NUMPAD3 }, { "num4", VK_NUMPAD4 }, { "num5", VK_NUMPAD5 },
    { "num6", VK_NUMPAD6 }, { "num7", VK_NUMPAD7 }, { "num8", VK_NUMPAD8 },
    { "num9", VK_NUMPAD9 },
    { "numdec", VK_DECIMAL },
    { "numadd", VK_ADD },
    { "numsub", VK_SUBTRACT },
    { "nummult", VK_MULTIPLY },
    { "numdiv", VK_DIVIDE },

    { "MediaPlayPause", VK_MEDIA_PLAY_PAUSE },
    { "MediaStop", VK_MEDIA_STOP },
    { "MediaNextTrack", VK_MEDIA_NEXT_TRACK },
    { "MediaPreviousTrack", VK_MEDIA_PREV_TRACK },
    { "VolumeUp", VK_VOLUME_UP },
    { "VolumeDown", VK_VOLUME_DOWN },
    { "VolumeMute", VK_VOLUME_MUTE },

    // Right-side modifier keys (used as single-key hotkeys)
    { "RightAlt", VK_RMENU },           { "RightOption", VK_RMENU },
    { "RightControl", VK_RCONTROL },    { "RightCtrl", VK_RCONTROL },
    { "RightShift", VK_RSHIFT },
    { "RightSuper", VK_RWIN },          { "RightWin", VK_RWIN },
    { "RightMeta", VK_RWIN },           { "RightCommand", VK_RWIN },
    { "RightCmd", VK_RWIN },
};

// Maps one key name to its virtual key code, or 0 when it names none. Raw VK
// codes ("0x41", "65") aren't accepted: the app only sends names, and parsing
// numbers read every unknown name as 0 and any name starting with digits as
// some other key.
DWORD ParseKeyCode(const char* keyName) {
    for (size_t i = 0; i < sizeof(KEY_NAMES) / sizeof(KEY_NAMES[0]); i++) {
        if (_stricmp(keyName, KEY_NAMES[i].name) == 0) return KEY_NAMES[i].vk;
    }

    if (strlen(keyName) == 1) {
        char c = keyName[0];
        if (c >= 'a' && c <= 'z') return (DWORD)(c - 'a' + 'A');
        if (c >= 'A' && c <= 'Z') return (DWORD)c;
        if (c >= '0' && c <= '9') return (DWORD)c;
        switch (c) {
            case '`': return VK_OEM_3;
            case '-': return VK_OEM_MINUS;
            case '=': return VK_OEM_PLUS;
            case '[': return VK_OEM_4;
            case ']': return VK_OEM_6;
            case '\\': return VK_OEM_5;
            case ';': return VK_OEM_1;
            case '\'': return VK_OEM_7;
            case ',': return VK_OEM_COMMA;
            case '.': return VK_OEM_PERIOD;
            case '/': return VK_OEM_2;
        }
    }

    return 0;
}

LRESULT CALLBACK LowLevelKeyboardProc(int nCode, WPARAM wParam, LPARAM lParam) {
    if (nCode == HC_ACTION) {
        KBDLLHOOKSTRUCT* kbd = (KBDLLHOOKSTRUCT*)lParam;
        BOOL isKeyDown = (wParam == WM_KEYDOWN || wParam == WM_SYSKEYDOWN);
        BOOL isKeyUp = (wParam == WM_KEYUP || wParam == WM_SYSKEYUP);
        BOOL isModifierEvent = IsCtrlVk(kbd->vkCode) || IsAltVk(kbd->vkCode) ||
                               IsShiftVk(kbd->vkCode) || IsWinVk(kbd->vkCode);

        if (IsAltGrCtrl(kbd)) {
            g_altGrCtrlDown = isKeyDown;
            return CallNextHookEx(g_hook, nCode, wParam, lParam);
        }
        // A real Left Ctrl event clears a synthetic press whose key-up was missed.
        if (kbd->vkCode == VK_LCONTROL) g_altGrCtrlDown = FALSE;

        if ((isKeyDown || isKeyUp) && isModifierEvent) {
            UpdateModifierState(kbd->vkCode, isKeyDown);
            SyncModifierState(kbd->vkCode);
        }

        // Stop an active press as soon as one of its required modifiers is released.
        if (g_isKeyDown && isKeyUp && IsRequiredModifierEvent(kbd->vkCode) &&
            !AreRequiredModifiersPressed()) {
            g_isKeyDown = FALSE;
            printf("KEY_UP\n");
            fflush(stdout);
        }

        // Self-heal a missed target-key KEY_UP. GetAsyncKeyState is only reliable
        // for keys other than the one in the current callback, so verify here.
        if (g_isKeyDown && !g_useModifiersOnly && kbd->vkCode != g_targetVk &&
            !(GetAsyncKeyState(g_targetVk) & 0x8000)) {
            g_isKeyDown = FALSE;
            printf("KEY_UP\n");
            fflush(stdout);
        }

        if (g_useModifiersOnly) {
            if (isKeyDown) {
                if (!g_isKeyDown && AreRequiredModifiersPressed()) {
                    g_isKeyDown = TRUE;
                    printf("KEY_DOWN\n");
                    fflush(stdout);
                }
            } else if (isKeyUp) {
                if (g_isKeyDown && !AreRequiredModifiersPressed()) {
                    g_isKeyDown = FALSE;
                    printf("KEY_UP\n");
                    fflush(stdout);
                }
            }
            return CallNextHookEx(g_hook, nCode, wParam, lParam);
        }

        // Check for the target key
        if (kbd->vkCode == g_targetVk) {
            if (isKeyDown) {
                // Only trigger if modifiers are satisfied and not already down
                if (!g_isKeyDown && AreRequiredModifiersPressed()) {
                    g_isKeyDown = TRUE;
                    printf("KEY_DOWN\n");
                    fflush(stdout);
                }
            } else if (isKeyUp) {
                // Target key released
                if (g_isKeyDown) {
                    g_isKeyDown = FALSE;
                    printf("KEY_UP\n");
                    fflush(stdout);
                }
            }
        }
    }
    return CallNextHookEx(g_hook, nCode, wParam, lParam);
}

BOOL WINAPI ConsoleHandler(DWORD signal) {
    if (signal == CTRL_C_EVENT || signal == CTRL_BREAK_EVENT || signal == CTRL_CLOSE_EVENT) {
        if (g_hook) {
            UnhookWindowsHookEx(g_hook);
            g_hook = NULL;
        }
        ExitProcess(0);
    }
    return TRUE;
}

static void ClearHotkey(void) {
    g_targetVk = 0;
    g_requireCtrl = FALSE;
    g_requireAlt = FALSE;
    g_requireShift = FALSE;
    g_requireWin = FALSE;
    g_useModifiersOnly = FALSE;
}

// Takes one '+'-separated part of the hotkey; FALSE when it names no key, or a
// second regular key, which the hook can't watch beside the first.
static BOOL ApplyHotkeyToken(const char* token) {
    if (_stricmp(token, "CommandOrControl") == 0 ||
        _stricmp(token, "Control") == 0 ||
        _stricmp(token, "Ctrl") == 0 ||
        _stricmp(token, "CmdOrCtrl") == 0) {
        g_requireCtrl = TRUE;
    } else if (_stricmp(token, "Alt") == 0 ||
               _stricmp(token, "Option") == 0) {
        g_requireAlt = TRUE;
    } else if (_stricmp(token, "Shift") == 0) {
        g_requireShift = TRUE;
    } else if (_stricmp(token, "Super") == 0 ||
               _stricmp(token, "Meta") == 0 ||
               _stricmp(token, "Win") == 0 ||
               _stricmp(token, "Command") == 0 ||
               _stricmp(token, "Cmd") == 0) {
        // Windows key
        g_requireWin = TRUE;
    } else {
        DWORD vk = ParseKeyCode(token);
        if (vk == 0 || g_targetVk != 0) return FALSE;
        g_targetVk = vk;
    }
    return TRUE;
}

// Parses a hotkey like "CommandOrControl+Shift+F11" into g_targetVk and the
// modifier requirements. Returns FALSE, with nothing set, when any part (an
// empty one included) names no key this listener knows. Such a hotkey is
// refused rather than watched as its modifiers alone, which would fire on every
// shortcut that holds them: any Ctrl shortcut for Control+num0. Only a hotkey
// made of nothing but modifiers, such as Control+Super, is modifier-only.
BOOL ParseHotkey(const char* hotkey) {
    char buffer[256];
    size_t length = strlen(hotkey);
    ClearHotkey();
    if (length >= sizeof(buffer)) return FALSE;
    memcpy(buffer, hotkey, length + 1);

    char* part = buffer;
    for (;;) {
        char* separator = strchr(part, '+');
        if (separator) *separator = '\0';

        while (*part == ' ') part++;
        size_t partLength = strlen(part);
        while (partLength > 0 && part[partLength - 1] == ' ') part[--partLength] = '\0';

        if (!ApplyHotkeyToken(part)) {
            ClearHotkey();
            return FALSE;
        }
        if (!separator) break;
        part = separator + 1;
    }

    g_useModifiersOnly = g_targetVk == 0;
    return TRUE;
}

int main(int argc, char* argv[]) {
    if (argc < 2) {
        fprintf(stderr, "Usage: %s <key>\n", argv[0]);
        fprintf(stderr, "Examples:\n");
        fprintf(stderr, "  %s `                        (backtick)\n", argv[0]);
        fprintf(stderr, "  %s F8                       (function key F1-F12)\n", argv[0]);
        fprintf(stderr, "  %s F13                      (extended function key F13-F24)\n", argv[0]);
        fprintf(stderr, "  %s CommandOrControl+F11     (with modifier)\n", argv[0]);
        fprintf(stderr, "  %s Ctrl+Shift+Space         (multiple modifiers)\n", argv[0]);
        return 1;
    }

    if (!ParseHotkey(argv[1])) {
        fprintf(stderr, "Error: unrecognized key in '%s'\n", argv[1]);
        return EXIT_UNRECOGNIZED_KEY;
    }

    // Log what we're listening for
    fprintf(stderr, "Listening for: %s (VK=0x%02lX, Ctrl=%d, Alt=%d, Shift=%d, Win=%d, ModOnly=%d)\n",
            argv[1], g_targetVk, g_requireCtrl, g_requireAlt, g_requireShift, g_requireWin, g_useModifiersOnly);

    // Set up console handler for clean shutdown
    SetConsoleCtrlHandler(ConsoleHandler, TRUE);

    // Install the low-level keyboard hook
    g_hook = SetWindowsHookEx(WH_KEYBOARD_LL, LowLevelKeyboardProc, NULL, 0);
    if (!g_hook) {
        fprintf(stderr, "Error: Failed to install keyboard hook (error %lu)\n", GetLastError());
        return 1;
    }

    // Signal that we're ready
    printf("READY\n");
    fflush(stdout);

    // Message loop - required for low-level hooks to work
    MSG msg;
    while (GetMessage(&msg, NULL, 0, 0) > 0) {
        TranslateMessage(&msg);
        DispatchMessage(&msg);
    }

    UnhookWindowsHookEx(g_hook);
    return 0;
}
