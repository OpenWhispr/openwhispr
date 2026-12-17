/**
 * OpenWhispr Windows Desktop Agent Observer Daemon (`desktop-agent-v1`)
 *
 * Native Windows screen + UI Automation observer sidecar speaking structured NDJSON
 * over stdio. Implements:
 *   - Per-Monitor DPI Awareness V2 & Session 0 non-interactive guard
 *   - Windows.Graphics.Capture (Direct3D 11 free-threaded frame pool + pitch-safe staging
 *     readback) with WIC JPEG encoding and full-display-only GDI VM fallback
 *   - App-scoped window compositing onto black (DWMWA_CLOAKED == 0, DWMWA_EXTENDED_FRAME_BOUNDS),
 *     refusing shared multi-app host processes and verifying pre/post-capture TOCTOU identity
 *   - Single bulk IUIAutomationCacheRequest (ControlView, 3000-node / 40-depth cap, transient
 *     popups/menus/dialogs first) omitting ValuePattern.Value from bulk caching, defaulting
 *     CachedIsPassword COM failures fail-closed to true, redacting password bounds (+4 px)
 *     solid black prior to JPEG compression, unwrapping verified ApplicationFrameHost.exe
 *     Store windows, and filtering Explorer desktop/taskbar shells behind folder windows
 *   - Immediate < 50 ms shutdown on stdin EOF or parent process exit
 *
 * Compile (static CRT /MT for zero VC++ redistributable dependency & Azure Trusted Signing):
 *   cl /std:c++17 /O2 /MT /EHsc /nologo resources/windows-desktop-agent.cpp ^
 *      /Fe:resources/bin/windows-desktop-agent.exe ^
 *      d3d11.lib dxgi.lib dwmapi.lib windowscodecs.lib ole32.lib oleaut32.lib ^
 *      user32.lib gdi32.lib advapi32.lib shlwapi.lib shcore.lib runtimeobject.lib uuid.lib
 */

#define NOMINMAX
#define WIN32_LEAN_AND_MEAN

#include <windows.h>
#include <objidl.h>
#include <ole2.h>
#include <oleauto.h>
#include <olectl.h>
#include <dwmapi.h>
#include <shellscalingapi.h>
#include <shlwapi.h>
#include <d3d11.h>
#include <d3d11_4.h>
#include <dxgi1_2.h>
#include <wincodec.h>
#include <uiautomation.h>
#include <roapi.h>
#include <winstring.h>
#include <wrl/client.h>
#include <windows.graphics.capture.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>

#include <fcntl.h>
#include <io.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cwctype>
#include <deque>
#include <iostream>
#include <memory>
#include <mutex>
#include <sstream>
#include <string>
#include <thread>
#include <type_traits>
#include <unordered_set>
#include <vector>

#ifndef DWMWA_EXTENDED_FRAME_BOUNDS
#define DWMWA_EXTENDED_FRAME_BOUNDS 9
#endif
#ifndef DWMWA_CLOAKED
#define DWMWA_CLOAKED 14
#endif

using Microsoft::WRL::ComPtr;

namespace {

constexpr const char *PROTOCOL_VERSION = "desktop-agent-v1";
constexpr int LUMA_COLS = 16;
constexpr int LUMA_ROWS = 10;
constexpr int TILE_COLS = 4;
constexpr int TILE_ROWS = 4;
constexpr int MAX_UIA_VISITED_NODES = 3000;
constexpr int MAX_UIA_DEPTH = 40;
constexpr int MAX_EMITTED_ELEMENTS = 150;
constexpr int PASSWORD_MASK_PADDING_PX = 4;
constexpr float JPEG_QUALITY = 0.72f;

std::mutex g_stdoutMutex;

void writeRawJsonLine(const std::string &line) {
    std::lock_guard<std::mutex> lock(g_stdoutMutex);
    std::fwrite(line.data(), 1, line.size(), stdout);
    std::fputc('\n', stdout);
    std::fflush(stdout);
}

std::string jsonEscape(const std::string &input) {
    std::string out;
    out.reserve(input.size() + 8);
    for (unsigned char c : input) {
        switch (c) {
        case '"':
            out += "\\\"";
            break;
        case '\\':
            out += "\\\\";
            break;
        case '\b':
            out += "\\b";
            break;
        case '\f':
            out += "\\f";
            break;
        case '\n':
            out += "\\n";
            break;
        case '\r':
            out += "\\r";
            break;
        case '\t':
            out += "\\t";
            break;
        default:
            if (c < 0x20) {
                char buf[8];
                std::snprintf(buf, sizeof(buf), "\\u%04x", static_cast<unsigned int>(c));
                out += buf;
            } else {
                out.push_back(static_cast<char>(c));
            }
            break;
        }
    }
    return out;
}

std::string wideToUtf8(const std::wstring &w) {
    if (w.empty()) return {};
    int needed = WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()), nullptr, 0, nullptr, nullptr);
    if (needed <= 0) return {};
    std::string out(static_cast<size_t>(needed), '\0');
    WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()), out.data(), needed, nullptr, nullptr);
    return out;
}

std::wstring utf8ToWide(const std::string &s) {
    if (s.empty()) return {};
    int needed = MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0);
    if (needed <= 0) return {};
    std::wstring out(static_cast<size_t>(needed), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), out.data(), needed);
    return out;
}

std::wstring toLowerWide(std::wstring s) {
    for (wchar_t &ch : s) {
        ch = static_cast<wchar_t>(std::towlower(ch));
    }
    return s;
}

std::wstring stripZeroWidthFormatWide(const std::wstring &raw) {
    std::wstring filtered;
    filtered.reserve(raw.size());
    for (wchar_t ch : raw) {
        uint32_t v = static_cast<uint16_t>(ch);
        bool isFormat =
            v == 0x00AD ||
            v == 0x034F ||
            v == 0x061C ||
            (v >= 0x200B && v <= 0x200F) ||
            (v >= 0x202A && v <= 0x202E) ||
            (v >= 0x2060 && v <= 0x206F) ||
            v == 0xFEFF;
        if (!isFormat) {
            filtered.push_back(ch);
        }
    }
    std::wstring collapsed;
    collapsed.reserve(filtered.size());
    bool inSpace = true;
    for (wchar_t ch : filtered) {
        if (std::iswspace(ch)) {
            if (!inSpace) {
                collapsed.push_back(L' ');
                inSpace = true;
            }
        } else {
            collapsed.push_back(ch);
            inSpace = false;
        }
    }
    if (!collapsed.empty() && collapsed.back() == L' ') {
        collapsed.pop_back();
    }
    return collapsed;
}

std::string base64Encode(const uint8_t *data, size_t len) {
    static constexpr char kTable[] =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    if (!data || len == 0) return {};
    size_t outLen = 4 * ((len + 2) / 3);
    std::string out(outLen, '=');
    size_t i = 0;
    size_t j = 0;
    while (i < len) {
        uint32_t a = i < len ? data[i++] : 0;
        uint32_t b = i < len ? data[i++] : 0;
        uint32_t c = i < len ? data[i++] : 0;
        uint32_t triple = (a << 16) | (b << 8) | c;
        out[j++] = kTable[(triple >> 18) & 0x3F];
        out[j++] = kTable[(triple >> 12) & 0x3F];
        out[j++] = kTable[(triple >> 6) & 0x3F];
        out[j++] = kTable[triple & 0x3F];
    }
    if (len % 3 == 1) {
        out[outLen - 1] = '=';
        out[outLen - 2] = '=';
    } else if (len % 3 == 2) {
        out[outLen - 1] = '=';
    }
    return out;
}

int64_t epochMillisNow() {
    auto now = std::chrono::system_clock::now();
    return std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()).count();
}

// ---------------------------------------------------------------------------
// Minimal Single-Line JSON Envelope Extractor
// ---------------------------------------------------------------------------

size_t findJsonValueOffset(const std::string &json, const std::string &key) {
    std::string needle = "\"" + key + "\"";
    size_t pos = 0;
    while ((pos = json.find(needle, pos)) != std::string::npos) {
        size_t after = pos + needle.size();
        while (after < json.size() && (json[after] == ' ' || json[after] == '\t')) {
            ++after;
        }
        if (after < json.size() && json[after] == ':') {
            ++after;
            while (after < json.size() && (json[after] == ' ' || json[after] == '\t')) {
                ++after;
            }
            return after;
        }
        pos += needle.size();
    }
    return std::string::npos;
}

bool extractJsonString(const std::string &json, const std::string &key, std::string &outValue, bool &isNullOut) {
    isNullOut = false;
    size_t pos = findJsonValueOffset(json, key);
    if (pos == std::string::npos || pos >= json.size()) return false;
    if (json.compare(pos, 4, "null") == 0) {
        isNullOut = true;
        outValue.clear();
        return true;
    }
    if (json[pos] != '"') return false;
    ++pos;
    std::string result;
    while (pos < json.size()) {
        char ch = json[pos++];
        if (ch == '"') {
            outValue = result;
            return true;
        }
        if (ch == '\\' && pos < json.size()) {
            char esc = json[pos++];
            switch (esc) {
            case '"':
            case '\\':
            case '/':
                result.push_back(esc);
                break;
            case 'b':
                result.push_back('\b');
                break;
            case 'f':
                result.push_back('\f');
                break;
            case 'n':
                result.push_back('\n');
                break;
            case 'r':
                result.push_back('\r');
                break;
            case 't':
                result.push_back('\t');
                break;
            case 'u':
                if (pos + 4 <= json.size()) {
                    unsigned int cp = static_cast<unsigned int>(
                        std::strtoul(json.substr(pos, 4).c_str(), nullptr, 16)
                    );
                    pos += 4;
                    if (cp >= 0xD800 && cp <= 0xDBFF && pos + 6 <= json.size() &&
                        json[pos] == '\\' && json[pos + 1] == 'u') {
                        unsigned int low = static_cast<unsigned int>(
                            std::strtoul(json.substr(pos + 2, 4).c_str(), nullptr, 16)
                        );
                        if (low >= 0xDC00 && low <= 0xDFFF) {
                            pos += 6;
                            std::wstring pairStr;
                            pairStr.push_back(static_cast<wchar_t>(cp));
                            pairStr.push_back(static_cast<wchar_t>(low));
                            result += wideToUtf8(pairStr);
                            break;
                        }
                    }
                    std::wstring ws(1, static_cast<wchar_t>(cp));
                    result += wideToUtf8(ws);
                }
                break;
            default:
                result.push_back(esc);
                break;
            }
        } else {
            result.push_back(ch);
        }
    }
    return false;
}

bool extractJsonNumber(const std::string &json, const std::string &key, double &outValue) {
    size_t pos = findJsonValueOffset(json, key);
    if (pos == std::string::npos || pos >= json.size()) return false;
    const char *start = json.c_str() + pos;
    char *endPtr = nullptr;
    double val = std::strtod(start, &endPtr);
    if (endPtr == start) return false;
    outValue = val;
    return true;
}

bool extractJsonBool(const std::string &json, const std::string &key, bool &outValue) {
    size_t pos = findJsonValueOffset(json, key);
    if (pos == std::string::npos || pos >= json.size()) return false;
    if (json.compare(pos, 4, "true") == 0) {
        outValue = true;
        return true;
    }
    if (json.compare(pos, 5, "false") == 0) {
        outValue = false;
        return true;
    }
    return false;
}

// ---------------------------------------------------------------------------
// Process Identity, Session 0 & UIPI Elevation Verification
// ---------------------------------------------------------------------------

bool isInteractiveDesktopSession() {
    DWORD sessionId = 0;
    if (!ProcessIdToSessionId(GetCurrentProcessId(), &sessionId)) {
        return false;
    }
    return sessionId != 0;
}

bool isInputDesktopAccessible() {
    HDESK hDesk = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS);
    if (!hDesk) {
        return false;
    }
    wchar_t nameBuf[128] = {};
    DWORD needed = 0;
    bool isDefault = true;
    if (GetUserObjectInformationW(hDesk, UOI_NAME, nameBuf, sizeof(nameBuf), &needed)) {
        std::wstring lower = toLowerWide(nameBuf);
        if (lower == L"winlogon" || lower == L"disconnect") {
            isDefault = false;
        }
    }
    CloseDesktop(hDesk);
    return isDefault;
}

struct VerifiedProcessHandle {
    HANDLE handle = nullptr;
    DWORD pid = 0;
    std::string creationKey;

    ~VerifiedProcessHandle() {
        if (handle) {
            CloseHandle(handle);
        }
    }

    VerifiedProcessHandle() = default;
    VerifiedProcessHandle(const VerifiedProcessHandle &) = delete;
    VerifiedProcessHandle &operator=(const VerifiedProcessHandle &) = delete;

    VerifiedProcessHandle(VerifiedProcessHandle &&other) noexcept
        : handle(other.handle), pid(other.pid), creationKey(std::move(other.creationKey)) {
        other.handle = nullptr;
        other.pid = 0;
    }

    VerifiedProcessHandle &operator=(VerifiedProcessHandle &&other) noexcept {
        if (this != &other) {
            if (handle) CloseHandle(handle);
            handle = other.handle;
            pid = other.pid;
            creationKey = std::move(other.creationKey);
            other.handle = nullptr;
            other.pid = 0;
        }
        return *this;
    }
};

bool openVerifiedAliveProcess(DWORD pid, VerifiedProcessHandle &out) {
    if (pid == 0) return false;
    HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid);
    if (!h) return false;
    if (WaitForSingleObject(h, 0) != WAIT_TIMEOUT) {
        CloseHandle(h);
        return false;
    }
    FILETIME createFt{}, exitFt{}, kernelFt{}, userFt{};
    if (!GetProcessTimes(h, &createFt, &exitFt, &kernelFt, &userFt)) {
        CloseHandle(h);
        return false;
    }
    out = VerifiedProcessHandle{};
    out.handle = h;
    out.pid = pid;
    out.creationKey =
        std::to_string(createFt.dwHighDateTime) + ":" + std::to_string(createFt.dwLowDateTime);
    return true;
}

bool verifyProcessUnchanged(const VerifiedProcessHandle &proc) {
    if (!proc.handle || proc.pid == 0 || proc.creationKey.empty()) return false;
    if (WaitForSingleObject(proc.handle, 0) != WAIT_TIMEOUT) return false;
    FILETIME createFt{}, exitFt{}, kernelFt{}, userFt{};
    if (!GetProcessTimes(proc.handle, &createFt, &exitFt, &kernelFt, &userFt)) return false;
    std::string currentKey =
        std::to_string(createFt.dwHighDateTime) + ":" + std::to_string(createFt.dwLowDateTime);
    return currentKey == proc.creationKey;
}

