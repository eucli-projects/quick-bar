/**
 * Utility functions for text selection hook
 */
#pragma once

#include <windows.h>

#include <string>
#include <vector>

/**
 * Check if string is empty after trimming whitespace
 */
bool IsTrimmedEmpty(const std::wstring &text);

/**
 * Get the cursor position in physical screen coordinates.
 *
 * Falls back to a temporary thread attached to the active input desktop when
 * the calling thread lives on a non-input desktop (isolated desktop).
 */
bool GetCursorPosition(POINT &position);

/**
 * Get window under mouse point, including floating tool windows
 */
HWND GetWindowUnderMouse();

/**
 * Check if window has moved since mouse down
 */
bool HasWindowMoved(const RECT &currentWindowRect, const RECT &lastWindowRect);

/**
 * Get program name (executable path) from a window handle
 */
bool GetProgramNameFromHwnd(HWND hwnd, std::wstring &programName);

/**
 * Check whether the current Windows notification state allows selection work.
 * Caches the shell query result for 10 seconds; query failure defaults to true.
 */
bool ShouldProcessSelectionWork();

/**
 * Set process DPI awareness for physical screen coordinates.
 * Uses SetProcessDpiAwareness (Windows 8.1+) with SetProcessDPIAware fallback.
 * Failure is intentionally ignored: the host process may already be
 * DPI-aware before this library is loaded.
 */
void EnableDpiAwareness();

/**
 * Check whether a window was created by the calling thread.
 *
 * @param[in] hwnd Window to test.
 * @return true when hwnd belongs to the calling thread; false for nullptr and for an
 * invalid handle, because GetWindowThreadProcessId reports thread 0 in that case and no
 * running thread has id 0.
 * @note Windows posts synthesized input to the message queue of the thread that created
 * the destination window, and that thread must run its message loop before the keystroke
 * reaches the window procedure. This is therefore the exact condition under which a
 * caller that blocks without pumping messages can never observe its own injected key.
 * @warning Evaluate this on the thread that is about to block; never cache the result or
 * the thread id. A thread id is unique only until that thread exits, and the MTA worker
 * can be abandoned and recreated, so a stored id can later match an unrelated thread.
 */
bool IsWindowOnCallingThread(HWND hwnd);
