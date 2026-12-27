#include <algorithm>
#include <atomic>
#include <cassert>
#include <cstdint>
#include <cwctype>
#include <string>
#include <vector>

using HWND = int;
using DWORD = int;
using LPARAM = intptr_t;
using BOOL = bool;
constexpr bool TRUE = true;
struct RECT { int left, top, right, bottom; };
struct VerifiedProcessHandle { DWORD pid; };

static std::vector<HWND> windows{22, 11};
static void EnumWindows(BOOL (*callback)(HWND, LPARAM), LPARAM arg) {
    for (HWND window : windows) callback(window, arg);
}
static bool isWindowUncloakedVisible(HWND) { return true; }
static RECT getWindowPhysicalBounds(HWND) { return {0, 0, 250, 250}; }
static void GetWindowThreadProcessId(HWND hwnd, DWORD *pid) { *pid = hwnd; }
static DWORD GetCurrentProcessId() { return 99; }
static void unwrapVerifiedStoreCoreWindow(HWND, DWORD &) {}
static std::wstring getWindowTitle(HWND hwnd) { return hwnd == 22 ? L"Notepad tips" : L"Untitled"; }
static std::wstring queryProcessBasename(DWORD pid) {
    return pid == 22 ? L"Chrome.exe" : L"Notepad.exe";
}
static std::wstring utf8ToWide(const std::string &s) { return {s.begin(), s.end()}; }
static std::wstring stripZeroWidthFormatWide(std::wstring s) { return s; }
static std::wstring toLowerWide(std::wstring s) {
    std::transform(s.begin(), s.end(), s.begin(), std::towlower);
    return s;
}
static bool isSharedHostExecutable(const std::wstring &) { return false; }
static bool openVerifiedAliveProcess(DWORD pid, VerifiedProcessHandle &proc) {
    proc.pid = pid;
    return true;
}

#include "resolver.h"

using HRESULT = int;
#define SUCCEEDED(hr) ((hr) >= 0)
#define IID_PPV_ARGS(value) value
enum { UIA_InvokePatternId, UIA_TogglePatternId, UIA_SelectionItemPatternId,
       UIA_ExpandCollapsePatternId, UIA_LegacyIAccessiblePatternId };
enum ExpandCollapseState { ExpandCollapseState_Collapsed };
static int writes;
struct Pattern {
    int Invoke() { return ++writes; }
    int Toggle() { return ++writes; }
    int Select() { return ++writes; }
    int Expand() { return ++writes; }
    int Collapse() { return ++writes; }
    int DoDefaultAction() { return ++writes; }
    void get_CurrentExpandCollapseState(ExpandCollapseState *) {}
};
using IUIAutomationInvokePattern = Pattern;
using IUIAutomationTogglePattern = Pattern;
using IUIAutomationSelectionItemPattern = Pattern;
using IUIAutomationExpandCollapsePattern = Pattern;
using IUIAutomationLegacyIAccessiblePattern = Pattern;
template<class T> using ComPtr = T *;
struct IUIAutomationElement {
    std::atomic<bool> &abortFlag;
    int supported;
    bool cancel;
    Pattern pattern;
    int GetCurrentPatternAs(int id, Pattern **out) {
        if (id != supported) return -1;
        if (cancel) abortFlag = true;
        *out = &pattern;
        return 0;
    }
};
struct Executor {
    std::atomic<bool> m_abortRequested{false};
    #include "invoke.h"
};

int main() {
    auto result = resolveScopedApplicationWindows("Notepad");
    assert(result.ok && result.verifiedProc.pid == 11);
    assert(!resolveScopedApplicationWindows("Note").ok);
    windows.push_back(33);
    assert(resolveScopedApplicationWindows("notepad.exe").errorReason == "scoped_app_ambiguous");
    for (int id = UIA_InvokePatternId; id <= UIA_LegacyIAccessiblePatternId; ++id) {
        Executor executor;
        IUIAutomationElement element{executor.m_abortRequested, id, true};
        std::string used;
        writes = 0;
        assert(!executor.tryInvokeUiaCascade(&element, used) && writes == 0);
        element.cancel = false;
        executor.m_abortRequested = false;
        assert(executor.tryInvokeUiaCascade(&element, used) && writes == 1);
    }
}
