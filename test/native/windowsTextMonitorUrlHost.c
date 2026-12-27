#define main WindowsTextMonitorMain
#include "../../resources/windows-text-monitor.c"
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

static void expect_host(const WCHAR *input, const WCHAR *expected) {
    WCHAR host[MAX_HOST_CHARS];
    int ok = extract_url_host(input, host, MAX_HOST_CHARS);
    if (!expected) {
        EXPECT(!ok);
        return;
    }
    EXPECT(ok);
    if (ok) {
        EXPECT(wcscmp(host, expected) == 0);
    }
}

int main(void) {
    // Standard HTTP(S) and schemeless Chromium omnibox URLs
    expect_host(L"https://mail.google.com/mail/u/0/#inbox", L"mail.google.com");
    expect_host(L"http://example.com:8080/path?q=1", L"example.com");
    expect_host(L"HTTPS://WWW.GITHUB.COM/OpenWhispr/openwhispr", L"WWW.GITHUB.COM");
    expect_host(L"mail.google.com/mail/u/0/#inbox", L"mail.google.com");
    expect_host(L"example.com:8443/path", L"example.com");
    expect_host(L"https://user:pass@mail.google.com:443/path", L"mail.google.com");
    expect_host(L"https://example.com/@user", L"example.com");
    expect_host(L"https://example.com?email=bob@slack.com", L"example.com");
    expect_host(L"https://m\u00fcnchen.de/path", L"m\u00fcnchen.de");

    // Non-HTTP(S) schemes and spoofed @ payloads must be rejected
    expect_host(L"data:,bob@mail.google.com", NULL);
    expect_host(L"mailto:bob@slack.com", NULL);
    expect_host(L"bob@mail.google.com", NULL);
    expect_host(L"email bob@slack.com", NULL);
    expect_host(L"https://bad user@mail.google.com", NULL);
    expect_host(L"about:blank", NULL);
    expect_host(L"about:newtab", NULL);
    expect_host(L"chrome://settings", NULL);
    expect_host(L"edge://newtab", NULL);
    expect_host(L"file:///C:/Users/test/index.html", NULL);
    expect_host(L"view-source:https://mail.google.com", NULL);
    expect_host(L"javascript:alert(1)", NULL);

    // Invalid hosts, whitespace/control chars, IPv6 brackets, dotless labels
    expect_host(NULL, NULL);
    expect_host(L"", NULL);
    expect_host(L"https://", NULL);
    expect_host(L" https://mail.google.com", NULL);
    expect_host(L"https://mail.google.com\r\n", NULL);
    expect_host(L"how to cook rice", NULL);
    expect_host(L"http://[::1]:8080/", NULL);
    expect_host(L"http://localhost:3000/", NULL);
    expect_host(L"chrome", NULL);
    expect_host(L"https://example.com:notaport/", NULL);
    expect_host(L"example.com:notaport/", NULL);

    // Overlong host (>= MAX_HOST_CHARS) rejected
    WCHAR overlong[MAX_HOST_CHARS + 16];
    for (size_t i = 0; i < MAX_HOST_CHARS + 5; i++) overlong[i] = L'a';
    overlong[10] = L'.';
    overlong[MAX_HOST_CHARS + 5] = L'\0';
    expect_host(overlong, NULL);

    // HWND hex argument parsing and --url-host CLI validation
    HWND hwnd = NULL;
    EXPECT(parse_hwnd_arg("00001A2B", &hwnd) && hwnd == (HWND)(uintptr_t)0x1A2B);
    EXPECT(parse_hwnd_arg("1a2b", &hwnd) && hwnd == (HWND)(uintptr_t)0x1A2B);
    EXPECT(!parse_hwnd_arg(NULL, &hwnd));
    EXPECT(!parse_hwnd_arg("", &hwnd));
    EXPECT(!parse_hwnd_arg("0", &hwnd));
    EXPECT(!parse_hwnd_arg("00000000", &hwnd));
    EXPECT(!parse_hwnd_arg("-1", &hwnd));
    EXPECT(!parse_hwnd_arg("1A2Bxyz", &hwnd));

    // Missing or invalid HWND exits 1 immediately without entering monitor mode
    char *missingArg[] = {"windows-text-monitor", "--url-host", NULL};
    EXPECT(WindowsTextMonitorMain(2, missingArg) == 1);
    char *zeroArg[] = {"windows-text-monitor", "--url-host", "0", NULL};
    EXPECT(WindowsTextMonitorMain(3, zeroArg) == 1);

    return failures == 0 ? 0 : 1;
}
