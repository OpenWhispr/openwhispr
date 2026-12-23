/**
 * Linux Key Listener for Push-to-Talk
 *
 * Uses the evdev subsystem to detect key up/down events across all keyboards.
 * Accepts a hotkey string as command line argument (same format as Windows variant).
 * Outputs "KEY_DOWN" and "KEY_UP" to stdout.
 */

#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/input.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <strings.h>
#include <sys/epoll.h>
#include <sys/inotify.h>
#include <sys/ioctl.h>
#include <unistd.h>

#define MAX_DEVICES    64
#define MAX_EVENTS     16
#define INPUT_DIR      "/dev/input"
#define KEY_BITS_SIZE  (KEY_MAX / 8 + 1)

/* Its own exit code, so linuxKeyManager.js reads a hotkey this listener can't
 * watch apart from a listener that failed to run, and doesn't start it again. */
#define EXIT_UNRECOGNIZED_KEY 2
#define EXIT_INPUT_ACCESS_DENIED 3

static volatile sig_atomic_t running = 1;
static int hotkey_active = 0;

enum modifier_side { OPTIONAL, EITHER_SIDE, RIGHT_SIDE };
enum modifier_kind { CTRL, ALT, SHIFT, SUPER, MODIFIER_COUNT };
static struct {
    int left, right;
    enum modifier_side required;
} modifiers[MODIFIER_COUNT] = {
    [CTRL] = { KEY_LEFTCTRL, KEY_RIGHTCTRL, OPTIONAL },
    [ALT] = { KEY_LEFTALT, KEY_RIGHTALT, OPTIONAL },
    [SHIFT] = { KEY_LEFTSHIFT, KEY_RIGHTSHIFT, OPTIONAL },
    [SUPER] = { KEY_LEFTMETA, KEY_RIGHTMETA, OPTIONAL },
};
static int target_key = 0;

static unsigned char held_keys[KEY_BITS_SIZE];

static int device_fds[MAX_DEVICES];
static int device_count = 0;
static int permission_denied_count = 0;
static int epoll_fd = -1;

static void signal_handler(int sig) {
    (void)sig;
    running = 0;
}

static int has_key(const unsigned char *bits, int code) {
    return (bits[code / 8] >> (code % 8)) & 1;
}

static void set_key(int code, int pressed) {
    if (pressed)
        held_keys[code / 8] |= (1 << (code % 8));
    else
        held_keys[code / 8] &= ~(1 << (code % 8));
}

static int is_required_modifier(int code) {
    for (int i = 0; i < MODIFIER_COUNT; i++) {
        if (modifiers[i].required == OPTIONAL) continue;
        if (modifiers[i].right == code ||
            (modifiers[i].required == EITHER_SIDE && modifiers[i].left == code)) return 1;
    }
    return 0;
}

static int has_modifier_key(const unsigned char *bits, int index) {
    return has_key(bits, modifiers[index].right) ||
           (modifiers[index].required == EITHER_SIDE && has_key(bits, modifiers[index].left));
}

static int modifiers_satisfied(const unsigned char *bits) {
    for (int i = 0; i < MODIFIER_COUNT; i++) {
        if (modifiers[i].required != OPTIONAL && !has_modifier_key(bits, i)) return 0;
    }
    return 1;
}

/* Desktop screenshot and SysRq chords share KEY_SYSRQ with extra modifiers. */
static int has_extra_modifier(const unsigned char *bits) {
    for (int i = 0; i < MODIFIER_COUNT; i++) {
        if (modifiers[i].required != OPTIONAL) continue;
        if (has_key(bits, modifiers[i].left) || has_key(bits, modifiers[i].right)) return 1;
    }
    return 0;
}

/* HotkeyInput stores both physical Enter keys as the accelerator "Enter". */
static int has_target_key(const unsigned char *bits) {
    return target_key && (has_key(bits, target_key) ||
                          (target_key == KEY_ENTER && has_key(bits, KEY_KPENTER)));
}

static int hotkey_satisfied(const unsigned char *bits) {
    return modifiers_satisfied(bits) && (!target_key || has_target_key(bits));
}

static void emit_key_down(void) {
    if (!hotkey_active) {
        hotkey_active = 1;
        printf("KEY_DOWN\n");
        fflush(stdout);
    }
}

static void emit_key_up(void) {
    if (hotkey_active) {
        hotkey_active = 0;
        printf("KEY_UP\n");
        fflush(stdout);
    }
}

struct key_name {
    const char *name;
    int code;
};

