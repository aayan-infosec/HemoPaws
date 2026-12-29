/* HemoPaws Win32 bridge (minimal platform layer for windows/main.blood).
 * Owns: layered always-on-top cat overlay, status bubble, controls panel,
 * tray icon/menu, global keyboard/mouse hooks, clock, sound, INI/tasks/audit
 * files. No GTK, no SQLite. UNVERIFIED on real Windows as of this commit. */
#define _WIN32_WINNT 0x0601
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <mmsystem.h>
#include <windowsx.h>
#include <shellapi.h>
#include <shlobj.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define WM_TRAY (WM_APP + 1)
#define ID_TIMER 1
#define MAX_SET 128
#define MAX_TASKS 64
#define TASK_LEN 96

static HINSTANCE g_inst;
static HWND g_pet, g_bubble, g_panel;
static HFONT g_font, g_font_big, g_font_small;
static HICON g_icon;
static HICON g_icon_small;
static NOTIFYICONDATAW g_nid;
static UINT g_taskbar_created;
static volatile LONG g_activity = 0;
static DWORD g_last_activity_tick = 0;
static HANDLE g_hook_thread = NULL;
static DWORD g_hook_tid = 0;
static ULONGLONG g_t0 = 0;

static int g_set[MAX_SET];
static int g_panel_ready = 0;
static HWND g_list, g_edit, g_lbl_status, g_btn_start;
static wchar_t g_task[MAX_TASKS][TASK_LEN];
static int g_task_count = 0;
static int g_sel = 0;

static int g_kind = 0, g_seconds = 1500, g_running = 0;
static int g_pose = 0, g_size = 1, g_sound_style = 0;
static int g_px = 0, g_py = 0, g_pw = 260, g_ph = 260, g_visible = 1;
static int g_ini_ok = 0;
static int g_ini_dirty = 0;
static wchar_t g_dir[MAX_PATH];
static wchar_t g_ini[MAX_PATH];

static int g_q[64];
static int g_qh = 0, g_qt = 0;

/* ---------- small helpers ---------- */
static void queue_id(int id) {
    int n = (g_qt + 1) % 64;
    if (n == g_qh) return;
    g_q[g_qt] = id;
    g_qt = n;
}

static void mark_activity(void) {
    DWORD now = GetTickCount();
    if (now - g_last_activity_tick > 80) {
        g_last_activity_tick = now;
        InterlockedExchange(&g_activity, 1);
    }
}

static void u2w(const char *s, wchar_t *out, int cap) {
    int n = MultiByteToWideChar(CP_UTF8, 0, s ? s : "", -1, out, cap);
    if (n <= 0) out[0] = 0;
    out[cap - 1] = 0;
}

static void w2u(const wchar_t *s, char *out, int cap) {
    int n = WideCharToMultiByte(CP_UTF8, 0, s, -1, out, cap, NULL, NULL);
    if (n <= 0) out[0] = 0;
    out[cap - 1] = 0;
}

static void data_dir(void) {
    wchar_t base[MAX_PATH];
    if (SUCCEEDED(SHGetFolderPathW(NULL, CSIDL_APPDATA, NULL, 0, base))) {
        _snwprintf(g_dir, MAX_PATH, L"%s\\HemoPaws", base);
        CreateDirectoryW(g_dir, NULL);
        _snwprintf(g_ini, MAX_PATH, L"%s\\settings.ini", g_dir);
    } else {
        g_dir[0] = 0;
        g_ini[0] = 0;
    }
}

static void load_settings(void) {
    static const int defs[][2] = {
        {44,1},{45,1},{46,1},{47,1},{48,0},{49,0},{63,0},
        {68,25},{69,5},{70,15},{71,4},{72,0},{73,0},{74,1},
        {79,0},{80,0},{90,2},{91,1},{92,0},{93,0},{94,0}
    };
    int i;
    memset(g_set, 0, sizeof(g_set));
    for (i = 0; i < (int)(sizeof(defs) / sizeof(defs[0])); i++) g_set[defs[i][0]] = defs[i][1];
    for (i = 40; i < 100; i++) {
        wchar_t key[16];
        _snwprintf(key, 16, L"s%d", i);
        g_set[i] = (int)GetPrivateProfileIntW(L"HemoPaws", key, g_set[i], g_ini);
    }
    g_ini_ok = 1;
}

static void save_settings(void) {
    int i;
    if (!g_ini_ok) return;
    for (i = 40; i < 100; i++) {
        wchar_t key[16], val[16];
        _snwprintf(key, 16, L"s%d", i);
        _snwprintf(val, 16, L"%d", g_set[i]);
        WritePrivateProfileStringW(L"HemoPaws", key, val, g_ini);
    }
    g_ini_dirty = 0;
}

static void tasks_path(wchar_t *out, const wchar_t *leaf, int cap) {
    _snwprintf(out, cap, L"%s\\%s", g_dir, leaf);
}

