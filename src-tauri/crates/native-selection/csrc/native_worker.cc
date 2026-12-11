/**
 * @file
 * @brief MTA worker lifecycle, COM ownership, and bounded shutdown.
 *
 * Derived from selection-hook v2.1.2 src/windows/core/worker.cc
 * (Copyright (c) 2025 0xfullex, MIT License). The Node.js thread-safe
 * function handoff has been replaced with a native std::function sink.
 */
#define WIN32_LEAN_AND_MEAN 1

#include "native_worker.h"

#include <UIAutomation.h>
#include <windows.h>

#include <chrono>
#include <cstdio>
#include <memory>

#include "lib/utils.h"

namespace
{
// Start must not return until the worker can guarantee a valid MTA/UIA context.
constexpr DWORD workerReadyTimeoutMs = 5000;
// Accessibility providers are external code and may never return. Do not reproduce
// the original main-thread freeze by joining such a worker without a bound.
constexpr DWORD workerStopTimeoutMs = 2000;
// Controlled abandonment is exceptional and intentionally bounded to avoid unbounded
// process-lifetime threads if a provider repeatedly hangs.
constexpr unsigned int maxAbandonedWorkers = 4;
std::atomic<unsigned int> abandonedWorkerCount{0};

class AutoGateGuard
{
  public:
    explicit AutoGateGuard(const std::shared_ptr<RetrievalGates> &gates) : gates_(gates) {}
    ~AutoGateGuard()
    {
        // Gate release belongs to native retrieval completion, not the delivery sink.
        if (gates_)
            gates_->autoRetrievalInFlight.store(false, std::memory_order_release);
    }

  private:
    std::shared_ptr<RetrievalGates> gates_;
};

const char *StageName(RetrievalStage stage)
{
    switch (stage)
    {
        case RetrievalStage::Idle:
            return "idle";
        case RetrievalStage::ProgramName:
            return "program-name";
        case RetrievalStage::UIAutomation:
            return "uia";
        case RetrievalStage::Accessible:
            return "msaa";
        case RetrievalStage::Clipboard:
            return "clipboard";
        case RetrievalStage::ClipboardPoll:
            return "clipboard-poll";
        case RetrievalStage::Complete:
            return "complete";
    }
    return "unknown";
}
}  // namespace

struct NativeSelectionWorker::State
{
    // Lock order when both are required: sinkMutex, then mutex. ThreadMain must
    // release mutex before acquiring sinkMutex. Inverting this order can deadlock
    // Stop().
    std::mutex mutex;
    std::condition_variable cv;
    std::condition_variable readyCv;
    std::condition_variable completionCv;
    std::unique_ptr<SelectionRequest> pendingRequest;
    bool ready = false;
    bool completed = false;
    HRESULT initializationResult = E_PENDING;

    // Serializes result delivery with the transition to controlled abandonment.
    std::mutex sinkMutex;
    ResultSink sink;
    std::atomic<bool> accepting{true};
    std::atomic<bool> stopRequested{false};
    std::atomic<bool> abandoned{false};

    // Everything below is native/shared state that remains valid even if the host
    // is destroyed while an abandoned provider call is still blocked.
    std::shared_ptr<RetrievalGates> gates;
    std::atomic<RetrievalStage> stage{RetrievalStage::Idle};
    std::atomic<HWND> retrievalHwnd{NULL};
    std::atomic<ULONGLONG> retrievalStartedAt{0};
    uint64_t generation = 0;
};

NativeSelectionWorker::~NativeSelectionWorker()
{
    Stop();
}

bool NativeSelectionWorker::Start(uint64_t generation, const std::shared_ptr<RetrievalGates> &gates, ResultSink sink,
                                  std::string &error)
{
    if (!gates || !sink)
    {
        error = "Invalid selection worker state";
        return false;
    }
    if (abandonedWorkerCount.load(std::memory_order_acquire) >= maxAbandonedWorkers)
    {
        error = "Selection worker abandoned-thread limit reached";
        return false;
    }

    state_ = std::make_shared<State>();
    state_->generation = generation;
    state_->gates = gates;
    state_->sink = std::move(sink);

    try
    {
        thread_ = std::thread(&NativeSelectionWorker::ThreadMain, state_);
    }
    catch (...)
    {
        state_.reset();
        error = "Failed to create selection MTA worker";
        return false;
    }

    // Do not report start success before CoInitializeEx and CUIAutomation creation
    // have succeeded on the actual worker thread.
    std::unique_lock<std::mutex> lock(state_->mutex);
    const bool ready = state_->readyCv.wait_for(lock, std::chrono::milliseconds(workerReadyTimeoutMs),
                                                [state = state_] { return state->ready; });
    const HRESULT initializationResult = state_->initializationResult;
    lock.unlock();
    if (!ready)
    {
        error = "Timed out initializing selection MTA worker";
        Stop();
        return false;
    }
    if (FAILED(initializationResult))
    {
        error = "Failed to initialize selection MTA worker COM/UIA";
        Stop();
        return false;
    }
    return true;
}