/* The named keys the hotkey picker (HotkeyInput.tsx) stores, plus Electron's
 * accelerator aliases for them, matched ignoring case. Single characters are
 * mapped in map_key_name. */
static const struct key_name KEY_NAMES[] = {
    { "F1", KEY_F1 },   { "F2", KEY_F2 },   { "F3", KEY_F3 },   { "F4", KEY_F4 },
    { "F5", KEY_F5 },   { "F6", KEY_F6 },   { "F7", KEY_F7 },   { "F8", KEY_F8 },
    { "F9", KEY_F9 },   { "F10", KEY_F10 }, { "F11", KEY_F11 }, { "F12", KEY_F12 },
    { "F13", KEY_F13 }, { "F14", KEY_F14 }, { "F15", KEY_F15 }, { "F16", KEY_F16 },
    { "F17", KEY_F17 }, { "F18", KEY_F18 }, { "F19", KEY_F19 }, { "F20", KEY_F20 },
    { "F21", KEY_F21 }, { "F22", KEY_F22 }, { "F23", KEY_F23 }, { "F24", KEY_F24 },

    { "Space", KEY_SPACE },
    { "Escape", KEY_ESC },          { "Esc", KEY_ESC },
    { "Tab", KEY_TAB },
    { "Enter", KEY_ENTER },         { "Return", KEY_ENTER },
    { "Backspace", KEY_BACKSPACE },
    { "Delete", KEY_DELETE },       { "Del", KEY_DELETE },
    { "Insert", KEY_INSERT },       { "Ins", KEY_INSERT },
    { "Home", KEY_HOME },
    { "End", KEY_END },
    { "PageUp", KEY_PAGEUP },
    { "PageDown", KEY_PAGEDOWN },
    { "Up", KEY_UP },               { "ArrowUp", KEY_UP },
    { "Down", KEY_DOWN },           { "ArrowDown", KEY_DOWN },
    { "Left", KEY_LEFT },           { "ArrowLeft", KEY_LEFT },
    { "Right", KEY_RIGHT },         { "ArrowRight", KEY_RIGHT },
    { "Pause", KEY_PAUSE },
    { "PrintScreen", KEY_SYSRQ },   { "Print", KEY_SYSRQ },
    { "ScrollLock", KEY_SCROLLLOCK },
    { "NumLock", KEY_NUMLOCK },
    { "CapsLock", KEY_CAPSLOCK },
    { "Backquote", KEY_GRAVE },

    { "num0", KEY_KP0 }, { "num1", KEY_KP1 }, { "num2", KEY_KP2 }, { "num3", KEY_KP3 },
    { "num4", KEY_KP4 }, { "num5", KEY_KP5 }, { "num6", KEY_KP6 }, { "num7", KEY_KP7 },
    { "num8", KEY_KP8 }, { "num9", KEY_KP9 },
    { "numdec", KEY_KPDOT },
    { "numadd", KEY_KPPLUS },
    { "numsub", KEY_KPMINUS },
    { "nummult", KEY_KPASTERISK },
    { "numdiv", KEY_KPSLASH },

    { "MediaPlayPause", KEY_PLAYPAUSE },
    { "MediaStop", KEY_STOPCD },
    { "MediaNextTrack", KEY_NEXTSONG },
    { "MediaPreviousTrack", KEY_PREVIOUSSONG },
    { "VolumeUp", KEY_VOLUMEUP },
    { "VolumeDown", KEY_VOLUMEDOWN },
    { "VolumeMute", KEY_MUTE },

    /* A left code in this table denotes a generic (either-side) modifier token. */
    { "Control", KEY_LEFTCTRL },          { "Ctrl", KEY_LEFTCTRL },
    { "CommandOrControl", KEY_LEFTCTRL }, { "CmdOrCtrl", KEY_LEFTCTRL },
    { "Alt", KEY_LEFTALT },               { "Option", KEY_LEFTALT },
    { "Shift", KEY_LEFTSHIFT },
    { "Super", KEY_LEFTMETA },            { "Meta", KEY_LEFTMETA },
    { "Win", KEY_LEFTMETA },              { "Command", KEY_LEFTMETA },
    { "Cmd", KEY_LEFTMETA },
    { "RightAlt", KEY_RIGHTALT },         { "RightOption", KEY_RIGHTALT },
    { "RightControl", KEY_RIGHTCTRL },    { "RightCtrl", KEY_RIGHTCTRL },
    { "RightShift", KEY_RIGHTSHIFT },
    { "RightSuper", KEY_RIGHTMETA },      { "RightWin", KEY_RIGHTMETA },
    { "RightMeta", KEY_RIGHTMETA },       { "RightCommand", KEY_RIGHTMETA },
    { "RightCmd", KEY_RIGHTMETA },
};