std::string processCreationTimeKey(DWORD pid) {
    VerifiedProcessHandle proc;
    if (!openVerifiedAliveProcess(pid, proc)) return {};
    return proc.creationKey;
}

std::wstring queryProcessBasename(DWORD pid) {
    if (pid == 0) return {};
    HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!h) return {};
    wchar_t pathBuf[MAX_PATH * 2] = {};
    DWORD len = static_cast<DWORD>(std::size(pathBuf));
    std::wstring base;
    if (QueryFullProcessImageNameW(h, 0, pathBuf, &len) && len > 0) {
        const wchar_t *fileName = PathFindFileNameW(pathBuf);
        if (fileName) {
            base = fileName;
        }
    }
    CloseHandle(h);
    return base;
}

bool isProcessElevated(HANDLE hProcess, bool &elevatedOut) {
    elevatedOut = false;
    HANDLE hToken = nullptr;
    if (!OpenProcessToken(hProcess, TOKEN_QUERY, &hToken)) {
        return false;
    }
    TOKEN_ELEVATION elevation{};
    DWORD retLen = 0;
    BOOL ok = GetTokenInformation(hToken, TokenElevation, &elevation, sizeof(elevation), &retLen);
    CloseHandle(hToken);
    if (!ok) return false;
    elevatedOut = elevation.TokenIsElevated != 0;
    return true;
}

bool isTargetProcessElevatedBeyondSelf(DWORD targetPid) {
    if (targetPid == 0 || targetPid == GetCurrentProcessId()) return false;
    bool selfElevated = false;
    if (isProcessElevated(GetCurrentProcess(), selfElevated) && selfElevated) {
        return false;
    }
    HANDLE hTarget = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, targetPid);
    if (!hTarget) {
        // Cannot even open with PROCESS_QUERY_LIMITED_INFORMATION -> protected / elevated process
        return true;
    }
    bool targetElevated = false;
    bool queried = isProcessElevated(hTarget, targetElevated);
    CloseHandle(hTarget);
    if (!queried) {
        return true;
    }
    return targetElevated && !selfElevated;
}

bool isSharedHostExecutable(const std::wstring &exeBaseLower) {
    return exeBaseLower == L"windowsterminal.exe" ||
           exeBaseLower == L"applicationframehost.exe" ||
           exeBaseLower == L"conhost.exe" ||
           exeBaseLower == L"openconsole.exe";
}

// ---------------------------------------------------------------------------
// Window Helpers (Cloaking, Store Unwrapping & Explorer Desktop Filtering)
// ---------------------------------------------------------------------------

std::wstring getWindowClass(HWND hwnd) {
    if (!hwnd) return {};
    wchar_t buf[256] = {};
    int len = GetClassNameW(hwnd, buf, static_cast<int>(std::size(buf)));
    return len > 0 ? std::wstring(buf, static_cast<size_t>(len)) : std::wstring{};
}

std::wstring getWindowTitle(HWND hwnd) {
    if (!hwnd) return {};
    wchar_t buf[512] = {};
    int len = GetWindowTextW(hwnd, buf, static_cast<int>(std::size(buf)));
    return len > 0 ? stripZeroWidthFormatWide(std::wstring(buf, static_cast<size_t>(len)))
                   : std::wstring{};
}

bool isWindowUncloakedVisible(HWND hwnd) {
    if (!hwnd || !IsWindowVisible(hwnd) || IsIconic(hwnd)) return false;
    DWORD cloaked = 0;
    if (SUCCEEDED(DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &cloaked, sizeof(cloaked))) &&
        cloaked != 0) {
        return false;
    }
    return true;
}

RECT getWindowPhysicalBounds(HWND hwnd) {
    RECT rc{};
    if (FAILED(DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &rc, sizeof(rc)))) {
        GetWindowRect(hwnd, &rc);
    }
    return rc;
}

/**
 * Unwraps packaged Store / UWP `ApplicationFrameWindow` containers ONLY after
 * verifying the outer window genuinely belongs to `ApplicationFrameHost.exe`.
 */
HWND unwrapVerifiedStoreCoreWindow(HWND outerHwnd, DWORD &resolvedPidOut) {
    DWORD outerPid = 0;
    GetWindowThreadProcessId(outerHwnd, &outerPid);
    resolvedPidOut = outerPid;
    if (getWindowClass(outerHwnd) != L"ApplicationFrameWindow") {
        return outerHwnd;
    }
    if (toLowerWide(queryProcessBasename(outerPid)) != L"applicationframehost.exe") {
        return outerHwnd;
    }
    HWND child = nullptr;
    while ((child = FindWindowExW(outerHwnd, child, L"Windows.UI.Core.CoreWindow", nullptr)) != nullptr) {
        DWORD childPid = 0;
        GetWindowThreadProcessId(child, &childPid);
        if (childPid != 0 && childPid != outerPid) {
            resolvedPidOut = childPid;
            return child;
        }
    }
    return outerHwnd;
}

bool isExplorerBackgroundClass(const std::wstring &cls) {
    return cls == L"Progman" ||
           cls == L"WorkerW" ||
           cls == L"Shell_TrayWnd" ||
           cls == L"Shell_SecondaryTrayWnd" ||
           cls == L"#32769";
}

bool hasOpenExplorerFolderWindow(DWORD explorerPid) {
    struct Ctx {
        DWORD pid;
        bool found;
    } ctx{explorerPid, false};

    EnumWindows(
        [](HWND hwnd, LPARAM lParam) -> BOOL {
            auto *c = reinterpret_cast<Ctx *>(lParam);
            DWORD wPid = 0;
            GetWindowThreadProcessId(hwnd, &wPid);
            if (wPid != c->pid || !isWindowUncloakedVisible(hwnd)) return TRUE;
            std::wstring cls = getWindowClass(hwnd);
            if (cls == L"CabinetWClass" || cls == L"ExploreWClass") {
                c->found = true;
                return FALSE;
            }
            return TRUE;
        },
        reinterpret_cast<LPARAM>(&ctx)
    );
    return ctx.found;
}

// ---------------------------------------------------------------------------
// Pixel Frame Representation, Downscale, Password Masking, Luma & WIC JPEG
// ---------------------------------------------------------------------------

struct PixelRect {
    int x = 0;
    int y = 0;
    int width = 0;
    int height = 0;
};

struct BgraImage {
    int width = 0;
    int height = 0;
    std::vector<uint8_t> pixels; // Tightly packed width * height * 4 (B, G, R, A)
};

BgraImage downscaleBgra(const BgraImage &src, int maxEdge) {
    if (src.width <= 0 || src.height <= 0 || src.pixels.size() < static_cast<size_t>(src.width) * src.height * 4) {
        return {};
    }
    int clampedEdge = std::max(64, maxEdge);
    int longest = std::max(src.width, src.height);
    if (longest <= clampedEdge) {
        return src;
    }

    double scale = static_cast<double>(clampedEdge) / static_cast<double>(longest);
    int dstW = std::max(2, static_cast<int>(std::lround(src.width * scale)));
    int dstH = std::max(2, static_cast<int>(std::lround(src.height * scale)));

    BgraImage dst;
    dst.width = dstW;
    dst.height = dstH;
    dst.pixels.resize(static_cast<size_t>(dstW) * dstH * 4);

    for (int y = 0; y < dstH; ++y) {
        int srcY0 = (y * src.height) / dstH;
        int srcY1 = std::min(src.height, std::max(srcY0 + 1, ((y + 1) * src.height) / dstH));
        for (int x = 0; x < dstW; ++x) {
            int srcX0 = (x * src.width) / dstW;
            int srcX1 = std::min(src.width, std::max(srcX0 + 1, ((x + 1) * src.width) / dstW));

            uint32_t sumB = 0, sumG = 0, sumR = 0;
            uint32_t count = 0;
            for (int sy = srcY0; sy < srcY1; ++sy) {
                const uint8_t *row = src.pixels.data() + static_cast<size_t>(sy) * src.width * 4;
                for (int sx = srcX0; sx < srcX1; ++sx) {
                    const uint8_t *p = row + sx * 4;
                    sumB += p[0];
                    sumG += p[1];
                    sumR += p[2];
                    ++count;
                }
            }
            uint8_t *out = dst.pixels.data() + (static_cast<size_t>(y) * dstW + x) * 4;
            if (count > 0) {
                out[0] = static_cast<uint8_t>(sumB / count);
                out[1] = static_cast<uint8_t>(sumG / count);
                out[2] = static_cast<uint8_t>(sumR / count);
            }
            out[3] = 255;
        }
    }
    return dst;
}

std::vector<PixelRect> applySolidBlackPasswordMasks(BgraImage &img, const std::vector<PixelRect> &rects) {
    std::vector<PixelRect> applied;
    if (img.width <= 0 || img.height <= 0) return applied;
    for (const PixelRect &r : rects) {
        int x0 = std::max(0, r.x);
        int y0 = std::max(0, r.y);
        int x1 = std::min(img.width, r.x + r.width);
        int y1 = std::min(img.height, r.y + r.height);
        if (x1 <= x0 || y1 <= y0) continue;

        for (int y = y0; y < y1; ++y) {
            uint8_t *row = img.pixels.data() + static_cast<size_t>(y) * img.width * 4;
            for (int x = x0; x < x1; ++x) {
                uint8_t *px = row + x * 4;
                px[0] = 0;
                px[1] = 0;
                px[2] = 0;
                px[3] = 255;
            }
        }
        applied.push_back(PixelRect{x0, y0, x1 - x0, y1 - y0});
    }
    return applied;
}

std::vector<int> sampleLumaGrid(const BgraImage &img) {
    std::vector<int> samples(LUMA_COLS * LUMA_ROWS, 0);
    if (img.width <= 0 || img.height <= 0) return samples;
    for (int row = 0; row < LUMA_ROWS; ++row) {
        int sy = std::min(img.height - 1, std::max(0, static_cast<int>(((row + 0.5) / LUMA_ROWS) * img.height)));
        const uint8_t *rowPtr = img.pixels.data() + static_cast<size_t>(sy) * img.width * 4;
        for (int col = 0; col < LUMA_COLS; ++col) {
            int sx = std::min(img.width - 1, std::max(0, static_cast<int>(((col + 0.5) / LUMA_COLS) * img.width)));
            const uint8_t *px = rowPtr + sx * 4;
            int b = px[0];
            int g = px[1];
            int r = px[2];
            samples[row * LUMA_COLS + col] = (77 * r + 150 * g + 29 * b) >> 8;
        }
    }
    return samples;
}

std::vector<int> computeChangedTiles(const std::vector<int> &prevLuma, const std::vector<int> &currLuma) {
    if (currLuma.size() != static_cast<size_t>(LUMA_COLS * LUMA_ROWS)) return {};
    if (prevLuma.size() != currLuma.size()) {
        std::vector<int> all(TILE_COLS * TILE_ROWS);
        for (int i = 0; i < TILE_COLS * TILE_ROWS; ++i) all[i] = i;
        return all;
    }

    int colsPerTile = LUMA_COLS / TILE_COLS;
    int rowsPerTile = LUMA_ROWS / TILE_ROWS;
    std::vector<int> changed;
    for (int tr = 0; tr < TILE_ROWS; ++tr) {
        for (int tc = 0; tc < TILE_COLS; ++tc) {
            int maxDelta = 0;
            int sumDelta = 0;
            int count = 0;
            for (int r = tr * rowsPerTile; r < (tr + 1) * rowsPerTile; ++r) {
                for (int c = tc * colsPerTile; c < (tc + 1) * colsPerTile; ++c) {
                    int idx = r * LUMA_COLS + c;
                    int delta = std::abs(currLuma[idx] - prevLuma[idx]);
                    if (delta > maxDelta) maxDelta = delta;
                    sumDelta += delta;
                    ++count;
                }
            }
            if (maxDelta >= 12 || (count > 0 && (sumDelta / count) >= 6)) {
                changed.push_back(tr * TILE_COLS + tc);
            }
        }
    }
    return changed;
}

bool encodeWicJpegBytes(IWICImagingFactory *wicFactory, const BgraImage &img, std::vector<uint8_t> &jpegOut) {
    jpegOut.clear();
    if (!wicFactory || img.width <= 0 || img.height <= 0) return false;

    // Convert 32bpp BGRA -> 24bpp BGR row buffer for compact WIC JPEG compression
    size_t bgrStride = (static_cast<size_t>(img.width) * 3 + 3) & ~static_cast<size_t>(3);
    std::vector<uint8_t> bgr(bgrStride * img.height, 0);
    for (int y = 0; y < img.height; ++y) {
        const uint8_t *srcRow = img.pixels.data() + static_cast<size_t>(y) * img.width * 4;
        uint8_t *dstRow = bgr.data() + static_cast<size_t>(y) * bgrStride;
        for (int x = 0; x < img.width; ++x) {
            dstRow[x * 3 + 0] = srcRow[x * 4 + 0];
            dstRow[x * 3 + 1] = srcRow[x * 4 + 1];
            dstRow[x * 3 + 2] = srcRow[x * 4 + 2];
        }
    }

    ComPtr<IStream> memStream;
    if (FAILED(CreateStreamOnHGlobal(nullptr, TRUE, &memStream))) return false;

    ComPtr<IWICBitmapEncoder> encoder;
    if (FAILED(wicFactory->CreateEncoder(GUID_ContainerFormatJpeg, nullptr, &encoder))) return false;
    if (FAILED(encoder->Initialize(memStream.Get(), WICBitmapEncoderNoCache))) return false;

    ComPtr<IWICBitmapFrameEncode> frameEncode;
    ComPtr<IPropertyBag2> propBag;
    if (FAILED(encoder->CreateNewFrame(&frameEncode, &propBag))) return false;

    if (propBag) {
        PROPBAG2 option{};
        wchar_t optName[] = L"ImageQuality";
        option.pstrName = optName;
        VARIANT varValue;
        VariantInit(&varValue);
        varValue.vt = VT_R4;
        varValue.fltVal = JPEG_QUALITY;
        propBag->Write(1, &option, &varValue);
    }

    if (FAILED(frameEncode->Initialize(propBag.Get()))) return false;
    if (FAILED(frameEncode->SetSize(static_cast<UINT>(img.width), static_cast<UINT>(img.height)))) return false;

    WICPixelFormatGUID pixelFormat = GUID_WICPixelFormat24bppBGR;
    if (FAILED(frameEncode->SetPixelFormat(&pixelFormat))) return false;
    if (FAILED(frameEncode->WritePixels(
            static_cast<UINT>(img.height),
            static_cast<UINT>(bgrStride),
            static_cast<UINT>(bgr.size()),
            bgr.data()
        ))) {
        return false;
    }
    if (FAILED(frameEncode->Commit())) return false;
    if (FAILED(encoder->Commit())) return false;

    STATSTG stat{};
    if (FAILED(memStream->Stat(&stat, STATFLAG_NONAME)) || stat.cbSize.QuadPart == 0) return false;
    size_t byteLen = static_cast<size_t>(stat.cbSize.QuadPart);

    LARGE_INTEGER zero{};
    if (FAILED(memStream->Seek(zero, STREAM_SEEK_SET, nullptr))) return false;

    jpegOut.resize(byteLen);
    ULONG bytesRead = 0;
    if (FAILED(memStream->Read(jpegOut.data(), static_cast<ULONG>(byteLen), &bytesRead)) ||
        bytesRead != byteLen) {
        jpegOut.clear();
        return false;
    }
    return true;
}