static void load_tasks(void) {
    wchar_t path[MAX_PATH];
    FILE *f;
    wchar_t line[256];
    g_task_count = 0;
    tasks_path(path, L"tasks.txt", MAX_PATH);
    f = _wfopen(path, L"r, ccs=UTF-8");
    if (!f) return;
    while (fgetws(line, 256, f) && g_task_count < MAX_TASKS) {
        size_t len = wcslen(line);
        while (len > 0 && (line[len - 1] == L'\n' || line[len - 1] == L'\r')) line[--len] = 0;
        if (len == 0) continue;
        wcsncpy(g_task[g_task_count], line, TASK_LEN - 1);
        g_task[g_task_count][TASK_LEN - 1] = 0;
        g_task_count++;
    }
    fclose(f);
    if (g_sel >= g_task_count) g_sel = g_task_count > 0 ? g_task_count - 1 : 0;
}

static void save_tasks(void) {
    wchar_t path[MAX_PATH];
    FILE *f;
    int i;
    tasks_path(path, L"tasks.txt", MAX_PATH);
    f = _wfopen(path, L"w, ccs=UTF-8");
    if (!f) return;
    for (i = 0; i < g_task_count; i++) fwprintf(f, L"%ls\n", g_task[i]);
    fclose(f);
}

static void refresh_list(void) {
    int i;
    if (!g_panel_ready || !g_list) return;
    SendMessageW(g_list, LB_RESETCONTENT, 0, 0);
    for (i = 0; i < g_task_count; i++) SendMessageW(g_list, LB_ADDSTRING, 0, (LPARAM)g_task[i]);
    if (g_task_count > 0) SendMessageW(g_list, LB_SETCURSEL, (WPARAM)(g_sel < g_task_count ? g_sel : 0), 0);
}

static void audit(const char *event) {
    SYSTEMTIME st;
    wchar_t path[MAX_PATH], wtext[256];
    char line[512], stamp[32];
    FILE *f;
    if (!g_dir[0]) return;
    GetLocalTime(&st);
    _snprintf(stamp, sizeof(stamp), "%04d-%02d-%02d %02d:%02d:%02d", st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute, st.wSecond);
    _snprintf(line, sizeof(line), "%s  %s\r\n", stamp, event ? event : "");
    /* ASCII timestamp + UTF-8 text: write as UTF-8 bytes. */
    {
        int n = MultiByteToWideChar(CP_UTF8, 0, line, -1, wtext, 256);
        char utf8[512];
        int m;
        if (n <= 0) { wtext[0] = 0; n = 1; }
        (void)n;
        m = WideCharToMultiByte(CP_UTF8, 0, wtext, -1, utf8, sizeof(utf8), NULL, NULL);
        if (m <= 0) utf8[0] = 0;
        tasks_path(path, L"audit.log", MAX_PATH);
        f = _wfopen(path, L"ab");
        if (f) { fwrite(utf8, 1, strlen(utf8), f); fclose(f); }
    }
}

/* ---------- sound ---------- */
static void play_sound(int kind) {
    switch (kind) {
        case 2: MessageBeep(MB_ICONASTERISK); break;
        case 3: MessageBeep(MB_ICONEXCLAMATION); break;
        case 11: PlaySoundW(L"SystemAsterisk", NULL, SND_ALIAS | SND_ASYNC | SND_NODEFAULT); break;
        case 12: PlaySoundW(L"SystemQuestion", NULL, SND_ALIAS | SND_ASYNC | SND_NODEFAULT); break;
        case 13: PlaySoundW(L"SystemDefault", NULL, SND_ALIAS | SND_ASYNC | SND_NODEFAULT); break;
        case 14: PlaySoundW(L"SystemExclamation", NULL, SND_ALIAS | SND_ASYNC | SND_NODEFAULT); break;
        default: PlaySoundW(L"SystemDefault", NULL, SND_ALIAS | SND_ASYNC | SND_NODEFAULT); break;
    }
}

/* ---------- hooks ---------- */
static LRESULT CALLBACK kb_hook(int code, WPARAM wParam, LPARAM lParam) {
    if (code == HC_ACTION && lParam && (wParam == WM_KEYDOWN || wParam == WM_SYSKEYDOWN)) {
        const KBDLLHOOKSTRUCT *k = (const KBDLLHOOKSTRUCT *)lParam;
        if ((k->vkCode >= 0x30 && k->vkCode <= 0x5A) || k->vkCode == VK_SPACE || k->vkCode == VK_RETURN || k->vkCode == VK_BACK || k->vkCode == VK_OEM_1 || (k->vkCode >= 0xBA && k->vkCode <= 0xE2))
            mark_activity();
    }
    return CallNextHookEx(NULL, code, wParam, lParam);
}

static LRESULT CALLBACK ms_hook(int code, WPARAM wParam, LPARAM lParam) {
    if (code == HC_ACTION) {
        if (wParam == WM_LBUTTONDOWN || wParam == WM_RBUTTONDOWN || wParam == WM_MBUTTONDOWN || wParam == WM_MOUSEWHEEL || wParam == WM_MOUSEMOVE) mark_activity();
    }
    return CallNextHookEx(NULL, code, wParam, lParam);
}

