/*
  ==============================================================================
    HostedMain.cpp  (module: juce_webview_driver — hosted WebView fixture only)

    Catch2 entry point of webview_driver_hosted_tests, which create a real
    juce::WebBrowserComponent. On Linux that component runs WebKitGTK in a child
    process: JUCE starts it by executing this binary with
    --juce-gtkwebkitfork-child, and does so only for what it considers a
    standalone app. A test runner has no JUCEApplication, so it says it is one and
    serves the child itself.

    On Linux, `--wvd-subreaper <deadline ms> <catch2 arguments...>` makes this
    process a child subreaper that runs the tests named by the arguments in a
    fresh copy of the binary (the workload); with `--exec <path> <arguments...>`
    in place of the catch2 arguments, the workload is that program (the hosted
    test runner, ChildRun.cpp, runs its client scripts this way). Every process the workload starts
    stays below the subreaper however its parent dies, and on every way out (the
    workload exits, crashes or overruns the deadline, the subreaper is told to
    stop or its parent dies) the subreaper kills and reaps all of them, within a
    bounded time. It exits with:
      0    the workload passed and left nothing behind;
      1-119 the workload's own failing exit code;
      120  the workload died of a signal;
      121  the deadline passed (the workload was killed);
      122  the workload passed but left processes behind (killed);
      123  the subreaper could not start (or, with --exec, exec the program);
      124  something below it would not die within the kill deadline;
      125  the subreaper was told to stop.
    It uses no JUCE: nothing of the workload's GUI stack runs in it.
  ==============================================================================
*/

#define CATCH_CONFIG_RUNNER
#include <catch2/catch_session.hpp>
#include <juce_gui_extra/juce_gui_extra.h>

#if JUCE_LINUX || JUCE_BSD
extern "C" int juce_gtkWebkitMain (int argc, const char* const* argv);
#endif

#if JUCE_LINUX
 #include <algorithm>
 #include <cerrno>
 #include <csignal>
 #include <cstdio>
 #include <cstdlib>
 #include <cstring>
 #include <ctime>
 #include <dirent.h>
 #include <fcntl.h>
 #include <sys/prctl.h>
 #include <sys/wait.h>
 #include <unistd.h>
 #include <vector>

