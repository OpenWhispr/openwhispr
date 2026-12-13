/**
 * Windows system audio helper for meeting transcription.
 *
 * probe prints one JSON capability object. start captures the shared mix on
 * each active render endpoint, including communications streams. stdout carries
 * mono s16le PCM, stderr carries newline-delimited JSON, and stdin EOF stops
 * capture. --sample-rate selects the output rate (default 24000 Hz).
 * --exclude-pid is accepted for compatibility with older callers. version
 * prints HELPER_VERSION. If no output device can be captured for a few seconds
 * mid-session, a capture_silent warning lets the caller start its own loopback.
 *
 * MSVC:  cl /O2 windows-system-audio-helper.c ole32.lib
 * MinGW: gcc -O2 windows-system-audio-helper.c -o windows-system-audio-helper.exe -lole32 -lm
 */

/* Single source of truth for the release tag (windows-system-audio-helper-v<version>).
 * The publisher workflow tags the release from it, and the download script pins
 * to it and replaces a binary whose version output differs. Bump it on any
 * protocol or behavior change. */
#define HELPER_VERSION "1.3.0"

#define WIN32_LEAN_AND_MEAN
#define COBJMACROS
#include <windows.h>
#include <mmdeviceapi.h>
#include <audioclient.h>
#include <mmreg.h>
#include <errno.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* Private constants let both C toolchains link with just ole32. */
static const GUID clsidEnumerator =
    {0xbcde0395, 0xe52f, 0x467c, {0x8e, 0x3d, 0xc4, 0x57, 0x92, 0x91, 0x69, 0x2e}};
static const GUID iidEnumerator =
    {0xa95664d2, 0x9614, 0x4f35, {0xa7, 0x46, 0xde, 0x8d, 0xb6, 0x36, 0x17, 0xe6}};
static const GUID iidUnknown =
    {0, 0, 0, {0xc0, 0, 0, 0, 0, 0, 0, 0x46}};
static const GUID iidNotification =
    {0x7991eec9, 0x7e89, 0x4d85, {0x83, 0x90, 0x6c, 0x70, 0x3c, 0xec, 0x60, 0xc0}};
static const GUID iidAudioClient =
    {0x1cb9ad4c, 0xdbfa, 0x4c32, {0xb1, 0x78, 0xc2, 0xf5, 0x68, 0xa7, 0x03, 0xb2}};
static const GUID iidCaptureClient =
    {0xc8adbd64, 0xe71e, 0x48a0, {0xa4, 0xde, 0x18, 0x5c, 0x39, 0x5c, 0xd3, 0x17}};

#define DEFAULT_SAMPLE_RATE 24000
#define MAX_SAMPLE_RATE 384000
#define HNS_PER_SECOND 10000000
#define BUFFER_DURATION_HNS 1000000 /* 100 ms of endpoint buffering */
#define POLL_MS 10
#define REFRESH_MS 2000
#define CHANGE_RETRY_MS 100 /* coalesce notifications and repeated device invalidations */
#define CHANGE_RETRY_WINDOW_MS 3000 /* a device switching Bluetooth profiles can refuse to reopen briefly */
#define CAPTURE_FAILED_MS 3000 /* report capture_silent after this long with no capturable output */
#define DRIFT_DEADBAND_MS 2 /* steer the resampler only past timestamp jitter */
#define MIX_DELAY_MS (BUFFER_DURATION_HNS / 10000 + 2 * POLL_MS)

static volatile LONG stopping;
static volatile LONG devicesChanged;
static volatile LONG defaultChanged;
static DWORD captureThreadId;
static volatile LONG writing;

static void emit_probe_result(HRESULT hr, const char *error)
{
    if (SUCCEEDED(hr)) {
        puts("{\"ok\":true,\"supportsSystemAudio\":true,\"supportsNativeCapture\":true,"
             "\"source\":\"wasapi-endpoint-loopback\"}");
    } else {
        printf("{\"ok\":false,\"supportsSystemAudio\":false,\"supportsNativeCapture\":false,"
               "\"source\":\"wasapi-endpoint-loopback\",\"error\":\"%s (hr=0x%08lx)\"}\n",
               error, (unsigned long)hr);
    }
}

/* Registration borrows the callback. Its storage and owner reference live for
 * the process lifetime. The audio thread owns all the actual device state. */
static LONG notificationRefs = 1;

static ULONG STDMETHODCALLTYPE notification_addref(IMMNotificationClient *self)
{
    (void)self;
    return (ULONG)InterlockedIncrement(&notificationRefs);
}

static ULONG STDMETHODCALLTYPE notification_release(IMMNotificationClient *self)
{
    (void)self;
    return (ULONG)InterlockedDecrement(&notificationRefs);
}

static HRESULT STDMETHODCALLTYPE notification_query(IMMNotificationClient *self, REFIID iid, void **out)
{
    if (!out) return E_POINTER;
    *out = NULL;
    if (!IsEqualIID(iid, &iidUnknown) && !IsEqualIID(iid, &iidNotification)) return E_NOINTERFACE;
    *out = self;
    notification_addref(self);
    return S_OK;
}