struct EncodedFrameData {
    int width = 0;
    int height = 0;
    std::string jpegBase64;
    std::vector<int> lumaSamples;
    std::vector<PixelRect> appliedMasks;
};

bool processAndEncodeBgraFrame(
    IWICImagingFactory *wicFactory,
    const BgraImage &rawBgra,
    int maxEdge,
    const std::vector<PixelRect> &passwordScreenRects,
    const RECT &monitorBounds,
    EncodedFrameData &out
) {
    BgraImage scaled = downscaleBgra(rawBgra, maxEdge);
    if (scaled.width <= 0 || scaled.height <= 0) return false;

    int monW = std::max<int>(1, monitorBounds.right - monitorBounds.left);
    int monH = std::max<int>(1, monitorBounds.bottom - monitorBounds.top);
    double scaleX = static_cast<double>(scaled.width) / static_cast<double>(monW);
    double scaleY = static_cast<double>(scaled.height) / static_cast<double>(monH);

    std::vector<PixelRect> frameMasks;
    frameMasks.reserve(passwordScreenRects.size());
    for (const PixelRect &sr : passwordScreenRects) {
        int relX0 = sr.x - monitorBounds.left;
        int relY0 = sr.y - monitorBounds.top;
        int relX1 = relX0 + sr.width;
        int relY1 = relY0 + sr.height;

        int fx0 = static_cast<int>(std::floor(relX0 * scaleX));
        int fy0 = static_cast<int>(std::floor(relY0 * scaleY));
        int fx1 = static_cast<int>(std::ceil(relX1 * scaleX));
        int fy1 = static_cast<int>(std::ceil(relY1 * scaleY));
        if (fx1 > 0 && fy1 > 0 && fx0 < scaled.width && fy0 < scaled.height) {
            frameMasks.push_back(PixelRect{fx0, fy0, fx1 - fx0, fy1 - fy0});
        }
    }

    out.appliedMasks = applySolidBlackPasswordMasks(scaled, frameMasks);
    out.lumaSamples = sampleLumaGrid(scaled);

    std::vector<uint8_t> jpegBytes;
    if (!encodeWicJpegBytes(wicFactory, scaled, jpegBytes)) return false;

    out.width = scaled.width;
    out.height = scaled.height;
    out.jpegBase64 = base64Encode(jpegBytes.data(), jpegBytes.size());
    return !out.jpegBase64.empty();
}

// ---------------------------------------------------------------------------
// Bulk UI Automation Element Snapshot & Password Mask Collector
// ---------------------------------------------------------------------------

struct CollectedUiaElement {
    int id = 0;
    std::string role;
    std::string subrole;
    std::string name;
    std::string description;
    std::string placeholder;
    std::string value;
    std::string container;
    std::string layer; // "overlay" | "window"
    bool enabled = true;
    bool focused = false;
    RECT screenRect{};
    int score = 0;
};

struct UiaSnapshotResult {
    DWORD frontmostPid = 0;
    std::string frontmostApp;
    std::string frontmostExe;
    std::string windowTitle;
    int focusedElementId = 0;
    std::vector<CollectedUiaElement> elements;
    std::vector<PixelRect> passwordScreenRects;
    std::string holdReason;
};

std::string mapControlTypeName(CONTROLTYPEID controlType) {
    switch (controlType) {
    case UIA_ButtonControlTypeId:
        return "Button";
    case UIA_CheckBoxControlTypeId:
        return "CheckBox";
    case UIA_ComboBoxControlTypeId:
        return "ComboBox";
    case UIA_EditControlTypeId:
        return "Edit";
    case UIA_HyperlinkControlTypeId:
        return "Link";
    case UIA_ListItemControlTypeId:
        return "ListItem";
    case UIA_MenuItemControlTypeId:
        return "MenuItem";
    case UIA_MenuControlTypeId:
    case UIA_MenuBarControlTypeId:
        return "Menu";
    case UIA_RadioButtonControlTypeId:
        return "RadioButton";
    case UIA_SliderControlTypeId:
        return "Slider";
    case UIA_SpinnerControlTypeId:
        return "Spinner";
    case UIA_SplitButtonControlTypeId:
        return "SplitButton";
    case UIA_TabItemControlTypeId:
        return "TabItem";
    case UIA_TreeItemControlTypeId:
        return "TreeItem";
    case UIA_ToolBarControlTypeId:
        return "ToolBar";
    case UIA_WindowControlTypeId:
        return "Window";
    case UIA_PaneControlTypeId:
        return "Pane";
    case UIA_DocumentControlTypeId:
        return "Document";
    case UIA_TextControlTypeId:
        return "Text";
    default:
        return "Control";
    }
}

bool isInteractiveControlType(CONTROLTYPEID ct) {
    switch (ct) {
    case UIA_ButtonControlTypeId:
    case UIA_CheckBoxControlTypeId:
    case UIA_ComboBoxControlTypeId:
    case UIA_EditControlTypeId:
    case UIA_HyperlinkControlTypeId:
    case UIA_ListItemControlTypeId:
    case UIA_MenuItemControlTypeId:
    case UIA_RadioButtonControlTypeId:
    case UIA_SliderControlTypeId:
    case UIA_SpinnerControlTypeId:
    case UIA_SplitButtonControlTypeId:
    case UIA_TabItemControlTypeId:
    case UIA_TreeItemControlTypeId:
        return true;
    default:
        return false;
    }
}

std::string bstrToCleanUtf8(BSTR bstr, size_t maxChars = 160) {
    if (!bstr) return {};
    UINT len = SysStringLen(bstr);
    if (len == 0) return {};
    std::wstring raw(bstr, std::min<size_t>(len, maxChars * 2));
    std::wstring cleaned = stripZeroWidthFormatWide(raw);
    if (cleaned.size() > maxChars) {
        cleaned.resize(maxChars);
    }
    return wideToUtf8(cleaned);
}

ComPtr<IUIAutomationCacheRequest> buildSafeUiaCacheRequest(IUIAutomation *uia, TreeScope scope) {
    if (!uia) return nullptr;
    ComPtr<IUIAutomationCacheRequest> req;
    if (FAILED(uia->CreateCacheRequest(&req)) || !req) return nullptr;

    // Never add UIA_ValueValuePropertyId (30045) to bulk cache requests!
    req->AddProperty(UIA_ControlTypePropertyId);
    req->AddProperty(UIA_LocalizedControlTypePropertyId);
    req->AddProperty(UIA_NamePropertyId);
    req->AddProperty(UIA_AutomationIdPropertyId);
    req->AddProperty(UIA_ClassNamePropertyId);
    req->AddProperty(UIA_HelpTextPropertyId);
    req->AddProperty(UIA_BoundingRectanglePropertyId);
    req->AddProperty(UIA_IsEnabledPropertyId);
    req->AddProperty(UIA_HasKeyboardFocusPropertyId);
    req->AddProperty(UIA_IsOffscreenPropertyId);
    req->AddProperty(UIA_IsPasswordPropertyId);
    req->AddProperty(UIA_NativeWindowHandlePropertyId);
    req->AddProperty(UIA_ProcessIdPropertyId);

    ComPtr<IUIAutomationCondition> controlCond;
    if (SUCCEEDED(uia->get_ControlViewCondition(&controlCond)) && controlCond) {
        req->put_TreeFilter(controlCond.Get());
    }
    req->put_TreeScope(scope);
    return req;
}

bool checkCachedPasswordFailClosed(IUIAutomationElement *el, const std::string &classNameLower) {
    if (!el) return true;
    BOOL isPassword = TRUE;
    HRESULT hr = el->get_CachedIsPassword(&isPassword);
    if (FAILED(hr)) {
        // Fail closed on COM error querying CachedIsPassword
        return true;
    }
    if (isPassword != FALSE) return true;
    if (classNameLower == "passwordbox") return true;
    return false;
}

std::string readSafeNonPasswordValue(IUIAutomationElement *el, CONTROLTYPEID ct) {
    if (!el) return {};
    if (ct != UIA_EditControlTypeId && ct != UIA_ComboBoxControlTypeId) {
        return {};
    }
    VARIANT valVar;
    VariantInit(&valVar);
    std::string out;
    if (SUCCEEDED(el->GetCurrentPropertyValue(UIA_ValueValuePropertyId, &valVar))) {
        if (valVar.vt == VT_BSTR && valVar.bstrVal) {
            out = bstrToCleanUtf8(valVar.bstrVal, 120);
        }
    }
    VariantClear(&valVar);
    return out;
}

struct UiaWalkContext {
    int visited = 0;
    bool unboundedPasswordDetected = false;
    std::vector<PixelRect> passwordRects;
    std::vector<CollectedUiaElement> candidates;
};

void walkCachedUiaNode(
    IUIAutomationElement *node,
    int depth,
    const std::string &layer,
    const std::string &containerName,
    UiaWalkContext &ctx
) {
    if (!node || depth > MAX_UIA_DEPTH || ctx.visited >= MAX_UIA_VISITED_NODES || ctx.unboundedPasswordDetected) {
        return;
    }
    ++ctx.visited;

    CONTROLTYPEID ct = UIA_CustomControlTypeId;
    node->get_CachedControlType(&ct);

    BSTR clsBstr = nullptr;
    node->get_CachedClassName(&clsBstr);
    std::string className = bstrToCleanUtf8(clsBstr, 80);
    if (clsBstr) SysFreeString(clsBstr);
    std::string classNameLower = className;
    std::transform(classNameLower.begin(), classNameLower.end(), classNameLower.begin(), [](unsigned char c) {
        return static_cast<char>(std::tolower(c));
    });

    RECT rc{};
    HRESULT rcHr = node->get_CachedBoundingRectangle(&rc);
    int w = rc.right - rc.left;
    int h = rc.bottom - rc.top;
    bool hasValidBounds = SUCCEEDED(rcHr) && w > 1 && h > 1 && w < 30000 && h < 30000;

    BOOL isOffscreen = FALSE;
    node->get_CachedIsOffscreen(&isOffscreen);
    BOOL hasFocus = FALSE;
    node->get_CachedHasKeyboardFocus(&hasFocus);

    if (checkCachedPasswordFailClosed(node, classNameLower)) {
        if (hasValidBounds) {
            ctx.passwordRects.push_back(PixelRect{
                rc.left - PASSWORD_MASK_PADDING_PX,
                rc.top - PASSWORD_MASK_PADDING_PX,
                w + PASSWORD_MASK_PADDING_PX * 2,
                h + PASSWORD_MASK_PADDING_PX * 2,
            });
        } else if (hasFocus != FALSE || isOffscreen == FALSE) {
            ctx.unboundedPasswordDetected = true;
        }
        // Omit password element AND its entire subtree
        return;
    }

    BSTR nameBstr = nullptr;
    node->get_CachedName(&nameBstr);
    std::string name = bstrToCleanUtf8(nameBstr, 160);
    if (nameBstr) SysFreeString(nameBstr);

    BSTR helpBstr = nullptr;
    node->get_CachedHelpText(&helpBstr);
    std::string helpText = bstrToCleanUtf8(helpBstr, 160);
    if (helpBstr) SysFreeString(helpBstr);

    BSTR autoIdBstr = nullptr;
    node->get_CachedAutomationId(&autoIdBstr);
    std::string autoId = bstrToCleanUtf8(autoIdBstr, 80);
    if (autoIdBstr) SysFreeString(autoIdBstr);

    BSTR locTypeBstr = nullptr;
    node->get_CachedLocalizedControlType(&locTypeBstr);
    std::string localizedRole = bstrToCleanUtf8(locTypeBstr, 48);
    if (locTypeBstr) SysFreeString(locTypeBstr);

    BOOL isEnabled = TRUE;
    node->get_CachedIsEnabled(&isEnabled);

    std::string effectiveLayer = layer;
    if (ct == UIA_MenuControlTypeId || ct == UIA_ToolTipControlTypeId || classNameLower.find("popup") != std::string::npos) {
        effectiveLayer = "overlay";
    }

    bool interactive = isInteractiveControlType(ct);
    if ((interactive || hasFocus != FALSE) && hasValidBounds && (isOffscreen == FALSE || hasFocus != FALSE)) {
        CollectedUiaElement item;
        item.role = mapControlTypeName(ct);
        item.subrole = localizedRole;
        item.name = !name.empty() ? name : autoId;
        item.description = helpText;
        item.placeholder = (ct == UIA_EditControlTypeId && name.empty()) ? helpText : "";
        item.value = readSafeNonPasswordValue(node, ct);
        item.container = containerName;
        item.layer = effectiveLayer;
        item.enabled = isEnabled != FALSE;
        item.focused = hasFocus != FALSE;
        item.screenRect = rc;

        int score = 0;
        if (effectiveLayer == "overlay") score += 55;
        if (item.focused) score += 40;
        if (interactive) score += 20;
        if (!item.name.empty()) score += 10;
        if (item.enabled) score += 5;
        item.score = score;

        ctx.candidates.push_back(std::move(item));
    }

    std::string nextContainer = containerName;
    if ((ct == UIA_WindowControlTypeId || ct == UIA_PaneControlTypeId || ct == UIA_ToolBarControlTypeId ||
         ct == UIA_MenuControlTypeId) &&
        !name.empty()) {
        nextContainer = name;
    }

    ComPtr<IUIAutomationElementArray> children;
    if (SUCCEEDED(node->GetCachedChildren(&children)) && children) {
        int childCount = 0;
        children->get_Length(&childCount);
        for (int i = 0; i < childCount; ++i) {
            if (ctx.visited >= MAX_UIA_VISITED_NODES || ctx.unboundedPasswordDetected) break;
            ComPtr<IUIAutomationElement> child;
            if (SUCCEEDED(children->GetElement(i, &child)) && child) {
                walkCachedUiaNode(child.Get(), depth + 1, effectiveLayer, nextContainer, ctx);
            }
        }
    }
}

