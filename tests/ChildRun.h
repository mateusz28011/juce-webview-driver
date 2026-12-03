/*
  ==============================================================================

    ChildRun.h  (juce_webview_driver tests)

    Runs a child process for the hosted fixture's client scripts, owning its
    whole process tree: on POSIX the child leads a process group of its own, on
    Windows it runs in a job object. Whatever the child starts is in that tree,
    so a timeout, or the end of the run, kills all of it, whether or not it
    printed anything, and the output pipe then reaches EOF. Every wait is
    bounded, and the output reader is always joined before runChildTree returns.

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
};

/** Runs args[0] (a path) with args, for at most timeoutMs, calling idle()
    while it waits (the hosted tests pump the message loop there). Then kills
    the whole tree, checks that it ended and joins the output reader. Returns in
    at most timeoutMs + 2 * kChildKillWaitMs + kChildDrainWaitMs plus one idle(). */
ChildRun runChildTree (const std::vector<std::string>& args, int timeoutMs, const std::function<void()>& idle);

/** True once no process with this pid exists (waits up to waitMs). */
bool processGone (long pid, int waitMs);

} // namespace wvd_tests
