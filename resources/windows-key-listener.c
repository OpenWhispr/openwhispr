/**
 * Windows Key Listener for Push-to-Talk
 *
 * Uses Windows Low-Level Keyboard Hook to detect key up/down events.
 * Accepts a virtual key code as command line argument.
 * Outputs "KEY_DOWN" and "KEY_UP" to stdout.
 *
 * With --layout-server it instead runs without a hook and answers each "QUERY"
 * line on stdin with the foreground window's keyboard layout.
 *
 * Compile with: cl /O2 windows-key-listener.c /Fe:windows-key-listener.exe user32.lib advapi32.lib
 * Or with MinGW: gcc -O2 windows-key-listener.c -o windows-key-listener.exe -luser32 -ladvapi32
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

// Map key name to virtual key code
DWORD ParseKeyCode(const char* keyName) {
    // Function keys (F1-F12)
    if (_stricmp(keyName, "F1") == 0) return VK_F1;
    if (_stricmp(keyName, "F2") == 0) return VK_F2;
    if (_stricmp(keyName, "F3") == 0) return VK_F3;
    if (_stricmp(keyName, "F4") == 0) return VK_F4;
    if (_stricmp(keyName, "F5") == 0) return VK_F5;
    if (_stricmp(keyName, "F6") == 0) return VK_F6;
    if (_stricmp(keyName, "F7") == 0) return VK_F7;
    if (_stricmp(keyName, "F8") == 0) return VK_F8;
    if (_stricmp(keyName, "F9") == 0) return VK_F9;
    if (_stricmp(keyName, "F10") == 0) return VK_F10;
    if (_stricmp(keyName, "F11") == 0) return VK_F11;
    if (_stricmp(keyName, "F12") == 0) return VK_F12;

    // Extended function keys (F13-F24)
    if (_stricmp(keyName, "F13") == 0) return VK_F13;
    if (_stricmp(keyName, "F14") == 0) return VK_F14;
    if (_stricmp(keyName, "F15") == 0) return VK_F15;
    if (_stricmp(keyName, "F16") == 0) return VK_F16;
    if (_stricmp(keyName, "F17") == 0) return VK_F17;
    if (_stricmp(keyName, "F18") == 0) return VK_F18;
    if (_stricmp(keyName, "F19") == 0) return VK_F19;
    if (_stricmp(keyName, "F20") == 0) return VK_F20;
    if (_stricmp(keyName, "F21") == 0) return VK_F21;
    if (_stricmp(keyName, "F22") == 0) return VK_F22;
    if (_stricmp(keyName, "F23") == 0) return VK_F23;
    if (_stricmp(keyName, "F24") == 0) return VK_F24;

    // Special keys
    if (_stricmp(keyName, "Pause") == 0) return VK_PAUSE;
    if (_stricmp(keyName, "PrintScreen") == 0) return VK_SNAPSHOT;
    if (_stricmp(keyName, "ScrollLock") == 0) return VK_SCROLL;
    if (_stricmp(keyName, "Insert") == 0) return VK_INSERT;
    if (_stricmp(keyName, "Delete") == 0 || _stricmp(keyName, "Del") == 0) return VK_DELETE;
    if (_stricmp(keyName, "Backspace") == 0) return VK_BACK;
    if (_stricmp(keyName, "Home") == 0) return VK_HOME;
    if (_stricmp(keyName, "End") == 0) return VK_END;
    if (_stricmp(keyName, "PageUp") == 0) return VK_PRIOR;
    if (_stricmp(keyName, "PageDown") == 0) return VK_NEXT;
    if (_stricmp(keyName, "Left") == 0) return VK_LEFT;
    if (_stricmp(keyName, "Up") == 0) return VK_UP;
    if (_stricmp(keyName, "Right") == 0) return VK_RIGHT;
    if (_stricmp(keyName, "Down") == 0) return VK_DOWN;
    if (_stricmp(keyName, "Space") == 0) return VK_SPACE;
    if (_stricmp(keyName, "Escape") == 0 || _stricmp(keyName, "Esc") == 0) return VK_ESCAPE;
    if (_stricmp(keyName, "Tab") == 0) return VK_TAB;
    if (_stricmp(keyName, "CapsLock") == 0) return VK_CAPITAL;
    if (_stricmp(keyName, "NumLock") == 0) return VK_NUMLOCK;

    // Right-side modifier keys (used as single-key hotkeys)
    if (_stricmp(keyName, "RightAlt") == 0 || _stricmp(keyName, "RightOption") == 0) return VK_RMENU;
    if (_stricmp(keyName, "RightControl") == 0 || _stricmp(keyName, "RightCtrl") == 0) return VK_RCONTROL;
    if (_stricmp(keyName, "RightShift") == 0) return VK_RSHIFT;
    if (_stricmp(keyName, "RightSuper") == 0 || _stricmp(keyName, "RightWin") == 0 ||
        _stricmp(keyName, "RightMeta") == 0 || _stricmp(keyName, "RightCommand") == 0 ||
        _stricmp(keyName, "RightCmd") == 0) return VK_RWIN;

    // Backtick/tilde - the default hotkey
    if (strcmp(keyName, "`") == 0 || _stricmp(keyName, "Backquote") == 0) return VK_OEM_3;

    // Other punctuation
    if (strcmp(keyName, "-") == 0 || _stricmp(keyName, "Minus") == 0) return VK_OEM_MINUS;
    if (strcmp(keyName, "=") == 0 || _stricmp(keyName, "Equal") == 0) return VK_OEM_PLUS;
    if (strcmp(keyName, "[") == 0) return VK_OEM_4;
    if (strcmp(keyName, "]") == 0) return VK_OEM_6;
    if (strcmp(keyName, "\\") == 0) return VK_OEM_5;
    if (strcmp(keyName, ";") == 0) return VK_OEM_1;
    if (strcmp(keyName, "'") == 0) return VK_OEM_7;
    if (strcmp(keyName, ",") == 0) return VK_OEM_COMMA;
    if (strcmp(keyName, ".") == 0) return VK_OEM_PERIOD;
    if (strcmp(keyName, "/") == 0) return VK_OEM_2;

    // Single letter/number - convert to VK code
    if (strlen(keyName) == 1) {
        char c = keyName[0];
        if (c >= 'a' && c <= 'z') return (DWORD)(c - 'a' + 'A');
        if (c >= 'A' && c <= 'Z') return (DWORD)c;
        if (c >= '0' && c <= '9') return (DWORD)c;
    }

    // Try parsing as hex or decimal number (for direct VK codes)
    if (keyName[0] == '0' && (keyName[1] == 'x' || keyName[1] == 'X')) {
        return (DWORD)strtol(keyName, NULL, 16);
    }

    return (DWORD)atoi(keyName);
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

// Parse a compound hotkey like "CommandOrControl+Shift+F11"
// Sets g_requireCtrl, g_requireAlt, g_requireShift and returns the main key VK code
DWORD ParseCompoundHotkey(const char* hotkey) {
    char buffer[256];
    strncpy(buffer, hotkey, sizeof(buffer) - 1);
    buffer[sizeof(buffer) - 1] = '\0';

    // Reset modifier requirements
    g_requireCtrl = FALSE;
    g_requireAlt = FALSE;
    g_requireShift = FALSE;
    g_requireWin = FALSE;
    g_useModifiersOnly = FALSE;

    DWORD mainKeyVk = 0;
    char* token = strtok(buffer, "+");

    while (token != NULL) {
        // Trim leading/trailing spaces
        while (*token == ' ') token++;
        char* end = token + strlen(token) - 1;
        while (end > token && *end == ' ') *end-- = '\0';

        // Check for modifiers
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
            // This should be the main key
            mainKeyVk = ParseKeyCode(token);
        }

        token = strtok(NULL, "+");
    }

    return mainKeyVk;
}

// --- Layout server mode (--layout-server) ---
// Answers each "QUERY" line on stdin with the keyboard layout of the foreground
// window's thread. The layout language comes from the layout's KLID, not from
// the low word of the HKL (the input language): Ukrainian (Enhanced) added to
// a Russian input language is HKL 0xF0A80419 -> KLID 00020422 -> "uk".

#define KEYBOARD_LAYOUTS_KEY "SYSTEM\\CurrentControlSet\\Control\\Keyboard Layouts"
#define LAYOUT_CACHE_SIZE 16

typedef struct {
    HKL hkl;
    char reply[256];
} LayoutCacheEntry;

static LayoutCacheEntry g_layoutCache[LAYOUT_CACHE_SIZE];
static int g_layoutCacheCount = 0;
static int g_layoutCacheNext = 0;

// Finds the KLID whose "Layout Id" value matches (HKLs with a 0xFxxx high word).
static BOOL FindKlidByLayoutId(DWORD layoutId, char* klid, DWORD klidSize) {
    HKEY root;
    if (RegOpenKeyExA(HKEY_LOCAL_MACHINE, KEYBOARD_LAYOUTS_KEY, 0, KEY_READ, &root) != ERROR_SUCCESS) {
        return FALSE;
    }

    BOOL found = FALSE;
    for (DWORD i = 0; !found; i++) {
        char name[256];
        DWORD nameLen = sizeof(name);
        LONG rc = RegEnumKeyExA(root, i, name, &nameLen, NULL, NULL, NULL, NULL);
        if (rc == ERROR_NO_MORE_ITEMS) break;
        if (rc != ERROR_SUCCESS || nameLen >= klidSize) continue;

        HKEY sub;
        if (RegOpenKeyExA(root, name, 0, KEY_READ, &sub) != ERROR_SUCCESS) continue;

        char id[16];
        DWORD size = sizeof(id) - 1;
        DWORD type = 0;
        LONG vrc = RegQueryValueExA(sub, "Layout Id", NULL, &type, (LPBYTE)id, &size);
        RegCloseKey(sub);
        if (vrc != ERROR_SUCCESS || type != REG_SZ) continue;
        id[size < sizeof(id) ? size : sizeof(id) - 1] = '\0';

        if (strtoul(id, NULL, 16) == layoutId) {
            strcpy(klid, name);
            found = TRUE;
        }
    }

    RegCloseKey(root);
    return found;
}

// Reads "Layout Text" (UTF-8) for a KLID. Returns FALSE when the KLID has no registry key.
static BOOL ReadLayoutText(const char* klid, char* out, int outSize) {
    char path[320];
    snprintf(path, sizeof(path), "%s\\%s", KEYBOARD_LAYOUTS_KEY, klid);

    HKEY sub;
    if (RegOpenKeyExA(HKEY_LOCAL_MACHINE, path, 0, KEY_READ, &sub) != ERROR_SUCCESS) {
        return FALSE;
    }

    WCHAR text[128];
    DWORD size = sizeof(text) - sizeof(WCHAR);
    DWORD type = 0;
    LONG rc = RegQueryValueExW(sub, L"Layout Text", NULL, &type, (LPBYTE)text, &size);
    RegCloseKey(sub);

    if (rc != ERROR_SUCCESS || type != REG_SZ) {
        snprintf(out, outSize, "%s", klid);
        return TRUE;
    }
    text[size / sizeof(WCHAR)] = L'\0';

    if (WideCharToMultiByte(CP_UTF8, 0, text, -1, out, outSize, NULL, NULL) == 0) {
        snprintf(out, outSize, "%s", klid);
    }
    return TRUE;
}

// Builds the "LAYOUT ..." reply. Returns NULL on success, else a LAYOUT_ERROR reason.
static const char* BuildLayoutReply(HKL hkl, char* reply, size_t replySize) {
    DWORD high = (DWORD)(((UINT_PTR)hkl >> 16) & 0xFFFF);
    char klid[16];

    if ((high & 0xF000) == 0xF000) {
        if (!FindKlidByLayoutId(high & 0x0FFF, klid, sizeof(klid))) return "unknown-klid";
    } else {
        snprintf(klid, sizeof(klid), "%08lX", (unsigned long)high);
    }

    char name[256];
    if (!ReadLayoutText(klid, name, sizeof(name))) return "unknown-klid";

    LANGID langid = (LANGID)(strtoul(klid, NULL, 16) & 0xFFFF);
    char iso[16];
    if (GetLocaleInfoA(MAKELCID(langid, SORT_DEFAULT), LOCALE_SISO639LANGNAME, iso, sizeof(iso)) == 0) {
        return "no-locale";
    }

    snprintf(reply, replySize, "LAYOUT %s %s %s", klid, iso, name);
    return NULL;
}

static void AnswerLayoutQuery(void) {
    HWND fg = GetForegroundWindow();
    if (!fg) {
        printf("LAYOUT_ERROR no-foreground-window\n");
        fflush(stdout);
        return;
    }

    // The layout belongs to the thread that owns keyboard focus. In modern apps
    // (Windows 11 Notepad) that is not the thread of the top-level window, whose
    // layout never follows the switch; fall back to it when nothing has focus.
    DWORD tid = GetWindowThreadProcessId(fg, NULL);
    GUITHREADINFO gui;
    gui.cbSize = sizeof(gui);
    if (GetGUIThreadInfo(tid, &gui) && gui.hwndFocus) {
        tid = GetWindowThreadProcessId(gui.hwndFocus, NULL);
    }
    HKL hkl = GetKeyboardLayout(tid);
    if (!hkl) {
        printf("LAYOUT_ERROR no-layout\n");
        fflush(stdout);
        return;
    }

    for (int i = 0; i < g_layoutCacheCount; i++) {
        if (g_layoutCache[i].hkl == hkl) {
            printf("%s\n", g_layoutCache[i].reply);
            fflush(stdout);
            return;
        }
    }

    char reply[256];
    const char* error = BuildLayoutReply(hkl, reply, sizeof(reply));
    if (error) {
        printf("LAYOUT_ERROR %s\n", error);
    } else {
        LayoutCacheEntry* slot = &g_layoutCache[g_layoutCacheNext];
        slot->hkl = hkl;
        strcpy(slot->reply, reply);
        g_layoutCacheNext = (g_layoutCacheNext + 1) % LAYOUT_CACHE_SIZE;
        if (g_layoutCacheCount < LAYOUT_CACHE_SIZE) g_layoutCacheCount++;
        printf("%s\n", reply);
    }
    fflush(stdout);
}

static int RunLayoutServer(void) {
    printf("READY\n");
    fflush(stdout);

    char line[64];
    while (fgets(line, sizeof(line), stdin)) {
        if (strncmp(line, "QUERY", 5) == 0) AnswerLayoutQuery();
    }
    return 0;
}

int main(int argc, char* argv[]) {
    if (argc >= 2 && strcmp(argv[1], "--layout-server") == 0) {
        return RunLayoutServer();
    }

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

    g_targetVk = ParseCompoundHotkey(argv[1]);
    if (g_targetVk == 0 && (g_requireCtrl || g_requireAlt || g_requireShift || g_requireWin)) {
        g_useModifiersOnly = TRUE;
    }

    // Its own exit code, so the app doesn't read an unsupported key as Windows
    // blocking the listener (windowsKeyManager.js INVALID_KEY_EXIT_CODE).
    if (g_targetVk == 0 && !g_useModifiersOnly) {
        fprintf(stderr, "Error: Invalid key '%s'\n", argv[1]);
        return 2;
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