std::vector<HWND> findTransientPopupsForPid(DWORD targetPid, HWND mainHwnd) {
    struct PopupCtx {
        DWORD pid;
        HWND mainHwnd;
        std::vector<HWND> popups;
    } ctx{targetPid, mainHwnd, {}};

    EnumWindows(
        [](HWND hwnd, LPARAM lParam) -> BOOL {
            auto *c = reinterpret_cast<PopupCtx *>(lParam);
            if (hwnd == c->mainHwnd || !isWindowUncloakedVisible(hwnd)) return TRUE;
            DWORD wPid = 0;
            GetWindowThreadProcessId(hwnd, &wPid);
            if (wPid != c->pid) return TRUE;
            std::wstring cls = getWindowClass(hwnd);
            bool isGlobalMenu = (cls == L"#32768");

            LONG_PTR style = GetWindowLongPtrW(hwnd, GWL_STYLE);
            LONG_PTR exStyle = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            bool isTransient =
                isGlobalMenu ||
                (style & WS_POPUP) != 0 ||
                (exStyle & WS_EX_TOPMOST) != 0 ||
                cls.find(L"Popup") != std::wstring::npos ||
                cls.find(L"DropDown") != std::wstring::npos;
            if (isTransient) {
                c->popups.push_back(hwnd);
            }
            return TRUE;
        },
        reinterpret_cast<LPARAM>(&ctx)
    );
    return ctx.popups;
}

bool isOwnOpenWhisprProcessWin(DWORD pid, DWORD excludedParentPid) {
    if (pid == 0) return false;
    if (pid == GetCurrentProcessId() || (excludedParentPid != 0 && pid == excludedParentPid)) {
        return true;
    }
    std::wstring baseLow = toLowerWide(queryProcessBasename(pid));
    return baseLow == L"openwhispr.exe" || baseLow == L"open-whispr.exe";
}

HWND findTopmostNonOwnWindow(DWORD excludedParentPid) {
    struct FindCtx {
        DWORD parentPid;
        HWND found;
    } ctx{excludedParentPid, nullptr};

    EnumWindows(
        [](HWND hwnd, LPARAM lParam) -> BOOL {
            auto *c = reinterpret_cast<FindCtx *>(lParam);
            if (!isWindowUncloakedVisible(hwnd)) return TRUE;
            std::wstring cls = getWindowClass(hwnd);
            if (isExplorerBackgroundClass(cls)) return TRUE;
            RECT rc = getWindowPhysicalBounds(hwnd);
            if ((rc.right - rc.left) < 80 || (rc.bottom - rc.top) < 80) return TRUE;
            DWORD wPid = 0;
            unwrapVerifiedStoreCoreWindow(hwnd, wPid);
            if (wPid == 0 || isOwnOpenWhisprProcessWin(wPid, c->parentPid)) return TRUE;
            c->found = hwnd;
            return FALSE;
        },
        reinterpret_cast<LPARAM>(&ctx)
    );
    return ctx.found;
}

UiaSnapshotResult collectUiaSnapshot(
    IUIAutomation *uia,
    DWORD scopedTargetPid,
    bool includeElements,
    DWORD excludedParentPid = 0
) {
    UiaSnapshotResult res;
    if (!isInputDesktopAccessible()) {
        res.holdReason = "secure_desktop";
        return res;
    }

    HWND fgHwnd = GetForegroundWindow();
    DWORD effectivePid = 0;
    HWND targetWalkHwnd = fgHwnd;
    std::wstring outerTitle = getWindowTitle(fgHwnd);

    if (fgHwnd) {
        targetWalkHwnd = unwrapVerifiedStoreCoreWindow(fgHwnd, effectivePid);
        if (outerTitle.empty()) {
            outerTitle = getWindowTitle(targetWalkHwnd);
        }
    }

    if (scopedTargetPid == 0 && isOwnOpenWhisprProcessWin(effectivePid, excludedParentPid)) {
        HWND fallbackHwnd = findTopmostNonOwnWindow(excludedParentPid);
        if (fallbackHwnd) {
            fgHwnd = fallbackHwnd;
            outerTitle = getWindowTitle(fallbackHwnd);
            targetWalkHwnd = unwrapVerifiedStoreCoreWindow(fallbackHwnd, effectivePid);
            if (outerTitle.empty()) {
                outerTitle = getWindowTitle(targetWalkHwnd);
            }
        }
    }

    if (scopedTargetPid != 0) {
        effectivePid = scopedTargetPid;
        // Find top-most visible window for scoped PID
        struct FindScopedCtx {
            DWORD pid;
            HWND found;
        } findCtx{scopedTargetPid, nullptr};
        EnumWindows(
            [](HWND hwnd, LPARAM lParam) -> BOOL {
                auto *c = reinterpret_cast<FindScopedCtx *>(lParam);
                if (!isWindowUncloakedVisible(hwnd)) return TRUE;
                DWORD wPid = 0;
                HWND unwrapped = unwrapVerifiedStoreCoreWindow(hwnd, wPid);
                if (wPid == c->pid) {
                    c->found = unwrapped;
                    return FALSE;
                }
                return TRUE;
            },
            reinterpret_cast<LPARAM>(&findCtx)
        );
        targetWalkHwnd = findCtx.found;
        outerTitle = getWindowTitle(targetWalkHwnd);
    }

    // UIPI / elevated foreground protection: if foreground window is elevated beyond our token, hold frames
    DWORD fgPid = 0;
    if (fgHwnd) {
        GetWindowThreadProcessId(fgHwnd, &fgPid);
        if (scopedTargetPid == 0 && isTargetProcessElevatedBeyondSelf(fgPid)) {
            res.holdReason = "elevated_foreground";
            return res;
        }
    }
    if (effectivePid != 0 && isTargetProcessElevatedBeyondSelf(effectivePid)) {
        res.holdReason = "elevated_foreground";
        return res;
    }

    std::wstring exeBase = queryProcessBasename(effectivePid);
    std::wstring exeLower = toLowerWide(exeBase);

    res.frontmostPid = effectivePid;
    res.frontmostExe = wideToUtf8(exeBase);
    std::wstring stem = exeBase;
    if (stem.size() > 4 && toLowerWide(stem.substr(stem.size() - 4)) == L".exe") {
        stem.resize(stem.size() - 4);
    }
    res.frontmostApp = wideToUtf8(stem);
    res.windowTitle = wideToUtf8(outerTitle);

    if (!uia) {
        return res;
    }

    UiaWalkContext walkCtx;

    // 1. Probe focused element first so focused password controls are always caught
    ComPtr<IUIAutomationCacheRequest> focusReq = buildSafeUiaCacheRequest(uia, TreeScope_Element);
    if (focusReq) {
        ComPtr<IUIAutomationElement> focusedEl;
        if (SUCCEEDED(uia->GetFocusedElementBuildCache(focusReq.Get(), &focusedEl)) && focusedEl) {
            int focusPid = 0;
            bool focusInScope =
                SUCCEEDED(focusedEl->get_CachedProcessId(&focusPid)) &&
                (scopedTargetPid == 0 || static_cast<DWORD>(focusPid) == scopedTargetPid);
            if (focusInScope) {
                walkCachedUiaNode(focusedEl.Get(), 0, "overlay", "", walkCtx);
                if (walkCtx.unboundedPasswordDetected) {
                    res.holdReason = "unbounded_password_field";
                    return res;
                }
            }
        }
    }

    // 2. Skip Explorer desktop/taskbar shells when an Explorer folder window is open
    if (exeLower == L"explorer.exe" && targetWalkHwnd) {
        std::wstring targetCls = getWindowClass(targetWalkHwnd);
        if (isExplorerBackgroundClass(targetCls) && hasOpenExplorerFolderWindow(effectivePid)) {
            return res;
        }
    }

    // 3. Bulk single-IPC subtree walk: transient popups/menus first, then target window
    ComPtr<IUIAutomationCacheRequest> subtreeReq = buildSafeUiaCacheRequest(uia, TreeScope_Subtree);
    if (!subtreeReq) {
        return res;
    }

    if (effectivePid != 0) {
        std::vector<HWND> popups = findTransientPopupsForPid(effectivePid, targetWalkHwnd);
        for (HWND popupHwnd : popups) {
            if (walkCtx.visited >= MAX_UIA_VISITED_NODES) break;
            ComPtr<IUIAutomationElement> popupRoot;
            if (SUCCEEDED(uia->ElementFromHandleBuildCache(popupHwnd, subtreeReq.Get(), &popupRoot)) && popupRoot) {
                walkCachedUiaNode(popupRoot.Get(), 0, "overlay", wideToUtf8(getWindowTitle(popupHwnd)), walkCtx);
                if (walkCtx.unboundedPasswordDetected) {
                    res.holdReason = "unbounded_password_field";
                    return res;
                }
            }
        }
    }

    if (targetWalkHwnd && walkCtx.visited < MAX_UIA_VISITED_NODES) {
        ComPtr<IUIAutomationElement> winRoot;
        if (SUCCEEDED(uia->ElementFromHandleBuildCache(targetWalkHwnd, subtreeReq.Get(), &winRoot)) && winRoot) {
            walkCachedUiaNode(winRoot.Get(), 0, "window", res.windowTitle, walkCtx);
            if (walkCtx.unboundedPasswordDetected) {
                res.holdReason = "unbounded_password_field";
                return res;
            }
        }
    }

    res.passwordScreenRects = std::move(walkCtx.passwordRects);

    if (!includeElements) {
        return res;
    }

    // Deduplicate overlapping identical entries from focused pre-probe + subtree walk
    std::stable_sort(
        walkCtx.candidates.begin(),
        walkCtx.candidates.end(),
        [](const CollectedUiaElement &a, const CollectedUiaElement &b) { return a.score > b.score; }
    );

    std::unordered_set<std::string> seenKeys;
    int nextId = 1;
    for (CollectedUiaElement &cand : walkCtx.candidates) {
        if (static_cast<int>(res.elements.size()) >= MAX_EMITTED_ELEMENTS) break;
        std::string dedupKey =
            cand.role + "|" + cand.name + "|" + std::to_string(cand.screenRect.left) + ":" +
            std::to_string(cand.screenRect.top) + ":" + std::to_string(cand.screenRect.right) + ":" +
            std::to_string(cand.screenRect.bottom);
        if (!seenKeys.insert(dedupKey).second) continue;

        cand.id = nextId++;
        if (cand.focused && res.focusedElementId == 0) {
            res.focusedElementId = cand.id;
        }
        res.elements.push_back(std::move(cand));
    }

    return res;
}

// ---------------------------------------------------------------------------
// Direct3D 11 + Windows.Graphics.Capture (Free-Threaded) + GDI VM Fallback
// ---------------------------------------------------------------------------

template <typename T>
struct FirstComParam;

template <typename C, typename R, typename P1, typename P2>
struct FirstComParam<R (STDMETHODCALLTYPE C::*)(P1, P2)> {
    using type = std::remove_pointer_t<P1>;
};

using WgcFrameArrivedHandlerInterface = FirstComParam<
    decltype(&ABI::Windows::Graphics::Capture::IDirect3D11CaptureFramePool::add_FrameArrived)>::type;

class D3dWgcEngine;

struct WgcOneShotState {
    D3dWgcEngine *engine = nullptr;
    std::mutex mtx;
    std::condition_variable cv;
    bool captured = false;
    bool canceled = false;
    BgraImage image;
};

class WgcFrameArrivedHandler final : public WgcFrameArrivedHandlerInterface, public IAgileObject {
  public:
    using CallbackFn = void (*)(
        const std::shared_ptr<WgcOneShotState> &state,
        ABI::Windows::Graphics::Capture::IDirect3D11CaptureFramePool *pool
    );

    WgcFrameArrivedHandler(CallbackFn fn, std::shared_ptr<WgcOneShotState> state)
        : m_refCount(1), m_fn(fn), m_state(std::move(state)) {}

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void **ppvObject) override {
        if (!ppvObject) return E_POINTER;
        if (riid == IID_IUnknown || riid == __uuidof(WgcFrameArrivedHandlerInterface)) {
            *ppvObject = static_cast<WgcFrameArrivedHandlerInterface *>(this);
            AddRef();
            return S_OK;
        }
        if (riid == IID_IAgileObject) {
            *ppvObject = static_cast<IAgileObject *>(this);
            AddRef();
            return S_OK;
        }
        *ppvObject = nullptr;
        return E_NOINTERFACE;
    }

    ULONG STDMETHODCALLTYPE AddRef() override {
        return static_cast<ULONG>(m_refCount.fetch_add(1, std::memory_order_relaxed) + 1);
    }

    ULONG STDMETHODCALLTYPE Release() override {
        ULONG next = static_cast<ULONG>(m_refCount.fetch_sub(1, std::memory_order_acq_rel) - 1);
        if (next == 0) {
            delete this;
        }
        return next;
    }

    HRESULT STDMETHODCALLTYPE Invoke(
        ABI::Windows::Graphics::Capture::IDirect3D11CaptureFramePool *sender,
        IInspectable *
    ) override {
        if (m_fn && m_state && sender) {
            m_fn(m_state, sender);
        }
        return S_OK;
    }

  private:
    std::atomic<long> m_refCount;
    CallbackFn m_fn;
    std::shared_ptr<WgcOneShotState> m_state;
};

