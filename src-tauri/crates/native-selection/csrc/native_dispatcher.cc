/**
 * @file
 * @brief Gesture dispatcher thread and selection-gesture classification.
 */
#define WIN32_LEAN_AND_MEAN 1

#include "native_dispatcher.h"

#include <cmath>
#include <utility>

#include "lib/utils.h"

namespace
{
// Mouse & keyboard hook queue capacities (upstream selection_hook.cc).
constexpr int kDefaultMouseEventQueueSize = 512;
constexpr int kDefaultKeyboardEventQueueSize = 128;
constexpr size_t kDispatcherQueueLimit = 1024;

// Mouse interaction constants.
constexpr int kMinDragDistance = 8;
constexpr DWORD kMaxDragTimeMs = 8000;
constexpr int kDoubleClickMaxDistance = 3;

void PushDispatch(const std::shared_ptr<DispatcherState> &state, DispatchItem item)
{
    if (!state)
        return;
    {
        std::lock_guard<std::mutex> lock(state->mutex);
        if (item.kind == DispatchItem::Kind::Mouse)
        {
            if (state->mouseQueued >= kDefaultMouseEventQueueSize)
                return;
            ++state->mouseQueued;
        }
        else if (item.kind == DispatchItem::Kind::Keyboard)
        {
            if (state->keyboardQueued >= kDefaultKeyboardEventQueueSize)
                return;
            ++state->keyboardQueued;
        }
        else if (state->queue.size() >= kDispatcherQueueLimit)
        {
            return;
        }
        state->queue.push_back(std::move(item));
    }
    state->cv.notify_one();
}

void EmitEvent(const DispatcherState &state, const NativeEvent &event)
{
    if (!state.callback)
        return;
    try
    {
        state.callback(event);
    }
    catch (...)
    {
        // The Rust trampoline already catches panics; never let an exception
        // escape the dispatcher thread.
    }
}

NativeEvent MakeStatusEvent(const std::string &message)
{
    NativeEvent event;
    event.kind = NativeEventKind::Status;
    event.message = message;
    return event;
}

NativeEvent MakeErrorEvent(const std::string &message)
{
    NativeEvent event;
    event.kind = NativeEventKind::Error;
    event.message = message;
    return event;
}

void EnqueueAutomaticSelection(DispatcherState &state, HWND hwnd, SelectionDetectType detectionType)
{
    if (!hwnd || !state.worker)
        return;
    // Defense in depth: Quick Bar's own native toolbar is never a selection
    // source, even if it somehow became the foreground window.
    if (IsQuickBarToolbarWindow(hwnd))
        return;

    // Preserve the original one-retrieval-at-a-time behavior. New low-level
    // hook events remain suppressed while this gate is set.
    bool expected = false;
    if (!state.gates->autoRetrievalInFlight.compare_exchange_strong(expected, true, std::memory_order_acq_rel))
        return;

    SelectionRequest request;
    request.sequence = ++state.selectionSequence;
    request.generation = state.generation.load(std::memory_order_acquire);
    request.retrievalHwnd = hwnd;
    request.detectionType = detectionType;
    request.mouseDownPos = state.lastMouseDownPos;
    request.mouseUpPos = state.lastMouseUpPos;
    request.previousMouseUpPos = state.lastLastMouseUpPos;
    request.config = BuildConfigSnapshot(state, false);
    const ClipboardSequenceSnapshot clipboardSequence = state.clipboardSequenceState->Load();
    request.config.clipboardSequence = clipboardSequence.value;
    request.clipboardSequenceState = state.clipboardSequenceState;
    request.clipboardSequenceRevision = clipboardSequence.revision;

    if (!state.worker->Enqueue(std::move(request)))
        state.gates->autoRetrievalInFlight.store(false, std::memory_order_release);
}

void ProcessMouseEvent(DispatcherState &state, const MouseEventContext &event)
{
    if (!ShouldProcessSelectionWork())
        return;

    const POINT currentPos = {event.ptX, event.ptY};
    const DWORD eventTime = event.timestampMs;

    auto emitAction = [&state, &currentPos](NativeEventKind kind)
    {
        NativeEvent nativeEvent;
        nativeEvent.kind = kind;
        nativeEvent.x = currentPos.x;
        nativeEvent.y = currentPos.y;
        EmitEvent(state, nativeEvent);
    };

    switch (event.event)
    {
        case WM_LBUTTONDOWN:
            state.lastMouseDownTime = eventTime;
            state.lastMouseDownPos = currentPos;
            state.lastWindowHandler = event.windowHandler;
            state.lastWindowRect = event.windowRect;

            if (state.options.enableClipboard)
                state.mouseDownCursor = event.cursorHandle;

            // The clipboard sequence at gesture start lets the fallback detect
            // that the application already copied the selection.
            state.clipboardSequenceState->Store(event.clipboardSequence);
            emitAction(NativeEventKind::MouseDown);
            break;

        case WM_RBUTTONDOWN:
        case WM_MBUTTONDOWN:
        case WM_XBUTTONDOWN:
            emitAction(NativeEventKind::MouseDown);
            break;

        case WM_LBUTTONUP:
        {
            bool shouldDetectSelection = false;
            SelectionDetectType detectionType = SelectionDetectType::None;

            if (!state.options.passiveMode)
            {
                const int dx = currentPos.x - state.lastMouseDownPos.x;
                const int dy = currentPos.y - state.lastMouseDownPos.y;
                const double distance = sqrt(static_cast<double>(dx) * dx + static_cast<double>(dy) * dy);

                const bool isCurrentValidClick = (eventTime - state.lastMouseDownTime) <= state.doubleClickTimeMs;

                if ((eventTime - state.lastMouseDownTime) > kMaxDragTimeMs)
                {
                    shouldDetectSelection = false;
                }
                else if (distance >= kMinDragDistance)
                {
                    if (event.windowHandler && event.windowHandler == state.lastWindowHandler)
                    {
                        if (!HasWindowMoved(event.windowRect, state.lastWindowRect))
                        {
                            shouldDetectSelection = true;
                            detectionType = SelectionDetectType::Drag;
                        }
                    }
                }
                else if (state.isLastValidClick && isCurrentValidClick && distance <= kDoubleClickMaxDistance)
                {
                    const int doubleDx = currentPos.x - state.lastMouseUpPos.x;
                    const int doubleDy = currentPos.y - state.lastMouseUpPos.y;
                    const double doubleDistance =
                        sqrt(static_cast<double>(doubleDx) * doubleDx + static_cast<double>(doubleDy) * doubleDy);

                    if (doubleDistance <= kDoubleClickMaxDistance &&
                        (state.lastMouseDownTime - state.lastMouseUpTime) <= state.doubleClickTimeMs)
                    {
                        // Guard against a maximized/restored window move between clicks.
                        if (event.windowHandler && event.windowHandler == state.lastWindowHandler)
                        {
                            if (!HasWindowMoved(event.windowRect, state.lastWindowRect))
                            {
                                shouldDetectSelection = true;
                                detectionType = SelectionDetectType::DoubleClick;
                            }
                        }
                    }
                }

                // Shift+Click is another text-selection gesture. Use the modifier
                // mask captured at event time, not the current system state.
                if (!shouldDetectSelection)
                {
                    const bool isShiftPressed = (event.modifierMask & 0x01) != 0;
                    const bool isCtrlPressed = (event.modifierMask & 0x02) != 0;
                    const bool isAltPressed = (event.modifierMask & 0x04) != 0;
                    if (isShiftPressed && !isCtrlPressed && !isAltPressed)
                    {
                        shouldDetectSelection = true;
                        detectionType = SelectionDetectType::ShiftClick;
                    }
                }

                if (shouldDetectSelection && state.options.enableClipboard)
                    state.mouseUpCursor = event.cursorHandle;

                state.isLastValidClick = isCurrentValidClick;
            }

            state.lastLastMouseUpPos = state.lastMouseUpPos;
            state.lastMouseUpTime = eventTime;
            state.lastMouseUpPos = currentPos;

            if (shouldDetectSelection)
            {
                // Clicking Quick Bar's own toolbar must never trigger automatic
                // retrieval: the 8px drag slop and double-click detector would
                // otherwise treat toolbar button presses as text gestures.
                if (IsQuickBarToolbarWindow(event.windowHandler))
                    break;
                HWND hwnd = GetForegroundWindow();
                if (hwnd)
                    EnqueueAutomaticSelection(state, hwnd, detectionType);
            }
            break;
        }

        case WM_MOUSEWHEEL:
        case WM_MOUSEHWHEEL:
            emitAction(NativeEventKind::MouseWheel);
            break;

        default:
            break;
    }
}

void ProcessKeyboardEvent(DispatcherState &state, const KeyboardEventContext &event)
{
    if (!ShouldProcessSelectionWork())
        return;
    if (event.event != WM_KEYDOWN && event.event != WM_SYSKEYDOWN)
        return;

    const bool isSysKey = (GetAsyncKeyState(VK_CONTROL) & 0x8000) || (GetAsyncKeyState(VK_MENU) & 0x8000) ||
                          (GetAsyncKeyState(VK_LWIN) & 0x8000) || (GetAsyncKeyState(VK_RWIN) & 0x8000);

    NativeEvent nativeEvent;
    nativeEvent.kind = NativeEventKind::KeyDown;
    nativeEvent.vkCode = event.vkCode;
    nativeEvent.sys = isSysKey;
    EmitEvent(state, nativeEvent);
}

void ProcessWorkerResult(DispatcherState &state, const std::unique_ptr<SelectionWorkerResult> &result)
{
    if (!result)
        return;
    if (result->generation != state.generation.load(std::memory_order_acquire))
        return;

    if (!result->found || IsTrimmedEmpty(result->selection.text))
    {
        NativeEvent missed;
        missed.kind = NativeEventKind::SelectionMissed;
        missed.selection = result->selection;
        missed.reason = result->found ? "empty-selection" : "not-found";
        EmitEvent(state, missed);
        return;
    }

    NativeEvent selection;
    selection.kind = NativeEventKind::Selection;
    selection.selection = result->selection;
    EmitEvent(state, selection);
}
}  // namespace

