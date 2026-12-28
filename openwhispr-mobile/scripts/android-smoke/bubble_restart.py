#!/usr/bin/env python3
"""Check idle bubble recovery on a disposable Android 14 emulator with adb root."""
import os
import re
import subprocess
import time

package = 'com.gizmolabs.openwhispr.dev'
serial = os.environ.get('ANDROID_SERIAL', '')
if not re.fullmatch(r'emulator-\d+', serial):
    raise SystemExit('Set ANDROID_SERIAL to a disposable emulator.')


def shell(*args):
    return subprocess.check_output(
        ['adb', '-s', serial, 'shell', *args], text=True, timeout=10
    ).strip()


def idle_bubble():
    services = shell('dumpsys', 'activity', 'services', package)
    if '.MeetingCaptureService' in services or 'running' in shell('cmd', 'appops', 'get', package, 'RECORD_AUDIO'):
        raise SystemExit('Recording detected. Stop the test.')
    # Notification 472 should use specialUse alone, without the microphone service type.
    if not re.search(r'isForeground=true foregroundId=472 types=(?:0x)?40000000\b', services):
        return None
    for window in re.split(r'(?m)^  Window #\d+ ', shell('dumpsys', 'window', 'windows'))[1:]:
        if window.splitlines()[0].endswith(' ' + package + '}:') and 'isVisible=true' in window:
            return re.search(r'mDisplayId=(\d+)', window)[1]
    return None


if shell('getprop', 'ro.kernel.qemu') != '1' or shell('id', '-u') != '0':
    raise SystemExit('Use a disposable emulator with adb root enabled.')
display = idle_bubble()
if display is None:
    raise SystemExit('Enable the bubble and leave a blank editor focused with the keyboard open.')

pid = shell('pidof', package)
if not pid.isdigit() or shell('cat', f'/proc/{pid}/cmdline').split('\0')[0] != package:
    raise SystemExit('Could not identify the development app process.')
# Force-stop would also cancel the service restart that this test exercises.
shell('kill', '-9', pid)
deadline = time.monotonic() + 60
while time.monotonic() < deadline:
    time.sleep(0.5)
    if idle_bubble() == display and shell('pidof', package) != pid:
        time.sleep(2)
        if idle_bubble() == display:
            print(f'PASS: idle bubble returned on display {display}')
            break
else:
    raise SystemExit('The idle bubble did not return to the focused editor.')
