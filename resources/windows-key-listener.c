/**
 * Windows Key Listener for Push-to-Talk
 *
 * Uses Windows Low-Level Keyboard/Mouse Hooks to detect key up/down events.
 * Accepts a virtual key code as command line argument.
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
static BOOL g_isMouse = FALSE;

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

// Single-producer (hook thread) / single-consumer (output thread) ring buffer
// so LowLevelKeyboardProc never blocks the Raw Input Thread on stdout pipe I/O.
typedef enum {
    EVENT_NONE = 0,
    EVENT_READY = 1,
    EVENT_KEY_DOWN = 2,
    EVENT_KEY_UP = 3
} OutputEventType;

#define OUTPUT_QUEUE_CAPACITY 256
static OutputEventType g_outputQueue[OUTPUT_QUEUE_CAPACITY];
static volatile LONG g_outputHead = 0;
static volatile LONG g_outputTail = 0;
static volatile LONG g_outputStop = 0;
static HANDLE g_outputEvent = NULL;
static HANDLE g_outputThread = NULL;

static void EnqueueOutputEvent(OutputEventType event) {
    LONG head = g_outputHead;
    LONG nextHead = (head + 1) & (OUTPUT_QUEUE_CAPACITY - 1);
    LONG tail = InterlockedCompareExchange(&g_outputTail, 0, 0);
    if (nextHead != tail) {
        g_outputQueue[head] = event;
        InterlockedExchange(&g_outputHead, nextHead);
        if (g_outputEvent) {
            SetEvent(g_outputEvent);
        }
    }
}

static DWORD WINAPI OutputThreadProc(LPVOID param) {
    (void)param;
    for (;;) {
        if (WaitForSingleObject(g_outputEvent, INFINITE) != WAIT_OBJECT_0) {
            break;
        }
        BOOL flushed = FALSE;
        for (;;) {
            LONG tail = g_outputTail;
            LONG head = InterlockedCompareExchange(&g_outputHead, 0, 0);
            if (tail == head) {
                break;
            }
            OutputEventType event = g_outputQueue[tail];
            InterlockedExchange(&g_outputTail, (tail + 1) & (OUTPUT_QUEUE_CAPACITY - 1));
            if (event == EVENT_READY) {
                printf("READY\n");
                flushed = TRUE;
            } else if (event == EVENT_KEY_DOWN) {
                printf("KEY_DOWN\n");
                flushed = TRUE;
            } else if (event == EVENT_KEY_UP) {
                printf("KEY_UP\n");
                flushed = TRUE;
            }
        }
        if (flushed) {
            fflush(stdout);
        }
        if (InterlockedCompareExchange(&g_outputStop, 0, 0)) {
            break;
        }
    }
    return 0;
}

static void StopOutputThread(void) {
    BOOL exited = TRUE;
    if (g_outputThread) {
        InterlockedExchange(&g_outputStop, 1);
        if (g_outputEvent) {
            SetEvent(g_outputEvent);
        }
        exited = (WaitForSingleObject(g_outputThread, 1000) == WAIT_OBJECT_0);
        CloseHandle(g_outputThread);
        g_outputThread = NULL;
    }
    if (exited && g_outputEvent) {
        CloseHandle(g_outputEvent);
        g_outputEvent = NULL;
    }
}

#define OPENWHISPR_INJECTED_EXTRA_INFO ((ULONG_PTR)0x4F574650)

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
    if (_stricmp(keyName, "MouseButton1") == 0) return VK_LBUTTON;
    if (_stricmp(keyName, "MouseButton2") == 0) return VK_RBUTTON;
    if (_stricmp(keyName, "MouseButton3") == 0) return VK_MBUTTON;
    if (_stricmp(keyName, "MouseButton4") == 0) return VK_XBUTTON1;
    if (_stricmp(keyName, "MouseButton5") == 0) return VK_XBUTTON2;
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
    if (strcmp(keyName, "<") == 0) return VK_OEM_102;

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

        if (IsAltGrCtrl(kbd)) {
            g_altGrCtrlDown = isKeyDown;
            return CallNextHookEx(g_hook, nCode, wParam, lParam);
        }

        // Ignore synthetic keystrokes injected by windows-fast-paste while still
        // allowing external remappers, pedals, Stream Decks, and mouse buttons.
        if ((kbd->flags & LLKHF_INJECTED) && kbd->dwExtraInfo == OPENWHISPR_INJECTED_EXTRA_INFO) {
            return CallNextHookEx(g_hook, nCode, wParam, lParam);
        }

        // A real Left Ctrl event clears a synthetic press whose key-up was missed.
        if (kbd->vkCode == VK_LCONTROL) g_altGrCtrlDown = FALSE;

        BOOL isModifierEvent = IsCtrlVk(kbd->vkCode) || IsAltVk(kbd->vkCode) ||
                               IsShiftVk(kbd->vkCode) || IsWinVk(kbd->vkCode);

        if ((isKeyDown || isKeyUp) && isModifierEvent) {
            UpdateModifierState(kbd->vkCode, isKeyDown);
            SyncModifierState(kbd->vkCode);
        }

        // Stop an active press as soon as one of its required modifiers is released.
        if (g_isKeyDown && isKeyUp && IsRequiredModifierEvent(kbd->vkCode) &&
            !AreRequiredModifiersPressed()) {
            g_isKeyDown = FALSE;
            EnqueueOutputEvent(EVENT_KEY_UP);
        }

        // Self-heal a missed target-key KEY_UP. GetAsyncKeyState is only reliable
        // for keys other than the one in the current callback, so verify here.
        if (g_isKeyDown && !g_useModifiersOnly && kbd->vkCode != g_targetVk &&
            !(GetAsyncKeyState(g_targetVk) & 0x8000)) {
            g_isKeyDown = FALSE;
            EnqueueOutputEvent(EVENT_KEY_UP);
        }

        if (g_useModifiersOnly) {
            if (isKeyDown) {
                if (!g_isKeyDown && AreRequiredModifiersPressed()) {
                    g_isKeyDown = TRUE;
                    EnqueueOutputEvent(EVENT_KEY_DOWN);
                }
            } else if (isKeyUp) {
                if (g_isKeyDown && !AreRequiredModifiersPressed()) {
                    g_isKeyDown = FALSE;
                    EnqueueOutputEvent(EVENT_KEY_UP);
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
                    EnqueueOutputEvent(EVENT_KEY_DOWN);
                }
            } else if (isKeyUp) {
                // Target key released
                if (g_isKeyDown) {
                    g_isKeyDown = FALSE;
                    EnqueueOutputEvent(EVENT_KEY_UP);
                }
            }
        }
    }
    return CallNextHookEx(g_hook, nCode, wParam, lParam);
}

LRESULT CALLBACK LowLevelMouseProc(int nCode, WPARAM wParam, LPARAM lParam) {
    if (nCode == HC_ACTION) {
        MSLLHOOKSTRUCT* mouse = (MSLLHOOKSTRUCT*)lParam;
        DWORD vk = 0;
        BOOL down = FALSE;
        if (wParam == WM_XBUTTONDOWN || wParam == WM_XBUTTONUP) {
            WORD button = HIWORD(mouse->mouseData);
            if (button == XBUTTON1) vk = VK_XBUTTON1;
            if (button == XBUTTON2) vk = VK_XBUTTON2;
            down = wParam == WM_XBUTTONDOWN;
        }
        if (wParam == WM_LBUTTONDOWN || wParam == WM_LBUTTONUP) {
            vk = VK_LBUTTON; down = wParam == WM_LBUTTONDOWN;
        } else if (wParam == WM_RBUTTONDOWN || wParam == WM_RBUTTONUP) {
            vk = VK_RBUTTON; down = wParam == WM_RBUTTONDOWN;
        } else if (wParam == WM_MBUTTONDOWN || wParam == WM_MBUTTONUP) {
            vk = VK_MBUTTON; down = wParam == WM_MBUTTONDOWN;
        }
        if (mouse->flags & LLMHF_INJECTED) return CallNextHookEx(g_hook, nCode, wParam, lParam);
        if (vk && vk == g_targetVk) {
            if (down != g_isKeyDown) {
                g_isKeyDown = down;
                EnqueueOutputEvent(down ? EVENT_KEY_DOWN : EVENT_KEY_UP);
            }
            // Consume only the bound button, preventing browser back/forward.
            return 1;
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

    // Keep the low-level keyboard hook responsive even during CPU-heavy local inference.
    SetPriorityClass(GetCurrentProcess(), ABOVE_NORMAL_PRIORITY_CLASS);

    // Set up console handler for clean shutdown
    SetConsoleCtrlHandler(ConsoleHandler, TRUE);

    g_outputEvent = CreateEvent(NULL, FALSE, FALSE, NULL);
    if (!g_outputEvent) {
        fprintf(stderr, "Error: Failed to create output event (error %lu)\n", GetLastError());
        return 1;
    }

    g_outputThread = CreateThread(NULL, 0, OutputThreadProc, NULL, 0, NULL);
    if (!g_outputThread) {
        fprintf(stderr, "Error: Failed to create output thread (error %lu)\n", GetLastError());
        CloseHandle(g_outputEvent);
        g_outputEvent = NULL;
        return 1;
    }

    // Install the low-level hook for the configured input
    g_isMouse = g_targetVk == VK_LBUTTON || g_targetVk == VK_RBUTTON ||
                g_targetVk == VK_MBUTTON || g_targetVk == VK_XBUTTON1 || g_targetVk == VK_XBUTTON2;
    g_hook = SetWindowsHookEx(g_isMouse ? WH_MOUSE_LL : WH_KEYBOARD_LL,
                            g_isMouse ? LowLevelMouseProc : LowLevelKeyboardProc, NULL, 0);
    if (!g_hook) {
        fprintf(stderr, "Error: Failed to install input hook (error %lu)\n", GetLastError());
        StopOutputThread();
        return 1;
    }

    // Signal that we're ready via the output thread so only one thread writes stdout
    EnqueueOutputEvent(EVENT_READY);

    // Message loop - required for low-level hooks to work
    MSG msg;
    while (GetMessage(&msg, NULL, 0, 0) > 0) {
        TranslateMessage(&msg);
        DispatchMessage(&msg);
    }

    UnhookWindowsHookEx(g_hook);
    g_hook = NULL;
    StopOutputThread();
    return 0;
}