static int map_key_name(const char *name) {
    for (size_t i = 0; i < sizeof(KEY_NAMES) / sizeof(KEY_NAMES[0]); i++) {
        if (strcasecmp(name, KEY_NAMES[i].name) == 0)
            return KEY_NAMES[i].code;
    }

    if (strlen(name) == 1) {
        char c = name[0];
        if (c >= 'a' && c <= 'z') c = c - 'a' + 'A';
        switch (c) {
        case 'A': return KEY_A; case 'B': return KEY_B; case 'C': return KEY_C;
        case 'D': return KEY_D; case 'E': return KEY_E; case 'F': return KEY_F;
        case 'G': return KEY_G; case 'H': return KEY_H; case 'I': return KEY_I;
        case 'J': return KEY_J; case 'K': return KEY_K; case 'L': return KEY_L;
        case 'M': return KEY_M; case 'N': return KEY_N; case 'O': return KEY_O;
        case 'P': return KEY_P; case 'Q': return KEY_Q; case 'R': return KEY_R;
        case 'S': return KEY_S; case 'T': return KEY_T; case 'U': return KEY_U;
        case 'V': return KEY_V; case 'W': return KEY_W; case 'X': return KEY_X;
        case 'Y': return KEY_Y; case 'Z': return KEY_Z;
        case '0': return KEY_0; case '1': return KEY_1; case '2': return KEY_2;
        case '3': return KEY_3; case '4': return KEY_4; case '5': return KEY_5;
        case '6': return KEY_6; case '7': return KEY_7; case '8': return KEY_8;
        case '9': return KEY_9;
        case '`': return KEY_GRAVE;
        case '-': return KEY_MINUS;   case '=': return KEY_EQUAL;
        case '[': return KEY_LEFTBRACE;  case ']': return KEY_RIGHTBRACE;
        case '\\': return KEY_BACKSLASH; case ';': return KEY_SEMICOLON;
        case '\'': return KEY_APOSTROPHE; case ',': return KEY_COMMA;
        case '.': return KEY_DOT;    case '/': return KEY_SLASH;
        case '<': return KEY_102ND;
        }
    }

    return -1;
}

static void clear_hotkey(void) {
    for (int i = 0; i < MODIFIER_COUNT; i++) modifiers[i].required = OPTIONAL;
    target_key = 0;
}

static int apply_hotkey_token(const char *token) {
    int code = map_key_name(token);
    if (code <= 0) return 0;

    for (int i = 0; i < MODIFIER_COUNT; i++) {
        if (code == modifiers[i].right) {
            modifiers[i].required = RIGHT_SIDE;
            return 1;
        }
        if (code == modifiers[i].left) {
            if (modifiers[i].required == OPTIONAL) modifiers[i].required = EITHER_SIDE;
            return 1;
        }
    }
    if (target_key) return 0;
    target_key = code;
    return 1;
}

/* Returns 0, or -1 when any part of the hotkey (an empty one included) names
 * no key this listener knows. Such a hotkey is refused rather than watched as
 * its modifiers alone, which would fire on every shortcut that holds them:
 * Ctrl+Shift+T for Ctrl+Shift+Up. Only a hotkey made of nothing but modifiers,
 * such as Control+Super, is modifier-only. */
static int parse_hotkey(const char *hotkey) {
    char buf[256];
    clear_hotkey();
    if (strlen(hotkey) >= sizeof(buf))
        return -1;
    memcpy(buf, hotkey, strlen(hotkey) + 1);

    char *part = buf;
    for (;;) {
        char *separator = strchr(part, '+');
        if (separator)
            *separator = '\0';

        while (*part == ' ')
            part++;
        size_t len = strlen(part);
        while (len > 0 && part[len - 1] == ' ')
            part[--len] = '\0';

        if (!apply_hotkey_token(part)) {
            clear_hotkey();
            return -1;
        }
        if (!separator)
            break;
        part = separator + 1;
    }

    return 0;
}

/* A chord may span a keyboard, keypad, or Consumer Control device. */
static int watches_device_keys(const unsigned char *bits) {
    if (has_key(bits, KEY_A) || has_target_key(bits)) return 1;
    for (int i = 0; i < MODIFIER_COUNT; i++) {
        if (modifiers[i].required != OPTIONAL && has_modifier_key(bits, i)) return 1;
    }
    return 0;
}

