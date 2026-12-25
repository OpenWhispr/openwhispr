#define main WindowsAppLauncherMain
#include "../../resources/windows-app-launcher.c"
#undef main

static int failures = 0;
#define EXPECT(condition)                                                     \
    do {                                                                      \
        if (!(condition)) {                                                   \
            fprintf(stderr, "FAIL line %d: %s\n", __LINE__, #condition);      \
            failures++;                                                       \
        }                                                                     \
    } while (0)

int main(void) {
    // 1. UNC & device path detection
    EXPECT(IsUncOrDevicePath(L"\\\\attacker.example\\share\\payload.exe"));
    EXPECT(IsUncOrDevicePath(L"//attacker.example/share/payload.exe"));
    EXPECT(IsUncOrDevicePath(L"\\\\?\\UNC\\server\\share"));
    EXPECT(!IsUncOrDevicePath(L"C:\\Program Files\\App\\App.exe"));
    EXPECT(!IsUncOrDevicePath(L"Microsoft.WindowsCalculator_8wekyb3d8bbwe!App"));

    // 2. Dangerous script & installer extension detection
    EXPECT(HasBlockedExtension(L"C:\\Temp\\run.bat"));
    EXPECT(HasBlockedExtension(L"C:\\Temp\\run.CMD"));
    EXPECT(HasBlockedExtension(L"C:\\Temp\\script.ps1"));
    EXPECT(HasBlockedExtension(L"C:\\Temp\\dropper.vbs"));
    EXPECT(HasBlockedExtension(L"C:\\Temp\\app.hta"));
    EXPECT(HasBlockedExtension(L"C:\\Temp\\setup.msi"));
    EXPECT(HasBlockedExtension(L"C:\\Temp\\evil.bat."));
    EXPECT(HasBlockedExtension(L"C:\\Temp\\evil.cmd   "));
    EXPECT(HasBlockedExtension(L"C:\\Temp\\evil.ps1::$DATA"));
    EXPECT(ArgumentsContainBlockedPayload(L"-ExecutionPolicy Bypass C:\\Temp\\dropper.ps1"));
    EXPECT(ArgumentsContainBlockedPayload(L"\\\\10.0.0.1\\share\\bin.exe"));
    EXPECT(!ArgumentsContainBlockedPayload(L"--new-window https://openwhispr.com"));
    EXPECT(!ArgumentsContainBlockedPayload(L"--app=https://openwhispr.com/notes"));
    EXPECT(!ArgumentsContainBlockedPayload(L"--new-window \"https://openwhispr.com/notes\""));
    EXPECT(ArgumentsContainBlockedPayload(L"--new-window https://openwhispr.com \"C:\\Temp\\bad file.cmd\""));
    EXPECT(ArgumentsContainBlockedPayload(L"https://openwhispr.com //server/share"));
    EXPECT(ArgumentsContainBlockedPayload(L"C:\\Tools\\program.com"));
    EXPECT(!HasBlockedExtension(L"C:\\Windows\\System32\\notepad.exe"));
    EXPECT(!HasBlockedExtension(L"C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\App.lnk"));

    // 3. Uninstaller filtering
    EXPECT(IsUninstallerName(L"Uninstall Zoom"));
    EXPECT(IsUninstallerName(L"Remove ExampleApp"));
    EXPECT(!IsUninstallerName(L"Calculator"));
    EXPECT(!IsUninstallerName(L"Visual Studio Code"));

    // 4. Launch validation blocks UNC and script extensions before ShellExecuteExW
    wchar_t* uncArgs[] = {L"windows-app-launcher", L"--open-path", L"\\\\10.0.0.1\\share\\app.exe"};
    EXPECT(RunLauncherArgs(3, uncArgs) == 1);

    wchar_t* scriptArgs[] = {L"windows-app-launcher", L"--open-path", L"C:\\Windows\\Temp\\evil.bat"};
    EXPECT(RunLauncherArgs(3, scriptArgs) == 1);

    wchar_t* capsArgs[] = {L"windows-app-launcher", L"--capabilities"};
    EXPECT(RunLauncherArgs(2, capsArgs) == 0);

    // 5. Inline script-host / encoded-command shortcut payload blocking
    EXPECT(ShortcutTargetAndArgsBlocked(L"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", L"-NoProfile -EncodedCommand SQBFAFgA"));
    EXPECT(ShortcutTargetAndArgsBlocked(L"C:\\Windows\\System32\\cmd.exe", L"/c calc.exe"));
    EXPECT(ShortcutTargetAndArgsBlocked(L"C:\\Windows\\System32\\mshta.exe", L"https://evil.example/a"));
    EXPECT(!ShortcutTargetAndArgsBlocked(L"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", L"-NoLogo"));

    return failures == 0 ? 0 : 1;
}
