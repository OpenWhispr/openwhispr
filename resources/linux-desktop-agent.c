/**
 * OpenWhispr Linux Desktop Agent Daemon (`desktop-agent-v1`)
 *
 * Native Linux screen, AT-SPI2 accessibility, and XTest / XInput2 sidecar speaking
 * structured NDJSON over stdio (`--capabilities`, `--selftest`, `--daemon`).
 */

#define _GNU_SOURCE
#include <ctype.h>
#include <errno.h>
#include <math.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/ipc.h>
#include <sys/prctl.h>
#include <sys/shm.h>
#include <time.h>
#include <unistd.h>

#include <X11/XKBlib.h>
#include <X11/Xatom.h>
#include <X11/XF86keysym.h>
#include <X11/Xlib.h>
#include <X11/Xutil.h>
#include <X11/extensions/XShm.h>
#include <X11/extensions/XTest.h>
#include <X11/keysym.h>

#ifdef HAVE_XINPUT2
#include <X11/extensions/XInput2.h>
#endif

#ifdef HAVE_ATSPI
#include <atspi/atspi.h>
#define ATSPI_CALL_TIMEOUT_MS 500
#endif

#ifdef HAVE_GDK_PIXBUF
#include <gdk-pixbuf/gdk-pixbuf.h>
#elif defined(HAVE_LIBJPEG)
#include <jpeglib.h>
#endif

#if !defined(ALLOW_MINIMAL_LINUX_AGENT) && \
    (!defined(HAVE_ATSPI) || (!defined(HAVE_GDK_PIXBUF) && !defined(HAVE_LIBJPEG)))
#error "linux-desktop-agent requires HAVE_ATSPI and HAVE_GDK_PIXBUF or HAVE_LIBJPEG unless ALLOW_MINIMAL_LINUX_AGENT is defined"
#endif

#define PROTOCOL_VERSION "desktop-agent-v1"
#define LUMA_COLS 16
#define LUMA_ROWS 10
#define TILE_COLS 4
#define TILE_ROWS 4
#define MAX_ELEMENTS 150
#define MAX_APP_VISITED_NODES 1500
#define MAX_WALK_DEPTH 36
#define MAX_SCOPED_RECTS 32
#define MAX_PASSWORD_RECTS 48
#define PASSWORD_PAD_PX 4
#define TAKEOVER_MOVE_PX 14
#define MAX_STDIN_LINE_BYTES 131072
#define MAX_HELD_KEYCODES 16

static volatile sig_atomic_t g_running = 1;
static volatile int g_last_x11_error = 0;
static unsigned int g_held_mouse_btn = 0;
static pid_t g_parent_pid = 0;

static void handle_signal(int sig) {
    (void)sig;
    g_running = 0;
}

static int handle_x11_error(Display *dpy, XErrorEvent *ev) {
    (void)dpy;
    g_last_x11_error = ev ? (int)ev->error_code : 1;
    return 0;
}

static int64_t now_millis(void) {
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    return (int64_t)ts.tv_sec * 1000 + (int64_t)(ts.tv_nsec / 1000000);
}

static int64_t monotonic_millis(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + (int64_t)(ts.tv_nsec / 1000000);
}

static void write_json_line(const char *json) {
    fputs(json, stdout);
    fputc('\n', stdout);
    fflush(stdout);
}

static void json_write_escaped(FILE *fp, const char *str) {
    if (!str) return;
    for (const unsigned char *p = (const unsigned char *)str; *p; ++p) {
        switch (*p) {
        case '"':
            fputs("\\\"", fp);
            break;
        case '\\':
            fputs("\\\\", fp);
            break;
        case '\b':
            fputs("\\b", fp);
            break;
        case '\f':
            fputs("\\f", fp);
            break;
        case '\n':
            fputs("\\n", fp);
            break;
        case '\r':
            fputs("\\r", fp);
            break;
        case '\t':
            fputs("\\t", fp);
            break;
        default:
            if (*p < 0x20) {
                fprintf(fp, "\\u%04x", (unsigned int)*p);
            } else {
                fputc(*p, fp);
            }
            break;
        }
    }
}

static size_t utf8_seq_len(unsigned char lead) {
    if (lead < 0x80) return 1;
    if ((lead & 0xE0) == 0xC0) return 2;
    if ((lead & 0xF0) == 0xE0) return 3;
    if ((lead & 0xF8) == 0xF0) return 4;
    return 1;
}

/* Strips zero-width / bidi UTF-8 format codepoints without splitting multi-byte sequences */
static void sanitize_utf8_label(const char *src, char *dst, size_t dst_cap) {
    if (!dst || dst_cap == 0) return;
    dst[0] = '\0';
    if (!src) return;

    size_t out = 0;
    bool in_space = true;
    const unsigned char *p = (const unsigned char *)src;

    while (*p) {
        if (p[0] == 0xC2 && p[1] == 0xAD) {
            p += 2;
            continue;
        }
        if (p[0] == 0xE2 && p[1] == 0x80 &&
            ((p[2] >= 0x8B && p[2] <= 0x8F) || (p[2] >= 0xAA && p[2] <= 0xAE))) {
            p += 3;
            continue;
        }
        if (p[0] == 0xE2 && p[1] == 0x81 && (p[2] >= 0xA0 && p[2] <= 0xAF)) {
            p += 3;
            continue;
        }
        if (p[0] == 0xEF && p[1] == 0xBB && p[2] == 0xBF) {
            p += 3;
            continue;
        }
        if (p[0] < 0x80 && isspace(p[0])) {
            if (!in_space && out + 1 < dst_cap) {
                dst[out++] = ' ';
                in_space = true;
            }
            p += 1;
            continue;
        }

        size_t slen = utf8_seq_len(p[0]);
        bool valid_cont = true;
        for (size_t k = 1; k < slen; ++k) {
            if ((p[k] & 0xC0) != 0x80) {
                valid_cont = false;
                break;
            }
        }
        if (!valid_cont) {
            p += 1;
            continue;
        }
        if (out + slen >= dst_cap) {
            break;
        }
        in_space = false;
        for (size_t k = 0; k < slen; ++k) {
            dst[out++] = (char)p[k];
        }
        p += slen;
    }
    if (out > 0 && dst[out - 1] == ' ') {
        out -= 1;
    }
    dst[out] = '\0';
}

static size_t encode_utf8_cp(uint32_t cp, char out[4]) {
    if (cp <= 0x7F) {
        out[0] = (char)cp;
        return 1;
    }
    if (cp <= 0x7FF) {
        out[0] = (char)(0xC0 | (cp >> 6));
        out[1] = (char)(0x80 | (cp & 0x3F));
        return 2;
    }
    if (cp <= 0xFFFF) {
        out[0] = (char)(0xE0 | (cp >> 12));
        out[1] = (char)(0x80 | ((cp >> 6) & 0x3F));
        out[2] = (char)(0x80 | (cp & 0x3F));
        return 3;
    }
    if (cp <= 0x10FFFF) {
        out[0] = (char)(0xF0 | (cp >> 18));
        out[1] = (char)(0x80 | ((cp >> 12) & 0x3F));
        out[2] = (char)(0x80 | ((cp >> 6) & 0x3F));
        out[3] = (char)(0x80 | (cp & 0x3F));
        return 4;
    }
    return 0;
}

static uint32_t decode_next_utf8(const char **p_io) {
    const unsigned char *p = (const unsigned char *)(*p_io);
    if (!*p) return 0;
    if (p[0] < 0x80) {
        *p_io += 1;
        return p[0];
    }
    if ((p[0] & 0xE0) == 0xC0 && (p[1] & 0xC0) == 0x80) {
        *p_io += 2;
        return ((uint32_t)(p[0] & 0x1F) << 6) | (uint32_t)(p[1] & 0x3F);
    }
    if ((p[0] & 0xF0) == 0xE0 && (p[1] & 0xC0) == 0x80 && (p[2] & 0xC0) == 0x80) {
        *p_io += 3;
        return ((uint32_t)(p[0] & 0x0F) << 12) | ((uint32_t)(p[1] & 0x3F) << 6) |
               (uint32_t)(p[2] & 0x3F);
    }
    if ((p[0] & 0xF8) == 0xF0 && (p[1] & 0xC0) == 0x80 && (p[2] & 0xC0) == 0x80 &&
        (p[3] & 0xC0) == 0x80) {
        *p_io += 4;
        return ((uint32_t)(p[0] & 0x07) << 18) | ((uint32_t)(p[1] & 0x3F) << 12) |
               ((uint32_t)(p[2] & 0x3F) << 6) | (uint32_t)(p[3] & 0x3F);
    }
    *p_io += 1;
    return 0xFFFD;
}

