/**
 * Windows Text Edit Monitor
 *
 * Uses UI Automation to monitor the focused text field for value changes.
 * Outputs "CHANGED:<value>" to stdout when the text changes.
 * Exits after a timeout or on receiving a termination signal.
 *
 * Protocol (stdout):
 *   INITIAL_VALUE:<text>  - Initial text field value
 *   INITIAL_VALUE_B64:<base64> - Initial text field value (multiline)
 *   CHANGED:<text>        - Text field value after a change
 *   CHANGED_B64:<base64>  - Text field value after a change (multiline)
 *   EDITABLE:<runtime-id> - Focused element is writable with no live selection (--probe-editable)
 *   NOT_EDITABLE          - Focused element is not safely writable
 *   NO_ELEMENT            - Could not get focused element
 *   NO_VALUE              - Focused element has no text value
 *   URL_HOST:<host>       - Host of the page a browser window shows (--url-host <hwnd>)
 *
 * Input (stdin):
 *   First line: original pasted text (informational)
 *
 * Compile:
 *   cl /O2 windows-text-monitor.c /Fe:windows-text-monitor.exe ole32.lib oleaut32.lib oleacc.lib user32.lib
 *   or: gcc -O2 windows-text-monitor.c -o windows-text-monitor.exe -lole32 -loleaut32 -loleacc -luser32 -luuid
 */

#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include <wchar.h>
#include <signal.h>

#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0600
#endif

#define COBJMACROS
#include <windows.h>
#include <oleauto.h>
#include <oleacc.h>
#include <uiautomation.h>

#define TIMEOUT_MS 30000
#define POLL_INTERVAL_MS 500
#define MAX_OUTPUT_CHARS 10240
#define MAX_HOST_CHARS 256
#define URL_READ_BUDGET_MS 400
#define URL_RETRY_DELAY_MS 15
#define MAX_TOOLBAR_DEPTH 12
#define NAVRELATION_EMBEDS 0x1009

