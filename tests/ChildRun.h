/*
  ==============================================================================

    ChildRun.h  (juce_webview_driver tests)

    Runs a child process for the hosted fixture's client scripts, owning its
    whole process tree, including processes that leave its process group or
    session (detached): on Windows the child runs in a job object; on Linux under
    a child subreaper (this binary's --wvd-subreaper mode, HostedMain.cpp); on
    macOS it leads a process group of its own and its descendants are tracked by
    their parent pids while it runs (one orphaned before a poll sees it is
    missed). A timeout, or the end of the run, kills all of it, whether or not
    it printed anything, and the output pipe then reaches EOF. Every wait is
    bounded, and the output reader is always joined before runChildTree returns.
    On Linux, runChildTree works only in the hosted test binary.

  ==============================================================================
*/

#pragma once

#include <functional>
#include <string>
#include <vector>

namespace wvd_tests
{

/** How long the tree may take to end once killed, and how long the output may
    take to reach EOF after that. */
constexpr int kChildKillWaitMs = 10000, kChildDrainWaitMs = 2000;

struct ChildRun
{
    bool started = false;    // the process was launched
    bool finished = false;   // it ended on its own within the timeout
    bool terminated = false; // it and everything it started have ended (killed or not)
    bool collected = false;  // its output was read to EOF
    int exitCode = -1;       // when finished: its exit status
    std::string output;      // stdout and stderr, as far as read
    int signalledAfterMs = -1; // with a start signal: when it was seen, from the launch (-1: never)
};

/** What says a child has started: true once the output read so far, or a file
    it wrote, shows it. */
using StartSignal = std::function<bool (const std::string& outputSoFar)>;

/** Runs args[0] (a path) with args, for at most timeoutMs, calling idle()
    while it waits (the hosted tests pump the message loop there). Then kills
    the whole tree, checks that it ended and joins the output reader. Returns in
    at most timeoutMs + 2 * kChildKillWaitMs + kChildDrainWaitMs plus one idle(). */
ChildRun runChildTree (const std::vector<std::string>& args, int timeoutMs, const std::function<void()>& idle);

/** As above, but timeoutMs counts from the start signal, which the child has up
    to startBudgetMs to give (a cold start of a runtime on a busy machine can
    take seconds); without it by then, the run ends there, as at a timeout. So
    how long the child takes to start does not count against what is tested
    once it runs. Returns in at most startBudgetMs + timeoutMs + 2 *
    kChildKillWaitMs + kChildDrainWaitMs plus one idle(). */
ChildRun runChildTree (const std::vector<std::string>& args, int timeoutMs, const std::function<void()>& idle,
                       const StartSignal& started, int startBudgetMs);

/** True once no process with this pid exists (waits up to waitMs). */
bool processGone (long pid, int waitMs);

} // namespace wvd_tests
