/**
 * @file
 * @brief Windows hook host, gesture dispatcher, and event bridge.
 *
 * Derived from selection-hook v2.1.2 src/windows/selection_hook.cc
 * (Copyright (c) 2025 0xfullex, MIT License). N-API objects are replaced by a
 * native callback; hook callbacks stay minimal and hand event-time snapshots
 * to an independent dispatcher thread.
 */
#define WIN32_LEAN_AND_MEAN 1

#include "native_host.h"

#include <UIAutomation.h>
#include <windows.h>
#include <wtsapi32.h>

#include <algorithm>
#include <atomic>
#include <cctype>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdio>
#include <cwchar>
#include <deque>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include "core/engine.h"
#include "core/types.h"
#include "lib/utils.h"
#include "native_worker.h"

bool IsQuickBarToolbarWindowClass(const wchar_t *className)
{
    return className && wcscmp(className, kQuickBarToolbarWindowClassName) == 0;
}

bool IsQuickBarToolbarWindow(HWND hwnd)
{
    if (!hwnd || !IsWindow(hwnd))
        return false;
    wchar_t className[64] = {0};
    const int length =
        GetClassNameW(hwnd, className, static_cast<int>(sizeof(className) / sizeof(className[0])));
    return length > 0 && IsQuickBarToolbarWindowClass(className);
}

namespace
{
// Mouse & keyboard hook constants (upstream selection_hook.cc).
constexpr int kDefaultMouseEventQueueSize = 512;
constexpr int kDefaultKeyboardEventQueueSize = 128;
constexpr size_t kDispatcherQueueLimit = 1024;

// Mouse interaction constants.
constexpr int kMinDragDistance = 8;
constexpr DWORD kMaxDragTimeMs = 8000;
constexpr int kDoubleClickMaxDistance = 3;

// Hidden hook window messages and watchdog cadence.
constexpr UINT kWmAppReinstallHooks = WM_APP + 101;
constexpr UINT kWmAppStop = WM_APP + 102;
constexpr UINT_PTR kWatchdogTimerId = 1;
constexpr UINT kWatchdogIntervalMs = 30000;
constexpr ULONGLONG kWatchdogIdleThresholdMs = 30000;

constexpr wchar_t kHookWindowClassName[] = L"QuickBarNativeSelectionHookWindow";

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

struct DispatcherState;
struct HookThreadState;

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

/** Thread-local state of the hidden hook window thread. */
struct HookThreadState
{
    HWND hwnd = nullptr;
    HHOOK mouseHook = nullptr;
    HHOOK keyboardHook = nullptr;
    HANDLE readyEvent = NULL;
    HANDLE stopEvent = NULL;
    DWORD installError = 0;
    bool sessionNotificationRegistered = false;
    std::atomic<DWORD> buttonPressingFlag{0};
    std::atomic<ULONGLONG> lastHookEventTick{0};
    std::shared_ptr<DispatcherState> dispatcher;
    std::shared_ptr<RetrievalGates> gates;
};

std::atomic<HookThreadState *> g_hookThreadState{nullptr};
std::atomic<bool> g_hostActive{false};

LRESULT CALLBACK MouseHookCallback(int nCode, WPARAM wParam, LPARAM lParam);
LRESULT CALLBACK KeyboardHookCallback(int nCode, WPARAM wParam, LPARAM lParam);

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

//---------------------------------------------------------------------------
// Hook thread
//---------------------------------------------------------------------------

void ReinstallHooks(HookThreadState *state, const char *reason)
{
    if (!state || !state->dispatcher)
        return;

    // Install new hooks before releasing the old ones so input capture never
    // has a gap. A failed replacement keeps the existing hook in place.
    HHOOK newMouseHook = SetWindowsHookExW(WH_MOUSE_LL, MouseHookCallback, nullptr, 0);
    HHOOK newKeyboardHook = SetWindowsHookExW(WH_KEYBOARD_LL, KeyboardHookCallback, nullptr, 0);
    const DWORD mouseError = newMouseHook ? 0 : GetLastError();
    const DWORD keyboardError = newKeyboardHook ? 0 : GetLastError();

    HHOOK oldMouseHook = nullptr;
    HHOOK oldKeyboardHook = nullptr;
    if (newMouseHook)
    {
        oldMouseHook = state->mouseHook;
        state->mouseHook = newMouseHook;
    }
    if (newKeyboardHook)
    {
        oldKeyboardHook = state->keyboardHook;
        state->keyboardHook = newKeyboardHook;
    }
    if (oldMouseHook)
        UnhookWindowsHookEx(oldMouseHook);
    if (oldKeyboardHook)
        UnhookWindowsHookEx(oldKeyboardHook);

    if (newMouseHook && newKeyboardHook)
    {
        fprintf(stderr, "[native-selection] hooks reinstalled (%s)\n", reason);
        PushStatus(state->dispatcher, "hooks-reinstalled");
    }
    else
    {
        char message[256] = {0};
        snprintf(message, sizeof(message),
                 "hook reinstall incomplete (%s): mouse-error=%lu keyboard-error=%lu", reason,
                 static_cast<unsigned long>(mouseError), static_cast<unsigned long>(keyboardError));
        fprintf(stderr, "[native-selection] %s\n", message);
        PushError(state->dispatcher, message);
    }
}

void WatchdogTick(HookThreadState *state)
{
    if (!state || !state->gates)
        return;
    const ULONGLONG lastEvent = state->lastHookEventTick.load(std::memory_order_acquire);
    if (lastEvent != 0 && GetTickCount64() - lastEvent < kWatchdogIdleThresholdMs)
        return;
    // Never reinstall in the middle of a retrieval: synthesized input during a
    // hook swap could be observed twice or lost.
    if (state->gates->IsAnyRetrievalInFlight())
        return;
    ReinstallHooks(state, "watchdog");
}

void StopHookThreadState(HookThreadState *state)
{
    if (!state)
        return;
    if (state->hwnd)
    {
        KillTimer(state->hwnd, kWatchdogTimerId);
        if (state->keyboardHook)
        {
            UnhookWindowsHookEx(state->keyboardHook);
            state->keyboardHook = nullptr;
        }
        if (state->mouseHook)
        {
            UnhookWindowsHookEx(state->mouseHook);
            state->mouseHook = nullptr;
        }
        if (state->sessionNotificationRegistered)
        {
            WTSUnRegisterSessionNotification(state->hwnd);
            state->sessionNotificationRegistered = false;
        }
        DestroyWindow(state->hwnd);
        state->hwnd = nullptr;
    }
}

LRESULT CALLBACK HookWindowProc(HWND hwnd, UINT message, WPARAM wParam, LPARAM lParam)
{
    if (message == WM_NCCREATE)
    {
        auto *createStruct = reinterpret_cast<CREATESTRUCTW *>(lParam);
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(createStruct->lpCreateParams));
        return TRUE;
    }

