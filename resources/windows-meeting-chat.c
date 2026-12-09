/*
 * Windows Meeting Chat Helper (Zoom & Microsoft Teams)
 *
 * Probes joined Zoom / Microsoft Teams windows and posts a single participant
 * notice into the meeting's public chat via Windows UI Automation (IUIAutomation),
 * verifying a genuinely new outgoing sent message appears before reporting success.
 *
 * Usage:
 *   windows-meeting-chat.exe --capabilities
 *   windows-meeting-chat.exe --probe --client <zoom|teams> [--meeting-id <id>] [--title <title>]
 *   windows-meeting-chat.exe --post --client <zoom|teams> [--meeting-id <id>] [--title <title>] [--timeout-ms <ms>]
 *     (reads UTF-8 notice text from stdin)
 *
 * Compile (MSVC):
 *   cl /O2 /nologo resources/windows-meeting-chat.c /Fe:resources/bin/windows-meeting-chat.exe ole32.lib oleaut32.lib user32.lib
 * Compile (MinGW-w64):
 *   gcc -O2 resources/windows-meeting-chat.c -o resources/bin/windows-meeting-chat.exe -lole32 -loleaut32 -luser32 -luuid
 */

#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0600
#endif
#define _CRT_SECURE_NO_WARNINGS
#define COBJMACROS
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>
#include <wctype.h>
#include <windows.h>
#include <oleauto.h>
#include <uiautomation.h>

#define MAX_WINDOWS 64
#define MAX_NODES 3500
#define MAX_TEXT 1024
#define MAX_NOTICE_BYTES 4096

typedef enum {
    CLIENT_ZOOM = 0,
    CLIENT_TEAMS = 1
} ClientKind;

typedef enum {
    WIN_OTHER = 0,
    WIN_JOINED = 1,
    WIN_LOBBY = 2,
    WIN_CHAT_POPOUT = 3
} WindowState;

typedef struct {
    IUIAutomationElement *el;
    CONTROLTYPEID controlType;
    wchar_t name[256];
    wchar_t value[512];
    wchar_t helpText[256];
    wchar_t automationId[128];
    wchar_t normLabel[512];
    BOOL enabled;
    BOOL inChatSubtree;
    BOOL isExcluded;
} UiaNode;

typedef struct {
    UiaNode *items;
    int count;
    int capacity;
} NodeList;

typedef struct {
    HWND hwnd;
    DWORD pid;
    wchar_t title[256];
    WindowState state;
} CandidateWindow;

static void emit_json_fallback(const char *client, const char *reason) {
    printf("{\"status\":\"fallback\",\"client\":\"%s\",\"reason\":\"%s\"}\n", client, reason);
    fflush(stdout);
}

static void emit_json_probe(const char *client, const char *state, int count) {
    printf("{\"status\":\"probe\",\"client\":\"%s\",\"state\":\"%s\",\"windowCount\":%d}\n",
           client, state, count);
    fflush(stdout);
}

static void emit_json_posted(const char *client) {
    printf("{\"status\":\"posted\",\"client\":\"%s\"}\n", client);
    fflush(stdout);
}

/* Fold curly quotes, NBSP, zero-width chars, lowercase, and collapse whitespace. */
static void normalize_wide(const wchar_t *src, wchar_t *dst, size_t dstCap) {
    size_t out = 0;
    int prevSpace = 1;
    if (!src || dstCap == 0) {
        if (dstCap > 0) dst[0] = L'\0';
        return;
    }
    for (size_t i = 0; src[i] != L'\0' && out + 1 < dstCap; i++) {
        wchar_t c = src[i];
        if (c == 0x200B || c == 0xFEFF) continue;
        if (c == 0x2018 || c == 0x2019) c = L'\'';
        else if (c == 0x201C || c == 0x201D) c = L'"';
        else if (c == 0x00A0) c = L' ';

        if (iswspace(c)) {
            if (!prevSpace) {
                dst[out++] = L' ';
                prevSpace = 1;
            }
        } else {
            dst[out++] = towlower(c);
            prevSpace = 0;
        }
    }
    while (out > 0 && dst[out - 1] == L' ') out--;
    dst[out] = L'\0';
}

static void digits_only_wide(const wchar_t *src, wchar_t *dst, size_t dstCap) {
    size_t out = 0;
    if (!src || dstCap == 0) {
        if (dstCap > 0) dst[0] = L'\0';
        return;
    }
    for (size_t i = 0; src[i] != L'\0' && out + 1 < dstCap; i++) {
        if (src[i] >= L'0' && src[i] <= L'9') {
            dst[out++] = src[i];
        }
    }
    dst[out] = L'\0';
}

static int contains_any(const wchar_t *haystack, const wchar_t *const *needles, int count) {
    if (!haystack || !haystack[0]) return 0;
    for (int i = 0; i < count; i++) {
        if (wcsstr(haystack, needles[i]) != NULL) return 1;
    }
    return 0;
}

static void utf8_to_wide(const char *src, wchar_t *dst, int dstCap) {
    if (!src || !src[0] || dstCap <= 0) {
        if (dstCap > 0) dst[0] = L'\0';
        return;
    }
    int written = MultiByteToWideChar(CP_UTF8, 0, src, -1, dst, dstCap);
    if (written <= 0) {
        dst[0] = L'\0';
    }
}

static void copy_wide(wchar_t *dst, size_t dstCap, const wchar_t *src) {
    if (dstCap == 0) return;
    if (!src) {
        dst[0] = L'\0';
        return;
    }
    wcsncpy(dst, src, dstCap - 1);
    dst[dstCap - 1] = L'\0';
}

static void bstr_copy(BSTR bstr, wchar_t *dst, size_t dstCap) {
    copy_wide(dst, dstCap, bstr);
}

