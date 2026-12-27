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

static void ResetListenerState(void) {
    g_targetVk = 0;
    g_isKeyDown = FALSE;
    g_isEscapeDown = FALSE;
    g_requireCtrl = FALSE;
    g_requireAlt = FALSE;
    g_requireShift = FALSE;
    g_requireWin = FALSE;
    g_useModifiersOnly = FALSE;
    g_ctrlDown = FALSE;
    g_altDown = FALSE;
    g_shiftDown = FALSE;
    g_leftWinDown = FALSE;
    g_rightWinDown = FALSE;
    g_altGrCtrlDown = FALSE;
    g_outputHead = 0;
    g_outputTail = 0;
}

static void DispatchKeyEventEx(
    WPARAM wParam,
    DWORD vkCode,
    DWORD scanCode,
    DWORD flags,
    ULONG_PTR dwExtraInfo
) {
    KBDLLHOOKSTRUCT kbd;
    ZeroMemory(&kbd, sizeof(kbd));
    kbd.vkCode = vkCode;
    kbd.scanCode = scanCode;
    kbd.flags = flags;
    kbd.dwExtraInfo = dwExtraInfo;
    LowLevelKeyboardProc(HC_ACTION, wParam, (LPARAM)&kbd);
}

static void DispatchKeyEvent(WPARAM wParam, DWORD vkCode, DWORD scanCode, DWORD flags) {
    DispatchKeyEventEx(wParam, vkCode, scanCode, flags, 0);
}

