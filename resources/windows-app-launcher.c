/*
 * Windows Application & Folder Launcher Helper
 *
 * Indexes installed Windows applications across all three app ecosystems with zero
 * PowerShell dependency:
 *   1. Packaged Store / UWP / WinUI & Shell-registered apps (FOLDERID_AppsFolder -> PKEY_AppUserModel_ID)
 *   2. Start Menu .lnk shortcuts (FOLDERID_CommonPrograms & FOLDERID_Programs via IShellLinkW)
 *   3. Registry App Paths (HKCU & HKLM SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths)
 *
 * Launches resolved targets safely via ShellExecuteExW, enforcing UNC path blocks
 * and raw script/payload extension refusals.
 *
 * Compile (MSVC static CRT so clean Windows installs never require VCRUNTIME140.dll):
 *   cl /O2 /MT /nologo resources/windows-app-launcher.c /Fe:resources/bin/windows-app-launcher.exe ole32.lib oleaut32.lib shell32.lib shlwapi.lib advapi32.lib user32.lib uuid.lib
 * Compile (MinGW-w64):
 *   gcc -O2 resources/windows-app-launcher.c -o resources/bin/windows-app-launcher.exe -lole32 -loleaut32 -lshell32 -lshlwapi -ladvapi32 -luser32 -luuid
 */

#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0601
#endif
#define _CRT_SECURE_NO_WARNINGS
#define COBJMACROS
#define WIN32_LEAN_AND_MEAN

#include <windows.h>
#include <shellapi.h>
#include <shlobj.h>
#include <shobjidl.h>
#include <shlwapi.h>
#include <propkey.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

#ifdef _MSC_VER
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "oleaut32.lib")
#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "shlwapi.lib")
#pragma comment(lib, "advapi32.lib")
#pragma comment(lib, "user32.lib")
#pragma comment(lib, "uuid.lib")
#endif

static const GUID OW_FOLDERID_AppsFolder = {
    0x1e87508d, 0x89c2, 0x42f0, {0x8a, 0x7e, 0x64, 0x5a, 0x0f, 0x50, 0xca, 0x58}
};
static const GUID OW_FOLDERID_CommonPrograms = {
    0x0139d44e, 0x6afe, 0x49f2, {0x86, 0x90, 0x3d, 0xaf, 0xca, 0xe6, 0xff, 0xb8}
};
static const GUID OW_FOLDERID_Programs = {
    0xa77f5d77, 0x2e2b, 0x44c3, {0xa6, 0xa2, 0xab, 0xa6, 0x01, 0x05, 0x4a, 0x51}
};
static const GUID OW_BHID_EnumItems = {
    0x94f60519, 0x2850, 0x4924, {0xaa, 0x5a, 0xd1, 0x5e, 0x84, 0x86, 0x80, 0x39}
};
static const GUID OW_IID_IShellItem = {
    0x43826d1e, 0xe718, 0x42ee, {0xbc, 0x55, 0xa1, 0xe2, 0x61, 0xc3, 0x7b, 0xfe}
};
static const GUID OW_IID_IShellItem2 = {
    0x7e9fb0d3, 0x919f, 0x4307, {0xab, 0x2e, 0x9b, 0x18, 0x60, 0x31, 0x0c, 0x93}
};
static const GUID OW_IID_IEnumShellItems = {
    0x70629033, 0xe363, 0x4a28, {0xa5, 0x67, 0x0d, 0xb7, 0x80, 0x06, 0xe6, 0xd7}
};
static const GUID OW_CLSID_ShellLink = {
    0x00021401, 0x0000, 0x0000, {0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46}
};
static const GUID OW_IID_IShellLinkW = {
    0x000214f9, 0x0000, 0x0000, {0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46}
};
static const GUID OW_IID_IPersistFile = {
    0x0000010b, 0x0000, 0x0000, {0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46}
};
static const PROPERTYKEY OW_PKEY_AppUserModel_ID = {
    {0x9f4c2855, 0x9f79, 0x4b39, {0xa8, 0xd0, 0xe1, 0xd4, 0x2d, 0xe1, 0xd5, 0xf3}}, 5
};