bool NativeSelectionWorker::Enqueue(SelectionRequest request)
{
    const std::shared_ptr<State> state = state_;
    if (!state || !state->accepting.load(std::memory_order_acquire) ||
        state->stopRequested.load(std::memory_order_acquire))
        return false;

    // Reject rather than queue a backlog. The auto gate permits one active
    // request, so stale selections must never accumulate in the pending slot.
    std::lock_guard<std::mutex> lock(state->mutex);
    if (!state->accepting.load(std::memory_order_relaxed) || state->pendingRequest)
        return false;
    state->pendingRequest = std::make_unique<SelectionRequest>(std::move(request));
    state->cv.notify_one();
    return true;
}

void NativeSelectionWorker::Stop()
{
    const std::shared_ptr<State> state = state_;
    if (!state)
        return;

    // First prevent new work, then discard a request that has not started. A
    // running engine observes stopRequested between stages and during polling.
    state->accepting.store(false, std::memory_order_release);
    state->stopRequested.store(true, std::memory_order_release);
    {
        std::lock_guard<std::mutex> lock(state->mutex);
        state->pendingRequest.reset();
    }
    if (state->gates)
        state->gates->autoRetrievalInFlight.store(false, std::memory_order_release);
    state->cv.notify_all();

    // Normal path: bounded wait followed by a real join.
    std::unique_lock<std::mutex> lock(state->mutex);
    bool completed = state->completionCv.wait_for(lock, std::chrono::milliseconds(workerStopTimeoutMs),
                                                  [state] { return state->completed; });
    lock.unlock();
    if (completed)
    {
        if (thread_.joinable())
            thread_.join();
        state_.reset();
        return;
    }

    // Resolve the completion-timeout race while holding both locks used by
    // completion and result delivery. Once abandoned is set, the worker may only
    // do native cleanup and never touch the host sink.
    {
        std::lock_guard<std::mutex> sinkLock(state->sinkMutex);
        std::lock_guard<std::mutex> stateLock(state->mutex);
        completed = state->completed;
        if (!completed)
            state->abandoned.store(true, std::memory_order_release);
    }
    if (completed)
    {
        if (thread_.joinable())
            thread_.join();
        state_.reset();
        return;
    }

    const ULONGLONG startedAt = state->retrievalStartedAt.load(std::memory_order_acquire);
    const ULONGLONG elapsed = startedAt == 0 ? 0 : GetTickCount64() - startedAt;
    fprintf(stderr,
            "[native-selection] selection worker stop timed out: generation=%llu stage=%s hwnd=%p elapsed=%llu ms; "
            "entering controlled abandoned state\n",
            static_cast<unsigned long long>(state->generation), StageName(state->stage.load()),
            state->retrievalHwnd.load(), static_cast<unsigned long long>(elapsed));
    // A detached thread may resume after the host object is gone. Pin the module
    // so its machine code remains mapped; the shared State owns all data the
    // thread may still access, and the abandoned flag forbids sink delivery.
    PinCurrentModule();
    abandonedWorkerCount.fetch_add(1, std::memory_order_acq_rel);
    if (thread_.joinable())
        thread_.detach();
    state_.reset();
}