static int read_element_text_value(IUIAutomationElement *el, wchar_t *dst, size_t dstCap) {
    dst[0] = L'\0';
    IUIAutomationValuePattern *vp = NULL;
    if (SUCCEEDED(IUIAutomationElement_GetCurrentPatternAs(
            el, UIA_ValuePatternId, &IID_IUIAutomationValuePattern, (void **)&vp)) && vp) {
        BSTR val = NULL;
        if (SUCCEEDED(IUIAutomationValuePattern_get_CurrentValue(vp, &val)) && val) {
            bstr_copy(val, dst, dstCap);
            SysFreeString(val);
        }
        IUIAutomationValuePattern_Release(vp);
        if (dst[0] != L'\0') return 1;
    }

    IUIAutomationTextPattern *tp = NULL;
    if (SUCCEEDED(IUIAutomationElement_GetCurrentPatternAs(
            el, UIA_TextPatternId, &IID_IUIAutomationTextPattern, (void **)&tp)) && tp) {
        IUIAutomationTextRange *range = NULL;
        if (SUCCEEDED(IUIAutomationTextPattern_get_DocumentRange(tp, &range)) && range) {
            BSTR txt = NULL;
            if (SUCCEEDED(IUIAutomationTextRange_GetText(range, (int)(dstCap - 1), &txt)) && txt) {
                bstr_copy(txt, dst, dstCap);
                SysFreeString(txt);
            }
            IUIAutomationTextRange_Release(range);
        }
        IUIAutomationTextPattern_Release(tp);
        if (dst[0] != L'\0') return 1;
    }
    return 0;
}

static void node_list_init(NodeList *list) {
    list->capacity = 256;
    list->count = 0;
    list->items = (UiaNode *)calloc((size_t)list->capacity, sizeof(UiaNode));
}

static void node_list_free(NodeList *list) {
    if (!list->items) return;
    for (int i = 0; i < list->count; i++) {
        if (list->items[i].el) {
            IUIAutomationElement_Release(list->items[i].el);
        }
    }
    free(list->items);
    list->items = NULL;
    list->count = 0;
    list->capacity = 0;
}

static int is_chat_container_label(const wchar_t *label) {
    static const wchar_t *const KEYS[] = {
        L"meeting chat", L"in-meeting chat", L"chat pane", L"chat panel",
        L"chat messages", L"message list", L"chat list", L"conversation"
    };
    return wcscmp(label, L"chat") == 0 || contains_any(label, KEYS, 8);
}

static int elements_same(IUIAutomation *uia, IUIAutomationElement *a, IUIAutomationElement *b) {
    if (!a || !b) return 0;
    BOOL same = FALSE;
    if (SUCCEEDED(IUIAutomation_CompareElements(uia, a, b, &same))) {
        return same ? 1 : 0;
    }
    return 0;
}

static void collect_uia_subtree(
    IUIAutomation *uia,
    IUIAutomationTreeWalker *walker,
    IUIAutomationElement *el,
    IUIAutomationElement *excluded,
    int depth,
    BOOL inChat,
    BOOL inExcluded,
    NodeList *out
) {
    if (!el || depth > 28 || out->count >= MAX_NODES) return;

    BOOL nowExcluded = inExcluded || elements_same(uia, el, excluded);

    if (out->count >= out->capacity) {
        int nextCap = out->capacity * 2;
        if (nextCap > MAX_NODES) nextCap = MAX_NODES;
        UiaNode *grown = (UiaNode *)realloc(out->items, (size_t)nextCap * sizeof(UiaNode));
        if (!grown) return;
        out->items = grown;
        out->capacity = nextCap;
    }

    UiaNode *node = &out->items[out->count];
    memset(node, 0, sizeof(*node));
    IUIAutomationElement_AddRef(el);
    node->el = el;

    IUIAutomationElement_get_CurrentControlType(el, &node->controlType);
    IUIAutomationElement_get_CurrentIsEnabled(el, &node->enabled);

    BSTR bName = NULL, bHelp = NULL, bAuto = NULL;
    if (SUCCEEDED(IUIAutomationElement_get_CurrentName(el, &bName)) && bName) {
        bstr_copy(bName, node->name, 256);
        SysFreeString(bName);
    }
    if (SUCCEEDED(IUIAutomationElement_get_CurrentHelpText(el, &bHelp)) && bHelp) {
        bstr_copy(bHelp, node->helpText, 256);
        SysFreeString(bHelp);
    }
    if (SUCCEEDED(IUIAutomationElement_get_CurrentAutomationId(el, &bAuto)) && bAuto) {
        bstr_copy(bAuto, node->automationId, 128);
        SysFreeString(bAuto);
    }

    if (node->controlType == UIA_EditControlTypeId ||
        node->controlType == UIA_DocumentControlTypeId ||
        node->controlType == UIA_TextControlTypeId ||
        node->controlType == UIA_ComboBoxControlTypeId ||
        node->controlType == UIA_ButtonControlTypeId) {
        read_element_text_value(el, node->value, 512);
    }

    wchar_t combined[768];
    swprintf(combined, 768, L"%ls %ls %ls", node->name, node->helpText, node->automationId);
    combined[767] = L'\0';
    normalize_wide(combined, node->normLabel, 512);

    BOOL nowInChat = inChat || is_chat_container_label(node->normLabel);
    node->inChatSubtree = nowInChat;
    node->isExcluded = nowExcluded;
    out->count++;

    IUIAutomationElement *child = NULL;
    if (SUCCEEDED(IUIAutomationTreeWalker_GetFirstChildElement(walker, el, &child))) {
        while (child && out->count < MAX_NODES) {
            collect_uia_subtree(uia, walker, child, excluded, depth + 1, nowInChat, nowExcluded, out);
            IUIAutomationElement *next = NULL;
            if (FAILED(IUIAutomationTreeWalker_GetNextSiblingElement(walker, child, &next))) {
                next = NULL;
            }
            IUIAutomationElement_Release(child);
            child = next;
        }
        if (child) IUIAutomationElement_Release(child);
    }
}

/* Process & Top-Level Window Enumeration */

typedef struct {
    ClientKind client;
    CandidateWindow windows[MAX_WINDOWS];
    int count;
} EnumCtx;

static int matches_client_process(DWORD pid, ClientKind client) {
    HANDLE proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!proc) return 0;
    wchar_t path[MAX_PATH];
    DWORD len = MAX_PATH;
    int matched = 0;
    if (QueryFullProcessImageNameW(proc, 0, path, &len)) {
        const wchar_t *base = wcsrchr(path, L'\\');
        base = base ? base + 1 : path;
        wchar_t lower[MAX_PATH];
        normalize_wide(base, lower, MAX_PATH);
        if (client == CLIENT_ZOOM) {
            matched = (wcscmp(lower, L"zoom.exe") == 0 || wcscmp(lower, L"cpthost.exe") == 0);
        } else {
            matched = (wcscmp(lower, L"ms-teams.exe") == 0 || wcscmp(lower, L"teams.exe") == 0);
        }
    }
    CloseHandle(proc);
    return matched;
}