    auto *state = reinterpret_cast<HookThreadState *>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
    if (!state)
        return DefWindowProcW(hwnd, message, wParam, lParam);

    switch (message)
    {
        case WM_POWERBROADCAST:
            switch (wParam)
            {
                case PBT_APMRESUMEAUTOMATIC:
                case PBT_APMRESUMESUSPEND:
                case PBT_APMRESUMECRITICAL:
                    ReinstallHooks(state, "power-resume");
                    return TRUE;
                case PBT_APMSUSPEND:
                    return TRUE;
                default:
                    return TRUE;
            }

        case WM_WTSSESSION_CHANGE:
            if (wParam == WTS_SESSION_UNLOCK)
                ReinstallHooks(state, "session-unlock");
            return 0;

        case WM_TIMER:
            if (wParam == kWatchdogTimerId)
                WatchdogTick(state);
            return 0;

        case kWmAppReinstallHooks:
            ReinstallHooks(state, "manual");
            return 0;

        case kWmAppStop:
            PostQuitMessage(0);
            return 0;

        case WM_CLOSE:
        case WM_DESTROY:
            return 0;

        default:
            return DefWindowProcW(hwnd, message, wParam, lParam);
    }
}

bool RegisterHookWindowClass()
{
    static std::once_flag registerOnce;
    static bool registered = false;
    std::call_once(registerOnce,
                   []
                   {
                       WNDCLASSEXW windowClass = {};
                       windowClass.cbSize = sizeof(windowClass);
                       windowClass.lpfnWndProc = HookWindowProc;
                       windowClass.hInstance = GetModuleHandleW(nullptr);
                       windowClass.lpszClassName = kHookWindowClassName;
                       if (RegisterClassExW(&windowClass) != 0)
                       {
                           registered = true;
                           return;
                       }
                       registered = GetLastError() == ERROR_CLASS_ALREADY_EXISTS;
                   });
    return registered;
}