static int read_watched_keys(int fd, unsigned char *key_bits) {
    unsigned long ev_bits = 0;
    if (ioctl(fd, EVIOCGBIT(0, sizeof(ev_bits)), &ev_bits) < 0)
        return 0;
    if (!(ev_bits & (1UL << EV_KEY)))
        return 0;

    if (ioctl(fd, EVIOCGBIT(EV_KEY, KEY_BITS_SIZE), key_bits) < 0)
        return 0;

    return watches_device_keys(key_bits);
}

static int add_device(const char *path, unsigned char *available_keys, int check_only) {
    if (!check_only && device_count >= MAX_DEVICES)
        return -1;

    int fd = open(path, O_RDONLY | O_NONBLOCK);
    if (fd < 0) {
        if (errno == EACCES || errno == EPERM) {
            permission_denied_count++;
            if (!check_only) fprintf(stderr, "Permission denied: %s\n", path);
        }
        return -1;
    }

    unsigned char key_bits[KEY_BITS_SIZE] = {0};
    if (!read_watched_keys(fd, key_bits)) {
        close(fd);
        return -1;
    }

    if (available_keys) {
        for (int i = 0; i < KEY_BITS_SIZE; i++) available_keys[i] |= key_bits[i];
    }

    if (check_only) {
        close(fd);
        return 0;
    }

    struct epoll_event ev = { .events = EPOLLIN, .data.fd = fd };
    if (epoll_ctl(epoll_fd, EPOLL_CTL_ADD, fd, &ev) < 0) {
        close(fd);
        return -1;
    }

    device_fds[device_count++] = fd;

    char name[256] = "Unknown";
    ioctl(fd, EVIOCGNAME(sizeof(name)), name);
    fprintf(stderr, "Monitoring keyboard: %s (%s)\n", name, path);
    return fd;
}

static void remove_device(int fd) {
    epoll_ctl(epoll_fd, EPOLL_CTL_DEL, fd, NULL);
    close(fd);

    for (int i = 0; i < device_count; i++) {
        if (device_fds[i] == fd) {
            device_fds[i] = device_fds[--device_count];
            break;
        }
    }
}

static int scan_devices(unsigned char *available_keys, int check_only) {
    DIR *dir = opendir(INPUT_DIR);
    if (!dir) return errno == EACCES || errno == EPERM ? EXIT_INPUT_ACCESS_DENIED : 1;

    struct dirent *ent;
    while ((ent = readdir(dir))) {
        if (strncmp(ent->d_name, "event", 5) != 0)
            continue;

        char path[512];
        snprintf(path, sizeof(path), "%s/%s", INPUT_DIR, ent->d_name);

        int already_open = 0;
        for (int i = 0; i < device_count; i++) {
            char fd_path[64], real_path[512];
            snprintf(fd_path, sizeof(fd_path), "/proc/self/fd/%d", device_fds[i]);
            ssize_t len = readlink(fd_path, real_path, sizeof(real_path) - 1);
            if (len > 0) {
                real_path[len] = '\0';
                if (strcmp(real_path, path) == 0) {
                    already_open = 1;
                    break;
                }
            }
        }
        if (!already_open)
            add_device(path, available_keys, check_only);
    }
    closedir(dir);
    /* With no denied nodes an absent device can still be hotplugged. */
    if (check_only && permission_denied_count &&
        !hotkey_satisfied(available_keys))
        return EXIT_INPUT_ACCESS_DENIED;
    return 0;
}

static void reset_held_keys(void) {
    memset(held_keys, 0, sizeof(held_keys));

    for (int i = 0; i < device_count; i++) {
        unsigned char keys[KEY_BITS_SIZE];
        memset(keys, 0, sizeof(keys));
        if (ioctl(device_fds[i], EVIOCGKEY(sizeof(keys)), keys) == 0) {
            for (int b = 0; b < KEY_BITS_SIZE; b++)
                held_keys[b] |= keys[b];
        }
    }
}

static void handle_key_event(int code, int value) {
    if (value == 2)
        return;

    int pressed = (value == 1);
    set_key(code, pressed);

    if (!pressed) {
        if (hotkey_active && !hotkey_satisfied(held_keys)) emit_key_up();
        return;
    }

    int activation_key = target_key
        ? code == target_key || (target_key == KEY_ENTER && code == KEY_KPENTER)
        : is_required_modifier(code);
    if (activation_key && modifiers_satisfied(held_keys) &&
        (target_key != KEY_SYSRQ || !has_extra_modifier(held_keys)))
        emit_key_down();
}