static HRESULT STDMETHODCALLTYPE device_changed(IMMNotificationClient *self, LPCWSTR id)
{
    (void)self;
    (void)id;
    InterlockedExchange(&devicesChanged, TRUE);
    return S_OK;
}

static HRESULT STDMETHODCALLTYPE state_changed(IMMNotificationClient *self, LPCWSTR id, DWORD state)
{
    (void)state;
    return device_changed(self, id);
}

static HRESULT STDMETHODCALLTYPE default_changed(IMMNotificationClient *self, EDataFlow flow,
                                                 ERole role, LPCWSTR id)
{
    (void)role;
    if (flow == eRender) {
        InterlockedExchange(&defaultChanged, TRUE);
        return device_changed(self, id);
    }
    return S_OK;
}

static HRESULT STDMETHODCALLTYPE property_changed(IMMNotificationClient *self, LPCWSTR id,
                                                  const PROPERTYKEY key)
{
    (void)self;
    (void)id;
    (void)key;
    return S_OK;
}

static IMMNotificationClientVtbl notificationVtbl = {
    notification_query, notification_addref, notification_release, state_changed,
    device_changed, device_changed, default_changed, property_changed
};
static IMMNotificationClient notification = { &notificationVtbl };

typedef struct {
    double b0, a1, a2;
    double z1, z2;
} Biquad;

typedef struct Endpoint {
    struct Endpoint *next;
    WCHAR *id;
    IAudioClient *audio;
    IAudioCaptureClient *capture;
    WAVEFORMATEX *format;
    float *weights; /* per-channel downmix gain */
    BOOL isFloat;
    BOOL seen;
    BOOL anchored;
    LONGLONG nextFrame; /* shared output frame at which the next sample belongs */
    LONGLONG writtenUntil; /* do not add a device twice if its timestamps overlap */
    LONGLONG phase; /* fractional position between input samples, in units of 1/outputRate */
    float previous;
    Biquad lowpass[2];
} Endpoint;

static BOOL supported_format(const WAVEFORMATEX *format, BOOL *isFloat)
{
    WORD tag = format->wFormatTag;
    WORD bits = format->wBitsPerSample;
    if (tag == WAVE_FORMAT_EXTENSIBLE) {
        const WAVEFORMATEXTENSIBLE *ext = (const WAVEFORMATEXTENSIBLE *)format;
        static const GUID pcm =
            {WAVE_FORMAT_PCM, 0, 0x0010, {0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71}};
        static const GUID ieeeFloat =
            {WAVE_FORMAT_IEEE_FLOAT, 0, 0x0010, {0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71}};
        if (format->cbSize < sizeof(*ext) - sizeof(*format) ||
            ext->Samples.wValidBitsPerSample > bits) return FALSE;
        if (IsEqualGUID(&ext->SubFormat, &pcm)) tag = WAVE_FORMAT_PCM;
        else if (IsEqualGUID(&ext->SubFormat, &ieeeFloat)) tag = WAVE_FORMAT_IEEE_FLOAT;
        else return FALSE;
    }
    *isFloat = tag == WAVE_FORMAT_IEEE_FLOAT;
    if (*isFloat && bits != 32) return FALSE;
    if (!*isFloat && tag != WAVE_FORMAT_PCM) return FALSE;
    if (bits != 8 && bits != 16 && bits != 24 && bits != 32) return FALSE;
    return format->nChannels && format->nSamplesPerSec &&
           format->nBlockAlign == format->nChannels * (bits / 8);
}

/* Fold surround to stereo the way Windows does, then average left and right:
 * front left/right 0.5, center 0.707, other surrounds 0.354, LFE 0. Call audio
 * fills only the front pair of a 5.1 or 7.1 device, so weighting every channel
 * equally would cut it by 9 to 12 dB. */
static BOOL set_channel_weights(Endpoint *ep)
{
    const WAVEFORMATEX *format = ep->format;
    DWORD mask = 0, bit = 1;
    UINT ch;
    ep->weights = (float *)calloc(format->nChannels, sizeof(*ep->weights));
    if (!ep->weights) return FALSE;
    if (format->wFormatTag == WAVE_FORMAT_EXTENSIBLE)
        mask = ((const WAVEFORMATEXTENSIBLE *)format)->dwChannelMask;
    for (ch = 0; ch < format->nChannels; ++ch) {
        DWORD speaker = 0;
        while (mask && bit && !(mask & bit)) bit <<= 1;
        if (mask && bit) {
            speaker = bit;
            bit <<= 1;
        }
        if (format->nChannels == 1 || !mask) ep->weights[ch] = 1.0f / format->nChannels;
        else if (speaker == SPEAKER_FRONT_LEFT || speaker == SPEAKER_FRONT_RIGHT) ep->weights[ch] = 0.5f;
        else if (speaker == SPEAKER_FRONT_CENTER) ep->weights[ch] = 0.7071f;
        else if (speaker == SPEAKER_LOW_FREQUENCY) ep->weights[ch] = 0.0f;
        else ep->weights[ch] = 0.3536f;
    }
    return TRUE;
}