class D3dWgcEngine {
  public:
    bool initialize() {
        std::lock_guard<std::mutex> lock(m_d3dMutex);
        if (m_initialized) return true;

        UINT flags = D3D11_CREATE_DEVICE_BGRA_SUPPORT;
        D3D_FEATURE_LEVEL levels[] = {D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_10_1};
        D3D_FEATURE_LEVEL chosenLevel{};

        HRESULT hr = D3D11CreateDevice(
            nullptr,
            D3D_DRIVER_TYPE_HARDWARE,
            nullptr,
            flags,
            levels,
            static_cast<UINT>(std::size(levels)),
            D3D11_SDK_VERSION,
            &m_device,
            &chosenLevel,
            &m_context
        );
        if (FAILED(hr)) {
            hr = D3D11CreateDevice(
                nullptr,
                D3D_DRIVER_TYPE_WARP,
                nullptr,
                flags,
                levels,
                static_cast<UINT>(std::size(levels)),
                D3D11_SDK_VERSION,
                &m_device,
                &chosenLevel,
                &m_context
            );
        }
        if (FAILED(hr) || !m_device || !m_context) {
            return false;
        }

        ComPtr<ID3D11Multithread> multithread;
        if (SUCCEEDED(m_device.As(&multithread)) && multithread) {
            multithread->SetMultithreadProtected(TRUE);
        }

        ComPtr<IDXGIDevice> dxgiDevice;
        if (FAILED(m_device.As(&dxgiDevice)) || !dxgiDevice) return false;

        ComPtr<IInspectable> inspectableDevice;
        if (FAILED(CreateDirect3D11DeviceFromDXGIDevice(dxgiDevice.Get(), &inspectableDevice)) ||
            !inspectableDevice) {
            return false;
        }
        if (FAILED(inspectableDevice.As(&m_winrtDevice)) || !m_winrtDevice) {
            return false;
        }

        HSTRING_HEADER itemHeader{};
        HSTRING itemClass = nullptr;
        if (SUCCEEDED(WindowsCreateStringReference(
                RuntimeClass_Windows_Graphics_Capture_GraphicsCaptureItem,
                static_cast<UINT32>(std::wcslen(RuntimeClass_Windows_Graphics_Capture_GraphicsCaptureItem)),
                &itemHeader,
                &itemClass
            ))) {
            RoGetActivationFactory(itemClass, IID_PPV_ARGS(&m_itemInterop));
        }

        HSTRING_HEADER poolHeader{};
        HSTRING poolClass = nullptr;
        if (SUCCEEDED(WindowsCreateStringReference(
                RuntimeClass_Windows_Graphics_Capture_Direct3D11CaptureFramePool,
                static_cast<UINT32>(std::wcslen(RuntimeClass_Windows_Graphics_Capture_Direct3D11CaptureFramePool)),
                &poolHeader,
                &poolClass
            ))) {
            RoGetActivationFactory(poolClass, IID_PPV_ARGS(&m_poolStatics2));
        }

        m_initialized = (m_itemInterop != nullptr && m_poolStatics2 != nullptr);
        return m_initialized;
    }

    bool isWgcAvailable() const {
        return m_initialized && m_itemInterop && m_poolStatics2;
    }

    bool captureItemOnce(
        ABI::Windows::Graphics::Capture::IGraphicsCaptureItem *item,
        BgraImage &outBgra,
        int timeoutMs = 250
    ) {
        if (!item || !isWgcAvailable()) return false;

        ABI::Windows::Graphics::SizeInt32 itemSize{};
        if (FAILED(item->get_Size(&itemSize)) || itemSize.Width <= 0 || itemSize.Height <= 0) {
            return false;
        }

        ComPtr<ABI::Windows::Graphics::Capture::IDirect3D11CaptureFramePool> pool;
        if (FAILED(m_poolStatics2->CreateFreeThreaded(
                m_winrtDevice.Get(),
                ABI::Windows::Graphics::DirectX::DirectXPixelFormat::DirectXPixelFormat_B8G8R8A8UIntNormalized,
                1,
                itemSize,
                &pool
            )) ||
            !pool) {
            return false;
        }

        ComPtr<ABI::Windows::Graphics::Capture::IGraphicsCaptureSession> session;
        if (FAILED(pool->CreateCaptureSession(item, &session)) || !session) {
            closeWinrtObject(pool.Get());
            return false;
        }
        configureSessionPrivacy(session.Get());

        auto state = std::make_shared<WgcOneShotState>();
        state->engine = this;

        EventRegistrationToken token{};
        ComPtr<WgcFrameArrivedHandler> handler;
        handler.Attach(new WgcFrameArrivedHandler(
            [](const std::shared_ptr<WgcOneShotState> &st,
               ABI::Windows::Graphics::Capture::IDirect3D11CaptureFramePool *sender) {
                ComPtr<ABI::Windows::Graphics::Capture::IDirect3D11CaptureFrame> frame;
                if (FAILED(sender->TryGetNextFrame(&frame)) || !frame) return;

                {
                    std::lock_guard<std::mutex> lk(st->mtx);
                    if (st->captured || st->canceled || !st->engine) {
                        closeWinrtObject(frame.Get());
                        return;
                    }
                }
                BgraImage tmp;
                if (st->engine->readbackCapturedFrame(frame.Get(), tmp)) {
                    std::lock_guard<std::mutex> lk(st->mtx);
                    if (!st->captured && !st->canceled) {
                        st->image = std::move(tmp);
                        st->captured = true;
                        st->cv.notify_all();
                    }
                }
                closeWinrtObject(frame.Get());
            },
            state
        ));

        if (FAILED(pool->add_FrameArrived(handler.Get(), &token))) {
            closeWinrtObject(session.Get());
            closeWinrtObject(pool.Get());
            return false;
        }

        if (FAILED(session->StartCapture())) {
            {
                std::lock_guard<std::mutex> lk(state->mtx);
                state->canceled = true;
            }
            pool->remove_FrameArrived(token);
            closeWinrtObject(session.Get());
            closeWinrtObject(pool.Get());
            return false;
        }

        {
            std::unique_lock<std::mutex> lk(state->mtx);
            state->cv.wait_for(lk, std::chrono::milliseconds(timeoutMs), [&] { return state->captured; });
        }

        pool->remove_FrameArrived(token);
        closeWinrtObject(session.Get());
        closeWinrtObject(pool.Get());

        std::lock_guard<std::mutex> lk(state->mtx);
        state->canceled = true;
        if (!state->captured) return false;
        outBgra = std::move(state->image);
        return outBgra.width > 0 && outBgra.height > 0;
    }

    bool captureMonitorWgc(HMONITOR hMon, BgraImage &outBgra) {
        if (!hMon || !isWgcAvailable()) return false;
        ComPtr<ABI::Windows::Graphics::Capture::IGraphicsCaptureItem> item;
        if (FAILED(m_itemInterop->CreateForMonitor(
                hMon,
                __uuidof(ABI::Windows::Graphics::Capture::IGraphicsCaptureItem),
                reinterpret_cast<void **>(item.GetAddressOf())
            )) ||
            !item) {
            return false;
        }
        return captureItemOnce(item.Get(), outBgra);
    }

    bool captureWindowWgc(HWND hwnd, BgraImage &outBgra) {
        if (!hwnd || !isWgcAvailable()) return false;
        ComPtr<ABI::Windows::Graphics::Capture::IGraphicsCaptureItem> item;
        if (FAILED(m_itemInterop->CreateForWindow(
                hwnd,
                __uuidof(ABI::Windows::Graphics::Capture::IGraphicsCaptureItem),
                reinterpret_cast<void **>(item.GetAddressOf())
            )) ||
            !item) {
            return false;
        }
        return captureItemOnce(item.Get(), outBgra);
    }

    static bool captureMonitorGdiFallback(const RECT &monBounds, BgraImage &outBgra) {
        int w = monBounds.right - monBounds.left;
        int h = monBounds.bottom - monBounds.top;
        if (w <= 0 || h <= 0) return false;

        HDC screenDc = GetDC(nullptr);
        if (!screenDc) return false;
        HDC memDc = CreateCompatibleDC(screenDc);
        if (!memDc) {
            ReleaseDC(nullptr, screenDc);
            return false;
        }

        BITMAPINFO bmi{};
        bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
        bmi.bmiHeader.biWidth = w;
        bmi.bmiHeader.biHeight = -h; // top-down DIB
        bmi.bmiHeader.biPlanes = 1;
        bmi.bmiHeader.biBitCount = 32;
        bmi.bmiHeader.biCompression = BI_RGB;

        void *dibBits = nullptr;
        HBITMAP hBmp = CreateDIBSection(screenDc, &bmi, DIB_RGB_COLORS, &dibBits, nullptr, 0);
        if (!hBmp || !dibBits) {
            if (hBmp) DeleteObject(hBmp);
            DeleteDC(memDc);
            ReleaseDC(nullptr, screenDc);
            return false;
        }

        HGDIOBJ oldObj = SelectObject(memDc, hBmp);
        BOOL bltOk = BitBlt(memDc, 0, 0, w, h, screenDc, monBounds.left, monBounds.top, SRCCOPY);
        SelectObject(memDc, oldObj);

        bool success = false;
        if (bltOk) {
            outBgra.width = w;
            outBgra.height = h;
            size_t totalBytes = static_cast<size_t>(w) * h * 4;
            outBgra.pixels.resize(totalBytes);
            std::memcpy(outBgra.pixels.data(), dibBits, totalBytes);
            for (size_t i = 3; i < totalBytes; i += 4) {
                outBgra.pixels[i] = 255;
            }
            success = true;
        }

        DeleteObject(hBmp);
        DeleteDC(memDc);
        ReleaseDC(nullptr, screenDc);
        return success;
    }

  private:
    static void closeWinrtObject(IUnknown *obj) {
        if (!obj) return;
        ComPtr<ABI::Windows::Foundation::IClosable> closable;
        if (SUCCEEDED(obj->QueryInterface(IID_PPV_ARGS(&closable))) && closable) {
            closable->Close();
        }
    }

    struct IOwGraphicsCaptureSession2 : public IInspectable {
        virtual HRESULT STDMETHODCALLTYPE get_IsCursorCaptureEnabled(boolean *value) = 0;
        virtual HRESULT STDMETHODCALLTYPE put_IsCursorCaptureEnabled(boolean value) = 0;
    };

    struct IOwGraphicsCaptureSession3 : public IInspectable {
        virtual HRESULT STDMETHODCALLTYPE get_IsBorderRequired(boolean *value) = 0;
        virtual HRESULT STDMETHODCALLTYPE put_IsBorderRequired(boolean value) = 0;
    };

    static void configureSessionPrivacy(ABI::Windows::Graphics::Capture::IGraphicsCaptureSession *session) {
        if (!session) return;
        static const GUID kIidSession2 = {
            0x2c39ae40, 0x7d2e, 0x5044, {0x80, 0x4e, 0x8b, 0x67, 0x99, 0xd4, 0xcf, 0x9e}
        };
        static const GUID kIidSession3 = {
            0xf2cdd966, 0x22ae, 0x5ea1, {0x95, 0x96, 0x3a, 0x28, 0x93, 0x44, 0xc3, 0xbe}
        };
        ComPtr<IOwGraphicsCaptureSession2> s2;
        if (SUCCEEDED(session->QueryInterface(kIidSession2, reinterpret_cast<void **>(s2.GetAddressOf()))) && s2) {
            s2->put_IsCursorCaptureEnabled(FALSE);
        }
        ComPtr<IOwGraphicsCaptureSession3> s3;
        if (SUCCEEDED(session->QueryInterface(kIidSession3, reinterpret_cast<void **>(s3.GetAddressOf()))) && s3) {
            s3->put_IsBorderRequired(FALSE);
        }
    }

    bool readbackCapturedFrame(
        ABI::Windows::Graphics::Capture::IDirect3D11CaptureFrame *frame,
        BgraImage &outBgra
    ) {
        if (!frame) return false;
        ComPtr<ABI::Windows::Graphics::DirectX::Direct3D11::IDirect3DSurface> surface;
        if (FAILED(frame->get_Surface(&surface)) || !surface) return false;

        ComPtr<Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess> dxgiAccess;
        if (FAILED(surface.As(&dxgiAccess)) || !dxgiAccess) return false;

        ComPtr<ID3D11Texture2D> srcTex;
        if (FAILED(dxgiAccess->GetInterface(IID_PPV_ARGS(&srcTex))) || !srcTex) return false;

        D3D11_TEXTURE2D_DESC desc{};
        srcTex->GetDesc(&desc);
        if (desc.Width == 0 || desc.Height == 0) return false;

        std::lock_guard<std::mutex> lock(m_d3dMutex);

        D3D11_TEXTURE2D_DESC stageDesc = desc;
        stageDesc.Usage = D3D11_USAGE_STAGING;
        stageDesc.BindFlags = 0;
        stageDesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        stageDesc.MiscFlags = 0;

        ComPtr<ID3D11Texture2D> stagingTex;
        if (FAILED(m_device->CreateTexture2D(&stageDesc, nullptr, &stagingTex)) || !stagingTex) {
            return false;
        }

        m_context->CopyResource(stagingTex.Get(), srcTex.Get());

        D3D11_MAPPED_SUBRESOURCE mapped{};
        if (FAILED(m_context->Map(stagingTex.Get(), 0, D3D11_MAP_READ, 0, &mapped)) || !mapped.pData) {
            return false;
        }

        outBgra.width = static_cast<int>(desc.Width);
        outBgra.height = static_cast<int>(desc.Height);
        size_t rowBytes = static_cast<size_t>(desc.Width) * 4;
        outBgra.pixels.resize(rowBytes * desc.Height);

        // Pitch-safe row-by-row copy honoring mapped.RowPitch
        const auto *srcBase = static_cast<const uint8_t *>(mapped.pData);
        for (UINT y = 0; y < desc.Height; ++y) {
            std::memcpy(
                outBgra.pixels.data() + static_cast<size_t>(y) * rowBytes,
                srcBase + static_cast<size_t>(y) * mapped.RowPitch,
                rowBytes
            );
        }

        m_context->Unmap(stagingTex.Get(), 0);
        return true;
    }

    std::mutex m_d3dMutex;
    bool m_initialized = false;
    ComPtr<ID3D11Device> m_device;
    ComPtr<ID3D11DeviceContext> m_context;
    ComPtr<ABI::Windows::Graphics::DirectX::Direct3D11::IDirect3DDevice> m_winrtDevice;
    ComPtr<IGraphicsCaptureItemInterop> m_itemInterop;
    ComPtr<ABI::Windows::Graphics::Capture::IDirect3D11CaptureFramePoolStatics2> m_poolStatics2;
};

// ---------------------------------------------------------------------------
// App-Scoped Target Resolution & Bottom-Up Z-Order Compositor
// ---------------------------------------------------------------------------