void NativeSelectionWorker::ThreadMain(const std::shared_ptr<State> &state)
{
    // UIA client creation, every use, Release(), and CoUninitialize() all occur on
    // this dedicated MTA thread. Raw COM interfaces never cross the thread boundary.
    HRESULT initializationResult = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    const bool comInitialized = initializationResult == S_OK || initializationResult == S_FALSE;
    IUIAutomation *automation = nullptr;
    if (comInitialized)
    {
        // Keep CUIAutomation rather than switching to CUIAutomation8: proxy-provider
        // behavior can differ, which could silently change application compatibility.
        initializationResult = CoCreateInstance(__uuidof(CUIAutomation), nullptr, CLSCTX_INPROC_SERVER,
                                                __uuidof(IUIAutomation), reinterpret_cast<void **>(&automation));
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
            std::unique_ptr<SelectionRequest> request;
            {
                std::unique_lock<std::mutex> lock(state->mutex);
                state->cv.wait(lock,
                               [state]
                               {
                                   return state->stopRequested.load(std::memory_order_acquire) ||
                                          state->pendingRequest != nullptr;
                               });
                if (state->stopRequested.load(std::memory_order_acquire))
                    break;
                request = std::move(state->pendingRequest);
            }
            if (!request)
                continue;

            // Requests and results contain only copied values and borrowed handles.
            auto result = std::make_unique<SelectionWorkerResult>();
            result->sequence = request->sequence;
            result->generation = request->generation;
            result->detectionType = request->detectionType;
            state->retrievalHwnd.store(request->retrievalHwnd, std::memory_order_release);
            state->retrievalStartedAt.store(GetTickCount64(), std::memory_order_release);
            state->stage.store(RetrievalStage::Idle, std::memory_order_release);

            {
                // The guard clears the auto gate on every result, error, or stop
                // path before any result delivery is attempted.
                AutoGateGuard gateGuard(state->gates);
                DWORD endingClipboardSequence = request->config.clipboardSequence;
                // The HWND is a borrowed event-time value and can disappear before
                // the worker runs. Invalid handles preserve the no-selection result.
                if (!state->stopRequested.load(std::memory_order_acquire) && IsWindow(request->retrievalHwnd))
                {
                    result->found = engine.GetSelectedText(request->retrievalHwnd, result->selection, request->config,
                                                           ClipboardLockMode::InterruptibleWait, &state->stopRequested,
                                                           &state->stage, &endingClipboardSequence);
                }
                if (request->clipboardSequenceState)
                {
                    // Publish while the auto gate is still held. Revision checking
                    // keeps this older result from overwriting a newer value.
                    request->clipboardSequenceState->PublishIfUnchanged(endingClipboardSequence,
                                                                        request->clipboardSequenceRevision);
                }

                // UIA coordinates take precedence. Mouse positions only fill the same
                // fallback levels used by the original synchronous event path.
                if (result->found && !IsTrimmedEmpty(result->selection.text))
                {
                    switch (request->detectionType)
                    {
                        case SelectionDetectType::Drag:
                            result->selection.mousePosStart = request->mouseDownPos;
                            result->selection.mousePosEnd = request->mouseUpPos;
                            if (result->selection.posLevel == SelectionPositionLevel::None)
                                result->selection.posLevel = SelectionPositionLevel::MouseDual;
                            break;
                        case SelectionDetectType::DoubleClick:
                            result->selection.mousePosStart = request->mouseUpPos;
                            result->selection.mousePosEnd = request->mouseUpPos;
                            if (result->selection.posLevel == SelectionPositionLevel::None)
                                result->selection.posLevel = SelectionPositionLevel::MouseSingle;
                            break;
                        case SelectionDetectType::ShiftClick:
                            result->selection.mousePosStart = request->previousMouseUpPos;
                            result->selection.mousePosEnd = request->mouseUpPos;
                            if (result->selection.posLevel == SelectionPositionLevel::None)
                                result->selection.posLevel = SelectionPositionLevel::MouseDual;
                            break;
                        case SelectionDetectType::None:
                            break;
                    }
                }
            }

            const ULONGLONG elapsed = GetTickCount64() - state->retrievalStartedAt.load(std::memory_order_acquire);
            if (elapsed > 2000)
                fprintf(stderr, "[native-selection] selection retrieval exceeded 2000 ms: elapsed=%llu ms\n",
                        static_cast<unsigned long long>(elapsed));

            if (state->stopRequested.load(std::memory_order_acquire))
                continue;

            // Deliver every completed retrieval (found or not) so the host can emit
            // Selection or SelectionMissed. The sink call is serialized with the
            // transition to controlled abandonment.
            std::lock_guard<std::mutex> sinkLock(state->sinkMutex);
            if (!state->abandoned.load(std::memory_order_acquire) &&
                !state->stopRequested.load(std::memory_order_acquire) && state->sink)
            {
                state->sink(std::move(result));
            }
        }
        // Release the UIA client before leaving its COM apartment.
        automation->Release();
    }
    else if (automation)
    {
        automation->Release();
    }

    if (comInitialized)
        CoUninitialize();

    // Signal completion last, after all normal COM cleanup is finished.
    {
        std::lock_guard<std::mutex> lock(state->mutex);
        state->completed = true;
    }
    state->completionCv.notify_all();
}

void NativeSelectionWorker::PinCurrentModule()
{
    // GET_MODULE_HANDLE_EX_FLAG_PIN is permanent for the process. Use it only after
    // a confirmed stop timeout, never on the normal joined path.
    HMODULE module = nullptr;
    const DWORD flags = GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_PIN;
    if (!GetModuleHandleExW(flags, reinterpret_cast<LPCWSTR>(&NativeSelectionWorker::PinCurrentModule), &module))
    {
        fprintf(stderr, "[native-selection] failed to pin module for abandoned worker: error=%lu\n", GetLastError());
    }
}
