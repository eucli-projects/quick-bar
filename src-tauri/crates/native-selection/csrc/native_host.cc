/**
 * @file
 * @brief Windows hook host, hook thread lifecycle, and NativeHost facade.
 *
 * Derived from selection-hook v2.1.2 src/windows/selection_hook.cc
 * (Copyright (c) 2025 0xfullex, MIT License). N-API objects are replaced by a
 * native callback; hook callbacks stay minimal and hand event-time snapshots
 * to an independent dispatcher thread (`native_dispatcher.*`).
 */
#define WIN32_LEAN_AND_MEAN 1

#include "native_host.h"

#include <windows.h>
#include <wtsapi32.h>

#include <algorithm>
#include <atomic>
#include <cctype>
#include <cstdio>
#include <cwchar>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include "core/types.h"
#include "lib/utils.h"
#include "native_dispatcher.h"
#include "native_worker.h"
#include "sync_selection_service.h"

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
// Hidden hook window messages and watchdog cadence.
constexpr UINT kWmAppReinstallHooks = WM_APP + 101;
constexpr UINT kWmAppStop = WM_APP + 102;
constexpr UINT_PTR kWatchdogTimerId = 1;
constexpr UINT kWatchdogIntervalMs = 30000;
constexpr ULONGLONG kWatchdogIdleThresholdMs = 30000;
constexpr DWORD kHookReadyTimeoutMs = 5000;

constexpr wchar_t kHookWindowClassName[] = L"QuickBarNativeSelectionHookWindow";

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