void HookThreadMain(std::shared_ptr<HookThreadState> state)
{
    if (RegisterHookWindowClass())
    {
        // A hidden top-level WS_POPUP window (not HWND_MESSAGE) is required:
        // Windows dispatches WM_POWERBROADCAST and WM_WTSSESSION_CHANGE only to
        // top-level windows.
        state->hwnd = CreateWindowExW(0, kHookWindowClassName, L"QuickBarSelectionHookWindow", WS_POPUP, 0, 0, 0, 0,
                                      nullptr, nullptr, GetModuleHandleW(nullptr), state.get());
    }
    if (!state->hwnd)
    {
        state->installError = GetLastError();
        SetEvent(state->readyEvent);
        return;
    }

    if (WTSRegisterSessionNotification(state->hwnd, NOTIFY_FOR_THIS_SESSION))
        state->sessionNotificationRegistered = true;

    state->mouseHook = SetWindowsHookExW(WH_MOUSE_LL, MouseHookCallback, nullptr, 0);
    if (!state->mouseHook)
        state->installError = GetLastError();
    state->keyboardHook = SetWindowsHookExW(WH_KEYBOARD_LL, KeyboardHookCallback, nullptr, 0);
    if (!state->keyboardHook)
    {
        // The mouse hook is the primary producer; a keyboard hook failure is
        // reported but does not abort startup.
        char message[160] = {0};
        snprintf(message, sizeof(message), "Failed to install WH_KEYBOARD_LL hook (error %lu)", GetLastError());
        PushError(state->dispatcher, message);
    }

    SetTimer(state->hwnd, kWatchdogTimerId, kWatchdogIntervalMs, nullptr);
    SetEvent(state->readyEvent);

    MSG msg = {};
    while (true)
    {
        HANDLE handles[1] = {state->stopEvent};
        const DWORD waitResult = MsgWaitForMultipleObjectsEx(1, handles, INFINITE, QS_ALLINPUT, MWMO_INPUTAVAILABLE);
        if (waitResult == WAIT_OBJECT_0)
            break;
        if (waitResult != WAIT_OBJECT_0 + 1)
            break;

        bool quit = false;
        while (PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE))
        {
            if (msg.message == WM_QUIT)
            {
                quit = true;
                break;
            }
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        if (quit)
            break;
    }

    StopHookThreadState(state.get());
}

void UpdateButtonPressingFlag(HookThreadState *state, WPARAM event, DWORD mouseData)
{
    switch (event)
    {
        case WM_LBUTTONDOWN:
            state->buttonPressingFlag.fetch_or(0x01u);
            break;
        case WM_LBUTTONUP:
            state->buttonPressingFlag.fetch_and(~0x01u);
            break;
        case WM_RBUTTONDOWN:
            state->buttonPressingFlag.fetch_or(0x02u);
            break;
        case WM_RBUTTONUP:
            state->buttonPressingFlag.fetch_and(~0x02u);
            break;
        case WM_MBUTTONDOWN:
            state->buttonPressingFlag.fetch_or(0x04u);
            break;
        case WM_MBUTTONUP:
            state->buttonPressingFlag.fetch_and(~0x04u);
            break;
        case WM_XBUTTONDOWN:
            state->buttonPressingFlag.fetch_or(HIWORD(mouseData) == XBUTTON1 ? 0x08u : 0x10u);
            break;
        case WM_XBUTTONUP:
            state->buttonPressingFlag.fetch_and(~(HIWORD(mouseData) == XBUTTON1 ? 0x08u : 0x10u));
            break;
        default:
            break;
    }
}