struct ScopedResolveResult {
    bool ok = false;
    std::string errorReason;
    VerifiedProcessHandle verifiedProc;
    std::vector<HWND> windowsBottomUp;
    std::vector<RECT> windowScreenRects;
};

ScopedResolveResult resolveScopedApplicationWindows(const std::string &queryUtf8) {
    ScopedResolveResult res;
    std::wstring needle = toLowerWide(stripZeroWidthFormatWide(utf8ToWide(queryUtf8)));
    if (needle.empty()) {
        res.errorReason = "scoped_app_not_running";
        return res;
    }

    struct EnumEntry {
        HWND outerHwnd;
        DWORD effectivePid;
        DWORD hostPid;
        std::wstring titleLower;
        std::wstring exeLower;
    };
    std::vector<EnumEntry> topToBottom;

    EnumWindows(
        [](HWND hwnd, LPARAM lParam) -> BOOL {
            if (!isWindowUncloakedVisible(hwnd)) return TRUE;
            RECT rc = getWindowPhysicalBounds(hwnd);
            if (rc.right - rc.left < 24 || rc.bottom - rc.top < 24) return TRUE;

            DWORD hostPid = 0;
            GetWindowThreadProcessId(hwnd, &hostPid);
            if (hostPid == 0 || hostPid == GetCurrentProcessId()) return TRUE;

            DWORD effectivePid = hostPid;
            unwrapVerifiedStoreCoreWindow(hwnd, effectivePid);

            std::wstring exeBase = toLowerWide(queryProcessBasename(effectivePid));
            std::wstring title = toLowerWide(getWindowTitle(hwnd));
            if (exeBase.empty() && title.empty()) return TRUE;

            auto *vec = reinterpret_cast<std::vector<EnumEntry> *>(lParam);
            vec->push_back(EnumEntry{hwnd, effectivePid, hostPid, std::move(title), std::move(exeBase)});
            return TRUE;
        },
        reinterpret_cast<LPARAM>(&topToBottom)
    );

    DWORD matchedPid = 0;
    DWORD matchedHostPid = 0;
    for (const EnumEntry &e : topToBottom) {
        std::wstring exeStem = e.exeLower;
        if (exeStem.size() > 4 && exeStem.substr(exeStem.size() - 4) == L".exe") {
            exeStem.resize(exeStem.size() - 4);
        }
        if (exeStem == needle || e.exeLower == needle || exeStem.find(needle) != std::wstring::npos ||
            (!e.titleLower.empty() && e.titleLower.find(needle) != std::wstring::npos)) {
            matchedPid = e.effectivePid;
            matchedHostPid = e.hostPid;
            break;
        }
    }

    if (matchedPid == 0) {
        res.errorReason = "scoped_app_not_running";
        return res;
    }

    std::wstring matchedExeLower = toLowerWide(queryProcessBasename(matchedPid));
    std::wstring hostExeLower = toLowerWide(queryProcessBasename(matchedHostPid));
    if (isSharedHostExecutable(matchedExeLower) ||
        (matchedHostPid != matchedPid && hostExeLower != L"applicationframehost.exe" &&
         isSharedHostExecutable(hostExeLower))) {
        res.errorReason = "shared_host_process_refused";
        return res;
    }

    if (!openVerifiedAliveProcess(matchedPid, res.verifiedProc)) {
        res.errorReason = "scoped_app_not_running";
        return res;
    }

    // Collect all visible uncloaked windows of matchedPid in bottom-up Z-order
    for (auto it = topToBottom.rbegin(); it != topToBottom.rend(); ++it) {
        if (it->effectivePid == matchedPid) {
            res.windowsBottomUp.push_back(it->outerHwnd);
            res.windowScreenRects.push_back(getWindowPhysicalBounds(it->outerHwnd));
        }
    }

    if (res.windowsBottomUp.empty()) {
        res.errorReason = "scoped_app_no_visible_windows";
        return res;
    }

    res.ok = true;
    return res;
}

bool compositeScopedWindowsOntoBlack(
    D3dWgcEngine &engine,
    const ScopedResolveResult &scoped,
    const RECT &monBounds,
    BgraImage &outComposite,
    std::string &errorReasonOut
) {
    if (!engine.isWgcAvailable()) {
        // Never fall back to full-display GDI BitBlt in app-scoped privacy mode
        errorReasonOut = "wgc_unavailable_for_scoped_app";
        return false;
    }

    int monW = monBounds.right - monBounds.left;
    int monH = monBounds.bottom - monBounds.top;
    if (monW <= 0 || monH <= 0) {
        errorReasonOut = "invalid_monitor_bounds";
        return false;
    }

    outComposite.width = monW;
    outComposite.height = monH;
    outComposite.pixels.assign(static_cast<size_t>(monW) * monH * 4, 0);
    for (size_t i = 3; i < outComposite.pixels.size(); i += 4) {
        outComposite.pixels[i] = 255;
    }

    bool anyCaptured = false;
    for (size_t idx = 0; idx < scoped.windowsBottomUp.size(); ++idx) {
        HWND hwnd = scoped.windowsBottomUp[idx];
        RECT winRc = scoped.windowScreenRects[idx];
        BgraImage winImg;
        if (!engine.captureWindowWgc(hwnd, winImg) || winImg.width <= 0 || winImg.height <= 0) {
            continue;
        }
        int dstX0 = winRc.left - monBounds.left;
        int dstY0 = winRc.top - monBounds.top;
        bool wrotePixel = false;
        for (int wy = 0; wy < winImg.height; ++wy) {
            int dy = dstY0 + wy;
            if (dy < 0 || dy >= monH) continue;
            const uint8_t *srcRow = winImg.pixels.data() + static_cast<size_t>(wy) * winImg.width * 4;
            uint8_t *dstRow = outComposite.pixels.data() + static_cast<size_t>(dy) * monW * 4;
            for (int wx = 0; wx < winImg.width; ++wx) {
                int dx = dstX0 + wx;
                if (dx < 0 || dx >= monW) continue;
                std::memcpy(dstRow + dx * 4, srcRow + wx * 4, 4);
                dstRow[dx * 4 + 3] = 255;
                wrotePixel = true;
            }
        }
        if (wrotePixel) {
            anyCaptured = true;
        }
    }

    if (!anyCaptured) {
        errorReasonOut = "scoped_window_capture_failed";
        return false;
    }
    return true;
}

// ---------------------------------------------------------------------------
// JSON Serialization Helpers for Frame & Element Envelopes
// ---------------------------------------------------------------------------

std::string serializeElementsArrayJson(
    const std::vector<CollectedUiaElement> &elements,
    const RECT &monBounds,
    int frameW,
    int frameH
) {
    int monW = std::max<int>(1, monBounds.right - monBounds.left);
    int monH = std::max<int>(1, monBounds.bottom - monBounds.top);
    double scaleX = static_cast<double>(frameW) / static_cast<double>(monW);
    double scaleY = static_cast<double>(frameH) / static_cast<double>(monH);

    std::ostringstream oss;
    oss << '[';
    for (size_t i = 0; i < elements.size(); ++i) {
        if (i > 0) oss << ',';
        const auto &el = elements[i];
        int sw = el.screenRect.right - el.screenRect.left;
        int sh = el.screenRect.bottom - el.screenRect.top;
        RECT clippedEl{};
        const RECT &projRc = IntersectRect(&clippedEl, &el.screenRect, &monBounds) ? clippedEl : el.screenRect;
        int cw = projRc.right - projRc.left;
        int ch = projRc.bottom - projRc.top;
        int fx = std::clamp(
            static_cast<int>(std::lround((projRc.left - monBounds.left) * scaleX)),
            0,
            std::max(0, frameW - 1)
        );
        int fy = std::clamp(
            static_cast<int>(std::lround((projRc.top - monBounds.top) * scaleY)),
            0,
            std::max(0, frameH - 1)
        );
        int fw = std::max(1, static_cast<int>(std::lround(cw * scaleX)));
        int fh = std::max(1, static_cast<int>(std::lround(ch * scaleY)));

        oss << "{\"id\":" << el.id
            << ",\"role\":\"" << jsonEscape(el.role) << '"'
            << ",\"subrole\":\"" << jsonEscape(el.subrole) << '"'
            << ",\"name\":\"" << jsonEscape(el.name) << '"'
            << ",\"description\":\"" << jsonEscape(el.description) << '"'
            << ",\"placeholder\":\"" << jsonEscape(el.placeholder) << '"'
            << ",\"value\":\"" << jsonEscape(el.value) << '"'
            << ",\"containerName\":\"" << jsonEscape(el.container) << '"'
            << ",\"layer\":\"" << jsonEscape(el.layer) << '"'
            << ",\"enabled\":" << (el.enabled ? "true" : "false")
            << ",\"focused\":" << (el.focused ? "true" : "false")
            << ",\"bounds\":{\"x\":" << fx << ",\"y\":" << fy << ",\"width\":" << fw << ",\"height\":" << fh << '}'
            << ",\"screenBounds\":{\"x\":" << el.screenRect.left << ",\"y\":" << el.screenRect.top
            << ",\"width\":" << sw << ",\"height\":" << sh << "}}";
    }
    oss << ']';
    return oss.str();
}

std::string serializePixelRectsJson(const std::vector<PixelRect> &rects) {
    std::ostringstream oss;
    oss << '[';
    for (size_t i = 0; i < rects.size(); ++i) {
        if (i > 0) oss << ',';
        oss << "{\"x\":" << rects[i].x << ",\"y\":" << rects[i].y
            << ",\"width\":" << rects[i].width << ",\"height\":" << rects[i].height << '}';
    }
    oss << ']';
    return oss.str();
}

std::string serializeIntArrayJson(const std::vector<int> &vals) {
    std::ostringstream oss;
    oss << '[';
    for (size_t i = 0; i < vals.size(); ++i) {
        if (i > 0) oss << ',';
        oss << vals[i];
    }
    oss << ']';
    return oss.str();
}

// ---------------------------------------------------------------------------
// Persistent Windows Desktop Agent Daemon
// ---------------------------------------------------------------------------

class WinDesktopAgentDaemon {
  public:
    explicit WinDesktopAgentDaemon(DWORD parentPid) : m_parentPid(parentPid) {
        CoCreateInstance(__uuidof(CUIAutomation), nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&m_uia));
        CoCreateInstance(
            CLSID_WICImagingFactory,
            nullptr,
            CLSCTX_INPROC_SERVER,
            IID_PPV_ARGS(&m_wicFactory)
        );
        m_wgc.initialize();

