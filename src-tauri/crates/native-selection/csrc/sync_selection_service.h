/**
 * @file
 * @brief Dedicated MTA COM thread for synchronous get_current_selection().
 */
#pragma once

#include <windows.h>

#include <memory>
#include <string>
#include <thread>

#include "core/types.h"
#include "native_worker.h"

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

    SyncSelectionService();
    ~SyncSelectionService();

    SyncSelectionService(const SyncSelectionService &) = delete;
    SyncSelectionService &operator=(const SyncSelectionService &) = delete;

    bool Start(std::string &error);
    bool Query(const SelectionConfigSnapshot &config, HWND hwnd, QueryResult &result, std::string &error);
    void Stop();

  private:
    struct Request;
    struct State;

    static void ThreadMain(const std::shared_ptr<State> &state);

    std::shared_ptr<State> state_;
    std::thread thread_;
};