void PushStatus(const std::shared_ptr<DispatcherState> &state, const char *message)
{
    DispatchItem item;
    item.kind = DispatchItem::Kind::Status;
    item.message = message;
    PushDispatch(state, std::move(item));
}

void PushError(const std::shared_ptr<DispatcherState> &state, std::string message)
{
    DispatchItem item;
    item.kind = DispatchItem::Kind::Error;
    item.message = std::move(message);
    PushDispatch(state, std::move(item));
}

void PushMouse(const std::shared_ptr<DispatcherState> &state, const MouseEventContext &event)
{
    DispatchItem item;
    item.kind = DispatchItem::Kind::Mouse;
    item.mouse = event;
    PushDispatch(state, std::move(item));
}

void PushKeyboard(const std::shared_ptr<DispatcherState> &state, const KeyboardEventContext &event)
{
    DispatchItem item;
    item.kind = DispatchItem::Kind::Keyboard;
    item.keyboard = event;
    PushDispatch(state, std::move(item));
}

void PushWorkerResult(const std::shared_ptr<DispatcherState> &state, std::unique_ptr<SelectionWorkerResult> result)
{
    DispatchItem item;
    item.kind = DispatchItem::Kind::WorkerResult;
    item.result = std::move(result);
    PushDispatch(state, std::move(item));
}