static float mono_sample(const Endpoint *ep, const BYTE *frame)
{
    const WAVEFORMATEX *format = ep->format;
    UINT bytes = format->wBitsPerSample / 8;
    UINT ch;
    double sum = 0.0;
    for (ch = 0; ch < format->nChannels; ++ch, frame += bytes) {
        if (ep->isFloat) {
            float sample;
            memcpy(&sample, frame, sizeof(sample));
            if (isfinite(sample)) sum += ep->weights[ch] * sample;
        } else if (bytes == 1) {
            sum += ep->weights[ch] * (((int)frame[0] - 128) / 128.0);
        } else {
            /* PCM valid bits are left-aligned in the little-endian container
             * (including 24 valid bits in 32). Sign-extend without signed shifts. */
            LONGLONG value = (LONGLONG)frame[bytes - 1] - ((frame[bytes - 1] & 0x80) ? 256 : 0);
            UINT i = bytes - 1;
            while (i > 0) value = value * 256 + frame[--i];
            sum += ep->weights[ch] * ((double)value / (double)((ULONGLONG)1 << (bytes * 8 - 1)));
        }
    }
    if (sum > 1.0) return 1.0f;
    if (sum < -1.0) return -1.0f;
    return (float)sum;
}

static void close_endpoint(Endpoint *ep)
{
    if (ep->id) IAudioClient_Stop(ep->audio); /* id is transferred after Start */
    if (ep->capture) IAudioCaptureClient_Release(ep->capture);
    if (ep->audio) IAudioClient_Release(ep->audio);
    CoTaskMemFree(ep->format);
    CoTaskMemFree(ep->id);
    free(ep->weights);
    free(ep);
}

static HRESULT open_endpoint(IMMDevice *device, WCHAR *id, Endpoint **head)
{
    Endpoint *ep = (Endpoint *)calloc(1, sizeof(*ep));
    HRESULT hr;
    if (!ep) return E_OUTOFMEMORY;
    hr = IMMDevice_Activate(device, &iidAudioClient, CLSCTX_ALL, NULL, (void **)&ep->audio);
    if (FAILED(hr)) goto fail;
    hr = IAudioClient_GetMixFormat(ep->audio, &ep->format);
    if (FAILED(hr)) goto fail;
    if (!supported_format(ep->format, &ep->isFloat)) {
        hr = AUDCLNT_E_UNSUPPORTED_FORMAT;
        goto fail;
    }
    if (!set_channel_weights(ep)) {
        hr = E_OUTOFMEMORY;
        goto fail;
    }
    hr = IAudioClient_Initialize(ep->audio, AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK,
                                 BUFFER_DURATION_HNS, 0, ep->format, NULL);
    if (FAILED(hr)) goto fail;
    hr = IAudioClient_GetService(ep->audio, &iidCaptureClient, (void **)&ep->capture);
    if (FAILED(hr)) goto fail;
    hr = IAudioClient_Start(ep->audio);
    if (FAILED(hr)) goto fail;
    ep->id = id;
    ep->seen = TRUE;
    ep->next = *head;
    *head = ep;
    return S_OK;
fail:
    close_endpoint(ep);
    return hr;
}

static void remove_endpoint(Endpoint **link)
{
    Endpoint *ep = *link;
    *link = ep->next;
    close_endpoint(ep);
}

static HRESULT sync_device(IMMDevice *device, Endpoint **head, BOOL *identified)
{
    Endpoint *ep;
    WCHAR *id = NULL;
    HRESULT hr = IMMDevice_GetId(device, &id);
    if (FAILED(hr)) {
        *identified = FALSE;
        return hr;
    }
    *identified = TRUE;
    for (ep = *head; ep && wcscmp(ep->id, id) != 0; ep = ep->next) {}
    if (ep) {
        ep->seen = TRUE;
        hr = S_OK;
    } else {
        hr = open_endpoint(device, id, head);
        if (SUCCEEDED(hr)) id = NULL;
    }
    CoTaskMemFree(id);
    return hr;
}

