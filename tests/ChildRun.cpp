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
 #include <poll.h>
 #include <spawn.h>
 #include <sys/types.h>
 #include <sys/wait.h>
 #include <unistd.h>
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
#endif
} // namespace

ChildRun runChildTree (const std::vector<std::string>& args, int timeoutMs, const std::function<void()>& idle)
{
    ChildRun run;
    if (args.empty())
        return run;
    auto wait = [&idle] { if (idle) idle(); else nap (5); };
    Output out;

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

    const auto deadline = after (timeoutMs);
    while (! (run.finished = WaitForSingleObject (pi.hProcess, 0) == WAIT_OBJECT_0) && Clock::now() < deadline)
        wait();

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

    std::vector<char*> argv;
    for (const auto& a : args)
        argv.push_back (const_cast<char*> (a.c_str()));
    argv.push_back (nullptr);
    pid_t pid = 0;
    run.started = posix_spawn (&pid, args[0].c_str(), &actions, &attrs, argv.data(), environ) == 0;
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
    const auto deadline = after (timeoutMs);
    bool childEnded = false;
    while (! (childEnded = reaped()) && Clock::now() < deadline)
        wait();
    run.finished = childEnded;

    // The whole group, finished or not: nothing the child started outlives the run.
    kill (-pid, SIGKILL);
    const auto childDeadline = after (kChildKillWaitMs);
    while (! childEnded && ! (childEnded = reaped()) && Clock::now() < childDeadline)
        nap (2);
    auto groupGone = [pid] { return kill (-pid, 0) != 0 && errno == ESRCH; };
    const auto treeDeadline = after (kChildKillWaitMs);
    while (! groupGone() && Clock::now() < treeDeadline)
        nap (5);
    run.terminated = childEnded && groupGone();
    if (run.finished)
        run.exitCode = WIFEXITED (status) ? WEXITSTATUS (status) : 128 + (WIFSIGNALED (status) ? WTERMSIG (status) : 0);

    finishReading (out, reader, run);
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