static BOOL CALLBACK enum_windows_proc(HWND hwnd, LPARAM lParam) {
    EnumCtx *ctx = (EnumCtx *)lParam;
    if (ctx->count >= MAX_WINDOWS) return FALSE;
    if (!IsWindowVisible(hwnd)) return TRUE;

    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    if (pid == 0 || !matches_client_process(pid, ctx->client)) return TRUE;

    wchar_t title[256] = {0};
    GetWindowTextW(hwnd, title, 256);

    CandidateWindow *cw = &ctx->windows[ctx->count++];
    cw->hwnd = hwnd;
    cw->pid = pid;
    copy_wide(cw->title, 256, title);
    cw->state = WIN_OTHER;
    return TRUE;
}

/* Control Matching & Window Classification */

static int is_button_type(CONTROLTYPEID ct) {
    return ct == UIA_ButtonControlTypeId ||
           ct == UIA_MenuItemControlTypeId ||
           ct == UIA_SplitButtonControlTypeId ||
           ct == UIA_ComboBoxControlTypeId ||
           ct == UIA_CheckBoxControlTypeId;
}

static int is_search_node(const UiaNode *n) {
    static const wchar_t *const SEARCH[] = { L"search", L"find", L"filter", L"participant" };
    return contains_any(n->normLabel, SEARCH, 4);
}

static int is_composer_node(const UiaNode *n, ClientKind client) {
    if (n->controlType != UIA_EditControlTypeId && n->controlType != UIA_DocumentControlTypeId) {
        return 0;
    }
    if (is_search_node(n)) return 0;

    static const wchar_t *const PHRASES[] = {
        L"type message here", L"type a message", L"type a new message",
        L"send a message", L"message everyone", L"write a message",
        L"enter message", L"chat message", L"message to", L"message host"
    };
    if (contains_any(n->normLabel, PHRASES, 10)) return 1;
    if (n->inChatSubtree && (n->controlType == UIA_EditControlTypeId || n->controlType == UIA_DocumentControlTypeId)) {
        return 1;
    }
    static const wchar_t *const MSG_KEYS[] = { L"message", L"chat", L"everyone" };
    if (client == CLIENT_ZOOM && contains_any(n->normLabel, MSG_KEYS, 3)) return 1;
    static const wchar_t *const TEAMS_KEYS[] = { L"message", L"chat", L"reply" };
    if (client == CLIENT_TEAMS && contains_any(n->normLabel, TEAMS_KEYS, 3)) return 1;
    return 0;
}

static UiaNode *find_composer(const NodeList *nodes, ClientKind client) {
    UiaNode *fallback = NULL;
    for (int i = 0; i < nodes->count; i++) {
        UiaNode *n = &nodes->items[i];
        if (!is_composer_node(n, client)) continue;
        if (n->enabled && n->inChatSubtree) return n;
        if (n->enabled && !fallback) fallback = n;
        else if (!fallback) fallback = n;
    }
    return fallback;
}

static UiaNode *find_chat_button(const NodeList *nodes, ClientKind client) {
    static const wchar_t *const EXCLUDE[] = {
        L"save chat", L"more chat", L"chat settings", L"chat options",
        L"close chat", L"hide chat", L"pop out", L"leave chat", L"new chat", L"ai chat"
    };
    for (int i = 0; i < nodes->count; i++) {
        UiaNode *n = &nodes->items[i];
        if (!is_button_type(n->controlType)) continue;
        if (contains_any(n->normLabel, EXCLUDE, 10)) continue;
        if (wcscmp(n->normLabel, L"chat") == 0 ||
            wcscmp(n->normLabel, L"meeting chat") == 0 ||
            wcscmp(n->normLabel, L"open chat") == 0 ||
            wcscmp(n->normLabel, L"show chat") == 0 ||
            wcscmp(n->normLabel, L"show conversation") == 0 ||
            wcsstr(n->normLabel, L"open chat panel") != NULL ||
            wcsncmp(n->normLabel, L"chat ", 5) == 0 ||
            wcsncmp(n->normLabel, L"chat,", 5) == 0) {
            return n;
        }
        if (client == CLIENT_TEAMS &&
            (wcsstr(n->normLabel, L"show conversation") || wcsstr(n->normLabel, L"meeting chat"))) {
            return n;
        }
    }
    return NULL;
}

static int detect_chat_disabled(const NodeList *nodes) {
    static const wchar_t *const DISABLED[] = {
        L"chat is disabled", L"chat has been disabled", L"chat is turned off",
        L"chat is off for this meeting", L"only host can chat",
        L"chat is not available", L"chat isn't available", L"host disabled chat",
        L"meeting chat is muted"
    };
    for (int i = 0; i < nodes->count; i++) {
        wchar_t valNorm[512];
        normalize_wide(nodes->items[i].value, valNorm, 512);
        if (contains_any(nodes->items[i].normLabel, DISABLED, 9) ||
            contains_any(valNorm, DISABLED, 9)) {
            return 1;
        }
    }
    return 0;
}