LRESULT CALLBACK MouseHookCallback(int nCode, WPARAM wParam, LPARAM lParam)
{
    HookThreadState *state = g_hookThreadState.load(std::memory_order_acquire);
    if (nCode == HC_ACTION && state)
    {
        auto *mouseInfo = reinterpret_cast<MSLLHOOKSTRUCT *>(lParam);
        state->lastHookEventTick.store(GetTickCount64(), std::memory_order_release);

        // Update the button bitmap BEFORE filtering so the state survives events
        // that a retrieval gate suppresses or that are dropped.
        UpdateButtonPressingFlag(state, wParam, mouseInfo->mouseData);

        const bool isGestureInput = wParam == WM_LBUTTONDOWN || wParam == WM_LBUTTONUP || wParam == WM_RBUTTONDOWN ||
                                    wParam == WM_MBUTTONDOWN || wParam == WM_XBUTTONDOWN || wParam == WM_MOUSEWHEEL ||
                                    wParam == WM_MOUSEHWHEEL;

        // Suppress events while automatic or synchronous retrieval is active, so
        // synthesized Ctrl+C keys cannot look like user input.
        if (isGestureInput && state->gates && !state->gates->IsAnyRetrievalInFlight())
        {
            MouseEventContext context;
            context.event = wParam;
            context.ptX = mouseInfo->pt.x;
            context.ptY = mouseInfo->pt.y;
            context.mouseData = mouseInfo->mouseData;
            context.timestampMs = mouseInfo->time;
            context.buttonMask = state->buttonPressingFlag.load(std::memory_order_relaxed);

            DWORD modifierMask = 0;
            if (GetAsyncKeyState(VK_SHIFT) & 0x8000)
                modifierMask |= 0x01;
            if (GetAsyncKeyState(VK_CONTROL) & 0x8000)
                modifierMask |= 0x02;
            if (GetAsyncKeyState(VK_MENU) & 0x8000)
                modifierMask |= 0x04;
            context.modifierMask = modifierMask;

            if (wParam == WM_LBUTTONDOWN || wParam == WM_LBUTTONUP)
            {
                CURSORINFO cursorInfo = {sizeof(CURSORINFO)};
                if (GetCursorInfo(&cursorInfo))
                    context.cursorHandle = cursorInfo.hCursor;

                context.windowHandler = WindowFromPoint(mouseInfo->pt);
                if (!context.windowHandler)
                    context.windowHandler = GetForegroundWindow();
                if (context.windowHandler && !GetWindowRect(context.windowHandler, &context.windowRect))
                {
                    context.windowHandler = NULL;
                    context.windowRect = {0, 0, 0, 0};
                }

                if (wParam == WM_LBUTTONDOWN)
                    context.clipboardSequence = GetClipboardSequenceNumber();
            }

            PushMouse(state->dispatcher, context);
        }
    }

    // Always hand the event on immediately; the callback never blocks on COM,
    // UIA, the clipboard, or user code.
    return CallNextHookEx(nullptr, nCode, wParam, lParam);
}

LRESULT CALLBACK KeyboardHookCallback(int nCode, WPARAM wParam, LPARAM lParam)
{
    HookThreadState *state = g_hookThreadState.load(std::memory_order_acquire);
    if (nCode == HC_ACTION && state)
    {
        state->lastHookEventTick.store(GetTickCount64(), std::memory_order_release);
        if (state->gates && !state->gates->IsAnyRetrievalInFlight())
        {
            auto *keyInfo = reinterpret_cast<KBDLLHOOKSTRUCT *>(lParam);
            KeyboardEventContext context;
            context.event = wParam;
            context.vkCode = keyInfo->vkCode;
            context.scanCode = keyInfo->scanCode;
            context.flags = keyInfo->flags;
            PushKeyboard(state->dispatcher, context);
        }
    }

    return CallNextHookEx(nullptr, nCode, wParam, lParam);
}

//---------------------------------------------------------------------------
// Host lifecycle helpers
//---------------------------------------------------------------------------

constexpr DWORD kHookReadyTimeoutMs = 5000;

