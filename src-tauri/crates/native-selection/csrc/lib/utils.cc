/**
 * Utility functions for text selection hook
 *
 * Copyright (c) 2025 0xfullex (https://github.com/0xfullex/selection-hook)
 * Licensed under the MIT License
 */

#include "utils.h"

#include <ShellScalingApi.h>
#include <psapi.h>
#include <shellapi.h>

#include <algorithm>
#include <atomic>
#include <cwctype>
#include <mutex>
#include <thread>

/**
 * Check if string is empty after trimming whitespace
 */
bool IsTrimmedEmpty(const std::wstring &text)
{
    return std::all_of(text.cbegin(), text.cend(), [](wchar_t c) { return std::iswspace(c); });
}

/**
 * Get the cursor position in physical screen coordinates
 */
bool GetCursorPosition(POINT &position)
{
    if (GetCursorPos(&position))
        return true;

    // GetCursorPos is bound to the calling thread's desktop. When the host
    // process runs on an isolated desktop, query the active input desktop from
    // a fresh thread (the only state that allows SetThreadDesktop).
    HDESK desktop = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS);
    if (!desktop)
        return false;

    std::atomic<bool> found{false};
    POINT cursor = {0, 0};
    std::thread probe(
        [desktop, &found, &cursor]
        {
            if (!SetThreadDesktop(desktop))
                return;
            POINT local = {0, 0};
            if (GetCursorPos(&local))
            {
                cursor = local;
                found.store(true, std::memory_order_release);
            }
        });
    probe.join();
    CloseDesktop(desktop);

    if (!found.load(std::memory_order_acquire))
        return false;
    position = cursor;
    return true;
}

/**
 * Get window under mouse point, including floating tool windows
 */
HWND GetWindowUnderMouse()
{
    POINT mousePos;
    if (!GetCursorPosition(mousePos))
    {
        return nullptr;
    }

    HWND hwnd = WindowFromPoint(mousePos);
    if (hwnd)
    {
        return hwnd;
    }

    return GetForegroundWindow();
}

/**
 * Check if window has moved since mouse down
 */
bool HasWindowMoved(const RECT &currentWindowRect, const RECT &lastWindowRect)
{
    // Compare the two rects directly with 2 pixel tolerance
    return (abs(currentWindowRect.left - lastWindowRect.left) > 2 ||
            abs(currentWindowRect.top - lastWindowRect.top) > 2 ||
            abs(currentWindowRect.right - lastWindowRect.right) > 2 ||
            abs(currentWindowRect.bottom - lastWindowRect.bottom) > 2);
}

/**
 * Get program name (executable path) from a window handle
 */
bool GetProgramNameFromHwnd(HWND hwnd, std::wstring &programName)
{
    if (!hwnd)
        return false;

    DWORD processId = 0;
    GetWindowThreadProcessId(hwnd, &processId);

    if (processId == 0)
        return false;

    HANDLE hProcess = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, processId);
    if (!hProcess)
        return false;

    wchar_t path[MAX_PATH] = {0};
    DWORD size = MAX_PATH;

    BOOL result = QueryFullProcessImageNameW(hProcess, 0, path, &size);
    CloseHandle(hProcess);

    if (!result || size == 0)
        return false;

    // Extract filename from path
    wchar_t *fileName = wcsrchr(path, L'\\');
    if (fileName)
        programName = fileName + 1;
    else
        programName = path;

    return true;
}

/**
 * Check whether the current Windows notification state allows selection work
 */
bool ShouldProcessSelectionWork()
{
    static std::mutex cacheMutex;
    static bool lastResult = true;
    static ULONGLONG lastCheckTime = 0;

    std::lock_guard<std::mutex> lock(cacheMutex);
    const ULONGLONG now = GetTickCount64();
    // SHQueryUserNotificationState costs about 0.3 ms; a 10 s cache keeps it off
    // the input path while still reacting to full-screen transitions.
    if (now - lastCheckTime < 10000)
        return lastResult;

    QUERY_USER_NOTIFICATION_STATE state;
    const HRESULT hr = SHQueryUserNotificationState(&state);
    lastCheckTime = now;
    if (FAILED(hr))
    {
        // If the state cannot be determined, allow selection work.
        lastResult = true;
        return lastResult;
    }

    // Skip work while running a D3D full-screen application or in presentation
    // mode; both make a selection popup undesirable.
    lastResult = state != QUNS_RUNNING_D3D_FULL_SCREEN && state != QUNS_PRESENTATION_MODE;
    return lastResult;
}

/**
 * Set process DPI awareness for physical screen coordinates
 */
void EnableDpiAwareness()
{
    typedef HRESULT(WINAPI * SetProcessDpiAwareness_t)(PROCESS_DPI_AWARENESS);

    HMODULE shcore = LoadLibraryA("Shcore.dll");
    if (shcore)
    {
        SetProcessDpiAwareness_t setProcessDpiAwareness =
            reinterpret_cast<SetProcessDpiAwareness_t>(GetProcAddress(shcore, "SetProcessDpiAwareness"));
        if (setProcessDpiAwareness != nullptr)
        {
            // The result is intentionally ignored: the host process may already be
            // DPI-aware (Tauri sets per-monitor awareness at startup).
            setProcessDpiAwareness(PROCESS_PER_MONITOR_DPI_AWARE);
        }
        else
        {
            SetProcessDPIAware();
        }
        FreeLibrary(shcore);
    }
    else
    {
        SetProcessDPIAware();
    }
}

/**
 * Check whether a window was created by the calling thread
 */
bool IsWindowOnCallingThread(HWND hwnd)
{
    // Both ids are read here, on the thread doing the work, rather than captured once.
    // The same retrieval code runs on the JS thread for getCurrentSelection() and on the
    // MTA worker for automatic events, so only the live calling thread answers the
    // question correctly. Windows also reuses a thread id after its thread exits, and the
    // worker can be abandoned and recreated, so a cached id can outlive its thread.
    return hwnd != nullptr && GetWindowThreadProcessId(hwnd, nullptr) == GetCurrentThreadId();
}