static const wchar_t* BLOCKED_SCRIPT_EXTENSIONS[] = {
    L".bat", L".cmd", L".vbs", L".vbe", L".js", L".jse", L".wsf", L".wsh",
    L".ps1", L".psm1", L".psd1", L".hta", L".scr", L".reg", L".msi", L".msp",
    L".cpl", L".msc", L".jar", L".py", L".rb", L".sh", L".pif", L".com",
    L".scf", L".url", L".inf", L".diagcab", L".msix", L".appx", NULL
};

static BOOL IsUncOrDevicePath(const wchar_t* pathStr) {
    if (!pathStr || !pathStr[0]) return FALSE;
    if ((pathStr[0] == L'\\' || pathStr[0] == L'/') &&
        (pathStr[1] == L'\\' || pathStr[1] == L'/')) {
        return TRUE;
    }
    if (PathIsUNCW(pathStr)) return TRUE;
    return FALSE;
}

static void NormalizePathTailForExtCheck(const wchar_t* pathStr, wchar_t* outBuf, size_t outCap) {
    if (!outBuf || outCap == 0) return;
    outBuf[0] = L'\0';
    if (!pathStr || !pathStr[0]) return;

    while (*pathStr == L' ' || *pathStr == L'"') pathStr++;
    wcsncpy(outBuf, pathStr, outCap - 1);
    outBuf[outCap - 1] = L'\0';

    /* Strip NTFS Alternate Data Stream suffix (e.g. evil.bat::$DATA) after any drive prefix */
    size_t startColonSearch = (outBuf[0] != L'\0' && outBuf[1] == L':') ? 2 : 0;
    for (size_t i = startColonSearch; outBuf[i] != L'\0'; i++) {
        if (outBuf[i] == L':') {
            outBuf[i] = L'\0';
            break;
        }
    }

    size_t len = wcslen(outBuf);
    while (len > 0 && (outBuf[len - 1] == L' ' || outBuf[len - 1] == L'.' || outBuf[len - 1] == L'"')) {
        outBuf[--len] = L'\0';
    }
}

static BOOL HasBlockedExtension(const wchar_t* pathStr) {
    if (!pathStr || !pathStr[0]) return FALSE;
    wchar_t cleaned[MAX_PATH * 2];
    NormalizePathTailForExtCheck(pathStr, cleaned, sizeof(cleaned) / sizeof(wchar_t));
    if (!cleaned[0]) return FALSE;
    const wchar_t* ext = PathFindExtensionW(cleaned);
    if (!ext || !ext[0]) return FALSE;
    for (int i = 0; BLOCKED_SCRIPT_EXTENSIONS[i] != NULL; i++) {
        if (_wcsicmp(ext, BLOCKED_SCRIPT_EXTENSIONS[i]) == 0) {
            return TRUE;
        }
    }
    return FALSE;
}

static BOOL ArgumentsContainBlockedPayload(const wchar_t* argsStr) {
    if (!argsStr || !argsStr[0]) return FALSE;
    int count = 0;
    wchar_t** args = CommandLineToArgvW(argsStr, &count);
    if (!args) return TRUE;
    BOOL blocked = FALSE;
    for (int i = 0; i < count && !blocked; i++) {
        const wchar_t* arg = args[i];
        const wchar_t* url = arg;
        if (*arg == L'-') {
            const wchar_t* eq = wcschr(arg, L'=');
            if (eq) url = eq + 1;
        }
        // Treat a web address as one argument. A .com hostname isn't a local executable.
        if ((_wcsnicmp(url, L"https://", 8) == 0 || _wcsnicmp(url, L"http://", 7) == 0) &&
            !wcspbrk(arg, L"\\ \t\r\n\"") && UrlIsW(url, URLIS_URL)) continue;
        if (wcsstr(arg, L"\\\\") || wcsstr(arg, L"//")) {
            blocked = TRUE;
            break;
        }
        for (int j = 0; BLOCKED_SCRIPT_EXTENSIONS[j] != NULL; j++) {
            if (StrStrIW(arg, BLOCKED_SCRIPT_EXTENSIONS[j])) {
                blocked = TRUE;
                break;
            }
        }
    }
    LocalFree(args);
    return blocked;
}