static HRESULT refresh_endpoints(IMMDeviceEnumerator *enumerator, Endpoint **head, BOOL probe)
{
    static const ERole priorityRoles[] = {eCommunications, eConsole, eMultimedia};
    IMMDeviceCollection *collection = NULL;
    Endpoint *ep;
    Endpoint **link;
    UINT count, i;
    BOOL complete = TRUE;
    BOOL reclaimDefault = !probe && InterlockedExchange(&defaultChanged, FALSE);
    BOOL holdCollection = FALSE;
    BOOL retryDefault = FALSE;
    HRESULT lastError = S_OK;
    HRESULT hr = IMMDeviceEnumerator_EnumAudioEndpoints(enumerator, eRender, DEVICE_STATE_ACTIVE,
                                                         &collection);
    if (FAILED(hr)) {
        if (reclaimDefault) InterlockedExchange(&defaultChanged, TRUE);
        return hr;
    }
    hr = IMMDeviceCollection_GetCount(collection, &count);
    if (FAILED(hr)) {
        if (reclaimDefault) InterlockedExchange(&defaultChanged, TRUE);
        IMMDeviceCollection_Release(collection);
        return hr;
    }

    for (ep = *head; ep; ep = ep->next) ep->seen = FALSE;
    /* Open default roles first: multi-pin drivers return AUDCLNT_E_DEVICE_IN_USE
     * on sibling pins once one pin is open, and collection order is GUID-sorted. */
    for (i = 0; count > 0 && i < sizeof(priorityRoles) / sizeof(priorityRoles[0]); ++i) {
        IMMDevice *device = NULL;
        BOOL identified;
        hr = IMMDeviceEnumerator_GetDefaultAudioEndpoint(enumerator, eRender,
                                                         priorityRoles[i], &device);
        if (FAILED(hr)) {
            if (reclaimDefault && hr != HRESULT_FROM_WIN32(ERROR_NOT_FOUND)) retryDefault = TRUE;
            continue;
        }
        hr = sync_device(device, head, &identified);
        if (hr == AUDCLNT_E_DEVICE_IN_USE && reclaimDefault) {
            BOOL evicted = FALSE;
            link = head;
            while (*link) {
                if ((*link)->seen) {
                    link = &(*link)->next;
                } else {
                    remove_endpoint(link);
                    evicted = TRUE;
                }
            }
            if (evicted) {
                hr = sync_device(device, head, &identified);
                if (FAILED(hr)) {
                    holdCollection = TRUE;
                    retryDefault = TRUE;
                }
            }
        } else if (FAILED(hr) && reclaimDefault) {
            retryDefault = TRUE;
        }
        IMMDevice_Release(device);
        if (FAILED(hr)) lastError = hr;
        if (probe && *head) {
            IMMDeviceCollection_Release(collection);
            return S_OK;
        }
    }
    if (retryDefault) InterlockedExchange(&defaultChanged, TRUE);
    for (i = 0; !holdCollection && i < count; ++i) {
        IMMDevice *device = NULL;
        BOOL identified = FALSE;
        hr = IMMDeviceCollection_Item(collection, i, &device);
        if (SUCCEEDED(hr)) hr = sync_device(device, head, &identified);
        if (!identified) complete = FALSE;
        if (device) IMMDevice_Release(device);
        if (FAILED(hr)) lastError = hr;
        if (probe && *head) {
            lastError = S_OK;
            break;
        }
    }
    IMMDeviceCollection_Release(collection);

    /* A partial snapshot cannot establish that an existing device disappeared. */
    if (complete && !holdCollection) {
        link = head;
        while (*link) {
            if ((*link)->seen) link = &(*link)->next;
            else remove_endpoint(link);
        }
    }
    return count == 0 ? S_FALSE : lastError;
}

typedef struct {
    UINT32 rate;
    LARGE_INTEGER frequency;
    float *samples;
    UINT32 capacity;
    LONGLONG first; /* oldest uncommitted output frame in the circular mix buffer */
} Mix;

static LONGLONG wall_frame(const Mix *mix)
{
    LARGE_INTEGER now;
    LONGLONG freq = mix->frequency.QuadPart;
    QueryPerformanceCounter(&now);
    return (now.QuadPart / freq) * mix->rate + (now.QuadPart % freq) * mix->rate / freq;
}

/* Two second-order Butterworth sections, with cutoff at 0.42 * output rate.
 * Prime their delay elements at the first input level after a clock reset. */
static void reset_lowpass(Endpoint *ep, UINT32 outputRate, float initial)
{
    static const double inverseQ[] = {1.8477590650225735, 0.7653668647301795};
    double k = tan(3.141592653589793 * 0.42 * outputRate / ep->format->nSamplesPerSec);
    int i;
    for (i = 0; i < 2; ++i) {
        Biquad *b = &ep->lowpass[i];
        double norm = 1.0 / (1.0 + k * inverseQ[i] + k * k);
        b->b0 = k * k * norm;
        b->a1 = 2.0 * (k * k - 1.0) * norm;
        b->a2 = (1.0 - k * inverseQ[i] + k * k) * norm;
        b->z1 = (1.0 - b->b0) * initial;
        b->z2 = (b->b0 - b->a2) * initial;
    }
}

static float lowpass_sample(Endpoint *ep, double sample)
{
    int i;
    for (i = 0; i < 2; ++i) {
        Biquad *b = &ep->lowpass[i];
        double output = b->b0 * sample + b->z1;
        b->z1 = 2.0 * b->b0 * sample - b->a1 * output + b->z2;
        b->z2 = b->b0 * sample - b->a2 * output;
        sample = output;
    }
    return (float)sample;
}

