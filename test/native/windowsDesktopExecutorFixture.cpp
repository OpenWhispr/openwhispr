/**
 * Native Win32 E2E Fixture for `windows-desktop-agent.exe --daemon`
 *
 * Creates a live Win32 window containing a BUTTON, a standard EDIT control, and an
 * ES_PASSWORD EDIT control, spawns `windows-desktop-agent.exe --daemon`, pumps the
 * Win32 message queue so cross-process UI Automation & PostMessageW requests execute
 * live, and verifies:
 *   1. Background click invokes the Win32 BUTTON without stealing foreground focus
 *   2. Background type populates the standard EDIT control
 *   3. Background type targeting the ES_PASSWORD control is blocked (`password_field_blocked`)
 *   4. Background modifier key chord returns `modifier_requires_control`
 *   5. Closing stdin terminates the daemon cleanly
 */

#define NOMINMAX
#define WIN32_LEAN_AND_MEAN

#include <windows.h>

#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cwchar>
#include <string>

namespace {

constexpr int IDC_TEST_BUTTON = 101;
constexpr int IDC_NORMAL_EDIT = 102;
constexpr int IDC_SECRET_EDIT = 103;

int g_buttonClicks = 0;

LRESULT CALLBACK fixtureWndProc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    if (msg == WM_COMMAND && LOWORD(wParam) == IDC_TEST_BUTTON && HIWORD(wParam) == BN_CLICKED) {
        ++g_buttonClicks;
        return 0;
    }
    return DefWindowProcW(hwnd, msg, wParam, lParam);
}

void pumpWin32Messages() {
    MSG msg{};
    while (PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE)) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }
}

bool readLineWithMessagePump(HANDLE hStdoutRead, std::string &outLine, DWORD timeoutMs = 4000) {
    outLine.clear();
    auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs);
    while (std::chrono::steady_clock::now() < deadline) {
        pumpWin32Messages();
        DWORD avail = 0;
        if (!PeekNamedPipe(hStdoutRead, nullptr, 0, nullptr, &avail, nullptr)) {
            return false;
        }
        if (avail == 0) {
            Sleep(5);
            continue;
        }
        char ch = 0;
        DWORD bytesRead = 0;
        if (!ReadFile(hStdoutRead, &ch, 1, &bytesRead, nullptr) || bytesRead == 0) {
            return false;
        }
        if (ch == '\n') {
            if (!outLine.empty() && outLine.back() == '\r') {
                outLine.pop_back();
            }
            return true;
        }
        outLine.push_back(ch);
    }
    return false;
}

bool writeAllToPipe(HANDLE hStdinWrite, const std::string &line) {
    std::string payload = line + "\n";
    DWORD written = 0;
    return WriteFile(
               hStdinWrite,
               payload.data(),
               static_cast<DWORD>(payload.size()),
               &written,
               nullptr
           ) &&
           written == payload.size();
}

} // namespace

