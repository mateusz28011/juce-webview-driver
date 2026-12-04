/*
  ==============================================================================
    ShutdownMain.cpp  (module: juce_webview_driver — standalone test build only)

    webview_driver_shutdown_tests: retired evaluators across JUCE's shutdown,
    in one process, as a plugin binary sees them. JUCE is initialised and shut
    down three times (a host loading the plugin again without unloading it).
    Between the runs an evaluator is retired with no message thread (a bridge
    with static storage duration, or one declared before its
    ScopedJuceInitialiser_GUI), and during a shutdown a release is posted that
    never runs. Retired evaluators are settled and destroyed on the message
    thread only: what no running JUCE can release stays held, and the next run
    of JUCE releases it. No Catch2 (JUCE is initialised here, three times):
    every check prints a line, `FAILED` on failure, and the process exits
    non-zero then (RunShutdownTests.cmake checks both).
  ==============================================================================
*/

#include <juce_webview_driver/juce_webview_driver.h>
#include <juce_webview_driver/detail/EvalCompletion.h>
#include <juce_events/juce_events.h>

#include <cstdio>
#include <functional>
#include <memory>
#include <thread>
#include <vector>

using webview_driver::WebViewDriver;
namespace detail = webview_driver::detail;

namespace
{
int failures = 0;
std::thread::id messageThread; // the main thread: every ScopedJuceInitialiser_GUI below runs here

void check (bool ok, const char* what)
{
    std::printf ("%s: %s\n", ok ? "ok" : "FAILED", what);
    std::fflush (stdout);
    if (! ok)
        ++failures;
}

// A keepUndefined evaluator with one eval in flight that its WebView let go
// of: only `fn` holds it. Where it was settled and destroyed is recorded.
struct Retiree
{
    std::thread::id settledOn, destroyedOn;
    juce::String error;
    WebViewDriver::EvalFn fn;

    bool settled() const   { return settledOn != std::thread::id(); }
    bool destroyed() const { return destroyedOn != std::thread::id(); }
    bool releasedOnMessageThread() const
    {
        return settledOn == messageThread && destroyedOn == messageThread && error == "not completed: evaluator replaced";
    }
};

// Leaked on purpose: one is still held when the process ends.
Retiree* makeRetiree()
{
    struct Probe
    {
        Retiree* r = nullptr;
        ~Probe() { r->destroyedOn = std::this_thread::get_id(); }
    };
    auto* r = new Retiree();
    std::vector<WebViewDriver::EvalCallback> waiting;
    {
        auto probe = std::make_shared<Probe>();
        probe->r = r;
        r->fn = detail::keepUndefined (
            [probe, &waiting] (const juce::String&, WebViewDriver::EvalCallback cb) { waiting.push_back (std::move (cb)); },
            [] { return juce::String ("N"); },
            [] (int, std::function<void()>) {});
    }
    r->fn.target<detail::KeepUndefined>()->asWritten ("stuck()", [r] (bool, juce::var, juce::String e)
    {
        r->settledOn = std::this_thread::get_id();
        r->error = e;
    });
    waiting.clear(); // the WebView lets go of the request
    return r;
}

void retireOnWorker (WebViewDriver::EvalFn fn, const detail::PostFn& post)
{
    std::thread worker ([&] { detail::retireEvaluator (std::move (fn), "not completed: evaluator replaced", post); });
    worker.join();
}

bool isHeld()
{
    auto& r = detail::RetiredEvaluators::get();
    std::lock_guard<std::mutex> lk (r.mutex);
    return ! r.held.empty();
}

// JUCE accepts the post, then shuts down before it runs.
const detail::PostFn lost = [] (std::function<void()> f) { f = nullptr; return true; };

// Deleted by JUCE's shutdown after the drain (DeletedAtShutdown deletes the
// newest first, and it is made before keepUndefined() registers the drain):
// retires `r` on a worker, whose release is then lost.
struct RetiresDuringShutdown : juce::DeletedAtShutdown
{
    Retiree* r = nullptr;
    ~RetiresDuringShutdown() override { retireOnWorker (std::move (r->fn), lost); }
};
} // namespace

int main()
{
    messageThread = std::this_thread::get_id();

    Retiree* refused = nullptr;
    Retiree* outlives = nullptr;
    Retiree* outlivesOnWorker = nullptr;
    {
        juce::ScopedJuceInitialiser_GUI init;
        refused = makeRetiree();
        outlives = makeRetiree();
        outlivesOnWorker = makeRetiree();
        retireOnWorker (std::move (refused->fn), [] (std::function<void()> f) { f = nullptr; return false; });
        check (! refused->settled() && ! refused->destroyed(), "an evaluator whose release JUCE refused is held, not settled on the worker");
    } // JUCE shuts down: the drain releases it
    check (refused->releasedOnMessageThread(), "JUCE's shutdown released it on the message thread");
    check (! isHeld(), "nothing is held after JUCE's shutdown");

    // A bridge that outlives JUCE stops, on the main thread and on a worker:
    // no message thread will run, so nothing is settled or destroyed there.
    detail::retireEvaluator (std::move (outlives->fn), "not completed: evaluator replaced");
    retireOnWorker (std::move (outlivesOnWorker->fn), detail::postToMessageThread);
    check (! outlives->settled() && ! outlives->destroyed(), "an evaluator retired after JUCE shut down is held, not settled");
    check (! outlivesOnWorker->settled() && ! outlivesOnWorker->destroyed(), "also when retired on a worker");
    check (isHeld(), "both are held");

    Retiree* lostAtShutdown = nullptr;
    {
        juce::ScopedJuceInitialiser_GUI init;
        auto* late = new RetiresDuringShutdown();
        late->r = lostAtShutdown = makeRetiree(); // registers this run's drain, after `late`
        check (outlives->releasedOnMessageThread() && outlivesOnWorker->releasedOnMessageThread(),
               "JUCE running again releases what was held, on the message thread");
    } // `late` retires `lostAtShutdown` after the drain ran, and the release is lost
    check (! lostAtShutdown->settled() && ! lostAtShutdown->destroyed() && isHeld(),
           "a release lost at JUCE's shutdown leaves the evaluator held, not settled");

    Retiree* atExit = nullptr;
    {
        juce::ScopedJuceInitialiser_GUI init;
        auto* late = new RetiresDuringShutdown();
        auto* next = makeRetiree(); // this run's drain: releases what the lost release left
        check (lostAtShutdown->releasedOnMessageThread(), "JUCE running again releases what a lost release left held");
        late->r = atExit = makeRetiree();

        // The release lost at the last shutdown no longer counts as in flight.
        std::vector<std::function<void()>> posted;
        retireOnWorker (std::move (next->fn), [&posted] (std::function<void()> f) { posted.push_back (std::move (f)); return true; });
        check (posted.size() == 1 && ! next->settled(), "a worker retirement posts a release and settles nothing");
        if (! posted.empty())
            posted[0](); // the message thread runs it
        check (next->releasedOnMessageThread(), "which releases it on the message thread");
    } // `late` retires `atExit` after the drain ran, and the release is lost
    check (! atExit->settled() && ! atExit->destroyed() && isHeld(),
           "what no running JUCE can release stays held at exit, not settled");

    std::printf ("%d failed\n", failures);
    std::fflush (stdout);
    return failures == 0 ? 0 : 1;
}