static BOOL ShortcutTargetAndArgsBlocked(const wchar_t* targetPath, const wchar_t* argsStr) {
    if (ArgumentsContainBlockedPayload(argsStr)) return TRUE;
    if (!targetPath || !targetPath[0] || !argsStr || !argsStr[0]) return FALSE;

    const wchar_t* trimmedArgs = argsStr;
    while (*trimmedArgs == L' ' || *trimmedArgs == L'\t') trimmedArgs++;
    if (!*trimmedArgs) return FALSE;

    const wchar_t* base = PathFindFileNameW(targetPath);
    if (!base) base = targetPath;

    static const wchar_t* const BLOCKED_SCRIPT_HOSTS[] = {
        L"wscript.exe", L"wscript",
        L"cscript.exe", L"cscript",
        L"mshta.exe", L"mshta",
        L"regsvr32.exe", L"regsvr32",
        L"rundll32.exe", L"rundll32",
        NULL
    };
    for (int i = 0; BLOCKED_SCRIPT_HOSTS[i] != NULL; i++) {
        if (_wcsicmp(base, BLOCKED_SCRIPT_HOSTS[i]) == 0) {
            return TRUE;
        }
    }

    if (_wcsicmp(base, L"powershell.exe") == 0 || _wcsicmp(base, L"powershell") == 0 ||
        _wcsicmp(base, L"pwsh.exe") == 0 || _wcsicmp(base, L"pwsh") == 0) {
        if (StrStrIW(trimmedArgs, L"-enc") != NULL ||
            StrStrIW(trimmedArgs, L"-command") != NULL ||
            StrStrIW(trimmedArgs, L"-c ") != NULL ||
            StrStrIW(trimmedArgs, L"/c ") != NULL) {
            return TRUE;
        }
    }
    if (_wcsicmp(base, L"cmd.exe") == 0 || _wcsicmp(base, L"cmd") == 0) {
        if (StrStrIW(trimmedArgs, L"/c") != NULL || StrStrIW(trimmedArgs, L"/k") != NULL) {
            return TRUE;
        }
    }
    return FALSE;
}

static BOOL IsUninstallerName(const wchar_t* displayName) {
    if (!displayName || !displayName[0]) return FALSE;
    if (_wcsnicmp(displayName, L"uninstall", 9) == 0) return TRUE;
    if (_wcsnicmp(displayName, L"remove ", 7) == 0) return TRUE;
    if (StrStrIW(displayName, L"uninstall") != NULL) return TRUE;
    return FALSE;
}

static void PrintJsonEscapedWide(const wchar_t* wstr) {
    if (!wstr) {
        printf("null");
        return;
    }
    int utf8Len = WideCharToMultiByte(CP_UTF8, 0, wstr, -1, NULL, 0, NULL, NULL);
    if (utf8Len <= 0) {
        printf("\"\"");
        return;
    }
    char* buf = (char*)malloc((size_t)utf8Len);
    if (!buf) {
        printf("\"\"");
        return;
    }
    WideCharToMultiByte(CP_UTF8, 0, wstr, -1, buf, utf8Len, NULL, NULL);
    putchar('"');
    for (int i = 0; buf[i] != '\0'; i++) {
        unsigned char c = (unsigned char)buf[i];
        switch (c) {
            case '"': printf("\\\""); break;
            case '\\': printf("\\\\"); break;
            case '\b': printf("\\b"); break;
            case '\f': printf("\\f"); break;
            case '\n': printf("\\n"); break;
            case '\r': printf("\\r"); break;
            case '\t': printf("\\t"); break;
            default:
                if (c < 0x20) {
                    printf("\\u%04x", (unsigned int)c);
                } else {
                    putchar((int)c);
                }
                break;
        }
    }
    putchar('"');
    free(buf);
}