static void mix_packet(Endpoint *ep, Mix *mix, const BYTE *data, UINT32 frames,
                       DWORD flags, LONGLONG packetFrame, BOOL trusted)
{
    UINT32 i;
    UINT32 sourceRate = ep->format->nSamplesPerSec;
    LONGLONG tolerance = mix->rate / 50; /* Bluetooth packet timestamps can jitter at startup */
    LONGLONG driftStep = 0;
    BOOL discontinuity = (flags & AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY) != 0;
    if (!frames) return;
    if (!ep->anchored || discontinuity || packetFrame > ep->nextFrame + tolerance ||
        packetFrame < ep->nextFrame - tolerance) {
        ep->nextFrame = packetFrame;
        ep->phase = mix->rate;
        ep->previous = 0.0f;
        ep->anchored = TRUE;
        if (sourceRate > mix->rate) reset_lowpass(ep, mix->rate, data ? mono_sample(ep, data) : 0.0f);
    } else if (trusted) {
        /* The device clock and QPC drift apart by up to a few hundred ppm.
         * Nudge the resampling phase by an eighth of an output frame per packet
         * so drift is absorbed smoothly instead of by a 20 ms re-anchor. */
        LONGLONG deadband = (LONGLONG)mix->rate * DRIFT_DEADBAND_MS / 1000;
        LONGLONG step = (LONGLONG)(sourceRate / 8);
        if (packetFrame > ep->nextFrame + deadband) driftStep = -step;
        else if (packetFrame < ep->nextFrame - deadband) driftStep = step;
    }

    for (i = 0; i < frames; ++i) {
        float sample = data ? mono_sample(ep, data + (size_t)i * ep->format->nBlockAlign) : 0.0f;
        if (sourceRate > mix->rate) sample = lowpass_sample(ep, sample);
        /* Carry both phase and the preceding input sample across packet boundaries. */
        while (ep->phase <= (LONGLONG)mix->rate) {
            LONGLONG frame = ep->nextFrame++;
            if (frame >= mix->first && frame - mix->first < (LONGLONG)mix->capacity &&
                frame >= ep->writtenUntil) {
                float fraction = (float)ep->phase / (float)mix->rate;
                mix->samples[frame % mix->capacity] +=
                    ep->previous + fraction * (sample - ep->previous);
            }
            ep->phase += (LONGLONG)sourceRate + driftStep;
            driftStep = 0;
        }
        if (driftStep && ep->phase + driftStep >= (LONGLONG)mix->rate) {
            ep->phase += driftStep;
            driftStep = 0;
        }
        ep->phase -= (LONGLONG)mix->rate;
        ep->previous = sample;
    }
    if (ep->nextFrame > ep->writtenUntil) ep->writtenUntil = ep->nextFrame;
}

/* WASAPI releases each packet before exposing the next. Keep only packets
 * without timestamps until their common end frame is known. */
typedef struct UnstampedPacket {
    struct UnstampedPacket *next;
    UINT32 frames;
    DWORD flags;
    /* Non-silent sample data follows this header. */
} UnstampedPacket;

static void mix_unstamped(Endpoint *ep, Mix *mix, UnstampedPacket *packet,
                          UINT64 remaining, LONGLONG end, BOOL estimatedEnd)
{
    UINT32 sourceRate = ep->format->nSamplesPerSec;
    BOOL first = TRUE;
    while (packet) {
        UnstampedPacket *next = packet->next;
        LONGLONG frame = end - (LONGLONG)((remaining * mix->rate + sourceRate - 1) / sourceRate);
        const BYTE *data = (packet->flags & AUDCLNT_BUFFERFLAGS_SILENT) ? NULL : (const BYTE *)(packet + 1);
        /* When end comes from a following trusted packet, clamp negative jitter
         * so estimated audio cannot spill past that packet. When end is only an
         * estimated poll time, let mix_packet apply its normal jitter tolerance. */
        DWORD flags = packet->flags;
        if (!estimatedEnd && first && frame < ep->nextFrame) {
            flags |= AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY;
        }
        mix_packet(ep, mix, data, packet->frames, flags, frame, !estimatedEnd);
        first = FALSE;
        remaining -= packet->frames;
        free(packet);
        packet = next;
    }
}

