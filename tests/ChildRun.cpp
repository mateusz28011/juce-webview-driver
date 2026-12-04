/*
  ==============================================================================

    ChildRun.cpp  (juce_webview_driver tests)

    See ChildRun.h. Plain platform APIs, no JUCE: kept apart from the test file
    so that <windows.h> stays out of it.

  ==============================================================================
*/

#include "ChildRun.h"

#include <atomic>
#include <chrono>
#include <mutex>
#include <thread>

#if defined (_WIN32)
 #ifndef NOMINMAX
  #define NOMINMAX
 #endif
 #ifndef WIN32_LEAN_AND_MEAN
  #define WIN32_LEAN_AND_MEAN
 #endif
 #include <windows.h>
#else
 #include <cerrno>
 #include <csignal>
 #include <fcntl.h>
 #include <map>
 #include <poll.h>
 #include <spawn.h>
 #include <sys/types.h>
 #include <sys/wait.h>
 #include <unistd.h>
 #if defined (__APPLE__)
  #include <sys/sysctl.h>
 #endif
extern char** environ;
#endif

namespace wvd_tests
{
namespace
{
using Clock = std::chrono::steady_clock;

Clock::time_point after (int ms) { return Clock::now() + std::chrono::milliseconds (ms); }
void nap (int ms) { std::this_thread::sleep_for (std::chrono::milliseconds (ms)); }

// What the reader thread shares with the runner.
struct Output
{
    std::mutex mutex;
    std::string text;
    std::atomic<bool> eof { false }, cancel { false };

    void append (const char* data, size_t n)
    {
        std::lock_guard<std::mutex> lk (mutex);
        text.append (data, n);
    }
};

// Waits for EOF (bounded), then stops the reader, which polls `cancel`, and joins it.
void finishReading (Output& out, std::thread& reader, ChildRun& run)
{
    const auto deadline = after (kChildDrainWaitMs);
    while (! out.eof && Clock::now() < deadline)
        nap (5);
    out.cancel = true;
    reader.join();
    run.collected = out.eof;
    std::lock_guard<std::mutex> lk (out.mutex);
    run.output = out.text;
}

#if defined (_WIN32)
std::wstring widen (const std::string& s)
{
    if (s.empty()) return {};
    const int n = MultiByteToWideChar (CP_UTF8, 0, s.data(), (int) s.size(), nullptr, 0);
    std::wstring w ((size_t) n, L'\0');
    MultiByteToWideChar (CP_UTF8, 0, s.data(), (int) s.size(), w.data(), n);
    return w;
}

// One argument as CommandLineToArgvW reads it back.
std::wstring quote (const std::wstring& a)
{
    if (! a.empty() && a.find_first_of (L" \t\n\v\"") == std::wstring::npos)
        return a;
    std::wstring r = L"\"";
    for (auto it = a.begin();; ++it)
    {
        size_t slashes = 0;
        while (it != a.end() && *it == L'\\') { ++it; ++slashes; }
        if (it == a.end()) { r.append (slashes * 2, L'\\'); break; }
        if (*it == L'"')   { r.append (slashes * 2 + 1, L'\\'); r.push_back (*it); }
        else               { r.append (slashes, L'\\'); r.push_back (*it); }
    }
    r.push_back (L'"');
    return r;
}

DWORD activeProcesses (HANDLE job)
{
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info {};
    if (! QueryInformationJobObject (job, JobObjectBasicAccountingInformation, &info, sizeof (info), nullptr))
        return 1;
    return info.ActiveProcesses;
}
#elif defined (__APPLE__)
struct Proc { pid_t pid, ppid; long long started; bool zombie; };

// Every process (pid, parent, start time in microseconds), from the kernel's table.
std::vector<Proc> allProcesses()
{
    int mib[] = { CTL_KERN, KERN_PROC, KERN_PROC_ALL, 0 };
    for (int attempt = 0; attempt < 4; ++attempt)
    {
        size_t size = 0;
        if (sysctl (mib, 4, nullptr, &size, nullptr, 0) != 0)
            return {};
        std::vector<kinfo_proc> procs (size / sizeof (kinfo_proc) + 64);
        size = procs.size() * sizeof (kinfo_proc);
        if (sysctl (mib, 4, procs.data(), &size, nullptr, 0) != 0)
        {
            if (errno == ENOMEM)
                continue; // the table grew meanwhile
            return {};
        }
        std::vector<Proc> out;
        for (size_t i = 0; i < size / sizeof (kinfo_proc); ++i)
        {
            const auto& p = procs[i];
            out.push_back ({ p.kp_proc.p_pid, p.kp_eproc.e_ppid,
                             (long long) p.kp_proc.p_starttime.tv_sec * 1000000 + p.kp_proc.p_starttime.tv_usec,
                             p.kp_proc.p_stat == SZOMB });
        }
        return out;
    }
    return {};
}

// macOS has no subreaper: the child's descendants are found by their parent
// pids, at every poll while the child runs and once more before the kill, and
// remembered with their start times (a reused pid is never signalled). One
// that a dying parent orphans before any poll saw it is not found.
struct Descendants
{
    std::map<pid_t, long long> known; // pid -> start time