static DWORD WINAPI hook_thread(LPVOID unused) {
    HHOOK kb, ms;
    MSG msg;
    (void)unused;
    g_hook_tid = GetCurrentThreadId();
    kb = SetWindowsHookExW(WH_KEYBOARD_LL, kb_hook, g_inst, 0);
    ms = SetWindowsHookExW(WH_MOUSE_LL, ms_hook, g_inst, 0);
    while (GetMessageW(&msg, NULL, 0, 0) > 0) { TranslateMessage(&msg); DispatchMessageW(&msg); }
    if (kb) UnhookWindowsHookEx(kb);
    if (ms) UnhookWindowsHookEx(ms);
    return 0;
}

/* ---------- geometry ---------- */
static void pet_size(int size, int *w, int *h) {
    int s = size < 0 ? 0 : (size > 2 ? 2 : size);
    *w = 200 + s * 60;
    *h = *w;
}

static int bubble_h(void) { return 92; }

static void place_windows(void) {
    int bw = g_pw + 36;
    if (g_pet) MoveWindow(g_pet, g_px, g_py, g_pw, g_ph, TRUE);
    if (g_bubble) MoveWindow(g_bubble, g_px - 18, g_py + g_ph - 16, bw, bubble_h(), TRUE);
}

static void corner_position(int corner) {
    RECT wa;
    int margin = 24;
    SystemParametersInfoW(SPI_GETWORKAREA, 0, &wa, 0);
    if (corner == 1) g_px = wa.left + margin;
    else if (corner == 2) g_px = wa.right - g_pw - margin;
    if (corner == 1 || corner == 2) g_py = wa.bottom - g_ph - bubble_h() - margin + 16;
    if (corner == 1 || corner == 2) {
        g_set[90] = corner;
        g_set[93] = 0;
        g_set[94] = 0;
        g_ini_dirty = 1;
    }
    place_windows();
}

static void show_cat(int show) {
    int cmd = show ? SW_SHOWNOACTIVATE : SW_HIDE;
    g_visible = show ? 1 : 0;
    if (g_pet) ShowWindow(g_pet, cmd);
    if (g_bubble) ShowWindow(g_bubble, g_visible ? SW_SHOWNOACTIVATE : SW_HIDE);
}

/* ---------- layered cat ---------- */
static void render_pet(void) {
    HDC screen, mem;
    HBITMAP bmp;
    BITMAPINFO bi;
    void *bits = NULL;
    HGDIOBJ old;
    POINT pt_dst, pt_src;
    SIZE sz;
    BLENDFUNCTION bf;
    int i, n;
    pet_size(g_size, &g_pw, &g_ph);
    if (!g_pet) return;
    screen = GetDC(NULL);
    mem = CreateCompatibleDC(screen);
    memset(&bi, 0, sizeof(bi));
    bi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bi.bmiHeader.biWidth = g_pw;
    bi.bmiHeader.biHeight = -g_ph;
    bi.bmiHeader.biPlanes = 1;
    bi.bmiHeader.biBitCount = 32;
    bi.bmiHeader.biCompression = BI_RGB;
    bmp = CreateDIBSection(screen, &bi, DIB_RGB_COLORS, &bits, NULL, 0);
    if (bmp && bits) {
        old = SelectObject(mem, bmp);
        memset(bits, 0, (size_t)g_pw * g_ph * 4);
        DrawIconEx(mem, 0, 0, g_icon, g_pw, g_ph, 0, NULL, DI_NORMAL);
        n = g_pw * g_ph;
        {
            unsigned char *p = (unsigned char *)bits;
            for (i = 0; i < n; i++) {
                unsigned a = p[i * 4 + 3];
                p[i * 4 + 0] = (unsigned char)((p[i * 4 + 0] * a) / 255);
                p[i * 4 + 1] = (unsigned char)((p[i * 4 + 1] * a) / 255);
                p[i * 4 + 2] = (unsigned char)((p[i * 4 + 2] * a) / 255);
            }
        }
        pt_dst.x = g_px; pt_dst.y = g_py;
        pt_src.x = 0; pt_src.y = 0;
        sz.cx = g_pw; sz.cy = g_ph;
        bf.BlendOp = AC_SRC_OVER; bf.BlendFlags = 0; bf.SourceConstantAlpha = 255; bf.AlphaFormat = AC_SRC_ALPHA;
        UpdateLayeredWindow(g_pet, screen, &pt_dst, &sz, mem, &pt_src, 0, &bf, ULW_ALPHA);
        SelectObject(mem, old);
        DeleteObject(bmp);
    }
    DeleteDC(mem);
    ReleaseDC(NULL, screen);
    place_windows();
}