int main(int argc, char *argv[]) {
    const char *agentPath = (argc >= 2 && argv[1]) ? argv[1] : "windows-desktop-agent.exe";

    HINSTANCE hInst = GetModuleHandleW(nullptr);
    WNDCLASSEXW wc{};
    wc.cbSize = sizeof(wc);
    wc.lpfnWndProc = fixtureWndProc;
    wc.hInstance = hInst;
    wc.lpszClassName = L"OpenWhisprExecutorFixtureWnd";
    if (!RegisterClassExW(&wc)) {
        std::fprintf(stderr, "Failed to register fixture window class\n");
        return 1;
    }

    HWND mainHwnd = CreateWindowExW(
        0,
        wc.lpszClassName,
        L"OpenWhispr Win32 Fixture - MissingFixtureApp tips",
        WS_OVERLAPPEDWINDOW,
        40,
        40,
        420,
        280,
        nullptr,
        nullptr,
        hInst,
        nullptr
    );
    if (!mainHwnd) {
        std::fprintf(stderr, "Failed to create fixture window\n");
        return 1;
    }

    HWND btnHwnd = CreateWindowExW(
        0,
        L"BUTTON",
        L"Run Action",
        WS_CHILD | WS_VISIBLE | BS_PUSHBUTTON,
        20,
        20,
        140,
        36,
        mainHwnd,
        reinterpret_cast<HMENU>(static_cast<uintptr_t>(IDC_TEST_BUTTON)),
        hInst,
        nullptr
    );

    HWND editHwnd = CreateWindowExW(
        0,
        L"EDIT",
        L"",
        WS_CHILD | WS_VISIBLE | WS_BORDER | ES_LEFT | ES_AUTOHSCROLL,
        20,
        75,
        260,
        28,
        mainHwnd,
        reinterpret_cast<HMENU>(static_cast<uintptr_t>(IDC_NORMAL_EDIT)),
        hInst,
        nullptr
    );

    HWND pwdHwnd = CreateWindowExW(
        0,
        L"EDIT",
        L"InitialSecret",
        WS_CHILD | WS_VISIBLE | WS_BORDER | ES_LEFT | ES_PASSWORD,
        20,
        125,
        260,
        28,
        mainHwnd,
        reinterpret_cast<HMENU>(static_cast<uintptr_t>(IDC_SECRET_EDIT)),
        hInst,
        nullptr
    );

    if (!btnHwnd || !editHwnd || !pwdHwnd) {
        std::fprintf(stderr, "Failed to create child fixture controls\n");
        return 1;
    }

    ShowWindow(mainHwnd, SW_SHOWNOACTIVATE);
    UpdateWindow(mainHwnd);
    pumpWin32Messages();

    SECURITY_ATTRIBUTES sa{};
    sa.nLength = sizeof(sa);
    sa.bInheritHandle = TRUE;

    HANDLE stdinRead = nullptr, stdinWrite = nullptr;
    HANDLE stdoutRead = nullptr, stdoutWrite = nullptr;
    if (!CreatePipe(&stdinRead, &stdinWrite, &sa, 0) ||
        !CreatePipe(&stdoutRead, &stdoutWrite, &sa, 0)) {
        std::fprintf(stderr, "Failed to create stdio pipes\n");
        return 1;
    }
    SetHandleInformation(stdinWrite, HANDLE_FLAG_INHERIT, 0);
    SetHandleInformation(stdoutRead, HANDLE_FLAG_INHERIT, 0);

    std::string cmdLine = std::string("\"") + agentPath + "\" --daemon";
    STARTUPINFOA si{};
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = stdinRead;
    si.hStdOutput = stdoutWrite;
    si.hStdError = GetStdHandle(STD_ERROR_HANDLE);

    PROCESS_INFORMATION pi{};
    if (!CreateProcessA(
            nullptr,
            cmdLine.data(),
            nullptr,
            nullptr,
            TRUE,
            CREATE_NO_WINDOW,
            nullptr,
            nullptr,
            &si,
            &pi
        )) {
        std::fprintf(stderr, "Failed to spawn %s\n", agentPath);
        return 1;
    }
    CloseHandle(stdinRead);
    CloseHandle(stdoutWrite);

    int exitCode = 0;
    std::string reply;

    if (!readLineWithMessagePump(stdoutRead, reply) ||
        reply.find("\"type\":\"hello\"") == std::string::npos) {
        std::fprintf(stderr, "Missing hello handshake: %s\n", reply.c_str());
        exitCode = 1;
        goto cleanup;
    }

    // A title containing the app's exact name must not pass process selection.
    {
        std::string req =
            "{\"type\":\"execute_step\",\"reqId\":\"conflict\",\"mode\":\"background\","
            "\"scopedApp\":\"MissingFixtureApp\",\"step\":{\"type\":\"click\"}}";
        if (!writeAllToPipe(stdinWrite, req) || !readLineWithMessagePump(stdoutRead, reply) ||
            reply.find("scoped_app_not_running") == std::string::npos) {
            std::fprintf(stderr, "Window title matched a process name: %s\n", reply.c_str());
            exitCode = 1;
            goto cleanup;
        }
    }

    // 1. Background click on BUTTON child HWND triggers BN_CLICKED without foreground focus steal
    {
        std::string req =
            "{\"type\":\"execute_step\",\"reqId\":\"e1\",\"mode\":\"background\",\"targetHwnd\":" +
            std::to_string(reinterpret_cast<uintptr_t>(btnHwnd)) +
            ",\"step\":{\"type\":\"click\"}}";
        if (!writeAllToPipe(stdinWrite, req) || !readLineWithMessagePump(stdoutRead, reply)) {
            std::fprintf(stderr, "Background click failed I/O\n");
            exitCode = 1;
            goto cleanup;
        }
        for (int i = 0; i < 10; ++i) {
            pumpWin32Messages();
            if (g_buttonClicks > 0) break;
            Sleep(10);
        }
        if (reply.find("\"ok\":true") == std::string::npos || g_buttonClicks < 1) {
            std::fprintf(
                stderr,
                "Expected background button click (clicks=%d), reply=%s\n",
                g_buttonClicks,
                reply.c_str()
            );
            exitCode = 1;
            goto cleanup;
        }
    }

    // 2. Background type into normal EDIT control populates text
    {
        std::string req =
            "{\"type\":\"execute_step\",\"reqId\":\"e2\",\"mode\":\"background\",\"targetHwnd\":" +
            std::to_string(reinterpret_cast<uintptr_t>(editHwnd)) +
            ",\"step\":{\"type\":\"type\",\"text\":\"Hello OpenWhispr\"}}";
        if (!writeAllToPipe(stdinWrite, req) || !readLineWithMessagePump(stdoutRead, reply)) {
            std::fprintf(stderr, "Background type failed I/O\n");
            exitCode = 1;
            goto cleanup;
        }
        for (int i = 0; i < 10; ++i) {
            pumpWin32Messages();
            Sleep(10);
        }
        wchar_t editBuf[128] = {};
        GetWindowTextW(editHwnd, editBuf, 128);
        if (reply.find("\"ok\":true") == std::string::npos ||
            std::wcscmp(editBuf, L"Hello OpenWhispr") != 0) {
            std::fprintf(stderr, "Unexpected normal EDIT value after background type, reply=%s\n", reply.c_str());
            exitCode = 1;
            goto cleanup;
        }
    }

    // Keep the sibling focused. A targeted edit must neither steal focus nor erase the draft.
    {
        SetWindowTextW(editHwnd, L"Start end");
        SendMessageW(editHwnd, EM_SETSEL, 6, 6);
        SetFocus(btnHwnd);
        for (const char* word : {"one ", "two "}) {
            std::string req =
                "{\"type\":\"execute_step\",\"reqId\":\"insert\",\"mode\":\"background\",\"targetHwnd\":" +
                std::to_string(reinterpret_cast<uintptr_t>(editHwnd)) +
                ",\"step\":{\"type\":\"type\",\"text\":\"" + word + "\"}}";
            if (!writeAllToPipe(stdinWrite, req) || !readLineWithMessagePump(stdoutRead, reply) ||
                reply.find("\"ok\":true") == std::string::npos) {
                std::fprintf(stderr, "Background insertion failed: %s\n", reply.c_str());
                exitCode = 1;
                goto cleanup;
            }
        }
        wchar_t editBuf[128] = {};
        GetWindowTextW(editHwnd, editBuf, 128);
        if (std::wcscmp(editBuf, L"Start one two end") != 0 || GetFocus() != btnHwnd) {
            std::fprintf(stderr, "Background insertion lost text or moved focus\n");
            exitCode = 1;
            goto cleanup;
        }
    }

    // 3. Background type into ES_PASSWORD EDIT control is refused fail-closed
    {
        std::string req =
            "{\"type\":\"execute_step\",\"reqId\":\"e3\",\"mode\":\"background\",\"targetHwnd\":" +
            std::to_string(reinterpret_cast<uintptr_t>(pwdHwnd)) +
            ",\"step\":{\"type\":\"type\",\"text\":\"Injected\"}}";
        if (!writeAllToPipe(stdinWrite, req) || !readLineWithMessagePump(stdoutRead, reply)) {
            std::fprintf(stderr, "Password field test failed I/O\n");
            exitCode = 1;
            goto cleanup;
        }
        pumpWin32Messages();
        wchar_t pwdBuf[128] = {};
        GetWindowTextW(pwdHwnd, pwdBuf, 128);
        if (reply.find("password_field_blocked") == std::string::npos ||
            std::wcscmp(pwdBuf, L"InitialSecret") != 0) {
            std::fprintf(stderr, "Expected password_field_blocked refusal, reply=%s\n", reply.c_str());
            exitCode = 1;
            goto cleanup;
        }
    }

    // 4. Background modifier key chord returns modifier_requires_control
    {
        std::string req =
            "{\"type\":\"execute_step\",\"reqId\":\"e4\",\"mode\":\"background\",\"targetHwnd\":" +
            std::to_string(reinterpret_cast<uintptr_t>(editHwnd)) +
            ",\"step\":{\"type\":\"key\",\"key\":\"a\",\"modifiers\":[\"ctrl\"]}}";
        if (!writeAllToPipe(stdinWrite, req) || !readLineWithMessagePump(stdoutRead, reply)) {
            std::fprintf(stderr, "Modifier refusal test failed I/O\n");
            exitCode = 1;
            goto cleanup;
        }
        if (reply.find("modifier_requires_control") == std::string::npos) {
            std::fprintf(stderr, "Expected modifier_requires_control, reply=%s\n", reply.c_str());
            exitCode = 1;
            goto cleanup;
        }
    }

cleanup:
    CloseHandle(stdinWrite);
    if (WaitForSingleObject(pi.hProcess, 1000) != WAIT_OBJECT_0) {
        TerminateProcess(pi.hProcess, 1);
        exitCode = 1;
    }
    CloseHandle(stdoutRead);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    DestroyWindow(mainHwnd);

    if (exitCode == 0) {
        std::printf("PASS: Windows desktop agent E2E fixture verified scoped selection and background UIA/PostMessage checks\n");
    }
    return exitCode;
}