bool StartHookThread(std::thread &thread, std::shared_ptr<HookThreadState> &target,
                     const std::shared_ptr<DispatcherState> &dispatcher,
                     const std::shared_ptr<RetrievalGates> &gates, std::string &error)
{
    auto state = std::make_shared<HookThreadState>();
    state->readyEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    state->stopEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!state->readyEvent || !state->stopEvent)
    {
        if (state->readyEvent)
            CloseHandle(state->readyEvent);
        if (state->stopEvent)
            CloseHandle(state->stopEvent);
        error = "Failed to create hook thread synchronization events";
        return false;
    }
    state->dispatcher = dispatcher;
    state->gates = gates;
    target = state;
    g_hookThreadState.store(state.get(), std::memory_order_release);

    try
    {
        thread = std::thread(HookThreadMain, state);
    }
    catch (...)
    {
        g_hookThreadState.store(nullptr, std::memory_order_release);
        CloseHandle(state->readyEvent);
        CloseHandle(state->stopEvent);
        target.reset();
        error = "Failed to create mouse keyboard hook thread";
        return false;
    }

    const DWORD waitResult = WaitForSingleObject(state->readyEvent, kHookReadyTimeoutMs);
    if (waitResult != WAIT_OBJECT_0)
    {
        error = "Timed out initializing mouse keyboard hook thread";
        SetEvent(state->stopEvent);
        if (state->hwnd)
            PostMessageW(state->hwnd, kWmAppStop, 0, 0);
        if (thread.joinable())
            thread.join();
        g_hookThreadState.store(nullptr, std::memory_order_release);
        CloseHandle(state->readyEvent);
        CloseHandle(state->stopEvent);
        target.reset();
        return false;
    }

    if (!state->mouseHook)
    {
        char message[160] = {0};
        snprintf(message, sizeof(message), "Failed to install WH_MOUSE_LL hook (error %lu)",
                 static_cast<unsigned long>(state->installError));
        error = message;
        SetEvent(state->stopEvent);
        if (state->hwnd)
            PostMessageW(state->hwnd, kWmAppStop, 0, 0);
        if (thread.joinable())
            thread.join();
        g_hookThreadState.store(nullptr, std::memory_order_release);
        CloseHandle(state->readyEvent);
        CloseHandle(state->stopEvent);
        target.reset();
        return false;
    }
    return true;
}

void StopHookThread(std::thread &thread, std::shared_ptr<HookThreadState> &target)
{
    if (target)
    {
        if (target->stopEvent)
            SetEvent(target->stopEvent);
        if (target->hwnd)
            PostMessageW(target->hwnd, kWmAppStop, 0, 0);
    }
    if (thread.joinable())
        thread.join();
    g_hookThreadState.store(nullptr, std::memory_order_release);
    if (target)
    {
        if (target->readyEvent)
            CloseHandle(target->readyEvent);
        if (target->stopEvent)
            CloseHandle(target->stopEvent);
        target->readyEvent = NULL;
        target->stopEvent = NULL;
    }
    target.reset();
}

/**
 * @brief Dedicated MTA COM thread for synchronous get_current_selection().
 *
 * Rust callers may run on any tokio worker thread, so this service owns its
 * own apartment and UIA client. A bounded wait prevents a stuck accessibility
 * provider from blocking the caller; the in-flight request keeps its own
 * shared state so a late completion remains memory-safe.
 */
class SyncSelectionService
{
  public:
    struct QueryResult
    {
        bool found = false;
        TextSelectionInfo info;
        DWORD endingClipboardSequence = 0;
    };

    SyncSelectionService() = default;
    ~SyncSelectionService() { Stop(); }

    SyncSelectionService(const SyncSelectionService &) = delete;
    SyncSelectionService &operator=(const SyncSelectionService &) = delete;

    bool Start(std::string &error)
    {
        state_ = std::make_shared<State>();
        try
        {
            thread_ = std::thread(&SyncSelectionService::ThreadMain, state_);
        }
        catch (...)
        {
            state_.reset();
            error = "Failed to create synchronous selection thread";
            return false;
        }

        std::unique_lock<std::mutex> lock(state_->mutex);
        const bool ready = state_->readyCv.wait_for(lock, std::chrono::milliseconds(5000),
                                                    [state = state_] { return state->ready; });
        const HRESULT initializationResult = state_->initializationResult;
        lock.unlock();
        if (!ready)
        {
            error = "Timed out initializing synchronous selection COM/UIA";
            Stop();
            return false;
        }
        if (FAILED(initializationResult))
        {
            error = "Failed to initialize synchronous selection COM/UIA";
            Stop();
            return false;
        }
        return true;
    }