int main(int argc, char *argv[]) {
    int check_only = argc == 3 && strcmp(argv[1], "--check") == 0;
    if (argc != 2 && !check_only) {
        fprintf(stderr, "Usage: %s [--check] <key>\n", argv[0]);
        fprintf(stderr, "Examples:\n");
        fprintf(stderr, "  %s `                        (backtick)\n", argv[0]);
        fprintf(stderr, "  %s F8                       (function key)\n", argv[0]);
        fprintf(stderr, "  %s CommandOrControl+F11     (with modifier)\n", argv[0]);
        fprintf(stderr, "  %s Ctrl+Shift+Space         (multiple modifiers)\n", argv[0]);
        fprintf(stderr, "  %s Control+Super             (modifier-only combo)\n", argv[0]);
        return 1;
    }

    const char *hotkey = argv[check_only ? 2 : 1];
    if (parse_hotkey(hotkey) != 0) {
        fprintf(stderr, "Error: unrecognized key in '%s'\n", hotkey);
        return EXIT_UNRECOGNIZED_KEY;
    }

    if (check_only) {
        unsigned char available_keys[KEY_BITS_SIZE] = {0};
        return scan_devices(available_keys, 1);
    }

    fprintf(stderr, "Listening for: %s\n", hotkey);

    struct sigaction sa = { .sa_handler = signal_handler, .sa_flags = 0 };
    sigemptyset(&sa.sa_mask);
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);
    signal(SIGPIPE, SIG_IGN);

    epoll_fd = epoll_create1(0);
    if (epoll_fd < 0) {
        fprintf(stderr, "Error: epoll_create1 failed: %s\n", strerror(errno));
        return 1;
    }

    int inotify_fd = inotify_init1(IN_NONBLOCK);
    if (inotify_fd < 0) {
        fprintf(stderr, "Warning: inotify_init1 failed, hotplug detection disabled\n");
    } else {
        inotify_add_watch(inotify_fd, INPUT_DIR, IN_CREATE | IN_DELETE);
        struct epoll_event ev = { .events = EPOLLIN, .data.fd = inotify_fd };
        epoll_ctl(epoll_fd, EPOLL_CTL_ADD, inotify_fd, &ev);
    }

    unsigned char available_keys[KEY_BITS_SIZE] = {0};
    scan_devices(available_keys, 0);

    if (permission_denied_count > 0 && !hotkey_satisfied(available_keys)) {
        printf("NO_PERMISSION\n");
        fflush(stdout);
    } else if (device_count == 0) {
        fprintf(stderr, "Warning: no keyboard devices found, waiting for hotplug\n");
    }

    printf("READY\n");
    fflush(stdout);

    struct epoll_event events[MAX_EVENTS];

    while (running) {
        int nfds = epoll_wait(epoll_fd, events, MAX_EVENTS, 500);
        if (nfds < 0) {
            if (errno == EINTR) continue;
            break;
        }

        for (int i = 0; i < nfds; i++) {
            int fd = events[i].data.fd;

            if (fd == inotify_fd) {
                char inbuf[4096] __attribute__((aligned(__alignof__(struct inotify_event))));
                ssize_t len = read(inotify_fd, inbuf, sizeof(inbuf));
                if (len > 0)
                    scan_devices(NULL, 0);
                continue;
            }

            struct input_event ev;
            while (1) {
                ssize_t n = read(fd, &ev, sizeof(ev));
                if (n < 0) {
                    if (errno == EAGAIN)
                        break;
                    if (errno == ENODEV) {
                        remove_device(fd);
                        reset_held_keys();
                        if (!hotkey_satisfied(held_keys))
                            emit_key_up();
                    }
                    break;
                }
                if (n < (ssize_t)sizeof(ev))
                    break;

                if (ev.type == EV_SYN && ev.code == SYN_DROPPED) {
                    reset_held_keys();
                    if (hotkey_active && !hotkey_satisfied(held_keys))
                        emit_key_up();
                    continue;
                }

                if (ev.type == EV_KEY)
                    handle_key_event(ev.code, ev.value);
            }
        }
    }

    emit_key_up();

    for (int i = 0; i < device_count; i++)
        close(device_fds[i]);
    if (inotify_fd >= 0)
        close(inotify_fd);
    close(epoll_fd);

    return 0;
}
