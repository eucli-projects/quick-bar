/**
 * @file
 * @brief Implementation of SyncSelectionService (dedicated MTA COM thread).
 */
#define WIN32_LEAN_AND_MEAN 1

#include "sync_selection_service.h"

#include <UIAutomation.h>
#include <windows.h>

#include <chrono>
#include <condition_variable>
#include <mutex>
#include <utility>

#include "core/engine.h"

struct SyncSelectionService::Request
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

struct SyncSelectionService::State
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

SyncSelectionService::SyncSelectionService() = default;

SyncSelectionService::~SyncSelectionService()
{
    Stop();
}

bool SyncSelectionService::Start(std::string &error)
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

bool SyncSelectionService::Query(const SelectionConfigSnapshot &config, HWND hwnd, QueryResult &result,
                                 std::string &error)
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

void SyncSelectionService::Stop()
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

void SyncSelectionService::ThreadMain(const std::shared_ptr<State> &state)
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