static void EmitCatalogRecord(
    BOOL* firstItem,
    const char* source,
    const wchar_t* displayName,
    const wchar_t* aumid,
    const wchar_t* targetPath,
    const wchar_t* shortcutPath
) {
    if (!*firstItem) {
        putchar(',');
    }
    *firstItem = FALSE;
    printf("{\"source\":\"%s\",\"displayName\":", source);
    PrintJsonEscapedWide(displayName);
    printf(",\"aumid\":");
    PrintJsonEscapedWide(aumid);
    printf(",\"path\":");
    PrintJsonEscapedWide(targetPath);
    printf(",\"shortcutPath\":");
    PrintJsonEscapedWide(shortcutPath);
    putchar('}');
}

static void EnumerateAppsFolder(BOOL* firstItem) {
    IShellItem* appsFolder = NULL;
    HRESULT hr = SHGetKnownFolderItem(
        &OW_FOLDERID_AppsFolder,
        KF_FLAG_DEFAULT,
        NULL,
        &OW_IID_IShellItem,
        (void**)&appsFolder
    );
    if (FAILED(hr) || !appsFolder) return;

    IEnumShellItems* enumerator = NULL;
    hr = IShellItem_BindToHandler(
        appsFolder,
        NULL,
        &OW_BHID_EnumItems,
        &OW_IID_IEnumShellItems,
        (void**)&enumerator
    );
    if (SUCCEEDED(hr) && enumerator) {
        IShellItem* child = NULL;
        ULONG fetched = 0;
        while (IEnumShellItems_Next(enumerator, 1, &child, &fetched) == S_OK && child) {
            LPWSTR displayName = NULL;
            LPWSTR aumid = NULL;
            if (SUCCEEDED(IShellItem_GetDisplayName(child, SIGDN_NORMALDISPLAY, &displayName)) &&
                displayName && displayName[0] && !IsUninstallerName(displayName)) {
                IShellItem2* child2 = NULL;
                if (SUCCEEDED(IShellItem_QueryInterface(child, &OW_IID_IShellItem2, (void**)&child2)) && child2) {
                    IShellItem2_GetString(child2, &OW_PKEY_AppUserModel_ID, &aumid);
                    IShellItem2_Release(child2);
                }
                if (aumid && aumid[0] && !IsUncOrDevicePath(aumid) && !HasBlockedExtension(aumid)) {
                    EmitCatalogRecord(firstItem, "appsFolder", displayName, aumid, NULL, NULL);
                }
            }
            if (aumid) CoTaskMemFree(aumid);
            if (displayName) CoTaskMemFree(displayName);
            IShellItem_Release(child);
            child = NULL;
        }
        IEnumShellItems_Release(enumerator);
    }

    IShellItem_Release(appsFolder);
}