/* ---------- bubble painting ---------- */
static void bubble_paint(HWND hwnd) {
    PAINTSTRUCT ps;
    HDC dc = BeginPaint(hwnd, &ps);
    RECT rc, inner;
    HBRUSH bg, accent;
    HGDIOBJ oldf, oldb;
    wchar_t text[256], clock[32], taskline[TASK_LEN + 32];
    SYSTEMTIME st;
    int secs = g_seconds < 0 ? 0 : g_seconds;
    const wchar_t *label = g_kind == 0 ? L"FOCUS" : (g_kind == 1 ? L"BREAK" : L"LONG BREAK");
    GetClientRect(hwnd, &rc);
    bg = CreateSolidBrush(RGB(33, 29, 43));
    accent = CreateSolidBrush(g_running ? RGB(182, 57, 87) : (g_pose == 1 ? RGB(255, 183, 166) : RGB(114, 65, 89)));
    FillRect(dc, &rc, bg);
    inner = rc;
    inner.bottom = inner.top + 4;
    FillRect(dc, &inner, accent);
    SetBkMode(dc, TRANSPARENT);

    GetLocalTime(&st);
    _snwprintf(clock, 32, L"%02d:%02d:%02d", st.wHour, st.wMinute, st.wSecond);
    _snwprintf(text, 256, L"%ls %02d:%02d · %ls", label, secs / 60, secs % 60, g_running ? L"running" : L"paused");
    if (g_pose == 1) wcsncat(text, L" · purr", 256 - wcslen(text) - 1);
    SelectObject(dc, g_font_big);
    SetTextColor(dc, RGB(255, 239, 227));
    rc.left = 12; rc.top = 10; rc.right -= 12; rc.bottom = rc.top + 26;
    DrawTextW(dc, text, -1, &rc, DT_LEFT | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX);

    if (g_task_count > 0 && g_sel >= 0 && g_sel < g_task_count) _snwprintf(taskline, TASK_LEN + 32, L"%ls", g_task[g_sel]);
    else _snwprintf(taskline, TASK_LEN + 32, L"No task - open controls from tray");
    SelectObject(dc, g_font);
    SetTextColor(dc, RGB(255, 226, 158));
    rc.left = 12; rc.top += 30; rc.bottom = rc.top + 22;
    DrawTextW(dc, taskline, -1, &rc, DT_LEFT | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX);

    SetTextColor(dc, RGB(200, 188, 205));
    _snwprintf(text, 256, L"%ls   ·   click cat = start/pause, hold = pet, drag = move", clock);
    rc.top += 22; rc.bottom = rc.top + 20;
    DrawTextW(dc, text, -1, &rc, DT_LEFT | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX);

    oldf = SelectObject(dc, GetStockObject(NULL_PEN));
    oldb = SelectObject(dc, accent);
    DeleteObject(oldb);
    SelectObject(dc, oldf);
    DeleteObject(bg);
    DeleteObject(accent);
    EndPaint(hwnd, &ps);
}

/* ---------- panel ---------- */
static HWND mk(const wchar_t *cls, const wchar_t *text, DWORD style, DWORD ex, int x, int y, int w, int h, HWND parent, int id) {
    HWND c = CreateWindowExW(ex, cls, text, WS_CHILD | WS_VISIBLE | style, x, y, w, h, parent, (HMENU)(INT_PTR)id, g_inst, NULL);
    if (c) SendMessageW(c, WM_SETFONT, (WPARAM)g_font, TRUE);
    return c;
}

static void panel_layout(HWND h) {
    int y = 10, x = 12;
    g_lbl_status = mk(L"STATIC", L"FOCUS 25:00", SS_LEFT, 0, x, y, 380, 24, h, 100);
    SendMessageW(g_lbl_status, WM_SETFONT, (WPARAM)g_font_big, TRUE);
    y += 32;
    mk(L"BUTTON", L"Start / Pause", BS_PUSHBUTTON | WS_TABSTOP, 0, x, y, 120, 28, h, 1);
    mk(L"BUTTON", L"Reset", BS_PUSHBUTTON | WS_TABSTOP, 0, x + 128, y, 76, 28, h, 2);
    mk(L"BUTTON", L"Skip", BS_PUSHBUTTON | WS_TABSTOP, 0, x + 212, y, 76, 28, h, 3);
    mk(L"BUTTON", L"-1 min", BS_PUSHBUTTON | WS_TABSTOP, 0, x + 296, y, 70, 28, h, 6);
    mk(L"BUTTON", L"+1 min", BS_PUSHBUTTON | WS_TABSTOP, 0, x + 372, y, 70, 28, h, 5);
    y += 38;
    g_list = mk(L"LISTBOX", L"", LBS_NOTIFY | LBS_NOINTEGRALHEIGHT | WS_VSCROLL | WS_BORDER, WS_EX_CLIENTEDGE, x, y, 430, 130, h, 3);
    y += 140;
    g_edit = mk(L"EDIT", L"", ES_AUTOHSCROLL | WS_BORDER | WS_TABSTOP, WS_EX_CLIENTEDGE, x, y, 300, 26, h, 2);
    mk(L"BUTTON", L"Add task", BS_PUSHBUTTON | WS_TABSTOP, 0, x + 308, y, 122, 26, h, 24);
    y += 34;
    mk(L"BUTTON", L"Finish current", BS_PUSHBUTTON | WS_TABSTOP, 0, x, y, 138, 28, h, 27);
    mk(L"BUTTON", L"Next task", BS_PUSHBUTTON | WS_TABSTOP, 0, x + 146, y, 110, 28, h, 28);
    mk(L"BUTTON", L"Remove selected", BS_PUSHBUTTON | WS_TABSTOP, 0, x + 264, y, 166, 28, h, 29);
    y += 42;
    mk(L"BUTTON", L"React to keyboard/mouse activity", BS_AUTOCHECKBOX, 0, x, y, 430, 22, h, 47);
    mk(L"BUTTON", L"Click and chime sounds", BS_AUTOCHECKBOX, 0, x, y + 24, 210, 22, h, 74);
    mk(L"BUTTON", L"Auto-resume next session", BS_AUTOCHECKBOX, 0, x + 220, y + 24, 210, 22, h, 73);
    mk(L"BUTTON", L"Quiet breaks (no chime)", BS_AUTOCHECKBOX, 0, x, y + 48, 210, 22, h, 72);
    mk(L"BUTTON", L"Click sound on", BS_AUTOCHECKBOX, 0, x + 220, y + 48, 210, 22, h, 49);
    y += 82;
    mk(L"STATIC", L"Hold the cat to pet. Drag to move. Right-click the cat or tray icon for more. Settings and audit log live in %APPDATA%\\HemoPaws.", SS_LEFT, 0, x, y, 430, 40, h, 101);
    y += 50;
    mk(L"BUTTON", L"Hide cat", BS_PUSHBUTTON | WS_TABSTOP, 0, x, y, 100, 28, h, 9);
    mk(L"BUTTON", L"Show cat", BS_PUSHBUTTON | WS_TABSTOP, 0, x + 108, y, 100, 28, h, 8);
    mk(L"BUTTON", L"Quit HemoPaws", BS_PUSHBUTTON | WS_TABSTOP, 0, x + 300, y, 142, 28, h, 99);
    {
        static const int ids[] = {47, 74, 73, 72, 49};
        for (int i = 0; i < 5; i++) CheckDlgButton(h, ids[i], g_set[ids[i]] ? BST_CHECKED : BST_UNCHECKED);
    }
    g_panel_ready = 1;
    refresh_list();
}

