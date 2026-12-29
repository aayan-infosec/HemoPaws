/*
 * HemoPaws focus guard: loopback HTTP state service for the browser extension.
 *
 * Built as part of the native planner library. The only exported API is:
 *   void hp_web(int active, const char *rules);
 *   void hp_web_stop(void);
 *
 * The service uses GLib/GIO only (GSocketService on the default main context),
 * binds to 127.0.0.1:8765, exposes GET /state, and keeps all state in memory.
 * It never logs requests and never reads anything from the browser.
 */
#include <gio/gio.h>
#include <glib.h>
#include <stdlib.h>
#include <string.h>

#define HP_WEB_DEFAULT_PORT 8765
#define HP_WEB_MAX_HEADER 16384
#define HP_WEB_READ_CHUNK 2048

typedef struct {
    GSocketConnection *conn;
    GInputStream *input;
    GOutputStream *output;
    GByteArray *request;
    GByteArray *response;
    guint8 chunk[HP_WEB_READ_CHUNK];
} WebConn;

static GMutex hp_web_lock;
static gint64 last_poll;
static gboolean hp_web_active = FALSE;
static char *hp_web_sites = NULL; /* Validated JSON array of hostnames. */
static GSocketService *hp_web_service = NULL; /* Main context only. */

/* ---------- Rule normalization ---------- */

static gboolean web_is_sep(unsigned char c) {
    return c == ',' || c == ';' || g_ascii_isspace(c);
}