static HRESULT drain_endpoint(Endpoint *ep, Mix *mix)
{
    UnstampedPacket *pending = NULL;
    UnstampedPacket **tail = &pending;
    UINT64 pendingFrames = 0;
    LONGLONG pollNow = wall_frame(mix);
    /* Shared-mode render loopback mixes slightly ahead of wall QPC; accept up to
     * one endpoint buffer of lookahead while staying inside mix->samples. */
    LONGLONG maxLookahead = (LONGLONG)mix->rate * BUFFER_DURATION_HNS / HNS_PER_SECOND;
    LONGLONG minFrame = mix->first - (LONGLONG)mix->capacity;
    LONGLONG maxFrame = min(pollNow + maxLookahead, mix->first + (LONGLONG)mix->capacity);
    HRESULT hr;
    for (;;) {
        BYTE *data;
        UINT32 frames;
        DWORD flags;
        UINT64 stamp;
        LONGLONG frame;
        hr = IAudioCaptureClient_GetBuffer(ep->capture, &data, &frames, &flags, NULL, &stamp);
        if (hr == AUDCLNT_S_BUFFER_EMPTY || FAILED(hr)) break;
        frame = (LONGLONG)((stamp / HNS_PER_SECOND) * mix->rate +
                          (stamp % HNS_PER_SECOND) * mix->rate / HNS_PER_SECOND);
        if ((flags & AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR) || !stamp ||
            frame < minFrame || frame > maxFrame) {
            size_t bytes = (flags & AUDCLNT_BUFFERFLAGS_SILENT) ? 0 : (size_t)frames * ep->format->nBlockAlign;
            UnstampedPacket *packet = (UnstampedPacket *)malloc(sizeof(*packet) + bytes);
            if (!packet) {
                IAudioCaptureClient_ReleaseBuffer(ep->capture, frames);
                hr = E_OUTOFMEMORY;
                break;
            }
            packet->frames = frames;
            packet->flags = flags;
            packet->next = NULL;
            if (bytes) memcpy(packet + 1, data, bytes);
            *tail = packet;
            tail = &packet->next;
            pendingFrames += frames;
        } else {
            if (pending) {
                mix_unstamped(ep, mix, pending, pendingFrames, frame, FALSE);
                pending = NULL;
                tail = &pending;
                pendingFrames = 0;
            }
            mix_packet(ep, mix, (flags & AUDCLNT_BUFFERFLAGS_SILENT) ? NULL : data, frames, flags, frame,
                       TRUE);
        }
        hr = IAudioCaptureClient_ReleaseBuffer(ep->capture, frames);
        if (FAILED(hr)) break;
    }
    mix_unstamped(ep, mix, pending, pendingFrames,
                  min(pollNow, mix->first + (LONGLONG)mix->capacity), TRUE);
    return hr;
}

static DWORD write_until(Mix *mix, LONGLONG end)
{
    HANDLE output = GetStdHandle(STD_OUTPUT_HANDLE);
    short pcm[1024];
    while (mix->first < end) {
        DWORD bytes, written;
        size_t i, count = (size_t)min(end - mix->first, (LONGLONG)(sizeof(pcm) / sizeof(pcm[0])));
        for (i = 0; i < count; ++i, ++mix->first) {
            float *slot = &mix->samples[mix->first % mix->capacity];
            float scaled = *slot * 32768.0f;
            pcm[i] = scaled >= 32767.0f ? 32767 : scaled <= -32768.0f ? -32768 : (short)scaled;
            *slot = 0.0f;
        }
        bytes = (DWORD)(count * sizeof(pcm[0]));
        InterlockedExchange(&writing, TRUE);
        if (!WriteFile(output, pcm, bytes, &written, NULL)) {
            DWORD error = GetLastError();
            InterlockedExchange(&writing, FALSE);
            return error;
        }
        InterlockedExchange(&writing, FALSE);
        if (written != bytes) return ERROR_WRITE_FAULT;
    }
    return ERROR_SUCCESS;
}

typedef enum { ENDPOINTS_READY, ENDPOINTS_EMPTY, ENDPOINTS_PARTIAL, ENDPOINTS_FAILED } EndpointStatus;

static BOOL report_endpoint_status(EndpointStatus *previous, HRESULT hr, Endpoint *head, BOOL startup)
{
    EndpointStatus status = ENDPOINTS_READY;
    BOOL fatal;
    if (hr == S_FALSE) status = ENDPOINTS_EMPTY;
    if (FAILED(hr)) status = head ? ENDPOINTS_PARTIAL : ENDPOINTS_FAILED;
    fatal = startup && status == ENDPOINTS_FAILED;
    if (*previous != status && status != ENDPOINTS_READY) {
        const char *code, *message;
        if (status == ENDPOINTS_EMPTY) {
            code = "no_render_endpoints";
            message = "Waiting for an active audio output device";
            hr = HRESULT_FROM_WIN32(ERROR_NOT_FOUND);
        } else if (status == ENDPOINTS_PARTIAL) {
            code = "partial_render_endpoints";
            message = "Some active audio outputs could not be captured";
        } else {
            code = "render_endpoints_failed";
            message = "Could not capture any audio output";
        }
        fprintf(stderr, "{\"type\":\"%s\",\"code\":\"%s\",\"message\":\"%s (hr=0x%08lx)\"}\n",
                fatal ? "error" : "warning", code, message, (unsigned long)hr);
    }
    *previous = status;
    return !fatal;
}