static WindowState classify_window(const wchar_t *title, const NodeList *nodes, ClientKind client) {
    wchar_t normTitle[256];
    normalize_wide(title, normTitle, 256);

    if (client == CLIENT_ZOOM) {
        if ((wcscmp(normTitle, L"chat") == 0 || wcsstr(normTitle, L"meeting chat") != NULL) &&
            find_composer(nodes, CLIENT_ZOOM) != NULL) {
            return WIN_CHAT_POPOUT;
        }
        if (wcscmp(normTitle, L"zoom") == 0 ||
            wcscmp(normTitle, L"zoom workplace") == 0 ||
            wcscmp(normTitle, L"settings") == 0 ||
            wcscmp(normTitle, L"sign in") == 0) {
            return WIN_OTHER;
        }
    }

    int hasLeave = 0;
    int isLobby = 0;
    int hasZoomChrome = 0;
    int signals = 0;
    int sigMute = 0, sigPeople = 0, sigChatOrShare = 0;

    static const wchar_t *const ZOOM_CHROME[] = {
        L"meeting chat tab control", L"chat list", L"message everyone",
        L"who can see your messages", L"upgrade to zoom pro", L"open meeting security"
    };
    static const wchar_t *const ZOOM_LEAVE[] = { L"leave meeting", L"end meeting", L"leave", L"end call" };
    static const wchar_t *const TEAMS_LEAVE[] = { L"leave", L"hang up", L"leave call", L"end call", L"leave meeting" };
    static const wchar_t *const LEAVE_EXCLUDE[] = { L"leave waiting room", L"leave computer audio", L"leave chat", L"leave team", L"leave channel" };
    static const wchar_t *const LOBBY_PHRASES[] = {
        L"waiting for the host", L"waiting room", L"host will let you in",
        L"choose your video and audio", L"someone in the meeting should let you in",
        L"waiting in the lobby", L"waiting in lobby", L"when the meeting starts"
    };
    static const wchar_t *const MUTE_KEYS[] = { L"mute", L"unmute", L"mic", L"microphone", L"audio" };
    static const wchar_t *const PEOPLE_KEYS[] = { L"participants", L"people", L"security", L"camera", L"video" };
    static const wchar_t *const CHAT_SHARE_KEYS[] = { L"chat", L"conversation", L"share", L"reactions", L"raise" };

    for (int i = 0; i < nodes->count; i++) {
        const UiaNode *n = &nodes->items[i];
        wchar_t valNorm[512];
        normalize_wide(n->value, valNorm, 512);

        if (contains_any(n->normLabel, LOBBY_PHRASES, 8) || contains_any(valNorm, LOBBY_PHRASES, 8)) {
            isLobby = 1;
        }
        if (client == CLIENT_ZOOM && contains_any(n->normLabel, ZOOM_CHROME, 6)) {
            hasZoomChrome = 1;
        }
        if (is_button_type(n->controlType)) {
            if (wcscmp(n->normLabel, L"join now") == 0 || wcsstr(n->normLabel, L"leave waiting room")) {
                isLobby = 1;
            }
            if (!contains_any(n->normLabel, LEAVE_EXCLUDE, 5)) {
                if (client == CLIENT_ZOOM && contains_any(n->normLabel, ZOOM_LEAVE, 4)) hasLeave = 1;
                if (client == CLIENT_TEAMS && contains_any(n->normLabel, TEAMS_LEAVE, 5)) hasLeave = 1;
            }
            if (contains_any(n->normLabel, MUTE_KEYS, 5)) sigMute = 1;
            if (contains_any(n->normLabel, PEOPLE_KEYS, 5)) sigPeople = 1;
            if (contains_any(n->normLabel, CHAT_SHARE_KEYS, 5)) sigChatOrShare = 1;
        }
    }

    signals = sigMute + sigPeople + sigChatOrShare;
    if (isLobby && !hasLeave) return WIN_LOBBY;
    if (hasLeave && signals >= 1) return WIN_JOINED;
    if (client == CLIENT_ZOOM && wcsstr(normTitle, L"zoom meeting") != NULL && (signals >= 2 || hasZoomChrome)) {
        return WIN_JOINED;
    }
    return WIN_OTHER;
}

static int is_public_everyone(const wchar_t *text) {
    static const wchar_t *const RESTRICTED[] = {
        L"waiting room", L"host", L"panelist", L"direct", L"private"
    };
    if (!text || wcsstr(text, L"everyone") == NULL) return 0;
    return !contains_any(text, RESTRICTED, 5);
}

static int is_private_recipient(const wchar_t *text) {
    static const wchar_t *const PRIV[] = {
        L"direct message", L"private", L"waiting room", L"host and panelists",
        L"hosts and panelists", L"host only", L"to: host", L"message host"
    };
    if (!text || !text[0] || is_public_everyone(text)) return 0;
    return contains_any(text, PRIV, 8);
}

static UiaNode *find_zoom_recipient_selector(const NodeList *nodes) {
    static const wchar_t *const KEYS[] = {
        L"everyone", L"direct message", L"waiting room", L"host and panelists",
        L"hosts and panelists", L"send to", L"chat with", L"to:"
    };
    static const wchar_t *const SKIP[] = { L"mute", L"allow", L"admit", L"remove" };
    for (int i = 0; i < nodes->count; i++) {
        UiaNode *n = &nodes->items[i];
        if (!is_button_type(n->controlType)) continue;
        wchar_t combined[768], norm[768];
        swprintf(combined, 768, L"%ls %ls", n->normLabel, n->value);
        combined[767] = L'\0';
        normalize_wide(combined, norm, 768);
        if (contains_any(norm, KEYS, 8) && !contains_any(norm, SKIP, 4)) {
            return n;
        }
    }
    return NULL;
}

static void invoke_element(IUIAutomationElement *el) {
    IUIAutomationInvokePattern *inv = NULL;
    if (SUCCEEDED(IUIAutomationElement_GetCurrentPatternAs(
            el, UIA_InvokePatternId, &IID_IUIAutomationInvokePattern, (void **)&inv)) && inv) {
        IUIAutomationInvokePattern_Invoke(inv);
        IUIAutomationInvokePattern_Release(inv);
        return;
    }
    IUIAutomationTogglePattern *tog = NULL;
    if (SUCCEEDED(IUIAutomationElement_GetCurrentPatternAs(
            el, UIA_TogglePatternId, &IID_IUIAutomationTogglePattern, (void **)&tog)) && tog) {
        IUIAutomationTogglePattern_Toggle(tog);
        IUIAutomationTogglePattern_Release(tog);
        return;
    }
    IUIAutomationExpandCollapsePattern *exp = NULL;
    if (SUCCEEDED(IUIAutomationElement_GetCurrentPatternAs(
            el, UIA_ExpandCollapsePatternId, &IID_IUIAutomationExpandCollapsePattern, (void **)&exp)) && exp) {
        IUIAutomationExpandCollapsePattern_Expand(exp);
        IUIAutomationExpandCollapsePattern_Release(exp);
    }
}