static void panel_sync(void) {
    wchar_t text[128];
    const wchar_t *label = g_kind == 0 ? L"FOCUS" : (g_kind == 1 ? L"BREAK" : L"LONG BREAK");
    if (!g_panel_ready || !g_panel) return;
    _snwprintf(text, 128, L"%ls  %02d:%02d  (%ls)   [%d queued]", label, g_seconds / 60, g_seconds % 60, g_running ? L"running" : L"paused", g_task_count);
    if (g_lbl_status) SetWindowTextW(g_lbl_status, text);
}

static void add_task(HWND h) {
    wchar_t name[256];
    int len;
    if (g_task_count >= MAX_TASKS) return;
    GetWindowTextW(g_edit, name, 256);
    len = (int)wcslen(name);
    while (len > 0 && (name[len - 1] == L' ' || name[len - 1] == L'\t')) name[--len] = 0;
    if (len == 0) return;
    wcsncpy(g_task[g_task_count], name, TASK_LEN - 1);
    g_task[g_task_count][TASK_LEN - 1] = 0;
    g_task_count++;
    SetWindowTextW(g_edit, L"");
    save_tasks();
    refresh_list();
    queue_id(30);
    panel_sync();
    (void)h;
}

static void panel_command(HWND h, int id, int code) {
    if ((id >= 44 && id <= 49) || id == 47 || id == 72 || id == 73 || id == 74) {
        if (code == BN_CLICKED) {
            g_set[id] = IsDlgButtonChecked(h, id) == BST_CHECKED ? 1 : 0;
            g_ini_dirty = 1;
            save_settings();
            if (id == 49) g_sound_style = g_set[49];
            queue_id(id);
        }
        return;
    }
    if (code != BN_CLICKED) return;
    switch (id) {
        case 1: case 2: case 3: case 5: case 6: case 9: case 99:
            queue_id(id);
            if (id == 9) show_cat(0);
            break;
        case 8: show_cat(1); break;
        case 24: add_task(h); break;
        case 26: case 27:
            if (g_task_count > 0) {
                int i;
                for (i = g_sel; i < g_task_count - 1; i++) wcscpy(g_task[i], g_task[i + 1]);
                g_task_count--;
                if (g_sel >= g_task_count) g_sel = g_task_count > 0 ? g_task_count - 1 : 0;
                save_tasks(); refresh_list(); queue_id(30);
            }
            break;
        case 28:
            if (g_task_count > 0) { g_sel = (g_sel + 1) % g_task_count; refresh_list(); queue_id(30); }
            break;
        case 29:
            if (g_task_count > 0) {
                int i;
                for (i = g_sel; i < g_task_count - 1; i++) wcscpy(g_task[i], g_task[i + 1]);
                g_task_count--;
                if (g_sel >= g_task_count) g_sel = g_task_count > 0 ? g_task_count - 1 : 0;
                save_tasks(); refresh_list(); queue_id(30);
            }
            break;
        default: break;
    }
    (void)h;
}

/* ---------- tray ---------- */
static void tray_add(void) {
    memset(&g_nid, 0, sizeof(g_nid));
    g_nid.cbSize = sizeof(g_nid);
    g_nid.hWnd = g_pet;
    g_nid.uID = 1;
    g_nid.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP;
    g_nid.uCallbackMessage = WM_TRAY;
    g_nid.hIcon = g_icon_small ? g_icon_small : g_icon;
    wcscpy(g_nid.szTip, L"HemoPaws - focus companion");
    Shell_NotifyIconW(NIM_ADD, &g_nid);
}

