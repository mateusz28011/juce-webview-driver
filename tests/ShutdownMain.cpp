/*
  ==============================================================================
    ShutdownMain.cpp  (module: juce_webview_driver — standalone test build only)

    webview_driver_shutdown_tests: retired evaluators across JUCE's shutdown,
    in one process, as a plugin binary sees them. JUCE is initialised and shut
    down three times (a host loading the plugin again without unloading it);
    an evaluator is retired after JUCE shut down (a bridge with static storage
    duration, or one declared before its ScopedJuceInitialiser_GUI); a release
    is posted while JUCE shuts down and never runs; and what is still held when
    the binary unloads is released then. No Catch2: the last check runs during
    static destruction, so every check prints a line, `FAILED` on failure, and
    ctest matches the output (tests/CMakeLists.txt).
  ==============================================================================
*/

#include <juce_webview_driver/juce_webview_driver.h>
#include <juce_webview_driver/detail/EvalCompletion.h>
#include <juce_events/juce_events.h>

#include <cstdio>
#include <functional>
#include <thread>
#include <vector>

using webview_driver::WebViewDriver;
namespace detail = webview_driver::detail;

namespace
{
int failures = 0;

void check (bool ok, const char* what)
{
    std::printf ("%s: %s\n", ok ? "ok" : "FAILED", what);
    std::fflush (stdout);
    if (! ok)
        ++failures;
}

// A keepUndefined evaluator with one eval in flight that its WebView let go
// of: only `fn` holds it. Leaked on purpose: the last one is released during
// static destruction, and its callbacks write here.
struct Retiree
{
    const char* name = "";
    bool settled = false, destroyed = false;
    juce::String error;
    WebViewDriver::EvalFn fn;
};

Retiree* makeRetiree (const char* name, bool reportAtUnload = false)
{
    struct Probe
    {
        Retiree* r = nullptr;
        bool report = false;
        ~Probe()
        {
            r->destroyed = true;
            if (report && r->settled && r->error == "not completed: evaluator replaced")
                std::printf ("%s settled and destroyed at unload\n", r->name);
            std::fflush (stdout);
        }
    };
    auto* r = new Retiree();
    r->name = name;
    std::vector<WebViewDriver::EvalCallback> waiting;
    {
        auto probe = std::make_shared<Probe>();
        probe->r = r;
        probe->report = reportAtUnload;
        r->fn = detail::keepUndefined (
            [probe, &waiting] (const juce::String&, WebViewDriver::EvalCallback cb) { waiting.push_back (std::move (cb)); },
            [] { return juce::String ("N"); },
            [] (int, std::function<void()>) {});
    }
    r->fn.target<detail::KeepUndefined>()->asWritten ("stuck()", [r] (bool, juce::var, juce::String e)
    {
        r->settled = true;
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
    Retiree* outlives = nullptr;
    {
        juce::ScopedJuceInitialiser_GUI init;
        auto* refused = makeRetiree ("refused");
        outlives = makeRetiree ("outlives");
        retireOnWorker (std::move (refused->fn), [] (std::function<void()> f) { f = nullptr; return false; });
        check (! refused->settled, "an evaluator whose release JUCE refused is held");
    } // JUCE shuts down: the drain releases it
    check (isHeld() == false, "JUCE's shutdown released what was held");

    // A bridge that outlives JUCE stops: no MessageManager, no WebView.
    detail::retireEvaluator (std::move (outlives->fn), "not completed: evaluator replaced");
    check (outlives->settled && outlives->error == "not completed: evaluator replaced",
           "an evaluator retired after JUCE shut down is settled at once");
    check (outlives->destroyed, "and destroyed at once");

    Retiree* lostAtShutdown = nullptr;
    {
        juce::ScopedJuceInitialiser_GUI init;
        auto* late = new RetiresDuringShutdown();
        late->r = lostAtShutdown = makeRetiree ("lost"); // registers this run's drain, after `late`
    } // `late` retires it after the drain ran, and the release is lost
    check (! lostAtShutdown->settled && isHeld(), "a release lost at JUCE's shutdown leaves the evaluator held");

    Retiree* atUnload = nullptr;
    {
        juce::ScopedJuceInitialiser_GUI init;
        auto* late = new RetiresDuringShutdown();
        auto* next = makeRetiree ("next"); // JUCE again: this run's drain
        late->r = atUnload = makeRetiree ("unload", true);

        // The release lost at the last shutdown no longer counts as in flight.
        std::vector<std::function<void()>> posted;
        retireOnWorker (std::move (next->fn), [&posted] (std::function<void()> f) { posted.push_back (std::move (f)); return true; });
        check (posted.size() == 1, "after JUCE starts again, a worker retirement posts a release");
        if (! posted.empty())
            posted[0](); // the message thread runs it
        check (next->settled && lostAtShutdown->settled, "which releases what the lost release left held");
    } // `late` retires `atUnload` after the drain ran, and the release is lost
    check (! atUnload->settled && isHeld(), "a release lost at the last shutdown leaves the evaluator held at exit");

    std::printf ("%d failed\n", failures);
    std::fflush (stdout);
    return failures == 0 ? 0 : 1;
    // Static destruction: RetiredEvaluatorsAtUnload releases `atUnload`, which prints
    // "unload settled and destroyed at unload".
}