static void send_vk(WORD vk, BOOL withCtrl) {
    INPUT inputs[4];
    memset(inputs, 0, sizeof(inputs));
    int count = 0;
    if (withCtrl) {
        inputs[count].type = INPUT_KEYBOARD;
        inputs[count].ki.wVk = VK_CONTROL;
        count++;
    }
    inputs[count].type = INPUT_KEYBOARD;
    inputs[count].ki.wVk = vk;
    count++;
    inputs[count].type = INPUT_KEYBOARD;
    inputs[count].ki.wVk = vk;
    inputs[count].ki.dwFlags = KEYEVENTF_KEYUP;
    count++;
    if (withCtrl) {
        inputs[count].type = INPUT_KEYBOARD;
        inputs[count].ki.wVk = VK_CONTROL;
        inputs[count].ki.dwFlags = KEYEVENTF_KEYUP;
        count++;
    }
    SendInput((UINT)count, inputs, sizeof(INPUT));
}

static int ensure_zoom_public_destination(
    IUIAutomation *uia,
    IUIAutomationTreeWalker *walker,
    IUIAutomationElement *chatRoot,
    const NodeList *nodes,
    const UiaNode *composer
) {
    UiaNode *selector = find_zoom_recipient_selector(nodes);
    if (!selector) {
        if (is_private_recipient(composer->normLabel)) return 0;
        if (is_public_everyone(composer->normLabel)) return 1;
        for (int i = 0; i < nodes->count; i++) {
            if (nodes->items[i].controlType == UIA_TextControlTypeId &&
                is_public_everyone(nodes->items[i].normLabel)) {
                return 1;
            }
        }
        return 0;
    }

    wchar_t selCombined[768], selNorm[768];
    swprintf(selCombined, 768, L"%ls %ls", selector->normLabel, selector->value);
    selCombined[767] = L'\0';
    normalize_wide(selCombined, selNorm, 768);
    if (is_public_everyone(selNorm) && !is_private_recipient(composer->normLabel)) {
        return 1;
    }

    if (!selector->enabled) return 0;
    invoke_element(selector->el);
    Sleep(250);

    NodeList menuNodes;
    node_list_init(&menuNodes);
    collect_uia_subtree(uia, walker, chatRoot, NULL, 0, FALSE, FALSE, &menuNodes);
    int switched = 0;
    for (int i = 0; i < menuNodes.count; i++) {
        UiaNode *m = &menuNodes.items[i];
        if (!m->enabled) continue;
        if (m->controlType != UIA_MenuItemControlTypeId &&
            m->controlType != UIA_ListItemControlTypeId &&
            m->controlType != UIA_ButtonControlTypeId) continue;
        if (is_public_everyone(m->normLabel)) {
            invoke_element(m->el);
            switched = 1;
            break;
        }
    }
    node_list_free(&menuNodes);

    if (!switched) {
        send_vk(VK_ESCAPE, FALSE);
        return 0;
    }
    Sleep(250);

    NodeList refreshed;
    node_list_init(&refreshed);
    collect_uia_subtree(uia, walker, chatRoot, NULL, 0, FALSE, FALSE, &refreshed);
    UiaNode *refSel = find_zoom_recipient_selector(&refreshed);
    int verified = 0;
    if (refSel) {
        swprintf(selCombined, 768, L"%ls %ls", refSel->normLabel, refSel->value);
        selCombined[767] = L'\0';
        normalize_wide(selCombined, selNorm, 768);
        verified = is_public_everyone(selNorm);
    }
    node_list_free(&refreshed);
    return verified;
}

static int read_composer_draft(IUIAutomationElement *composer, wchar_t *normOut, size_t cap) {
    wchar_t raw[1024] = {0};
    read_element_text_value(composer, raw, 1024);
    normalize_wide(raw, normOut, cap);
    if (normOut[0] == L'\0') return 0;

    /* Ignore placeholder text if UIA Value equals Name/HelpText. */
    BSTR bName = NULL;
    if (SUCCEEDED(IUIAutomationElement_get_CurrentName(composer, &bName)) && bName) {
        wchar_t normName[512];
        normalize_wide(bName, normName, 512);
        SysFreeString(bName);
        if (normName[0] && wcscmp(normOut, normName) == 0) {
            normOut[0] = L'\0';
            return 0;
        }
    }
    return 1;
}

static void count_notice_messages(
    IUIAutomation *uia,
    IUIAutomationTreeWalker *walker,
    IUIAutomationElement *chatRoot,
    IUIAutomationElement *composer,
    const wchar_t *normNotice,
    int *outCount,
    int *outFailure
) {
    static const wchar_t *const FAIL_PHRASES[] = {
        L"failed to send", L"not sent", L"couldn't send", L"could not send",
        L"message failed", L"sending...", L"retry sending"
    };
    NodeList nodes;
    node_list_init(&nodes);
    collect_uia_subtree(uia, walker, chatRoot, composer, 0, FALSE, FALSE, &nodes);

    int count = 0;
    int failure = 0;
    for (int i = 0; i < nodes.count; i++) {
        const UiaNode *n = &nodes.items[i];
        if (n->isExcluded) continue;
        if (n->controlType != UIA_TextControlTypeId &&
            n->controlType != UIA_ListItemControlTypeId &&
            n->controlType != UIA_DocumentControlTypeId &&
            n->controlType != UIA_EditControlTypeId) {
            continue;
        }
        wchar_t valNorm[512];
        normalize_wide(n->value[0] ? n->value : n->name, valNorm, 512);
        if (!valNorm[0]) continue;
        if (wcsstr(valNorm, normNotice) != NULL) count++;
        if (contains_any(valNorm, FAIL_PHRASES, 7)) failure = 1;
    }

    node_list_free(&nodes);
    *outCount = count;
    *outFailure = failure;
}

static UiaNode *find_send_button(const NodeList *nodes) {
    static const wchar_t *const SKIP[] = {
        L"file", L"emoji", L"reaction", L"gif", L"sticker", L"attachment", L"feedback"
    };
    for (int i = 0; i < nodes->count; i++) {
        UiaNode *n = &nodes->items[i];
        if (!n->enabled || !is_button_type(n->controlType)) continue;
        if (contains_any(n->normLabel, SKIP, 7)) continue;
        if (wcscmp(n->normLabel, L"send") == 0 ||
            wcscmp(n->normLabel, L"send message") == 0 ||
            wcsncmp(n->normLabel, L"send ", 5) == 0) {
            return n;
        }
    }
    return NULL;
}