static volatile int running = 1;
static const char BASE64_TABLE[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

void signal_handler(int sig) {
    (void)sig;
    running = 0;
}

char *base64_encode(const unsigned char *data, size_t len) {
    size_t out_len = 4 * ((len + 2) / 3);
    char *out = (char *)malloc(out_len + 1);
    if (!out) return NULL;

    size_t i = 0, j = 0;
    while (i < len) {
        unsigned int octet_a = i < len ? data[i++] : 0;
        unsigned int octet_b = i < len ? data[i++] : 0;
        unsigned int octet_c = i < len ? data[i++] : 0;
        unsigned int triple = (octet_a << 16) | (octet_b << 8) | octet_c;

        out[j++] = BASE64_TABLE[(triple >> 18) & 0x3F];
        out[j++] = BASE64_TABLE[(triple >> 12) & 0x3F];
        out[j++] = BASE64_TABLE[(triple >> 6) & 0x3F];
        out[j++] = BASE64_TABLE[triple & 0x3F];
    }

    if (len % 3 == 1) {
        out[out_len - 1] = '=';
        out[out_len - 2] = '=';
    } else if (len % 3 == 2) {
        out[out_len - 1] = '=';
    }

    out[out_len] = '\0';
    return out;
}

void print_text_output(const char *name, const WCHAR *value) {
    if (!value) return;

    /* Convert wide string to UTF-8 (needed includes the null terminator) */
    int needed = WideCharToMultiByte(CP_UTF8, 0, value, -1, NULL, 0, NULL, NULL);
    if (needed <= 0) return;

    char *utf8 = (char *)malloc((size_t)needed);
    if (!utf8) return;

    int written = WideCharToMultiByte(CP_UTF8, 0, value, -1, utf8, needed, NULL, NULL);
    if (written <= 0) {
        free(utf8);
        return;
    }
    utf8[needed - 1] = '\0';

    size_t utf8_len = strlen(utf8);
    size_t limit = utf8_len < MAX_OUTPUT_CHARS ? utf8_len : MAX_OUTPUT_CHARS;

    if (memchr(utf8, '\n', limit) || memchr(utf8, '\r', limit)) {
        char *encoded = base64_encode((const unsigned char *)utf8, limit);
        if (encoded) {
            printf("%s_B64:%s\n", name, encoded);
            fflush(stdout);
            free(encoded);
        }
    } else {
        printf("%s:%.*s\n", name, (int)limit, utf8);
        fflush(stdout);
    }

    free(utf8);
}

static BSTR read_text_pattern_value(IUIAutomationTextPattern *tp) {
    IUIAutomationTextRange *range = NULL;
    if (FAILED(IUIAutomationTextPattern_get_DocumentRange(tp, &range)) || !range) return NULL;
    BSTR text = NULL;
    HRESULT hr = IUIAutomationTextRange_GetText(range, -1, &text);
    IUIAutomationTextRange_Release(range);
    if (FAILED(hr)) { SysFreeString(text); return NULL; }
    return text;
}

static int text_pattern_is_writable(IUIAutomationTextPattern *tp) {
    IUIAutomationTextRange *range = NULL;
    if (FAILED(IUIAutomationTextPattern_get_DocumentRange(tp, &range)) || !range) return 0;

    VARIANT read_only;
    VariantInit(&read_only);
    HRESULT hr = IUIAutomationTextRange_GetAttributeValue(
        range,
        UIA_IsReadOnlyAttributeId,
        &read_only
    );
    int writable = SUCCEEDED(hr) && read_only.vt == VT_BOOL &&
        read_only.boolVal == VARIANT_FALSE;
    VariantClear(&read_only);
    IUIAutomationTextRange_Release(range);
    return writable;
}

/* A live selection means an EDITABLE verdict would let generated text paste
 * over the user's highlighted text, so the probe must refuse it. This is the
 * authoritative check: the caller's clipboard-based capture cannot see a
 * selection whose text already matches the clipboard. */
static int text_pattern_has_selection(IUIAutomationTextPattern *tp) {
    IUIAutomationTextRangeArray *ranges = NULL;
    if (FAILED(IUIAutomationTextPattern_GetSelection(tp, &ranges)) || !ranges) return 0;

    int has_selection = 0;
    int length = 0;
    IUIAutomationTextRangeArray_get_Length(ranges, &length);
    for (int i = 0; i < length && !has_selection; i++) {
        IUIAutomationTextRange *range = NULL;
        if (FAILED(IUIAutomationTextRangeArray_GetElement(ranges, i, &range)) || !range) continue;
        BSTR text = NULL;
        if (SUCCEEDED(IUIAutomationTextRange_GetText(range, 1, &text)) && text) {
            has_selection = text[0] != L'\0';
            SysFreeString(text);
        }
        IUIAutomationTextRange_Release(range);
    }
    IUIAutomationTextRangeArray_Release(ranges);
    return has_selection;
}

/* An element without a Text pattern cannot report its selection; the verdict
 * stands because the copy-based capture works normally for those controls. */
static int focused_has_selection(IUIAutomationElement *focused) {
    IUIAutomationTextPattern *tp = NULL;
    HRESULT hr = IUIAutomationElement_GetCurrentPatternAs(
        focused, UIA_TextPatternId,
        &IID_IUIAutomationTextPattern, (void **)&tp
    );
    if (FAILED(hr) || !tp) return 0;
    int has_selection = text_pattern_has_selection(tp);
    IUIAutomationTextPattern_Release(tp);
    return has_selection;
}

static int is_valid_host_char(WCHAR ch) {
    if (ch > 0x7F) return 1;
    return (ch >= L'a' && ch <= L'z') || (ch >= L'A' && ch <= L'Z') ||
           (ch >= L'0' && ch <= L'9') || ch == L'-' || ch == L'.';
}

static int is_ascii_port(const WCHAR *p) {
    size_t digits = 0;
    while (p[digits] >= L'0' && p[digits] <= L'9') digits++;
    if (digits == 0 || digits > 5) return 0;
    WCHAR end = p[digits];
    return end == L'\0' || end == L'/' || end == L'?' || end == L'#';
}

/* Extracts only the host from an HTTP(S) or schemeless browser address.
 * Rejects non-HTTP(S) schemes, whitespace/control chars and invalid host chars
 * so nothing outside a bare host ever leaves this process. */
static int extract_url_host(const WCHAR *address, WCHAR *out, size_t out_cap) {
    if (!address || !out || out_cap == 0) return 0;

    int has_scheme = 0;
    static const WCHAR *SCHEMES[] = { L"https://", L"http://" };
    for (int i = 0; i < 2; i++) {
        size_t scheme_len = wcslen(SCHEMES[i]);
        if (_wcsnicmp(address, SCHEMES[i], scheme_len) == 0) {
            address += scheme_len;
            has_scheme = 1;
            break;
        }
    }

    if (!has_scheme) {
        size_t before_colon = wcscspn(address, L":/?#");
        if (address[before_colon] == L':' && !is_ascii_port(address + before_colon + 1)) {
            return 0;
        }
    } else {
        size_t user_len = wcscspn(address, L"@/?#");
        if (address[user_len] == L'@') {
            for (size_t i = 0; i < user_len; i++) {
                if (address[i] <= 0x20) return 0;
            }
            address += user_len + 1;
        }
    }

    size_t host_len = wcscspn(address, L":/?#");
    if (host_len == 0 || host_len >= out_cap) return 0;

    int has_dot = 0;
    for (size_t i = 0; i < host_len; i++) {
        if (!is_valid_host_char(address[i])) return 0;
        if (address[i] == L'.' && i > 0) has_dot = 1;
    }
    if (!has_dot) return 0;
    if (address[host_len] == L':' && !is_ascii_port(address + host_len + 1)) {
        return 0;
    }

    wmemcpy(out, address, host_len);
    out[host_len] = L'\0';
    return 1;
}

/* Prints only the host: the rest of the address never leaves this process. */
static int print_url_host(const WCHAR *address) {
    WCHAR host[MAX_HOST_CHARS];
    if (!extract_url_host(address, host, MAX_HOST_CHARS)) return 0;
    print_text_output("URL_HOST", host);
    return 1;
}

static int parse_hwnd_arg(const char *arg, HWND *out) {
    if (!arg || arg[0] == '\0' || arg[0] == '-' || arg[0] == '+') return 0;
    char *end = NULL;
    unsigned long long value = strtoull(arg, &end, 16);
    if (end == arg || *end != '\0' || value == 0) return 0;
    *out = (HWND)(uintptr_t)value;
    return 1;
}

/* Chromium's address bar, found by its class since its name is localized. Tabs
 * and the page itself are never entered: reading inside the page switches the
 * browser to full accessibility mode for good, which took Chrome from 1.8 GB to
 * 3.3 GB on a very large page. */
static IUIAutomationElement *find_address_bar(
    IUIAutomationTreeWalker *walker, IUIAutomationCacheRequest *request,
    IUIAutomationElement *parent, int depth, ULONGLONG deadline
) {
    if (GetTickCount64() >= deadline) return NULL;
    IUIAutomationElement *child = NULL;
    IUIAutomationElement *found = NULL;
    IUIAutomationTreeWalker_GetFirstChildElementBuildCache(walker, parent, request, &child);

    while (child && !found && GetTickCount64() < deadline) {
        CONTROLTYPEID type = 0;
        BSTR class_name = NULL;
        IUIAutomationElement_get_CachedControlType(child, &type);
        IUIAutomationElement_get_CachedClassName(child, &class_name);

        if (class_name && wcscmp(class_name, L"OmniboxViewViews") == 0) {
            found = child;
            IUIAutomationElement_AddRef(found);
        } else if (depth < MAX_TOOLBAR_DEPTH && type != UIA_DocumentControlTypeId &&
                   type != UIA_TabControlTypeId &&
                   !(class_name && wcscmp(class_name, L"Chrome_RenderWidgetHostHWND") == 0)) {
            found = find_address_bar(walker, request, child, depth + 1, deadline);
        }
        SysFreeString(class_name);

        IUIAutomationElement *next = NULL;
        if (!found) {
            IUIAutomationTreeWalker_GetNextSiblingElementBuildCache(walker, child, request, &next);
        }
        IUIAutomationElement_Release(child);
        child = next;
    }
    if (child) IUIAutomationElement_Release(child);
    return found;
}

static int has_class(IUIAutomationElement *element, const WCHAR *name) {
    BSTR class_name = NULL;
    IUIAutomationElement_get_CachedClassName(element, &class_name);
    int matches = class_name && wcsstr(class_name, name) != NULL;
    SysFreeString(class_name);
    return matches;
}

/* Text typed in the address bar stays there after a click back into the page. Only
 * while the bar shows where the tab is does the "View site information" button come
 * right before it; typing turns that into a plain icon, or a chip when searching
 * tabs or history. An installed web app's hidden bar stands alone, outside a
 * LocationBarView. */
static int shows_page_address(
    IUIAutomationTreeWalker *walker, IUIAutomationCacheRequest *request, IUIAutomationElement *bar
) {
    IUIAutomationElement *before = NULL;
    IUIAutomationElement *parent = NULL;
    int shows = 0;

    if (FAILED(IUIAutomationTreeWalker_GetPreviousSiblingElementBuildCache(
            walker, bar, request, &before))) {
        return 0;
    }
    if (before) {
        CONTROLTYPEID type = 0;
        IUIAutomationElement_get_CachedControlType(before, &type);
        shows = type == UIA_ButtonControlTypeId && has_class(before, L"LocationIconView");
        IUIAutomationElement_Release(before);
        return shows;
    }
    if (SUCCEEDED(IUIAutomationTreeWalker_GetParentElementBuildCache(
            walker, bar, request, &parent)) && parent) {
        BSTR class_name = NULL;
        if (SUCCEEDED(IUIAutomationElement_get_CachedClassName(parent, &class_name)) &&
            class_name && class_name[0] != L'\0') {
            shows = wcsstr(class_name, L"LocationBarView") == NULL;
        }
        SysFreeString(class_name);
        IUIAutomationElement_Release(parent);
    }
    return shows;
}

static BSTR read_chromium_address(HWND window, ULONGLONG deadline) {
    IUIAutomation *automation = NULL;
    IUIAutomationElement *root = NULL;
    IUIAutomationTreeWalker *walker = NULL;
    IUIAutomationCacheRequest *request = NULL;
    IUIAutomationElement *bar = NULL;
    BSTR address = NULL;

    if (FAILED(CoCreateInstance(
            &CLSID_CUIAutomation, NULL, CLSCTX_INPROC_SERVER,
            &IID_IUIAutomation, (void **)&automation)) || !automation) {
        return NULL;
    }
    IUIAutomation_ElementFromHandle(automation, window, &root);
    IUIAutomation_get_ControlViewWalker(automation, &walker);
    IUIAutomation_CreateCacheRequest(automation, &request);
    if (root && walker && request) {
        IUIAutomationCacheRequest_AddProperty(request, UIA_ControlTypePropertyId);
        IUIAutomationCacheRequest_AddProperty(request, UIA_ClassNamePropertyId);
        bar = find_address_bar(walker, request, root, 0, deadline);
    }
    if (bar) {
        if (shows_page_address(walker, request, bar)) {
            VARIANT value;
            VariantInit(&value);
            IUIAutomationElement_GetCurrentPropertyValue(bar, UIA_ValueValuePropertyId, &value);
            if (value.vt == VT_BSTR) address = value.bstrVal;
            else VariantClear(&value);
        }
        IUIAutomationElement_Release(bar);
    }
    if (request) IUIAutomationCacheRequest_Release(request);
    if (walker) IUIAutomationTreeWalker_Release(walker);
    if (root) IUIAutomationElement_Release(root);
    IUIAutomation_Release(automation);
    return address;
}

/* Firefox's window names the document of its selected tab. */
static BSTR read_firefox_address(HWND window) {
    IAccessible *frame = NULL;
    IAccessible *document = NULL;
    BSTR address = NULL;
    VARIANT self, target;
    VariantInit(&self);
    self.vt = VT_I4;
    self.lVal = CHILDID_SELF;
    VariantInit(&target);

    if (FAILED(AccessibleObjectFromWindow(
            window, (DWORD)OBJID_CLIENT, &IID_IAccessible, (void **)&frame)) || !frame) {
        return NULL;
    }
    if (SUCCEEDED(IAccessible_accNavigate(frame, NAVRELATION_EMBEDS, self, &target)) &&
        target.vt == VT_DISPATCH && target.pdispVal) {
        IDispatch_QueryInterface(target.pdispVal, &IID_IAccessible, (void **)&document);
    }
    VariantClear(&target);
    if (document) {
        if (FAILED(IAccessible_get_accValue(document, self, &address))) {
            SysFreeString(address);
            address = NULL;
        }
        IAccessible_Release(document);
    }
    IAccessible_Release(frame);
    return address;
}

static int print_window_url_host(HWND window) {
    char class_name[64] = "";
    if (GetClassNameA(window, class_name, sizeof(class_name)) == 0) return 0;
    int is_firefox = strcmp(class_name, "MozillaWindowClass") == 0;
    ULONGLONG deadline = GetTickCount64() + URL_READ_BUDGET_MS;

    BSTR address = is_firefox ? read_firefox_address(window)
                              : read_chromium_address(window, deadline);
    /* Firefox builds its accessibility tree on the first read, which fails. */
    while (is_firefox && !SysStringLen(address) && GetTickCount64() < deadline) {
        SysFreeString(address);
        Sleep(URL_RETRY_DELAY_MS);
        address = read_firefox_address(window);
    }
    int printed = SysStringLen(address) && print_url_host(address);
    SysFreeString(address);
    return printed;
}

/* A window can own more than one edit control. UI Automation's runtime
 * ID distinguishes them without exposing their values. */
static void print_editable_field(IUIAutomationElement *focused, int editable) {
    SAFEARRAY *id = NULL;
    int *parts = NULL;
    if (editable && SUCCEEDED(IUIAutomationElement_GetRuntimeId(focused, &id)) &&
        id && SafeArrayGetDim(id) == 1 && id->rgsabound[0].cElements > 0 &&
        SafeArrayGetElemsize(id) == sizeof(int) &&
        SUCCEEDED(SafeArrayAccessData(id, (void **)&parts))) {
        printf("EDITABLE:");
        for (ULONG i = 0; i < id->rgsabound[0].cElements; i++)
            printf("%s%d", i ? "." : "", parts[i]);
        printf("\n");
        SafeArrayUnaccessData(id);
    } else {
        printf("NOT_EDITABLE\n");
    }
    if (id) SafeArrayDestroy(id);
}

int main(int argc, char **argv) {
    signal(SIGTERM, signal_handler);
    signal(SIGINT, signal_handler);

    if (argc >= 2 && strcmp(argv[1], "--url-host") == 0) {
        /* Base 16, as windows-fast-paste prints it with "TARGET %p". */
        HWND window = NULL;
        if (argc < 3 || !parse_hwnd_arg(argv[2], &window) || !IsWindow(window)) return 1;
        if (FAILED(CoInitializeEx(NULL, COINIT_APARTMENTTHREADED))) return 1;
        int printed = print_window_url_host(window);
        CoUninitialize();
        return printed ? 0 : 1;
    }

    int probe_editable = argc >= 2 && strcmp(argv[1], "--probe-editable") == 0;

    /* Read original text from stdin (consume but don't use) */
    char stdin_buf[4096];
    if (!probe_editable && fgets(stdin_buf, sizeof(stdin_buf), stdin)) {
        /* consumed */
    }

    /* Initialize COM */
    HRESULT hr = CoInitializeEx(NULL, COINIT_APARTMENTTHREADED);
    if (FAILED(hr)) {
        fprintf(stderr, "CoInitializeEx failed: 0x%lx\n", hr);
        printf("NO_ELEMENT\n");
        fflush(stdout);
        return 1;
    }

    /* Create UI Automation instance */
    IUIAutomation *automation = NULL;
    hr = CoCreateInstance(
        &CLSID_CUIAutomation, NULL, CLSCTX_INPROC_SERVER,
        &IID_IUIAutomation, (void **)&automation
    );
    if (FAILED(hr) || !automation) {
        fprintf(stderr, "Failed to create IUIAutomation: 0x%lx\n", hr);
        printf("NO_ELEMENT\n");
        fflush(stdout);
        CoUninitialize();
        return 1;
    }

    /* Get the focused element */
    IUIAutomationElement *focused = NULL;
    hr = IUIAutomation_GetFocusedElement(automation, &focused);
    if (FAILED(hr) || !focused) {
        fprintf(stderr, "Failed to get focused element: 0x%lx\n", hr);
        printf("NO_ELEMENT\n");
        fflush(stdout);
        IUIAutomation_Release(automation);
        CoUninitialize();
        return 1;
    }

    BOOL isEnabled = FALSE;
    BOOL isKeyboardFocusable = FALSE;
    BOOL isPassword = TRUE;
    if (probe_editable) {
        IUIAutomationElement_get_CurrentIsEnabled(focused, &isEnabled);
        IUIAutomationElement_get_CurrentIsKeyboardFocusable(focused, &isKeyboardFocusable);
        IUIAutomationElement_get_CurrentIsPassword(focused, &isPassword);
    }

    /* Try to get the Value pattern, then fall back to Text pattern */
    IUIAutomationValuePattern *valuePattern = NULL;
    IUIAutomationTextPattern *textPattern = NULL;
    int useTextPattern = 0;
    hr = IUIAutomationElement_GetCurrentPatternAs(
        focused, UIA_ValuePatternId,
        &IID_IUIAutomationValuePattern, (void **)&valuePattern
    );

    if (probe_editable && SUCCEEDED(hr) && valuePattern) {
        BOOL isReadOnly = TRUE;
        HRESULT readOnlyResult = IUIAutomationValuePattern_get_CurrentIsReadOnly(
            valuePattern,
            &isReadOnly
        );
        int editable = isEnabled && isKeyboardFocusable && !isPassword &&
            SUCCEEDED(readOnlyResult) && !isReadOnly &&
            !focused_has_selection(focused);
        print_editable_field(focused, editable);
        fflush(stdout);
        IUIAutomationValuePattern_Release(valuePattern);
        IUIAutomationElement_Release(focused);
        IUIAutomation_Release(automation);
        CoUninitialize();
        return 0;
    }

    BSTR lastValue = NULL;

    if (SUCCEEDED(hr) && valuePattern) {
        /* Read initial value via Value pattern */
        hr = IUIAutomationValuePattern_get_CurrentValue(valuePattern, &lastValue);
        if (SUCCEEDED(hr) && lastValue) {
            print_text_output("INITIAL_VALUE", lastValue);
        } else {
            printf("NO_VALUE\n");
            fflush(stdout);
            IUIAutomationValuePattern_Release(valuePattern);
            IUIAutomationElement_Release(focused);
            IUIAutomation_Release(automation);
            CoUninitialize();
            return 0;
        }
    } else {
        /* No Value pattern — try Text pattern (RichEdit, Monaco, WinUI, Qt, Electron) */
        hr = IUIAutomationElement_GetCurrentPatternAs(
            focused, UIA_TextPatternId,
            &IID_IUIAutomationTextPattern, (void **)&textPattern
        );
        if (SUCCEEDED(hr) && textPattern) {
            if (probe_editable) {
                CONTROLTYPEID controlType = 0;
                IUIAutomationElement_get_CurrentControlType(focused, &controlType);
                int editable = isEnabled && isKeyboardFocusable && !isPassword &&
                    text_pattern_is_writable(textPattern) &&
                    !text_pattern_has_selection(textPattern) &&
                    (controlType == UIA_EditControlTypeId ||
                     controlType == UIA_DocumentControlTypeId);
                print_editable_field(focused, editable);
                fflush(stdout);
                IUIAutomationTextPattern_Release(textPattern);
                IUIAutomationElement_Release(focused);
                IUIAutomation_Release(automation);
                CoUninitialize();
                return 0;
            }
            lastValue = read_text_pattern_value(textPattern);
            if (lastValue) {
                useTextPattern = 1;
                print_text_output("INITIAL_VALUE", lastValue);
            }
        }
        if (!useTextPattern) {
            printf("%s\n", probe_editable ? "NOT_EDITABLE" : "NO_VALUE");
            fflush(stdout);
            if (textPattern) IUIAutomationTextPattern_Release(textPattern);
            IUIAutomationElement_Release(focused);
            IUIAutomation_Release(automation);
            CoUninitialize();
            return 0;
        }
    }

    /* Poll for value changes */
    DWORD startTime = GetTickCount();

    while (running) {
        DWORD elapsed = GetTickCount() - startTime;
        if (elapsed >= TIMEOUT_MS) break;

        Sleep(POLL_INTERVAL_MS);

        BSTR currentValue = NULL;
        if (useTextPattern) {
            currentValue = read_text_pattern_value(textPattern);
        } else {
            hr = IUIAutomationValuePattern_get_CurrentValue(valuePattern, &currentValue);
            if (FAILED(hr)) currentValue = NULL;
        }
        if (!currentValue) continue;

        /* Compare with last known value */
        if (lastValue && wcscmp(currentValue, lastValue) != 0) {
            print_text_output("CHANGED", currentValue);
            SysFreeString(lastValue);
            lastValue = currentValue;
        } else {
            SysFreeString(currentValue);
        }
    }

    /* Cleanup */
    if (lastValue) SysFreeString(lastValue);
    if (valuePattern) IUIAutomationValuePattern_Release(valuePattern);
    if (textPattern) IUIAutomationTextPattern_Release(textPattern);
    if (focused) IUIAutomationElement_Release(focused);
    if (automation) IUIAutomation_Release(automation);
    CoUninitialize();

    return 0;
}