static int run_capture(IMMDeviceEnumerator *enumerator, UINT32 rate)
{
    Mix mix = {0};
    Endpoint *head = NULL;
    ULONGLONG lastRefresh;
    ULONGLONG retryUntil = 0;
    ULONGLONG failedSince = 0;
    BOOL silentReported = FALSE;
    LONGLONG lastFrame;
    DWORD error = ERROR_SUCCESS;
    HRESULT endpointResult;
    EndpointStatus status = ENDPOINTS_READY;
    int result = 0;
    BOOL registered;
    mix.rate = rate;
    mix.capacity = rate / 2 + 1; /* 500 ms, including the holdback for late packets */
    mix.samples = (float *)calloc(mix.capacity, sizeof(*mix.samples));
    if (!mix.samples) {
        fputs("{\"type\":\"error\",\"code\":\"out_of_memory\",\"message\":\"Could not allocate mix buffer\"}\n", stderr);
        return 2;
    }
    QueryPerformanceFrequency(&mix.frequency);
    lastFrame = mix.first = wall_frame(&mix);
    registered = SUCCEEDED(IMMDeviceEnumerator_RegisterEndpointNotificationCallback(enumerator,
                                                                                     &notification));
    endpointResult = refresh_endpoints(enumerator, &head, FALSE);
    if (!report_endpoint_status(&status, endpointResult, head, TRUE)) {
        result = 2;
        goto cleanup;
    }
    lastRefresh = GetTickCount64();
    if (FAILED(endpointResult)) retryUntil = lastRefresh + CHANGE_RETRY_WINDOW_MS;
    fputs("{\"type\":\"start\"}\n", stderr);
    for (;;) {
        Endpoint **link;
        ULONGLONG sinceRefresh = GetTickCount64() - lastRefresh;
        LONGLONG now;
        BOOL stop = InterlockedCompareExchange(&stopping, 0, 0) != 0;
        if (!stop && sinceRefresh >= CHANGE_RETRY_MS) {
            ULONGLONG tick = GetTickCount64();
            BOOL changed = InterlockedExchange(&devicesChanged, FALSE);
            if (changed) retryUntil = tick + CHANGE_RETRY_WINDOW_MS;
            if (changed || sinceRefresh >= REFRESH_MS ||
                (FAILED(endpointResult) && tick < retryUntil)) {
                endpointResult = refresh_endpoints(enumerator, &head, FALSE);
                lastRefresh = GetTickCount64();
            }
        }
        now = wall_frame(&mix);
        if (now < lastFrame || now - lastFrame >= (LONGLONG)rate * 5) {
            Endpoint *ep;
            /* Flush the holdback on the old timeline before jumping to the new one. */
            error = write_until(&mix, lastFrame);
            if (error) break;
            memset(mix.samples, 0, mix.capacity * sizeof(*mix.samples));
            mix.first = now;
            for (ep = head; ep; ep = ep->next) {
                ep->anchored = FALSE;
                ep->writtenUntil = 0;
            }
            fputs("{\"type\":\"warning\",\"code\":\"timeline_rebased\","
                  "\"message\":\"Capture clock jumped; audio timeline rebased\"}\n", stderr);
        }
        lastFrame = now;
        /* Commit everything older than half the buffer (250 ms) so a scheduling
         * stall leaves room for packets still queued in each endpoint before
         * draining them. Idle devices simply contribute silence. */
        error = write_until(&mix, now - mix.capacity / 2);
        if (error) break;
        link = &head;
        while (*link) {
            HRESULT hr = drain_endpoint(*link, &mix);
            if (FAILED(hr)) {
                remove_endpoint(link);
                endpointResult = hr;
                InterlockedExchange(&devicesChanged, TRUE);
            } else {
                link = &(*link)->next;
            }
        }
        report_endpoint_status(&status, endpointResult, head, FALSE);
        if (status != ENDPOINTS_FAILED) {
            failedSince = 0;
            silentReported = FALSE;
        } else if (!failedSince) {
            failedSince = GetTickCount64();
        } else if (!silentReported && GetTickCount64() - failedSince >= CAPTURE_FAILED_MS) {
            /* Output devices exist but none can be captured: only silence goes
             * out, so let the caller start its own loopback beside this helper. */
            fputs("{\"type\":\"warning\",\"code\":\"capture_silent\","
                  "\"message\":\"No audio output could be captured\"}\n", stderr);
            silentReported = TRUE;
        }
        error = write_until(&mix, stop ? now : now - (LONGLONG)rate * MIX_DELAY_MS / 1000);
        if (error || stop) break;
        Sleep(POLL_MS);
    }
cleanup:
    if (registered)
        IMMDeviceEnumerator_UnregisterEndpointNotificationCallback(enumerator, &notification);
    while (head) remove_endpoint(&head);
    free(mix.samples);
    if (error && error != ERROR_BROKEN_PIPE && error != ERROR_NO_DATA &&
        !(error == ERROR_OPERATION_ABORTED && InterlockedCompareExchange(&stopping, 0, 0))) {
        fprintf(stderr, "{\"type\":\"error\",\"code\":\"stdout_write_failed\","
                        "\"message\":\"Failed to write captured audio (error %lu)\"}\n", error);
        return 2;
    }
    return result;
}