int main(void) {
    EXPECT(ParseCompoundHotkey("Delete") == VK_DELETE);
    EXPECT(ParseCompoundHotkey("Del") == VK_DELETE);
    EXPECT(ParseCompoundHotkey("Alt+Delete") == VK_DELETE);
    EXPECT(g_requireAlt);

    EXPECT(ParseCompoundHotkey("Backspace") == VK_BACK);
    EXPECT(ParseCompoundHotkey("Left") == VK_LEFT);
    EXPECT(ParseCompoundHotkey("Up") == VK_UP);
    EXPECT(ParseCompoundHotkey("Right") == VK_RIGHT);
    EXPECT(ParseCompoundHotkey("Down") == VK_DOWN);
    EXPECT(ParseCompoundHotkey("PrintScreen") == VK_SNAPSHOT);
    EXPECT(ParseCompoundHotkey("Control+PrintScreen") == VK_SNAPSHOT);
    EXPECT(g_requireCtrl);
    EXPECT(ParseCompoundHotkey("Super+<") == VK_OEM_102);
    EXPECT(g_requireWin);

    // Synthetic keystrokes tagged by windows-fast-paste must be ignored.
    ResetListenerState();
    g_targetVk = ParseCompoundHotkey("Control+Shift+V");
    DispatchKeyEventEx(
        WM_KEYDOWN, VK_LCONTROL, 0x1D, LLKHF_INJECTED, OPENWHISPR_INJECTED_EXTRA_INFO
    );
    DispatchKeyEventEx(
        WM_KEYDOWN, VK_LSHIFT, 0x2A, LLKHF_INJECTED, OPENWHISPR_INJECTED_EXTRA_INFO
    );
    DispatchKeyEventEx(
        WM_KEYDOWN, 'V', 0x2F, LLKHF_INJECTED, OPENWHISPR_INJECTED_EXTRA_INFO
    );
    EXPECT(!g_ctrlDown);
    EXPECT(!g_shiftDown);
    EXPECT(!g_isKeyDown);
    EXPECT(g_outputHead == 0);

    // Tagged modifier key-up from windows-fast-paste must not corrupt active hotkey state.
    g_ctrlDown = TRUE;
    g_shiftDown = TRUE;
    g_isKeyDown = TRUE;
    DispatchKeyEventEx(
        WM_KEYUP, VK_LCONTROL, 0x1D, LLKHF_INJECTED, OPENWHISPR_INJECTED_EXTRA_INFO
    );
    EXPECT(g_ctrlDown);
    EXPECT(g_isKeyDown);
    EXPECT(g_outputHead == 0);

    // Untapped external LLKHF_INJECTED events (e.g. PowerToys, Stream Deck, mouse buttons,
    // foot pedals) must STILL trigger hotkeys normally.
    ResetListenerState();
    g_targetVk = ParseCompoundHotkey("F8");
    DispatchKeyEvent(WM_KEYDOWN, VK_F8, 0x42, LLKHF_INJECTED);
    EXPECT(g_isKeyDown);
    EXPECT(g_outputHead == 1);
    EXPECT(g_outputQueue[0] == EVENT_KEY_DOWN);
    DispatchKeyEvent(WM_KEYUP, VK_F8, 0x42, LLKHF_INJECTED);
    EXPECT(!g_isKeyDown);
    EXPECT(g_outputHead == 2);
    EXPECT(g_outputQueue[1] == EVENT_KEY_UP);

    // AltGr synthetic Left Ctrl (scanCode & 0x200) must still track g_altGrCtrlDown
    // without setting g_ctrlDown, whether or not LLKHF_INJECTED is set.
    ResetListenerState();
    g_targetVk = ParseCompoundHotkey("Control+Alt+F8");
    DispatchKeyEvent(WM_KEYDOWN, VK_LCONTROL, 0x21D, 0);
    EXPECT(g_altGrCtrlDown);
    EXPECT(!g_ctrlDown);
    DispatchKeyEvent(WM_KEYUP, VK_LCONTROL, 0x21D, 0);
    EXPECT(!g_altGrCtrlDown);
    DispatchKeyEvent(WM_KEYDOWN, VK_LCONTROL, 0x21D, LLKHF_INJECTED);
    EXPECT(g_altGrCtrlDown);
    EXPECT(!g_ctrlDown);

    // Non-injected target key press/release enqueues KEY_DOWN and KEY_UP off-hook.
    ResetListenerState();
    g_targetVk = ParseCompoundHotkey("F8");
    DispatchKeyEvent(WM_KEYDOWN, VK_F8, 0x42, 0);
    EXPECT(g_isKeyDown);
    EXPECT(g_outputHead == 1);
    EXPECT(g_outputQueue[0] == EVENT_KEY_DOWN);
    DispatchKeyEvent(WM_KEYUP, VK_F8, 0x42, 0);
    EXPECT(!g_isKeyDown);
    EXPECT(g_outputHead == 2);
    EXPECT(g_outputQueue[1] == EVENT_KEY_UP);

    // Passive Escape reporting emits EVENT_ESCAPE_DOWN once per physical press
    // (ignoring key auto-repeat and OpenWhispr-tagged synthetic Escape events).
    ResetListenerState();
    g_targetVk = ParseCompoundHotkey("F8");
    DispatchKeyEventEx(
        WM_KEYDOWN, VK_ESCAPE, 0x01, LLKHF_INJECTED, OPENWHISPR_INJECTED_EXTRA_INFO
    );
    EXPECT(!g_isEscapeDown);
    EXPECT(g_outputHead == 0);
    DispatchKeyEvent(WM_KEYDOWN, VK_ESCAPE, 0x01, 0);
    DispatchKeyEvent(WM_KEYDOWN, VK_ESCAPE, 0x01, 0);
    EXPECT(g_isEscapeDown);
    EXPECT(g_outputHead == 1);
    EXPECT(g_outputQueue[0] == EVENT_ESCAPE_DOWN);
    DispatchKeyEvent(WM_KEYUP, VK_ESCAPE, 0x01, 0);
    EXPECT(!g_isEscapeDown);
    DispatchKeyEvent(WM_KEYDOWN, VK_LCONTROL, 0x1D, 0);
    DispatchKeyEvent(WM_KEYDOWN, VK_ESCAPE, 0x01, 0);
    EXPECT(!g_isEscapeDown);
    EXPECT(g_outputHead == 1);
    DispatchKeyEvent(WM_KEYUP, VK_LCONTROL, 0x1D, 0);
    DispatchKeyEvent(WM_KEYDOWN, VK_ESCAPE, 0x01, 0);
    EXPECT(g_outputHead == 2);
    EXPECT(g_outputQueue[1] == EVENT_ESCAPE_DOWN);

    // The app reads exit code 2 as an unsupported key, not a blocked listener.
    char* invalidKeyArgs[] = {"windows-key-listener", "num0", NULL};
    EXPECT(WindowsKeyListenerMain(2, invalidKeyArgs) == 2);
    return failures == 0 ? 0 : 1;
}