static int insert_notice_into_composer(
    HWND targetHwnd,
    IUIAutomationElement *composer,
    const wchar_t *notice,
    const wchar_t *normNotice
) {
    /* 1. Try UIA ValuePattern directly without touching clipboard. */
    IUIAutomationValuePattern *vp = NULL;
    if (SUCCEEDED(IUIAutomationElement_GetCurrentPatternAs(
            composer, UIA_ValuePatternId, &IID_IUIAutomationValuePattern, (void **)&vp)) && vp) {
        BOOL isReadOnly = TRUE;
        IUIAutomationValuePattern_get_CurrentIsReadOnly(vp, &isReadOnly);
        if (!isReadOnly) {
            BSTR bNotice = SysAllocString(notice);
            if (bNotice) {
                HRESULT hr = IUIAutomationValuePattern_SetValue(vp, bNotice);
                SysFreeString(bNotice);
                if (SUCCEEDED(hr)) {
                    Sleep(120);
                    wchar_t check[512];
                    if (read_composer_draft(composer, check, 512) && wcsstr(check, normNotice) != NULL) {
                        IUIAutomationValuePattern_Release(vp);
                        return 1;
                    }
                }
            }
        }
        IUIAutomationValuePattern_Release(vp);
    }

    /* 2. Fallback: focus window + composer and paste via saved/restored clipboard. */
    SetForegroundWindow(targetHwnd);
    Sleep(150);
    IUIAutomationElement_SetFocus(composer);
    Sleep(100);

    wchar_t preCheck[512];
    if (read_composer_draft(composer, preCheck, 512)) {
        return 0;
    }

    wchar_t *savedText = NULL;
    int hadUnicode = 0;
    if (OpenClipboard(NULL)) {
        HANDLE hOld = GetClipboardData(CF_UNICODETEXT);
        if (hOld) {
            const wchar_t *pOld = (const wchar_t *)GlobalLock(hOld);
            if (pOld) {
                size_t len = wcslen(pOld) + 1;
                savedText = (wchar_t *)malloc(len * sizeof(wchar_t));
                if (savedText) {
                    memcpy(savedText, pOld, len * sizeof(wchar_t));
                    hadUnicode = 1;
                }
                GlobalUnlock(hOld);
            }
        }
        EmptyClipboard();
        size_t bytes = (wcslen(notice) + 1) * sizeof(wchar_t);
        HGLOBAL hMem = GlobalAlloc(GMEM_MOVEABLE, bytes);
        if (hMem) {
            void *dst = GlobalLock(hMem);
            if (dst) {
                memcpy(dst, notice, bytes);
                GlobalUnlock(hMem);
                SetClipboardData(CF_UNICODETEXT, hMem);
            } else {
                GlobalFree(hMem);
            }
        }
        CloseClipboard();
    } else {
        return 0;
    }

    send_vk('V', TRUE);
    Sleep(200);

    /* Restore previous Unicode clipboard text. */
    if (OpenClipboard(NULL)) {
        EmptyClipboard();
        if (hadUnicode && savedText) {
            size_t bytes = (wcslen(savedText) + 1) * sizeof(wchar_t);
            HGLOBAL hRestore = GlobalAlloc(GMEM_MOVEABLE, bytes);
            if (hRestore) {
                void *dst = GlobalLock(hRestore);
                if (dst) {
                    memcpy(dst, savedText, bytes);
                    GlobalUnlock(hRestore);
                    SetClipboardData(CF_UNICODETEXT, hRestore);
                } else {
                    GlobalFree(hRestore);
                }
            }
        }
        CloseClipboard();
    }
    if (savedText) free(savedText);

    wchar_t afterCheck[512];
    return read_composer_draft(composer, afterCheck, 512) && wcsstr(afterCheck, normNotice) != NULL;
}