static gboolean web_valid_host(const char *host, gsize len) {
    if (len == 0 || len > 253) return FALSE;
    gsize dots = 0;
    gsize label = 0;
    gboolean hyphen = FALSE;
    for (gsize i = 0; i < len; i++) {
        unsigned char c = (unsigned char)host[i];
        if (c == '.') {
            if (label == 0 || hyphen) return FALSE;
            dots++;
            label = 0;
            hyphen = FALSE;
        } else if ((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')) {
            label++;
            if (label > 63) return FALSE;
            hyphen = FALSE;
        } else if (c == '-') {
            if (label == 0) return FALSE;
            label++;
            if (label > 63) return FALSE;
            hyphen = TRUE;
        } else {
            return FALSE;
        }
    }
    if (label == 0 || hyphen) return FALSE;
    if (dots > 0) return TRUE;
    return len == 9 && memcmp(host, "localhost", 9) == 0;
}

/* Turn one token into a lowercase hostname, accepting pasted URLs and wildcards. */
static gsize web_normalize_rule(const char *token, gsize len, char *out, gsize out_size) {
    char *copy = g_strndup(token, len);
    char *start = copy;

    char *scheme = strstr(start, "://");
    if (scheme != NULL) start = scheme + 3;

    char *end = start + strcspn(start, "/?#");

    for (char *p = start; p < end; p++) {
        if (*p == '@') start = p + 1;
    }
    char *colon = memchr(start, ':', (size_t)(end - start));
    if (colon != NULL) end = colon;

    if (end - start >= 2 && start[0] == '*' && start[1] == '.') start += 2;
    while (start < end && *start == '.') start++;
    while (end > start && end[-1] == '.') end--;
    *end = '\0';

    for (char *p = start; p < end; p++) {
        *p = (char)g_ascii_tolower((unsigned char)*p);
    }

    gsize n = (gsize)(end - start);
    if (!web_valid_host(start, n) || n >= out_size) {
        g_free(copy);
        return 0;
    }
    memcpy(out, start, n);
    out[n] = '\0';
    g_free(copy);
    return n;
}

static gint web_host_cmp(gconstpointer a, gconstpointer b) {
    const char *ha = *(const char *const *)a;
    const char *hb = *(const char *const *)b;
    return strcmp(ha, hb);
}

/* Build a safe JSON array from the user's comma/whitespace/semicolon separated rules. */
static char *web_build_sites(const char *rules) {
    GHashTable *seen = g_hash_table_new_full(g_str_hash, g_str_equal, g_free, NULL);
    GPtrArray *hosts = g_ptr_array_new_with_free_func(g_free);

    if (rules != NULL) {
        gsize n = strlen(rules);
        gsize i = 0;
        while (i < n) {
            while (i < n && web_is_sep((unsigned char)rules[i])) i++;
            gsize start = i;
            while (i < n && !web_is_sep((unsigned char)rules[i])) i++;
            if (i == start) continue;
            char host[254];
            if (web_normalize_rule(rules + start, i - start, host, sizeof(host)) == 0) continue;
            if (g_hash_table_contains(seen, host)) continue;
            g_hash_table_add(seen, g_strdup(host));
            g_ptr_array_add(hosts, g_strdup(host));
        }
    }

    g_ptr_array_sort(hosts, web_host_cmp);
    GString *json = g_string_new("[");
    for (guint i = 0; i < hosts->len; i++) {
        if (i > 0) g_string_append_c(json, ',');
        g_string_append_printf(json, "\"%s\"", (const char *)g_ptr_array_index(hosts, i));
    }
    g_string_append_c(json, ']');

    g_ptr_array_unref(hosts);
    g_hash_table_unref(seen);
    return g_string_free(json, FALSE);
}

/* ---------- HTTP helpers ---------- */

static gboolean web_origin_allowed(const char *origin) {
    const char *rest;
    if (g_ascii_strncasecmp(origin, "chrome-extension://", 19) == 0) {
        rest = origin + 19;
    } else if (g_ascii_strncasecmp(origin, "moz-extension://", 16) == 0) {
        rest = origin + 16;
    } else {
        return FALSE;
    }
    if (*rest == '\0') return FALSE;
    for (const char *p = rest; *p != '\0'; p++) {
        unsigned char c = (unsigned char)*p;
        if (!(g_ascii_isalnum(c) || c == '-' || c == '.' || c == '_' || c == ':')) return FALSE;
    }
    return TRUE;
}

static gboolean web_header_origin(const guint8 *request, gsize len, char *out, gsize out_size) {
    gsize pos = 0;
    while (pos < len && request[pos] != '\n') pos++;
    if (pos >= len) return FALSE;
    pos++;

    while (pos < len) {
        gsize start = pos;
        while (pos < len && request[pos] != '\n') pos++;
        gsize end = pos;
        if (end > start && request[end - 1] == '\r') end--;
        if (end == start) break;

        const gsize name_len = 7; /* "Origin:" */
        if (end - start >= name_len &&
            g_ascii_strncasecmp((const char *)request + start, "Origin:", name_len) == 0) {
            gsize v = start + name_len;
            while (v < end && (request[v] == ' ' || request[v] == '\t')) v++;
            while (end > v && (request[end - 1] == ' ' || request[end - 1] == '\t' ||
                               request[end - 1] == '\r')) {
                end--;
            }
            gsize n = end - v;
            if (n == 0 || n >= out_size) return FALSE;
            memcpy(out, request + v, n);
            out[n] = '\0';
            return TRUE;
        }
        if (pos < len) pos++;
    }
    return FALSE;
}

/* Returns the index just past the blank line, or 0 when headers are incomplete. */
static gsize web_header_end(const guint8 *data, gsize len) {
    for (gsize i = 0; i + 1 < len; i++) {
        if (i + 3 < len && data[i] == '\r' && data[i + 1] == '\n' &&
            data[i + 2] == '\r' && data[i + 3] == '\n') {
            return i + 4;
        }
        if (data[i] == '\n' && data[i + 1] == '\n') return i + 2;
    }
    return 0;
}

static void web_conn_destroy(WebConn *ctx) {
    if (ctx == NULL) return;
    if (ctx->conn != NULL) {
        g_io_stream_close(G_IO_STREAM(ctx->conn), NULL, NULL);
        g_clear_object(&ctx->conn);
    }
    if (ctx->request != NULL) g_byte_array_unref(ctx->request);
    if (ctx->response != NULL) g_byte_array_unref(ctx->response);
    g_free(ctx);
}

static void web_on_write(GObject *source, GAsyncResult *result, gpointer user_data) {
    WebConn *ctx = user_data;
    GError *error = NULL;
    gsize written = 0;
    g_output_stream_write_all_finish(G_OUTPUT_STREAM(source), result, &written, &error);
    if (error != NULL) g_error_free(error);
    web_conn_destroy(ctx);
}

static void web_send(WebConn *ctx, guint code, const char *reason, const char *body,
                     gboolean include_body, const char *allow_origin, gboolean preflight) {
    gsize body_len = (body != NULL) ? strlen(body) : 0;
    GString *head = g_string_new(NULL);
    g_string_append_printf(head, "HTTP/1.1 %u %s\r\n", code, reason);
    if (code != 204) {
        g_string_append(head, "Content-Type: application/json; charset=utf-8\r\n");
        g_string_append_printf(head, "Content-Length: %" G_GSIZE_FORMAT "\r\n", body_len);
    }
    g_string_append(head, "Cache-Control: no-store\r\n");
    g_string_append(head, "X-Content-Type-Options: nosniff\r\n");
    g_string_append(head, "Connection: close\r\n");
    if (allow_origin != NULL) {
        g_string_append_printf(head, "Access-Control-Allow-Origin: %s\r\n", allow_origin);
        g_string_append(head, "Vary: Origin\r\n");
    }
    if (preflight) {
        g_string_append(head, "Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n");
        g_string_append(head, "Access-Control-Allow-Headers: Content-Type\r\n");
        g_string_append(head, "Access-Control-Max-Age: 600\r\n");
        if (allow_origin != NULL) g_string_append(head, "Access-Control-Allow-Private-Network: true\r\n");
    }
    g_string_append(head, "\r\n");

    GByteArray *response = g_byte_array_sized_new(head->len + (include_body ? body_len : 0));
    g_byte_array_append(response, (const guint8 *)head->str, (guint)head->len);
    if (include_body && body_len > 0) {
        g_byte_array_append(response, (const guint8 *)body, (guint)body_len);
    }
    g_string_free(head, TRUE);

    if (ctx->response != NULL) g_byte_array_unref(ctx->response);
    ctx->response = response;
    g_output_stream_write_all_async(ctx->output, response->data, response->len,
                                    G_PRIORITY_DEFAULT, NULL, web_on_write, ctx);
}

static char *web_state_body(void) {
    g_mutex_lock(&hp_web_lock);
    GString *body = g_string_new("{\"active\":");
    g_string_append(body, hp_web_active ? "true" : "false");
    g_string_append(body, ",\"sites\":");
    g_string_append(body, hp_web_sites != NULL ? hp_web_sites : "[]");
    g_string_append_c(body, '}');
    g_mutex_unlock(&hp_web_lock);
    return g_string_free(body, FALSE);
}

static void web_handle_request(WebConn *ctx) {
    gsize total = web_header_end(ctx->request->data, ctx->request->len);
    char origin[256];
    gboolean has_origin = web_header_origin(ctx->request->data, total, origin, sizeof(origin));
    const char *allow_origin = (has_origin && web_origin_allowed(origin)) ? origin : NULL;

    char *req = g_strndup((const char *)ctx->request->data, total);
    char *line_end = strchr(req, '\n');
    if (line_end != NULL) *line_end = '\0';
    gsize line_len = strlen(req);
    if (line_len > 0 && req[line_len - 1] == '\r') req[line_len - 1] = '\0';

    char *sp1 = strchr(req, ' ');
    if (sp1 == NULL || sp1 == req) {
        web_send(ctx, 400, "Bad Request", "{\"error\":\"bad request\"}", TRUE, NULL, FALSE);
        g_free(req);
        return;
    }
    *sp1 = '\0';
    const char *method = req;
    char *target = sp1 + 1;
    while (*target == ' ') target++;
    char *sp2 = strchr(target, ' ');
    if (sp2 != NULL) *sp2 = '\0';
    char *query = strchr(target, '?');
    if (query != NULL) *query = '\0';

    if (strcmp(method, "OPTIONS") == 0) {
        if (allow_origin != NULL) {
            web_send(ctx, 204, "No Content", NULL, FALSE, allow_origin, TRUE);
        } else {
            web_send(ctx, 403, "Forbidden", "{\"error\":\"forbidden\"}", TRUE, NULL, TRUE);
        }
    } else if (strcmp(method, "GET") == 0 || strcmp(method, "HEAD") == 0) {
        gboolean include_body = strcmp(method, "GET") == 0;
        if (strcmp(target, "/state") == 0 || strcmp(target, "/state/extension") == 0) {
            if (include_body && (allow_origin || !strcmp(target, "/state/extension"))) last_poll=g_get_monotonic_time();
            char *body = web_state_body();
            web_send(ctx, 200, "OK", body, include_body, allow_origin, FALSE);
            g_free(body);
        } else if (strcmp(target, "/health") == 0) {
            web_send(ctx, 200, "OK", "{\"ok\":true}", include_body, allow_origin, FALSE);
        } else {
            web_send(ctx, 404, "Not Found", "{\"error\":\"not found\"}", include_body, allow_origin, FALSE);
        }
    } else if (strcmp(target, "/state") == 0 || strcmp(target, "/health") == 0) {
        web_send(ctx, 405, "Method Not Allowed", "{\"error\":\"method not allowed\"}", TRUE, allow_origin, FALSE);
    } else {
        web_send(ctx, 404, "Not Found", "{\"error\":\"not found\"}", TRUE, allow_origin, FALSE);
    }
    g_free(req);
}

static void web_on_read(GObject *source, GAsyncResult *result, gpointer user_data) {
    WebConn *ctx = user_data;
    GError *error = NULL;
    gssize n = g_input_stream_read_finish(G_INPUT_STREAM(source), result, &error);
    if (n <= 0) {
        if (error != NULL) g_error_free(error);
        web_conn_destroy(ctx);
        return;
    }
    g_byte_array_append(ctx->request, ctx->chunk, (guint)n);

    if (web_header_end(ctx->request->data, ctx->request->len) == 0) {
        if (ctx->request->len >= HP_WEB_MAX_HEADER) {
            web_send(ctx, 431, "Request Header Fields Too Large",
                     "{\"error\":\"headers too large\"}", TRUE, NULL, FALSE);
            return;
        }
        g_input_stream_read_async(ctx->input, ctx->chunk, sizeof(ctx->chunk),
                                  G_PRIORITY_DEFAULT, NULL, web_on_read, ctx);
        return;
    }
    web_handle_request(ctx);
}

static gboolean web_on_incoming(GSocketService *service, GSocketConnection *connection,
                                GObject *source_object, gpointer user_data) {
    (void)service;
    (void)source_object;
    (void)user_data;

    WebConn *ctx = g_new0(WebConn, 1);
    ctx->conn = g_object_ref(connection);
    ctx->input = g_io_stream_get_input_stream(G_IO_STREAM(ctx->conn));
    ctx->output = g_io_stream_get_output_stream(G_IO_STREAM(ctx->conn));
    ctx->request = g_byte_array_new();
    g_socket_set_blocking(g_socket_connection_get_socket(ctx->conn), FALSE);
    g_input_stream_read_async(ctx->input, ctx->chunk, sizeof(ctx->chunk),
                              G_PRIORITY_DEFAULT, NULL, web_on_read, ctx);
    return TRUE;
}

/* ---------- Service lifecycle ---------- */

static guint16 web_port(void) {
    const char *env = g_getenv("HEMOPAWS_GUARD_PORT");
    if (env != NULL && *env != '\0') {
        char *end = NULL;
        long value = strtol(env, &end, 10);
        if (end != NULL && *end == '\0' && value > 0 && value <= 65535) return (guint16)value;
    }
    return HP_WEB_DEFAULT_PORT;
}

static void web_ensure_service(void) {
    if (hp_web_service != NULL) return;

    GSocketService *service = g_socket_service_new();
    g_socket_listener_set_backlog(G_SOCKET_LISTENER(service), 16);
    GInetAddress *loopback = g_inet_address_new_from_string("127.0.0.1");
    GSocketAddress *address = g_inet_socket_address_new(loopback, web_port());
    GError *error = NULL;
    GSocketAddress *effective = NULL;
    gboolean added = g_socket_listener_add_address(
        G_SOCKET_LISTENER(service), address, G_SOCKET_TYPE_STREAM,
        G_SOCKET_PROTOCOL_TCP, NULL, &effective, &error);
    if (effective != NULL) g_object_unref(effective);
    g_object_unref(address);
    g_object_unref(loopback);

    if (!added) {
        g_warning("HemoPaws guard: cannot listen on 127.0.0.1:%u: %s",
                  (unsigned)web_port(), error != NULL ? error->message : "unknown error");
        if (error != NULL) g_error_free(error);
        g_object_unref(service);
        return;
    }

    g_signal_connect(service, "incoming", G_CALLBACK(web_on_incoming), NULL);
    g_socket_service_start(service);
    hp_web_service = service;
}

/* ---------- Public API ---------- */

void hp_web(int active, const char *rules) {
    char *sites = web_build_sites(rules);
    g_mutex_lock(&hp_web_lock);
    hp_web_active = active != 0;
    g_free(hp_web_sites);
    hp_web_sites = sites;
    g_mutex_unlock(&hp_web_lock);

    web_ensure_service();
}

void hp_web_stop(void) {
    g_mutex_lock(&hp_web_lock);
    hp_web_active = FALSE;
    g_free(hp_web_sites);
    hp_web_sites = NULL;
    g_mutex_unlock(&hp_web_lock);

    GSocketService *service = hp_web_service;
    hp_web_service = NULL;
    if (service != NULL) {
        g_socket_service_stop(service);
        g_object_unref(service);
    }
}

int hp_connection(void){
 if(!hp_web_service)return -1;
 if(!hp_web_sites||!strcmp(hp_web_sites,"[]"))return -2;
 return last_poll&&g_get_monotonic_time()-last_poll<5000000;
}