namespace
{
volatile std::sig_atomic_t stopRequested = 0;

long long nowMs()
{
    timespec t {};
    clock_gettime (CLOCK_MONOTONIC, &t);
    return (long long) t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

void pauseMs (long ms)
{
    timespec t { ms / 1000, (ms % 1000) * 1000000L };
    nanosleep (&t, nullptr);
}

struct Child { pid_t pid; char state; };

/** This process's own children, zombies included, read from /proc. Until this
    process reaps one, its pid cannot be reused, so it is safe to signal. */
std::vector<Child> ownChildren()
{
    std::vector<Child> out;
    if (auto* dir = opendir ("/proc"))
    {
        while (auto* entry = readdir (dir))
        {
            const auto pid = (pid_t) std::atoi (entry->d_name);
            if (pid <= 0)
                continue;
            char path[64], buf[1024] = {};
            std::snprintf (path, sizeof (path), "/proc/%d/stat", (int) pid);
            if (auto* f = std::fopen (path, "r"))
            {
                const auto n = std::fread (buf, 1, sizeof (buf) - 1, f);
                std::fclose (f);
                buf[n] = 0;
                char state = 0;
                int ppid = 0;
                if (const auto* close = std::strrchr (buf, ')'); close != nullptr
                    && std::sscanf (close + 1, " %c %d", &state, &ppid) == 2 && ppid == (int) getpid())
                    out.push_back ({ pid, state });
            }
        }
        closedir (dir);
    }
    return out;
}

int runAsSubreaper (int argc, char* argv[])
{
    if (argc < 4)
        return 123;
    const bool exec = std::strcmp (argv[3], "--exec") == 0;
    if (exec && argc < 5)
        return 123;
    const long long deadline = nowMs() + std::atoll (argv[2]);

    struct sigaction stop {};
    stop.sa_handler = [] (int) { stopRequested = 1; };
    sigemptyset (&stop.sa_mask);
    sigset_t stopSignals;
    sigemptyset (&stopSignals);
    for (auto sig : { SIGTERM, SIGINT, SIGHUP })
    {
        sigaction (sig, &stop, nullptr);
        sigaddset (&stopSignals, sig);
    }
    // Told to stop however the parent left them: a blocked one would never
    // arrive (and a pending one arrives here, before anything starts).
    sigprocmask (SIG_UNBLOCK, &stopSignals, nullptr);

    // Stop when the test that started this process dies.
    if (prctl (PR_SET_CHILD_SUBREAPER, 1) != 0 || prctl (PR_SET_PDEATHSIG, SIGTERM) != 0 || getppid() == 1)
        return 123;

    std::vector<char*> workloadArgs { argv[0] };
    workloadArgs.insert (workloadArgs.end(), argv + 3, argv + argc);
    workloadArgs.push_back (nullptr);

    // --exec: a byte down this pipe (closed by a successful exec) says the
    // exec failed, so nothing started.
    int execFailed[2] = { -1, -1 };
    if (exec && pipe2 (execFailed, O_CLOEXEC) != 0)
        return 123;

    // Told to stop before the workload starts: start nothing. The stop signals
    // wait from this check until fork() has returned, so one is either seen
    // here or arrives after the workload exists (and the wait below kills it).
    sigprocmask (SIG_BLOCK, &stopSignals, nullptr);
    if (stopRequested)
        return 125;
    const auto workload = fork();
    if (workload == 0)
    {
        signal (SIGTERM, SIG_DFL);
        signal (SIGINT, SIG_DFL);
        signal (SIGHUP, SIG_DFL);
        sigprocmask (SIG_UNBLOCK, &stopSignals, nullptr);
        prctl (PR_SET_PDEATHSIG, 0);
        if (exec)
        {
            close (execFailed[0]);
            execv (argv[4], argv + 4);
            const char failed = 1;
            [[maybe_unused]] const auto written = write (execFailed[1], &failed, 1);
        }
        else
        {
            execv ("/proc/self/exe", workloadArgs.data());
        }
        _exit (127);
    }
    sigprocmask (SIG_UNBLOCK, &stopSignals, nullptr);
    if (workload < 0)
        return 123;
    if (exec)
    {
        close (execFailed[1]);
        char failed = 0;
        ssize_t got;
        while ((got = read (execFailed[0], &failed, 1)) < 0 && errno == EINTR) {}
        close (execFailed[0]);
        if (got == 1)
        {
            // It exits at once; a stop signal (no SA_RESTART) must not leave it unreaped.
            while (waitpid (workload, nullptr, 0) < 0 && errno == EINTR) {}
            return 123;
        }
    }

    // Wait for the workload, reaping the orphans that come here meanwhile.
    int result = -1;
    while (result < 0 && ! stopRequested && nowMs() < deadline)
    {
        int status = 0;
        const auto p = waitpid (-1, &status, WNOHANG);
        if (p == workload)
            result = WIFEXITED (status) ? std::min (WEXITSTATUS (status), 119) : 120;
        else if (p <= 0)
            pauseMs (20);
    }
    if (result < 0)
        result = stopRequested ? 125 : 121;

    // Kill and reap everything still below, the workload too if it is still running.
    // Only this process's own unreaped children are signalled (their pids cannot be
    // reused before it reaps them), then reaped; as a subreaper it then adopts their
    // orphans, which the next round signals. A zombie with live threads (its main
    // thread exited) is signalled too: that ends the rest of its threads.
    const auto killDeadline = nowMs() + 10000;
    for (;;)
    {
        for (const auto& child : ownChildren())
        {
            if (child.state != 'Z' && result == 0)
                result = 122;
            kill (child.pid, SIGKILL);
        }

        int status = 0;
        pid_t p;
        while ((p = waitpid (-1, &status, WNOHANG)) > 0) {}
        if (p < 0 && errno == ECHILD)
            return result;
        if (nowMs() >= killDeadline)
            return 124;
        pauseMs (20);
    }
}
} // namespace
#endif

int main (int argc, char* argv[])
{
   #if JUCE_LINUX
    if (argc >= 2 && std::strcmp (argv[1], "--wvd-subreaper") == 0)
        return runAsSubreaper (argc, argv);
   #endif

   #if JUCE_LINUX || JUCE_BSD
    if (argc >= 2 && juce::String (argv[1]) == "--juce-gtkwebkitfork-child")
        return juce_gtkWebkitMain (argc, argv);

    juce::JUCEApplicationBase::createInstance = [] () -> juce::JUCEApplicationBase* { return nullptr; };
   #endif

    juce::ScopedJuceInitialiser_GUI juceInit;
    return Catch::Session().run (argc, argv);
}