int main(int argc, char **argv) {
    int isProbe = 0, isPost = 0, isCaps = 0;
    const char *clientStr = NULL;
    const char *meetingIdArg = NULL;
    const char *titleArg = NULL;
    int timeoutMs = 5000;

    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--capabilities") == 0) isCaps = 1;
        else if (strcmp(argv[i], "--probe") == 0) isProbe = 1;
        else if (strcmp(argv[i], "--post") == 0) isPost = 1;
        else if (strcmp(argv[i], "--client") == 0 && i + 1 < argc) clientStr = argv[++i];
        else if (strcmp(argv[i], "--meeting-id") == 0 && i + 1 < argc) meetingIdArg = argv[++i];
        else if (strcmp(argv[i], "--title") == 0 && i + 1 < argc) titleArg = argv[++i];
        else if (strcmp(argv[i], "--timeout-ms") == 0 && i + 1 < argc) {
            int parsed = atoi(argv[++i]);
            if (parsed > 0) timeoutMs = parsed < 1000 ? 1000 : (parsed > 15000 ? 15000 : parsed);
        }
    }

    if (isCaps) {
        printf("meeting-chat-v1\n");
        fflush(stdout);
        return 0;
    }

    if ((!isProbe && !isPost) || !clientStr) {
        fprintf(stderr, "Usage: windows-meeting-chat --capabilities | (--probe|--post) --client <zoom|teams>\n");
        return 2;
    }

    ClientKind client;
    if (_stricmp(clientStr, "zoom") == 0) {
        client = CLIENT_ZOOM;
        clientStr = "zoom";
    } else if (_stricmp(clientStr, "teams") == 0) {
        client = CLIENT_TEAMS;
        clientStr = "teams";
    } else {
        fprintf(stderr, "Unknown client: %s\n", clientStr);
        return 2;
    }

    char stdinBuf[MAX_NOTICE_BYTES] = {0};
    wchar_t noticeW[1024] = {0};
    wchar_t normNoticeW[1024] = {0};
    if (isPost) {
        size_t n = fread(stdinBuf, 1, sizeof(stdinBuf) - 1, stdin);
        stdinBuf[n] = '\0';
        utf8_to_wide(stdinBuf, noticeW, 1024);
        /* Trim trailing CR/LF */
        size_t wlen = wcslen(noticeW);
        while (wlen > 0 && (noticeW[wlen - 1] == L'\r' || noticeW[wlen - 1] == L'\n' || noticeW[wlen - 1] == L' ')) {
            noticeW[--wlen] = L'\0';
        }
        normalize_wide(noticeW, normNoticeW, 1024);
        if (!normNoticeW[0]) {
            emit_json_fallback(clientStr, "chat_unavailable");
            return 0;
        }
    }

    if (FAILED(CoInitializeEx(NULL, COINIT_APARTMENTTHREADED))) {
        if (isProbe) emit_json_probe(clientStr, "unavailable", 0);
        else emit_json_fallback(clientStr, "chat_unavailable");
        return 0;
    }

    IUIAutomation *uia = NULL;
    IUIAutomationTreeWalker *walker = NULL;
    if (FAILED(CoCreateInstance(&CLSID_CUIAutomation, NULL, CLSCTX_INPROC_SERVER,
                                &IID_IUIAutomation, (void **)&uia)) || !uia) {
        CoUninitialize();
        if (isProbe) emit_json_probe(clientStr, "unavailable", 0);
        else emit_json_fallback(clientStr, "chat_unavailable");
        return 0;
    }
    IUIAutomation_get_ControlViewWalker(uia, &walker);
    if (!walker) {
        IUIAutomation_Release(uia);
        CoUninitialize();
        if (isProbe) emit_json_probe(clientStr, "unavailable", 0);
        else emit_json_fallback(clientStr, "chat_unavailable");
        return 0;
    }

    HWND prevForeground = GetForegroundWindow();
    int touchedFocus = 0;

    EnumCtx ctx;
    memset(&ctx, 0, sizeof(ctx));
    ctx.client = client;
    EnumWindows(enum_windows_proc, (LPARAM)&ctx);

    int joinedIdx[MAX_WINDOWS];
    int joinedCount = 0;
    int lobbyCount = 0;
    int popoutIdx = -1;
    int popoutCount = 0;

    for (int i = 0; i < ctx.count; i++) {
        IUIAutomationElement *winEl = NULL;
        if (FAILED(IUIAutomation_ElementFromHandle(uia, ctx.windows[i].hwnd, &winEl)) || !winEl) {
            continue;
        }
        NodeList nodes;
        node_list_init(&nodes);
        collect_uia_subtree(uia, walker, winEl, NULL, 0, FALSE, FALSE, &nodes);
        WindowState st = classify_window(ctx.windows[i].title, &nodes, client);
        ctx.windows[i].state = st;
        if (st == WIN_JOINED) joinedIdx[joinedCount++] = i;
        else if (st == WIN_LOBBY) lobbyCount++;
        else if (st == WIN_CHAT_POPOUT) {
            popoutIdx = i;
            popoutCount++;
        }
        node_list_free(&nodes);
        IUIAutomationElement_Release(winEl);
    }

    /* Disambiguate multiple joined windows with meeting ID or title when supplied. */
    if (joinedCount > 1 && (meetingIdArg || titleArg)) {
        wchar_t idW[128] = {0}, idDigits[128] = {0};
        wchar_t titleW[256] = {0}, normTitleW[256] = {0};
        if (meetingIdArg) {
            utf8_to_wide(meetingIdArg, idW, 128);
            digits_only_wide(idW, idDigits, 128);
        }
        if (titleArg) {
            utf8_to_wide(titleArg, titleW, 256);
            normalize_wide(titleW, normTitleW, 256);
        }
        int matchedIdx = -1;
        int matchedCount = 0;
        for (int j = 0; j < joinedCount; j++) {
            int idx = joinedIdx[j];
            wchar_t winNorm[256], winDigits[256];
            normalize_wide(ctx.windows[idx].title, winNorm, 256);
            digits_only_wide(ctx.windows[idx].title, winDigits, 256);
            int match = 0;
            if (wcslen(idDigits) >= 6 && wcsstr(winDigits, idDigits) != NULL) match = 1;
            if (!match && wcslen(normTitleW) >= 3 && wcsstr(winNorm, normTitleW) != NULL) match = 1;
            if (match) {
                matchedIdx = idx;
                matchedCount++;
            }
        }
        if (matchedCount == 1) {
            joinedIdx[0] = matchedIdx;
            joinedCount = 1;
        }
    }

    if (isProbe) {
        if (joinedCount > 1) emit_json_probe(clientStr, "ambiguous", joinedCount);
        else if (joinedCount == 1) emit_json_probe(clientStr, "joined", 1);
        else if (lobbyCount > 0) emit_json_probe(clientStr, "lobby", lobbyCount);
        else emit_json_probe(clientStr, "not_in_meeting", 0);
        IUIAutomationTreeWalker_Release(walker);
        IUIAutomation_Release(uia);
        CoUninitialize();
        return 0;
    }

    if (joinedCount > 1) {
        emit_json_fallback(clientStr, "ambiguous_meeting");
        goto cleanup;
    }
    if (joinedCount == 0) {
        emit_json_fallback(clientStr, lobbyCount > 0 ? "lobby_waiting" : "no_active_meeting");
        goto cleanup;
    }

    HWND meetingHwnd = ctx.windows[joinedIdx[0]].hwnd;
    HWND chatHwnd = meetingHwnd;
    IUIAutomationElement *meetingRoot = NULL;
    IUIAutomationElement *chatRoot = NULL;
    if (FAILED(IUIAutomation_ElementFromHandle(uia, meetingHwnd, &meetingRoot)) || !meetingRoot) {
        emit_json_fallback(clientStr, "chat_unavailable");
        goto cleanup;
    }

    NodeList chatNodes;
    node_list_init(&chatNodes);
    collect_uia_subtree(uia, walker, meetingRoot, NULL, 0, FALSE, FALSE, &chatNodes);
    chatRoot = meetingRoot;
    IUIAutomationElement_AddRef(chatRoot);

    UiaNode *composerNode = find_composer(&chatNodes, client);
    if (!composerNode && client == CLIENT_ZOOM && popoutCount == 1 && popoutIdx >= 0) {
        IUIAutomationElement *popEl = NULL;
        if (SUCCEEDED(IUIAutomation_ElementFromHandle(uia, ctx.windows[popoutIdx].hwnd, &popEl)) && popEl) {
            NodeList popNodes;
            node_list_init(&popNodes);
            collect_uia_subtree(uia, walker, popEl, NULL, 0, FALSE, FALSE, &popNodes);
            if (find_composer(&popNodes, CLIENT_ZOOM) != NULL) {
                node_list_free(&chatNodes);
                chatNodes = popNodes;
                IUIAutomationElement_Release(chatRoot);
                chatRoot = popEl;
                chatHwnd = ctx.windows[popoutIdx].hwnd;
                composerNode = find_composer(&chatNodes, CLIENT_ZOOM);
            } else {
                node_list_free(&popNodes);
                IUIAutomationElement_Release(popEl);
            }
        }
    }

    if (!composerNode) {
        if (detect_chat_disabled(&chatNodes)) {
            emit_json_fallback(clientStr, "chat_disabled");
            node_list_free(&chatNodes);
            goto cleanup_roots;
        }
        UiaNode *chatBtn = find_chat_button(&chatNodes, client);
        if (!chatBtn) {
            touchedFocus = 1;
            SetForegroundWindow(meetingHwnd);
            Sleep(200);
            node_list_free(&chatNodes);
            node_list_init(&chatNodes);
            collect_uia_subtree(uia, walker, meetingRoot, NULL, 0, FALSE, FALSE, &chatNodes);
            composerNode = find_composer(&chatNodes, client);
            chatBtn = find_chat_button(&chatNodes, client);
        }
        if (!composerNode) {
            if (!chatBtn) {
                emit_json_fallback(clientStr, "chat_unavailable");
                node_list_free(&chatNodes);
                goto cleanup_roots;
            }
            if (!chatBtn->enabled) {
                emit_json_fallback(clientStr, "chat_disabled");
                node_list_free(&chatNodes);
                goto cleanup_roots;
            }
            invoke_element(chatBtn->el);
            DWORD openDeadline = GetTickCount() + 2000;
            while (GetTickCount() < openDeadline) {
                Sleep(180);
                node_list_free(&chatNodes);
                node_list_init(&chatNodes);
                collect_uia_subtree(uia, walker, meetingRoot, NULL, 0, FALSE, FALSE, &chatNodes);
                composerNode = find_composer(&chatNodes, client);
                if (composerNode) break;
                if (detect_chat_disabled(&chatNodes)) {
                    emit_json_fallback(clientStr, "chat_disabled");
                    node_list_free(&chatNodes);
                    goto cleanup_roots;
                }
            }
        }
    }

    if (!composerNode) {
        emit_json_fallback(clientStr, detect_chat_disabled(&chatNodes) ? "chat_disabled" : "chat_unavailable");
        node_list_free(&chatNodes);
        goto cleanup_roots;
    }

    if (!composerNode->enabled || detect_chat_disabled(&chatNodes)) {
        emit_json_fallback(clientStr, "chat_disabled");
        node_list_free(&chatNodes);
        goto cleanup_roots;
    }

    IUIAutomationElement *composerEl = composerNode->el;
    IUIAutomationElement_AddRef(composerEl);

    if (client == CLIENT_ZOOM) {
        if (!ensure_zoom_public_destination(uia, walker, chatRoot, &chatNodes, composerNode)) {
            emit_json_fallback(clientStr, "private_chat_only");
            IUIAutomationElement_Release(composerEl);
            node_list_free(&chatNodes);
            goto cleanup_roots;
        }
    }

    wchar_t existingDraft[512];
    if (read_composer_draft(composerEl, existingDraft, 512)) {
        emit_json_fallback(clientStr, "draft_present");
        IUIAutomationElement_Release(composerEl);
        node_list_free(&chatNodes);
        goto cleanup_roots;
    }

    int baselineCount = 0, baselineFail = 0;
    count_notice_messages(uia, walker, chatRoot, composerEl, normNoticeW, &baselineCount, &baselineFail);

    touchedFocus = 1;
    if (!insert_notice_into_composer(chatHwnd, composerEl, noticeW, normNoticeW)) {
        if (read_composer_draft(composerEl, existingDraft, 512)) {
            emit_json_fallback(clientStr, "draft_present");
        } else {
            emit_json_fallback(clientStr, "chat_unavailable");
        }
        IUIAutomationElement_Release(composerEl);
        node_list_free(&chatNodes);
        goto cleanup_roots;
    }

    node_list_free(&chatNodes);
    node_list_init(&chatNodes);
    collect_uia_subtree(uia, walker, chatRoot, NULL, 0, FALSE, FALSE, &chatNodes);
    UiaNode *sendBtn = find_send_button(&chatNodes);
    if (sendBtn) {
        invoke_element(sendBtn->el);
    } else {
        SetForegroundWindow(chatHwnd);
        Sleep(80);
        IUIAutomationElement_SetFocus(composerEl);
        send_vk(VK_RETURN, FALSE);
    }
    node_list_free(&chatNodes);

    DWORD verifyMs = (DWORD)(timeoutMs < 2000 ? 2000 : (timeoutMs > 5000 ? 5000 : timeoutMs));
    DWORD deadline = GetTickCount() + verifyMs;
    int verified = 0;
    while (GetTickCount() < deadline) {
        Sleep(220);
        int afterCount = 0, afterFail = 0;
        count_notice_messages(uia, walker, chatRoot, composerEl, normNoticeW, &afterCount, &afterFail);
        wchar_t remaining[512];
        int cleared = !read_composer_draft(composerEl, remaining, 512);
        if (afterCount > baselineCount && !afterFail && cleared) {
            verified = 1;
            break;
        }
    }

    IUIAutomationElement_Release(composerEl);
    if (verified) {
        emit_json_posted(clientStr);
    } else {
        emit_json_fallback(clientStr, "delivery_uncertain");
    }

cleanup_roots:
    if (chatRoot) IUIAutomationElement_Release(chatRoot);
    if (meetingRoot) IUIAutomationElement_Release(meetingRoot);
cleanup:
    if (touchedFocus && prevForeground && IsWindow(prevForeground)) {
        SetForegroundWindow(prevForeground);
    }
    IUIAutomationTreeWalker_Release(walker);
    IUIAutomation_Release(uia);
    CoUninitialize();
    return 0;
}