static void tray_menu(HWND hwnd) {
    HMENU m = CreatePopupMenu();
    POINT pt;
    int cmd;
    AppendMenuW(m, MF_STRING, 1002, L"Show cat");
    AppendMenuW(m, MF_STRING, 1001, L"Open controls...");
    AppendMenuW(m, MF_SEPARATOR, 0, NULL);
    AppendMenuW(m, MF_STRING, 1, L"Start / Pause");
    AppendMenuW(m, MF_STRING, 2, L"Reset timer");
    AppendMenuW(m, MF_STRING, 3, L"Skip session");
    AppendMenuW(m, MF_STRING, 4, L"Pet cat");
    AppendMenuW(m, MF_SEPARATOR, 0, NULL);
    AppendMenuW(m, MF_STRING, 91, L"Move cat to bottom left");
    AppendMenuW(m, MF_STRING, 92, L"Move cat to bottom right");
    AppendMenuW(m, MF_STRING, 1003, L"Hide cat");
    AppendMenuW(m, MF_SEPARATOR, 0, NULL);
    AppendMenuW(m, MF_STRING, 99, L"Quit HemoPaws");
    GetCursorPos(&pt);
    SetForegroundWindow(hwnd);
    cmd = (int)TrackPopupMenu(m, TPM_RIGHTBUTTON | TPM_RETURNCMD | TPM_NONOTIFY, pt.x, pt.y, 0, hwnd, NULL);
    DestroyMenu(m);
    if (cmd == 1001) { ShowWindow(g_panel, SW_SHOWNORMAL); SetForegroundWindow(g_panel); }
    else if (cmd == 1002) show_cat(1);
    else if (cmd == 1003) show_cat(0);
    else if (cmd == 91) { corner_position(1); save_settings(); queue_id(91); }
    else if (cmd == 92) { corner_position(2); save_settings(); queue_id(92); }
    else if (cmd != 0) queue_id(cmd);
}

/* ---------- window procs ---------- */
static LRESULT CALLBACK pet_proc(HWND h, UINT m, WPARAM w, LPARAM l) {
    switch (m) {
        case WM_TRAY:
            if (l == WM_RBUTTONUP || l == WM_CONTEXTMENU) tray_menu(h);
            else if (l == WM_LBUTTONDBLCLK) { ShowWindow(g_panel, SW_SHOWNORMAL); SetForegroundWindow(g_panel); }
            return 0;
        case WM_LBUTTONDOWN: {
            POINT pt;
            GetCursorPos(&pt);
            SetCapture(h);
            g_qh = g_qt; /* discard stale queued clicks */
            SetWindowLongPtrW(h, GWLP_USERDATA, 1); /* pressed */
            SetPropW(h, L"dragpt", (HANDLE)(INT_PTR)((pt.x & 0xFFFF) | ((pt.y & 0xFFFF) << 16)));
            SetPropW(h, L"dragt", (HANDLE)(INT_PTR)GetTickCount());
            SetPropW(h, L"dragx", (HANDLE)(INT_PTR)g_px);
            SetPropW(h, L"dragy", (HANDLE)(INT_PTR)g_py);
            return 0;
        }
        case WM_MOUSEMOVE:
            if (GetCapture() == h && GetWindowLongPtrW(h, GWLP_USERDATA) == 1) {
                POINT pt;
                GetCursorPos(&pt);
                INT_PTR packed = (INT_PTR)GetPropW(h, L"dragpt");
                int sx = (short)(packed & 0xFFFF), sy = (short)((packed >> 16) & 0xFFFF);
                int dx = pt.x - sx, dy = pt.y - sy;
                if (abs(dx) > 4 || abs(dy) > 4) SetPropW(h, L"moved", (HANDLE)1);
                if (GetPropW(h, L"moved")) {
                    g_px = (int)(INT_PTR)GetPropW(h, L"dragx") + dx;
                    g_py = (int)(INT_PTR)GetPropW(h, L"dragy") + dy;
                    place_windows();
                }
            }
            return 0;
        case WM_LBUTTONUP:
            if (GetCapture() == h) {
                DWORD held = GetTickCount() - (DWORD)(INT_PTR)GetPropW(h, L"dragt");
                int moved = GetPropW(h, L"moved") != NULL;
                ReleaseCapture();
                SetWindowLongPtrW(h, GWLP_USERDATA, 0);
                RemovePropW(h, L"moved");
                if (moved) {
                    g_set[90] = 0; g_set[93] = g_px; g_set[94] = g_py;
                    g_ini_dirty = 1; save_settings();
                    queue_id(90);
                } else if (held >= 650) {
                    queue_id(4);
                } else {
                    queue_id(1);
                }
            }
            return 0;
        case WM_RBUTTONUP:
            tray_menu(h);
            return 0;
        case WM_TIMER:
            if (g_bubble && g_visible) InvalidateRect(g_bubble, NULL, FALSE);
            return 0;
        case WM_DESTROY:
            PostQuitMessage(0);
            return 0;
        default: break;
    }
    if (m == g_taskbar_created && g_taskbar_created != 0) { tray_add(); return 0; }
    return DefWindowProcW(h, m, w, l);
}