static void WalkStartMenuFolder(
    const wchar_t* dirPath,
    int depth,
    IShellLinkW* shellLink,
    IPersistFile* persistFile,
    BOOL* firstItem
) {
    if (depth > 6 || !dirPath || !dirPath[0]) return;
    wchar_t pattern[MAX_PATH * 2];
    _snwprintf(pattern, (sizeof(pattern) / sizeof(wchar_t)) - 1, L"%s\\*", dirPath);
    pattern[(sizeof(pattern) / sizeof(wchar_t)) - 1] = L'\0';

    WIN32_FIND_DATAW fd;
    HANDLE hFind = FindFirstFileW(pattern, &fd);
    if (hFind == INVALID_HANDLE_VALUE) return;

    do {
        if (wcscmp(fd.cFileName, L".") == 0 || wcscmp(fd.cFileName, L"..") == 0) continue;
        wchar_t fullPath[MAX_PATH * 2];
        _snwprintf(fullPath, (sizeof(fullPath) / sizeof(wchar_t)) - 1, L"%s\\%s", dirPath, fd.cFileName);
        fullPath[(sizeof(fullPath) / sizeof(wchar_t)) - 1] = L'\0';

        if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
            if (!(fd.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) {
                WalkStartMenuFolder(fullPath, depth + 1, shellLink, persistFile, firstItem);
            }
            continue;
        }

        const wchar_t* ext = PathFindExtensionW(fd.cFileName);
        if (!ext || _wcsicmp(ext, L".lnk") != 0) continue;

        wchar_t stem[MAX_PATH];
        wcsncpy(stem, fd.cFileName, MAX_PATH - 1);
        stem[MAX_PATH - 1] = L'\0';
        PathRemoveExtensionW(stem);
        if (!stem[0] || IsUninstallerName(stem)) continue;

        wchar_t resolvedTarget[MAX_PATH * 2];
        wchar_t linkArgs[MAX_PATH * 2];
        resolvedTarget[0] = L'\0';
        linkArgs[0] = L'\0';
        if (shellLink && persistFile && SUCCEEDED(IPersistFile_Load(persistFile, fullPath, STGM_READ))) {
            WIN32_FIND_DATAW targetData;
            if (IShellLinkW_GetPath(
                    shellLink,
                    resolvedTarget,
                    (int)(sizeof(resolvedTarget) / sizeof(wchar_t)),
                    &targetData,
                    SLGP_RAWPATH) == S_OK && resolvedTarget[0]) {
                wchar_t expanded[MAX_PATH * 2];
                if (ExpandEnvironmentStringsW(resolvedTarget, expanded, (DWORD)(sizeof(expanded) / sizeof(wchar_t))) > 0) {
                    wcsncpy(resolvedTarget, expanded, (sizeof(resolvedTarget) / sizeof(wchar_t)) - 1);
                    resolvedTarget[(sizeof(resolvedTarget) / sizeof(wchar_t)) - 1] = L'\0';
                }
            } else {
                resolvedTarget[0] = L'\0';
            }
            IShellLinkW_GetArguments(shellLink, linkArgs, (int)(sizeof(linkArgs) / sizeof(wchar_t)));
        }

        if (!resolvedTarget[0] ||
            IsUncOrDevicePath(resolvedTarget) ||
            HasBlockedExtension(resolvedTarget) ||
            ShortcutTargetAndArgsBlocked(resolvedTarget, linkArgs)) {
            continue;
        }

        EmitCatalogRecord(
            firstItem,
            "startMenu",
            stem,
            NULL,
            resolvedTarget[0] ? resolvedTarget : NULL,
            fullPath
        );
    } while (FindNextFileW(hFind, &fd));

    FindClose(hFind);
}

static void EnumerateStartMenu(BOOL* firstItem) {
    IShellLinkW* shellLink = NULL;
    IPersistFile* persistFile = NULL;
    if (SUCCEEDED(CoCreateInstance(
            &OW_CLSID_ShellLink,
            NULL,
            CLSCTX_INPROC_SERVER,
            &OW_IID_IShellLinkW,
            (void**)&shellLink)) && shellLink) {
        IShellLinkW_QueryInterface(shellLink, &OW_IID_IPersistFile, (void**)&persistFile);
    }

    const GUID* folders[2] = {&OW_FOLDERID_Programs, &OW_FOLDERID_CommonPrograms};
    for (int i = 0; i < 2; i++) {
        PWSTR folderPath = NULL;
        if (SUCCEEDED(SHGetKnownFolderPath(folders[i], KF_FLAG_DEFAULT, NULL, &folderPath)) && folderPath) {
            WalkStartMenuFolder(folderPath, 0, shellLink, persistFile, firstItem);
            CoTaskMemFree(folderPath);
        }
    }

    if (persistFile) IPersistFile_Release(persistFile);
    if (shellLink) IShellLinkW_Release(shellLink);
}

