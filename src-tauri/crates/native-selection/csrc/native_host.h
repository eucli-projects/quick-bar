/**
 * @file
 * @brief Windows hook host, gesture dispatcher, and event bridge (N-API removed).
 *
 * Derived from selection-hook v2.1.2 src/windows/selection_hook.cc
 * (Copyright (c) 2025 0xfullex, MIT License). The Node.js ObjectWrap/TSFN
 * layers are replaced by a native callback and dedicated dispatcher thread.
 *
 * Thread model:
 * - Hook thread: hidden top-level window, WH_MOUSE_LL / WH_KEYBOARD_LL,
 *   power/session notifications, watchdog and safe hook reinstallation. Hook
 *   callbacks only snapshot event-time state and push into a queue.
 * - Dispatcher thread: gesture recognition and Rust callback delivery.
 * - MTA worker (native_worker.*): automatic UIA/MSAA/clipboard retrieval.
 * - Sync query service: dedicated MTA COM thread for get_current_selection().
 */
#pragma once

#include <functional>
#include <memory>
#include <string>
#include <vector>

#include "core/types.h"

/** Kind of event delivered to the Rust host. */
enum class NativeEventKind
{
    Selection,
    SelectionMissed,
    MouseDown,
    MouseWheel,
    KeyDown,
    Status,
    Error
};

/** Value-only event crossing the C++/Rust boundary. */
struct NativeEvent
{
    NativeEventKind kind = NativeEventKind::Status;

    /** Populated for Selection and SelectionMissed. */
    TextSelectionInfo selection;
    /** Missed-selection reason ("empty-selection" or "not-found"). */
    std::string reason;
    /** Status text or error message. */
    std::string message;

    LONG x = 0;
    LONG y = 0;
    DWORD vkCode = 0;
    bool sys = false;
};

using NativeEventCallback = std::function<void(const NativeEvent &event)>;

/**
 * Window class of Quick Bar's own native toolbar.
 *
 * @warning Must stay byte-for-byte identical to `WINDOW_CLASS_NAME` in
 * `native-toolbar/src/window.rs`; automatic retrieval is suppressed for this
 * class so clicking the toolbar can never select its own pixels.
 */
inline constexpr wchar_t kQuickBarToolbarWindowClassName[] = L"NativeToolbarWindow";

/** @return true when `className` is Quick Bar's own native toolbar class. */
bool IsQuickBarToolbarWindowClass(const wchar_t *className);

/** @return true when `hwnd` belongs to Quick Bar's own native toolbar class. */
bool IsQuickBarToolbarWindow(HWND hwnd);

/** Immutable configuration captured when the host starts. */
struct NativeSelectionOptions
{
    bool passiveMode = false;
    bool enableClipboard = true;
    bool debug = false;
    /** Lowercased UTF-8 executable names excluded from all retrieval. */
    std::vector<std::string> globalExcludeList;
    /** Lowercased UTF-8 executable names bypassing cursor detection. */
    std::vector<std::string> excludeClipboardCursorDetect;
    /** Lowercased UTF-8 executable names waiting before reading the clipboard. */
    std::vector<std::string> includeClipboardDelayRead;
};

/**
 * @brief Owns every native thread and emits value-only events to Rust.
 */
class NativeHost
{
  public:
    NativeHost();
    ~NativeHost();

    NativeHost(const NativeHost &) = delete;
    NativeHost &operator=(const NativeHost &) = delete;

    /**
     * @brief Start the hook thread, dispatcher, MTA worker and sync service.
     * @return true after hooks are installed and the worker is COM-ready.
     */
    bool Start(const NativeSelectionOptions &options, NativeEventCallback callback, std::string &error);

    /** @brief Stop all threads. Idempotent; no callback fires after it returns. */
    void Stop();

    /**
     * @brief Synchronously query the selection under the cursor.
     * @return true when non-empty text was retrieved.
     */
    bool GetCurrentSelection(TextSelectionInfo &selectionInfo, std::string &error);

    /** @brief Ask the hook thread to atomically reinstall both low-level hooks. */
    bool ReinstallHooks(std::string &error);

    /** @brief Test helper: hidden hook window handle, or NULL when stopped. */
    HWND GetHookWindowForTest() const;

    /** @brief Test helper: post a message to the hidden hook window. */
    bool PostHookWindowMessageForTest(UINT message, WPARAM wParam, LPARAM lParam);

  private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};
