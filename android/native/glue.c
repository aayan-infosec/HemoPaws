// HemoPaws Android glue: Android lifecycle + input pump + copying Blood's
// pixels into the ANativeWindow buffer. No app logic or drawing lives here:
// every pixel comes from hp_pixel() in android.blood.
#include <android_native_app_glue.h>
#include <android/native_window.h>
#include <android/input.h>
#include <android/log.h>
#include <time.h>
#include <string.h>
#include <stdint.h>

#define TAG "HemoPaws"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)

// Implemented in libhp.so, compiled from android.blood by the Blood compiler.
extern int32_t hp_pixel(int32_t x, int32_t y, int32_t w, int32_t h,
                        int32_t elapsed, int32_t running, int32_t tasks, int32_t audit);

typedef struct {
    int32_t running;
    int32_t elapsed_ms;
    int32_t tasks;   // bitmask, bits 0..2
    int32_t audit;   // 0..8
    int64_t last_ns;
    int32_t win_w, win_h;
    int32_t surface_w, surface_h;
    ANativeWindow *ready_win;
} State;

static int64_t now_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000000000LL + ts.tv_nsec;
}

static void render(struct android_app *app, State *s) {
    ANativeWindow *win = app->window;
    if (!win) return;
    if (s->ready_win != win) {
        // Default NativeActivity buffers can be 16-bit; force 32-bit RGBA before writing uint32 pixels.
        ANativeWindow_setBuffersGeometry(win, 0, 0, WINDOW_FORMAT_RGBA_8888);
        s->ready_win = win;
    }
    ANativeWindow_Buffer buf;
    if (ANativeWindow_lock(win, &buf, NULL) != 0) return;
    int32_t w = buf.width, h = buf.height;
    if (w <= 0 || h <= 0 || !buf.bits || buf.format != WINDOW_FORMAT_RGBA_8888 || buf.stride < w) {
        ANativeWindow_unlockAndPost(win);
        return;
    }
    int32_t elapsed = s->elapsed_ms / 1000;
    uint32_t *dst = (uint32_t *)buf.bits;
    for (int32_t y = 0; y < h; y++) {
        uint32_t *row = dst + y * buf.stride;
        // Flip so design y=0 is the top of the screen regardless of buffer orientation.
        for (int32_t x = 0; x < w; x++) {
            uint32_t rgb = (uint32_t)hp_pixel(x, y, w, h, elapsed, s->running, s->tasks, s->audit);
            // Blood returns 0xRRGGBB; RGBA_8888 memory is R,G,B,A bytes (0xAABBGGRR in little-endian uint32).
            row[x] = 0xFF000000u | ((rgb & 0xFFu) << 16) | (rgb & 0xFF00u) | ((rgb >> 16) & 0xFFu);
        }
    }
    ANativeWindow_unlockAndPost(win);
    s->surface_w = w;
    s->surface_h = h;
}

static void handle_touch(State *s, float fx, float fy) {
    if (s->surface_w <= 0) return;
    int32_t dx = (int32_t)(fx * 360.0f / (float)s->surface_w);
    int32_t dy = (int32_t)(fy * 360.0f / (float)s->surface_w);
    if (dx < 0 || dx >= 360) return;
    if (dy >= 266 && dy < 340) {
        if (s->elapsed_ms >= 1500 * 1000) s->elapsed_ms = 0;
        s->running = !s->running;
        if (s->audit < 8) s->audit++;
        LOGI("timer %s", s->running ? "start" : "pause");
        return;
    }
    for (int i = 0; i < 3; i++) {
        int ry = 366 + i * 46;
        if (dy >= ry && dy < ry + 38 && dx >= 34 && dx < 326) {
            s->tasks ^= (1 << i);
            if (s->audit < 8) s->audit++;
            LOGI("task %d -> %d", i, (s->tasks >> i) & 1);
            return;
        }
    }
    if (s->audit < 8) s->audit++;
}

static int32_t handle_input(struct android_app *app, AInputEvent *ev) {
    State *s = (State *)app->userData;
    if (!s) return 0;
    if (AInputEvent_getType(ev) == AINPUT_EVENT_TYPE_MOTION) {
        int32_t action = AMotionEvent_getAction(ev);
        int32_t masked = action & AMOTION_EVENT_ACTION_MASK;
        if (masked == AMOTION_EVENT_ACTION_DOWN || masked == AMOTION_EVENT_ACTION_POINTER_DOWN) {
            size_t idx = (size_t)((action & AMOTION_EVENT_ACTION_POINTER_INDEX_MASK) >> AMOTION_EVENT_ACTION_POINTER_INDEX_SHIFT);
            handle_touch(s, AMotionEvent_getX(ev, idx), AMotionEvent_getY(ev, idx));
            return 1;
        }
        return 1; // swallow motion so NativeActivity does not consume it as back gesture
    }
    return 0;
}

void android_main(struct android_app *app) {
    State s;
    memset(&s, 0, sizeof(s));
    s.last_ns = now_ns();
    app->userData = &s;
    app->onAppCmd = NULL;
    app->onInputEvent = handle_input;
    LOGI("HemoPaws android_main up");

    while (1) {
        int events;
        struct android_poll_source *source;
        // Block only when no window; otherwise poll at ~30 fps.
        int timeout = app->window ? 33 : -1;
        while (ALooper_pollOnce(timeout, NULL, &events, (void **)&source) >= 0) {
            if (source) source->process(app, source);
            if (app->destroyRequested) return;
            timeout = 0;
        }
        if (app->window) {
            int64_t t = now_ns();
            int64_t dt_ms = (t - s.last_ns) / 1000000LL;
            s.last_ns = t;
            if (s.running && s.elapsed_ms < 1500 * 1000) {
                s.elapsed_ms += (int32_t)(dt_ms > 100 ? 100 : dt_ms);
                if (s.elapsed_ms >= 1500 * 1000) {
                    s.elapsed_ms = 1500 * 1000;
                    s.running = 0;
                    if (s.audit < 8) s.audit++;
                    LOGI("session complete");
                }
            }
            render(app, &s);
        }
    }
}
