/**
 * @file
 * @brief Gesture dispatcher queue, state, and event emission bridge.
 */
#pragma once

#include <windows.h>

#include <atomic>
#include <condition_variable>
#include <deque>
#include <memory>
#include <mutex>
#include <string>

#include "native_host.h"
#include "native_worker.h"

/** Event-time mouse snapshot produced by the hook thread. */
struct MouseEventContext
{
    WPARAM event = 0;
    LONG ptX = 0;
    LONG ptY = 0;
    DWORD mouseData = 0;
    DWORD timestampMs = 0;
    DWORD buttonMask = 0;
    DWORD modifierMask = 0;
    HCURSOR cursorHandle = NULL;
    HWND windowHandler = NULL;
    RECT windowRect = {0, 0, 0, 0};
    DWORD clipboardSequence = 0;
};

/** Event-time keyboard snapshot produced by the hook thread. */
struct KeyboardEventContext
{
    WPARAM event = 0;
    DWORD vkCode = 0;
    DWORD scanCode = 0;
    DWORD flags = 0;
};

struct DispatchItem
{
    enum class Kind
    {
        Mouse,
        Keyboard,
        WorkerResult,
        Status,
        Error,
        Stop
    };

    Kind kind = Kind::Stop;
    MouseEventContext mouse;
    KeyboardEventContext keyboard;
    std::unique_ptr<SelectionWorkerResult> result;
    std::string message;
};

/** Queue + gesture state owned by the dispatcher thread. */
struct DispatcherState
{
    std::mutex mutex;
    std::condition_variable cv;
    std::deque<DispatchItem> queue;
    size_t mouseQueued = 0;
    size_t keyboardQueued = 0;

    NativeSelectionOptions options;
    NativeEventCallback callback;
    std::shared_ptr<RetrievalGates> gates;
    std::shared_ptr<ClipboardSequenceState> clipboardSequenceState;
    NativeSelectionWorker *worker = nullptr;
    std::atomic<uint64_t> generation{0};
    uint64_t selectionSequence = 0;
    DWORD doubleClickTimeMs = 500;

    // Gesture tracking. Instance state so a stop()/start() cycle never inherits
    // the previous session's click history.
    POINT lastLastMouseUpPos = {0, 0};
    POINT lastMouseUpPos = {0, 0};
    DWORD lastMouseUpTime = 0;
    POINT lastMouseDownPos = {0, 0};
    DWORD lastMouseDownTime = 0;
    bool isLastValidClick = false;
    HWND lastWindowHandler = nullptr;
    RECT lastWindowRect = {0, 0, 0, 0};
    HCURSOR mouseDownCursor = NULL;
    HCURSOR mouseUpCursor = NULL;
};

void PushStatus(const std::shared_ptr<DispatcherState> &state, const char *message);
void PushError(const std::shared_ptr<DispatcherState> &state, std::string message);
void PushMouse(const std::shared_ptr<DispatcherState> &state, const MouseEventContext &event);
void PushKeyboard(const std::shared_ptr<DispatcherState> &state, const KeyboardEventContext &event);
void PushWorkerResult(const std::shared_ptr<DispatcherState> &state, std::unique_ptr<SelectionWorkerResult> result);
void PushStop(const std::shared_ptr<DispatcherState> &state);

SelectionConfigSnapshot BuildConfigSnapshot(const DispatcherState &state, bool triggeredByUser);
void DispatcherThreadMain(std::shared_ptr<DispatcherState> state);