static void EnumerateRegistryAppPathsForRoot(HKEY rootKey, BOOL* firstItem) {
    HKEY hAppPaths = NULL;
    if (RegOpenKeyExW(
            rootKey,
            L"SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths",
            0,
            KEY_READ,
            &hAppPaths) != ERROR_SUCCESS) {
        return;
    }

    DWORD index = 0;
    wchar_t subkeyName[MAX_PATH];
    DWORD subkeyLen = MAX_PATH;
    while (RegEnumKeyExW(hAppPaths, index, subkeyName, &subkeyLen, NULL, NULL, NULL, NULL) == ERROR_SUCCESS) {
        index++;
        subkeyLen = MAX_PATH;

        HKEY hEntry = NULL;
        if (RegOpenKeyExW(hAppPaths, subkeyName, 0, KEY_READ, &hEntry) != ERROR_SUCCESS) {
            continue;
        }

        wchar_t rawVal[MAX_PATH * 2];
        DWORD valBytes = sizeof(rawVal) - sizeof(wchar_t);
        DWORD valType = 0;
        LONG qRes = RegQueryValueExW(hEntry, NULL, NULL, &valType, (LPBYTE)rawVal, &valBytes);
        RegCloseKey(hEntry);

        if (qRes != ERROR_SUCCESS || (valType != REG_SZ && valType != REG_EXPAND_SZ)) {
            continue;
        }
        rawVal[valBytes / sizeof(wchar_t)] = L'\0';
        PathRemoveArgsW(rawVal);
        PathUnquoteSpacesW(rawVal);

        wchar_t expanded[MAX_PATH * 2];
        if (ExpandEnvironmentStringsW(rawVal, expanded, (DWORD)(sizeof(expanded) / sizeof(wchar_t))) == 0) {
            continue;
        }
        if (!expanded[0] || IsUncOrDevicePath(expanded) || HasBlockedExtension(expanded)) {
            continue;
        }
        if (GetFileAttributesW(expanded) == INVALID_FILE_ATTRIBUTES) {
            continue;
        }

        wchar_t stem[MAX_PATH];
        wcsncpy(stem, subkeyName, MAX_PATH - 1);
        stem[MAX_PATH - 1] = L'\0';
        PathRemoveExtensionW(stem);
        if (!stem[0] || IsUninstallerName(stem)) continue;

        EmitCatalogRecord(firstItem, "appPaths", stem, NULL, expanded, NULL);
    }

    RegCloseKey(hAppPaths);
}

static int PrintLaunchFailure(const char* errorCode, DWORD winErr) {
    printf("{\"ok\":false,\"error\":\"%s\",\"win32Error\":%lu}\n", errorCode, (unsigned long)winErr);
    fflush(stdout);
    return 1;
}

static int PrintLaunchSuccess(void) {
    printf("{\"ok\":true}\n");
    fflush(stdout);
    return 0;
}