        if (m_parentPid != 0) {
            m_parentHandle = OpenProcess(SYNCHRONIZE, FALSE, m_parentPid);
        }
    }

    ~WinDesktopAgentDaemon() {
        shutdown();
        if (m_parentHandle) {
            CloseHandle(m_parentHandle);
            m_parentHandle = nullptr;
        }
    }

    void startLoops() {
        m_workerThread = std::thread([this] { runCaptureLoop(); });
    }

    void shutdown() {
        bool expected = false;
        if (!m_stopping.compare_exchange_strong(expected, true)) {
            return;
        }
        m_loopCv.notify_all();
        if (m_workerThread.joinable()) {
            m_workerThread.join();
        }
    }

    void handleConfigure(const std::string &json, const std::string &reqId) {
        {
            std::lock_guard<std::mutex> lock(m_stateMutex);
            double fpsVal = 0;
            if (extractJsonNumber(json, "fps", fpsVal)) {
                if (fpsVal <= 0.0) {
                    m_fps = 0.0;
                    m_streamingEnabled = false;
                } else {
                    m_fps = std::clamp(fpsVal, 0.25, 8.0);
                    m_streamingEnabled = true;
                }
            } else if (m_fps > 0.0) {
                m_streamingEnabled = true;
            }
            double edgeVal = 0;
            if (extractJsonNumber(json, "maxEdge", edgeVal)) {
                m_maxEdge = std::clamp(static_cast<int>(edgeVal), 320, 2560);
            }
            bool incEl = true;
            if (extractJsonBool(json, "includeElements", incEl)) {
                m_includeElements = incEl;
            }
            std::string scopeStr;
            bool scopeNull = false;
            if (extractJsonString(json, "scopedApp", scopeStr, scopeNull)) {
                std::string nextScope = scopeNull ? "" : scopeStr;
                if (nextScope != m_scopedApp) {
                    m_scopedApp = nextScope;
                    m_pinnedScopedPid = 0;
                    m_pinnedScopedStartKey.clear();
                    m_previousLuma.clear();
                }
            }
        }
        m_loopCv.notify_all();

        if (!reqId.empty()) {
            std::lock_guard<std::mutex> lock(m_stateMutex);
            std::ostringstream oss;
            oss << "{\"ok\":true,\"reqId\":\"" << jsonEscape(reqId) << "\",\"fps\":" << m_fps
                << ",\"maxEdge\":" << m_maxEdge << ",\"scopedApp\":";
            if (m_scopedApp.empty()) {
                oss << "null}";
            } else {
                oss << '"' << jsonEscape(m_scopedApp) << "\"}";
            }
            writeRawJsonLine(oss.str());
        }
    }

    void handleSnapshot(const std::string &json, const std::string &reqId) {
        {
            std::lock_guard<std::mutex> lock(m_stateMutex);
            if (m_stopping.load(std::memory_order_acquire)) return;
            m_captureReqQueue.push_back(CaptureRequest{false, json, reqId});
        }
        m_loopCv.notify_all();
    }

    void handleCollectElements(const std::string &reqId) {
        {
            std::lock_guard<std::mutex> lock(m_stateMutex);
            if (m_stopping.load(std::memory_order_acquire)) return;
            m_captureReqQueue.push_back(CaptureRequest{true, "", reqId});
        }
        m_loopCv.notify_all();
    }

  private:
    struct CaptureRequest {
        bool elementsOnly = false;
        std::string json;
        std::string reqId;
    };

    void executeSnapshotOnWorker(const std::string &json, const std::string &reqId) {
        std::lock_guard<std::mutex> opLock(m_captureOpMutex);
        int maxEdge = 1280;
        bool includeElements = true;
        std::string scopedApp;
        {
            std::lock_guard<std::mutex> lock(m_stateMutex);
            maxEdge = m_maxEdge;
            includeElements = m_includeElements;
            scopedApp = m_scopedApp;
        }
        double overrideEdge = 0;
        if (extractJsonNumber(json, "maxEdge", overrideEdge)) {
            maxEdge = std::clamp(static_cast<int>(overrideEdge), 320, 2560);
        }
        bool overrideInc = true;
        if (extractJsonBool(json, "includeElements", overrideInc)) {
            includeElements = overrideInc;
        }
        std::string overrideScope;
        bool scopeNull = false;
        if (extractJsonString(json, "scopedApp", overrideScope, scopeNull)) {
            scopedApp = scopeNull ? "" : overrideScope;
        }

        CaptureOutcome outcome = captureSingleObservation(scopedApp, maxEdge, includeElements, true);
        if (!outcome.holdReason.empty()) {
            writeRawJsonLine(
                "{\"ok\":false,\"reqId\":\"" + jsonEscape(reqId) +
                "\",\"held\":true,\"reason\":\"" + jsonEscape(outcome.holdReason) + "\"}"
            );
            return;
        }
        if (!outcome.ok) {
            writeRawJsonLine(
                "{\"ok\":false,\"reqId\":\"" + jsonEscape(reqId) +
                "\",\"reason\":\"" + jsonEscape(outcome.errorReason) + "\"}"
            );
            return;
        }
        writeRawJsonLine(
            "{\"ok\":true,\"reqId\":\"" + jsonEscape(reqId) + "\",\"frame\":" + outcome.frameJson + "}"
        );
    }

    void executeCollectElementsOnWorker(const std::string &reqId) {
        std::lock_guard<std::mutex> opLock(m_captureOpMutex);
        std::string scopedApp;
        int maxEdge = 1280;
        {
            std::lock_guard<std::mutex> lock(m_stateMutex);
            scopedApp = m_scopedApp;
            maxEdge = m_maxEdge;
        }

        DWORD scopedPid = 0;
        HWND monitorRefHwnd = GetForegroundWindow();
        if (scopedApp.empty() && monitorRefHwnd) {
            DWORD refPid = 0;
            unwrapVerifiedStoreCoreWindow(monitorRefHwnd, refPid);
            if (isOwnOpenWhisprProcessWin(refPid, m_parentPid)) {
                HWND behind = findTopmostNonOwnWindow(m_parentPid);
                if (behind) monitorRefHwnd = behind;
            }
        }
        if (!scopedApp.empty()) {
            ScopedResolveResult resolved = resolveScopedApplicationWindows(scopedApp);
            if (!resolved.ok) {
                writeRawJsonLine(
                    "{\"ok\":false,\"reqId\":\"" + jsonEscape(reqId) +
                    "\",\"reason\":\"" + jsonEscape(resolved.errorReason) + "\"}"
                );
                return;
            }
            scopedPid = resolved.verifiedProc.pid;
            if (!resolved.windowsBottomUp.empty()) {
                monitorRefHwnd = resolved.windowsBottomUp.back();
            }
        }

        HMONITOR hMon = MonitorFromWindow(monitorRefHwnd, MONITOR_DEFAULTTOPRIMARY);
        MONITORINFO mi{};
        mi.cbSize = sizeof(mi);
        RECT monBounds{0, 0, 1920, 1080};
        if (GetMonitorInfoW(hMon, &mi)) {
            monBounds = mi.rcMonitor;
        }

        UiaSnapshotResult snap = collectUiaSnapshot(m_uia.Get(), scopedPid, true, m_parentPid);
        if (!snap.holdReason.empty()) {
            writeRawJsonLine(
                "{\"ok\":false,\"reqId\":\"" + jsonEscape(reqId) +
                "\",\"held\":true,\"reason\":\"" + jsonEscape(snap.holdReason) + "\"}"
            );
            return;
        }

        uint64_t elIdx = ++m_elementCounter;
        int monW = std::max<int>(1, monBounds.right - monBounds.left);
        int monH = std::max<int>(1, monBounds.bottom - monBounds.top);
        int longest = std::max(monW, monH);
        double scale = (maxEdge > 0 && longest > maxEdge)
            ? static_cast<double>(maxEdge) / static_cast<double>(longest)
            : 1.0;
        int frameW = std::max(2, static_cast<int>(std::lround(monW * scale)));
        int frameH = std::max(2, static_cast<int>(std::lround(monH * scale)));
        std::ostringstream oss;
        oss << "{\"ok\":true,\"reqId\":\"" << jsonEscape(reqId)
            << "\",\"snapshotId\":\"e" << elIdx << '"'
            << ",\"capturedAt\":" << epochMillisNow()
            << ",\"frontmostPid\":" << snap.frontmostPid
            << ",\"frontmostApp\":\"" << jsonEscape(snap.frontmostApp) << '"'
            << ",\"frontmostBundleId\":\"" << jsonEscape(snap.frontmostExe) << '"'
            << ",\"windowTitle\":\"" << jsonEscape(snap.windowTitle) << '"';
        if (snap.focusedElementId > 0) {
            oss << ",\"focusedElementId\":" << snap.focusedElementId;
        }
        oss << ",\"elements\":" << serializeElementsArrayJson(snap.elements, monBounds, frameW, frameH)
            << '}';
        writeRawJsonLine(oss.str());
    }

    struct CaptureOutcome {
        bool ok = false;
        bool unchanged = false;
        std::string holdReason;
        std::string errorReason;
        std::string frameJson;
    };

    void runCaptureLoop() {
        HRESULT coHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        while (!m_stopping.load(std::memory_order_acquire)) {
            if (m_parentHandle && WaitForSingleObject(m_parentHandle, 0) == WAIT_OBJECT_0) {
                ExitProcess(0);
            }

            for (;;) {
                CaptureRequest pendingReq;
                bool hasReq = false;
                {
                    std::lock_guard<std::mutex> lock(m_stateMutex);
                    if (m_stopping.load(std::memory_order_acquire)) break;
                    if (!m_captureReqQueue.empty()) {
                        pendingReq = std::move(m_captureReqQueue.front());
                        m_captureReqQueue.pop_front();
                        hasReq = true;
                    }
                }
                if (!hasReq) break;
                if (pendingReq.elementsOnly) {
                    executeCollectElementsOnWorker(pendingReq.reqId);
                } else {
                    executeSnapshotOnWorker(pendingReq.json, pendingReq.reqId);
                }
            }
            if (m_stopping.load(std::memory_order_acquire)) break;

            double fps = 2.0;
            int maxEdge = 1280;
            bool includeElements = true;
            bool enabled = false;
            std::string scopedApp;
            {
                std::lock_guard<std::mutex> lock(m_stateMutex);
                fps = m_fps;
                maxEdge = m_maxEdge;
                includeElements = m_includeElements;
                enabled = m_streamingEnabled;
                scopedApp = m_scopedApp;
            }

            if (enabled) {
                std::lock_guard<std::mutex> opLock(m_captureOpMutex);
                CaptureOutcome out = captureSingleObservation(scopedApp, maxEdge, includeElements, false);
                if (!out.holdReason.empty()) {
                    writeRawJsonLine("{\"type\":\"frames_held\",\"reason\":\"" + jsonEscape(out.holdReason) + "\"}");
                } else if (out.ok && !out.unchanged && !out.frameJson.empty()) {
                    writeRawJsonLine(out.frameJson);
                }
            }

            int sleepMs = std::max(125, static_cast<int>(std::lround(1000.0 / std::max(0.25, fps))));
            std::unique_lock<std::mutex> lock(m_stateMutex);
            m_loopCv.wait_for(lock, std::chrono::milliseconds(sleepMs), [this] {
                return m_stopping.load(std::memory_order_acquire) || !m_captureReqQueue.empty();
            });
        }
        if (SUCCEEDED(coHr)) {
            CoUninitialize();
        }
    }

    CaptureOutcome captureSingleObservation(
        const std::string &scopedApp,
        int maxEdge,
        bool includeElements,
        bool forceEmitEvenIfUnchanged
    ) {
        CaptureOutcome out;
        if (!isInteractiveDesktopSession()) {
            out.holdReason = "session_0_unsupported";
            return out;
        }
        if (!isInputDesktopAccessible()) {
            out.holdReason = "secure_desktop";
            return out;
        }

        BgraImage rawBgra;
        DWORD scopedPid = 0;
        std::string scopedStartKey;
        std::vector<RECT> allowedScreenRects;
        ScopedResolveResult scopedResolved;
        HWND monitorRefHwnd = GetForegroundWindow();
        if (scopedApp.empty() && monitorRefHwnd) {
            DWORD refPid = 0;
            unwrapVerifiedStoreCoreWindow(monitorRefHwnd, refPid);
            if (isOwnOpenWhisprProcessWin(refPid, m_parentPid)) {
                HWND behind = findTopmostNonOwnWindow(m_parentPid);
                if (behind) monitorRefHwnd = behind;
            }
        }

        if (!scopedApp.empty()) {
            scopedResolved = resolveScopedApplicationWindows(scopedApp);
            if (!scopedResolved.ok) {
                out.errorReason = scopedResolved.errorReason;
                return out;
            }
            scopedPid = scopedResolved.verifiedProc.pid;
            scopedStartKey = scopedResolved.verifiedProc.creationKey;
            allowedScreenRects = scopedResolved.windowScreenRects;
            if (!scopedResolved.windowsBottomUp.empty()) {
                monitorRefHwnd = scopedResolved.windowsBottomUp.back();
            }
        }

        HMONITOR hMon = MonitorFromWindow(monitorRefHwnd, MONITOR_DEFAULTTOPRIMARY);
        MONITORINFO mi{};
        mi.cbSize = sizeof(mi);
        if (!hMon || !GetMonitorInfoW(hMon, &mi)) {
            out.errorReason = "monitor_unavailable";
            return out;
        }
        RECT monBounds = mi.rcMonitor;

        if (!scopedApp.empty()) {
            {
                std::lock_guard<std::mutex> lock(m_stateMutex);
                if (m_pinnedScopedPid != 0 && m_pinnedScopedPid == scopedPid &&
                    !m_pinnedScopedStartKey.empty() && m_pinnedScopedStartKey != scopedStartKey) {
                    out.holdReason = "scoped_pid_reused";
                    return out;
                }
                m_pinnedScopedPid = scopedPid;
                m_pinnedScopedStartKey = scopedStartKey;
            }

            if (!compositeScopedWindowsOntoBlack(m_wgc, scopedResolved, monBounds, rawBgra, out.errorReason)) {
                return out;
            }

            // Post-capture TOCTOU process identity verification before emitting pixels
            if (!verifyProcessUnchanged(scopedResolved.verifiedProc)) {
                out.holdReason = "scoped_pid_reused";
                return out;
            }
        } else {
            if (!m_wgc.captureMonitorWgc(hMon, rawBgra)) {
                // Full-display-only VM fallback via GDI BitBlt
                if (!D3dWgcEngine::captureMonitorGdiFallback(monBounds, rawBgra)) {
                    out.errorReason = "capture_failed";
                    return out;
                }
            }
        }

        UiaSnapshotResult uiaSnap = collectUiaSnapshot(m_uia.Get(), scopedPid, includeElements, m_parentPid);
        if (!uiaSnap.holdReason.empty()) {
            out.holdReason = uiaSnap.holdReason;
            return out;
        }

        if (!scopedApp.empty() && !verifyProcessUnchanged(scopedResolved.verifiedProc)) {
            out.holdReason = "scoped_pid_reused";
            return out;
        }

        EncodedFrameData encoded;
        if (!processAndEncodeBgraFrame(
                m_wicFactory.Get(),
                rawBgra,
                maxEdge,
                uiaSnap.passwordScreenRects,
                monBounds,
                encoded
            )) {
            out.errorReason = "encode_failed";
            return out;
        }

        std::vector<int> changedTiles;
        {
            std::lock_guard<std::mutex> lock(m_stateMutex);
            changedTiles = computeChangedTiles(m_previousLuma, encoded.lumaSamples);
            if (!forceEmitEvenIfUnchanged && !m_previousLuma.empty() && changedTiles.empty()) {
                out.ok = true;
                out.unchanged = true;
                return out;
            }
            m_previousLuma = encoded.lumaSamples;
        }

        uint64_t fIdx = ++m_frameCounter;
        uint64_t eIdx = ++m_elementCounter;
        int64_t nowMs = epochMillisNow();

        UINT dpiX = 96, dpiY = 96;
        double scaleFactor = 1.0;
        if (SUCCEEDED(GetDpiForMonitor(hMon, MDT_EFFECTIVE_DPI, &dpiX, &dpiY)) && dpiX > 0) {
            scaleFactor = static_cast<double>(dpiX) / 96.0;
        }

        int monW = std::max<int>(1, monBounds.right - monBounds.left);
        int monH = std::max<int>(1, monBounds.bottom - monBounds.top);
        {
            std::lock_guard<std::mutex> lock(m_stateMutex);
            m_latestMonitorBounds = monBounds;
            m_hasLatestMonitorBounds = true;
        }

        std::vector<PixelRect> allowedFrameRects;
        if (!scopedApp.empty()) {
            double sx = static_cast<double>(encoded.width) / static_cast<double>(monW);
            double sy = static_cast<double>(encoded.height) / static_cast<double>(monH);
            for (const RECT &sr : allowedScreenRects) {
                RECT clipped{};
                if (!IntersectRect(&clipped, &sr, &monBounds)) continue;
                int x0 = static_cast<int>(std::floor((clipped.left - monBounds.left) * sx));
                int y0 = static_cast<int>(std::floor((clipped.top - monBounds.top) * sy));
                int x1 = static_cast<int>(std::ceil((clipped.right - monBounds.left) * sx));
                int y1 = static_cast<int>(std::ceil((clipped.bottom - monBounds.top) * sy));
                allowedFrameRects.push_back(PixelRect{x0, y0, std::max(0, x1 - x0), std::max(0, y1 - y0)});
            }
        }

        std::ostringstream oss;
        oss << "{\"type\":\"frame\""
            << ",\"frameId\":\"f" << fIdx << '"'
            << ",\"elementSnapshotId\":\"e" << eIdx << '"'
            << ",\"capturedAt\":" << nowMs
            << ",\"width\":" << encoded.width
            << ",\"height\":" << encoded.height
            << ",\"displayId\":null"
            << ",\"monitorBounds\":{\"x\":" << monBounds.left << ",\"y\":" << monBounds.top
            << ",\"width\":" << monW << ",\"height\":" << monH << '}'
            << ",\"scaleFactor\":" << scaleFactor
            << ",\"jpegBase64\":\"" << encoded.jpegBase64 << '"'
            << ",\"maskedRects\":" << serializePixelRectsJson(encoded.appliedMasks)
            << ",\"changedTiles\":" << serializeIntArrayJson(changedTiles)
            << ",\"lumaGrid\":{\"cols\":" << LUMA_COLS << ",\"rows\":" << LUMA_ROWS
            << ",\"samples\":" << serializeIntArrayJson(encoded.lumaSamples) << '}'
            << ",\"elements\":"
            << serializeElementsArrayJson(uiaSnap.elements, monBounds, encoded.width, encoded.height);

        if (uiaSnap.frontmostPid != 0) {
            oss << ",\"frontmostPid\":" << uiaSnap.frontmostPid;
        }
        if (!uiaSnap.frontmostApp.empty()) {
            oss << ",\"frontmostApp\":\"" << jsonEscape(uiaSnap.frontmostApp) << '"';
        }
        if (!uiaSnap.frontmostExe.empty()) {
            oss << ",\"frontmostBundleId\":\"" << jsonEscape(uiaSnap.frontmostExe) << '"';
        }
        if (!uiaSnap.windowTitle.empty()) {
            oss << ",\"windowTitle\":\"" << jsonEscape(uiaSnap.windowTitle) << '"';
        }
        if (uiaSnap.focusedElementId > 0) {
            oss << ",\"focusedElementId\":" << uiaSnap.focusedElementId;
        }
        if (!scopedApp.empty()) {
            oss << ",\"scopedApp\":\"" << jsonEscape(scopedApp) << '"'
                << ",\"scopedPid\":" << scopedPid
                << ",\"scopedProcessStart\":\"" << jsonEscape(scopedStartKey) << '"'
                << ",\"allowedRects\":" << serializePixelRectsJson(allowedFrameRects);
        }
        oss << '}';

        out.ok = true;
        out.frameJson = oss.str();
        return out;
    }

    DWORD m_parentPid = 0;
    HANDLE m_parentHandle = nullptr;
    ComPtr<IUIAutomation> m_uia;
    ComPtr<IWICImagingFactory> m_wicFactory;
    D3dWgcEngine m_wgc;

    std::mutex m_stateMutex;
    std::mutex m_captureOpMutex;
    std::condition_variable m_loopCv;
    std::deque<CaptureRequest> m_captureReqQueue;
    std::thread m_workerThread;
    std::atomic<bool> m_stopping{false};

    bool m_streamingEnabled = false;
    double m_fps = 2.0;
    int m_maxEdge = 1280;
    bool m_includeElements = true;
    std::string m_scopedApp;
    DWORD m_pinnedScopedPid = 0;
    std::string m_pinnedScopedStartKey;
    RECT m_latestMonitorBounds{0, 0, 1920, 1080};
    bool m_hasLatestMonitorBounds = false;
    std::vector<int> m_previousLuma;
    std::atomic<uint64_t> m_frameCounter{0};
    std::atomic<uint64_t> m_elementCounter{0};
};