    void track (pid_t root)
    {
        const auto procs = allProcesses();
        std::multimap<pid_t, const Proc*> byParent;
        std::map<pid_t, const Proc*> byPid;
        for (const auto& p : procs)
        {
            byParent.emplace (p.ppid, &p);
            byPid.emplace (p.pid, &p);
        }
        std::vector<pid_t> todo;
        if (root > 0)
            todo.push_back (root);
        for (const auto& [pid, started] : known)
            if (auto it = byPid.find (pid); it != byPid.end() && it->second->started == started)
                todo.push_back (pid);
        while (! todo.empty())
        {
            const auto parent = todo.back();
            todo.pop_back();
            for (auto [it, end] = byParent.equal_range (parent); it != end; ++it)
                if (known.emplace (it->second->pid, it->second->started).second)
                    todo.push_back (it->second->pid);
        }
    }

    // The known ones still running (a zombie has ended).
    std::vector<pid_t> alive() const
    {
        std::vector<pid_t> out;
        if (known.empty())
            return out;
        for (const auto& p : allProcesses())
            if (auto it = known.find (p.pid); it != known.end() && it->second == p.started && ! p.zombie)
                out.push_back (p.pid);
        return out;
    }
};
#endif
} // namespace

ChildRun runChildTree (const std::vector<std::string>& args, int timeoutMs, const std::function<void()>& idle)
{
    return runChildTree (args, timeoutMs, idle, nullptr, 0);
}

ChildRun runChildTree (const std::vector<std::string>& args, int timeoutMs, const std::function<void()>& idle,
                       const StartSignal& started, int startBudgetMs)
{
    ChildRun run;
    if (args.empty())
        return run;
    auto wait = [&idle] { if (idle) idle(); else nap (5); };
    Output out;

    // The run's deadline: timeoutMs from the launch, or with a start signal,
    // startBudgetMs from the launch until the signal and timeoutMs from it.
    Clock::time_point launched, deadline;
    bool signalled = false;
    auto launch = [&]
    {
        launched = Clock::now();
        deadline = after (started ? startBudgetMs : timeoutMs);
    };
    auto expired = [&]
    {
        if (started && ! signalled)
        {
            std::string sofar;
            {
                std::lock_guard<std::mutex> lk (out.mutex);
                sofar = out.text;
            }
            if (started (sofar))
            {
                signalled = true;
                run.signalledAfterMs = (int) std::chrono::duration_cast<std::chrono::milliseconds> (Clock::now() - launched).count();
                deadline = after (timeoutMs);
            }
        }
        return Clock::now() >= deadline;
    };
    // Once the whole output is read: a child that printed its start line and
    // ended at once may have done so after the last check above.
    auto recheckSignal = [&]
    {
        if (started && ! signalled && started (run.output))
        {
            signalled = true;
            run.signalledAfterMs = (int) std::chrono::duration_cast<std::chrono::milliseconds> (Clock::now() - launched).count();
        }
    };

#if defined (_WIN32)
    SECURITY_ATTRIBUTES inherit { sizeof (SECURITY_ATTRIBUTES), nullptr, TRUE };
    HANDLE readEnd = nullptr, writeEnd = nullptr;
    if (! CreatePipe (&readEnd, &writeEnd, &inherit, 0))
        return run;
    SetHandleInformation (readEnd, HANDLE_FLAG_INHERIT, 0);
    HANDLE nul = CreateFileW (L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &inherit, OPEN_EXISTING, 0, nullptr);

    HANDLE job = CreateJobObjectW (nullptr, nullptr);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits {};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE; // a crash of ours ends the tree too
    SetInformationJobObject (job, JobObjectExtendedLimitInformation, &limits, sizeof (limits));

    std::wstring cmd;
    for (const auto& a : args)
        cmd += (cmd.empty() ? L"" : L" ") + quote (widen (a));

    STARTUPINFOW si {};
    si.cb = sizeof (si);
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = nul;
    si.hStdOutput = writeEnd;
    si.hStdError = writeEnd;
    PROCESS_INFORMATION pi {};
    // Suspended until it is in the job, so nothing it starts escapes the job.
    run.started = job != nullptr
               && CreateProcessW (nullptr, cmd.data(), nullptr, nullptr, TRUE, CREATE_SUSPENDED | CREATE_NO_WINDOW,
                                  nullptr, nullptr, &si, &pi) != FALSE;
    CloseHandle (writeEnd);
    if (nul != INVALID_HANDLE_VALUE) CloseHandle (nul);
    if (! run.started)
    {
        CloseHandle (readEnd);
        if (job != nullptr) CloseHandle (job);
        return run;
    }
    if (! AssignProcessToJobObject (job, pi.hProcess))
        TerminateProcess (pi.hProcess, 1);
    launch();
    ResumeThread (pi.hThread);
    CloseHandle (pi.hThread);

    std::thread reader ([&out, readEnd]
    {
        char buf[4096];
        while (! out.cancel)
        {
            DWORD available = 0;
            if (! PeekNamedPipe (readEnd, nullptr, 0, nullptr, &available, nullptr)) { out.eof = true; break; } // every writer is gone
            if (available == 0) { nap (5); continue; }
            DWORD got = 0;
            if (! ReadFile (readEnd, buf, available < sizeof (buf) ? available : (DWORD) sizeof (buf), &got, nullptr)) { out.eof = true; break; }
            out.append (buf, got);
        }
    });

    while (! (run.finished = WaitForSingleObject (pi.hProcess, 0) == WAIT_OBJECT_0) && ! expired())
        wait();
    static_cast<void> (expired()); // a child that ended at once still records its start signal

    // The whole job, finished or not: nothing the child started outlives the run.
    TerminateJobObject (job, 1);
    const bool childEnded = WaitForSingleObject (pi.hProcess, (DWORD) kChildKillWaitMs) == WAIT_OBJECT_0;
    const auto treeDeadline = after (kChildKillWaitMs);
    while (activeProcesses (job) != 0 && Clock::now() < treeDeadline)
        nap (5);
    run.terminated = childEnded && activeProcesses (job) == 0;
    if (run.finished)
    {
        DWORD code = 0;
        GetExitCodeProcess (pi.hProcess, &code);
        run.exitCode = (int) code;
    }

    finishReading (out, reader, run);
    recheckSignal();
    CloseHandle (readEnd);
    CloseHandle (pi.hProcess);
    CloseHandle (job);
#else
    int fds[2];
    if (pipe (fds) != 0)
        return run;
    // Neither end leaks into a process this test spawns elsewhere (the WebView's);
    // dup2 gives the child its own inheritable copy.
    fcntl (fds[0], F_SETFD, FD_CLOEXEC);
    fcntl (fds[1], F_SETFD, FD_CLOEXEC);

    posix_spawn_file_actions_t actions;
    posix_spawn_file_actions_init (&actions);
    posix_spawn_file_actions_addopen (&actions, 0, "/dev/null", O_RDONLY, 0);
    posix_spawn_file_actions_adddup2 (&actions, fds[1], 1);
    posix_spawn_file_actions_adddup2 (&actions, fds[1], 2);
    posix_spawnattr_t attrs;
    posix_spawnattr_init (&attrs);
    posix_spawnattr_setflags (&attrs, POSIX_SPAWN_SETPGROUP);
    posix_spawnattr_setpgroup (&attrs, 0); // a group of its own, led by the child

   #if defined (__linux__)
    // This binary as a child subreaper (HostedMain.cpp) that runs args: every
    // process below it stays below it however its parent dies, and it kills them
    // all when the child ends or it is told to stop. Its own deadline comes
    // after this runner's.
    std::vector<std::string> spawned { "/proc/self/exe", "--wvd-subreaper",
                                       std::to_string (timeoutMs + (started ? startBudgetMs : 0) + 60000), "--exec" };
    spawned.insert (spawned.end(), args.begin(), args.end());
   #else
    const auto& spawned = args;
   #endif
    std::vector<char*> argv;
    for (const auto& a : spawned)
        argv.push_back (const_cast<char*> (a.c_str()));
    argv.push_back (nullptr);
    pid_t pid = 0;
    launch();
    run.started = posix_spawn (&pid, spawned[0].c_str(), &actions, &attrs, argv.data(), environ) == 0;
    posix_spawn_file_actions_destroy (&actions);
    posix_spawnattr_destroy (&attrs);
    close (fds[1]);
    if (! run.started)
    {
        close (fds[0]);
        return run;
    }

    std::thread reader ([&out, fd = fds[0]]
    {
        char buf[4096];
        while (! out.cancel)
        {
            pollfd p { fd, POLLIN, 0 };
            const int ready = poll (&p, 1, 20);
            if (ready < 0 && errno == EINTR) continue;
            if (ready <= 0) continue;
            const auto got = read (fd, buf, sizeof (buf));
            if (got > 0) { out.append (buf, (size_t) got); continue; }
            if (got < 0 && errno == EINTR) continue;
            out.eof = true; // 0: every writer is gone
            break;
        }
    });

    int status = 0;
    auto reaped = [&] { return waitpid (pid, &status, WNOHANG) == pid; };
    auto groupGone = [pid] { return kill (-pid, 0) != 0 && errno == ESRCH; };
   #if defined (__APPLE__)
    Descendants tree;
   #endif
    bool childEnded = false;
    while (! (childEnded = reaped()) && ! expired())
    {
        wait();
       #if defined (__APPLE__)
        tree.track (pid);
       #endif
    }
    static_cast<void> (expired()); // a child that ended at once still records its start signal
    const auto treeDeadline = after (2 * kChildKillWaitMs);

   #if defined (__linux__)
    // The subreaper ends everything below it, on its own once the child ends
    // or when told to stop; its exit code says how (HostedMain.cpp). It takes
    // at most kChildKillWaitMs to kill; past that (and a second), a SIGKILL of
    // its group is the last resort, which has the rest of the budget.
    if (! childEnded)
        kill (pid, SIGTERM);
    const auto stopDeadline = after (kChildKillWaitMs + 1000);
    while (! childEnded && ! (childEnded = reaped()) && Clock::now() < stopDeadline)
        nap (2);
    if (! childEnded)
    {
        kill (-pid, SIGKILL);
        while (! (childEnded = reaped()) && Clock::now() < treeDeadline)
            nap (2);
    }
    const int code = childEnded && WIFEXITED (status) ? WEXITSTATUS (status) : -1;
    // Stopped before it installed its handler: it started nothing yet.
    const bool stoppedEarly = childEnded && WIFSIGNALED (status) && WTERMSIG (status) == SIGTERM;
    if (code == 123)
        run.started = false; // the subreaper could not start the child (or exec it)
    run.finished = (code >= 0 && code <= 120) || code == 122;
    if (run.finished)
        run.exitCode = code == 122 ? 0 : code == 120 ? 128 : code; // 120: it died of a signal
    while (! groupGone() && Clock::now() < treeDeadline)
        nap (5);
    run.terminated = ((code >= 0 && code != 123 && code != 124) || stoppedEarly) && groupGone();
   #else
    run.finished = childEnded;
    // The whole group and every descendant seen, finished or not: nothing the
    // child started outlives the run. Kills the group and every descendant seen that still runs (a pid that
    // still names the process seen), looking for new ones first: the known
    // ones and, while it is unreaped, the child.
    auto killTree = [&]
    {
       #if defined (__APPLE__)
        tree.track (childEnded ? 0 : pid);
        for (auto descendant : tree.alive())
            kill (descendant, SIGKILL);
       #endif
        kill (-pid, SIGKILL);
    };
    killTree();
    while (! childEnded && ! (childEnded = reaped()) && Clock::now() < treeDeadline)
        nap (2);
    auto treeGone = [&]
    {
       #if defined (__APPLE__)
        killTree(); // one started meanwhile is killed too
        if (! tree.alive().empty())
            return false;
       #endif
        return groupGone();
    };
    while (! treeGone() && Clock::now() < treeDeadline)
        nap (5);
    run.terminated = childEnded && treeGone();
    if (run.finished)
        run.exitCode = WIFEXITED (status) ? WEXITSTATUS (status) : 128 + (WIFSIGNALED (status) ? WTERMSIG (status) : 0);
   #endif

    finishReading (out, reader, run);
    recheckSignal();
    close (fds[0]);
#endif
    return run;
}

bool processGone (long pid, int waitMs)
{
#if defined (_WIN32)
    HANDLE h = OpenProcess (SYNCHRONIZE, FALSE, (DWORD) pid);
    if (h == nullptr)
        return true;
    const bool gone = WaitForSingleObject (h, (DWORD) waitMs) == WAIT_OBJECT_0;
    CloseHandle (h);
    return gone;
#else
    const auto deadline = after (waitMs);
    for (;;)
    {
        if (kill ((pid_t) pid, 0) != 0 && errno == ESRCH)
            return true;
        if (Clock::now() >= deadline)
            return false;
        nap (5);
    }
#endif
}

} // namespace wvd_tests