static void request_stop(void)
{
    HANDLE thread;
    if (InterlockedExchange(&stopping, TRUE)) return;
    /* Give the audio thread up to 2 s to flush its tail before forcing exit. */
    thread = OpenThread(SYNCHRONIZE | THREAD_TERMINATE, FALSE, captureThreadId);
    if (thread) {
        int tries;
        for (tries = 0; tries < 20 && WaitForSingleObject(thread, 100) == WAIT_TIMEOUT; ++tries) {
            if (InterlockedCompareExchange(&writing, 0, 0)) CancelSynchronousIo(thread);
        }
        CloseHandle(thread);
        if (tries == 20) TerminateProcess(GetCurrentProcess(), 0);
    }
}

static DWORD WINAPI stdin_monitor_thread(LPVOID param)
{
    HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
    char buffer[64];
    DWORD bytes;
    (void)param;
    while (ReadFile(input, buffer, sizeof(buffer), &bytes, NULL) && bytes) {}
    request_stop();
    return 0;
}

static BOOL WINAPI console_ctrl_handler(DWORD type)
{
    (void)type;
    request_stop();
    return TRUE;
}

static int start(IMMDeviceEnumerator *enumerator, UINT32 rate)
{
    HANDLE monitor;
    captureThreadId = GetCurrentThreadId();
    SetConsoleCtrlHandler(console_ctrl_handler, TRUE);
    monitor = CreateThread(NULL, 0, stdin_monitor_thread, NULL, 0, NULL);
    if (!monitor) {
        fputs("{\"type\":\"error\",\"code\":\"stdin_monitor_failed\","
              "\"message\":\"Could not monitor parent process\"}\n", stderr);
        return 2;
    }
    /* Ctrl+C can end capture while the reader is still blocked on stdin. */
    CloseHandle(monitor);
    return run_capture(enumerator, rate);
}

int main(int argc, char *argv[])
{
    IMMDeviceEnumerator *enumerator = NULL;
    UINT32 rate = DEFAULT_SAMPLE_RATE;
    BOOL probe = argc > 1 && strcmp(argv[1], "probe") == 0;
    const char *error;
    HRESULT hr;
    int i, result = 0;
    /* msvcrt fully buffers stderr on a pipe; events must reach the caller at once. */
    setvbuf(stderr, NULL, _IONBF, 0);
    if (argc == 2 && strcmp(argv[1], "version") == 0) {
        puts(HELPER_VERSION);
        return 0;
    }
    if (!probe && (argc < 2 || strcmp(argv[1], "start") != 0)) {
        fputs("Usage: windows-system-audio-helper <probe|start|version> [--exclude-pid N] [--sample-rate N]\n", stderr);
        return 1;
    }
    for (i = 2; i < argc; i += 2) {
        char *end;
        unsigned long value;
        BOOL isRate = strcmp(argv[i], "--sample-rate") == 0;
        if ((!isRate && strcmp(argv[i], "--exclude-pid") != 0) || i + 1 >= argc) goto invalid;
        errno = 0;
        value = strtoul(argv[i + 1], &end, 10);
        if (argv[i + 1][0] < '0' || argv[i + 1][0] > '9' || *end || errno || !value ||
            (isRate && value > MAX_SAMPLE_RATE)) goto invalid;
        if (isRate) rate = (UINT32)value;
    }

    error = "com_init_failed";
    hr = CoInitializeEx(NULL, COINIT_MULTITHREADED);
    if (SUCCEEDED(hr)) {
        error = "enumerator_failed";
        hr = CoCreateInstance(&clsidEnumerator, NULL, CLSCTX_ALL, &iidEnumerator, (void **)&enumerator);
        if (SUCCEEDED(hr)) {
            if (probe) {
                /* S_FALSE means no output device is connected yet: start waits
                 * for hotplug, so only fail probe when active devices all fail. */
                Endpoint *head = NULL;
                error = "no_loopback_endpoint";
                hr = refresh_endpoints(enumerator, &head, TRUE);
                if (head) remove_endpoint(&head);
            } else {
                result = start(enumerator, rate);
            }
            IMMDeviceEnumerator_Release(enumerator);
        }
        CoUninitialize();
    }
    if (probe) emit_probe_result(hr, error);
    else if (FAILED(hr)) {
        fprintf(stderr, "{\"type\":\"error\",\"code\":\"%s\","
                        "\"message\":\"Could not initialize Windows audio (hr=0x%08lx)\"}\n",
                error, (unsigned long)hr);
        result = 2;
    }
    return result;

invalid:
    if (probe) {
        emit_probe_result(E_INVALIDARG, "invalid_arguments");
        return 0;
    }
    fputs("Expected --exclude-pid with a positive PID or --sample-rate from 1 to 384000\n", stderr);
    return 1;
}