void PushStop(const std::shared_ptr<DispatcherState> &state)
{
    DispatchItem item;
    item.kind = DispatchItem::Kind::Stop;
    PushDispatch(state, std::move(item));
}

SelectionConfigSnapshot BuildConfigSnapshot(const DispatcherState &state, bool triggeredByUser)
{
    SelectionConfigSnapshot config;
    config.clipboardEnabled = state.options.enableClipboard;
    config.triggeredByUser = triggeredByUser;
    // The Quick Bar contract only exposes the global exclude list; clipboard
    // filtering keeps the upstream default (all non-excluded programs).
    config.clipboardFilterMode = FilterMode::Default;
    config.clipboardFilterList.clear();
    config.globalFilterMode = FilterMode::ExcludeList;
    config.globalFilterList = state.options.globalExcludeList;
    config.excludeClipboardCursorDetect = state.options.excludeClipboardCursorDetect;
    config.includeClipboardDelayRead = state.options.includeClipboardDelayRead;
    config.mouseDownCursor = state.mouseDownCursor;
    config.mouseUpCursor = state.mouseUpCursor;
    config.clipboardSequence = state.clipboardSequenceState->Load().value;
    return config;
}

void DispatcherThreadMain(std::shared_ptr<DispatcherState> state)
{
    while (true)
    {
        DispatchItem item;
        {
            std::unique_lock<std::mutex> lock(state->mutex);
            state->cv.wait(lock, [&state] { return !state->queue.empty(); });
            item = std::move(state->queue.front());
            state->queue.pop_front();
            if (item.kind == DispatchItem::Kind::Mouse && state->mouseQueued > 0)
                --state->mouseQueued;
            else if (item.kind == DispatchItem::Kind::Keyboard && state->keyboardQueued > 0)
                --state->keyboardQueued;
        }

        switch (item.kind)
        {
            case DispatchItem::Kind::Stop:
                return;
            case DispatchItem::Kind::Mouse:
                ProcessMouseEvent(*state, item.mouse);
                break;
            case DispatchItem::Kind::Keyboard:
                ProcessKeyboardEvent(*state, item.keyboard);
                break;
            case DispatchItem::Kind::WorkerResult:
                ProcessWorkerResult(*state, item.result);
                break;
            case DispatchItem::Kind::Status:
                EmitEvent(*state, MakeStatusEvent(item.message));
                break;
            case DispatchItem::Kind::Error:
                EmitEvent(*state, MakeErrorEvent(item.message));
                break;
        }
    }
}
