/**
 * @file
 * @brief Dedicated MTA worker for automatic selection retrieval (N-API removed).
 *
 * The worker owns its COM apartment and UIA client. Requests and results cross
 * threads by value only; delivery to the Rust host happens through a
 * std::function sink instead of a Node.js thread-safe function.
 */
#pragma once

#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <thread>

#include "core/engine.h"
#include "core/types.h"

/**
 * @brief Long-lived single-thread MTA executor for automatic selection retrieval.
 *
 * @warning The worker's UIA client is created, used, and released inside
 * ThreadMain. Never pass that client or any other raw COM interface across the
 * thread boundary. Stop() performs a bounded wait and falls back to controlled
 * abandonment instead of joining an accessibility call that may never return.
 */
class NativeSelectionWorker
{
  public:
    /** Called on the worker thread with a value-only result. */
    using ResultSink = std::function<void(std::unique_ptr<SelectionWorkerResult>)>;

    NativeSelectionWorker() = default;
    ~NativeSelectionWorker();

    NativeSelectionWorker(const NativeSelectionWorker &) = delete;
    NativeSelectionWorker &operator=(const NativeSelectionWorker &) = delete;

    /**
     * @brief Start the worker and wait for its COM/UIA readiness handshake.
     * @param[in] generation Start/stop generation copied into all requests/results.
     * @param[in] gates Shared retrieval gates that outlive controlled abandonment.
     * @param[in] sink Value-only result delivery callback.
     * @param[out] error Human-readable initialization error on failure.
     * @return true only after the worker has created its MTA UIA client.
     */
    bool Start(uint64_t generation, const std::shared_ptr<RetrievalGates> &gates, ResultSink sink,
               std::string &error);

    /**
     * @brief Submit a value-only automatic retrieval request.
     * @return false when stopping or when the single pending slot is occupied.
     */
    bool Enqueue(SelectionRequest request);

    /**
     * @brief Stop accepting work and join, or enter controlled abandonment on timeout.
     * @warning Accessibility calls have no reliable hard-cancel boundary. Do not
     * replace the bounded wait with an unlimited join or terminate the thread.
     */
    void Stop();

  private:
    struct State;
    static void ThreadMain(const std::shared_ptr<State> &state);
    static void PinCurrentModule();

    std::shared_ptr<State> state_;
    std::thread thread_;
};