static LRESULT CALLBACK bubble_proc(HWND h, UINT m, WPARAM w, LPARAM l) {
    if (m == WM_PAINT) { bubble_paint(h); return 0; }
    if (m == WM_ERASEBKGND) return 1;
    if (m == WM_NCHITTEST) {
        /* Let clicks pass through the bubble except when over the pet. */
        return HTTRANSPARENT;
    }
    return DefWindowProcW(h, m, w, l);
}

static LRESULT CALLBACK panel_proc(HWND h, UINT m, WPARAM w, LPARAM l) {
    switch (m) {
        case WM_CREATE: panel_layout(h); return 0;
        case WM_COMMAND:
            if (HIWORD(w) == LBN_SELCHANGE && LOWORD(w) == 3) {
                int sel = (int)SendMessageW(g_list, LB_GETCURSEL, 0, 0);
                if (sel >= 0) { g_sel = sel; queue_id(30); }
            } else if (HIWORD(w) == LBN_DBLCLK && LOWORD(w) == 3) {
                int sel = (int)SendMessageW(g_list, LB_GETCURSEL, 0, 0);
                if (sel >= 0) { g_sel = sel; queue_id(30); }
            } else {
                panel_command(h, LOWORD(w), HIWORD(w));
            }
            return 0;
        case WM_TIMER: panel_sync(); return 0;
        case WM_CLOSE: ShowWindow(h, SW_HIDE); return 0;
        default: break;
    }
    return DefWindowProcW(h, m, w, l);
}

/* ---------- Blood FFI ---------- */
__declspec(dllexport) int hp_get(int id) {
    if (id < 0 || id >= MAX_SET) return 0;
    if (id == 93 && g_set[93] == 0 && g_set[90] == 0) return 0;
    return g_set[id];
}

__declspec(dllexport) void hp_set(int id, int value) {
    if (id < 0 || id >= MAX_SET) return;
    if (g_set[id] == value) return;
    g_set[id] = value;
    g_ini_dirty = 1;
    if (id != 79) save_settings();
}

__declspec(dllexport) int hp_now(void) {
    return (int)(GetTickCount64() - g_t0);
}

__declspec(dllexport) int hp_idle_ms(void) {
    LASTINPUTINFO li;
    li.cbSize = sizeof(li);
    if (!GetLastInputInfo(&li)) return 0;
    return (int)(GetTickCount() - li.dwTime);
}

__declspec(dllexport) int hp_activity(void) {
    return (int)InterlockedExchange(&g_activity, 0);
}

__declspec(dllexport) void hp_status(int kind, int seconds, int running) {
    g_kind = kind; g_seconds = seconds; g_running = running;
    if (g_bubble && g_visible) InvalidateRect(g_bubble, NULL, FALSE);
    panel_sync();
}

__declspec(dllexport) void hp_task(const char *name) {
    (void)name; /* current task comes from the Win32 task list; kept for FFI parity */
}

__declspec(dllexport) void hp_draw(int pose, int running, int size, int sound) {
    int old_size = g_size;
    g_pose = pose; g_running = running; g_sound_style = sound;
    if (size < 0 || size > 2) size = 1;
    g_size = size;
    if (g_size != old_size) { render_pet(); g_ini_dirty = 1; }
    if (g_bubble && g_visible) InvalidateRect(g_bubble, NULL, FALSE);
    if (g_panel_ready) {
        if (g_btn_start) SetWindowTextW(g_btn_start, running ? L"Pause" : L"Start");
        panel_sync();
    }
    if (g_ini_dirty) save_settings();
}

__declspec(dllexport) void hp_sound(int kind) { play_sound(kind); }

__declspec(dllexport) void hp_audit(const char *event) { audit(event); }

__declspec(dllexport) void hp_position(int corner) {
    {
        RECT wa;
        int margin = 24;
        SystemParametersInfoW(SPI_GETWORKAREA, 0, &wa, 0);
        if (corner == 1) { g_px = wa.left + margin; g_py = wa.bottom - g_ph - bubble_h() - margin + 16; }
        else if (corner == 2) { g_px = wa.right - g_pw - margin; g_py = wa.bottom - g_ph - bubble_h() - margin + 16; }
        if (corner == 1 || corner == 2) {
            g_set[90] = corner; g_set[93] = 0; g_set[94] = 0;
            save_settings();
        } else {
            g_px = g_set[93]; g_py = g_set[94];
            if (g_px == 0 && g_py == 0) { g_px = wa.right - g_pw - margin; g_py = wa.bottom - g_ph - bubble_h() - margin + 16; }
        }
        place_windows();
    }
    (void)0;
}

__declspec(dllexport) int hp_poll(void) {
    MSG msg;
    while (PeekMessageW(&msg, NULL, 0, 0, PM_REMOVE)) {
        if (msg.message == WM_QUIT) return 99;
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }
    if (g_qh != g_qt) {
        int id = g_q[g_qh];
        g_qh = (g_qh + 1) % 64;
        return id;
    }
    Sleep(12);
    return 0;
}

