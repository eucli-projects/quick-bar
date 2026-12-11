/**
 * @file
 * @brief Pure C ABI for the native Windows text-selection engine.
 *
 * All strings are UTF-8. Event strings are borrowed and valid only for the
 * duration of the callback; selection query strings are owned by the caller
 * and must be released with qb_sel_selection_info_clear(). Error strings are
 * owned by the caller and must be released with qb_sel_string_free().
 */
#ifndef QB_SELECTION_FFI_H
#define QB_SELECTION_FFI_H

#include <stdint.h>

#ifdef __cplusplus
extern "C"
{
#endif

typedef struct QbSelectionEngine QbSelectionEngine;

/** Borrowed array of UTF-8 program names. */
typedef struct QbSelectionStringList
{
    const char *const *items;
    uint32_t count;
} QbSelectionStringList;

/** Start-time configuration (mirrors SelectionConfig). */
typedef struct QbSelectionConfig
{
    int32_t passive_mode;
    int32_t enable_clipboard;
    int32_t debug;
    QbSelectionStringList global_exclude_list;
    QbSelectionStringList exclude_clipboard_cursor_detect;
    QbSelectionStringList include_clipboard_delay_read;
} QbSelectionConfig;

/** Event kinds delivered to the Rust callback. */
typedef enum QbSelectionEventKind
{
    QB_SELECTION_EVENT_SELECTION = 0,
    QB_SELECTION_EVENT_SELECTION_MISSED = 1,
    QB_SELECTION_EVENT_MOUSE_DOWN = 2,
    QB_SELECTION_EVENT_MOUSE_WHEEL = 3,
    QB_SELECTION_EVENT_KEY_DOWN = 4,
    QB_SELECTION_EVENT_STATUS = 5,
    QB_SELECTION_EVENT_ERROR = 6
} QbSelectionEventKind;

typedef struct QbSelectionPoint
{
    int32_t x;
    int32_t y;
} QbSelectionPoint;

/** Value-only event crossing the C ABI boundary. */
typedef struct QbSelectionEvent
{
    int32_t kind;

    /* Selection / SelectionMissed. Borrowed UTF-8 strings. */
    const char *text;
    const char *program_name;
    QbSelectionPoint start_top;
    QbSelectionPoint start_bottom;
    QbSelectionPoint end_top;
    QbSelectionPoint end_bottom;
    QbSelectionPoint mouse_pos_start;
    QbSelectionPoint mouse_pos_end;
    int32_t method;
    int32_t pos_level;

    /* SelectionMissed reason. Borrowed UTF-8 string. */
    const char *reason;

    /* MouseDown coordinates. */
    int32_t x;
    int32_t y;

    /* KeyDown payload. */
    int32_t vk_code;
    int32_t sys;

    /* Status / Error message. Borrowed UTF-8 string. */
    const char *message;
} QbSelectionEvent;

/** Event callback. Runs on the native dispatcher thread. */
typedef void (*QbSelectionEventCallback)(const QbSelectionEvent *event, void *user_data);

/** Owned selection result returned by qb_sel_engine_get_current_selection(). */
typedef struct QbSelectionInfo
{
    char *text;
    char *program_name;
    QbSelectionPoint start_top;
    QbSelectionPoint start_bottom;
    QbSelectionPoint end_top;
    QbSelectionPoint end_bottom;
    QbSelectionPoint mouse_pos_start;
    QbSelectionPoint mouse_pos_end;
    int32_t method;
    int32_t pos_level;
} QbSelectionInfo;

/** Create an engine handle. Returns NULL on allocation failure. */
QbSelectionEngine *qb_sel_engine_create(void);

/** Stop and destroy an engine handle. Safe with NULL. */
void qb_sel_engine_destroy(QbSelectionEngine *engine);

/**
 * @brief Start hooks, dispatcher, MTA worker, and sync query service.
 * @return 1 on success, 0 on failure with *error_message allocated.
 */
int32_t qb_sel_engine_start(QbSelectionEngine *engine, const QbSelectionConfig *config,
                            QbSelectionEventCallback callback, void *user_data, char **error_message);

/** Stop all threads. Idempotent. */
void qb_sel_engine_stop(QbSelectionEngine *engine);

/**
 * @brief Synchronously query the selection under the cursor.
 * @return 1 when found (out_info filled), 0 when no selection, -1 on error.
 */
int32_t qb_sel_engine_get_current_selection(QbSelectionEngine *engine, QbSelectionInfo *out_info,
                                            char **error_message);

/** @brief Request a safe hook reinstallation. @return 1 on success, 0 on failure. */
int32_t qb_sel_engine_reinstall_hooks(QbSelectionEngine *engine, char **error_message);

/** Free an owned UTF-8 string returned by this API. Safe with NULL. */
void qb_sel_string_free(char *value);

/**
 * @brief Read the current cursor position in physical screen coordinates.
 * @return 1 on success, 0 when the cursor position is unavailable.
 */
int32_t qb_sel_current_cursor_pos(int32_t *x, int32_t *y);

/** Free strings inside a selection info struct and zero it. Safe with NULL. */
void qb_sel_selection_info_clear(QbSelectionInfo *info);

/**
 * @brief Test helper: verify the ClipboardPeek named event is set by the guard
 * and reset when it leaves scope. Touches no real clipboard data.
 * @return 1 when the round trip succeeded, 0 otherwise.
 */
int32_t qb_sel_test_peek_event_roundtrip(void);

/**
 * @brief Test helper: UTF-16 name of the ClipboardPeek named event so tests
 * can verify it matches the clipboard-history listener's expectation.
 */
const uint16_t *qb_sel_test_clipboard_peek_event_name(void);

/**
 * @brief Test helper: Quick Bar native toolbar window class name (UTF-16).
 * @warning Must match `WINDOW_CLASS_NAME` in native-toolbar/src/window.rs.
 */
const uint16_t *qb_sel_test_self_toolbar_class_name(void);

/** @brief Test helper: class-name filter used to skip self-triggered retrieval. */
int32_t qb_sel_test_is_self_toolbar_class(const uint16_t *class_name);

/**
 * @brief Test helper: hidden hook window handle of a running engine, or 0.
 */
intptr_t qb_sel_test_engine_hook_window(QbSelectionEngine *engine);

/**
 * @brief Test helper: post a message to the hidden hook window (for example
 * WM_POWERBROADCAST or WM_WTSSESSION_CHANGE). @return 1 on success.
 */
int32_t qb_sel_test_engine_post_hook_message(QbSelectionEngine *engine, uint32_t message,
                                             uintptr_t wparam, intptr_t lparam);

/**
 * @brief Test helper: create an off-screen, fully transparent top-level window
 * with a child Win32 EDIT control.
 * @return The EDIT control HWND, or 0 on failure. Destroy with
 * qb_sel_test_destroy_invisible_edit_window().
 */
intptr_t qb_sel_test_create_invisible_edit_window(void);

/** @brief Test helper: destroy the host window created above. @return 1 on success. */
int32_t qb_sel_test_destroy_invisible_edit_window(intptr_t edit_hwnd);

/** @brief Test helper: set the EDIT control text (UTF-16). @return 1 on success. */
int32_t qb_sel_test_set_edit_text(intptr_t edit_hwnd, const uint16_t *text);

/**
 * @brief Test helper: select the half-open UTF-16 range [start, end) in the
 * EDIT control through EM_SETSEL. @return 1 on success.
 */
int32_t qb_sel_test_set_edit_selection(intptr_t edit_hwnd, uint32_t start, uint32_t end);

/**
 * @brief Test helper: read a real window's selection with the production
 * SelectionEngine pipeline and clipboard fallback disabled, inside a temporary
 * MTA COM apartment.
 * @return 1 when text was found (out_info filled), 0 when not found, -1 on error.
 */
int32_t qb_sel_test_read_window_selection(intptr_t hwnd, QbSelectionInfo *out_info,
                                          char **error_message);

#ifdef __cplusplus
}
#endif

#endif /* QB_SELECTION_FFI_H */