static char *base64_encode(const uint8_t *data, size_t len) {
    static const char tbl[] =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    if (!data || len == 0) return strdup("");
    size_t out_len = 4 * ((len + 2) / 3);
    char *out = (char *)malloc(out_len + 1);
    if (!out) return NULL;

    size_t i = 0, j = 0;
    while (i < len) {
        uint32_t a = i < len ? data[i++] : 0;
        uint32_t b = i < len ? data[i++] : 0;
        uint32_t c = i < len ? data[i++] : 0;
        uint32_t triple = (a << 16) | (b << 8) | c;
        out[j++] = tbl[(triple >> 18) & 0x3F];
        out[j++] = tbl[(triple >> 12) & 0x3F];
        out[j++] = tbl[(triple >> 6) & 0x3F];
        out[j++] = tbl[triple & 0x3F];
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

static const char *skip_json_str(const char *p) {
    if (*p != '"') return p;
    ++p;
    while (*p) {
        if (*p == '\\') {
            ++p;
            if (*p) ++p;
        } else if (*p == '"') {
            return p + 1;
        } else {
            ++p;
        }
    }
    return p;
}

static const char *find_json_key_depth1(const char *json, const char *key) {
    if (!json || !key) return NULL;
    size_t klen = strlen(key);
    int depth = 0;
    const char *p = json;
    while (*p) {
        if (*p == '"') {
            const char *endq = skip_json_str(p);
            if (depth == 1) {
                size_t raw_len = (endq > p + 1) ? (size_t)(endq - p - 2) : 0;
                if (raw_len == klen && strncmp(p + 1, key, klen) == 0) {
                    const char *c = endq;
                    while (*c == ' ' || *c == '\t') ++c;
                    if (*c == ':') {
                        ++c;
                        while (*c == ' ' || *c == '\t') ++c;
                        return c;
                    }
                }
            }
            p = endq;
            continue;
        }
        if (*p == '{' || *p == '[') ++depth;
        else if (*p == '}' || *p == ']') --depth;
        ++p;
    }
    return NULL;
}

static bool parse_hex4(const char *s, uint32_t *out) {
    uint32_t v = 0;
    for (int i = 0; i < 4; ++i) {
        unsigned char c = (unsigned char)s[i];
        v <<= 4;
        if (c >= '0' && c <= '9') v |= (uint32_t)(c - '0');
        else if (c >= 'a' && c <= 'f') v |= (uint32_t)(c - 'a' + 10);
        else if (c >= 'A' && c <= 'F') v |= (uint32_t)(c - 'A' + 10);
        else return false;
    }
    *out = v;
    return true;
}

static bool json_get_string(const char *json, const char *key, char *out, size_t cap, bool *is_null) {
    if (is_null) *is_null = false;
    const char *v = find_json_key_depth1(json, key);
    if (!v) return false;
    if (strncmp(v, "null", 4) == 0) {
        if (is_null) *is_null = true;
        if (out && cap > 0) out[0] = '\0';
        return true;
    }
    if (*v != '"' || !out || cap == 0) return false;
    ++v;
    size_t i = 0;
    while (*v && *v != '"' && i + 1 < cap) {
        if (*v == '\\' && v[1]) {
            ++v;
            switch (*v) {
            case 'n':
                out[i++] = '\n';
                ++v;
                break;
            case 'r':
                out[i++] = '\r';
                ++v;
                break;
            case 't':
                out[i++] = '\t';
                ++v;
                break;
            case 'b':
                out[i++] = '\b';
                ++v;
                break;
            case 'f':
                out[i++] = '\f';
                ++v;
                break;
            case 'u': {
                uint32_t u1 = 0;
                if (v[1] && v[2] && v[3] && v[4] && parse_hex4(v + 1, &u1)) {
                    v += 5;
                    uint32_t cp = u1;
                    if (u1 >= 0xD800 && u1 <= 0xDBFF && v[0] == '\\' && v[1] == 'u') {
                        uint32_t u2 = 0;
                        if (v[2] && v[3] && v[4] && v[5] && parse_hex4(v + 2, &u2) &&
                            u2 >= 0xDC00 && u2 <= 0xDFFF) {
                            cp = 0x10000U + (((u1 - 0xD800U) << 10) | (u2 - 0xDC00U));
                            v += 6;
                        }
                    }
                    char u8[4];
                    size_t ulen = encode_utf8_cp(cp, u8);
                    if (i + ulen < cap) {
                        memcpy(out + i, u8, ulen);
                        i += ulen;
                    }
                } else {
                    out[i++] = *v++;
                }
                break;
            }
            default:
                out[i++] = *v++;
                break;
            }
        } else {
            out[i++] = *v++;
        }
    }
    out[i] = '\0';
    return *v == '"';
}

static bool json_get_number(const char *json, const char *key, double *out) {
    const char *v = find_json_key_depth1(json, key);
    if (!v) return false;
    char *endptr = NULL;
    double val = strtod(v, &endptr);
    if (endptr == v) return false;
    *out = val;
    return true;
}

static bool json_get_bool(const char *json, const char *key, bool *out) {
    const char *v = find_json_key_depth1(json, key);
    if (!v) return false;
    if (strncmp(v, "true", 4) == 0) {
        *out = true;
        return true;
    }
    if (strncmp(v, "false", 5) == 0) {
        *out = false;
        return true;
    }
    return false;
}

static bool json_get_object_slice(const char *json, const char *key, char *out, size_t cap) {
    const char *v = find_json_key_depth1(json, key);
    if (!v || *v != '{' || !out || cap == 0) return false;
    int depth = 0;
    const char *p = v;
    while (*p) {
        if (*p == '"') {
            p = skip_json_str(p);
            continue;
        }
        if (*p == '{') ++depth;
        else if (*p == '}') {
            --depth;
            if (depth == 0) {
                size_t len = (size_t)(p - v + 1);
                if (len + 1 > cap) return false;
                memcpy(out, v, len);
                out[len] = '\0';
                return true;
            }
        }
        ++p;
    }
    return false;
}

/* Reads /proc/<pid>/stat field 22 (starttime) for TOCTOU PID-reuse protection */
static bool read_proc_starttime(pid_t pid, char *out, size_t cap) {
    if (pid <= 0 || !out || cap == 0) return false;
    char path[64];
    snprintf(path, sizeof(path), "/proc/%d/stat", (int)pid);
    FILE *fp = fopen(path, "r");
    if (!fp) return false;
    char buf[1024];
    size_t n = fread(buf, 1, sizeof(buf) - 1, fp);
    fclose(fp);
    if (n == 0) return false;
    buf[n] = '\0';

    const char *rparen = strrchr(buf, ')');
    if (!rparen || rparen[1] != ' ') return false;
    const char *p = rparen + 2;
    for (int field = 3; field < 22; ++field) {
        p = strchr(p, ' ');
        if (!p) return false;
        while (*p == ' ') ++p;
    }
    size_t len = 0;
    while (p[len] && p[len] != ' ' && p[len] != '\n' && len + 1 < cap) {
        out[len] = p[len];
        ++len;
    }
    if (len == 0 || (p[len] != '\0' && p[len] != ' ' && p[len] != '\n')) {
        out[0] = '\0';
        return false;
    }
    out[len] = '\0';
    return true;
}

static void read_proc_comm(pid_t pid, char *out, size_t cap) {
    if (!out || cap == 0) return;
    out[0] = '\0';
    if (pid <= 0) return;
    char path[64];
    snprintf(path, sizeof(path), "/proc/%d/comm", (int)pid);
    FILE *fp = fopen(path, "r");
    if (!fp) return;
    if (fgets(out, (int)cap, fp)) {
        size_t len = strlen(out);
        while (len > 0 && (out[len - 1] == '\n' || out[len - 1] == '\r')) {
            out[--len] = '\0';
        }
    }
    fclose(fp);
}

typedef struct {
    int x;
    int y;
    int width;
    int height;
} PixelRect;

typedef struct {
    int width;
    int height;
    uint8_t *rgb;
} RgbImage;

static void free_rgb_image(RgbImage *img) {
    if (img && img->rgb) {
        free(img->rgb);
        img->rgb = NULL;
    }
}

static bool downscale_rgb(const RgbImage *src, int max_edge, RgbImage *dst) {
    if (!src || !src->rgb || src->width <= 0 || src->height <= 0 || !dst) return false;
    int clamped = max_edge < 64 ? 64 : max_edge;
    int longest = src->width > src->height ? src->width : src->height;
    int dw = src->width;
    int dh = src->height;
    if (longest > clamped) {
        double scale = (double)clamped / (double)longest;
        dw = (int)lround(src->width * scale);
        dh = (int)lround(src->height * scale);
        if (dw < 2) dw = 2;
        if (dh < 2) dh = 2;
    }
    dst->width = dw;
    dst->height = dh;
    dst->rgb = (uint8_t *)malloc((size_t)dw * (size_t)dh * 3);
    if (!dst->rgb) return false;

    if (dw == src->width && dh == src->height) {
        memcpy(dst->rgb, src->rgb, (size_t)dw * (size_t)dh * 3);
        return true;
    }

    for (int y = 0; y < dh; ++y) {
        int sy = (y * src->height) / dh;
        const uint8_t *srow = src->rgb + (size_t)sy * (size_t)src->width * 3;
        uint8_t *drow = dst->rgb + (size_t)y * (size_t)dw * 3;
        for (int x = 0; x < dw; ++x) {
            int sx = (x * src->width) / dw;
            memcpy(drow + x * 3, srow + sx * 3, 3);
        }
    }
    return true;
}

static int apply_black_password_masks(
    RgbImage *img,
    const PixelRect *rects,
    int rect_count,
    PixelRect *applied_out
) {
    if (!img || !img->rgb || rect_count <= 0) return 0;
    int applied = 0;
    for (int i = 0; i < rect_count; ++i) {
        int x0 = rects[i].x < 0 ? 0 : rects[i].x;
        int y0 = rects[i].y < 0 ? 0 : rects[i].y;
        int x1 = rects[i].x + rects[i].width;
        int y1 = rects[i].y + rects[i].height;
        if (x1 > img->width) x1 = img->width;
        if (y1 > img->height) y1 = img->height;
        if (x1 <= x0 || y1 <= y0) continue;

        for (int y = y0; y < y1; ++y) {
            uint8_t *row = img->rgb + ((size_t)y * (size_t)img->width + (size_t)x0) * 3;
            memset(row, 0, (size_t)(x1 - x0) * 3);
        }
        if (applied_out) {
            applied_out[applied] = (PixelRect){x0, y0, x1 - x0, y1 - y0};
        }
        ++applied;
    }
    return applied;
}

static void sample_luma_grid(const RgbImage *img, int out_samples[LUMA_COLS * LUMA_ROWS]) {
    memset(out_samples, 0, sizeof(int) * LUMA_COLS * LUMA_ROWS);
    if (!img || !img->rgb || img->width <= 0 || img->height <= 0) return;
    for (int r = 0; r < LUMA_ROWS; ++r) {
        int sy = (int)(((r + 0.5) / LUMA_ROWS) * img->height);
        if (sy >= img->height) sy = img->height - 1;
        for (int c = 0; c < LUMA_COLS; ++c) {
            int sx = (int)(((c + 0.5) / LUMA_COLS) * img->width);
            if (sx >= img->width) sx = img->width - 1;
            const uint8_t *px = img->rgb + ((size_t)sy * (size_t)img->width + (size_t)sx) * 3;
            out_samples[r * LUMA_COLS + c] = (77 * px[0] + 150 * px[1] + 29 * px[2]) >> 8;
        }
    }
}

static int compute_changed_tiles(
    const int *prev_luma,
    bool has_prev,
    const int *curr_luma,
    int out_tiles[TILE_COLS * TILE_ROWS]
) {
    if (!has_prev) {
        for (int i = 0; i < TILE_COLS * TILE_ROWS; ++i) out_tiles[i] = i;
        return TILE_COLS * TILE_ROWS;
    }
    int tile_max[TILE_COLS * TILE_ROWS] = {0};
    int tile_sum[TILE_COLS * TILE_ROWS] = {0};
    int tile_cnt[TILE_COLS * TILE_ROWS] = {0};

    for (int r = 0; r < LUMA_ROWS; ++r) {
        int tr = (int)(((r + 0.5) / LUMA_ROWS) * TILE_ROWS);
        if (tr >= TILE_ROWS) tr = TILE_ROWS - 1;
        for (int c = 0; c < LUMA_COLS; ++c) {
            int tc = (int)(((c + 0.5) / LUMA_COLS) * TILE_COLS);
            if (tc >= TILE_COLS) tc = TILE_COLS - 1;
            int idx = r * LUMA_COLS + c;
            int d = abs(curr_luma[idx] - prev_luma[idx]);
            int tidx = tr * TILE_COLS + tc;
            if (d > tile_max[tidx]) tile_max[tidx] = d;
            tile_sum[tidx] += d;
            tile_cnt[tidx] += 1;
        }
    }

    int count_tiles = 0;
    for (int t = 0; t < TILE_COLS * TILE_ROWS; ++t) {
        if (tile_max[t] >= 12 || (tile_cnt[t] > 0 && (tile_sum[t] / tile_cnt[t]) >= 6)) {
            out_tiles[count_tiles++] = t;
        }
    }
    return count_tiles;
}

static bool encode_jpeg_base64(const RgbImage *img, char **out_b64) {
    if (!img || !img->rgb || !out_b64) return false;
    *out_b64 = NULL;
#ifdef HAVE_GDK_PIXBUF
    GdkPixbuf *pb = gdk_pixbuf_new_from_data(
        img->rgb,
        GDK_COLORSPACE_RGB,
        FALSE,
        8,
        img->width,
        img->height,
        img->width * 3,
        NULL,
        NULL
    );
    if (!pb) return false;
    gchar *buf = NULL;
    gsize buf_size = 0;
    gboolean ok = gdk_pixbuf_save_to_buffer(pb, &buf, &buf_size, "jpeg", NULL, "quality", "72", NULL);
    g_object_unref(pb);
    if (!ok || !buf || buf_size == 0) {
        if (buf) g_free(buf);
        return false;
    }
    *out_b64 = base64_encode((const uint8_t *)buf, (size_t)buf_size);
    g_free(buf);
    return *out_b64 != NULL;
#elif defined(HAVE_LIBJPEG)
    struct jpeg_compress_struct cinfo;
    struct jpeg_error_mgr jerr;
    unsigned char *mem_buf = NULL;
    unsigned long mem_size = 0;

    cinfo.err = jpeg_std_error(&jerr);
    jpeg_create_compress(&cinfo);
    jpeg_mem_dest(&cinfo, &mem_buf, &mem_size);

    cinfo.image_width = (JDIMENSION)img->width;
    cinfo.image_height = (JDIMENSION)img->height;
    cinfo.input_components = 3;
    cinfo.in_color_space = JCS_RGB;
    jpeg_set_defaults(&cinfo);
    jpeg_set_quality(&cinfo, 72, TRUE);
    jpeg_start_compress(&cinfo, TRUE);

    while (cinfo.next_scanline < cinfo.image_height) {
        JSAMPROW row_ptr[1];
        row_ptr[0] = (JSAMPROW)(img->rgb + (size_t)cinfo.next_scanline * (size_t)img->width * 3);
        jpeg_write_scanlines(&cinfo, row_ptr, 1);
    }
    jpeg_finish_compress(&cinfo);
    jpeg_destroy_compress(&cinfo);

    if (!mem_buf || mem_size == 0) {
        if (mem_buf) free(mem_buf);
        return false;
    }
    *out_b64 = base64_encode(mem_buf, (size_t)mem_size);
    free(mem_buf);
    return *out_b64 != NULL;
#else
    (void)img;
    return false;
#endif
}

typedef struct {
    int id;
    char role[48];
    char name[164];
    char description[164];
    bool enabled;
    bool focused;
    PixelRect screen_rect;
#ifdef HAVE_ATSPI
    AtspiAccessible *acc;
#endif
} LinuxUiElement;

typedef struct {
    pid_t frontmost_pid;
    char frontmost_app[128];
    char frontmost_bundle_id[128];
    char window_title[256];
    int focused_id;
    bool focused_is_password;
    bool atspi_ready;
    LinuxUiElement elements[MAX_ELEMENTS];
    int element_count;
    PixelRect password_rects[MAX_PASSWORD_RECTS];
    int password_count;
    bool unbounded_password;
} LinuxSnapshot;

static void clear_snapshot(LinuxSnapshot *snap) {
    if (!snap) return;
#ifdef HAVE_ATSPI
    for (int i = 0; i < snap->element_count; ++i) {
        if (snap->elements[i].acc) {
            g_object_unref(snap->elements[i].acc);
            snap->elements[i].acc = NULL;
        }
    }
#endif
    memset(snap, 0, sizeof(*snap));
}

static void swap_into_latest_snapshot(LinuxSnapshot *dst, LinuxSnapshot *src) {
    clear_snapshot(dst);
    *dst = *src;
    memset(src, 0, sizeof(*src));
}

static bool read_x11_window_pid(Display *dpy, Window win, pid_t *pid_out) {
    if (pid_out) *pid_out = 0;
    if (!dpy || win == None) return false;
    Atom pid_atom = XInternAtom(dpy, "_NET_WM_PID", True);
    if (pid_atom == None) return false;

    Atom actual_type = None;
    int actual_format = 0;
    unsigned long nitems = 0, bytes_after = 0;
    unsigned char *prop = NULL;
    if (XGetWindowProperty(
            dpy, win, pid_atom, 0, 1, False, XA_CARDINAL,
            &actual_type, &actual_format, &nitems, &bytes_after, &prop
        ) == Success && prop) {
        bool ok = (actual_format == 32 && nitems >= 1);
        if (ok && pid_out) {
            *pid_out = (pid_t)(*(unsigned long *)prop);
        }
        XFree(prop);
        return ok && (!pid_out || *pid_out > 0);
    }
    return false;
}

static void read_x11_window_title(Display *dpy, Window win, char *title_out, size_t title_cap) {
    if (!title_out || title_cap == 0) return;
    title_out[0] = '\0';
    if (!dpy || win == None) return;

    Atom utf8_atom = XInternAtom(dpy, "UTF8_STRING", False);
    Atom wm_name_atom = XInternAtom(dpy, "_NET_WM_NAME", True);
    Atom actual_type = None;
    int actual_format = 0;
    unsigned long nitems = 0, bytes_after = 0;
    unsigned char *prop = NULL;

    if (wm_name_atom != None &&
        XGetWindowProperty(
            dpy, win, wm_name_atom, 0, 128, False, utf8_atom,
            &actual_type, &actual_format, &nitems, &bytes_after, &prop
        ) == Success && prop) {
        if (actual_format == 8 && nitems > 0) {
            sanitize_utf8_label((const char *)prop, title_out, title_cap);
        }
        XFree(prop);
    }
    if (title_out[0]) return;

    prop = NULL;
    if (XGetWindowProperty(
            dpy, win, XA_WM_NAME, 0, 128, False, AnyPropertyType,
            &actual_type, &actual_format, &nitems, &bytes_after, &prop
        ) == Success && prop) {
        if (actual_format == 8 && nitems > 0) {
            sanitize_utf8_label((const char *)prop, title_out, title_cap);
        }
        XFree(prop);
    }
}

static void read_x11_wm_class(Display *dpy, Window win, char *out, size_t cap) {
    if (!out || cap == 0) return;
    out[0] = '\0';
    if (!dpy || win == None) return;
    XClassHint ch = {NULL, NULL};
    if (XGetClassHint(dpy, win, &ch)) {
        const char *src = ch.res_class && ch.res_class[0] ? ch.res_class : ch.res_name;
        if (src) sanitize_utf8_label(src, out, cap);
        if (ch.res_name) XFree(ch.res_name);
        if (ch.res_class) XFree(ch.res_class);
    }
}

static bool is_own_openwhispr_pid(Display *dpy, Window win, pid_t pid) {
    if (pid > 0 && (pid == getpid() || (g_parent_pid > 0 && pid == g_parent_pid))) {
        return true;
    }
    if (pid > 0) {
        char comm[128] = {0};
        read_proc_comm(pid, comm, sizeof(comm));
        if (comm[0] &&
            (strcasestr(comm, "openwhispr") != NULL ||
             strcasestr(comm, "open-whispr") != NULL ||
             strncasecmp(comm, "linux-desktop-a", 15) == 0)) {
            return true;
        }
    }
    if (dpy && win != None) {
        char wm_class[128] = {0};
        read_x11_wm_class(dpy, win, wm_class, sizeof(wm_class));
        if (wm_class[0] &&
            (strcasestr(wm_class, "openwhispr") != NULL ||
             strcasestr(wm_class, "open-whispr") != NULL)) {
            return true;
        }
    }
    return false;
}

static Window find_topmost_non_own_x11_window(
    Display *dpy,
    pid_t *pid_out,
    char *title_out,
    size_t title_cap
) {
    if (pid_out) *pid_out = 0;
    if (title_out && title_cap > 0) title_out[0] = '\0';
    if (!dpy) return None;
    Window root = DefaultRootWindow(dpy);
    Atom list_atom = XInternAtom(dpy, "_NET_CLIENT_LIST_STACKING", True);
    if (list_atom == None) list_atom = XInternAtom(dpy, "_NET_CLIENT_LIST", True);
    if (list_atom == None) return None;

    Atom actual_type = None;
    int actual_format = 0;
    unsigned long nitems = 0, bytes_after = 0;
    unsigned char *prop = NULL;
    Window found = None;

    if (XGetWindowProperty(
            dpy, root, list_atom, 0, 4096, False, XA_WINDOW,
            &actual_type, &actual_format, &nitems, &bytes_after, &prop
        ) == Success && prop) {
        if (actual_format == 32) {
            Window *wins = (Window *)prop;
            for (unsigned long i = nitems; i > 0; --i) {
                Window candidate = wins[i - 1];
                XWindowAttributes attr;
                if (!XGetWindowAttributes(dpy, candidate, &attr) ||
                    attr.map_state != IsViewable ||
                    attr.class != InputOutput ||
                    attr.width <= 40 || attr.height <= 40) {
                    continue;
                }
                pid_t wpid = 0;
                read_x11_window_pid(dpy, candidate, &wpid);
                if (is_own_openwhispr_pid(dpy, candidate, wpid)) {
                    continue;
                }
                found = candidate;
                if (pid_out) *pid_out = wpid;
                read_x11_window_title(dpy, candidate, title_out, title_cap);
                break;
            }
        }
        XFree(prop);
    }
    return found;
}

static void activate_x11_window(Display *dpy, Window win) {
    if (!dpy || win == None) return;
    Window root = DefaultRootWindow(dpy);
    Atom active_atom = XInternAtom(dpy, "_NET_ACTIVE_WINDOW", False);
    if (active_atom != None) {
        XEvent xev;
        memset(&xev, 0, sizeof(xev));
        xev.xclient.type = ClientMessage;
        xev.xclient.serial = 0;
        xev.xclient.send_event = True;
        xev.xclient.display = dpy;
        xev.xclient.window = win;
        xev.xclient.message_type = active_atom;
        xev.xclient.format = 32;
        xev.xclient.data.l[0] = 2;
        xev.xclient.data.l[1] = CurrentTime;
        XSendEvent(
            dpy,
            root,
            False,
            SubstructureRedirectMask | SubstructureNotifyMask,
            &xev
        );
    }
    XRaiseWindow(dpy, win);
    XSetInputFocus(dpy, win, RevertToParent, CurrentTime);
    XSync(dpy, False);
    usleep(35000);
}

static Window get_active_x11_window(Display *dpy, pid_t *pid_out, char *title_out, size_t title_cap) {
    if (pid_out) *pid_out = 0;
    if (title_out && title_cap > 0) title_out[0] = '\0';
    if (!dpy) return None;

    Atom active_atom = XInternAtom(dpy, "_NET_ACTIVE_WINDOW", True);
    if (active_atom == None) return None;
    Window root = DefaultRootWindow(dpy);

    Atom actual_type = None;
    int actual_format = 0;
    unsigned long nitems = 0, bytes_after = 0;
    unsigned char *prop = NULL;
    Window active = None;

    if (XGetWindowProperty(
            dpy, root, active_atom, 0, 1, False, XA_WINDOW,
            &actual_type, &actual_format, &nitems, &bytes_after, &prop
        ) == Success && prop) {
        if (actual_format == 32 && nitems >= 1) {
            active = *(Window *)prop;
        }
        XFree(prop);
    }
    if (active == None) return None;

    read_x11_window_pid(dpy, active, pid_out);
    read_x11_window_title(dpy, active, title_out, title_cap);
    return active;
}

static Window find_top_window_for_pid(Display *dpy, pid_t target_pid) {
    if (!dpy || target_pid <= 0) return None;
    Window root = DefaultRootWindow(dpy);
    Atom list_atom = XInternAtom(dpy, "_NET_CLIENT_LIST_STACKING", True);
    if (list_atom == None) list_atom = XInternAtom(dpy, "_NET_CLIENT_LIST", True);
    if (list_atom == None) return None;

    Atom actual_type = None;
    int actual_format = 0;
    unsigned long nitems = 0, bytes_after = 0;
    unsigned char *prop = NULL;
    Window found = None;

    if (XGetWindowProperty(
            dpy, root, list_atom, 0, 4096, False, XA_WINDOW,
            &actual_type, &actual_format, &nitems, &bytes_after, &prop
        ) == Success && prop) {
        if (actual_format == 32) {
            Window *wins = (Window *)prop;
            for (unsigned long i = nitems; i > 0; --i) {
                pid_t wpid = 0;
                if (read_x11_window_pid(dpy, wins[i - 1], &wpid) && wpid == target_pid) {
                    found = wins[i - 1];
                    break;
                }
            }
        }
        XFree(prop);
    }
    return found;
}

#ifdef HAVE_ATSPI
static bool ensure_atspi_initialized(void) {
    static bool s_atspi_attempted = false;
    static bool s_atspi_inited = false;
    if (!s_atspi_attempted) {
        s_atspi_attempted = true;
        setenv("ATSPI_DISABLE_P2P", "1", 1);
        int rc = atspi_init();
        if (rc == 0 || rc == 1) {
            atspi_set_timeout(ATSPI_CALL_TIMEOUT_MS, ATSPI_CALL_TIMEOUT_MS);
            s_atspi_inited = true;
        }
    }
    return s_atspi_inited;
}

static bool atspi_app_has_active_window(AtspiAccessible *app) {
    if (!app) return false;
    gint n = atspi_accessible_get_child_count(app, NULL);
    for (gint i = 0; i < n && i < 32; ++i) {
        AtspiAccessible *win = atspi_accessible_get_child_at_index(app, i, NULL);
        if (!win) continue;
        AtspiStateSet *st = atspi_accessible_get_state_set(win);
        bool active = st ? atspi_state_set_contains(st, ATSPI_STATE_ACTIVE) : false;
        if (st) g_object_unref(st);
        g_object_unref(win);
        if (active) return true;
    }
    return false;
}

static void walk_atspi_node(
    AtspiAccessible *node,
    int depth,
    int *visited,
    bool collect_interactive,
    LinuxSnapshot *snap
) {
    if (!node || depth > MAX_WALK_DEPTH || *visited >= MAX_APP_VISITED_NODES ||
        snap->unbounded_password) {
        return;
    }
    (*visited)++;

    GError *err = NULL;
    AtspiRole role = atspi_accessible_get_role(node, &err);
    if (err) {
        g_error_free(err);
        return;
    }

    AtspiStateSet *states = atspi_accessible_get_state_set(node);
    bool is_showing = states ? atspi_state_set_contains(states, ATSPI_STATE_SHOWING) : false;
    bool is_enabled = states ? atspi_state_set_contains(states, ATSPI_STATE_ENABLED) : true;
    bool is_focused = states ? atspi_state_set_contains(states, ATSPI_STATE_FOCUSED) : false;
    if (states) g_object_unref(states);

    PixelRect rc = {0, 0, 0, 0};
    bool has_bounds = false;
    AtspiComponent *comp = atspi_accessible_get_component_iface(node);
    if (comp) {
        AtspiRect *ext = atspi_component_get_extents(comp, ATSPI_COORD_TYPE_SCREEN, NULL);
        if (ext) {
            rc.x = ext->x;
            rc.y = ext->y;
            rc.width = ext->width;
            rc.height = ext->height;
            has_bounds = (rc.width > 1 && rc.height > 1 && rc.width < 20000 && rc.height < 20000);
            g_free(ext);
        }
        g_object_unref(comp);
    }

    if (role == ATSPI_ROLE_PASSWORD_TEXT) {
        if (is_focused) {
            snap->focused_is_password = true;
            if (has_bounds && snap->password_count < MAX_PASSWORD_RECTS) {
                snap->password_rects[snap->password_count++] = (PixelRect){
                    rc.x - PASSWORD_PAD_PX,
                    rc.y - PASSWORD_PAD_PX,
                    rc.width + PASSWORD_PAD_PX * 2,
                    rc.height + PASSWORD_PAD_PX * 2,
                };
            } else {
                snap->unbounded_password = true;
            }
        } else if (is_showing && has_bounds) {
            if (snap->password_count < MAX_PASSWORD_RECTS) {
                snap->password_rects[snap->password_count++] = (PixelRect){
                    rc.x - PASSWORD_PAD_PX,
                    rc.y - PASSWORD_PAD_PX,
                    rc.width + PASSWORD_PAD_PX * 2,
                    rc.height + PASSWORD_PAD_PX * 2,
                };
            } else {
                snap->unbounded_password = true;
            }
        }
        return;
    }

    if (collect_interactive) {
        bool interactive =
            role == ATSPI_ROLE_PUSH_BUTTON ||
            role == ATSPI_ROLE_TOGGLE_BUTTON ||
            role == ATSPI_ROLE_CHECK_BOX ||
            role == ATSPI_ROLE_RADIO_BUTTON ||
            role == ATSPI_ROLE_COMBO_BOX ||
            role == ATSPI_ROLE_TEXT ||
            role == ATSPI_ROLE_ENTRY ||
            role == ATSPI_ROLE_MENU_ITEM ||
            role == ATSPI_ROLE_PAGE_TAB ||
            role == ATSPI_ROLE_LINK ||
            role == ATSPI_ROLE_LIST_ITEM ||
            role == ATSPI_ROLE_TREE_ITEM ||
            (role == ATSPI_ROLE_TABLE_CELL && rc.height <= 120);

        if ((interactive || is_focused) && is_showing && has_bounds &&
            snap->element_count < MAX_ELEMENTS) {
            LinuxUiElement *el = &snap->elements[snap->element_count];
            memset(el, 0, sizeof(*el));
            el->id = snap->element_count + 1;

            gchar *rname = atspi_accessible_get_role_name(node, NULL);
            sanitize_utf8_label(rname ? rname : "Control", el->role, sizeof(el->role));
            if (rname) g_free(rname);

            gchar *aname = atspi_accessible_get_name(node, NULL);
            sanitize_utf8_label(aname ? aname : "", el->name, sizeof(el->name));
            if (aname) g_free(aname);

            gchar *adesc = atspi_accessible_get_description(node, NULL);
            sanitize_utf8_label(adesc ? adesc : "", el->description, sizeof(el->description));
            if (adesc) g_free(adesc);

            if (role != ATSPI_ROLE_TABLE_CELL || is_focused || el->name[0] || el->description[0]) {
                el->enabled = is_enabled;
                el->focused = is_focused;
                el->screen_rect = rc;
                el->acc = g_object_ref(node);
                if (is_focused && snap->focused_id == 0) {
                    snap->focused_id = el->id;
                }
                snap->element_count++;
            } else {
                memset(el, 0, sizeof(*el));
            }
        }
    }

    gint child_count = atspi_accessible_get_child_count(node, NULL);
    for (gint i = 0; i < child_count && *visited < MAX_APP_VISITED_NODES &&
                     !snap->unbounded_password; ++i) {
        AtspiAccessible *child = atspi_accessible_get_child_at_index(node, i, NULL);
        if (child) {
            walk_atspi_node(child, depth + 1, visited, collect_interactive, snap);
            g_object_unref(child);
        }
    }
}

static bool live_check_node_or_focus_is_password(AtspiAccessible *target_acc, bool *check_failed_out) {
    if (check_failed_out) *check_failed_out = false;
    if (!ensure_atspi_initialized()) {
        if (check_failed_out) *check_failed_out = true;
        return true;
    }
    if (target_acc) {
        GError *err = NULL;
        AtspiRole role = atspi_accessible_get_role(target_acc, &err);
        if (err) {
            g_error_free(err);
            if (check_failed_out) *check_failed_out = true;
            return true;
        }
        if (role == ATSPI_ROLE_PASSWORD_TEXT) return true;
    }

    AtspiAccessible *desktop = atspi_get_desktop(0);
    if (!desktop) {
        if (check_failed_out) *check_failed_out = true;
        return true;
    }
    bool pw_focused = false;
    gint app_count = atspi_accessible_get_child_count(desktop, NULL);
    for (gint i = 0; i < app_count && !pw_focused; ++i) {
        AtspiAccessible *app = atspi_accessible_get_child_at_index(desktop, i, NULL);
        if (!app) continue;
        if (atspi_app_has_active_window(app)) {
            LinuxSnapshot probe;
            memset(&probe, 0, sizeof(probe));
            int visited = 0;
            walk_atspi_node(app, 0, &visited, false, &probe);
            if (probe.focused_is_password || probe.unbounded_password) {
                pw_focused = true;
            }
            clear_snapshot(&probe);
        }
        g_object_unref(app);
    }
    g_object_unref(desktop);
    return pw_focused;
}
#endif

static void collect_linux_snapshot(
    Display *dpy,
    pid_t scoped_pid,
    bool include_elements,
    LinuxSnapshot *snap
) {
    clear_snapshot(snap);
    pid_t active_pid = 0;
    char active_title[256] = {0};
    Window active_win = get_active_x11_window(dpy, &active_pid, active_title, sizeof(active_title));
    if (scoped_pid <= 0 &&
        (active_win == None || is_own_openwhispr_pid(dpy, active_win, active_pid))) {
        pid_t fallback_pid = 0;
        char fallback_title[256] = {0};
        Window fallback_win = find_topmost_non_own_x11_window(
            dpy, &fallback_pid, fallback_title, sizeof(fallback_title)
        );
        if (fallback_win != None) {
            active_win = fallback_win;
            active_pid = fallback_pid;
            snprintf(active_title, sizeof(active_title), "%s", fallback_title);
        }
    }

    pid_t target_pid = scoped_pid > 0 ? scoped_pid : active_pid;
    snap->frontmost_pid = target_pid;
    read_proc_comm(target_pid, snap->frontmost_app, sizeof(snap->frontmost_app));

    if (scoped_pid > 0) {
        Window scoped_win = find_top_window_for_pid(dpy, scoped_pid);
        read_x11_window_title(dpy, scoped_win, snap->window_title, sizeof(snap->window_title));
        read_x11_wm_class(dpy, scoped_win, snap->frontmost_bundle_id, sizeof(snap->frontmost_bundle_id));
    } else {
        snprintf(snap->window_title, sizeof(snap->window_title), "%s", active_title);
        read_x11_wm_class(dpy, active_win, snap->frontmost_bundle_id, sizeof(snap->frontmost_bundle_id));
    }

#ifdef HAVE_ATSPI
    if (!ensure_atspi_initialized()) {
        snap->atspi_ready = false;
        return;
    }
    AtspiAccessible *desktop = atspi_get_desktop(0);
    if (!desktop) {
        snap->atspi_ready = false;
        return;
    }
    snap->atspi_ready = true;

    gint app_count = atspi_accessible_get_child_count(desktop, NULL);
    bool matched_interactive_app = false;

    for (gint i = 0; i < app_count && !snap->unbounded_password; ++i) {
        AtspiAccessible *app = atspi_accessible_get_child_at_index(desktop, i, NULL);
        if (!app) continue;
        guint app_pid = atspi_accessible_get_process_id(app, NULL);
        bool is_own_app = (scoped_pid <= 0 && is_own_openwhispr_pid(NULL, None, (pid_t)app_pid));
        bool pid_matches = (!is_own_app && target_pid > 0 && (pid_t)app_pid == target_pid);
        bool active_fallback =
            (scoped_pid <= 0 && target_pid <= 0 && !is_own_app && !pid_matches &&
             atspi_app_has_active_window(app));
        bool want_elements = include_elements && (pid_matches || active_fallback);

        /* Always scan password fields across all visible apps on unscoped desktop capture */
        if (scoped_pid <= 0 || pid_matches) {
            int visited = 0;
            walk_atspi_node(app, 0, &visited, want_elements, snap);
            if (want_elements) matched_interactive_app = true;
        }
        g_object_unref(app);
    }
    (void)matched_interactive_app;
    g_object_unref(desktop);
#else
    (void)include_elements;
    snap->atspi_ready = false;
#endif
}

static uint8_t extract_masked_channel(unsigned long px, unsigned long mask, int fallback_shift) {
    if (mask == 0) {
        return (uint8_t)((px >> fallback_shift) & 0xFF);
    }
    int shift = 0;
    unsigned long m = mask;
    while ((m & 1UL) == 0 && shift < 32) {
        m >>= 1;
        ++shift;
    }
    int bits = 0;
    unsigned long top = m;
    while ((top & 1UL) != 0 && bits < 32) {
        top >>= 1;
        ++bits;
    }
    unsigned long raw = (px & mask) >> shift;
    if (bits >= 8) {
        return (uint8_t)((raw >> (bits - 8)) & 0xFF);
    }
    if (bits <= 0) return 0;
    unsigned long max_v = (1UL << bits) - 1UL;
    return (uint8_t)((raw * 255UL + max_v / 2UL) / max_v);
}

static bool capture_x11_root_rgb(Display *dpy, RgbImage *out_img) {
    if (!dpy || !out_img) return false;
    int screen = DefaultScreen(dpy);
    Window root = RootWindow(dpy, screen);
    int w = DisplayWidth(dpy, screen);
    int h = DisplayHeight(dpy, screen);
    if (w <= 0 || h <= 0) return false;

    XShmSegmentInfo shminfo;
    memset(&shminfo, 0, sizeof(shminfo));
    XImage *ximg = NULL;
    bool used_shm = false;

    if (XShmQueryExtension(dpy)) {
        ximg = XShmCreateImage(
            dpy, DefaultVisual(dpy, screen), (unsigned int)DefaultDepth(dpy, screen),
            ZPixmap, NULL, &shminfo, (unsigned int)w, (unsigned int)h
        );
        if (ximg) {
            shminfo.shmid = shmget(
                IPC_PRIVATE,
                (size_t)ximg->bytes_per_line * (size_t)ximg->height,
                IPC_CREAT | 0600
            );
            if (shminfo.shmid >= 0) {
                shminfo.shmaddr = (char *)shmat(shminfo.shmid, NULL, 0);
                if (shminfo.shmaddr != (char *)-1) {
                    ximg->data = shminfo.shmaddr;
                    shminfo.readOnly = False;
                    g_last_x11_error = 0;
                    bool attached = XShmAttach(dpy, &shminfo) != 0;
                    XSync(dpy, False);
                    shmctl(shminfo.shmid, IPC_RMID, NULL);
                    if (attached && g_last_x11_error == 0) {
                        g_last_x11_error = 0;
                        if (XShmGetImage(dpy, root, ximg, 0, 0, AllPlanes) &&
                            g_last_x11_error == 0) {
                            used_shm = true;
                        } else {
                            XShmDetach(dpy, &shminfo);
                            XSync(dpy, False);
                            shmdt(shminfo.shmaddr);
                            ximg->data = NULL;
                            XDestroyImage(ximg);
                            ximg = NULL;
                        }
                    } else {
                        shmdt(shminfo.shmaddr);
                        ximg->data = NULL;
                        XDestroyImage(ximg);
                        ximg = NULL;
                    }
                } else {
                    shmctl(shminfo.shmid, IPC_RMID, NULL);
                    ximg->data = NULL;
                    XDestroyImage(ximg);
                    ximg = NULL;
                }
            } else {
                ximg->data = NULL;
                XDestroyImage(ximg);
                ximg = NULL;
            }
        }
    }

    if (!ximg) {
        g_last_x11_error = 0;
        ximg = XGetImage(dpy, root, 0, 0, (unsigned int)w, (unsigned int)h, AllPlanes, ZPixmap);
        if (!ximg || g_last_x11_error != 0) {
            if (ximg) XDestroyImage(ximg);
            return false;
        }
    }

    out_img->width = w;
    out_img->height = h;
    out_img->rgb = (uint8_t *)malloc((size_t)w * (size_t)h * 3);
    if (!out_img->rgb) {
        if (used_shm) {
            XShmDetach(dpy, &shminfo);
            XSync(dpy, False);
            shmdt(shminfo.shmaddr);
            ximg->data = NULL;
        }
        XDestroyImage(ximg);
        return false;
    }

    for (int y = 0; y < h; ++y) {
        uint8_t *dst = out_img->rgb + (size_t)y * (size_t)w * 3;
        for (int x = 0; x < w; ++x) {
            unsigned long px = XGetPixel(ximg, x, y);
            dst[x * 3 + 0] = extract_masked_channel(px, ximg->red_mask, 16);
            dst[x * 3 + 1] = extract_masked_channel(px, ximg->green_mask, 8);
            dst[x * 3 + 2] = extract_masked_channel(px, ximg->blue_mask, 0);
        }
    }

    if (used_shm) {
        XShmDetach(dpy, &shminfo);
        XSync(dpy, False);
        shmdt(shminfo.shmaddr);
        ximg->data = NULL;
    }
    XDestroyImage(ximg);
    return true;
}

static bool find_window_client_pid(Display *dpy, Window win, int depth, pid_t *pid_out, Window *client_out) {
    if (depth > 4 || !dpy || win == None) return false;
    if (read_x11_window_pid(dpy, win, pid_out)) {
        if (client_out) *client_out = win;
        return true;
    }
    Window r_ret = None, p_ret = None, *children = NULL;
    unsigned int nchildren = 0;
    if (!XQueryTree(dpy, win, &r_ret, &p_ret, &children, &nchildren) || !children) {
        return false;
    }
    bool found = false;
    for (unsigned int i = 0; i < nchildren && !found; ++i) {
        found = find_window_client_pid(dpy, children[i], depth + 1, pid_out, client_out);
    }
    XFree(children);
    return found;
}

static bool window_matches_scoped_app(Display *dpy, Window win, const char *scoped_app, pid_t *pid_out) {
    if (pid_out) *pid_out = 0;
    if (!dpy || win == None || !scoped_app || !scoped_app[0]) return false;

    pid_t win_pid = 0;
    Window client_win = win;
    if (!find_window_client_pid(dpy, win, 0, &win_pid, &client_win) || win_pid <= 0) {
        return false;
    }
    if (pid_out) *pid_out = win_pid;

    char comm[128] = {0};
    read_proc_comm(win_pid, comm, sizeof(comm));
    if (comm[0] && strcasestr(comm, scoped_app) != NULL) {
        return true;
    }

    XClassHint ch = {NULL, NULL};
    bool matched = false;
    if (XGetClassHint(dpy, client_win, &ch)) {
        if ((ch.res_name && strcasestr(ch.res_name, scoped_app) != NULL) ||
            (ch.res_class && strcasestr(ch.res_class, scoped_app) != NULL)) {
            matched = true;
        }
        if (ch.res_name) XFree(ch.res_name);
        if (ch.res_class) XFree(ch.res_class);
    }
    return matched;
}

static bool intersect_rect(PixelRect a, PixelRect b, PixelRect *out) {
    int x0 = a.x > b.x ? a.x : b.x;
    int y0 = a.y > b.y ? a.y : b.y;
    int x1 = (a.x + a.width) < (b.x + b.width) ? (a.x + a.width) : (b.x + b.width);
    int y1 = (a.y + a.height) < (b.y + b.height) ? (a.y + a.height) : (b.y + b.height);
    if (x1 <= x0 || y1 <= y0) return false;
    *out = (PixelRect){x0, y0, x1 - x0, y1 - y0};
    return true;
}

/*
 * App-scoped capture over solid black with XQueryTree stacking occlusion masking
 * and /proc/<pid>/stat field 22 starttime TOCTOU verification.
 */
static bool capture_scoped_or_root_rgb(
    Display *dpy,
    const char *scoped_app,
    pid_t *scoped_pid_io,
    char *scoped_starttime_io,
    size_t st_cap,
    RgbImage *out_img,
    PixelRect allowed_rects_out[MAX_SCOPED_RECTS],
    int *allowed_count_out,
    const char **hold_reason_out
) {
    if (hold_reason_out) *hold_reason_out = NULL;
    if (allowed_count_out) *allowed_count_out = 0;
    if (!scoped_app || !scoped_app[0]) {
        if (scoped_pid_io) *scoped_pid_io = 0;
        if (scoped_starttime_io && st_cap > 0) scoped_starttime_io[0] = '\0';
        return capture_x11_root_rgb(dpy, out_img);
    }

    /* Once bound to a PID, never silently re-adopt a different PID if the process exits or recycles */
    if (*scoped_pid_io > 0 && scoped_starttime_io[0]) {
        char curr_st[64] = {0};
        if (!read_proc_starttime(*scoped_pid_io, curr_st, sizeof(curr_st))) {
            if (hold_reason_out) *hold_reason_out = "scoped_app_not_running";
            return false;
        }
        if (strcmp(curr_st, scoped_starttime_io) != 0) {
            if (hold_reason_out) *hold_reason_out = "scoped_pid_reused";
            return false;
        }
    }

    Window root = DefaultRootWindow(dpy);
    Window r_ret = None, p_ret = None, *tree_wins = NULL;
    unsigned int nwins = 0;
    if (!XQueryTree(dpy, root, &r_ret, &p_ret, &tree_wins, &nwins) || !tree_wins) {
        if (hold_reason_out) *hold_reason_out = "scoped_app_not_running";
        return false;
    }

    Window matched_handles[MAX_SCOPED_RECTS];
    PixelRect pre_rects[MAX_SCOPED_RECTS];
    int rect_count = 0;
    PixelRect occluding_rects[64];
    int occluding_count = 0;
    pid_t matched_pid = *scoped_pid_io;
    char before_st[64] = {0};

    /* XQueryTree returns children in bottom-to-top stacking order */
    for (unsigned int i = 0; i < nwins; ++i) {
        XWindowAttributes attr;
        if (!XGetWindowAttributes(dpy, tree_wins[i], &attr) ||
            attr.map_state != IsViewable ||
            attr.class != InputOutput ||
            attr.width <= 1 || attr.height <= 1) {
            continue;
        }

        int rx = attr.x, ry = attr.y;
        Window child = None;
        XTranslateCoordinates(dpy, tree_wins[i], root, 0, 0, &rx, &ry, &child);
        PixelRect wrect = {rx, ry, attr.width, attr.height};

        pid_t wpid = 0;
        bool is_target = false;
        if (window_matches_scoped_app(dpy, tree_wins[i], scoped_app, &wpid)) {
            if (matched_pid <= 0) {
                if (read_proc_starttime(wpid, before_st, sizeof(before_st))) {
                    matched_pid = wpid;
                    is_target = true;
                }
            } else if (wpid == matched_pid) {
                if (!before_st[0]) {
                    read_proc_starttime(matched_pid, before_st, sizeof(before_st));
                }
                is_target = before_st[0] != '\0';
            }
        }

        if (is_target) {
            if (rect_count < MAX_SCOPED_RECTS) {
                matched_handles[rect_count] = tree_wins[i];
                pre_rects[rect_count] = wrect;
                ++rect_count;
            }
        } else if (rect_count > 0 && occluding_count < 64) {
            /* Unscoped viewable window stacked above at least one scoped window */
            occluding_rects[occluding_count++] = wrect;
        }
    }
    XFree(tree_wins);

    if (rect_count == 0 || matched_pid <= 0 || !before_st[0]) {
        if (hold_reason_out) *hold_reason_out = "scoped_app_not_running";
        return false;
    }

    RgbImage full = {0, 0, NULL};
    if (!capture_x11_root_rgb(dpy, &full)) {
        return false;
    }

    char after_st[64] = {0};
    if (!read_proc_starttime(matched_pid, after_st, sizeof(after_st)) ||
        strcmp(before_st, after_st) != 0 ||
        (scoped_starttime_io[0] && strcmp(scoped_starttime_io, after_st) != 0)) {
        free_rgb_image(&full);
        if (hold_reason_out) *hold_reason_out = "scoped_pid_reused";
        return false;
    }

    /* Re-verify post-capture window bounds and intersect with pre-capture bounds */
    PixelRect verified_rects[MAX_SCOPED_RECTS];
    int verified_count = 0;
    for (int i = 0; i < rect_count; ++i) {
        XWindowAttributes attr;
        if (!XGetWindowAttributes(dpy, matched_handles[i], &attr) ||
            attr.map_state != IsViewable) {
            continue;
        }
        int rx = attr.x, ry = attr.y;
        Window child = None;
        XTranslateCoordinates(dpy, matched_handles[i], root, 0, 0, &rx, &ry, &child);
        PixelRect post = {rx, ry, attr.width, attr.height};
        PixelRect clipped;
        if (intersect_rect(pre_rects[i], post, &clipped)) {
            verified_rects[verified_count++] = clipped;
        }
    }

    if (verified_count == 0) {
        free_rgb_image(&full);
        if (hold_reason_out) *hold_reason_out = "scoped_app_not_running";
        return false;
    }

    *scoped_pid_io = matched_pid;
    snprintf(scoped_starttime_io, st_cap, "%s", after_st);

    out_img->width = full.width;
    out_img->height = full.height;
    out_img->rgb = (uint8_t *)calloc((size_t)full.width * (size_t)full.height, 3);
    if (!out_img->rgb) {
        free_rgb_image(&full);
        return false;
    }

    for (int i = 0; i < verified_count; ++i) {
        int x0 = verified_rects[i].x < 0 ? 0 : verified_rects[i].x;
        int y0 = verified_rects[i].y < 0 ? 0 : verified_rects[i].y;
        int x1 = verified_rects[i].x + verified_rects[i].width;
        int y1 = verified_rects[i].y + verified_rects[i].height;
        if (x1 > full.width) x1 = full.width;
        if (y1 > full.height) y1 = full.height;
        if (x1 <= x0 || y1 <= y0) continue;

        size_t copy_bytes = (size_t)(x1 - x0) * 3;
        for (int y = y0; y < y1; ++y) {
            const uint8_t *srow = full.rgb + ((size_t)y * (size_t)full.width + (size_t)x0) * 3;
            uint8_t *drow = out_img->rgb + ((size_t)y * (size_t)out_img->width + (size_t)x0) * 3;
            memcpy(drow, srow, copy_bytes);
        }
        if (allowed_rects_out && allowed_count_out && *allowed_count_out < MAX_SCOPED_RECTS) {
            allowed_rects_out[(*allowed_count_out)++] = (PixelRect){x0, y0, x1 - x0, y1 - y0};
        }
    }

    /* Black out any unscoped foreground window stacked above the scoped app */
    if (occluding_count > 0) {
        apply_black_password_masks(out_img, occluding_rects, occluding_count, NULL);
    }

    free_rgb_image(&full);
    return true;
}

static KeySym resolve_x11_keysym(const char *key) {
    if (!key || !key[0]) return NoSymbol;
    if (strcasecmp(key, "enter") == 0 || strcasecmp(key, "return") == 0) return XK_Return;
    if (strcasecmp(key, "escape") == 0 || strcasecmp(key, "esc") == 0) return XK_Escape;
    if (strcasecmp(key, "tab") == 0) return XK_Tab;
    if (strcasecmp(key, "space") == 0) return XK_space;
    if (strcasecmp(key, "backspace") == 0) return XK_BackSpace;
    if (strcasecmp(key, "delete") == 0 || strcasecmp(key, "forwarddelete") == 0) return XK_Delete;
    if (strcasecmp(key, "insert") == 0) return XK_Insert;
    if (strcasecmp(key, "capslock") == 0) return XK_Caps_Lock;
    if (strcasecmp(key, "up") == 0) return XK_Up;
    if (strcasecmp(key, "down") == 0) return XK_Down;
    if (strcasecmp(key, "left") == 0) return XK_Left;
    if (strcasecmp(key, "right") == 0) return XK_Right;
    if (strcasecmp(key, "home") == 0) return XK_Home;
    if (strcasecmp(key, "end") == 0) return XK_End;
    if (strcasecmp(key, "pageup") == 0) return XK_Page_Up;
    if (strcasecmp(key, "pagedown") == 0) return XK_Page_Down;
    if (strcasecmp(key, "ctrl") == 0 || strcasecmp(key, "control") == 0) return XK_Control_L;
    if (strcasecmp(key, "shift") == 0) return XK_Shift_L;
    if (strcasecmp(key, "alt") == 0 || strcasecmp(key, "option") == 0) return XK_Alt_L;
    if (strcasecmp(key, "meta") == 0 || strcasecmp(key, "super") == 0 || strcasecmp(key, "cmd") == 0) {
        return XK_Super_L;
    }
    if (strcasecmp(key, "volumeup") == 0) return XF86XK_AudioRaiseVolume;
    if (strcasecmp(key, "volumedown") == 0) return XF86XK_AudioLowerVolume;
    if (strcasecmp(key, "mute") == 0) return XF86XK_AudioMute;

    if ((key[0] == 'f' || key[0] == 'F') && isdigit((unsigned char)key[1])) {
        int fn = atoi(key + 1);
        if (fn >= 1 && fn <= 12) {
            return XK_F1 + (KeySym)(fn - 1);
        }
    }

    if (key[1] == '\0') {
        unsigned char ch = (unsigned char)key[0];
        if (ch >= 0x20 && ch <= 0x7E) {
            return (KeySym)ch;
        }
    }

    const char * ptr = key;
    uint32_t cp = decode_next_utf8(&ptr);
    if (cp >= 0x80 && *ptr == '\0') {
        return (cp <= 0xFF) ? (KeySym)cp : (KeySym)(0x01000000U | cp);
    }

    return XStringToKeysym(key);
}

static bool lookup_keycode_and_level(
    Display *dpy,
    KeySym target_ks,
    KeyCode *kc_out,
    bool *need_shift_out
) {
    *kc_out = 0;
    *need_shift_out = false;
    int min_kc = 8, max_kc = 255;
    XDisplayKeycodes(dpy, &min_kc, &max_kc);
    for (int kc = min_kc; kc <= max_kc; ++kc) {
        for (int level = 0; level <= 1; ++level) {
            KeySym ks = XkbKeycodeToKeysym(dpy, (KeyCode)kc, 0, level);
            if (ks == target_ks) {
                *kc_out = (KeyCode)kc;
                *need_shift_out = (level == 1);
                return true;
            }
        }
    }
    return false;
}

static KeyCode find_unused_scratch_keycode(Display *dpy) {
    int min_kc = 8, max_kc = 255;
    XDisplayKeycodes(dpy, &min_kc, &max_kc);
    for (int kc = max_kc; kc >= min_kc; --kc) {
        if (XkbKeycodeToKeysym(dpy, (KeyCode)kc, 0, 0) == NoSymbol &&
            XkbKeycodeToKeysym(dpy, (KeyCode)kc, 0, 1) == NoSymbol) {
            return (KeyCode)kc;
        }
    }
    return 0;
}

#ifdef HAVE_XINPUT2
static int xi_opcode = -1;
static KeyCode esc_keycode = 0;
static int xtest_device_ids[8];
static int xtest_device_count = 0;

typedef enum { INPUT_IGNORE, INPUT_ESCAPE, INPUT_KEY, INPUT_BUTTON, INPUT_MOVE } PhysicalInput;

static PhysicalInput classify_input(const XIRawEvent *raw, bool monitor_takeover) {
    static double dx, dy;
    if (!monitor_takeover) dx = dy = 0;
    if (!raw) return INPUT_IGNORE;
    for (int d = 0; d < xtest_device_count; ++d) {
        if (raw->deviceid == xtest_device_ids[d] || raw->sourceid == xtest_device_ids[d]) return INPUT_IGNORE;
    }
    if (raw->evtype == XI_RawKeyPress && esc_keycode && raw->detail == (int)esc_keycode) return INPUT_ESCAPE;
    if (!monitor_takeover) return INPUT_IGNORE;
    if (raw->evtype == XI_RawKeyPress) return INPUT_KEY;
    if (raw->evtype == XI_RawButtonPress) return INPUT_BUTTON;
    if (raw->evtype == XI_RawMotion && raw->valuators.mask_len > 0 && raw->raw_values) {
        const double *values = raw->raw_values;
        if (XIMaskIsSet(raw->valuators.mask, 0)) dx += *values++;
        if (XIMaskIsSet(raw->valuators.mask, 1)) dy += *values;
        if (dx * dx + dy * dy >= TAKEOVER_MOVE_PX * TAKEOVER_MOVE_PX) {
            dx = dy = 0;
            return INPUT_MOVE;
        }
    }
    return INPUT_IGNORE;
}
#endif

/* Drain during execution as well as between commands. XTEST source IDs identify
 * our input without suppressing physical events arriving at the same time. */
static bool drain_input(Display *dpy, bool monitor_takeover) {
    bool interrupted = false;
    (void)monitor_takeover;
    while (dpy && XPending(dpy) > 0) {
        XEvent ev;
        XNextEvent(dpy, &ev);
#ifdef HAVE_XINPUT2
        if (xi_opcode < 0 || ev.xcookie.type != GenericEvent || ev.xcookie.extension != xi_opcode ||
            !XGetEventData(dpy, &ev.xcookie)) continue;
        PhysicalInput input = classify_input((const XIRawEvent *)ev.xcookie.data, monitor_takeover);
        XFreeEventData(dpy, &ev.xcookie);
        if (input == INPUT_IGNORE) continue;
        if (monitor_takeover) interrupted = true;
        if (input == INPUT_ESCAPE) {
            XkbStateRec state = {0};
            if (XkbGetState(dpy, XkbUseCoreKbd, &state) != Success ||
                !(state.mods & (ControlMask | Mod1Mask | Mod4Mask))) {
                write_json_line("{\"type\":\"user_event\",\"kind\":\"escape_down\"}");
                continue;
            }
        }
        if (!monitor_takeover) continue;
        if (input == INPUT_MOVE) {
            write_json_line("{\"type\":\"user_event\",\"kind\":\"human_takeover\",\"detail\":\"mouse_move\"}");
        } else if (input == INPUT_BUTTON) {
            write_json_line("{\"type\":\"user_event\",\"kind\":\"human_takeover\",\"detail\":\"mouse_button\"}");
        } else {
            write_json_line("{\"type\":\"user_event\",\"kind\":\"human_takeover\",\"detail\":\"key_down\"}");
        }
#endif
    }
    return interrupted;
}

typedef struct {
    char *buffer;
    size_t *length;
    char *next;
} PendingCommands;

/* Peek at complete commands without consuming them. The main loop still owns
 * command order and acknowledges abort only after held input is released. */
static bool queued_abort(PendingCommands *pending) {
    char *nl;
    while ((nl = strchr(pending->next, '\n'))) {
        char type[64] = {0};
        *nl = '\0';
        json_get_string(pending->next, "type", type, sizeof(type), NULL);
        *nl = '\n';
        pending->next = nl + 1;
        if (!strcmp(type, "abort_execution") || !strcmp(type, "shutdown")) return true;
    }
    return false;
}

static bool step_interrupted(Display *dpy, PendingCommands *pending) {
    if (!g_running || drain_input(dpy, true) || queued_abort(pending)) return true;
    struct pollfd input = {STDIN_FILENO, POLLIN, 0};
    if (poll(&input, 1, 0) == 0) return false;
    size_t remaining = MAX_STDIN_LINE_BYTES - *pending->length - 1;
    if (!(input.revents & POLLIN) || !remaining) return true;
    ssize_t nr = read(STDIN_FILENO, pending->buffer + *pending->length, remaining);
    if (nr <= 0) return true;
    *pending->length += (size_t)nr;
    pending->buffer[*pending->length] = '\0';
    return queued_abort(pending);
}

static bool type_utf8_via_xtest(Display *dpy, const char *text, PendingCommands *pending) {
    KeyCode shift_kc = XKeysymToKeycode(dpy, XK_Shift_L);
    KeyCode scratch_kc = 0;
    bool scratch_checked = false;
    bool scratch_dirty = false;
    const char *p = text;

    while (*p) {
        if (step_interrupted(dpy, pending)) break;
        uint32_t cp = decode_next_utf8(&p);
        if (cp == 0 || cp == 0xFFFD) continue;

        KeySym ks = NoSymbol;
        if (cp == '\n' || cp == '\r') ks = XK_Return;
        else if (cp == '\t') ks = XK_Tab;
        else if (cp >= 0x20 && cp <= 0xFF) ks = (KeySym)cp;
        else if (cp > 0xFF) ks = (KeySym)(0x01000000U | cp);
        if (ks == NoSymbol) continue;

        KeyCode kc = 0;
        bool need_shift = false;
        bool mapped_scratch = false;

        if (!lookup_keycode_and_level(dpy, ks, &kc, &need_shift)) {
            if (!scratch_checked) {
                scratch_kc = find_unused_scratch_keycode(dpy);
                scratch_checked = true;
            }
            if (scratch_kc != 0) {
                KeySym syms[2] = {ks, ks};
                XChangeKeyboardMapping(dpy, scratch_kc, 2, syms, 1);
                XSync(dpy, False);
                kc = scratch_kc;
                need_shift = false;
                mapped_scratch = true;
                scratch_dirty = true;
            }
        }

        if (kc != 0) {
            if (need_shift && shift_kc) XTestFakeKeyEvent(dpy, shift_kc, True, CurrentTime);
            XTestFakeKeyEvent(dpy, kc, True, CurrentTime);
            XTestFakeKeyEvent(dpy, kc, False, CurrentTime);
            if (need_shift && shift_kc) XTestFakeKeyEvent(dpy, shift_kc, False, CurrentTime);
            if (mapped_scratch) {
                XSync(dpy, False);
            }
        }
    }

    if (scratch_dirty && scratch_kc != 0) {
        KeySym empty[2] = {NoSymbol, NoSymbol};
        XChangeKeyboardMapping(dpy, scratch_kc, 2, empty, 1);
    }
    XSync(dpy, False);
    return !*p && !step_interrupted(dpy, pending);
}

static void record_held_keycode(KeyCode held[MAX_HELD_KEYCODES], int *held_count, KeyCode kc, bool down) {
    if (kc == 0) return;
    if (down) {
        for (int i = 0; i < *held_count; ++i) {
            if (held[i] == kc) return;
        }
        if (*held_count < MAX_HELD_KEYCODES) {
            held[(*held_count)++] = kc;
        }
    } else {
        for (int i = 0; i < *held_count; ++i) {
            if (held[i] == kc) {
                held[i] = held[--(*held_count)];
                return;
            }
        }
    }
}

static void release_all_held_keycodes(Display *dpy, KeyCode held[MAX_HELD_KEYCODES], int *held_count) {
    if (!dpy) {
        *held_count = 0;
        g_held_mouse_btn = 0;
        return;
    }
    if (g_held_mouse_btn != 0) {
        XTestFakeButtonEvent(dpy, g_held_mouse_btn, False, CurrentTime);
        g_held_mouse_btn = 0;
    }
    for (int i = *held_count - 1; i >= 0; --i) {
        XTestFakeKeyEvent(dpy, held[i], False, CurrentTime);
    }
    *held_count = 0;
    XSync(dpy, False);
}

static int run_selftest(void) {
    int passed = 0;

    char commands[128] = "{\"type\":\"configure\"}\n{\"type\":\"abort_execution\"}";
    size_t length = strlen(commands);
    PendingCommands pending = {commands, &length, commands};
    if (queued_abort(&pending)) {
        write_json_line("{\"ok\":false,\"failedTest\":\"partial_abort\"}");
        return 1;
    }
    strcat(commands, "\n");
    if (!queued_abort(&pending) || strcmp(commands, "{\"type\":\"configure\"}\n{\"type\":\"abort_execution\"}\n")) {
        write_json_line("{\"ok\":false,\"failedTest\":\"queued_abort\"}");
        return 1;
    }
    ++passed;

#ifdef HAVE_XINPUT2
    /* Interleave two hardware Esc presses and a pointer takeover with XTEST. */
    esc_keycode = 9;
    xtest_device_count = 1;
    xtest_device_ids[0] = 7;
    XIRawEvent key = {.evtype = XI_RawKeyPress, .detail = 9, .sourceid = 8};
    XIRawEvent synthetic = {.evtype = XI_RawKeyPress, .detail = 9, .sourceid = 7};
    unsigned char axis_mask = 3;
    double delta[] = {8, 0};
    XIRawEvent move = {.evtype = XI_RawMotion, .sourceid = 8, .raw_values = delta};
    move.valuators.mask_len = 1;
    move.valuators.mask = &axis_mask;
    if (classify_input(&key, true) != INPUT_ESCAPE ||
        classify_input(&synthetic, true) != INPUT_IGNORE ||
        classify_input(&key, true) != INPUT_ESCAPE ||
        classify_input(&move, true) != INPUT_IGNORE ||
        classify_input(&synthetic, true) != INPUT_IGNORE ||
        classify_input(&move, true) != INPUT_MOVE) {
        write_json_line("{\"ok\":false,\"failedTest\":\"physical_takeover\"}");
        return 1;
    }
    ++passed;
#endif

    /* 1. Zero-width / bidi UTF-8 format stripping without splitting multi-byte chars */
    char cleaned[128];
    sanitize_utf8_label("Confirm\xE2\x80\x8B \xE2\x80\xAETransfer\xEF\xBB\xBF \xC3\xA9", cleaned, sizeof(cleaned));
    if (strcmp(cleaned, "Confirm Transfer \xC3\xA9") != 0) {
        write_json_line("{\"ok\":false,\"failedTest\":\"utf8_format_strip\"}");
        return 1;
    }
    ++passed;

    /* 2. /proc/self/stat starttime TOCTOU verification */
    char st1[64], st2[64];
    if (!read_proc_starttime(getpid(), st1, sizeof(st1)) ||
        !read_proc_starttime(getpid(), st2, sizeof(st2)) ||
        strcmp(st1, st2) != 0) {
        write_json_line("{\"ok\":false,\"failedTest\":\"proc_starttime_toctou\"}");
        return 1;
    }
    ++passed;

    /* 3. Solid-black password masking + luma verification */
    RgbImage img = {160, 100, (uint8_t *)malloc(160 * 100 * 3)};
    if (!img.rgb) return 1;
    memset(img.rgb, 220, 160 * 100 * 3);
    PixelRect mask = {0, 0, 80, 50};
    PixelRect applied[1];
    if (apply_black_password_masks(&img, &mask, 1, applied) != 1) {
        free_rgb_image(&img);
        write_json_line("{\"ok\":false,\"failedTest\":\"password_mask_apply\"}");
        return 1;
    }
    int luma[LUMA_COLS * LUMA_ROWS];
    sample_luma_grid(&img, luma);
    if (luma[1 * LUMA_COLS + 1] != 0 || luma[8 * LUMA_COLS + 12] < 180) {
        free_rgb_image(&img);
        write_json_line("{\"ok\":false,\"failedTest\":\"password_mask_luma\"}");
        return 1;
    }
    ++passed;

    /* 4. Luma tile diffing & JPEG SOI header verification when encoder is compiled in */
    int tiles[16];
    if (compute_changed_tiles(luma, true, luma, tiles) != 0) {
        free_rgb_image(&img);
        write_json_line("{\"ok\":false,\"failedTest\":\"luma_diff_identical\"}");
        return 1;
    }
    int mutated[LUMA_COLS * LUMA_ROWS];
    memcpy(mutated, luma, sizeof(luma));
    mutated[0] = 210;
    if (compute_changed_tiles(luma, true, mutated, tiles) != 1 || tiles[0] != 0) {
        free_rgb_image(&img);
        write_json_line("{\"ok\":false,\"failedTest\":\"luma_diff_tile0\"}");
        return 1;
    }
#if defined(HAVE_GDK_PIXBUF) || defined(HAVE_LIBJPEG)
    char *jpeg_b64 = NULL;
    if (!encode_jpeg_base64(&img, &jpeg_b64) || !jpeg_b64 || strncmp(jpeg_b64, "/9j/", 4) != 0) {
        free(jpeg_b64);
        free_rgb_image(&img);
        write_json_line("{\"ok\":false,\"failedTest\":\"jpeg_encode_header\"}");
        return 1;
    }
    free(jpeg_b64);
#endif
    free_rgb_image(&img);
    ++passed;

    /* 5. Depth-aware nested JSON extraction & \uXXXX decoding */
    const char *env =
        "{\"mode\":\"control\",\"step\":{\"type\":\"type\",\"text\":\"a\\u0040b\",\"x\":42},\"type\":\"execute_step\",\"reqId\":\"r1\"}";
    char outer_type[32], step_slice[128], inner_text[32];
    double x = 0;
    if (!json_get_string(env, "type", outer_type, sizeof(outer_type), NULL) ||
        strcmp(outer_type, "execute_step") != 0 ||
        !json_get_object_slice(env, "step", step_slice, sizeof(step_slice)) ||
        !json_get_string(step_slice, "text", inner_text, sizeof(inner_text), NULL) ||
        strcmp(inner_text, "a@b") != 0 ||
        !json_get_number(step_slice, "x", &x) || (int)x != 42) {
        write_json_line("{\"ok\":false,\"failedTest\":\"depth_aware_json\"}");
        return 1;
    }
    ++passed;

    printf(
        "{\"ok\":true,\"protocol\":\"%s\",\"platform\":\"linux\",\"testsPassed\":%d}\n",
        PROTOCOL_VERSION,
        passed
    );
    fflush(stdout);
    return 0;
}

static void emit_elements_array_json(const LinuxSnapshot *snap, double sx, double sy) {
    fputc('[', stdout);
    for (int i = 0; i < snap->element_count; ++i) {
        const LinuxUiElement *el = &snap->elements[i];
        if (i > 0) fputc(',', stdout);
        int fx = (int)lround(el->screen_rect.x * sx);
        int fy = (int)lround(el->screen_rect.y * sy);
        int fw = (int)lround(el->screen_rect.width * sx);
        int fh = (int)lround(el->screen_rect.height * sy);
        if (fw < 1) fw = 1;
        if (fh < 1) fh = 1;
        fprintf(stdout, "{\"id\":%d,\"role\":\"", el->id);
        json_write_escaped(stdout, el->role);
        fputs("\",\"name\":\"", stdout);
        json_write_escaped(stdout, el->name);
        fputs("\",\"description\":\"", stdout);
        json_write_escaped(stdout, el->description);
        fprintf(
            stdout,
            "\",\"enabled\":%s,\"focused\":%s,"
            "\"bounds\":{\"x\":%d,\"y\":%d,\"width\":%d,\"height\":%d},"
            "\"screenBounds\":{\"x\":%d,\"y\":%d,\"width\":%d,\"height\":%d}}",
            el->enabled ? "true" : "false",
            el->focused ? "true" : "false",
            fx, fy, fw, fh,
            el->screen_rect.x, el->screen_rect.y, el->screen_rect.width, el->screen_rect.height
        );
    }
    fputc(']', stdout);
}

static void emit_frame_json(
    uint64_t frame_seq,
    uint64_t elem_seq,
    int screen_w,
    int screen_h,
    const RgbImage *scaled,
    const char *jpeg_b64,
    const PixelRect *masks,
    int mask_count,
    const int *changed_tiles,
    int changed_count,
    const int luma[LUMA_COLS * LUMA_ROWS],
    const LinuxSnapshot *snap,
    const char *scoped_app,
    pid_t scoped_pid,
    const char *scoped_starttime,
    const PixelRect *allowed_rects,
    int allowed_count,
    const char *req_id
) {
    double sx = (double)scaled->width / (double)(screen_w > 0 ? screen_w : 1);
    double sy = (double)scaled->height / (double)(screen_h > 0 ? screen_h : 1);

    if (req_id && req_id[0]) {
        fputs("{\"ok\":true,\"reqId\":\"", stdout);
        json_write_escaped(stdout, req_id);
        fputs("\",\"frame\":", stdout);
    }

    fprintf(
        stdout,
        "{\"type\":\"frame\",\"frameId\":\"f%llu\",\"elementSnapshotId\":\"e%llu\","
        "\"capturedAt\":%lld,\"width\":%d,\"height\":%d,\"displayId\":null,"
        "\"monitorBounds\":{\"x\":0,\"y\":0,\"width\":%d,\"height\":%d},\"scaleFactor\":1,",
        (unsigned long long)frame_seq,
        (unsigned long long)elem_seq,
        (long long)now_millis(),
        scaled->width,
        scaled->height,
        screen_w,
        screen_h
    );

    fputs("\"jpegBase64\":\"", stdout);
    fputs(jpeg_b64, stdout);
    fputs("\",\"maskedRects\":[", stdout);
    for (int i = 0; i < mask_count; ++i) {
        if (i > 0) fputc(',', stdout);
        fprintf(
            stdout,
            "{\"x\":%d,\"y\":%d,\"width\":%d,\"height\":%d}",
            masks[i].x,
            masks[i].y,
            masks[i].width,
            masks[i].height
        );
    }
    fputs("],\"changedTiles\":[", stdout);
    for (int i = 0; i < changed_count; ++i) {
        if (i > 0) fputc(',', stdout);
        fprintf(stdout, "%d", changed_tiles[i]);
    }
    fputs("],\"lumaGrid\":{\"cols\":16,\"rows\":10,\"samples\":[", stdout);
    for (int i = 0; i < LUMA_COLS * LUMA_ROWS; ++i) {
        if (i > 0) fputc(',', stdout);
        fprintf(stdout, "%d", luma[i]);
    }
    fputs("]},\"elements\":", stdout);
    emit_elements_array_json(snap, sx, sy);

    if (scoped_app && scoped_app[0]) {
        fputs(",\"scopedApp\":\"", stdout);
        json_write_escaped(stdout, scoped_app);
        fputc('"', stdout);
        if (scoped_pid > 0) {
            fprintf(stdout, ",\"scopedPid\":%d", (int)scoped_pid);
        }
        if (scoped_starttime && scoped_starttime[0]) {
            fputs(",\"scopedProcessStart\":\"", stdout);
            json_write_escaped(stdout, scoped_starttime);
            fputc('"', stdout);
        }
        fputs(",\"allowedRects\":[", stdout);
        for (int i = 0; i < allowed_count; ++i) {
            if (i > 0) fputc(',', stdout);
            int ax0 = (int)floor(allowed_rects[i].x * sx);
            int ay0 = (int)floor(allowed_rects[i].y * sy);
            int ax1 = (int)ceil((allowed_rects[i].x + allowed_rects[i].width) * sx);
            int ay1 = (int)ceil((allowed_rects[i].y + allowed_rects[i].height) * sy);
            fprintf(
                stdout,
                "{\"x\":%d,\"y\":%d,\"width\":%d,\"height\":%d}",
                ax0, ay0, ax1 > ax0 ? ax1 - ax0 : 1, ay1 > ay0 ? ay1 - ay0 : 1
            );
        }
        fputc(']', stdout);
    }

    if (snap->frontmost_pid > 0) {
        fprintf(stdout, ",\"frontmostPid\":%d", (int)snap->frontmost_pid);
    }
    if (snap->frontmost_app[0]) {
        fputs(",\"frontmostApp\":\"", stdout);
        json_write_escaped(stdout, snap->frontmost_app);
        fputc('"', stdout);
    }
    if (snap->frontmost_bundle_id[0]) {
        fputs(",\"frontmostBundleId\":\"", stdout);
        json_write_escaped(stdout, snap->frontmost_bundle_id);
        fputc('"', stdout);
    }
    if (snap->window_title[0]) {
        fputs(",\"windowTitle\":\"", stdout);
        json_write_escaped(stdout, snap->window_title);
        fputc('"', stdout);
    }
    if (snap->focused_id > 0) {
        fprintf(stdout, ",\"focusedElementId\":%d", snap->focused_id);
    }
    fputc('}', stdout);
    if (req_id && req_id[0]) {
        fputc('}', stdout);
    }
    fputc('\n', stdout);
    fflush(stdout);
}

static void write_req_reply(
    const char *req_id,
    bool ok,
    bool held,
    bool blocked,
    const char *reason,
    const char *mechanism
) {
    fprintf(stdout, "{\"ok\":%s", ok ? "true" : "false");
    if (held) fputs(",\"held\":true", stdout);
    if (blocked) fputs(",\"blocked\":true", stdout);
    if (reason && reason[0]) {
        fputs(",\"reason\":\"", stdout);
        json_write_escaped(stdout, reason);
        fputc('"', stdout);
    }
    if (mechanism && mechanism[0]) {
        fputs(",\"mechanism\":\"", stdout);
        json_write_escaped(stdout, mechanism);
        fputc('"', stdout);
    }
    if (req_id && req_id[0]) {
        fputs(",\"reqId\":\"", stdout);
        json_write_escaped(stdout, req_id);
        fputc('"', stdout);
    }
    fputs("}\n", stdout);
    fflush(stdout);
}

static int parse_step_modifier_keycodes(Display *dpy, const char *step_json, KeyCode out_kcs[4]) {
    int count = 0;
    const char *v = find_json_key_depth1(step_json, "modifiers");
    if (!v || *v != '[') return 0;
    ++v;
    while (*v && *v != ']' && count < 4) {
        if (*v == '"') {
            const char *endq = skip_json_str(v);
            size_t len = (endq > v + 1) ? (size_t)(endq - v - 2) : 0;
            KeySym ks = NoSymbol;
            if ((len == 4 && strncasecmp(v + 1, "ctrl", 4) == 0) ||
                (len == 7 && strncasecmp(v + 1, "control", 7) == 0)) {
                ks = XK_Control_L;
            } else if (len == 5 && strncasecmp(v + 1, "shift", 5) == 0) {
                ks = XK_Shift_L;
            } else if ((len == 3 && strncasecmp(v + 1, "alt", 3) == 0) ||
                       (len == 6 && strncasecmp(v + 1, "option", 6) == 0)) {
                ks = XK_Alt_L;
            } else if ((len == 5 && strncasecmp(v + 1, "super", 5) == 0) ||
                       (len == 4 && strncasecmp(v + 1, "meta", 4) == 0) ||
                       (len == 3 && strncasecmp(v + 1, "cmd", 3) == 0)) {
                ks = XK_Super_L;
            }
            if (ks != NoSymbol) {
                KeyCode kc = XKeysymToKeycode(dpy, ks);
                if (kc != 0) out_kcs[count++] = kc;
            }
            v = endq;
            continue;
        }
        ++v;
    }
    return count;
}

static void press_modifiers(Display *dpy, const KeyCode *kcs, int count, bool down) {
    if (down) {
        for (int i = 0; i < count; ++i) {
            XTestFakeKeyEvent(dpy, kcs[i], True, CurrentTime);
        }
    } else {
        for (int i = count - 1; i >= 0; --i) {
            XTestFakeKeyEvent(dpy, kcs[i], False, CurrentTime);
        }
    }
}

static bool parse_rect_json(const char *obj_json, const char *key, PixelRect *out) {
    char slice[256];
    if (!obj_json || !obj_json[0] || !json_get_object_slice(obj_json, key, slice, sizeof(slice))) {
        return false;
    }
    double x = 0, y = 0, w = 0, h = 0;
    if (!json_get_number(slice, "x", &x) || !json_get_number(slice, "y", &y) ||
        !json_get_number(slice, "width", &w) || !json_get_number(slice, "height", &h) ||
        w <= 0 || h <= 0) {
        return false;
    }
    *out = (PixelRect){(int)lround(x), (int)lround(y), (int)lround(w), (int)lround(h)};
    return true;
}

static bool verify_resolved_element_identity(const LinuxUiElement *live_el, const char *resolved_obj) {
    if (!live_el || !resolved_obj || !resolved_obj[0]) return true;
    char exp_role[64] = {0}, exp_name[164] = {0};
    bool role_null = false, name_null = false;
    if (json_get_string(resolved_obj, "role", exp_role, sizeof(exp_role), &role_null) &&
        !role_null && exp_role[0] && strcasecmp(exp_role, live_el->role) != 0) {
        return false;
    }
    if (json_get_string(resolved_obj, "name", exp_name, sizeof(exp_name), &name_null) &&
        !name_null && exp_name[0] && live_el->name[0] && strcmp(exp_name, live_el->name) != 0) {
        return false;
    }
    return true;
}

static bool resolve_point_json(
    const char *obj_json,
    const char *resolved_obj,
    const LinuxSnapshot *snap,
    double frame_w,
    double frame_h,
    PixelRect mon_bounds,
    int *out_x,
    int *out_y,
    bool *identity_mismatch_out
) {
    if (identity_mismatch_out) *identity_mismatch_out = false;
    double el_id_num = 0;
    if (json_get_number(obj_json, "elementId", &el_id_num) && el_id_num > 0) {
        int want_id = (int)el_id_num;
        for (int i = 0; i < snap->element_count; ++i) {
            if (snap->elements[i].id == want_id) {
                if (!verify_resolved_element_identity(&snap->elements[i], resolved_obj)) {
                    if (identity_mismatch_out) *identity_mismatch_out = true;
                    return false;
                }
                *out_x = snap->elements[i].screen_rect.x + snap->elements[i].screen_rect.width / 2;
                *out_y = snap->elements[i].screen_rect.y + snap->elements[i].screen_rect.height / 2;
                return true;
            }
        }
        if (identity_mismatch_out) *identity_mismatch_out = true;
        return false;
    }
    double rx = 0, ry = 0;
    if (!json_get_number(obj_json, "x", &rx) || !json_get_number(obj_json, "y", &ry)) {
        return false;
    }
    *out_x = mon_bounds.x + (int)lround((rx / frame_w) * mon_bounds.width);
    *out_y = mon_bounds.y + (int)lround((ry / frame_h) * mon_bounds.height);
    return true;
}

static void execute_linux_step(
    Display *dpy,
    bool has_xtest,
    const char *envelope,
    const char *req_id,
    const LinuxSnapshot *snap,
    const char *default_scoped_app,
    pid_t scoped_pid,
    const char *scoped_starttime,
    KeyCode held_kcs[MAX_HELD_KEYCODES],
    int *held_kc_count,
    PendingCommands *pending
) {
    char step[16384];
    if (!json_get_object_slice(envelope, "step", step, sizeof(step))) {
        write_req_reply(req_id, false, false, false, "invalid_step", NULL);
        return;
    }

    char step_type[32] = {0};
    char mode[32] = "control";
    json_get_string(step, "type", step_type, sizeof(step_type), NULL);
    json_get_string(envelope, "mode", mode, sizeof(mode), NULL);

    if (strcmp(step_type, "wait") == 0) {
        double dur = 100;
        json_get_number(step, "durationMs", &dur);
        int clamped = dur < 0 ? 0 : (dur > 5000 ? 5000 : (int)dur);
        while (clamped > 0) {
            if (step_interrupted(strcmp(mode, "background") == 0 ? NULL : dpy, pending)) goto interrupted;
            int slice = clamped < 10 ? clamped : 10;
            usleep((useconds_t)slice * 1000);
            clamped -= slice;
        }
        write_req_reply(req_id, true, false, false, NULL, "wait");
        return;
    }

    if (!dpy) {
        write_req_reply(req_id, false, true, false, "display_unavailable", NULL);
        return;
    }

    char req_scoped[128] = {0};
    bool req_scoped_null = false;
    const char *effective_scoped = default_scoped_app;
    if (json_get_string(envelope, "scopedApp", req_scoped, sizeof(req_scoped), &req_scoped_null)) {
        effective_scoped = req_scoped_null ? "" : req_scoped;
    }

    /* Enforce scoped process liveness & PID starttime continuity across BOTH Background & Control */
    if (effective_scoped && effective_scoped[0]) {
        if (scoped_pid > 0 && scoped_starttime && scoped_starttime[0]) {
            char curr_st[64] = {0};
            if (!read_proc_starttime(scoped_pid, curr_st, sizeof(curr_st))) {
                write_req_reply(req_id, false, true, false, "scoped_app_not_running", NULL);
                return;
            }
            if (strcmp(curr_st, scoped_starttime) != 0) {
                write_req_reply(req_id, false, true, false, "scoped_pid_reused", NULL);
                return;
            }
        }
    }

    double el_id_num = 0;
    const LinuxUiElement *target_el = NULL;
    char resolved_el_obj[1024] = {0};
    char resolved_from_obj[1024] = {0};
    char resolved_to_obj[1024] = {0};
    json_get_object_slice(envelope, "resolvedElement", resolved_el_obj, sizeof(resolved_el_obj));
    json_get_object_slice(envelope, "resolvedFrom", resolved_from_obj, sizeof(resolved_from_obj));
    json_get_object_slice(envelope, "resolvedTo", resolved_to_obj, sizeof(resolved_to_obj));

    if (json_get_number(step, "elementId", &el_id_num) && el_id_num > 0) {
        int want_id = (int)el_id_num;
        for (int i = 0; i < snap->element_count; ++i) {
            if (snap->elements[i].id == want_id) {
                target_el = &snap->elements[i];
                break;
            }
        }
        if (!target_el || !verify_resolved_element_identity(target_el, resolved_el_obj)) {
            write_req_reply(req_id, false, false, true, "target_element_changed", NULL);
            return;
        }
    }

    /* Fail-closed live AT-SPI password verification before typing or sending keys */
    if (strcmp(step_type, "type") == 0 || strcmp(step_type, "key") == 0) {
        if (snap->focused_is_password || snap->unbounded_password) {
            write_req_reply(req_id, false, false, true, "password_field_blocked", NULL);
            return;
        }
#ifdef HAVE_ATSPI
        bool check_failed = false;
        if (live_check_node_or_focus_is_password(target_el ? target_el->acc : NULL, &check_failed)) {
            write_req_reply(
                req_id,
                false,
                check_failed,
                !check_failed,
                check_failed ? "password_check_unavailable" : "password_field_blocked",
                NULL
            );
            return;
        }
#else
        write_req_reply(req_id, false, true, false, "password_check_unavailable", NULL);
        return;
#endif
    }

    int screen = DefaultScreen(dpy);
    int screen_w = DisplayWidth(dpy, screen);
    int screen_h = DisplayHeight(dpy, screen);
    PixelRect mon_bounds = {0, 0, screen_w, screen_h};
    parse_rect_json(envelope, "monitorBounds", &mon_bounds);
    double frame_w = mon_bounds.width > 0 ? mon_bounds.width : screen_w;
    double frame_h = mon_bounds.height > 0 ? mon_bounds.height : screen_h;
    json_get_number(envelope, "frameWidth", &frame_w);
    json_get_number(envelope, "frameHeight", &frame_h);
    if (frame_w < 1) frame_w = 1;
    if (frame_h < 1) frame_h = 1;

    if (strcmp(mode, "background") == 0) {
        if (step_interrupted(NULL, pending)) goto interrupted;
#ifdef HAVE_ATSPI
        if ((strcmp(step_type, "click") == 0) && target_el && target_el->acc) {
            AtspiAction *act = atspi_accessible_get_action_iface(target_el->acc);
            if (act) {
                gboolean ok = atspi_action_do_action(act, 0, NULL);
                g_object_unref(act);
                if (ok) {
                    write_req_reply(req_id, true, false, false, NULL, "atspi_action");
                    return;
                }
            }
        }
        if ((strcmp(step_type, "type") == 0) && target_el && target_el->acc) {
            char text[8192] = {0};
            if (json_get_string(step, "text", text, sizeof(text), NULL) && text[0]) {
                AtspiEditableText *edit = atspi_accessible_get_editable_text_iface(target_el->acc);
                AtspiText *field = atspi_accessible_get_text_iface(target_el->acc);
                if (edit && field) {
                    GError *error = NULL;
                    gint selections = atspi_text_get_n_selections(field, &error);
                    gint caret = !error && selections == 0 ? atspi_text_get_caret_offset(field, &error) : -1;
                    gboolean ok = !error && caret >= 0 &&
                        atspi_editable_text_insert_text(edit, caret, text, (gint)strlen(text), &error);
                    if (ok) {
                        atspi_text_set_caret_offset(field, caret + (gint)g_utf8_strlen(text, -1), NULL);
                    }
                    g_clear_error(&error);
                    g_object_unref(field);
                    g_object_unref(edit);
                    if (ok) {
                        bool submit = false;
                        if (json_get_bool(step, "submit", &submit) && submit) {
                            if (step_interrupted(NULL, pending)) goto interrupted;
                            AtspiAction *act = atspi_accessible_get_action_iface(target_el->acc);
                            gboolean submitted = act && atspi_action_do_action(act, 0, NULL);
                            if (act) g_object_unref(act);
                            if (!submitted) {
                                write_req_reply(req_id, false, false, false, "submit_failed", NULL);
                                return;
                            }
                        }
                        write_req_reply(req_id, true, false, false, NULL, "atspi_editable_text");
                        return;
                    }
                } else {
                    if (field) g_object_unref(field);
                    if (edit) g_object_unref(edit);
                }
            }
        }
#endif
        write_req_reply(req_id, false, false, false, "background_unsupported_for_step", NULL);
        return;
    }

    if (!has_xtest) {
        write_req_reply(req_id, false, true, false, "xtest_unavailable", NULL);
        return;
    }

    if (step_interrupted(dpy, pending)) goto interrupted;
    if (effective_scoped && effective_scoped[0]) {
        pid_t active_pid = 0;
        Window active_win = get_active_x11_window(dpy, &active_pid, NULL, 0);
        if ((active_win == None || is_own_openwhispr_pid(dpy, active_win, active_pid)) &&
            scoped_pid > 0) {
            Window scoped_win = find_top_window_for_pid(dpy, scoped_pid);
            if (scoped_win != None) {
                activate_x11_window(dpy, scoped_win);
                active_win = get_active_x11_window(dpy, &active_pid, NULL, 0);
            }
        }
        pid_t win_pid = 0;
        if (active_win == None || !window_matches_scoped_app(dpy, active_win, effective_scoped, &win_pid)) {
            write_req_reply(req_id, false, false, true, "scoped_app_not_frontmost", NULL);
            return;
        }
        if (scoped_pid > 0 && win_pid != scoped_pid) {
            write_req_reply(req_id, false, true, false, "scoped_pid_reused", NULL);
            return;
        }
    } else {
        pid_t active_pid = 0;
        Window active_win = get_active_x11_window(dpy, &active_pid, NULL, 0);
        if (active_win == None || is_own_openwhispr_pid(dpy, active_win, active_pid)) {
            Window target_win = snap->frontmost_pid > 0
                ? find_top_window_for_pid(dpy, snap->frontmost_pid)
                : None;
            if (target_win == None) {
                target_win = find_topmost_non_own_x11_window(dpy, NULL, NULL, 0);
            }
            if (target_win != None) {
                activate_x11_window(dpy, target_win);
            }
        }
    }

    if (step_interrupted(dpy, pending)) goto interrupted;

    KeyCode mod_kcs[4];
    int mod_count = parse_step_modifier_keycodes(dpy, step, mod_kcs);

    if (strcmp(step_type, "click") == 0 || strcmp(step_type, "doubleClick") == 0) {
        int tx = 0, ty = 0;
        bool id_mismatch = false;
        if (!resolve_point_json(
                step, resolved_el_obj, snap, frame_w, frame_h, mon_bounds, &tx, &ty, &id_mismatch
            )) {
            write_req_reply(
                req_id,
                false,
                false,
                id_mismatch,
                id_mismatch ? "target_element_changed" : "target_point_unresolved",
                NULL
            );
            return;
        }

        char btn_name[16] = "left";
        json_get_string(step, "button", btn_name, sizeof(btn_name), NULL);
        unsigned int btn = strcmp(btn_name, "right") == 0 ? 3 : (strcmp(btn_name, "middle") == 0 ? 2 : 1);

        XTestFakeMotionEvent(dpy, screen, tx, ty, CurrentTime);
        press_modifiers(dpy, mod_kcs, mod_count, true);
        int clicks = strcmp(step_type, "doubleClick") == 0 ? 2 : 1;
        for (int c = 0; c < clicks; ++c) {
            if (c > 0) {
                XSync(dpy, False);
                usleep(35000);
                if (step_interrupted(dpy, pending)) {
                    press_modifiers(dpy, mod_kcs, mod_count, false);
                    goto interrupted;
                }
            }
            XTestFakeButtonEvent(dpy, btn, True, CurrentTime);
            XTestFakeButtonEvent(dpy, btn, False, CurrentTime);
        }
        press_modifiers(dpy, mod_kcs, mod_count, false);
        XSync(dpy, False);
        write_req_reply(req_id, true, false, false, NULL, "xtest_button");
        return;
    }

    if (strcmp(step_type, "drag") == 0) {
        char from_obj[512] = {0}, to_obj[512] = {0};
        int fx = 0, fy = 0, tx = 0, ty = 0;
        bool from_mismatch = false, to_mismatch = false;
        if (!json_get_object_slice(step, "from", from_obj, sizeof(from_obj)) ||
            !json_get_object_slice(step, "to", to_obj, sizeof(to_obj)) ||
            !resolve_point_json(
                from_obj, resolved_from_obj, snap, frame_w, frame_h, mon_bounds, &fx, &fy, &from_mismatch
            ) ||
            !resolve_point_json(
                to_obj, resolved_to_obj, snap, frame_w, frame_h, mon_bounds, &tx, &ty, &to_mismatch
            )) {
            bool mismatch = from_mismatch || to_mismatch;
            write_req_reply(
                req_id,
                false,
                false,
                mismatch,
                mismatch ? "target_element_changed" : "target_point_unresolved",
                NULL
            );
            return;
        }

        char btn_name[16] = "left";
        json_get_string(step, "button", btn_name, sizeof(btn_name), NULL);
        unsigned int btn = strcmp(btn_name, "right") == 0 ? 3 : (strcmp(btn_name, "middle") == 0 ? 2 : 1);

        XTestFakeMotionEvent(dpy, screen, fx, fy, CurrentTime);
        press_modifiers(dpy, mod_kcs, mod_count, true);
        XTestFakeButtonEvent(dpy, btn, True, CurrentTime);
        g_held_mouse_btn = btn;
        XSync(dpy, False);
        for (int s = 1; s <= 8; ++s) {
            if (step_interrupted(dpy, pending)) {
                press_modifiers(dpy, mod_kcs, mod_count, false);
                goto interrupted;
            }
            int ix = fx + ((tx - fx) * s) / 8;
            int iy = fy + ((ty - fy) * s) / 8;
            XTestFakeMotionEvent(dpy, screen, ix, iy, CurrentTime);
            XSync(dpy, False);
            usleep(6000);
        }
        XTestFakeButtonEvent(dpy, btn, False, CurrentTime);
        g_held_mouse_btn = 0;
        press_modifiers(dpy, mod_kcs, mod_count, false);
        XSync(dpy, False);
        write_req_reply(req_id, true, false, false, NULL, "xtest_drag");
        return;
    }

    if (strcmp(step_type, "key") == 0) {
        char kname[32] = {0};
        char phase[16] = "tap";
        json_get_string(step, "key", kname, sizeof(kname), NULL);
        json_get_string(step, "phase", phase, sizeof(phase), NULL);
        KeySym ks = resolve_x11_keysym(kname);
        KeyCode kc = 0;
        bool need_shift = false;
        if (ks != NoSymbol) {
            if (!lookup_keycode_and_level(dpy, ks, &kc, &need_shift)) {
                kc = XKeysymToKeycode(dpy, ks);
            }
        }
        if (kc == 0) {
            write_req_reply(req_id, false, false, false, "unsupported_key", NULL);
            return;
        }
        KeyCode shift_kc = XKeysymToKeycode(dpy, XK_Shift_L);
        if (strcmp(phase, "down") == 0) {
            press_modifiers(dpy, mod_kcs, mod_count, true);
            for (int i = 0; i < mod_count; ++i) record_held_keycode(held_kcs, held_kc_count, mod_kcs[i], true);
            XTestFakeKeyEvent(dpy, kc, True, CurrentTime);
            record_held_keycode(held_kcs, held_kc_count, kc, true);
        } else if (strcmp(phase, "up") == 0) {
            XTestFakeKeyEvent(dpy, kc, False, CurrentTime);
            record_held_keycode(held_kcs, held_kc_count, kc, false);
            press_modifiers(dpy, mod_kcs, mod_count, false);
            for (int i = 0; i < mod_count; ++i) record_held_keycode(held_kcs, held_kc_count, mod_kcs[i], false);
        } else {
            press_modifiers(dpy, mod_kcs, mod_count, true);
            if (need_shift && shift_kc) XTestFakeKeyEvent(dpy, shift_kc, True, CurrentTime);
            XTestFakeKeyEvent(dpy, kc, True, CurrentTime);
            XTestFakeKeyEvent(dpy, kc, False, CurrentTime);
            if (need_shift && shift_kc) XTestFakeKeyEvent(dpy, shift_kc, False, CurrentTime);
            press_modifiers(dpy, mod_kcs, mod_count, false);
        }
        XSync(dpy, False);
        write_req_reply(req_id, true, false, false, NULL, "xtest_key");
        return;
    }

    if (strcmp(step_type, "scroll") == 0) {
        int sx_pt = 0, sy_pt = 0;
        if (resolve_point_json(
                step, resolved_el_obj, snap, frame_w, frame_h, mon_bounds, &sx_pt, &sy_pt, NULL
            )) {
            XTestFakeMotionEvent(dpy, screen, sx_pt, sy_pt, CurrentTime);
        }
        double dy = 0, dx = 0;
        json_get_number(step, "deltaY", &dy);
        json_get_number(step, "deltaX", &dx);
        if (fabs(dy) > 0.01) {
            unsigned int wheel_btn = dy < 0 ? 4 : 5;
            int ticks = (int)fmin(10.0, fmax(1.0, fabs(dy) / 120.0));
            for (int i = 0; i < ticks; ++i) {
                XTestFakeButtonEvent(dpy, wheel_btn, True, CurrentTime);
                XTestFakeButtonEvent(dpy, wheel_btn, False, CurrentTime);
            }
        }
        if (fabs(dx) > 0.01) {
            unsigned int hwheel_btn = dx < 0 ? 6 : 7;
            int ticks = (int)fmin(10.0, fmax(1.0, fabs(dx) / 120.0));
            for (int i = 0; i < ticks; ++i) {
                XTestFakeButtonEvent(dpy, hwheel_btn, True, CurrentTime);
                XTestFakeButtonEvent(dpy, hwheel_btn, False, CurrentTime);
            }
        }
        XSync(dpy, False);
        write_req_reply(req_id, true, false, false, NULL, "xtest_scroll");
        return;
    }

    if (strcmp(step_type, "type") == 0) {
        char text[8192] = {0};
        if (!json_get_string(step, "text", text, sizeof(text), NULL) || !text[0]) {
            write_req_reply(req_id, false, false, false, "empty_text", NULL);
            return;
        }
        if (target_el) {
            int fx = target_el->screen_rect.x + target_el->screen_rect.width / 2;
            int fy = target_el->screen_rect.y + target_el->screen_rect.height / 2;
            XTestFakeMotionEvent(dpy, screen, fx, fy, CurrentTime);
            XTestFakeButtonEvent(dpy, 1, True, CurrentTime);
            XTestFakeButtonEvent(dpy, 1, False, CurrentTime);
            XSync(dpy, False);
            usleep(12000);
        }
        if (!type_utf8_via_xtest(dpy, text, pending)) goto interrupted;
        bool submit = false;
        if (json_get_bool(step, "submit", &submit) && submit) {
            KeyCode ret_kc = XKeysymToKeycode(dpy, XK_Return);
            if (ret_kc) {
                XTestFakeKeyEvent(dpy, ret_kc, True, CurrentTime);
                XTestFakeKeyEvent(dpy, ret_kc, False, CurrentTime);
                XSync(dpy, False);
            }
        }
        write_req_reply(req_id, true, false, false, NULL, "xtest_type");
        return;
    }

    write_req_reply(req_id, false, false, false, "unsupported_step_type", NULL);
    return;

interrupted:
    release_all_held_keycodes(dpy, held_kcs, held_kc_count);
    write_req_reply(req_id, false, false, true, "aborted", NULL);
}

static void capture_and_emit_linux_frame(
    Display *dpy,
    const char *wayland,
    const char *scoped_app,
    pid_t *scoped_pid_io,
    char *scoped_starttime_io,
    size_t st_cap,
    int max_edge,
    bool include_elements,
    LinuxSnapshot *latest_snap,
    int prev_luma[LUMA_COLS * LUMA_ROWS],
    bool *has_prev_luma,
    uint64_t *frame_seq,
    uint64_t *elem_seq,
    const char *req_id,
    bool skip_if_unchanged
) {
    bool is_snapshot = (req_id != NULL);
    if (!dpy) {
        const char *reason = (wayland && wayland[0]) ? "wayland_display_unsupported" : "display_unavailable";
        if (is_snapshot) {
            write_req_reply(req_id, false, true, false, reason, NULL);
        } else {
            fprintf(stdout, "{\"type\":\"frames_held\",\"reason\":\"%s\"}\n", reason);
            fflush(stdout);
        }
        return;
    }

    RgbImage raw = {0, 0, NULL}, scaled = {0, 0, NULL};
    PixelRect allowed_rects[MAX_SCOPED_RECTS];
    int allowed_count = 0;
    const char *hold_reason = NULL;
    if (!capture_scoped_or_root_rgb(
            dpy, scoped_app, scoped_pid_io, scoped_starttime_io, st_cap,
            &raw, allowed_rects, &allowed_count, &hold_reason
        )) {
        const char *reason = hold_reason ? hold_reason : "capture_failed";
        bool held = (hold_reason != NULL);
        if (is_snapshot) {
            write_req_reply(req_id, false, held, false, reason, NULL);
        } else if (held) {
            fprintf(stdout, "{\"type\":\"frames_held\",\"reason\":\"%s\"}\n", reason);
            fflush(stdout);
        }
        free_rgb_image(&raw);
        return;
    }

    LinuxSnapshot candidate;
    memset(&candidate, 0, sizeof(candidate));
    collect_linux_snapshot(dpy, *scoped_pid_io, include_elements, &candidate);

    if (!candidate.atspi_ready) {
        if (is_snapshot) {
            write_req_reply(req_id, false, true, false, "atspi_unavailable", NULL);
        } else {
            write_json_line("{\"type\":\"frames_held\",\"reason\":\"atspi_unavailable\"}");
        }
        clear_snapshot(&candidate);
        free_rgb_image(&raw);
        return;
    }

    if (candidate.unbounded_password) {
        if (is_snapshot) {
            write_req_reply(req_id, false, true, false, "unbounded_password_field", NULL);
        } else {
            write_json_line("{\"type\":\"frames_held\",\"reason\":\"unbounded_password_field\"}");
        }
        clear_snapshot(&candidate);
        free_rgb_image(&raw);
        return;
    }

    if (!downscale_rgb(&raw, max_edge, &scaled)) {
        if (is_snapshot) write_req_reply(req_id, false, false, false, "capture_failed", NULL);
        clear_snapshot(&candidate);
        free_rgb_image(&raw);
        return;
    }

    double sx = (double)scaled.width / (double)raw.width;
    double sy = (double)scaled.height / (double)raw.height;
    PixelRect fmasks[MAX_PASSWORD_RECTS], applied[MAX_PASSWORD_RECTS];
    for (int i = 0; i < candidate.password_count; ++i) {
        int mx0 = (int)floor(candidate.password_rects[i].x * sx);
        int my0 = (int)floor(candidate.password_rects[i].y * sy);
        int mx1 = (int)ceil((candidate.password_rects[i].x + candidate.password_rects[i].width) * sx);
        int my1 = (int)ceil((candidate.password_rects[i].y + candidate.password_rects[i].height) * sy);
        fmasks[i] = (PixelRect){mx0, my0, mx1 > mx0 ? mx1 - mx0 : 1, my1 > my0 ? my1 - my0 : 1};
    }
    int applied_n = apply_black_password_masks(&scaled, fmasks, candidate.password_count, applied);

    int curr_luma[LUMA_COLS * LUMA_ROWS], ctiles[16];
    sample_luma_grid(&scaled, curr_luma);
    int ccount = compute_changed_tiles(prev_luma, *has_prev_luma, curr_luma, ctiles);

    if (!skip_if_unchanged || !(*has_prev_luma) || ccount > 0) {
        char *b64 = NULL;
        if (encode_jpeg_base64(&scaled, &b64) && b64) {
            memcpy(prev_luma, curr_luma, sizeof(curr_luma));
            *has_prev_luma = true;
            swap_into_latest_snapshot(latest_snap, &candidate);
            emit_frame_json(
                ++(*frame_seq), ++(*elem_seq), raw.width, raw.height,
                &scaled, b64, applied, applied_n,
                ctiles, ccount, curr_luma, latest_snap,
                scoped_app, *scoped_pid_io, scoped_starttime_io,
                allowed_rects, allowed_count,
                is_snapshot ? req_id : NULL
            );
            free(b64);
        } else if (is_snapshot) {
            write_req_reply(req_id, false, false, false, "jpeg_encoder_unavailable", NULL);
        }
    }

    /* If unchanged tick was suppressed, candidate is discarded so latest_snap stays synchronized */
    clear_snapshot(&candidate);
    free_rgb_image(&raw);
    free_rgb_image(&scaled);
}

int main(int argc, char *argv[]) {
    signal(SIGTERM, handle_signal);
    signal(SIGINT, handle_signal);
    signal(SIGPIPE, SIG_IGN);

    const char *mode = (argc >= 2 && argv[1]) ? argv[1] : "--capabilities";

    const char *wayland = getenv("WAYLAND_DISPLAY");
    const char *xdisplay = getenv("DISPLAY");
    if (strcmp(mode, "--capabilities") == 0) {
        if (wayland && *wayland && (!xdisplay || !*xdisplay)) {
            printf("{\"protocol\":\"%s\",\"platform\":\"linux\",\"displayBackend\":\"x11\","
                   "\"features\":[],\"reason\":\"wayland_display_unsupported\"}\n", PROTOCOL_VERSION);
            return 0;
        }
        printf(
            "{\"protocol\":\"%s\",\"platform\":\"linux\",\"displayBackend\":\"x11\",\"features\":["
            "\"screen_capture\",\"scoped_app\",\"control_exec\""
#ifdef HAVE_ATSPI
            ",\"password_mask\",\"atspi_elements\",\"background_exec\""
#endif
#ifdef HAVE_XINPUT2
            ",\"xinput2_hook\""
#endif
            "]}\n",
            PROTOCOL_VERSION
        );
        fflush(stdout);
        return 0;
    }

    if (strcmp(mode, "--selftest") == 0) {
        return run_selftest();
    }

    if (strcmp(mode, "--daemon") != 0) {
        write_json_line("{\"ok\":false,\"error\":\"unknown_argument\"}");
        return 2;
    }

    pid_t parent_pid = 0;
    for (int i = 2; i + 1 < argc; ++i) {
        if (strcmp(argv[i], "--parent-pid") == 0) {
            parent_pid = (pid_t)strtol(argv[i + 1], NULL, 10);
        }
    }
    g_parent_pid = parent_pid;
    if (parent_pid > 0) {
        prctl(PR_SET_PDEATHSIG, SIGTERM);
        if (getppid() != parent_pid) {
            return 0;
        }
    }

    Display *dpy = xdisplay && xdisplay[0] ? XOpenDisplay(NULL) : NULL;
    bool has_xtest = false;
    if (dpy) {
        XSetErrorHandler(handle_x11_error);
        int xt_ev = 0, xt_err = 0, xt_maj = 0, xt_min = 0;
        has_xtest = XTestQueryExtension(dpy, &xt_ev, &xt_err, &xt_maj, &xt_min) != 0;
    }

#ifdef HAVE_XINPUT2
    if (dpy) {
        int ev_base = 0, err_base = 0;
        if (XQueryExtension(dpy, "XInputExtension", &xi_opcode, &ev_base, &err_base)) {
            // XI 2.1 reports the originating device ID for raw events.
            int xi_maj = 2, xi_min = 1;
            if (XIQueryVersion(dpy, &xi_maj, &xi_min) == Success && xi_maj >= 2) {
                unsigned char mask_bytes[(XI_LASTEVENT + 7) / 8];
                memset(mask_bytes, 0, sizeof(mask_bytes));
                XISetMask(mask_bytes, XI_RawKeyPress);
                XISetMask(mask_bytes, XI_RawButtonPress);
                XISetMask(mask_bytes, XI_RawMotion);
                XIEventMask evmask = {XIAllMasterDevices, (int)sizeof(mask_bytes), mask_bytes};
                XISelectEvents(dpy, DefaultRootWindow(dpy), &evmask, 1);

                int ndev = 0;
                XIDeviceInfo *devs = XIQueryDevice(dpy, XIAllDevices, &ndev);
                if (devs) {
                    for (int i = 0; i < ndev && xtest_device_count < 8; ++i) {
                        if (devs[i].name && strcasestr(devs[i].name, "XTEST") != NULL) {
                            xtest_device_ids[xtest_device_count++] = devs[i].deviceid;
                        }
                    }
                    XIFreeDeviceInfo(devs);
                }
                XFlush(dpy);
            } else {
                xi_opcode = -1;
            }
        }
        esc_keycode = XKeysymToKeycode(dpy, XK_Escape);
    }
#endif

    printf(
        "{\"type\":\"hello\",\"protocol\":\"%s\",\"platform\":\"linux\",\"pid\":%d}\n",
        PROTOCOL_VERSION,
        (int)getpid()
    );
    fflush(stdout);

    bool streaming = false;
    bool takeover_armed = false;
    double fps = 2.0;
    int max_edge = 1280;
    bool include_elements = true;
    char scoped_app[128] = {0};
    pid_t scoped_pid = 0;
    char scoped_starttime[64] = {0};
    int prev_luma[LUMA_COLS * LUMA_ROWS] = {0};
    bool has_prev_luma = false;
    uint64_t frame_seq = 0, elem_seq = 0;
    int64_t next_capture_at = monotonic_millis();
    KeyCode held_kcs[MAX_HELD_KEYCODES];
    int held_kc_count = 0;
    LinuxSnapshot latest_snap;
    memset(&latest_snap, 0, sizeof(latest_snap));

    const size_t stdin_cap = MAX_STDIN_LINE_BYTES;
    char *stdin_buf = (char *)malloc(stdin_cap);
    size_t stdin_len = 0;
    bool discarding_oversized = false;
    if (!stdin_buf) {
        if (dpy) XCloseDisplay(dpy);
        return 1;
    }

    while (g_running) {
        if (parent_pid > 0 && getppid() != parent_pid) {
            break;
        }

        int timeout_ms = 200;
        if (streaming) {
            int64_t diff = next_capture_at - monotonic_millis();
            timeout_ms = diff <= 0 ? 0 : (diff < 200 ? (int)diff : 200);
        }

        struct pollfd pfds[2];
        int nfds = 1;
        pfds[0].fd = STDIN_FILENO;
        pfds[0].events = POLLIN | POLLHUP;
        pfds[0].revents = 0;

        if (dpy) {
            pfds[1].fd = ConnectionNumber(dpy);
            pfds[1].events = POLLIN;
            pfds[1].revents = 0;
            nfds = 2;
        }

        int pr = poll(pfds, (nfds_t)nfds, timeout_ms);
        if (pr < 0 && errno == EINTR) continue;

#ifdef HAVE_ATSPI
        while (g_main_context_iteration(NULL, FALSE)) {
        }
#endif

        /* 1. Handle stdin commands & immediate < 50 ms EOF exit */
        if (pfds[0].revents & (POLLIN | POLLHUP | POLLERR)) {
            if (stdin_len + 1 >= stdin_cap) {
                stdin_len = 0;
                discarding_oversized = true;
            }

            ssize_t nr = read(STDIN_FILENO, stdin_buf + stdin_len, stdin_cap - 1 - stdin_len);
            if (nr <= 0) {
                break;
            }
            stdin_len += (size_t)nr;
            stdin_buf[stdin_len] = '\0';

            char *line_start = stdin_buf;
            char *nl = NULL;
            while ((nl = strchr(line_start, '\n')) != NULL) {
                *nl = '\0';
                if (discarding_oversized) {
                    discarding_oversized = false;
                    write_json_line("{\"type\":\"error\",\"reason\":\"line_too_long\"}");
                    line_start = nl + 1;
                    continue;
                }
                size_t l = strlen(line_start);
                while (l > 0 && (line_start[l - 1] == '\r' || line_start[l - 1] == ' ')) {
                    line_start[--l] = '\0';
                }
                if (l > 0) {
                    char msg_type[32] = {0}, req_id[64] = {0};
                    json_get_string(line_start, "type", msg_type, sizeof(msg_type), NULL);
                    json_get_string(line_start, "reqId", req_id, sizeof(req_id), NULL);

                    if (!msg_type[0]) {
                        if (req_id[0]) {
                            write_req_reply(req_id, false, false, false, "invalid_json", NULL);
                        } else {
                            write_json_line("{\"type\":\"error\",\"reason\":\"invalid_json\"}");
                        }
                    } else if (strcmp(msg_type, "ping") == 0) {
                        if (req_id[0]) {
                            fputs("{\"ok\":true,\"type\":\"pong\",\"reqId\":\"", stdout);
                            json_write_escaped(stdout, req_id);
                            fputs("\"}\n", stdout);
                            fflush(stdout);
                        } else {
                            write_json_line("{\"ok\":true,\"type\":\"pong\"}");
                        }
                    } else if (strcmp(msg_type, "configure") == 0) {
                        char cfg[1024];
                        const char *src = json_get_object_slice(line_start, "config", cfg, sizeof(cfg))
                            ? cfg
                            : line_start;
                        double fval = 0, eval = 0;
                        if (json_get_number(src, "fps", &fval)) {
                            if (fval <= 0.0) {
                                fps = 0.0;
                                streaming = false;
                            } else {
                                fps = fval < 0.25 ? 0.25 : (fval > 8.0 ? 8.0 : fval);
                                streaming = true;
                                next_capture_at = monotonic_millis();
                            }
                        }
                        if (json_get_number(src, "maxEdge", &eval)) {
                            max_edge = eval < 320 ? 320 : (eval > 2560 ? 2560 : (int)eval);
                        }
                        bool inc_el = true;
                        if (json_get_bool(src, "includeElements", &inc_el)) {
                            include_elements = inc_el;
                        }
                        bool ta = false;
                        if (json_get_bool(src, "takeoverArmed", &ta)) {
                            takeover_armed = ta;
                        }
                        bool snull = false;
                        char sbuf[128] = {0};
                        if (json_get_string(src, "scopedApp", sbuf, sizeof(sbuf), &snull)) {
                            const char *next_scope = snull ? "" : sbuf;
                            if (strcmp(next_scope, scoped_app) != 0) {
                                clear_snapshot(&latest_snap);
                                snprintf(scoped_app, sizeof(scoped_app), "%s", next_scope);
                                scoped_pid = 0;
                                scoped_starttime[0] = '\0';
                                has_prev_luma = false;
                            }
                        }
                        if (req_id[0]) {
                            fputs("{\"ok\":true,\"reqId\":\"", stdout);
                            json_write_escaped(stdout, req_id);
                            fprintf(stdout, "\",\"fps\":%.2f,\"maxEdge\":%d}\n", fps, max_edge);
                            fflush(stdout);
                        }
                    } else if (strcmp(msg_type, "snapshot") == 0) {
                        double snap_edge = max_edge;
                        json_get_number(line_start, "maxEdge", &snap_edge);
                        int req_edge = snap_edge < 320 ? 320 : (snap_edge > 2560 ? 2560 : (int)snap_edge);
                        bool snap_inc = include_elements;
                        json_get_bool(line_start, "includeElements", &snap_inc);

                        char req_scope[128] = {0};
                        bool req_scope_null = false;
                        if (json_get_string(line_start, "scopedApp", req_scope, sizeof(req_scope), &req_scope_null) &&
                            strcmp(req_scope_null ? "" : req_scope, scoped_app) != 0) {
                            pid_t tmp_pid = 0;
                            char tmp_st[64] = {0};
                            int tmp_luma[LUMA_COLS * LUMA_ROWS] = {0};
                            bool tmp_has_prev = false;
                            LinuxSnapshot tmp_snap;
                            memset(&tmp_snap, 0, sizeof(tmp_snap));
                            capture_and_emit_linux_frame(
                                dpy, wayland, req_scope_null ? "" : req_scope,
                                &tmp_pid, tmp_st, sizeof(tmp_st), req_edge, snap_inc,
                                &tmp_snap, tmp_luma, &tmp_has_prev, &frame_seq, &elem_seq,
                                req_id[0] ? req_id : "snapshot", false
                            );
                            clear_snapshot(&tmp_snap);
                        } else {
                            capture_and_emit_linux_frame(
                                dpy, wayland, scoped_app, &scoped_pid, scoped_starttime,
                                sizeof(scoped_starttime), req_edge, snap_inc, &latest_snap,
                                prev_luma, &has_prev_luma, &frame_seq, &elem_seq,
                                req_id[0] ? req_id : "snapshot", false
                            );
                        }
                    } else if (strcmp(msg_type, "collect_elements") == 0) {
                        if (!dpy) {
                            const char *reason = (wayland && wayland[0])
                                ? "wayland_display_unsupported"
                                : "display_unavailable";
                            write_req_reply(req_id, false, true, false, reason, NULL);
                        } else {
                            bool scope_ok = true;
                            const char *scope_err = NULL;
                            if (scoped_app[0]) {
                                if (scoped_pid > 0 && scoped_starttime[0]) {
                                    char curr_st[64] = {0};
                                    if (!read_proc_starttime(scoped_pid, curr_st, sizeof(curr_st))) {
                                        scope_ok = false;
                                        scope_err = "scoped_app_not_running";
                                    } else if (strcmp(curr_st, scoped_starttime) != 0) {
                                        scope_ok = false;
                                        scope_err = "scoped_pid_reused";
                                    }
                                } else {
                                    Window r_ret = None, p_ret = None, *tw = NULL;
                                    unsigned int nw = 0;
                                    if (XQueryTree(dpy, DefaultRootWindow(dpy), &r_ret, &p_ret, &tw, &nw) && tw) {
                                        for (unsigned int wi = 0; wi < nw; ++wi) {
                                            pid_t wpid = 0;
                                            if (window_matches_scoped_app(dpy, tw[wi], scoped_app, &wpid) &&
                                                wpid > 0 &&
                                                read_proc_starttime(wpid, scoped_starttime, sizeof(scoped_starttime))) {
                                                scoped_pid = wpid;
                                                break;
                                            }
                                        }
                                        XFree(tw);
                                    }
                                    if (scoped_pid <= 0) {
                                        scope_ok = false;
                                        scope_err = "scoped_app_not_running";
                                    }
                                }
                            }
                            if (!scope_ok) {
                                write_req_reply(req_id, false, true, false, scope_err, NULL);
                            } else {
                                LinuxSnapshot el_snap;
                                memset(&el_snap, 0, sizeof(el_snap));
                                collect_linux_snapshot(dpy, scoped_pid, true, &el_snap);
                                if (!el_snap.atspi_ready || el_snap.unbounded_password) {
                                    write_req_reply(
                                        req_id,
                                        false,
                                        true,
                                        false,
                                        !el_snap.atspi_ready ? "atspi_unavailable" : "unbounded_password_field",
                                        NULL
                                    );
                                    clear_snapshot(&el_snap);
                                } else {
                                    swap_into_latest_snapshot(&latest_snap, &el_snap);
                                    ++elem_seq;
                                    int sc = DefaultScreen(dpy);
                                    int sw = DisplayWidth(dpy, sc);
                                    int sh = DisplayHeight(dpy, sc);
                                    int longest = sw > sh ? sw : sh;
                                    double scale = (longest > max_edge && longest > 0)
                                        ? ((double)max_edge / (double)longest)
                                        : 1.0;
                                    fputs("{\"ok\":true", stdout);
                                    if (req_id[0]) {
                                        fputs(",\"reqId\":\"", stdout);
                                        json_write_escaped(stdout, req_id);
                                        fputc('"', stdout);
                                    }
                                    fprintf(
                                        stdout,
                                        ",\"snapshotId\":\"e%llu\",\"capturedAt\":%lld,\"elements\":",
                                        (unsigned long long)elem_seq,
                                        (long long)now_millis()
                                    );
                                    emit_elements_array_json(&latest_snap, scale, scale);
                                    if (scoped_app[0]) {
                                        fputs(",\"scopedApp\":\"", stdout);
                                        json_write_escaped(stdout, scoped_app);
                                        fprintf(stdout, "\",\"scopedPid\":%d,\"scopedProcessStart\":\"%s\"",
                                                (int)scoped_pid, scoped_starttime);
                                    }
                                    if (latest_snap.frontmost_pid > 0) {
                                        fprintf(stdout, ",\"frontmostPid\":%d", (int)latest_snap.frontmost_pid);
                                    }
                                    if (latest_snap.frontmost_app[0]) {
                                        fputs(",\"frontmostApp\":\"", stdout);
                                        json_write_escaped(stdout, latest_snap.frontmost_app);
                                        fputc('"', stdout);
                                    }
                                    if (latest_snap.frontmost_bundle_id[0]) {
                                        fputs(",\"frontmostBundleId\":\"", stdout);
                                        json_write_escaped(stdout, latest_snap.frontmost_bundle_id);
                                        fputc('"', stdout);
                                    }
                                    if (latest_snap.window_title[0]) {
                                        fputs(",\"windowTitle\":\"", stdout);
                                        json_write_escaped(stdout, latest_snap.window_title);
                                        fputc('"', stdout);
                                    }
                                    if (latest_snap.focused_id > 0) {
                                        fprintf(stdout, ",\"focusedElementId\":%d", latest_snap.focused_id);
                                    }
                                    fputs("}\n", stdout);
                                    fflush(stdout);
                                }
                            }
                        }
                    } else if (strcmp(msg_type, "execute_step") == 0) {
                        PendingCommands pending = {stdin_buf, &stdin_len, nl + 1};
                        execute_linux_step(
                            dpy, has_xtest, line_start, req_id, &latest_snap,
                            scoped_app, scoped_pid, scoped_starttime,
                            held_kcs, &held_kc_count,
                            &pending
                        );
                    } else if (strcmp(msg_type, "abort_execution") == 0) {
                        release_all_held_keycodes(dpy, held_kcs, &held_kc_count);
                        if (req_id[0]) {
                            write_req_reply(req_id, true, false, false, NULL, NULL);
                        }
                    } else if (strcmp(msg_type, "shutdown") == 0) {
                        release_all_held_keycodes(dpy, held_kcs, &held_kc_count);
                        if (req_id[0]) {
                            write_req_reply(req_id, true, false, false, NULL, NULL);
                        }
                        g_running = 0;
                        break;
                    } else {
                        if (req_id[0]) {
                            write_req_reply(req_id, false, false, false, "unsupported_command", NULL);
                        } else {
                            write_json_line("{\"type\":\"error\",\"reason\":\"unsupported_command\"}");
                        }
                    }
                }
                line_start = nl + 1;
            }
            size_t rem = strlen(line_start);
            memmove(stdin_buf, line_start, rem + 1);
            stdin_len = rem;
        }

        drain_input(dpy, takeover_armed);

        /* 3. Periodic streaming capture tick */
        if (g_running && streaming && monotonic_millis() >= next_capture_at) {
            int interval = (int)lround(1000.0 / (fps > 0.25 ? fps : 2.0));
            next_capture_at = monotonic_millis() + (interval < 125 ? 125 : interval);
            capture_and_emit_linux_frame(
                dpy, wayland, scoped_app, &scoped_pid, scoped_starttime,
                sizeof(scoped_starttime), max_edge, include_elements, &latest_snap,
                prev_luma, &has_prev_luma, &frame_seq, &elem_seq,
                NULL, true
            );
        }
    }

    release_all_held_keycodes(dpy, held_kcs, &held_kc_count);
    free(stdin_buf);
    clear_snapshot(&latest_snap);
    if (dpy) XCloseDisplay(dpy);
    return 0;
}