static int ValidateSafeTargetForLaunch(const wchar_t* targetPath, BOOL expectDirectory) {
    if (!targetPath || !targetPath[0]) {
        return PrintLaunchFailure("invalid_target", 0);
    }
    if (IsUncOrDevicePath(targetPath)) {
        return PrintLaunchFailure("unc_path_refused", 0);
    }
    if (!expectDirectory && HasBlockedExtension(targetPath)) {
        return PrintLaunchFailure("script_extension_refused", 0);
    }
    DWORD attrs = GetFileAttributesW(targetPath);
    if (attrs == INVALID_FILE_ATTRIBUTES) {
        return PrintLaunchFailure("target_not_found", GetLastError());
    }
    BOOL isDir = (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0;
    if (expectDirectory && !isDir) {
        return PrintLaunchFailure("not_a_folder", 0);
    }
    if (!expectDirectory && isDir) {
        return PrintLaunchFailure("not_an_executable", 0);
    }
    return -1;
}

static int LaunchAumid(const wchar_t* aumid, BOOL background) {
    if (!aumid || !aumid[0]) {
        return PrintLaunchFailure("invalid_target", 0);
    }
    if (IsUncOrDevicePath(aumid) || HasBlockedExtension(aumid)) {
        return PrintLaunchFailure("script_extension_refused", 0);
    }

    wchar_t shellUri[MAX_PATH * 2];
    _snwprintf(shellUri, (sizeof(shellUri) / sizeof(wchar_t)) - 1, L"shell:AppsFolder\\%s", aumid);
    shellUri[(sizeof(shellUri) / sizeof(wchar_t)) - 1] = L'\0';

    SHELLEXECUTEINFOW sei;
    ZeroMemory(&sei, sizeof(sei));
    sei.cbSize = sizeof(sei);
    sei.fMask = SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI;
    sei.lpVerb = L"open";
    sei.lpFile = shellUri;
    sei.nShow = background ? SW_SHOWNOACTIVATE : SW_SHOWNORMAL;

    if (!ShellExecuteExW(&sei)) {
        return PrintLaunchFailure("launch_failed", GetLastError());
    }
    return PrintLaunchSuccess();
}

static int LaunchExecutableOrShortcut(const wchar_t* targetPath, BOOL background) {
    int validation = ValidateSafeTargetForLaunch(targetPath, FALSE);
    if (validation != -1) return validation;

    wchar_t cleaned[MAX_PATH * 2];
    NormalizePathTailForExtCheck(targetPath, cleaned, sizeof(cleaned) / sizeof(wchar_t));
    const wchar_t* ext = PathFindExtensionW(cleaned);
    if (ext && _wcsicmp(ext, L".lnk") == 0) {
        IShellLinkW* shellLink = NULL;
        IPersistFile* persistFile = NULL;
        wchar_t resolvedTarget[MAX_PATH * 2];
        wchar_t linkArgs[MAX_PATH * 2];
        resolvedTarget[0] = L'\0';
        linkArgs[0] = L'\0';

        if (SUCCEEDED(CoCreateInstance(
                &OW_CLSID_ShellLink,
                NULL,
                CLSCTX_INPROC_SERVER,
                &OW_IID_IShellLinkW,
                (void**)&shellLink)) && shellLink) {
            if (SUCCEEDED(IShellLinkW_QueryInterface(shellLink, &OW_IID_IPersistFile, (void**)&persistFile)) &&
                persistFile &&
                SUCCEEDED(IPersistFile_Load(persistFile, cleaned, STGM_READ))) {
                WIN32_FIND_DATAW targetData;
                if (IShellLinkW_GetPath(
                        shellLink,
                        resolvedTarget,
                        (int)(sizeof(resolvedTarget) / sizeof(wchar_t)),
                        &targetData,
                        SLGP_RAWPATH) == S_OK && resolvedTarget[0]) {
                    wchar_t expanded[MAX_PATH * 2];
                    if (ExpandEnvironmentStringsW(
                            resolvedTarget,
                            expanded,
                            (DWORD)(sizeof(expanded) / sizeof(wchar_t))) > 0) {
                        wcsncpy(resolvedTarget, expanded, (sizeof(resolvedTarget) / sizeof(wchar_t)) - 1);
                        resolvedTarget[(sizeof(resolvedTarget) / sizeof(wchar_t)) - 1] = L'\0';
                    }
                } else {
                    resolvedTarget[0] = L'\0';
                }
                IShellLinkW_GetArguments(shellLink, linkArgs, (int)(sizeof(linkArgs) / sizeof(wchar_t)));
            }
        }
        if (persistFile) IPersistFile_Release(persistFile);
        if (shellLink) IShellLinkW_Release(shellLink);

        if (!resolvedTarget[0]) {
            return PrintLaunchFailure("invalid_target", 0);
        }
        if (ShortcutTargetAndArgsBlocked(resolvedTarget, linkArgs)) {
            return PrintLaunchFailure("script_extension_refused", 0);
        }
        int innerValidation = ValidateSafeTargetForLaunch(resolvedTarget, FALSE);
        if (innerValidation != -1) return innerValidation;
    }

    SHELLEXECUTEINFOW sei;
    ZeroMemory(&sei, sizeof(sei));
    sei.cbSize = sizeof(sei);
    sei.fMask = SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI;
    sei.lpVerb = L"open";
    sei.lpFile = targetPath;
    sei.nShow = background ? SW_SHOWNOACTIVATE : SW_SHOWNORMAL;

    if (!ShellExecuteExW(&sei)) {
        return PrintLaunchFailure("launch_failed", GetLastError());
    }
    return PrintLaunchSuccess();
}

static int LaunchFolderInExplorer(const wchar_t* folderPath, BOOL background) {
    int validation = ValidateSafeTargetForLaunch(folderPath, TRUE);
    if (validation != -1) return validation;

    wchar_t winDir[MAX_PATH];
    UINT len = GetWindowsDirectoryW(winDir, MAX_PATH);
    if (len == 0 || len >= MAX_PATH - 16) {
        return PrintLaunchFailure("launch_failed", GetLastError());
    }

    wchar_t explorerExe[MAX_PATH];
    _snwprintf(explorerExe, MAX_PATH - 1, L"%s\\explorer.exe", winDir);
    explorerExe[MAX_PATH - 1] = L'\0';

    wchar_t quotedArg[MAX_PATH * 2];
    _snwprintf(quotedArg, (sizeof(quotedArg) / sizeof(wchar_t)) - 1, L"\"%s\"", folderPath);
    quotedArg[(sizeof(quotedArg) / sizeof(wchar_t)) - 1] = L'\0';

    SHELLEXECUTEINFOW sei;
    ZeroMemory(&sei, sizeof(sei));
    sei.cbSize = sizeof(sei);
    sei.fMask = SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI;
    sei.lpVerb = L"open";
    sei.lpFile = explorerExe;
    sei.lpParameters = quotedArg;
    sei.nShow = background ? SW_SHOWNOACTIVATE : SW_SHOWNORMAL;

    if (!ShellExecuteExW(&sei)) {
        return PrintLaunchFailure("launch_failed", GetLastError());
    }
    return PrintLaunchSuccess();
}

static int RunLauncherArgs(int argc, wchar_t** argv) {
    if (argc < 2) {
        return PrintLaunchFailure("missing_subcommand", 0);
    }

    if (wcscmp(argv[1], L"--capabilities") == 0) {
        printf("app-launcher-v1\n");
        fflush(stdout);
        return 0;
    }

    BOOL background = FALSE;
    for (int i = 2; i < argc; i++) {
        if (wcscmp(argv[i], L"--background") == 0) {
            background = TRUE;
        }
    }

    HRESULT hr = CoInitializeEx(NULL, COINIT_APARTMENTTHREADED);
    BOOL comInitialized = SUCCEEDED(hr);

    int exitCode = 2;
    if (wcscmp(argv[1], L"--catalog") == 0) {
        BOOL firstItem = TRUE;
        putchar('[');
        EnumerateAppsFolder(&firstItem);
        EnumerateStartMenu(&firstItem);
        EnumerateRegistryAppPathsForRoot(HKEY_CURRENT_USER, &firstItem);
        EnumerateRegistryAppPathsForRoot(HKEY_LOCAL_MACHINE, &firstItem);
        printf("]\n");
        fflush(stdout);
        exitCode = 0;
    } else if (wcscmp(argv[1], L"--open-aumid") == 0) {
        exitCode = argc >= 3 ? LaunchAumid(argv[2], background) : PrintLaunchFailure("missing_target", 0);
    } else if (wcscmp(argv[1], L"--open-path") == 0) {
        exitCode = argc >= 3 ? LaunchExecutableOrShortcut(argv[2], background) : PrintLaunchFailure("missing_target", 0);
    } else if (wcscmp(argv[1], L"--open-folder") == 0) {
        exitCode = argc >= 3 ? LaunchFolderInExplorer(argv[2], background) : PrintLaunchFailure("missing_target", 0);
    } else {
        exitCode = PrintLaunchFailure("unknown_subcommand", 0);
    }

    if (comInitialized) {
        CoUninitialize();
    }
    return exitCode;
}

int main(int argc, char** argv) {
    (void)argc;
    (void)argv;
    SetConsoleOutputCP(CP_UTF8);
    int wargc = 0;
    LPWSTR* wargv = CommandLineToArgvW(GetCommandLineW(), &wargc);
    if (!wargv) {
        return PrintLaunchFailure("command_line_parse_failed", GetLastError());
    }
    int code = RunLauncherArgs(wargc, wargv);
    LocalFree(wargv);
    return code;
}