    bool Query(const SelectionConfigSnapshot &config, HWND hwnd, QueryResult &result, std::string &error)
    {
        const std::shared_ptr<State> state = state_;
        if (!state)
        {
            error = "Synchronous selection service is not running";
            return false;
        }

        auto request = std::make_shared<Request>();
        request->config = config;
        request->hwnd = hwnd;
        {
            std::lock_guard<std::mutex> lock(state->mutex);
            if (state->stopRequested)
            {
                error = "Synchronous selection service is stopping";
                return false;
            }
            if (state->busy)
            {
                error = "A synchronous selection query is already in progress";
                return false;
            }
            state->busy = true;
            state->pending = request;
        }
        state->cv.notify_one();

        std::unique_lock<std::mutex> requestLock(request->mutex);
        const bool done = request->cv.wait_for(requestLock, std::chrono::milliseconds(2000),
                                               [&request] { return request->done; });
        if (!done)
        {
            // The thread keeps the request alive and writes its result safely.
            error = "Synchronous selection query timed out";
            return false;
        }
        result.found = request->found;
        result.info = std::move(request->info);
        result.endingClipboardSequence = request->endingClipboardSequence;
        return true;
    }

    void Stop()
    {
        std::shared_ptr<State> state = std::move(state_);
        if (!state)
            return;

        {
            std::lock_guard<std::mutex> lock(state->mutex);
            state->stopRequested = true;
            state->pending.reset();
        }
        state->cv.notify_all();

        std::unique_lock<std::mutex> lock(state->mutex);
        const bool completed = state->completionCv.wait_for(lock, std::chrono::milliseconds(2000),
                                                            [&state] { return state->completed; });
        lock.unlock();
        if (thread_.joinable())
        {
            if (completed)
                thread_.join();
            else
                // The stuck provider call keeps only shared value state alive.
                thread_.detach();
        }
    }

  private:
    struct Request
    {
        std::mutex mutex;
        std::condition_variable cv;
        bool done = false;
        bool found = false;
        SelectionConfigSnapshot config;
        HWND hwnd = nullptr;
        TextSelectionInfo info;
        DWORD endingClipboardSequence = 0;
    };

    struct State
    {
        std::mutex mutex;
        std::condition_variable cv;
        std::condition_variable readyCv;
        std::condition_variable completionCv;
        std::shared_ptr<Request> pending;
        bool ready = false;
        bool busy = false;
        bool stopRequested = false;
        bool completed = false;
        HRESULT initializationResult = E_PENDING;
    };

    static void ThreadMain(const std::shared_ptr<State> &state)
    {
        HRESULT initializationResult = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        const bool comInitialized = initializationResult == S_OK || initializationResult == S_FALSE;
        IUIAutomation *automation = nullptr;
        if (comInitialized)
        {
            initializationResult =
                CoCreateInstance(__uuidof(CUIAutomation), nullptr, CLSCTX_INPROC_SERVER, __uuidof(IUIAutomation),
                                 reinterpret_cast<void **>(&automation));
        }

        {
            std::lock_guard<std::mutex> lock(state->mutex);
            state->initializationResult = initializationResult;
            state->ready = true;
        }
        state->readyCv.notify_all();

        if (SUCCEEDED(initializationResult) && automation)
        {
            SelectionEngine engine(automation);
            while (true)
            {
                std::shared_ptr<Request> request;
                {
                    std::unique_lock<std::mutex> lock(state->mutex);
                    state->cv.wait(lock, [&state] { return state->stopRequested || state->pending != nullptr; });
                    if (state->stopRequested)
                        break;
                    request = std::move(state->pending);
                }
                if (!request)
                    continue;

                DWORD endingClipboardSequence = request->config.clipboardSequence;
                request->found =
                    engine.GetSelectedText(request->hwnd, request->info, request->config, ClipboardLockMode::TryOnly,
                                           nullptr, nullptr, &endingClipboardSequence);
                request->endingClipboardSequence = endingClipboardSequence;
                {
                    std::lock_guard<std::mutex> requestLock(request->mutex);
                    request->done = true;
                }
                request->cv.notify_all();
                {
                    std::lock_guard<std::mutex> lock(state->mutex);
                    state->busy = false;
                }
            }
            automation->Release();
        }
        else if (automation)
        {
            automation->Release();
        }

        if (comInitialized)
            CoUninitialize();

        {
            std::lock_guard<std::mutex> lock(state->mutex);
            state->completed = true;
        }
        state->completionCv.notify_all();
    }