// ---------------------------------------------------------------------------
// Deterministic CI Self-Test (--selftest)
// ---------------------------------------------------------------------------

int runSelfTest() {
    int passed = 0;

    // 1. Unicode zero-width / bidi format-character stripping
    std::wstring spoofed = L"Approve\u200B \u202EPayment\uFEFF\u00AD";
    if (wideToUtf8(stripZeroWidthFormatWide(spoofed)) != "Approve Payment") {
        writeRawJsonLine("{\"ok\":false,\"failedTest\":\"format_char_strip\"}");
        return 1;
    }
    ++passed;

    // 2. TOCTOU process creation-time verification
    VerifiedProcessHandle selfProc;
    if (!openVerifiedAliveProcess(GetCurrentProcessId(), selfProc) ||
        selfProc.creationKey.empty() ||
        !verifyProcessUnchanged(selfProc) ||
        !processCreationTimeKey(0).empty()) {
        writeRawJsonLine("{\"ok\":false,\"failedTest\":\"process_identity_toctou\"}");
        return 1;
    }
    ++passed;

    // 3. Pre-JPEG solid-black password masking + WIC JPEG round-trip decode pixel check
    ComPtr<IWICImagingFactory> wic;
    if (FAILED(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&wic))) ||
        !wic) {
        writeRawJsonLine("{\"ok\":false,\"failedTest\":\"wic_factory_init\"}");
        return 1;
    }

    BgraImage synthetic;
    synthetic.width = 320;
    synthetic.height = 200;
    synthetic.pixels.resize(static_cast<size_t>(synthetic.width) * synthetic.height * 4);
    for (size_t i = 0; i < synthetic.pixels.size(); i += 4) {
        synthetic.pixels[i + 0] = 230; // B
        synthetic.pixels[i + 1] = 220; // G
        synthetic.pixels[i + 2] = 215; // R
        synthetic.pixels[i + 3] = 255; // A
    }

    RECT monBounds{0, 0, 320, 200};
    std::vector<PixelRect> pwdRects = {PixelRect{0, 0, 160, 100}};
    EncodedFrameData encoded;
    if (!processAndEncodeBgraFrame(wic.Get(), synthetic, 320, pwdRects, monBounds, encoded) ||
        encoded.lumaSamples.size() != static_cast<size_t>(LUMA_COLS * LUMA_ROWS)) {
        writeRawJsonLine("{\"ok\":false,\"failedTest\":\"frame_encode\"}");
        return 1;
    }

    int maskedSample = encoded.lumaSamples[1 * LUMA_COLS + 2];
    int unmaskedSample = encoded.lumaSamples[8 * LUMA_COLS + 12];
    if (maskedSample != 0 || unmaskedSample <= 180) {
        writeRawJsonLine("{\"ok\":false,\"failedTest\":\"password_mask_luma\"}");
        return 1;
    }

    // Round-trip decode JPEG via WIC to confirm decoded JPEG pixels inside password rect remain black
    std::vector<uint8_t> rawJpeg;
    BgraImage maskedCopy = synthetic;
    applySolidBlackPasswordMasks(maskedCopy, pwdRects);
    if (!encodeWicJpegBytes(wic.Get(), maskedCopy, rawJpeg) || rawJpeg.empty()) {
        writeRawJsonLine("{\"ok\":false,\"failedTest\":\"wic_jpeg_bytes\"}");
        return 1;
    }
    ComPtr<IWICStream> readStream;
    ComPtr<IWICBitmapDecoder> decoder;
    ComPtr<IWICBitmapFrameDecode> frameDecode;
    ComPtr<IWICBitmapSource> decodedBgra;
    if (FAILED(wic->CreateStream(&readStream)) ||
        FAILED(readStream->InitializeFromMemory(rawJpeg.data(), static_cast<DWORD>(rawJpeg.size()))) ||
        FAILED(wic->CreateDecoderFromStream(readStream.Get(), nullptr, WICDecodeMetadataCacheOnDemand, &decoder)) ||
        FAILED(decoder->GetFrame(0, &frameDecode)) ||
        FAILED(WICConvertBitmapSource(GUID_WICPixelFormat32bppBGRA, frameDecode.Get(), &decodedBgra))) {
        writeRawJsonLine("{\"ok\":false,\"failedTest\":\"wic_jpeg_decode\"}");
        return 1;
    }
    std::vector<uint8_t> decodedPixels(320 * 200 * 4, 255);
    if (FAILED(decodedBgra->CopyPixels(nullptr, 320 * 4, static_cast<UINT>(decodedPixels.size()), decodedPixels.data()))) {
        writeRawJsonLine("{\"ok\":false,\"failedTest\":\"wic_copy_pixels\"}");
        return 1;
    }
    const uint8_t *centerSecretPx = decodedPixels.data() + (40 * 320 + 60) * 4;
    int decodedSecretLuma = (77 * centerSecretPx[2] + 150 * centerSecretPx[1] + 29 * centerSecretPx[0]) >> 8;
    if (decodedSecretLuma > 3) {
        writeRawJsonLine("{\"ok\":false,\"failedTest\":\"wic_jpeg_dct_bleed\"}");
        return 1;
    }
    ++passed;

    // 4. Luma diff gate invariance & tile pinpointing
    if (!computeChangedTiles(encoded.lumaSamples, encoded.lumaSamples).empty()) {
        writeRawJsonLine("{\"ok\":false,\"failedTest\":\"luma_diff_identical\"}");
        return 1;
    }
    std::vector<int> mutatedLuma = encoded.lumaSamples;
    mutatedLuma[0] = 200;
    std::vector<int> changed = computeChangedTiles(encoded.lumaSamples, mutatedLuma);
    if (changed.size() != 1 || changed[0] != 0) {
        writeRawJsonLine("{\"ok\":false,\"failedTest\":\"luma_diff_tile0\"}");
        return 1;
    }
    ++passed;

    // 5. UIA COM initialization & safe cache request (IsPassword cached, ValuePattern.Value excluded,
    //    and uncached IsPassword defaults fail-closed to true)
    ComPtr<IUIAutomation> uia;
    if (FAILED(CoCreateInstance(__uuidof(CUIAutomation), nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&uia))) ||
        !uia) {
        writeRawJsonLine("{\"ok\":false,\"failedTest\":\"uia_com_init\"}");
        return 1;
    }
    ComPtr<IUIAutomationCacheRequest> cacheReq = buildSafeUiaCacheRequest(uia.Get(), TreeScope_Element);
    ComPtr<IUIAutomationElement> cachedRoot;
    if (!cacheReq || FAILED(uia->GetRootElementBuildCache(cacheReq.Get(), &cachedRoot)) || !cachedRoot) {
        writeRawJsonLine("{\"ok\":false,\"failedTest\":\"uia_root_build_cache\"}");
        return 1;
    }
    BOOL rootIsPassword = TRUE;
    VARIANT cachedValueVar;
    VariantInit(&cachedValueVar);
    HRESULT pwdHr = cachedRoot->get_CachedIsPassword(&rootIsPassword);
    HRESULT valHr = cachedRoot->GetCachedPropertyValue(UIA_ValueValuePropertyId, &cachedValueVar);
    VariantClear(&cachedValueVar);
    if (FAILED(pwdHr) || rootIsPassword != FALSE || SUCCEEDED(valHr)) {
        writeRawJsonLine("{\"ok\":false,\"failedTest\":\"uia_safe_cache_properties\"}");
        return 1;
    }
    ComPtr<IUIAutomationElement> uncachedRoot;
    if (FAILED(uia->GetRootElement(&uncachedRoot)) ||
        !uncachedRoot ||
        !checkCachedPasswordFailClosed(uncachedRoot.Get(), "")) {
        writeRawJsonLine("{\"ok\":false,\"failedTest\":\"uia_uncached_password_fail_closed\"}");
        return 1;
    }
    ++passed;

    std::ostringstream oss;
    oss << "{\"ok\":true,\"protocol\":\"" << PROTOCOL_VERSION
        << "\",\"platform\":\"windows\",\"testsPassed\":" << passed << '}';
    writeRawJsonLine(oss.str());
    return 0;
}

} // namespace

int main(int argc, char *argv[]) {
    _setmode(_fileno(stdout), _O_BINARY);
    _setmode(_fileno(stdin), _O_BINARY);

    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);

    HRESULT roHr = RoInitialize(RO_INIT_MULTITHREADED);
    if (FAILED(roHr) && roHr != RPC_E_CHANGED_MODE) {
        CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    }

    std::string mode = (argc >= 2 && argv[1]) ? argv[1] : "--capabilities";

    if (mode == "--capabilities") {
        std::ostringstream oss;
        oss << "{\"protocol\":\"" << PROTOCOL_VERSION
            << "\",\"platform\":\"windows\",\"features\":[\"screen_capture\",\"password_mask\",\"uia_elements\",\"scoped_app\"]}";
        writeRawJsonLine(oss.str());
        return 0;
    }

    if (mode == "--selftest") {
        return runSelfTest();
    }

    if (mode == "--daemon") {
        DWORD parentPid = 0;
        for (int i = 2; i + 1 < argc; ++i) {
            if (std::strcmp(argv[i], "--parent-pid") == 0) {
                parentPid = static_cast<DWORD>(std::strtoul(argv[i + 1], nullptr, 10));
            }
        }

        WinDesktopAgentDaemon daemon(parentPid);
        daemon.startLoops();

        {
            std::ostringstream oss;
            oss << "{\"type\":\"hello\",\"protocol\":\"" << PROTOCOL_VERSION
                << "\",\"platform\":\"windows\",\"pid\":" << GetCurrentProcessId() << '}';
            writeRawJsonLine(oss.str());
        }

        std::string line;
        while (std::getline(std::cin, line)) {
            while (!line.empty() && (line.back() == '\r' || line.back() == '\n' || line.back() == ' ')) {
                line.pop_back();
            }
            if (line.empty()) continue;

            std::string msgType;
            bool typeNull = false;
            if (!extractJsonString(line, "type", msgType, typeNull) || typeNull || msgType.empty()) {
                writeRawJsonLine("{\"type\":\"error\",\"reason\":\"invalid_json\"}");
                continue;
            }

            std::string reqId;
            bool reqNull = false;
            extractJsonString(line, "reqId", reqId, reqNull);

            if (msgType == "ping") {
                if (!reqId.empty()) {
                    writeRawJsonLine("{\"ok\":true,\"type\":\"pong\",\"reqId\":\"" + jsonEscape(reqId) + "\"}");
                } else {
                    writeRawJsonLine("{\"ok\":true,\"type\":\"pong\"}");
                }
            } else if (msgType == "configure") {
                daemon.handleConfigure(line, reqId);
            } else if (msgType == "snapshot") {
                if (!reqId.empty()) {
                    daemon.handleSnapshot(line, reqId);
                }
            } else if (msgType == "collect_elements") {
                if (!reqId.empty()) {
                    daemon.handleCollectElements(reqId);
                }
            } else if (msgType == "shutdown") {
                daemon.shutdown();
                if (!reqId.empty()) {
                    writeRawJsonLine("{\"ok\":true,\"reqId\":\"" + jsonEscape(reqId) + "\"}");
                }
                return 0;
            } else {
                if (!reqId.empty()) {
                    writeRawJsonLine(
                        "{\"ok\":false,\"reqId\":\"" + jsonEscape(reqId) +
                        "\",\"reason\":\"unsupported_command\"}"
                    );
                }
            }
        }

        // stdin EOF reached: terminate immediately within < 50 ms
        daemon.shutdown();
        return 0;
    }

    writeRawJsonLine("{\"ok\":false,\"error\":\"unknown_argument\"}");
    return 2;
}