__declspec(dllexport) int hp_open(void) {
    WNDCLASSEXW wc;
    wchar_t exe[MAX_PATH], iconpath[MAX_PATH];
    HDC screen;
    int dpi;
    g_t0 = GetTickCount64();
    g_inst = GetModuleHandleW(NULL);
    SetProcessDPIAware();
    data_dir();
    load_settings();
    load_tasks();
    screen = GetDC(NULL);
    dpi = GetDeviceCaps(screen, LOGPIXELSX);
    ReleaseDC(NULL, screen);
    g_font = CreateFontW(-MulDiv(9, dpi, 96), 0, 0, 0, FW_NORMAL, 0, 0, 0, DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY, DEFAULT_PITCH, L"Segoe UI");
    g_font_big = CreateFontW(-MulDiv(11, dpi, 96), 0, 0, 0, FW_SEMIBOLD, 0, 0, 0, DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY, DEFAULT_PITCH, L"Segoe UI");
    g_font_small = CreateFontW(-MulDiv(8, dpi, 96), 0, 0, 0, FW_NORMAL, 0, 0, 0, DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY, DEFAULT_PITCH, L"Segoe UI");
    GetModuleFileNameW(NULL, exe, MAX_PATH);
    { wchar_t *slash = wcsrchr(exe, L'\\'); if (slash) *slash = 0; }
    _snwprintf(iconpath, MAX_PATH, L"%s\\assets\\hemopaws.ico", exe);
    g_icon = (HICON)LoadImageW(NULL, iconpath, IMAGE_ICON, 0, 0, LR_LOADFROMFILE);
    if (!g_icon) g_icon = LoadIconW(NULL, IDI_APPLICATION);
    g_icon_small = (HICON)LoadImageW(NULL, iconpath, IMAGE_ICON, GetSystemMetrics(SM_CXSMICON), GetSystemMetrics(SM_CYSMICON), LR_LOADFROMFILE);
    if (!g_icon_small) g_icon_small = g_icon;
    memset(&wc, 0, sizeof(wc));
    wc.cbSize = sizeof(wc); wc.hInstance = g_inst; wc.hCursor = LoadCursorW(NULL, IDC_ARROW); wc.hbrBackground = NULL;
    wc.lpfnWndProc = pet_proc; wc.lpszClassName = L"HemoPawsPet"; wc.hIcon = g_icon;
    if (!RegisterClassExW(&wc)) return 0;
    wc.lpfnWndProc = bubble_proc; wc.lpszClassName = L"HemoPawsBubble"; wc.hIcon = NULL;
    if (!RegisterClassExW(&wc)) return 0;
    wc.lpfnWndProc = panel_proc; wc.lpszClassName = L"HemoPawsPanel"; wc.hIcon = g_icon; wc.hbrBackground = (HBRUSH)(COLOR_BTNFACE + 1);
    if (!RegisterClassExW(&wc)) return 0;
    g_taskbar_created = RegisterWindowMessageW(L"TaskbarCreated");
    g_size = g_set[48];
    pet_size(g_size, &g_pw, &g_ph);
    g_pet = CreateWindowExW(WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW, L"HemoPawsPet", L"HemoPaws", WS_POPUP, 0, 0, g_pw, g_ph, NULL, NULL, g_inst, NULL);
    if (!g_pet) return 0;
    g_bubble = CreateWindowExW(WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TRANSPARENT, L"HemoPawsBubble", L"", WS_POPUP, 0, 0, g_pw + 36, bubble_h(), NULL, NULL, g_inst, NULL);
    g_panel = CreateWindowExW(0, L"HemoPawsPanel", L"HemoPaws controls", WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX, CW_USEDEFAULT, CW_USEDEFAULT, 470, 470, NULL, NULL, g_inst, NULL);
    if (!g_bubble || !g_panel) return 0;
    SetLayeredWindowAttributes(g_bubble, 0, 232, LWA_ALPHA);
    if (g_set[90] == 1 || g_set[90] == 2) corner_position(g_set[90]);
    else if (g_set[93] != 0 || g_set[94] != 0) { g_px = g_set[93]; g_py = g_set[94]; place_windows(); }
    else corner_position(2);
    render_pet();
    show_cat(1);
    SetTimer(g_pet, ID_TIMER, 250, NULL);
    SetTimer(g_panel, ID_TIMER, 300, NULL);
    g_set[90] = g_set[93] == 0 && g_set[94] == 0 ? g_set[90] : 0;
    tray_add();
    g_hook_thread = CreateThread(NULL, 0, hook_thread, NULL, 0, NULL);
    return 1;
}

__declspec(dllexport) void hp_close(void) {
    if (g_ini_dirty) save_settings();
    save_tasks();
    if (g_nid.hWnd) Shell_NotifyIconW(NIM_DELETE, &g_nid);
    if (g_hook_tid) PostThreadMessageW(g_hook_tid, WM_QUIT, 0, 0);
    if (g_pet) DestroyWindow(g_pet);
    if (g_bubble) DestroyWindow(g_bubble);
    if (g_panel) DestroyWindow(g_panel);
    if (g_hook_thread) { WaitForSingleObject(g_hook_thread, 500); CloseHandle(g_hook_thread); g_hook_thread = NULL; }
}