    std::shared_ptr<State> state_;
    std::thread thread_;
};

NativeSelectionOptions NormalizeOptions(const NativeSelectionOptions &options)
{
    NativeSelectionOptions normalized = options;
    auto lowercaseAll = [](std::vector<std::string> &list)
    {
        for (auto &item : list)
        {
            std::transform(item.begin(), item.end(), item.begin(),
                           [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
        }
    };
    lowercaseAll(normalized.globalExcludeList);
    lowercaseAll(normalized.excludeClipboardCursorDetect);
    lowercaseAll(normalized.includeClipboardDelayRead);
    return normalized;
}
}  // namespace

struct NativeHost::Impl
{
    std::atomic<bool> running{false};
    std::atomic<uint64_t> generation{0};
    // True only for the host that acquired the process-wide hook slot.
    bool ownsGlobalSlot = false;
    NativeSelectionOptions options;
    NativeEventCallback callback;
    std::shared_ptr<RetrievalGates> gates;
    std::shared_ptr<ClipboardSequenceState> clipboardSequenceState;
    std::shared_ptr<DispatcherState> dispatcher;
    std::thread dispatcherThread;
    std::thread::id dispatcherThreadId;
    std::shared_ptr<HookThreadState> hookState;
    std::thread hookThread;
    std::unique_ptr<NativeSelectionWorker> worker;
    std::unique_ptr<SyncSelectionService> syncService;
};

NativeHost::NativeHost() : impl_(std::make_unique<Impl>()) {}

NativeHost::~NativeHost()
{
    Stop();
}

bool NativeHost::Start(const NativeSelectionOptions &options, NativeEventCallback callback, std::string &error)
{
    if (impl_->running.load(std::memory_order_acquire))
    {
        error = "Native selection host is already running";
        return false;
    }
    bool expectedInactive = false;
    if (!g_hostActive.compare_exchange_strong(expectedInactive, true, std::memory_order_acq_rel))
    {
        error = "Another native selection host is already running in this process";
        return false;
    }
    impl_->ownsGlobalSlot = true;

    impl_->options = NormalizeOptions(options);
    impl_->callback = std::move(callback);
    impl_->gates = std::make_shared<RetrievalGates>();
    impl_->clipboardSequenceState = std::make_shared<ClipboardSequenceState>();
    const uint64_t generation = impl_->generation.fetch_add(1, std::memory_order_acq_rel) + 1;

    EnableDpiAwareness();

    auto dispatcher = std::make_shared<DispatcherState>();
    dispatcher->options = impl_->options;
    dispatcher->callback = impl_->callback;
    dispatcher->gates = impl_->gates;
    dispatcher->clipboardSequenceState = impl_->clipboardSequenceState;
    dispatcher->doubleClickTimeMs = GetDoubleClickTime();
    dispatcher->generation.store(generation, std::memory_order_release);
    impl_->dispatcher = dispatcher;

    impl_->worker = std::make_unique<NativeSelectionWorker>();
    auto resultSink = [dispatcher](std::unique_ptr<SelectionWorkerResult> result)
    { PushWorkerResult(dispatcher, std::move(result)); };
    if (!impl_->worker->Start(generation, impl_->gates, std::move(resultSink), error))
    {
        Stop();
        return false;
    }
    dispatcher->worker = impl_->worker.get();

    try
    {
        impl_->dispatcherThread = std::thread(DispatcherThreadMain, dispatcher);
    }
    catch (...)
    {
        error = "Failed to create selection dispatcher thread";
        Stop();
        return false;
    }
    impl_->dispatcherThreadId = impl_->dispatcherThread.get_id();

    impl_->syncService = std::make_unique<SyncSelectionService>();
    if (!impl_->syncService->Start(error))
    {
        Stop();
        return false;
    }

    if (!StartHookThread(impl_->hookThread, impl_->hookState, dispatcher, impl_->gates, error))
    {
        Stop();
        return false;
    }

    impl_->running.store(true, std::memory_order_release);
    PushStatus(dispatcher, "started");
    return true;
}

void NativeHost::Stop()
{
    const bool wasRunning = impl_->running.exchange(false, std::memory_order_acq_rel);
    const bool anyThread = impl_->hookThread.joinable() || impl_->dispatcherThread.joinable() || impl_->worker ||
                           impl_->syncService;
    if (!anyThread)
    {
        if (impl_->ownsGlobalSlot)
        {
            g_hostActive.store(false, std::memory_order_release);
            impl_->ownsGlobalSlot = false;
        }
        return;
    }

    // Invalidate results queued by this session before stopping producers.
    impl_->generation.fetch_add(1, std::memory_order_acq_rel);

    StopHookThread(impl_->hookThread, impl_->hookState);

    if (impl_->worker)
        impl_->worker->Stop();

    if (impl_->dispatcher)
    {
        const bool stoppingFromDispatcher = std::this_thread::get_id() == impl_->dispatcherThreadId;
        if (wasRunning && !stoppingFromDispatcher)
            PushStatus(impl_->dispatcher, "stopped");
        PushStop(impl_->dispatcher);
        if (impl_->dispatcherThread.joinable())
        {
            if (stoppingFromDispatcher)
            {
                // Reentrant stop from the Rust callback: the dispatcher owns a
                // shared state and will finish on its own after this item.
                impl_->dispatcherThread.detach();
            }
            else
            {
                impl_->dispatcherThread.join();
            }
        }
    }

    if (impl_->syncService)
    {
        impl_->syncService->Stop();
        impl_->syncService.reset();
    }
    impl_->worker.reset();
    impl_->dispatcher.reset();
    impl_->hookState.reset();
    impl_->gates.reset();
    impl_->clipboardSequenceState.reset();
    impl_->callback = nullptr;
    if (impl_->ownsGlobalSlot)
    {
        g_hostActive.store(false, std::memory_order_release);
        impl_->ownsGlobalSlot = false;
    }
}

bool NativeHost::GetCurrentSelection(TextSelectionInfo &selectionInfo, std::string &error)
{
    if (!impl_->running.load(std::memory_order_acquire) || !impl_->syncService)
    {
        error = "Native selection host is not running";
        return false;
    }
    if (!ShouldProcessSelectionWork())
        return false;

    // getCurrentSelection() must work without a preceding gesture: query the
    // window under the cursor and return full UIA coordinates when available.
    HWND hwnd = GetWindowUnderMouse();
    if (!hwnd)
        return false;

    SelectionConfigSnapshot config = BuildConfigSnapshot(*impl_->dispatcher, true);
    SyncSelectionService::QueryResult result;
    if (!impl_->syncService->Query(config, hwnd, result, error))
        return false;

    // Store with a new revision so an older automatic request cannot overwrite it.
    impl_->clipboardSequenceState->Store(result.endingClipboardSequence);
    if (!result.found || IsTrimmedEmpty(result.info.text))
        return false;
    selectionInfo = std::move(result.info);
    return true;
}

bool NativeHost::ReinstallHooks(std::string &error)
{
    if (!impl_->running.load(std::memory_order_acquire) || !impl_->hookState)
    {
        error = "Native selection host is not running";
        return false;
    }
    HWND hwnd = impl_->hookState->hwnd;
    if (!hwnd)
    {
        error = "Hook window is not available";
        return false;
    }
    if (!PostMessageW(hwnd, kWmAppReinstallHooks, 0, 0))
    {
        char message[128] = {0};
        snprintf(message, sizeof(message), "Failed to request hook reinstallation (error %lu)", GetLastError());
        error = message;
        return false;
    }
    return true;
}

HWND NativeHost::GetHookWindowForTest() const
{
    return impl_->hookState ? impl_->hookState->hwnd : nullptr;
}

bool NativeHost::PostHookWindowMessageForTest(UINT message, WPARAM wParam, LPARAM lParam)
{
    if (!impl_->running.load(std::memory_order_acquire) || !impl_->hookState)
        return false;
    HWND hwnd = impl_->hookState->hwnd;
    if (!hwnd)
        return false;
    return PostMessageW(hwnd, message, wParam, lParam) != 0;
}
