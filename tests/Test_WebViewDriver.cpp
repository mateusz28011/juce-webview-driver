/*
  ==============================================================================
    Test_WebViewDriver.cpp  (module: juce_webview_driver)

    Catch2 tests for the C++ bridge — the loopback server, protocol, auth gate,
    discovery publishing, port scanning and sink fan-out. Deliberately uses ONLY
    the module's public header + JUCE + Catch2 (no host-app headers) so it builds
    and runs both inside the host repo and standalone after OSS extraction.

    The tests drive the bridge over a real 127.0.0.1 socket and pump the message
    loop, because eval/bounds/shot replies are marshalled to the message thread.
    A custom main (TestMain.cpp / the host's Catch2Main.cpp) provides the JUCE
    GUI initialiser, so MessageManager exists.
  ==============================================================================
*/

#include <juce_webview_driver/juce_webview_driver.h>

#if WEBVIEW_DRIVER_ENABLED

#include <juce_webview_driver/detail/EvalCompletion.h> // keepUndefined (WebView2 undefined vs null)
#include <juce_webview_driver/detail/Screenshot.h> // computeCropPx (pure crop geometry)
#include "EvalCompletionCorpus.h"
#include "reference/EvalCompletion_afd313f.h" // keepUndefined as of commit afd313f

#include <catch2/catch_test_macros.hpp>
#include <juce_core/juce_core.h>
#include <juce_events/juce_events.h>

#include <atomic>
#include <chrono>
#include <clocale>
#include <cstdio>
#include <cstring>
#include <future>
#include <limits>
#include <map>
#include <regex>
#include <memory>
#include <string>
#include <thread>
#include <vector>

#if ! JUCE_WINDOWS
 #include <sys/socket.h> // shutdown(SHUT_WR): a client half-closing its side
 #include <sys/stat.h>   // verify the discovery file is written 0600
#endif

using webview_driver::WebViewDriver;

namespace
{
juce::File tempDisc (const juce::String& name)
{
    auto f = juce::File::getSpecialLocation (juce::File::tempDirectory).getChildFile (name);
    f.deleteFile();
    return f;
}

bool sendLine (juce::StreamingSocket& s, const juce::String& json)
{
    const auto line = json + "\n";
    const auto* utf8 = line.toRawUTF8();
    const int   len  = (int) std::strlen (utf8);
    return s.write (utf8, len) == len;
}

// Drain the message queue so callAsync-marshalled eval/bounds replies fire.
// runDispatchLoopUntil only exists when modal loops are permitted (the test
// builds enable it); otherwise just yield — enough for read/sink-thread replies.
void pumpMessages (int ms)
{
   #if JUCE_MODAL_LOOPS_PERMITTED
    juce::MessageManager::getInstance()->runDispatchLoopUntil (ms);
   #else
    juce::Thread::sleep (ms);
   #endif
}

// Pump the message loop (so callAsync-marshalled eval/bounds replies fire) while
// waiting for one newline-delimited reply line, returned unparsed (empty on timeout).
juce::String recvRawLine (juce::StreamingSocket& s, int timeoutMs)
{
    juce::String acc;
    const auto   start = juce::Time::getMillisecondCounter();
    while (juce::Time::getMillisecondCounter() - start < (juce::uint32) timeoutMs)
    {
        pumpMessages (5);
        if (s.waitUntilReady (true, 5) > 0)
        {
            char      buf[8192];
            const int n = s.read (buf, sizeof (buf), false);
            if (n <= 0) break;
            acc += juce::String::fromUTF8 (buf, n);
            const int nl = acc.indexOfChar ('\n');
            if (nl >= 0)
                return acc.substring (0, nl);
        }
    }
    return {};
}

// recvRawLine, parsed as JSON. Returns a void var on timeout.
juce::var recvReply (juce::StreamingSocket& s, int timeoutMs)
{
    return juce::JSON::parse (recvRawLine (s, timeoutMs));
}

// Like recvReply, but for a reply larger than the socket send buffer: the bridge
// writes on the message thread, so if we both pump the loop AND read on this thread,
// a full send buffer deadlocks (writer blocked, reader not draining). Read on a
// separate thread while the main thread pumps — mirrors a real client (reader thread
// separate from the host's message thread).
juce::var recvBigReply (juce::StreamingSocket& s, int timeoutMs)
{
    std::atomic<bool> got { false };
    juce::String      acc;                       // touched only by the reader thread
    std::thread reader ([&s, &got, &acc]()
    {
        while (! got.load())
        {
            if (s.waitUntilReady (true, 20) > 0)
            {
                char      buf[16384];
                const int n = s.read (buf, sizeof (buf), false);
                if (n > 0) { acc += juce::String::fromUTF8 (buf, n); if (acc.containsChar ('\n')) { got.store (true); break; } }
                else if (n < 0) break;
            }
        }
    });

    const auto start = juce::Time::getMillisecondCounter();
    while (! got.load() && juce::Time::getMillisecondCounter() - start < (juce::uint32) timeoutMs)
        pumpMessages (5);

    got.store (true); // release the reader on timeout
    reader.join();
    const int nl = acc.indexOfChar ('\n');
    return nl >= 0 ? juce::JSON::parse (acc.substring (0, nl)) : juce::var();
}

juce::String tokenOf (const juce::File& disc)
{
    return juce::JSON::parse (disc.loadFileAsString()).getProperty ("token", juce::var()).toString();
}

// Read up to `atLeast` newline-delimited JSON frames (recvReply discards anything
// past the first newline, which loses frames that share a TCP read — e.g. several
// replayed sink frames plus the ack).
std::vector<juce::var> recvLines (juce::StreamingSocket& s, int atLeast, int timeoutMs)
{
    std::vector<juce::var> out;
    juce::String acc;
    const auto start = juce::Time::getMillisecondCounter();
    while ((int) out.size() < atLeast && juce::Time::getMillisecondCounter() - start < (juce::uint32) timeoutMs)
    {
        pumpMessages (5);
        if (s.waitUntilReady (true, 5) > 0)
        {
            char      buf[8192];
            const int n = s.read (buf, sizeof (buf), false);
            if (n <= 0) break;
            acc += juce::String::fromUTF8 (buf, n);
            for (int nl; (nl = acc.indexOfChar ('\n')) >= 0; acc = acc.substring (nl + 1))
                out.push_back (juce::JSON::parse (acc.substring (0, nl)));
        }
    }
    return out;
}

// Incremental NDJSON reader for tests that interleave reading with other work.
struct LineReader
{
    juce::String acc;

    // Reads whatever is available (waiting up to waitMs) and returns complete frames.
    std::vector<juce::var> poll (juce::StreamingSocket& s, int waitMs = 5)
    {
        std::vector<juce::var> out;
        if (s.waitUntilReady (true, waitMs) > 0)
        {
            char      buf[16384];
            const int n = s.read (buf, sizeof (buf), false);
            if (n > 0) acc += juce::String::fromUTF8 (buf, n);
        }
        for (int nl; (nl = acc.indexOfChar ('\n')) >= 0; acc = acc.substring (nl + 1))
            out.push_back (juce::JSON::parse (acc.substring (0, nl)));
        return out;
    }
};

// True once the peer has closed the connection (EOF) within timeoutMs. Any data
// that arrives first is drained and ignored.
bool waitForPeerClose (juce::StreamingSocket& s, int timeoutMs)
{
    const auto start = juce::Time::getMillisecondCounter();
    while (juce::Time::getMillisecondCounter() - start < (juce::uint32) timeoutMs)
    {
        const int ready = s.waitUntilReady (true, 50);
        if (ready < 0) return true;
        if (ready == 0) continue;
        char      buf[4096];
        const int n = s.read (buf, sizeof (buf), false);
        if (n <= 0) return true;
    }
    return false;
}

std::u16string repeatU16 (char16_t c, size_t n) { return std::u16string (n, c); }

juce::String fromU16 (const std::u16string& s)
{
    return juce::String (juce::CharPointer_UTF16 (reinterpret_cast<const juce::CharPointer_UTF16::CharType*> (s.c_str())));
}

// The page side of eval_big's contract, emulated in C++ (UTF-16 strings, like JS):
// it answers the host's init / chunk / cleanup scripts, identified by the marker
// comment the host prefixes them with, the way the injected JS would.
struct FakeBigPage
{
    std::function<std::u16string (const juce::String& expression)> valueOf;
    std::map<juce::String, std::u16string> store;  // window.__webviewDriverBig
    std::vector<juce::String> initScripts;
    int  cleanups       = 0;
    int  truncateChunk  = 0;     // drop this many units from every chunk (a broken page)
    bool dropValue      = false; // forget the value after init (a page reload)

    void eval (const juce::String& js, const WebViewDriver::EvalCallback& cb)
    {
        if (js.startsWith ("/*eval_big:init "))
        {
            initScripts.push_back (js);
            const auto key  = js.fromFirstOccurrenceOf ("init ", false, false).upToFirstOccurrenceOf ("*/", false, false);
            const auto expr = js.fromFirstOccurrenceOf ("})((function(){return (\n", false, false).upToLastOccurrenceOf ("\n);})())", false, false);
            const auto v    = valueOf (expr);
            if (! dropValue) store[key] = v;
            cb (true, juce::var ((int) v.size()), {});
        }
        else if (js.startsWith ("/*eval_big:chunk "))
        {
            const auto header = js.fromFirstOccurrenceOf ("chunk ", false, false).upToFirstOccurrenceOf ("*/", false, false);
            const auto key    = header.upToFirstOccurrenceOf (" ", false, false);
            const auto o      = (size_t) header.fromFirstOccurrenceOf (" ", false, false).getIntValue();
            auto it = store.find (key);
            if (it == store.end()) { cb (true, juce::var(), {}); return; } // `return null`

            const auto& s = it->second;
            size_t e = juce::jmin (o + 60000, s.size());
            if (e < s.size() && e - o > 1 && s[e - 1] >= 0xD800 && s[e - 1] <= 0xDBFF) --e;
            auto r = s.substr (o, e - o);
            r.resize (r.size() - juce::jmin (r.size(), (size_t) truncateChunk));
            if (e >= s.size()) store.erase (it);
            cb (true, juce::var (fromU16 (r)), {});
        }
        else if (js.startsWith ("/*eval_big:free "))
        {
            ++cleanups;
            store.erase (js.fromFirstOccurrenceOf ("free ", false, false).upToFirstOccurrenceOf ("*/", false, false));
            cb (true, juce::var (0), {});
        }
        else
        {
            cb (false, juce::var(), "unexpected script");
        }
    }
};

// Connect a client and authenticate it (so subsequent ops are served).
std::unique_ptr<juce::StreamingSocket> authedClient (int port, const juce::String& token)
{
    auto c = std::make_unique<juce::StreamingSocket>();
    REQUIRE (c->connect ("127.0.0.1", port, 1000));
    REQUIRE (sendLine (*c, "{\"id\":1,\"op\":\"auth\",\"token\":\"" + token + "\"}"));
    const auto r = recvReply (*c, 2000);
    REQUIRE ((bool) r.getProperty ("ok", false));
    REQUIRE (r.getProperty ("op", juce::var()).toString() == "auth");
    return c;
}
} // namespace

//==============================================================================
TEST_CASE ("WebViewDriver publishes {port,token} to the discovery file, and removes it on stop",
           "[webview_driver][bridge]")
{
    auto disc = tempDisc ("wvd_disc_pub.json");

    WebViewDriver bridge;
    const int port = bridge.start (18931, disc);

    REQUIRE (port != 0);
    REQUIRE (bridge.isRunning());
    REQUIRE (bridge.getPort() == port);
    REQUIRE (disc.existsAsFile());

    const auto v = juce::JSON::parse (disc.loadFileAsString());
    REQUIRE ((int) v.getProperty ("port", 0) == port);
    REQUIRE (v.getProperty ("token", juce::var()).toString().isNotEmpty());
    // Instance identity: module-derived fields are always present; an unset label is omitted.
    REQUIRE ((int) v.getProperty ("pid", 0) > 0);
    REQUIRE (v.getProperty ("processName", juce::var()).toString().isNotEmpty());
    REQUIRE (v.getProperty ("startedAt", juce::var()).toString().isNotEmpty());
    REQUIRE_FALSE (v.hasProperty ("label"));

    bridge.stop();
    REQUIRE_FALSE (bridge.isRunning());
    REQUIRE_FALSE (disc.existsAsFile()); // stop() deletes the discovery file
}

TEST_CASE ("WebViewDriver publishes an embedder-supplied instance label", "[webview_driver][bridge]")
{
    auto disc = tempDisc ("wvd_disc_label.json");
    WebViewDriver bridge;
    bridge.setInstanceLabel ("Track 3 EQ");
    const int port = bridge.start (19101, disc);
    REQUIRE (port != 0);
    REQUIRE (disc.existsAsFile());

    const auto v = juce::JSON::parse (disc.loadFileAsString());
    REQUIRE (v.getProperty ("label", juce::var()).toString() == "Track 3 EQ");
    REQUIRE ((int) v.getProperty ("pid", 0) > 0);

    bridge.stop();
}

TEST_CASE ("WebViewDriver names each start with a fresh instanceId, in the record and in hello",
           "[webview_driver][bridge]")
{
    // Two editors in one process, one after the other on the same port: pid and
    // port are equal, so only the per-start instanceId tells the bridges apart.
    auto disc = tempDisc ("wvd_disc_instance_id.json");
    juce::String ids[2];
    int ports[2] {};
    for (int i = 0; i < 2; ++i)
    {
        WebViewDriver bridge;
        ports[i] = bridge.start (19111, disc);
        REQUIRE (ports[i] != 0);
        const auto rec = juce::JSON::parse (disc.loadFileAsString());
        ids[i] = rec.getProperty ("instanceId", juce::var()).toString();
        REQUIRE (ids[i].length() == 32);

        auto c = authedClient (ports[i], tokenOf (disc));
        REQUIRE (sendLine (*c, R"({"id":60,"op":"hello"})"));
        const auto r = recvReply (*c, 2000);
        REQUIRE ((bool) r.getProperty ("ok", false));
        REQUIRE (r.getProperty ("instanceId", juce::var()).toString() == ids[i]);
        c->close();
        bridge.stop();
    }
    REQUIRE (ports[0] == ports[1]);
    REQUIRE (ids[0] != ids[1]);
}

// Restores LC_NUMERIC when it leaves scope, a failed REQUIRE included.
struct NumericLocaleGuard
{
    NumericLocaleGuard()
    {
        const char* current = std::setlocale (LC_NUMERIC, nullptr);
        saved = current != nullptr ? current : "C";
    }
    ~NumericLocaleGuard() { std::setlocale (LC_NUMERIC, saved.c_str()); }
    NumericLocaleGuard (const NumericLocaleGuard&) = delete;
    NumericLocaleGuard& operator= (const NumericLocaleGuard&) = delete;
    std::string saved;
};

// Switch LC_NUMERIC to a locale whose decimal separator is a comma. Returns the
// name used, or an empty string when none of the candidates is installed.
static std::string useDecimalCommaLocale()
{
    for (const char* name : { "de_DE.UTF-8", "de_DE.utf8", "de_DE", "de_DE.ISO8859-1", "fr_FR.UTF-8", "fr_FR.utf8",
                              "pl_PL.UTF-8", "pl_PL.utf8", "de-DE", "German_Germany.1252", "German" })
        if (std::setlocale (LC_NUMERIC, name) != nullptr
            && std::strcmp (std::localeconv()->decimal_point, ",") == 0)
            return name;
    return {};
}

// Needs a decimal-comma locale installed, so it is hidden from a default run (a host
// that compiles this file into its own suite stays green without one). This repo's
// ctest runs it explicitly: webview_driver_tests "[locale]".
TEST_CASE ("WebViewDriver formats startedAt with a '.' under a decimal-comma locale", "[webview_driver][bridge][.locale]")
{
    auto disc = tempDisc ("wvd_disc_locale.json");
    WebViewDriver bridge;
    int port = 0;
    {
        NumericLocaleGuard guard;
        const auto name = useDecimalCommaLocale();
        INFO ("no decimal-comma locale is installed (on Linux: sudo locale-gen de_DE.UTF-8)");
        REQUIRE_FALSE (name.empty());
        // The fixture holds: printf-style formatting now writes a comma.
        char buf[16] {};
        std::snprintf (buf, sizeof (buf), "%.1f", 1.5);
        INFO ("locale " << name);
        REQUIRE (std::string (buf) == "1,5");
        port = bridge.start (19121, disc);
    }
    REQUIRE (port != 0);
    const auto startedAt = juce::JSON::parse (disc.loadFileAsString()).getProperty ("startedAt", juce::var()).toString();
    bridge.stop();
    INFO (startedAt);
    REQUIRE (std::regex_match (startedAt.toStdString(),
                               std::regex (R"(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}(Z|[+-]\d{2}:\d{2}))")));
}

TEST_CASE ("WebViewDriver requires the session token before serving any op", "[webview_driver][bridge]")
{
    auto disc = tempDisc ("wvd_disc_auth.json");
    WebViewDriver bridge;
    const int port = bridge.start (18941, disc);
    REQUIRE (port != 0);
    const auto token = tokenOf (disc);
    REQUIRE (token.isNotEmpty());

    juce::StreamingSocket c;
    REQUIRE (c.connect ("127.0.0.1", port, 1000));

    // No token -> rejected with "auth required" (op echoed).
    REQUIRE (sendLine (c, R"({"id":1,"op":"ping"})"));
    const auto r1 = recvReply (c, 2000);
    REQUIRE (r1.isObject());
    REQUIRE_FALSE ((bool) r1.getProperty ("ok", true));
    const auto err1 = r1.getProperty ("error", juce::var());
    REQUIRE (err1.getProperty ("code", juce::var()).toString() == "AUTH_REQUIRED");
    REQUIRE (err1.getProperty ("message", juce::var()).toString() == "auth required");

    // Correct token -> served (and the connection is now authenticated).
    REQUIRE (sendLine (c, "{\"id\":2,\"op\":\"ping\",\"token\":\"" + token + "\"}"));
    const auto r2 = recvReply (c, 2000);
    REQUIRE ((bool) r2.getProperty ("ok", false));
    REQUIRE ((int) r2.getProperty ("id", -1) == 2);

    bridge.stop();
}

TEST_CASE ("WebViewDriver rejects an unknown op", "[webview_driver][bridge]")
{
    auto disc = tempDisc ("wvd_disc_unknown.json");
    WebViewDriver bridge;
    const int port = bridge.start (18951, disc);
    REQUIRE (port != 0);
    auto c = authedClient (port, tokenOf (disc));

    REQUIRE (sendLine (*c, R"({"id":9,"op":"frobnicate"})"));
    const auto r = recvReply (*c, 2000);
    REQUIRE_FALSE ((bool) r.getProperty ("ok", true));
    REQUIRE ((int) r.getProperty ("id", -1) == 9); // reply echoes the request id
    REQUIRE (r.getProperty ("op", juce::var()).toString() == "frobnicate"); // ...and the requested op
    const auto unknownErr = r.getProperty ("error", juce::var());
    REQUIRE (unknownErr.getProperty ("code", juce::var()).toString() == "UNKNOWN_OP");
    REQUIRE (unknownErr.getProperty ("message", juce::var()).toString().contains ("unknown op"));

    bridge.stop();
}

// eval + bounds replies are marshalled to the message thread, so they need a
// pumped loop — only meaningful when modal loops are permitted (the test builds
// enable JUCE_MODAL_LOOPS_PERMITTED).
#if JUCE_MODAL_LOOPS_PERMITTED
TEST_CASE ("WebViewDriver eval returns the evaluator result and surfaces its errors",
           "[webview_driver][bridge]")
{
    auto disc = tempDisc ("wvd_disc_eval.json");
    WebViewDriver bridge;
    const int port = bridge.start (18961, disc);
    REQUIRE (port != 0);

    // Fake evaluator: echo the code length, except "boom" which fails.
    bridge.setEvalFunction ([] (const juce::String& code, WebViewDriver::EvalCallback cb)
    {
        if (code == "boom") cb (false, juce::var(), "kaboom");
        else                cb (true, juce::var (code.length()), {});
    });

    auto c = authedClient (port, tokenOf (disc));

    REQUIRE (sendLine (*c, R"({"id":10,"op":"eval","code":"abcd"})"));
    const auto ok = recvReply (*c, 3000);
    REQUIRE ((bool) ok.getProperty ("ok", false));
    REQUIRE ((int) ok.getProperty ("id", -1) == 10);
    REQUIRE ((int) ok.getProperty ("result", -1) == 4);

    REQUIRE (sendLine (*c, R"({"id":11,"op":"eval","code":"boom"})"));
    const auto bad = recvReply (*c, 3000);
    REQUIRE_FALSE ((bool) bad.getProperty ("ok", true));
    REQUIRE ((int) bad.getProperty ("id", -1) == 11);
    const auto badErr = bad.getProperty ("error", juce::var());
    REQUIRE (badErr.getProperty ("code", juce::var()).toString() == "EVAL_ERROR");
    REQUIRE (badErr.getProperty ("message", juce::var()).toString() == "kaboom");

    bridge.stop();
}

// A WebView2 ExecuteScript whose callback never fires: the wrapped evaluator fails
// that eval at its deadline (shortened here) and the bridge answers the next one.
// The deadline belongs to the evals that ask for undefined (they run one at a
// time); a request without keepUndefined has none, as in 0.8.x (see below).
TEST_CASE ("WebViewDriver keeps answering evals after a WebView2 evaluation never completes",
           "[webview_driver][bridge][eval_completion]")
{
    auto disc = tempDisc ("wvd_disc_eval_stuck.json");
    WebViewDriver bridge;
    const int port = bridge.start (18966, disc);
    REQUIRE (port != 0);

    bridge.setEvalFunction (webview_driver::detail::keepUndefined (
        [] (const juce::String& script, WebViewDriver::EvalCallback cb)
        {
            if (script.contains ("never()")) return; // the callback is lost
            cb (true, juce::var (7), {});
        },
        [] { return juce::String ("N"); },
        [] (int, std::function<void()> f) { juce::Timer::callAfterDelay (200, std::move (f)); }));

    auto c = authedClient (port, tokenOf (disc));

    REQUIRE (sendLine (*c, R"j({"id":30,"op":"eval","code":"never()","keepUndefined":true})j"));
    REQUIRE (sendLine (*c, R"j({"id":31,"op":"eval","code":"queued()","keepUndefined":true})j"));
    // Both replies are written at the deadline, often in one read: split them here
    // (recvReply keeps only the first line of what it reads).
    juce::String both;
    const auto start = juce::Time::getMillisecondCounter();
    while (both.indexOfChar ('\n') == both.lastIndexOfChar ('\n') && juce::Time::getMillisecondCounter() - start < 3000)
    {
        pumpMessages (5);
        if (c->waitUntilReady (true, 5) > 0)
        {
            char buf[4096];
            const int n = c->read (buf, sizeof (buf), false);
            if (n <= 0) break;
            both += juce::String::fromUTF8 (buf, n);
        }
    }
    const auto lines = juce::StringArray::fromLines (both.trimEnd());
    REQUIRE (lines.size() == 2);
    const auto stuck  = juce::JSON::parse (lines[0]);
    const auto queued = juce::JSON::parse (lines[1]);
    REQUIRE ((int) stuck.getProperty ("id", -1) == 30);
    REQUIRE_FALSE ((bool) stuck.getProperty ("ok", true));
    REQUIRE (stuck.getProperty ("error", {}).getProperty ("code", {}).toString() == "EVAL_ERROR");
    REQUIRE ((int) queued.getProperty ("id", -1) == 31);
    REQUIRE_FALSE ((bool) queued.getProperty ("ok", true));

    REQUIRE (sendLine (*c, R"j({"id":32,"op":"eval","code":"later()"})j"));
    const auto later = recvReply (*c, 3000);
    REQUIRE ((int) later.getProperty ("id", -1) == 32);
    REQUIRE ((bool) later.getProperty ("ok", false));
    REQUIRE ((int) later.getProperty ("result", -1) == 7);

    bridge.stop();
}

// Recovering `undefined` is opt-in: a request without "keepUndefined" (a 0.8.x
// client) gets WebView2's `null`, as from a 0.8.x host, from one request with the
// script as written; one that asks gets no result.
TEST_CASE ("WebViewDriver recovers an undefined eval result on WebView2 only for a request that asks",
           "[webview_driver][bridge][eval_completion]")
{
    auto disc = tempDisc ("wvd_disc_eval_optin.json");
    WebViewDriver bridge;
    const int port = bridge.start (19301, disc);
    REQUIRE (port != 0);

    std::vector<juce::String> sent;
    bridge.setEvalFunction (webview_driver::detail::keepUndefined (
        [&sent] (const juce::String& script, WebViewDriver::EvalCallback cb)
        {
            sent.push_back (script);
            // WebView2: the tagged request answers its undefined tag, anything
            // else that is undefined arrives as null.
            cb (true, script == "void 0" ? juce::var() : juce::var ("N:u"), {});
        },
        [] { return juce::String ("N"); }));

    auto c = authedClient (port, tokenOf (disc));

    REQUIRE (sendLine (*c, R"j({"id":40,"op":"eval","code":"void 0"})j"));
    const auto legacyLine = recvRawLine (*c, 3000);
    INFO ("legacy reply: " << legacyLine);
    const auto legacy = juce::JSON::parse (legacyLine);
    REQUIRE ((int) legacy.getProperty ("id", -1) == 40);
    REQUIRE ((bool) legacy.getProperty ("ok", false));
    REQUIRE (legacy.getDynamicObject()->hasProperty ("result"));
    CHECK (legacy.getProperty ("result", 1).isVoid());               // "result":null
    CHECK (sent == std::vector<juce::String> { "void 0" });          // as written, once

    REQUIRE (sendLine (*c, R"j({"id":41,"op":"eval","code":"void 0","keepUndefined":true})j"));
    const auto optedIn = recvReply (*c, 3000);
    REQUIRE ((int) optedIn.getProperty ("id", -1) == 41);
    REQUIRE ((bool) optedIn.getProperty ("ok", false));
    CHECK_FALSE (optedIn.getDynamicObject()->hasProperty ("result")); // undefined
    REQUIRE (sent.size() == 2);
    CHECK (sent[1] != "void 0");                                      // the tagged request

    bridge.stop();
}

// connect() run again replaces the evaluator: what the old one owes (an eval_big
// job stuck in WebView2, an eval that asked for undefined and one that did not)
// fails at once, and the old WebView2's late answers dispatch nothing more: the
// eval_big job reads no chunk and sends no cleanup.
TEST_CASE ("WebViewDriver fails the evals a replaced evaluator owes and ignores its late answers",
           "[webview_driver][bridge][eval_completion]")
{
    auto disc = tempDisc ("wvd_disc_eval_replaced.json");
    WebViewDriver bridge;
    const int port = bridge.start (19311, disc);
    REQUIRE (port != 0);

    std::vector<juce::String> oldSent;
    std::vector<WebViewDriver::EvalCallback> oldWaiting;
    bridge.setEvalFunction (webview_driver::detail::keepUndefined (
        [&] (const juce::String& script, WebViewDriver::EvalCallback cb)
        {
            oldSent.push_back (script);
            oldWaiting.push_back (std::move (cb)); // WebView2 never answers in time
        },
        [] { return juce::String ("N"); },
        [] (int, std::function<void()>) {})); // no deadline: only the replacement ends them

    auto c = authedClient (port, tokenOf (disc));
    REQUIRE (sendLine (*c, R"j({"id":50,"op":"eval_big","code":"'x'.repeat(10)"})j"));
    REQUIRE (sendLine (*c, R"j({"id":51,"op":"eval","code":"optedIn()","keepUndefined":true})j"));
    REQUIRE (sendLine (*c, R"j({"id":53,"op":"eval","code":"legacy()"})j"));
    const auto start = juce::Time::getMillisecondCounter();
    while (oldSent.size() < 3 && juce::Time::getMillisecondCounter() - start < 3000)
        pumpMessages (5);
    REQUIRE (oldSent.size() == 3); // eval_big's init, the opted-in eval and the legacy one in flight
    CHECK (oldSent[2] == "legacy()");

    std::vector<juce::String> newSent;
    bridge.setEvalFunction ([&newSent] (const juce::String& script, WebViewDriver::EvalCallback cb)
    {
        newSent.push_back (script);
        cb (true, juce::var (1), {});
    });
    // The eval_big job's cleanup goes to the new evaluator: the same page, as a rule.
    REQUIRE (newSent.size() == 1);
    CHECK (newSent[0].startsWith ("/*eval_big:free k"));

    const auto lines = recvLines (*c, 3, 3000);
    REQUIRE (lines.size() == 3);
    std::map<int, juce::var> byId;
    for (const auto& l : lines)
        byId[(int) l.getProperty ("id", -1)] = l;
    for (const int id : { 50, 51, 53 })
    {
        INFO ("id " << id << ": " << juce::JSON::toString (byId[id], true));
        CHECK_FALSE ((bool) byId[id].getProperty ("ok", true));
        CHECK (byId[id].getProperty ("error", {}).getProperty ("message", {}).toString().contains ("evaluator replaced"));
    }
    CHECK (oldSent.size() == 3); // the eval_big cleanup was not sent to the old WebView

    // The old WebView2 answers late: nothing more is sent or replied.
    for (auto& cb : oldWaiting)
        cb (true, juce::var (10), {});
    CHECK (oldSent.size() == 3);
    CHECK (recvRawLine (*c, 200).isEmpty());

    // The new evaluator answers.
    REQUIRE (sendLine (*c, R"j({"id":52,"op":"eval","code":"1"})j"));
    const auto later = recvReply (*c, 3000);
    CHECK ((int) later.getProperty ("result", -1) == 1);

    bridge.stop();
}

// WebView2 may drop the completion of a request (a chunk read here) and never
// answer it. keepUndefined's evaluator owns what it sent, so connect() again
// still fails the read and cleans up through the new evaluator; the job holds
// the old evaluator only weakly, so once replaced it is freed.
TEST_CASE ("WebViewDriver fails and cleans up an eval_big read whose answer the WebView dropped, on replacement",
           "[webview_driver][bridge][eval_completion]")
{
    auto disc = tempDisc ("wvd_disc_eval_dropped.json");
    WebViewDriver bridge;
    const int port = bridge.start (19331, disc);
    REQUIRE (port != 0);

    std::vector<juce::String> oldSent;
    WebViewDriver::EvalCallback init;
    WebViewDriver::EvalFn old = webview_driver::detail::keepUndefined (
        [&] (const juce::String& script, WebViewDriver::EvalCallback cb)
        {
            oldSent.push_back (script);
            if (script.startsWith ("/*eval_big:init"))
                init = std::move (cb); // any other callback is dropped, never answered
        },
        [] { return juce::String ("N"); },
        [] (int, std::function<void()>) {});
    REQUIRE (old.target<webview_driver::detail::KeepUndefined>() != nullptr);
    std::weak_ptr<webview_driver::detail::KeepUndefinedQueue> oldQueue = old.target<webview_driver::detail::KeepUndefined>()->queue;
    bridge.setEvalFunction (std::move (old));
    old = nullptr;

    auto c = authedClient (port, tokenOf (disc));
    REQUIRE (sendLine (*c, R"j({"id":70,"op":"eval_big","code":"'x'.repeat(10)"})j"));
    const auto start = juce::Time::getMillisecondCounter();
    while (init == nullptr && juce::Time::getMillisecondCounter() - start < 3000)
        pumpMessages (5);
    REQUIRE (init != nullptr);
    std::exchange (init, nullptr) (true, juce::var (10), {});
    REQUIRE (oldSent.size() == 2);
    CHECK (oldSent[1].startsWith ("/*eval_big:chunk k"));

    std::vector<juce::String> newSent;
    bridge.setEvalFunction ([&newSent] (const juce::String& script, WebViewDriver::EvalCallback cb)
    {
        newSent.push_back (script);
        cb (true, juce::var (1), {});
    });
    pumpMessages (20);

    const auto reply = recvReply (*c, 3000);
    CHECK ((int) reply.getProperty ("id", -1) == 70);
    CHECK_FALSE ((bool) reply.getProperty ("ok", true));
    CHECK (reply.getProperty ("error", {}).getProperty ("message", {}).toString().contains ("evaluator replaced"));
    REQUIRE (newSent.size() == 1);
    CHECK (newSent[0].startsWith ("/*eval_big:free k"));
    CHECK (oldSent.size() == 2);
    CHECK (oldQueue.expired()); // no cycle keeps the old evaluator alive

    bridge.stop();
}

// stop() closes the connections first, so nobody hears the evaluator's errors; it
// still lets go of what the evaluator owes, and a late answer does nothing.
TEST_CASE ("WebViewDriver stop lets go of a stuck evaluation, and a late answer sends nothing",
           "[webview_driver][bridge][eval_completion]")
{
    auto disc = tempDisc ("wvd_disc_eval_stopped.json");
    auto bridge = std::make_unique<WebViewDriver>();
    const int port = bridge->start (19321, disc);
    REQUIRE (port != 0);

    std::vector<juce::String> sent;
    std::vector<WebViewDriver::EvalCallback> waiting;
    bridge->setEvalFunction (webview_driver::detail::keepUndefined (
        [&] (const juce::String& script, WebViewDriver::EvalCallback cb)
        {
            sent.push_back (script);
            waiting.push_back (std::move (cb));
        },
        [] { return juce::String ("N"); },
        [] (int, std::function<void()>) {}));

    auto c = authedClient (port, tokenOf (disc));
    REQUIRE (sendLine (*c, R"j({"id":60,"op":"eval_big","code":"'x'"})j"));
    const auto start = juce::Time::getMillisecondCounter();
    while (sent.empty() && juce::Time::getMillisecondCounter() - start < 3000)
        pumpMessages (5);
    REQUIRE (sent.size() == 1);

    bridge->stop();
    pumpMessages (20);
    for (auto& cb : waiting)
        cb (true, juce::var (1), {}); // init answered after the stop
    pumpMessages (20);
    CHECK (sent.size() == 1);         // no chunk read went out
    bridge.reset();
}

// stop() or connect() again on a thread other than the message thread retires the
// evaluator before it returns: a completion the WebView delivers before the
// message loop runs the posted cancellation dispatches nothing to it (no chunk
// read, no cleanup). The eval_big job and the evaluator never own each other:
// once the WebView lets go of its pending completion and the posted
// cancellation has run, both are freed.
TEST_CASE ("WebViewDriver retires the evaluator before an off-thread stop or replacement returns",
           "[webview_driver][bridge][eval_completion]")
{
    for (const bool replace : { false, true })
    {
        INFO ((replace ? "setEvalFunction" : "stop") << " on another thread");

        auto disc = tempDisc ("wvd_disc_eval_offthread.json");
        WebViewDriver bridge;
        const int port = bridge.start (19331, disc);
        REQUIRE (port != 0);

        std::vector<juce::String> sent;
        std::vector<WebViewDriver::EvalCallback> waiting;
        auto fn = webview_driver::detail::keepUndefined (
            [&] (const juce::String& script, WebViewDriver::EvalCallback cb)
            {
                sent.push_back (script);
                waiting.push_back (std::move (cb));
            },
            [] { return juce::String ("N"); },
            [] (int, std::function<void()>) {});
        std::weak_ptr<webview_driver::detail::KeepUndefinedQueue> evaluator
            = fn.target<webview_driver::detail::KeepUndefined>()->queue;
        bridge.setEvalFunction (std::move (fn));

        auto c = authedClient (port, tokenOf (disc));
        REQUIRE (sendLine (*c, R"j({"id":70,"op":"eval_big","code":"'x'.repeat(10)"})j"));
        const auto start = juce::Time::getMillisecondCounter();
        while (sent.empty() && juce::Time::getMillisecondCounter() - start < 3000)
            pumpMessages (5);
        REQUIRE (sent.size() == 1); // the init request, unanswered

        std::thread other ([&]
        {
            if (replace)
                bridge.setEvalFunction ([] (const juce::String&, WebViewDriver::EvalCallback cb) { cb (true, juce::var (1), {}); });
            else
                bridge.stop();
        });
        other.join();

        // No pumping: the posted cancellation has not run. The init answer arrives.
        auto init = std::move (waiting[0]);
        waiting.clear();
        init (true, juce::var (10), {});
        CHECK (sent.size() == 1); // no chunk read and no cleanup went to the retired evaluator

        // The WebView lets go of its completions: nothing else holds the job or the evaluator.
        init = nullptr;
        waiting.clear();
        pumpMessages (20);
        CHECK (evaluator.expired());
        CHECK (sent.size() == 1);
        bridge.stop();
    }
}

// Retired on a worker that holds the last reference, the evaluator is still let go
// of on the message thread: what it owes is settled there and it is destroyed
// there, with whatever its WebView evaluator captured.
TEST_CASE ("WebViewDriver destroys an evaluator retired off the message thread on the message thread",
           "[webview_driver][bridge][eval_completion]")
{
    auto disc = tempDisc ("wvd_disc_eval_destroyed.json");
    WebViewDriver bridge;
    const int port = bridge.start (19341, disc);
    REQUIRE (port != 0);

    struct Probe
    {
        std::thread::id* where = nullptr;
        ~Probe() { if (where != nullptr) *where = std::this_thread::get_id(); }
    };
    std::thread::id destroyedOn;
    std::vector<WebViewDriver::EvalCallback> waiting;
    {
        auto probe = std::make_shared<Probe>();
        probe->where = &destroyedOn;
        bridge.setEvalFunction (webview_driver::detail::keepUndefined (
            [probe, &waiting] (const juce::String&, WebViewDriver::EvalCallback cb) { waiting.push_back (std::move (cb)); },
            [] { return juce::String ("N"); },
            [] (int, std::function<void()>) {}));
    }

    auto c = authedClient (port, tokenOf (disc));
    REQUIRE (sendLine (*c, R"j({"id":80,"op":"eval","code":"stuck()","keepUndefined":true})j"));
    const auto start = juce::Time::getMillisecondCounter();
    while (waiting.empty() && juce::Time::getMillisecondCounter() - start < 3000)
        pumpMessages (5);
    REQUIRE (waiting.size() == 1);
    waiting.clear(); // the WebView lets go of the request: only the bridge holds the evaluator

    std::thread other ([&] { bridge.setEvalFunction ([] (const juce::String&, WebViewDriver::EvalCallback cb) { cb (true, juce::var (1), {}); }); });
    other.join();
    CHECK (destroyedOn == std::thread::id()); // not on the worker

    const auto reply = recvReply (*c, 3000); // pumps: the posted cancellation runs
    CHECK (reply.getProperty ("error", {}).getProperty ("message", {}).toString().contains ("evaluator replaced"));
    CHECK (destroyedOn == std::this_thread::get_id());
    bridge.stop();
}

// JUCE may refuse to post the cancellation of an evaluator retired on a worker
// while the MessageManager still exists (a quit is under way). The evaluator is
// then neither settled nor destroyed on the worker: it is held for the message
// thread, which lets go of it when it next retires an evaluator (the bridge's
// stop() there, as a rule) or runs a posted cancellation.
TEST_CASE ("An evaluator retired on a worker whose cancellation JUCE refuses to post is let go of on the message thread only",
           "[webview_driver][eval_completion]")
{
    struct Probe
    {
        std::thread::id* where = nullptr;
        ~Probe() { if (where != nullptr) *where = std::this_thread::get_id(); }
    };
    std::thread::id destroyedOn, settledOn;
    juce::String error;
    std::vector<WebViewDriver::EvalCallback> waiting;
    WebViewDriver::EvalFn fn;
    {
        auto probe = std::make_shared<Probe>();
        probe->where = &destroyedOn;
        fn = webview_driver::detail::keepUndefined (
            [probe, &waiting] (const juce::String&, WebViewDriver::EvalCallback cb) { waiting.push_back (std::move (cb)); },
            [] { return juce::String ("N"); },
            [] (int, std::function<void()>) {});
    }
    fn.target<webview_driver::detail::KeepUndefined>()->asWritten ("stuck()", [&] (bool, juce::var, juce::String e)
    {
        settledOn = std::this_thread::get_id();
        error = e;
    });
    REQUIRE (waiting.size() == 1);
    waiting.clear(); // the WebView lets go of the request: only `fn` holds the evaluator

    bool refused = false;
    std::thread worker ([&]
    {
        webview_driver::detail::retireEvaluator (std::move (fn), "not completed: evaluator replaced",
                                                 [&refused] (std::function<void()> f)
                                                 {
                                                     f = nullptr; // as JUCE does: the message is deleted at once
                                                     refused = true;
                                                     return false;
                                                 });
    });
    worker.join();
    REQUIRE (refused);
    CHECK (settledOn == std::thread::id());   // nothing settled on the worker
    CHECK (destroyedOn == std::thread::id()); // nor destroyed there

    webview_driver::detail::releaseRetiredEvaluators(); // the message thread
    CHECK (settledOn == std::this_thread::get_id());
    CHECK (error == "not completed: evaluator replaced");
    CHECK (destroyedOn == std::this_thread::get_id());
}

namespace
{
// A keepUndefined evaluator with one eval in flight that its WebView let go of:
// only the returned EvalFn holds it. `settledOn` and `destroyedOn` report where.
struct Retiree
{
    std::thread::id settledOn, destroyedOn;
    juce::String error;
    WebViewDriver::EvalFn fn;
};

std::unique_ptr<Retiree> makeRetiree()
{
    struct Probe
    {
        std::thread::id* where = nullptr;
        ~Probe() { if (where != nullptr) *where = std::this_thread::get_id(); }
    };
    auto r = std::make_unique<Retiree>();
    std::vector<WebViewDriver::EvalCallback> waiting;
    {
        auto probe = std::make_shared<Probe>();
        probe->where = &r->destroyedOn;
        r->fn = webview_driver::detail::keepUndefined (
            [probe, &waiting] (const juce::String&, WebViewDriver::EvalCallback cb) { waiting.push_back (std::move (cb)); },
            [] { return juce::String ("N"); },
            [] (int, std::function<void()>) {});
    }
    auto* raw = r.get();
    r->fn.target<webview_driver::detail::KeepUndefined>()->asWritten ("stuck()", [raw] (bool, juce::var, juce::String e)
    {
        raw->settledOn = std::this_thread::get_id();
        raw->error = e;
    });
    REQUIRE (waiting.size() == 1);
    return r;
}

void retireOnWorker (WebViewDriver::EvalFn fn, const webview_driver::detail::PostFn& post)
{
    std::thread worker ([&] { webview_driver::detail::retireEvaluator (std::move (fn), "not completed: evaluator replaced", post); });
    worker.join();
}
} // namespace

// Evaluators retired on workers share one posted release: the first one posts,
// the rest join it until it has run.
TEST_CASE ("Evaluators retired on workers before the posted release runs share that one post",
           "[webview_driver][eval_completion]")
{
    std::vector<std::function<void()>> posted;
    const webview_driver::detail::PostFn post = [&posted] (std::function<void()> f) { posted.push_back (std::move (f)); return true; };
    auto a = makeRetiree(), b = makeRetiree(), c = makeRetiree();
    retireOnWorker (std::move (a->fn), post);
    retireOnWorker (std::move (b->fn), post);
    retireOnWorker (std::move (c->fn), post);
    CHECK (posted.size() == 1);
    for (auto* r : { a.get(), b.get(), c.get() })
        CHECK (r->settledOn == std::thread::id());

    posted[0](); // the message thread runs it
    for (auto* r : { a.get(), b.get(), c.get() })
    {
        CHECK (r->settledOn == std::this_thread::get_id());
        CHECK (r->destroyedOn == std::this_thread::get_id());
    }

    auto d = makeRetiree();
    retireOnWorker (std::move (d->fn), post);
    REQUIRE (posted.size() == 2); // released: the next retirement posts again
    posted[1]();
    CHECK (d->settledOn == std::this_thread::get_id());
}

// A retirement that joins a post JUCE then refuses is not left waiting for the
// next retirement: the worker whose post was refused posts once more.
TEST_CASE ("A retirement that joined a post JUCE then refused is posted again",
           "[webview_driver][eval_completion]")
{
    auto a = makeRetiree(), b = makeRetiree();
    std::vector<std::function<void()>> accepted;
    int calls = 0;
    webview_driver::detail::PostFn post;
    post = [&] (std::function<void()> f)
    {
        if (++calls > 1)
        {
            accepted.push_back (std::move (f));
            return true;
        }
        // While A's post is under way, B is retired on another worker: it joins that post.
        retireOnWorker (std::move (b->fn), post);
        f = nullptr; // then JUCE refuses A's post
        return false;
    };
    retireOnWorker (std::move (a->fn), post);
    REQUIRE (accepted.size() == 1);
    CHECK (calls == 2);
    accepted[0](); // the message thread runs it
    for (auto* r : { a.get(), b.get() })
    {
        CHECK (r->settledOn == std::this_thread::get_id());
        CHECK (r->destroyedOn == std::this_thread::get_id());
    }
}

// A post refused after its release already ran, and a newer post was made,
// leaves that newer post in place: later retirements join it.
TEST_CASE ("A post refused late leaves the newer post in flight for later retirements to join",
           "[webview_driver][eval_completion]")
{
    auto a = makeRetiree(), b = makeRetiree(), c = makeRetiree();
    std::vector<std::function<void()>> accepted;
    const webview_driver::detail::PostFn accept = [&accepted] (std::function<void()> f) { accepted.push_back (std::move (f)); return true; };
    std::promise<void> inPost, resume;
    auto posting = inPost.get_future();
    auto resumed = resume.get_future().share();
    const webview_driver::detail::PostFn refuseLate = [&inPost, resumed] (std::function<void()> f)
    {
        inPost.set_value();
        resumed.wait();
        f = nullptr;
        return false;
    };
    std::thread worker ([&] { webview_driver::detail::retireEvaluator (std::move (a->fn), "not completed: evaluator replaced", refuseLate); });
    posting.wait();
    webview_driver::detail::releaseRetiredEvaluators(); // the message thread releases A meanwhile
    retireOnWorker (std::move (b->fn), accept);          // and B's post is accepted
    REQUIRE (accepted.size() == 1);
    resume.set_value(); // A's post comes back refused
    worker.join();

    retireOnWorker (std::move (c->fn), accept);
    CHECK (accepted.size() == 1); // C joined B's post, still in flight
    accepted[0]();
    for (auto* r : { a.get(), b.get(), c.get() })
    {
        CHECK (r->settledOn == std::this_thread::get_id());
        CHECK (r->destroyedOn == std::this_thread::get_id());
    }
}

namespace
{
webview_driver::detail::RetiredEvaluatorsDrain* registeredDrain()
{
    auto& r = webview_driver::detail::RetiredEvaluators::get();
    std::lock_guard<std::mutex> lk (r.mutex);
    return r.drainAtShutdown;
}
} // namespace

// A refused post is tried again by the next retirement, and what is held is
// released by JUCE's shutdown on the message thread: keepUndefined(), called
// there, registered the drain (a DeletedAtShutdown) before anything could be
// held, so a plugin unload or the leak detector finds nothing held. A worker
// retirement registers none of its own. An evaluator retired twice (a host
// sharing it) is held once.
TEST_CASE ("Evaluators held after a refused post are tried again and released at JUCE's shutdown",
           "[webview_driver][eval_completion]")
{
    int refused = 0;
    const webview_driver::detail::PostFn refuse = [&refused] (std::function<void()> f) { f = nullptr; ++refused; return false; };
    auto a = makeRetiree(), b = makeRetiree();
    auto* drain = registeredDrain();
    REQUIRE (drain != nullptr); // keepUndefined registered it, here on the message thread

    const auto shared = a->fn;
    retireOnWorker (std::move (a->fn), refuse);
    retireOnWorker (shared, refuse); // the same evaluator again
    retireOnWorker (std::move (b->fn), refuse);
    CHECK (refused == 3); // nothing in flight: every retirement tries
    auto& held = webview_driver::detail::RetiredEvaluators::get();
    {
        std::lock_guard<std::mutex> lk (held.mutex);
        CHECK (held.held.size() == 2);
        CHECK (held.drainAtShutdown == drain); // the workers made no other
    }
    CHECK (a->settledOn == std::thread::id());

    delete drain; // what JUCE's shutdown does, on the message thread
    for (auto* r : { a.get(), b.get() })
    {
        CHECK (r->settledOn == std::this_thread::get_id());
        CHECK (r->error == "not completed: evaluator replaced");
    }
    CHECK (b->destroyedOn == std::this_thread::get_id());
    std::lock_guard<std::mutex> lk (held.mutex);
    CHECK (held.held.empty());
    CHECK (held.drainAtShutdown == nullptr);
}

// A DeletedAtShutdown constructed off the message thread would race JUCE's
// shutdown, which clears its list unlocked while the MessageManager still
// exists, and could be dropped undeleted. So a worker retirement never
// registers the drain, even when none is registered; the message thread does.
TEST_CASE ("A worker retirement never registers the shutdown drain",
           "[webview_driver][eval_completion]")
{
    auto a = makeRetiree();
    delete registeredDrain(); // none registered from here on (what JUCE's shutdown leaves)
    REQUIRE (registeredDrain() == nullptr);

    retireOnWorker (std::move (a->fn), [] (std::function<void()> f) { f = nullptr; return false; });
    CHECK (registeredDrain() == nullptr);
    CHECK (a->settledOn == std::thread::id());

    webview_driver::detail::releaseRetiredEvaluators(); // the message thread
    CHECK (a->settledOn == std::this_thread::get_id());
    CHECK (a->destroyedOn == std::this_thread::get_id());

    auto b = makeRetiree(); // keepUndefined on the message thread registers it again
    CHECK (registeredDrain() != nullptr);
    webview_driver::detail::retireEvaluator (std::move (b->fn), "not completed: evaluator replaced");
}

// A drain registered anew (JUCE started again: keepUndefined() on the message
// thread finds none) releases what is held at once, there. A worker whose post
// is refused meanwhile, with another retirement joined to it, then finds
// nothing left to post for: nothing is held and no post is in flight.
TEST_CASE ("A drain registered anew releases what is held, also while a refused post races it",
           "[webview_driver][eval_completion]")
{
    auto a = makeRetiree(), b = makeRetiree();
    delete registeredDrain(); // what JUCE's shutdown leaves: no drain

    std::promise<void> inPost, resume;
    auto posting = inPost.get_future();
    auto resumed = resume.get_future().share();
    int calls = 0;
    const webview_driver::detail::PostFn refuseLate = [&calls, &inPost, resumed] (std::function<void()> f)
    {
        if (++calls == 1)
        {
            inPost.set_value();
            resumed.wait();
        }
        f = nullptr;
        return false;
    };
    std::thread worker ([&] { webview_driver::detail::retireEvaluator (std::move (a->fn), "not completed: evaluator replaced", refuseLate); });
    posting.wait();
    retireOnWorker (std::move (b->fn), refuseLate); // joins A's post
    CHECK (a->settledOn == std::thread::id());

    auto c = makeRetiree(); // keepUndefined on the message thread: a new drain, which releases A and B here
    for (auto* r : { a.get(), b.get() })
    {
        CHECK (r->settledOn == std::this_thread::get_id());
        CHECK (r->destroyedOn == std::this_thread::get_id());
        CHECK (r->error == "not completed: evaluator replaced");
    }
    resume.set_value(); // A's post comes back refused
    worker.join();
    CHECK (calls == 1); // nothing left to post for
    {
        auto& r = webview_driver::detail::RetiredEvaluators::get();
        std::lock_guard<std::mutex> lk (r.mutex);
        CHECK (r.held.empty());
        CHECK_FALSE (r.releasePosted);
    }
    webview_driver::detail::retireEvaluator (std::move (c->fn), "not completed: evaluator replaced");
}

// The eval_big cleanup that goes to the bridge's current evaluator is sent
// again when that evaluator is retired before it completes it (connect() once
// more): the evaluator set then gets it.
TEST_CASE ("WebViewDriver resends an eval_big cleanup to the next evaluator when the one taking it is retired first",
           "[webview_driver][bridge][eval_completion]")
{
    auto disc = tempDisc ("wvd_disc_eval_cleanup_resent.json");
    WebViewDriver bridge;
    const int port = bridge.start (19351, disc);
    REQUIRE (port != 0);

    auto holding = [] (std::vector<juce::String>& sent, std::vector<WebViewDriver::EvalCallback>& waiting)
    {
        return webview_driver::detail::keepUndefined (
            [&sent, &waiting] (const juce::String& script, WebViewDriver::EvalCallback cb)
            {
                sent.push_back (script);
                waiting.push_back (std::move (cb)); // never answered
            },
            [] { return juce::String ("N"); },
            [] (int, std::function<void()>) {});
    };
    std::vector<juce::String> aSent, bSent, cSent;
    std::vector<WebViewDriver::EvalCallback> aWaiting, bWaiting;
    bridge.setEvalFunction (holding (aSent, aWaiting));

    auto c = authedClient (port, tokenOf (disc));
    REQUIRE (sendLine (*c, R"j({"id":90,"op":"eval_big","code":"'x'.repeat(10)"})j"));
    const auto start = juce::Time::getMillisecondCounter();
    while (aSent.empty() && juce::Time::getMillisecondCounter() - start < 3000)
        pumpMessages (5);
    REQUIRE (aSent.size() == 1); // the init request, unanswered

    // connect() again: the read fails, and its cleanup goes to B, which holds it.
    bridge.setEvalFunction (holding (bSent, bWaiting));
    REQUIRE (bSent.size() == 1);
    CHECK (bSent[0].startsWith ("/*eval_big:free k"));

    // And again before B completes it: C gets the cleanup.
    bridge.setEvalFunction ([&cSent] (const juce::String& script, WebViewDriver::EvalCallback cb)
    {
        cSent.push_back (script);
        cb (true, juce::var (0), {});
    });
    pumpMessages (20);
    REQUIRE (cSent.size() == 1);
    CHECK (cSent[0] == bSent[0]);

    const auto reply = recvReply (*c, 3000);
    CHECK ((int) reply.getProperty ("id", -1) == 90);
    CHECK (reply.getProperty ("error", {}).getProperty ("message", {}).toString().contains ("evaluator replaced"));
    bridge.stop();
}

// Two bridges in one process may end up evaluating in the same page (connect()
// to another bridge's WebView). Their eval_big slots never share a key, so the
// cleanup of one never deletes a value the other is still reading.
TEST_CASE ("WebViewDriver gives each bridge eval_big slot keys of its own",
           "[webview_driver][bridge][eval_completion]")
{
    FakeBigPage page;
    page.valueOf = [] (const juce::String& expr) { return expr == "big" ? std::u16string (u"0123456789") : std::u16string(); };

    auto disc1 = tempDisc ("wvd_disc_eval_keys_1.json"), disc2 = tempDisc ("wvd_disc_eval_keys_2.json");
    WebViewDriver one, two;
    const int port1 = one.start (19361, disc1);
    const int port2 = two.start (19371, disc2);
    REQUIRE (port1 != 0);
    REQUIRE (port2 != 0);

    // Bridge two's chunk read waits; bridge one's runs at once.
    std::vector<std::pair<juce::String, WebViewDriver::EvalCallback>> held;
    two.setEvalFunction ([&] (const juce::String& script, WebViewDriver::EvalCallback cb)
    {
        if (script.startsWith ("/*eval_big:chunk "))
            held.emplace_back (script, std::move (cb));
        else
            page.eval (script, cb);
    });
    one.setEvalFunction ([&page] (const juce::String& script, WebViewDriver::EvalCallback cb) { page.eval (script, cb); });

    auto c2 = authedClient (port2, tokenOf (disc2));
    REQUIRE (sendLine (*c2, R"j({"id":91,"op":"eval_big","code":"big"})j"));
    const auto start = juce::Time::getMillisecondCounter();
    while (held.empty() && juce::Time::getMillisecondCounter() - start < 3000)
        pumpMessages (5);
    REQUIRE (held.size() == 1); // two's value is stored, its read waits

    // One's empty value: stored, then its slot is cleaned up.
    auto c1 = authedClient (port1, tokenOf (disc1));
    REQUIRE (sendLine (*c1, R"j({"id":92,"op":"eval_big","code":"''"})j"));
    const auto r1 = recvReply (*c1, 3000);
    CHECK ((bool) r1.getProperty ("ok", false));
    CHECK (page.cleanups == 1);

    REQUIRE (page.initScripts.size() == 2);
    const auto keyOf = [] (const juce::String& init) { return init.fromFirstOccurrenceOf ("init ", false, false).upToFirstOccurrenceOf ("*/", false, false); };
    INFO ("keys " << keyOf (page.initScripts[0]) << " " << keyOf (page.initScripts[1]));
    CHECK (keyOf (page.initScripts[0]) != keyOf (page.initScripts[1]));
    for (const auto& init : page.initScripts)
        CHECK (keyOf (init).containsOnly ("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_"));

    // Two's read goes on: its value is still there.
    auto [script, cb] = std::move (held[0]);
    held.clear();
    page.eval (script, cb);
    const auto r2 = recvReply (*c2, 3000);
    INFO (juce::JSON::toString (r2, true));
    CHECK ((bool) r2.getProperty ("ok", false));
    CHECK (r2.getProperty ("result", {}).toString() == "0123456789");

    one.stop();
    two.stop();
}

// retire() waits for a submission already under way on the message thread, and
// once it returns nothing more is submitted: a completion that passed its own
// check just before cannot send another request after the retirement.
TEST_CASE ("keepUndefined's retire waits for a submission in progress, and nothing is submitted after it returns",
           "[webview_driver][eval_completion]")
{
    std::vector<juce::String> sent;
    std::vector<WebViewDriver::EvalCallback> waiting;
    std::thread worker;
    std::atomic<bool> retiring { false }, retireReturned { false };
    bool returnedDuringSubmit = true;
    WebViewDriver::EvalFn evaluate;
    evaluate = webview_driver::detail::keepUndefined ([&] (const juce::String& script, WebViewDriver::EvalCallback cb)
    {
        sent.push_back (script);
        waiting.push_back (std::move (cb));
        if (script == "b()")
        {
            // Retired from another thread while this request is being submitted.
            // Wait until the worker is calling retire(), then give that call time
            // to return: it must not, while this submission runs.
            auto* k = evaluate.target<webview_driver::detail::KeepUndefined>();
            worker = std::thread ([k, &retiring, &retireReturned]
            {
                retiring = true;
                k->retire ("not completed: evaluator replaced");
                retireReturned = true;
            });
            while (! retiring.load())
                std::this_thread::yield();
            const auto until = std::chrono::steady_clock::now() + std::chrono::milliseconds (200);
            while (! retireReturned.load() && std::chrono::steady_clock::now() < until)
                std::this_thread::sleep_for (std::chrono::milliseconds (1));
            returnedDuringSubmit = retireReturned.load();
        }
    },
    [] { return juce::String ("N"); },
    [] (int, std::function<void()>) {});
    auto* k = evaluate.target<webview_driver::detail::KeepUndefined>();
    REQUIRE (k != nullptr);

    std::vector<juce::String> results;
    auto record = [&results] (bool ok, juce::var, juce::String e) { results.push_back (ok ? "ok" : e); };
    k->asWritten ("b()", record);
    worker.join();
    CHECK_FALSE (returnedDuringSubmit);
    CHECK (retireReturned.load());

    k->asWritten ("c()", record); // after the retirement: refused, never sent
    CHECK (sent == std::vector<juce::String> { "b()" });
    REQUIRE (results.size() == 2);
    CHECK (results[0] == "not completed: evaluator replaced"); // b: owed, failed by the retirement
    CHECK (results[1] == "not run: evaluator replaced");
}

// Two threads retiring one evaluator at once (a host sharing it): the first
// retirement's reason wins, whole.
TEST_CASE ("keepUndefined keeps the first of two concurrent retirements",
           "[webview_driver][eval_completion]")
{
    for (int round = 0; round < 200; ++round)
    {
        std::vector<WebViewDriver::EvalCallback> waiting;
        auto evaluate = webview_driver::detail::keepUndefined ([&] (const juce::String&, WebViewDriver::EvalCallback cb) { waiting.push_back (std::move (cb)); },
                                                               [] { return juce::String ("N"); },
                                                               [] (int, std::function<void()>) {});
        auto* k = evaluate.target<webview_driver::detail::KeepUndefined>();
        juce::String error;
        k->asWritten ("x()", [&error] (bool, juce::var, juce::String e) { error = e; });

        const juce::String a = "not completed: the bridge stopped " + juce::String::repeatedString ("a", 200);
        const juce::String b = "not completed: evaluator replaced " + juce::String::repeatedString ("b", 200);
        std::thread ta ([k, a] { k->retire (a); }), tb ([k, b] { k->retire (b); });
        ta.join();
        tb.join();
        CHECK_FALSE (k->queue->live());
        INFO ("round " << round);
        REQUIRE ((error == a || error == b));
    }
}

// A request without keepUndefined (a 0.8.x client, every eval_big request) goes to
// WebView2 the moment it arrives, as in 0.8.x: it waits behind no unanswered
// request, its own or an opted-in one, and no deadline fails it.
TEST_CASE ("WebViewDriver submits an eval without keepUndefined to WebView2 at once, behind nothing and with no deadline",
           "[webview_driver][bridge][eval_completion]")
{
    auto disc = tempDisc ("wvd_disc_eval_legacy_direct.json");
    WebViewDriver bridge;
    const int port = bridge.start (19331, disc);
    REQUIRE (port != 0);

    std::vector<juce::String> sent;
    std::vector<WebViewDriver::EvalCallback> withheld;
    int deadlines = 0;
    bridge.setEvalFunction (webview_driver::detail::keepUndefined (
        [&] (const juce::String& script, WebViewDriver::EvalCallback cb)
        {
            sent.push_back (script);
            if (script.contains ("hold()")) { withheld.push_back (std::move (cb)); return; }
            cb (true, juce::var (7), {});
        },
        [] { return juce::String ("N"); },
        [&] (int, std::function<void()>) { ++deadlines; }));

    auto c = authedClient (port, tokenOf (disc));

    REQUIRE (sendLine (*c, R"j({"id":70,"op":"eval","code":"hold()"})j"));
    REQUIRE (sendLine (*c, R"j({"id":71,"op":"eval","code":"second()"})j"));
    const auto second = recvReply (*c, 3000);
    REQUIRE ((int) second.getProperty ("id", -1) == 71);
    REQUIRE ((bool) second.getProperty ("ok", false));
    CHECK ((int) second.getProperty ("result", -1) == 7);
    CHECK (sent == std::vector<juce::String> { "hold()", "second()" });
    CHECK (deadlines == 0);

    // An opted-in eval stuck in WebView2 does not hold one up either.
    REQUIRE (sendLine (*c, R"j({"id":72,"op":"eval","code":"hold()","keepUndefined":true})j"));
    REQUIRE (sendLine (*c, R"j({"id":73,"op":"eval","code":"third()"})j"));
    const auto third = recvReply (*c, 3000);
    REQUIRE ((int) third.getProperty ("id", -1) == 73);
    CHECK ((int) third.getProperty ("result", -1) == 7);
    CHECK (deadlines == 1); // the opted-in request's

    // The first request answers late, and its reply goes out.
    REQUIRE (withheld.size() == 2);
    withheld[0] (true, juce::var (5), {});
    const auto first = recvReply (*c, 3000);
    REQUIRE ((int) first.getProperty ("id", -1) == 70);
    CHECK ((int) first.getProperty ("result", -1) == 5);

    bridge.stop();
}

// WKWebView reports a successful script whose value is `undefined` as a nil result,
// which JUCE hands over as var::undefined(). Serialised as-is it would put a bare
// `undefined` into the reply line -- not JSON, so the client never matches a reply
// and the request hangs until its timeout. The reply omits `result` instead.
TEST_CASE ("WebViewDriver eval of a top-level undefined result replies without a result",
           "[webview_driver][bridge]")
{
    auto disc = tempDisc ("wvd_disc_eval_undefined.json");
    WebViewDriver bridge;
    const int port = bridge.start (18962, disc);
    REQUIRE (port != 0);

    bridge.setEvalFunction ([] (const juce::String& code, WebViewDriver::EvalCallback cb)
    {
        if (code == "undef") cb (true, juce::var::undefined(), {});
        else                 cb (true, juce::var(), {}); // a null result stays null
    });

    auto c = authedClient (port, tokenOf (disc));

    REQUIRE (sendLine (*c, R"({"id":20,"op":"eval","code":"undef"})"));
    const auto line = recvRawLine (*c, 3000);
    INFO ("reply line: " << line);
    REQUIRE_FALSE (line.contains ("undefined"));
    const auto undef = juce::JSON::parse (line);
    REQUIRE (undef.isObject());
    REQUIRE ((int) undef.getProperty ("id", -1) == 20);
    REQUIRE ((bool) undef.getProperty ("ok", false));
    REQUIRE_FALSE (undef.getDynamicObject()->hasProperty ("result"));
    REQUIRE_FALSE (undef.getDynamicObject()->hasProperty ("error"));

    REQUIRE (sendLine (*c, R"({"id":21,"op":"eval","code":"null"})"));
    const auto nul = recvReply (*c, 3000);
    REQUIRE ((int) nul.getProperty ("id", -1) == 21);
    REQUIRE ((bool) nul.getProperty ("ok", false));
    REQUIRE (nul.getDynamicObject()->hasProperty ("result"));

    bridge.stop();
}

//==============================================================================
// keepUndefined (detail/EvalCompletion.h): how the requests to a WebView2-style
// evaluator follow each other. Whether the engine parses the scripts as intended
// is checked against real WebViews in Test_HostedWebView.cpp.
namespace
{
struct ScriptedEvaluator
{
    std::vector<juce::String> scripts;
    std::vector<std::function<void (const WebViewDriver::EvalCallback&)>> answers;
    int ran = 0; // requests the page parsed and ran the code in (see ranWith)

    WebViewDriver::EvalFn fn()
    {
        return [this] (const juce::String& script, WebViewDriver::EvalCallback cb)
        {
            scripts.push_back (script);
            REQUIRE (scripts.size() <= answers.size());
            answers[scripts.size() - 1] (cb);
        };
    }
};

struct EvalOutcome { bool called = false, ok = false; juce::var value; juce::String error; };

EvalOutcome evaluateKeepingUndefined (ScriptedEvaluator& page, const juce::String& code)
{
    EvalOutcome out;
    webview_driver::detail::keepUndefined (page.fn(), [] { return juce::String ("N"); })
        (code, [&out] (bool ok, juce::var value, juce::String error) { out = { true, ok, value, error }; });
    return out;
}

auto answer (juce::var v)       { return [v] (const WebViewDriver::EvalCallback& cb) { cb (true, v, {}); }; }

// The page parsed the request and ran the code once: the side-effect counter of a
// scripted page. A parse-only request runs nothing, so it may never answer so.
auto ranWith (ScriptedEvaluator& page, juce::var v)
{
    return [&page, v] (const WebViewDriver::EvalCallback& cb)
    {
        REQUIRE_FALSE (page.scripts.back().startsWith ("if (0) {"));
        ++page.ran;
        cb (true, v, {});
    };
}

juce::String taggedCall (const juce::String& expr) { return "v)((\n" + expr + "\n))"; }
auto failWith (juce::String e)  { return [e] (const WebViewDriver::EvalCallback& cb) { cb (false, juce::var(), e); }; }
} // namespace

TEST_CASE ("keepUndefined reports the tagged undefined and null of an expression in one request",
           "[webview_driver][eval_completion]")
{
    ScriptedEvaluator page;
    page.answers = { answer ("N:u") };
    auto undef = evaluateKeepingUndefined (page, "void 0");
    REQUIRE (undef.called);
    REQUIRE (undef.ok);
    REQUIRE (undef.value.isUndefined());
    REQUIRE (page.scripts.size() == 1);
    // The code is the argument of a top-level call, not inside the helper's body.
    REQUIRE (page.scripts[0].endsWith ("? \"N:n\" : v)((\nvoid 0\n))"));
    // The probes append nothing after the code.
    REQUIRE_FALSE (page.scripts[0].contains ("* 0"));

    ScriptedEvaluator page2;
    page2.answers = { answer ("N:n") };
    auto nul = evaluateKeepingUndefined (page2, "null");
    REQUIRE (nul.ok);
    REQUIRE (nul.value.isVoid());
    REQUIRE (page2.scripts.size() == 1);

    ScriptedEvaluator page3;
    page3.answers = { answer (42) };
    auto value = evaluateKeepingUndefined (page3, "6 * 7");
    REQUIRE (value.ok);
    REQUIRE ((int) value.value == 42);
    REQUIRE (page3.scripts.size() == 1);
}

TEST_CASE ("keepUndefined tries the expression before a final semicolon only once the parser accepts it",
           "[webview_driver][eval_completion]")
{
    // `void 0; // c`: the whole script is no expression; the part before its last
    // semicolon is, and what follows it is trivia, as a parse-only request confirms.
    ScriptedEvaluator page;
    page.answers = { answer ({}), answer ({}), answer ("N:p"), answer ("N:u") };
    auto out = evaluateKeepingUndefined (page, "void 0; // c");
    REQUIRE (out.ok);
    REQUIRE (out.value.isUndefined());
    REQUIRE (page.scripts.size() == 4);
    REQUIRE (page.scripts[2].contains ("{\nvoid 0; // c\n}"));  // the original must parse as a script
    REQUIRE (page.scripts[2].contains ("(a.\n // c\nb)"));     // and the rest must be trivia
    REQUIRE (page.scripts[3].endsWith ("v)((\nvoid 0\n))"));
}

TEST_CASE ("keepUndefined runs a script that is no expression once, as written, after every request fails to parse",
           "[webview_driver][eval_completion]")
{
    // Its only semicolon is followed by a token, so no cut is tried either.
    ScriptedEvaluator page;
    page.answers = { answer ({}), answer ({}), ranWith (page, {}) };
    const juce::String code = "var x = 1; void 0";
    auto out = evaluateKeepingUndefined (page, code);
    REQUIRE (out.ok);
    REQUIRE (out.value.isVoid()); // WebView2's null for a statement script's undefined
    REQUIRE (page.scripts.size() == 3);
    REQUIRE (page.scripts[1] == "if (0) {\n" + page.scripts[0] + "\n} else \"N:p\"");
    REQUIRE (page.scripts[2] == code);
    REQUIRE (page.ran == 1);

    // A script that starts with a block (or anything the leading-trivia scan does
    // not know) is run as written straight away.
    ScriptedEvaluator block;
    block.answers = { answer (1) };
    auto b = evaluateKeepingUndefined (block, "/* c */ {a: 1}");
    REQUIRE ((int) b.value == 1);
    REQUIRE (block.scripts.size() == 1);
    REQUIRE (block.scripts[0] == "/* c */ {a: 1}");
}

TEST_CASE ("keepUndefined never runs the code again once the tagged script parsed",
           "[webview_driver][eval_completion]")
{
    // The code ran in the first request but its value serialised to null (NaN, a
    // toJSON that returns null) or it threw: the parse-only request confirms that.
    ScriptedEvaluator page;
    page.answers = { answer ({}), answer ("N:p") };
    auto out = evaluateKeepingUndefined (page, "++calls");
    REQUIRE (out.ok);
    REQUIRE (out.value.isVoid());
    REQUIRE (page.scripts.size() == 2);

    // A failed first request that parsed keeps its error and is not retried.
    ScriptedEvaluator failed;
    failed.answers = { failWith ("gone"), answer ("N:p") };
    auto err = evaluateKeepingUndefined (failed, "++calls");
    REQUIRE_FALSE (err.ok);
    REQUIRE (err.error == "gone");
    REQUIRE (failed.scripts.size() == 2);

    // If the parse-only request itself fails, nothing more is sent.
    ScriptedEvaluator unknown;
    unknown.answers = { answer ({}), failWith ("navigated") };
    auto lost = evaluateKeepingUndefined (unknown, "++calls");
    REQUIRE_FALSE (lost.ok);
    REQUIRE (lost.error == "navigated");
    REQUIRE (unknown.scripts.size() == 2);
}

TEST_CASE ("keepUndefined runs one evaluation at a time, in the order they arrive",
           "[webview_driver][eval_completion]")
{
    std::vector<juce::String> sent;
    std::vector<WebViewDriver::EvalCallback> waiting;
    auto evaluate = webview_driver::detail::keepUndefined ([&] (const juce::String& s, WebViewDriver::EvalCallback cb)
    {
        sent.push_back (s);
        waiting.push_back (std::move (cb));
    }, [] { return juce::String ("N"); });

    std::vector<juce::String> finished;
    evaluate ("v = 1; void 0", [&] (bool, juce::var, juce::String) { finished.push_back ("first"); });
    evaluate ("v = 2",         [&] (bool, juce::var, juce::String) { finished.push_back ("second"); });

    // The statement script's fallback takes three requests; the second evaluation
    // sends nothing until the first has finished.
    for (int i = 0; i < 3; ++i)
    {
        REQUIRE (sent.size() == (size_t) i + 1);
        auto cb = waiting.back();
        cb (true, juce::var(), {});
    }
    REQUIRE (sent[2] == "v = 1; void 0");
    REQUIRE (finished == std::vector<juce::String> { "first" });

    REQUIRE (sent.size() == 4);
    REQUIRE (sent[3].endsWith ("v)((\nv = 2\n))"));
    waiting.back() (true, juce::var (2), {});
    REQUIRE (finished == std::vector<juce::String> { "first", "second" });
}

TEST_CASE ("keepUndefined fails a stuck evaluation and the queue behind it at its deadline, then keeps working",
           "[webview_driver][eval_completion]")
{
    // A WebView2 ExecuteScript whose callback never fires must not hold back every
    // later evaluation, as the serial queue otherwise would.
    std::vector<juce::String> sent;
    std::vector<WebViewDriver::EvalCallback> waiting;
    std::vector<std::pair<int, std::function<void()>>> timers;
    auto evaluate = webview_driver::detail::keepUndefined ([&] (const juce::String& s, WebViewDriver::EvalCallback cb)
    {
        sent.push_back (s);
        waiting.push_back (std::move (cb));
    },
    [] { return juce::String ("N"); },
    [&] (int ms, std::function<void()> f) { timers.emplace_back (ms, std::move (f)); });

    std::vector<std::pair<bool, juce::String>> first, second, third;
    evaluate ("stuck()", [&] (bool ok, juce::var, juce::String e) { first.emplace_back (ok, e); });
    evaluate ("queued()", [&] (bool ok, juce::var, juce::String e) { second.emplace_back (ok, e); });
    REQUIRE (sent.size() == 1);
    REQUIRE (timers.size() == 1);
    REQUIRE (timers[0].first == webview_driver::detail::kEvalDeadlineMs);

    timers[0].second(); // the deadline passes; the callback never came
    REQUIRE (first.size() == 1);
    REQUIRE_FALSE (first[0].first);
    REQUIRE (first[0].second.contains ("did not complete"));
    REQUIRE (second.size() == 1);   // failed without being sent
    REQUIRE_FALSE (second[0].first);
    REQUIRE (sent.size() == 1);

    waiting[0] (true, juce::var ("N:u"), {}); // a late callback is ignored
    REQUIRE (first.size() == 1);
    REQUIRE (sent.size() == 1);

    // The next evaluation runs as usual, and its finished request's timer is a no-op.
    evaluate ("6 * 7", [&] (bool ok, juce::var v, juce::String) { third.emplace_back (ok, v.toString()); });
    REQUIRE (sent.size() == 2);
    waiting[1] (true, juce::var (42), {});
    REQUIRE (third.size() == 1);
    REQUIRE (third[0] == std::pair<bool, juce::String> (true, "42"));
    for (auto& t : timers)
        t.second();
    REQUIRE (third.size() == 1);
    REQUIRE (first.size() == 1);
}

TEST_CASE ("keepUndefined lets go of a finished evaluation's callback and script before its deadline fires",
           "[webview_driver][eval_completion]")
{
    // The deadline timer outlives the evaluation by up to kEvalDeadlineMs; what
    // the callback holds (an eval_big job and its accumulated result) and the
    // script must not live that long.
    std::vector<WebViewDriver::EvalCallback> waiting;
    std::vector<std::function<void()>> timers;
    auto evaluate = webview_driver::detail::keepUndefined ([&] (const juce::String&, WebViewDriver::EvalCallback cb)
    {
        waiting.push_back (std::move (cb));
    },
    [] { return juce::String ("N"); },
    [&] (int, std::function<void()> f) { timers.push_back (std::move (f)); });

    auto held = std::make_shared<int> (0);
    std::weak_ptr<int> watch = held;
    bool done = false;
    evaluate ("6 * 7", [&done, held] (bool, juce::var, juce::String) { done = true; });
    held.reset();
    REQUIRE (waiting.size() == 1);
    REQUIRE (timers.size() == 1);
    REQUIRE_FALSE (watch.expired()); // in flight: the callback is needed

    auto answer = std::move (waiting[0]);
    waiting.clear();
    answer (true, juce::var (42), {});
    answer = nullptr; // the WebView lets go of its completion handler
    REQUIRE (done);
    CHECK (watch.expired()); // the deadline timer (still pending) holds nothing of it
    for (auto& t : timers)
        t();
}

TEST_CASE ("keepUndefined answers the evaluations in flight and queued when the evaluator is replaced",
           "[webview_driver][eval_completion]")
{
    // connect() run again replaces the bridge's evaluator; what the old one had
    // not answered gets an error, not silence until the client's own timeout.
    std::vector<WebViewDriver::EvalCallback> waiting;
    std::vector<std::function<void()>> timers;
    auto evaluate = webview_driver::detail::keepUndefined ([&] (const juce::String&, WebViewDriver::EvalCallback cb)
    {
        waiting.push_back (std::move (cb));
    },
    [] { return juce::String ("N"); },
    [&] (int, std::function<void()> f) { timers.push_back (std::move (f)); });

    std::vector<std::pair<bool, juce::String>> results;
    evaluate ("inFlight()", [&] (bool ok, juce::var, juce::String e) { results.emplace_back (ok, e); });
    evaluate ("queued()",   [&] (bool ok, juce::var, juce::String e) { results.emplace_back (ok, e); });
    REQUIRE (waiting.size() == 1);
    REQUIRE (results.empty());

    evaluate = nullptr; // replaced
    REQUIRE (results.size() == 2);
    for (const auto& r : results)
    {
        CHECK_FALSE (r.first);
        CHECK (r.second.contains ("evaluator replaced"));
    }

    // A late answer and the deadline change nothing.
    waiting[0] (true, juce::var ("N:u"), {});
    for (auto& t : timers)
        t();
    CHECK (results.size() == 2);
}

TEST_CASE ("keepUndefined's asWritten submits at once, and cancel fails what it has not answered",
           "[webview_driver][eval_completion]")
{
    std::vector<juce::String> sent;
    std::vector<WebViewDriver::EvalCallback> waiting;
    int timers = 0;
    auto evaluate = webview_driver::detail::keepUndefined ([&] (const juce::String& s, WebViewDriver::EvalCallback cb)
    {
        sent.push_back (s);
        waiting.push_back (std::move (cb));
    },
    [] { return juce::String ("N"); },
    [&] (int, std::function<void()>) { ++timers; });
    auto* k = evaluate.target<webview_driver::detail::KeepUndefined>();
    REQUIRE (k != nullptr);

    std::vector<std::pair<juce::String, juce::String>> results; // name, value or error
    auto record = [&results] (juce::String name)
    {
        return [&results, name] (bool ok, juce::var v, juce::String e) { results.emplace_back (name, ok ? v.toString() : "error: " + e); };
    };
    evaluate ("optedIn()", record ("optedIn"));
    k->asWritten ("first()",  record ("first"));
    k->asWritten ("second()", record ("second"));
    REQUIRE (sent.size() == 3); // neither waited for the opted-in request or each other
    CHECK (sent[1] == "first()");
    CHECK (sent[2] == "second()");
    CHECK (timers == 1);        // the opted-in request's deadline only

    waiting[2] (true, juce::var (2), {});
    REQUIRE (results.size() == 1);
    CHECK (results[0] == std::pair<juce::String, juce::String> ("second", "2"));

    k->cancel ("not completed: evaluator replaced");
    REQUIRE (results.size() == 3);
    for (size_t i = 1; i < results.size(); ++i)
        CHECK (results[i].second == "error: not completed: evaluator replaced");

    // Late answers do nothing, and a later request is refused without being sent.
    waiting[0] (true, juce::var ("N:u"), {});
    waiting[1] (true, juce::var (1), {});
    CHECK (results.size() == 3);
    k->asWritten ("after()", record ("after"));
    CHECK (sent.size() == 3);
    REQUIRE (results.size() == 4);
    CHECK (results[3] == std::pair<juce::String, juce::String> ("after", "error: not run: evaluator replaced"));
}

TEST_CASE ("keepUndefined finds the terminator of a large statement script in linear time",
           "[webview_driver][eval_completion]")
{
    // About 1 MB with one semicolon near the start, followed by code: the scan for
    // the trailing trivia walks the whole script and finds no terminator. Indexing
    // a UTF-8 String per position made it quadratic.
    {
        const juce::String code = "var big = 1;" + juce::String::repeatedString (" ", 1 << 20) + "big";
        ScriptedEvaluator page;
        page.answers = { answer ({}), answer ({}), ranWith (page, 1) };

        const auto start = juce::Time::getMillisecondCounterHiRes();
        auto out = evaluateKeepingUndefined (page, code);
        const auto elapsedMs = juce::Time::getMillisecondCounterHiRes() - start;

        REQUIRE (out.ok);
        REQUIRE ((int) out.value == 1);
        REQUIRE (page.scripts.size() == 3);                        // tagged, parse-only, as written
        REQUIRE (page.scripts[2] == code);
        REQUIRE (page.ran == 1);
        CHECK (elapsedMs < 5000.0);
    }

    // About 1 MB of trailing comments full of semicolons after the terminator.
    {
        const auto trivia = juce::String::repeatedString (" /* ; */ // ;\n", 1 << 16);
        const juce::String code = "++calls;" + trivia;
        ScriptedEvaluator page;
        page.answers = { answer ({}), answer ({}), answer ("N:p"), ranWith (page, 1) };

        const auto start = juce::Time::getMillisecondCounterHiRes();
        auto out = evaluateKeepingUndefined (page, code);
        const auto elapsedMs = juce::Time::getMillisecondCounterHiRes() - start;

        REQUIRE (out.ok);
        REQUIRE ((int) out.value == 1);
        REQUIRE (page.scripts.size() == 4);                        // tagged, parse-only, the cut, tagged cut
        REQUIRE (page.scripts[2].contains ("(a.\n" + trivia + "\nb)"));
        REQUIRE (page.scripts[3].endsWith (taggedCall ("++calls")));
        REQUIRE (page.ran == 1);
        CHECK (elapsedMs < 5000.0);
    }
}

TEST_CASE ("keepUndefined tags an expression after any ECMAScript whitespace, and one that starts with a decrement",
           "[webview_driver][eval_completion]")
{
    // Tab, VT, FF, NBSP, ZWNBSP (BOM), the other Zs spaces, LS and PS.
    for (const juce::juce_wchar ws : { 0x09, 0x0b, 0x0c, 0xa0, 0xfeff, 0x1680, 0x2000, 0x200a, 0x202f, 0x205f, 0x3000, 0x2028, 0x2029 })
    {
        const auto code = juce::String::charToString (ws) + "++calls, void 0";
        INFO ("whitespace U+" << juce::String::toHexString ((int) ws));
        ScriptedEvaluator page;
        page.answers = { ranWith (page, "N:u") };
        auto out = evaluateKeepingUndefined (page, code);
        REQUIRE (out.ok);
        REQUIRE (out.value.isUndefined());
        REQUIRE (page.scripts.size() == 1);
        REQUIRE (page.scripts[0].endsWith (taggedCall (code)));
        REQUIRE (page.ran == 1);
    }

    ScriptedEvaluator page;
    page.answers = { ranWith (page, "N:u") };
    auto out = evaluateKeepingUndefined (page, "--calls, void 0");
    REQUIRE (out.value.isUndefined());
    REQUIRE (page.scripts.size() == 1);
    REQUIRE (page.scripts[0].endsWith (taggedCall ("--calls, void 0")));
    REQUIRE (page.ran == 1);

    // An HTML-like comment may hide a leading block from the scan, so a script
    // that starts with one runs as written; so does other non-ASCII.
    const juce::StringArray rawScripts { "--> c\n{ a: 1 }", "\n--> c\n{ a: 1 }", "<!-- c\n{ a: 1 }",
                                         juce::String::charToString (0xe9) + " = 1" };
    for (const auto& code : rawScripts)
    {
        ScriptedEvaluator raw;
        raw.answers = { ranWith (raw, 1) };
        evaluateKeepingUndefined (raw, code);
        REQUIRE (raw.scripts.size() == 1);
        REQUIRE (raw.scripts[0] == code);
    }
}

TEST_CASE ("keepUndefined finds the terminator before trailing comments, however many semicolons they hold",
           "[webview_driver][eval_completion]")
{
    for (const juce::String trivia : { " // ;;;;", " /* ;;;; */ // ;;;;\n", " // ;\n// ;\n// ;\n// ;\n// ;" })
    {
        const auto code = "++calls;" + trivia;
        INFO (code);
        ScriptedEvaluator page;
        page.answers = { answer ({}), answer ({}), answer ("N:p"), ranWith (page, "N:u") };
        auto out = evaluateKeepingUndefined (page, code);
        REQUIRE (out.ok);
        REQUIRE (out.value.isUndefined());
        REQUIRE (page.scripts.size() == 4);
        REQUIRE (page.scripts[2].contains ("(a.\n" + trivia + "\nb)"));
        REQUIRE (page.scripts[3].endsWith (taggedCall ("++calls")));
        REQUIRE (page.ran == 1);
    }

    // Semicolons inside strings, templates and regular expressions are no
    // candidates: the lexer sees the literal, so the real terminator comes first
    // however many of them look like one followed by a comment.
    for (const juce::String code : { "f(\";//\"); // c;",
                                     "++calls, void \";//;//;//;//\";",
                                     "++calls, `;//${ { a: ';//' }.a };//`; // c",
                                     "++calls, /;\\/\\/[;/]/.source; // c",
                                     "++calls, 1 / 2 / 3; // c;" })
    {
        INFO (code);
        const auto at = code.lastIndexOfChar (';') == code.length() - 1 && ! code.contains ("// c")
                          ? code.length() - 1
                          : code.lastIndexOf ("; // c");
        ScriptedEvaluator page;
        page.answers = { answer ({}), answer ({}), answer ("N:p"), ranWith (page, "N:u") };
        auto out = evaluateKeepingUndefined (page, code);
        REQUIRE (out.value.isUndefined());
        REQUIRE (page.scripts.size() == 4);
        REQUIRE (page.scripts[2].contains ("(a.\n" + code.substring (at + 1) + "\nb)"));
        REQUIRE (page.scripts[3].endsWith (taggedCall (code.substring (0, at))));
        REQUIRE (page.ran == 1);
    }
}

TEST_CASE ("keepUndefined accepts HTML-like comments in the trailing trivia",
           "[webview_driver][eval_completion]")
{
    for (const juce::String rest : { " <!-- comment", "\n--> comment", "\n  --> comment\n", " // a\n--> b <!-- c" })
    {
        const auto code = "++calls;" + rest;
        INFO (code);
        ScriptedEvaluator page;
        page.answers = { answer ({}), answer ({}), answer ("N:p"), ranWith (page, "N:u") };
        auto out = evaluateKeepingUndefined (page, code);
        REQUIRE (out.value.isUndefined());
        REQUIRE (page.scripts.size() == 4);
        REQUIRE (page.scripts[2].contains ("(a.\n" + rest + "\nb)"));
        REQUIRE (page.scripts[3].endsWith (taggedCall ("++calls")));
        REQUIRE (page.ran == 1);
    }
}

TEST_CASE ("keepUndefined only accepts a cut whose expression ends outside any comment or literal",
           "[webview_driver][eval_completion]")
{
    // `--calls // ; /*` + newline + `calls += 2; // */`: the semicolon in the line
    // comment, with the rest read on its own, looks like a terminator followed by
    // a block comment. Each cut probe therefore also parses the expression with a
    // token right after it on the same line, as the last thing in the request, so
    // an expression that ends inside a comment or literal cannot parse.
    const juce::String code = "--calls // ; /*\ncalls += 2; // */";
    ScriptedEvaluator page;
    page.answers = { answer ({}), answer ({}), answer ({}), answer ({}), ranWith (page, {}) };
    evaluateKeepingUndefined (page, code);
    REQUIRE (page.scripts.size() == 5);
    for (int i : { 2, 3 })
    {
        const auto& probe = page.scripts[(size_t) i];
        REQUIRE (probe.startsWith ("if (0) {"));
        const auto expr = probe.fromLastOccurrenceOf ("(() => { ((\n", false, false).upToLastOccurrenceOf (")) });", false, false);
        REQUIRE (code.startsWith (expr + ";"));
        REQUIRE (probe.endsWith ("(() => { ((\n" + expr + ")) });\n} else \"N:p\""));
    }
    REQUIRE (page.scripts[4] == code); // no cut passed: the code runs as written
    REQUIRE (page.ran == 1);
}

TEST_CASE ("keepUndefined runs exactly the code before the real terminator, for a corpus of statement scripts",
           "[webview_driver][eval_completion]")
{
    // The page answers like a parser: only the cut at the real terminator passes
    // its probe. Whatever the candidates, that cut is among them and what runs is
    // the original minus only its trailing trivia.
    for (const auto& [code, expected] : eval_completion_corpus::statementScripts())
    {
        INFO (code);
        REQUIRE (code.startsWith (expected + ";"));
        ScriptedEvaluator page;
        const auto parser = [&page, cut = expected] (const WebViewDriver::EvalCallback& cb)
        {
            const auto& script = page.scripts.back();
            if (script.startsWith ("if (0) {"))
                return cb (true, script.endsWith ("(() => { ((\n" + cut + ")) });\n} else \"N:p\"") ? juce::var ("N:p") : juce::var(), {});
            if (! script.endsWith (taggedCall (cut)))
                return cb (true, juce::var(), {}); // the whole statement script is no expression
            ++page.ran;
            cb (true, "N:u", {});
        };
        page.answers.assign (9, parser);
        auto out = evaluateKeepingUndefined (page, code);
        REQUIRE (out.value.isUndefined());
        REQUIRE (page.scripts.back().endsWith (taggedCall (expected)));
        REQUIRE (page.ran == 1);
    }
}

TEST_CASE ("keepUndefined tries every cut that commit afd313f tried, first and in the same order",
           "[webview_driver][eval_completion]")
{
    // A script that afd313f reported as undefined must still be: its cuts come
    // first, unchanged, and at most two others after them.
    using webview_driver::detail::terminatorCandidates;
    for (const auto& [code, expected] : eval_completion_corpus::statementScripts())
    {
        INFO (code);
        const auto before = webview_driver::reference_afd313f::terminatorCandidates (code);
        const auto now    = terminatorCandidates (code);
        REQUIRE (now.size() <= before.size() + 2);
        for (int i = 0; i < before.size(); ++i)
            REQUIRE (now[i] == before[i]);
        REQUIRE (now.contains (expected.length()));
    }
}

TEST_CASE ("keepUndefined still finds the terminator when the lexer misreads a slash, at the cost of requests",
           "[webview_driver][eval_completion]")
{
    // The lexer takes the `}` of a function declaration for an object literal's, so
    // it reads the regular expression after it as a division and the string's
    // `;//` as a terminator and a comment. afd313f's four cuts are all in the
    // string; the last semicolon that only trivia follows comes right after them.
    const juce::String expected = "(() => { function f() {} /\"/.test(\";//;//;//;//\") })()";
    const auto code = expected + ";";
    ScriptedEvaluator page;
    const auto acceptOnlyTheRealCut = [&page] (const WebViewDriver::EvalCallback& cb)
    {
        cb (true, page.scripts.back().contains ("(a.\n\nb)") ? juce::var ("N:p") : juce::var(), {});
    };
    page.answers = { answer ({}), answer ({}), acceptOnlyTheRealCut, acceptOnlyTheRealCut, acceptOnlyTheRealCut,
                     acceptOnlyTheRealCut, acceptOnlyTheRealCut, ranWith (page, "N:u") };
    auto out = evaluateKeepingUndefined (page, code);
    REQUIRE (out.value.isUndefined());
    REQUIRE (page.scripts.size() == 8);
    REQUIRE (page.scripts[7].endsWith (taggedCall (expected)));
    REQUIRE (page.ran == 1);
}

TEST_CASE ("WebViewDriver eval_big reassembles a large result in one request",
           "[webview_driver][bridge]")
{
    auto disc = tempDisc ("wvd_disc_evalbig.json");
    WebViewDriver bridge;
    const int port = bridge.start (19111, disc);
    REQUIRE (port != 0);

    // A 150 KB value (well past the ~100KB WKWebView single-return stall this op
    // exists to dodge), plus an empty one.
    auto page = std::make_shared<FakeBigPage>();
    page->valueOf = [] (const juce::String& expr)
    {
        return expr.startsWith ("window.empty") ? std::u16string() : repeatU16 (u'X', 150000);
    };
    auto calls = std::make_shared<int> (0);
    bridge.setEvalFunction ([page, calls] (const juce::String& code, WebViewDriver::EvalCallback cb)
    {
        ++(*calls);
        page->eval (code, cb);
    });

    auto c = authedClient (port, tokenOf (disc));
    // A trailing line comment must not swallow the wrapper's closing paren.
    REQUIRE (sendLine (*c, R"({"id":80,"op":"eval_big","code":"window.bigState // the whole state"})"));
    const auto r = recvBigReply (*c, 5000);

    REQUIRE ((bool) r.getProperty ("ok", false));
    REQUIRE ((int) r.getProperty ("id", -1) == 80);
    REQUIRE (r.getProperty ("op", juce::var()).toString() == "eval_big");
    const auto result = r.getProperty ("result", juce::var()).toString();
    REQUIRE (result.length() == 150000);
    REQUIRE (result == juce::String::repeatedString ("X", 150000));
    REQUIRE (*calls == 4);               // 1 init + 3 chunk reads (60000 + 60000 + 30000)
    REQUIRE (page->store.empty());       // the page copy is deleted after the last chunk
    // The expression is evaluated in a function of its own and passed to the helper.
    REQUIRE (page->initScripts[0].endsWith ("})((function(){return (\nwindow.bigState // the whole state\n);})())"));

    // An empty value is ok with an empty result, and its page copy is cleaned up.
    REQUIRE (sendLine (*c, R"({"id":81,"op":"eval_big","code":"window.empty"})"));
    const auto e = recvReply (*c, 3000);
    REQUIRE ((bool) e.getProperty ("ok", false));
    REQUIRE (e.getProperty ("result", juce::var()).toString().isEmpty());
    REQUIRE (page->store.empty());

    bridge.stop();
}

TEST_CASE ("WebViewDriver eval_big never splits a surrogate pair across chunks",
           "[webview_driver][bridge]")
{
    auto disc = tempDisc ("wvd_disc_evalbig_sur.json");
    WebViewDriver bridge;
    const int port = bridge.start (19151, disc);
    REQUIRE (port != 0);

    // U+1F600 straddles the 60000-unit boundary: units 59999 (high) + 60000 (low).
    const auto value = repeatU16 (u'x', 59999) + std::u16string (u"\U0001F600") + repeatU16 (u'y', 1000);
    auto page = std::make_shared<FakeBigPage>();
    page->valueOf = [value] (const juce::String&) { return value; };
    bridge.setEvalFunction ([page] (const juce::String& code, WebViewDriver::EvalCallback cb) { page->eval (code, cb); });

    auto c = authedClient (port, tokenOf (disc));
    REQUIRE (sendLine (*c, R"({"id":85,"op":"eval_big","code":"window.s"})"));
    const auto r = recvBigReply (*c, 5000);
    REQUIRE ((bool) r.getProperty ("ok", false));
    REQUIRE (r.getProperty ("result", juce::var()).toString() == fromU16 (value));

    bridge.stop();
}

TEST_CASE ("WebViewDriver eval_big fails instead of returning a truncated result",
           "[webview_driver][bridge]")
{
    auto disc = tempDisc ("wvd_disc_evalbig_bad.json");
    WebViewDriver bridge;
    const int port = bridge.start (19161, disc);
    REQUIRE (port != 0);

    auto page = std::make_shared<FakeBigPage>();
    page->valueOf = [] (const juce::String&) { return repeatU16 (u'Z', 100000); };
    bridge.setEvalFunction ([page] (const juce::String& code, WebViewDriver::EvalCallback cb) { page->eval (code, cb); });
    auto c = authedClient (port, tokenOf (disc));

    // A chunk that comes back short...
    page->truncateChunk = 10;
    REQUIRE (sendLine (*c, R"({"id":86,"op":"eval_big","code":"window.s"})"));
    const auto shortChunk = recvReply (*c, 3000);
    REQUIRE_FALSE ((bool) shortChunk.getProperty ("ok", true));
    REQUIRE_FALSE (shortChunk.hasProperty ("result"));
    REQUIRE (shortChunk.getProperty ("error", juce::var()).getProperty ("code", juce::var()).toString() == "EVAL_ERROR");
    REQUIRE (page->cleanups == 1);   // the page copy is deleted on error too
    REQUIRE (page->store.empty());

    // ...or not at all (the page reloaded and lost the stash).
    page->truncateChunk = 0;
    page->dropValue     = true;
    REQUIRE (sendLine (*c, R"({"id":87,"op":"eval_big","code":"window.s"})"));
    const auto missing = recvReply (*c, 3000);
    REQUIRE_FALSE ((bool) missing.getProperty ("ok", true));
    REQUIRE (missing.getProperty ("error", juce::var()).getProperty ("code", juce::var()).toString() == "EVAL_ERROR");

    bridge.stop();
}

TEST_CASE ("WebViewDriver concurrent eval_big requests don't interfere, even completing out of order",
           "[webview_driver][bridge]")
{
    auto disc = tempDisc ("wvd_disc_evalbig_conc.json");
    WebViewDriver bridge;
    const int port = bridge.start (19171, disc);
    REQUIRE (port != 0);

    auto page = std::make_shared<FakeBigPage>();
    page->valueOf = [] (const juce::String& expr)
    {
        return expr == "window.a" ? repeatU16 (u'A', 70000) : repeatU16 (u'B', 130000);
    };

    // The evaluator only queues; the test completes the NEWEST pending script first,
    // so the two requests' init/chunk reads interleave and finish out of order.
    using Pending = std::vector<std::pair<juce::String, WebViewDriver::EvalCallback>>;
    auto pending = std::make_shared<Pending>();
    bridge.setEvalFunction ([pending] (const juce::String& code, WebViewDriver::EvalCallback cb)
    {
        pending->emplace_back (code, std::move (cb));
    });

    auto c = authedClient (port, tokenOf (disc));
    REQUIRE (sendLine (*c, R"({"id":1001,"op":"eval_big","code":"window.a"})"));
    REQUIRE (sendLine (*c, R"({"id":1002,"op":"eval_big","code":"window.b"})"));

    std::map<int, juce::var> replies;
    LineReader reader;
    const auto start = juce::Time::getMillisecondCounter();
    while (replies.size() < 2 && juce::Time::getMillisecondCounter() - start < 8000)
    {
        pumpMessages (2);
        if (! pending->empty())
        {
            auto [code, cb] = pending->back();
            pending->pop_back();
            page->eval (code, cb);
        }
        for (const auto& v : reader.poll (*c, 1))
            replies[(int) v.getProperty ("id", -1)] = v;
    }

    REQUIRE (replies.size() == 2);
    REQUIRE ((bool) replies[1001].getProperty ("ok", false));
    REQUIRE ((bool) replies[1002].getProperty ("ok", false));
    REQUIRE (replies[1001].getProperty ("result", juce::var()).toString() == juce::String::repeatedString ("A", 70000));
    REQUIRE (replies[1002].getProperty ("result", juce::var()).toString() == juce::String::repeatedString ("B", 130000));
    REQUIRE (page->store.empty());

    // Distinct per-request keys: the two inits named different page slots.
    REQUIRE (page->initScripts.size() == 2);
    const auto key = [] (const juce::String& js) { return js.fromFirstOccurrenceOf ("init ", false, false).upToFirstOccurrenceOf ("*/", false, false); };
    REQUIRE (key (page->initScripts[0]) != key (page->initScripts[1]));

    bridge.stop();
}

TEST_CASE ("WebViewDriver: a client that never reads stalls neither the message thread nor stop()",
           "[webview_driver][bridge]")
{
    auto disc = tempDisc ("wvd_disc_noread.json");
    WebViewDriver bridge;
    const int port = bridge.start (19181, disc);
    REQUIRE (port != 0);

    // Every eval replies with ~1 MB — far more than the socket buffers hold once
    // a few pile up unread.
    auto evals = std::make_shared<std::atomic<int>> (0);
    const auto big = juce::String::repeatedString ("R", 1024 * 1024);
    bridge.setEvalFunction ([evals, big] (const juce::String&, WebViewDriver::EvalCallback cb)
    {
        ++(*evals);
        cb (true, juce::var (big), {});
    });

    auto c = authedClient (port, tokenOf (disc));
    constexpr int kRequests = 24;
    for (int i = 0; i < kRequests; ++i)
        REQUIRE (sendLine (*c, "{\"id\":" + juce::String (i) + ",\"op\":\"eval\",\"code\":\"x\"}"));

    // The client never reads. Replies are only queued on the message thread, so it
    // keeps serving every request (previously it blocked inside the first send).
    const auto start = juce::Time::getMillisecondCounter();
    while (evals->load() < kRequests && juce::Time::getMillisecondCounter() - start < 5000)
        pumpMessages (10);
    REQUIRE (evals->load() == kRequests);

    const auto t0 = juce::Time::getMillisecondCounter();
    bridge.stop();
    REQUIRE (juce::Time::getMillisecondCounter() - t0 < 2000u);
}

TEST_CASE ("WebViewDriver bounds returns the registered screen rectangle", "[webview_driver][bridge]")
{
    auto disc = tempDisc ("wvd_disc_bounds.json");
    WebViewDriver bridge;
    const int port = bridge.start (18971, disc);
    REQUIRE (port != 0);

    bridge.setBoundsFunction ([] { return juce::Rectangle<int> (10, 20, 300, 400); });

    auto c = authedClient (port, tokenOf (disc));
    REQUIRE (sendLine (*c, R"({"id":20,"op":"bounds"})"));
    const auto r = recvReply (*c, 3000);

    REQUIRE ((bool) r.getProperty ("ok", false));
    REQUIRE ((int) r.getProperty ("x", -1) == 10);
    REQUIRE ((int) r.getProperty ("y", -1) == 20);
    REQUIRE ((int) r.getProperty ("w", -1) == 300);
    REQUIRE ((int) r.getProperty ("h", -1) == 400);

    bridge.stop();
}

TEST_CASE ("WebViewDriver shot returns the path, surfaces errors, and threads the crop rect",
           "[webview_driver][bridge]")
{
    auto disc = tempDisc ("wvd_disc_shot.json");
    WebViewDriver bridge;
    const int port = bridge.start (19011, disc);
    REQUIRE (port != 0);

    // Fake capturer: record the crop rect, echo the requested path, except a "fail"
    // path which errors.
    auto lastCrop = std::make_shared<juce::Rectangle<int>> (-1, -1, -1, -1);
    bridge.setScreenshotFunction ([lastCrop] (juce::File target, juce::Rectangle<int> crop, WebViewDriver::ScreenshotCallback cb)
    {
        *lastCrop = crop;
        const auto p = target.getFullPathName();
        if (p.contains ("fail")) cb (false, {}, "capture failed");
        else                     cb (true, p, {});
    });

    auto c = authedClient (port, tokenOf (disc));

    // No rect -> empty crop (whole window).
    REQUIRE (sendLine (*c, R"({"id":30,"op":"shot","path":"/tmp/wvd_ok.png"})"));
    const auto ok = recvReply (*c, 3000);
    REQUIRE ((bool) ok.getProperty ("ok", false));
    REQUIRE ((int) ok.getProperty ("id", -1) == 30);
    // The server replies with juce::File(path).getFullPathName(), which is
    // platform-normalized ("/tmp/x" becomes "D:\\tmp\\x" on Windows) — compare
    // through the same transformation instead of the raw wire string.
    REQUIRE (ok.getProperty ("path", juce::var()).toString() == juce::File ("/tmp/wvd_ok.png").getFullPathName());
    REQUIRE (lastCrop->isEmpty());

    // With a rect -> threaded through to the capturer verbatim.
    REQUIRE (sendLine (*c, R"({"id":32,"op":"shot","path":"/tmp/wvd_crop.png","rect":{"x":5,"y":6,"w":70,"h":80}})"));
    const auto cropped = recvReply (*c, 3000);
    REQUIRE ((bool) cropped.getProperty ("ok", false));
    REQUIRE (*lastCrop == juce::Rectangle<int> (5, 6, 70, 80));

    // Error path still surfaces.
    REQUIRE (sendLine (*c, R"({"id":31,"op":"shot","path":"/tmp/fail.png"})"));
    const auto bad = recvReply (*c, 3000);
    REQUIRE_FALSE ((bool) bad.getProperty ("ok", true));
    const auto badErr = bad.getProperty ("error", juce::var());
    REQUIRE (badErr.getProperty ("code", juce::var()).toString() == "SCREENSHOT_FAILED");
    REQUIRE (badErr.getProperty ("message", juce::var()).toString() == "capture failed");

    // Out-of-range / non-numeric rect values are clamped (a double->int cast of them
    // would be undefined behaviour), and negative sizes floor at 0.
    REQUIRE (sendLine (*c, R"({"id":33,"op":"shot","path":"/tmp/wvd_huge.png","rect":{"x":1e300,"y":-1e300,"w":1e300,"h":-5}})"));
    REQUIRE ((bool) recvReply (*c, 3000).getProperty ("ok", false));
    REQUIRE (*lastCrop == juce::Rectangle<int> (1000000, -1000000, 1000000, 0));

    REQUIRE (sendLine (*c, R"({"id":34,"op":"shot","path":"/tmp/wvd_str.png","rect":{"x":"abc","y":2.9,"w":10,"h":20}})"));
    REQUIRE ((bool) recvReply (*c, 3000).getProperty ("ok", false));
    REQUIRE (*lastCrop == juce::Rectangle<int> (0, 2, 10, 20));

    bridge.stop();
}

TEST_CASE ("WebViewDriver eval without a registered evaluator reports 'no webview'",
           "[webview_driver][bridge]")
{
    auto disc = tempDisc ("wvd_disc_noeval.json");
    WebViewDriver bridge;
    const int port = bridge.start (19021, disc);
    REQUIRE (port != 0);
    // deliberately no setEvalFunction()

    auto c = authedClient (port, tokenOf (disc));
    REQUIRE (sendLine (*c, R"({"id":40,"op":"eval","code":"1"})"));
    const auto r = recvReply (*c, 3000);
    REQUIRE_FALSE ((bool) r.getProperty ("ok", true));
    const auto noEvalErr = r.getProperty ("error", juce::var());
    REQUIRE (noEvalErr.getProperty ("code", juce::var()).toString() == "NO_WEBVIEW");
    REQUIRE (noEvalErr.getProperty ("message", juce::var()).toString() == "no webview");

    bridge.stop();
}

TEST_CASE ("WebViewDriver shot_stream streams frame events and replies with the count",
           "[webview_driver][bridge]")
{
    auto disc = tempDisc ("wvd_disc_stream.json");
    WebViewDriver bridge;
    const int port = bridge.start (19121, disc);
    REQUIRE (port != 0);

    auto outDir = juce::File::getSpecialLocation (juce::File::tempDirectory)
                      .getChildFile ("wvd_stream_" + juce::Uuid().toString());

    // Fake capturer: deliver 3 synthetic frames from a worker thread (as the native
    // capture does), then finish. Real capture can't run headless; this exercises
    // the op/sink plumbing.
    auto seenDir = std::make_shared<juce::File>();
    auto seenFps = std::make_shared<int> (0);
    auto worker  = std::make_shared<std::thread>();
    bridge.setStreamFunction ([seenDir, seenFps, worker] (juce::File dir, int fps, int /*durMs*/, juce::Rectangle<int> /*crop*/,
                                                          WebViewDriver::StreamFrameCallback onFrame,
                                                          WebViewDriver::StreamDoneCallback onDone)
    {
        *seenDir = dir;
        *seenFps = fps;
        *worker = std::thread ([dir, onFrame, onDone]
        {
            for (int i = 0; i < 3; ++i)
                onFrame (dir.getChildFile ("frame" + juce::String (i) + ".png").getFullPathName(), i * 0.033, 120, 80);
            onDone (true, 3, {});
        });
    });

    auto c = authedClient (port, tokenOf (disc));
    auto req = juce::DynamicObject::Ptr (new juce::DynamicObject());
    req->setProperty ("id", 90);
    req->setProperty ("op", "shot_stream");
    req->setProperty ("fps", 24);
    req->setProperty ("durationMs", 100);
    req->setProperty ("dir", outDir.getFullPathName());
    REQUIRE (sendLine (*c, juce::JSON::toString (juce::var (req.get()), true)));

    // Expect 3 `frame` sink events plus the shot_stream reply (order: sinks may
    // interleave, but all four arrive).
    const auto lines = recvLines (*c, 4, 3000);
    int frames = 0, replyCount = -1;
    bool replyOk = false;
    juce::String replyDir;
    juce::var replyErr;
    for (const auto& v : lines)
    {
        const auto op2 = v.getProperty ("op", juce::var()).toString();
        if (op2 == "sink")
        {
            const auto ev = v.getProperty ("event", juce::var());
            if (ev.getProperty ("kind", juce::var()).toString() == "frame")
            {
                ++frames;
                REQUIRE (ev.getProperty ("data", juce::var()).getProperty ("path", juce::var()).toString().endsWith (".png"));
                REQUIRE ((int) ev.getProperty ("data", juce::var()).getProperty ("w", 0) == 120);
            }
        }
        else if (op2 == "shot_stream")
        {
            replyOk    = (bool) v.getProperty ("ok", false);
            replyCount = (int) v.getProperty ("count", -1);
            replyDir   = v.getProperty ("dir", juce::var()).toString();
            replyErr   = v.getProperty ("error", juce::var());
        }
    }
    if (worker->joinable()) worker->join();

    REQUIRE (frames == 3);
    REQUIRE (replyOk);
    REQUIRE (replyCount == 3);
    REQUIRE (replyErr.isVoid());                              // a success carries no error object
    REQUIRE (replyDir == outDir.getFullPathName());           // the requested dir is echoed...
    REQUIRE (*seenDir == outDir);                             // ...and threaded to the capturer
    REQUIRE (outDir.isDirectory());                           // created before capture starts
    REQUIRE (*seenFps == 24); // request params threaded through to the capturer

    bridge.stop();
    outDir.deleteRecursively();
}

TEST_CASE ("WebViewDriver shot_stream reports a non-fatal problem as a warning, not an error",
           "[webview_driver][bridge]")
{
    auto disc = tempDisc ("wvd_disc_stream_warn.json");
    WebViewDriver bridge;
    const int port = bridge.start (19191, disc);
    REQUIRE (port != 0);

    auto outDir = juce::File::getSpecialLocation (juce::File::tempDirectory)
                      .getChildFile ("wvd_stream_warn_" + juce::Uuid().toString());
    bridge.setStreamFunction ([] (juce::File, int, int, juce::Rectangle<int>,
                                  WebViewDriver::StreamFrameCallback, WebViewDriver::StreamDoneCallback onDone)
    {
        onDone (true, 2, "stopCapture warning");
    });

    auto c = authedClient (port, tokenOf (disc));
    REQUIRE (sendLine (*c, "{\"id\":92,\"op\":\"shot_stream\",\"dir\":" + juce::JSON::toString (outDir.getFullPathName()) + "}"));
    const auto r = recvReply (*c, 3000);
    REQUIRE ((bool) r.getProperty ("ok", false));
    REQUIRE ((int) r.getProperty ("count", -1) == 2);
    REQUIRE_FALSE (r.hasProperty ("error"));
    REQUIRE (r.getProperty ("warning", juce::var()).toString() == "stopCapture warning");

    bridge.stop();
    outDir.deleteRecursively();
}

TEST_CASE ("WebViewDriver stop() waits for an in-flight capture to complete",
           "[webview_driver][bridge]")
{
    auto disc = tempDisc ("wvd_disc_stream_stop.json");
    WebViewDriver bridge;
    const int port = bridge.start (19201, disc);
    REQUIRE (port != 0);

    auto outDir = juce::File::getSpecialLocation (juce::File::tempDirectory)
                      .getChildFile ("wvd_stream_stop_" + juce::Uuid().toString());
    auto started  = std::make_shared<std::atomic<bool>> (false);
    auto finished = std::make_shared<std::atomic<bool>> (false);
    auto worker   = std::make_shared<std::thread>();
    bridge.setStreamFunction ([started, finished, worker] (juce::File, int, int, juce::Rectangle<int>,
                                                           WebViewDriver::StreamFrameCallback,
                                                           WebViewDriver::StreamDoneCallback onDone)
    {
        started->store (true);
        *worker = std::thread ([finished, onDone]
        {
            juce::Thread::sleep (300);
            onDone (true, 0, {});
            finished->store (true);
        });
    });

    auto c = authedClient (port, tokenOf (disc));
    REQUIRE (sendLine (*c, "{\"id\":93,\"op\":\"shot_stream\",\"dir\":" + juce::JSON::toString (outDir.getFullPathName()) + "}"));
    const auto t0 = juce::Time::getMillisecondCounter();
    while (! started->load() && juce::Time::getMillisecondCounter() - t0 < 3000)
        pumpMessages (5);
    REQUIRE (started->load());

    bridge.stop();                 // must not return while the capture still runs
    REQUIRE (finished->load());

    worker->join();
    outDir.deleteRecursively();
}

TEST_CASE ("WebViewDriver shot_stream reports unavailable without a stream function",
           "[webview_driver][bridge]")
{
    auto disc = tempDisc ("wvd_disc_stream_na.json");
    WebViewDriver bridge;
    const int port = bridge.start (19131, disc);
    REQUIRE (port != 0);
    // deliberately no setStreamFunction()

    auto c = authedClient (port, tokenOf (disc));
    REQUIRE (sendLine (*c, R"({"id":91,"op":"shot_stream"})"));
    const auto r = recvReply (*c, 3000);
    REQUIRE_FALSE ((bool) r.getProperty ("ok", true));
    REQUIRE (r.getProperty ("error", juce::var()).getProperty ("code", juce::var()).toString() == "SCREENSHOT_UNAVAILABLE");

    bridge.stop();
}
#endif // JUCE_MODAL_LOOPS_PERMITTED

TEST_CASE ("computeCropPx maps a viewport rect to clamped device pixels", "[webview_driver][screenshot]")
{
    using juce::Rectangle;
    const Rectangle<int>   image (0, 0, 1000, 800);            // captured image, device px
    const Rectangle<float> comp  (0.0f, 28.0f, 500.0f, 372.0f); // WebView at (0,28) pts, below a 28pt title bar
    const double scale = 2.0;

    // No viewport crop -> the whole component, scaled to device px.
    REQUIRE (webview_driver::detail::computeCropPx (image, comp, {}, scale) == Rectangle<int> (0, 56, 1000, 744));

    // A viewport sub-rect (logical px relative to the component) -> offset then scaled.
    // x=(0+10)*2=20  y=(28+20)*2=96  w=100*2=200  h=50*2=100
    REQUIRE (webview_driver::detail::computeCropPx (image, comp, Rectangle<int> (10, 20, 100, 50), scale)
             == Rectangle<int> (20, 96, 200, 100));

    // A rect spilling past the image edge is clamped to the image bounds.
    {
        const auto px = webview_driver::detail::computeCropPx (image, comp, Rectangle<int> (450, 360, 200, 100), scale);
        REQUIRE (px.getX() == 900);
        REQUIRE (px.getRight() == 1000);   // 1300 clamped
        REQUIRE (px.getBottom() == 800);   //  976 clamped
    }

    // A region fully outside the image -> empty (caller then falls back to no crop).
    REQUIRE (webview_driver::detail::computeCropPx (image, Rectangle<float> (2000.0f, 2000.0f, 10.0f, 10.0f), {}, scale).isEmpty());

    // Degenerate scale or image -> empty.
    REQUIRE (webview_driver::detail::computeCropPx (image, comp, {}, 0.0).isEmpty());
    REQUIRE (webview_driver::detail::computeCropPx ({}, comp, {}, scale).isEmpty());

    // A crop far outside int range after scaling can't overflow the conversion.
    const int big = std::numeric_limits<int>::max() - 10;
    REQUIRE (webview_driver::detail::computeCropPx (image, comp, Rectangle<int> (big, big, 100, 100), 1.0e6).isEmpty());
}

TEST_CASE ("componentInCapturedWindowPts handles full-window and client-only captures",
           "[webview_driver][screenshot]")
{
    using juce::Rectangle;
    const Rectangle<int> windowPx (0, 0, 1200, 900);
    const Rectangle<int> clientInWindowPx (8, 31, 1184, 861);
    const Rectangle<int> componentInClientPts (10, 20, 500, 400);
    constexpr double scale = 1.5;

    const auto inWholeWindow = webview_driver::detail::componentInCapturedWindowPts (
        windowPx, windowPx, clientInWindowPx, componentInClientPts, scale);
    REQUIRE (std::abs (inWholeWindow.getX() - 15.333333f) < 0.0001f);
    REQUIRE (std::abs (inWholeWindow.getY() - 40.666667f) < 0.0001f);
    REQUIRE (std::abs (inWholeWindow.getWidth()  - 500.0f) < 0.0001f);
    REQUIRE (std::abs (inWholeWindow.getHeight() - 400.0f) < 0.0001f);

    const Rectangle<int> clientCapture (0, 0, 1184, 861);
    const auto inClientOnly = webview_driver::detail::componentInCapturedWindowPts (
        clientCapture, windowPx, clientInWindowPx, componentInClientPts, scale);
    REQUIRE (inClientOnly == Rectangle<float> (10.0f, 20.0f, 500.0f, 400.0f));

    REQUIRE (webview_driver::detail::componentInCapturedWindowPts (
        windowPx, windowPx, clientInWindowPx, componentInClientPts, 0.0).isEmpty());
}

TEST_CASE ("WebViewDriver hello reports protocol version + capabilities", "[webview_driver][bridge]")
{
    auto disc = tempDisc ("wvd_disc_hello.json");
    WebViewDriver bridge;
    const int port = bridge.start (19031, disc);
    REQUIRE (port != 0);
    bridge.setScreenshotFunction ([] (juce::File, juce::Rectangle<int>, WebViewDriver::ScreenshotCallback cb) { cb (true, "/x.png", {}); });

    auto c = authedClient (port, tokenOf (disc));
    REQUIRE (sendLine (*c, R"({"id":50,"op":"hello"})"));
    const auto r = recvReply (*c, 2000);

    REQUIRE ((bool) r.getProperty ("ok", false));
    REQUIRE ((int) r.getProperty ("id", -1) == 50);
    REQUIRE ((int) r.getProperty ("protocolVersion", 0) == 2);
    REQUIRE ((bool) r.getProperty ("authRequired", false)); // token gate is active

    // The module build, so a client can name it when a capability is missing:
    // protocolVersion only moves on a breaking change and cannot identify a
    // plugin built against a stale module pin. Must match the declaration.
    REQUIRE (r.getProperty ("moduleVersion", juce::var()).toString() == WEBVIEW_DRIVER_VERSION);

    // The host process id, so a client that picked a discovery record can confirm
    // it reached that process (port reuse) and target it (PID activation). Additive.
    const int discPid = (int) juce::JSON::parse (disc.loadFileAsString()).getProperty ("pid", 0);
    REQUIRE (discPid > 0);
    REQUIRE ((int) r.getProperty ("pid", 0) == discPid);

    const auto ops = r.getProperty ("ops", juce::var());
    REQUIRE (ops.isArray());
    bool hasShot = false, hasEval = false, hasStream = false;
    for (const auto& o : *ops.getArray())
    {
        const auto s = o.toString();
        if (s == "shot")        hasShot   = true;
        if (s == "eval")        hasEval   = true;
        if (s == "shot_stream") hasStream = true;
    }
    REQUIRE (hasShot);
    REQUIRE (hasEval);
    REQUIRE_FALSE (hasStream); // no stream function bound (connect() not called): not advertised

    // Once one is bound, it is advertised wherever the OS can stream (macOS 14+).
    bridge.setStreamFunction ([] (juce::File, int, int, juce::Rectangle<int>,
                                  WebViewDriver::StreamFrameCallback, WebViewDriver::StreamDoneCallback done)
                              { done (true, 0, {}); });
    REQUIRE (sendLine (*c, R"({"id":51,"op":"hello"})"));
    const auto r2 = recvReply (*c, 2000);
    bool hasStreamBound = false;
    for (const auto& o : *r2.getProperty ("ops", juce::var()).getArray())
        if (o.toString() == "shot_stream") hasStreamBound = true;
    REQUIRE (hasStreamBound == webview_driver::detail::streamCaptureOsSupported());

   #if JUCE_MAC
    REQUIRE (r.getProperty ("platform", juce::var()).toString() == "mac");
   #elif JUCE_WINDOWS
    REQUIRE (r.getProperty ("platform", juce::var()).toString() == "windows");
   #endif

   #if JUCE_MAC || JUCE_WINDOWS
    REQUIRE ((bool) r.getProperty ("screenshotAvailable", false));
   #endif

    bridge.stop();
}

TEST_CASE ("WebViewDriver sink frames carry a monotonic seq, and sink_replay catches up",
           "[webview_driver][bridge]")
{
    auto disc = tempDisc ("wvd_disc_seq.json");
    WebViewDriver bridge;
    const int port = bridge.start (19051, disc);
    REQUIRE (port != 0);

    // Three events pushed BEFORE any client connects -> only reachable via replay.
    for (int i = 0; i < 3; ++i)
    {
        juce::DynamicObject::Ptr e (new juce::DynamicObject());
        e->setProperty ("kind", "console");
        e->setProperty ("n", i);
        bridge.pushSink (juce::var (e.get()));
    }

    auto c = authedClient (port, tokenOf (disc));
    REQUIRE (sendLine (*c, R"({"id":60,"op":"sink_replay","since":0})"));

    // Expect 3 sink frames (seq 1..3) followed by the sink_replay ack.
    const auto lines = recvLines (*c, 4, 2000);
    std::vector<int> seqs;
    int count = -1;
    for (const auto& v : lines)
    {
        const auto op2 = v.getProperty ("op", juce::var()).toString();
        if (op2 == "sink")             seqs.push_back ((int) v.getProperty ("seq", -1));
        else if (op2 == "sink_replay") count = (int) v.getProperty ("count", -1);
    }
    REQUIRE (count == 3);
    REQUIRE (seqs.size() == 3);
    REQUIRE (seqs[0] == 1);
    REQUIRE (seqs[1] == 2);
    REQUIRE (seqs[2] == 3);

    // A since-cutoff replays only newer frames.
    REQUIRE (sendLine (*c, R"({"id":61,"op":"sink_replay","since":2})"));
    const auto lines2 = recvLines (*c, 2, 2000);
    int count2 = -1, onlySeq = -1;
    for (const auto& v : lines2)
    {
        const auto op2 = v.getProperty ("op", juce::var()).toString();
        if (op2 == "sink")             onlySeq = (int) v.getProperty ("seq", -1);
        else if (op2 == "sink_replay") count2 = (int) v.getProperty ("count", -1);
    }
    REQUIRE (count2 == 1);
    REQUIRE (onlySeq == 3);

    bridge.stop();
}

#if ! JUCE_WINDOWS
TEST_CASE ("WebViewDriver writes the discovery file owner-only (0600)", "[webview_driver][bridge]")
{
    auto disc = tempDisc ("wvd_disc_perms.json");
    WebViewDriver bridge;
    const int port = bridge.start (19041, disc);
    REQUIRE (port != 0);
    REQUIRE (disc.existsAsFile());

    struct stat st {};
    REQUIRE (stat (disc.getFullPathName().toRawUTF8(), &st) == 0);
    REQUIRE ((st.st_mode & 0777) == 0600); // token is plaintext -> owner-only

    const auto inst = disc.getParentDirectory().getChildFile (".juce_webview_driver.d")
                          .getChildFile (juce::String (port) + ".json");
    REQUIRE (stat (inst.getFullPathName().toRawUTF8(), &st) == 0);
    REQUIRE ((st.st_mode & 0777) == 0600);

    bridge.stop();
}
#endif

TEST_CASE ("WebViewDriver registers a per-instance discovery file (multi-instance safe)",
           "[webview_driver][bridge]")
{
    auto base = juce::File::getSpecialLocation (juce::File::tempDirectory)
                    .getChildFile ("wvd_multi_" + juce::Uuid().toString());
    base.createDirectory();
    auto d1 = base.getChildFile ("a.json");
    auto d2 = base.getChildFile ("b.json");
    auto instDir = base.getChildFile (".juce_webview_driver.d");

    WebViewDriver b1, b2;
    const int p1 = b1.start (19061, d1);
    const int p2 = b2.start (19061, d2); // 19061 taken -> scans up, distinct port
    REQUIRE (p1 != 0);
    REQUIRE (p2 != 0);
    REQUIRE (p1 != p2);

    auto f1 = instDir.getChildFile (juce::String (p1) + ".json");
    auto f2 = instDir.getChildFile (juce::String (p2) + ".json");
    REQUIRE (f1.existsAsFile());
    REQUIRE (f2.existsAsFile());
    // both instances are independently discoverable (no clobbering)
    REQUIRE ((int) juce::JSON::parse (f1.loadFileAsString()).getProperty ("port", 0) == p1);
    REQUIRE ((int) juce::JSON::parse (f2.loadFileAsString()).getProperty ("port", 0) == p2);
    REQUIRE (juce::JSON::parse (f1.loadFileAsString()).getProperty ("token", juce::var()).toString().isNotEmpty());

    b1.stop();
    REQUIRE_FALSE (f1.existsAsFile()); // stop() removes only its own instance file
    REQUIRE (f2.existsAsFile());

    b2.stop();
    base.deleteRecursively();
}

TEST_CASE ("WebViewDriver streams sink events only to authenticated connections",
           "[webview_driver][bridge]")
{
    auto disc = tempDisc ("wvd_disc_sink.json");
    WebViewDriver bridge;
    const int port = bridge.start (18981, disc);
    REQUIRE (port != 0);
    const auto token = tokenOf (disc);

    auto authed = authedClient (port, token);

    // A second client that connects but never authenticates.
    juce::StreamingSocket silent;
    REQUIRE (silent.connect ("127.0.0.1", port, 1000));

    // Positive confirmation that the silent connection is registered and served:
    // an unauthenticated request is answered with AUTH_REQUIRED.
    REQUIRE (sendLine (silent, R"({"id":2,"op":"ping"})"));
    const auto denied = recvReply (silent, 2000);
    REQUIRE (denied.getProperty ("error", juce::var()).getProperty ("code", juce::var()).toString() == "AUTH_REQUIRED");

    {
        juce::DynamicObject::Ptr e (new juce::DynamicObject());
        e->setProperty ("kind", "console");
        bridge.pushSink (juce::var (e.get()));
    }

    // The authenticated client receives the sink frame...
    const auto got = recvReply (*authed, 2000);
    REQUIRE (got.isObject());
    REQUIRE (got.getProperty ("op", juce::var()).toString() == "sink");

    // ...the unauthenticated one receives nothing.
    const auto none = recvReply (silent, 500);
    REQUIRE_FALSE (none.isObject());

    bridge.stop();
}

TEST_CASE ("WebViewDriver survives writing to a client that vanished mid-stream (no SIGPIPE)",
           "[webview_driver][bridge]")
{
    auto disc = tempDisc ("wvd_disc_sigpipe.json");
    WebViewDriver bridge;
    const int port = bridge.start (19071, disc);
    REQUIRE (port != 0);
    const auto token = tokenOf (disc);

    // An authenticated client that drops abruptly: the peer is gone, but the
    // server's sink/accept threads don't know it yet.
    {
        auto doomed = authedClient (port, token);
        doomed->close();
    }

    // Fan a burst of sink events at the now-dead connection. Before the fix the
    // first ::send() to the closed fd raised SIGPIPE, whose default action killed
    // this whole process (exit 141) — exactly the crash seen when an agent tore
    // the socket down during a page reload. The writer must instead see EPIPE,
    // reap the connection and keep running.
    for (int i = 0; i < 200; ++i)
    {
        juce::DynamicObject::Ptr e (new juce::DynamicObject());
        e->setProperty ("kind", "console");
        e->setProperty ("n", i);
        bridge.pushSink (juce::var (e.get()));
    }

    // Let the sink writer drain and the accept loop prune the dead connection.
    pumpMessages (200);

    // Unharmed: still running, and a fresh client authenticates and is served.
    REQUIRE (bridge.isRunning());
    auto fresh = authedClient (port, token);
    REQUIRE (sendLine (*fresh, R"({"id":70,"op":"ping"})"));
    const auto r = recvReply (*fresh, 2000);
    REQUIRE ((bool) r.getProperty ("ok", false));
    REQUIRE ((int) r.getProperty ("id", -1) == 70);

    bridge.stop();
}

TEST_CASE ("WebViewDriver caps the number of simultaneous connections", "[webview_driver][bridge]")
{
    auto disc = tempDisc ("wvd_disc_cap.json");
    WebViewDriver bridge;
    bridge.setMaxConnections (2);
    const int port = bridge.start (19081, disc);
    REQUIRE (port != 0);
    const auto token = tokenOf (disc);

    // Two authenticated clients fill the cap (authedClient round-trips, so both are
    // registered before the third connects).
    auto c1 = authedClient (port, token);
    auto c2 = authedClient (port, token);

    // The third is accepted at the TCP layer but immediately closed by the cap.
    juce::StreamingSocket c3;
    REQUIRE (c3.connect ("127.0.0.1", port, 1000));
    REQUIRE (c3.waitUntilReady (true, 1000) == 1); // peer close makes it read-ready
    char buf[16];
    REQUIRE (c3.read (buf, sizeof (buf), false) <= 0); // EOF: closed by the cap

    // The two accepted clients keep working.
    REQUIRE (sendLine (*c1, R"({"id":1,"op":"ping"})"));
    REQUIRE ((bool) recvReply (*c1, 2000).getProperty ("ok", false));

    bridge.stop();
}

TEST_CASE ("WebViewDriver honours a configured sink history limit", "[webview_driver][bridge]")
{
    auto disc = tempDisc ("wvd_disc_hist.json");
    WebViewDriver bridge;
    bridge.setSinkLimits (4096, 2); // keep only the 2 most recent frames for replay
    const int port = bridge.start (19091, disc);
    REQUIRE (port != 0);

    for (int i = 0; i < 5; ++i)
    {
        juce::DynamicObject::Ptr e (new juce::DynamicObject());
        e->setProperty ("kind", "console");
        e->setProperty ("n", i);
        bridge.pushSink (juce::var (e.get()));
    }

    auto c = authedClient (port, tokenOf (disc));
    REQUIRE (sendLine (*c, R"({"id":60,"op":"sink_replay","since":0})"));
    const auto lines = recvLines (*c, 3, 2000); // 2 sink frames (seq 4,5) + the ack
    int count = -1;
    std::vector<int> seqs;
    for (const auto& v : lines)
    {
        const auto op2 = v.getProperty ("op", juce::var()).toString();
        if (op2 == "sink")             seqs.push_back ((int) v.getProperty ("seq", -1));
        else if (op2 == "sink_replay") count = (int) v.getProperty ("count", -1);
    }
    REQUIRE (count == 2); // only the 2 most recent survived the history cap
    REQUIRE (seqs.size() == 2);
    REQUIRE (seqs[0] == 4);
    REQUIRE (seqs[1] == 5);

    bridge.stop();
}

TEST_CASE ("WebViewDriver fails CLOSED (refuses to start) when it cannot publish the token",
           "[webview_driver][bridge]")
{
    // A child of a regular file is unwritable, so replaceWithText() fails. A tool
    // that runs arbitrary JS must not silently drop auth — the bridge refuses to
    // start rather than accept unauthenticated clients.
    auto parentFile = tempDisc ("wvd_parent_is_file");
    REQUIRE (parentFile.replaceWithText ("x"));
    auto unwritable = parentFile.getChildFile ("disc.json");

    WebViewDriver bridge;
    const int port = bridge.start (18991, unwritable); // default: fail closed
    REQUIRE (port == 0);
    REQUIRE_FALSE (bridge.isRunning());
    REQUIRE_FALSE (unwritable.existsAsFile());

    // Nothing is listening: a connection attempt to the (never-bound) port fails.
    juce::StreamingSocket c;
    REQUIRE_FALSE (c.connect ("127.0.0.1", 18991, 300));

    parentFile.deleteFile();
}

TEST_CASE ("WebViewDriver fails open only when allowUnauthenticatedLoopback is opted into",
           "[webview_driver][bridge]")
{
    auto parentFile = tempDisc ("wvd_parent_is_file_open");
    REQUIRE (parentFile.replaceWithText ("x"));
    auto unwritable = parentFile.getChildFile ("disc.json");

    WebViewDriver bridge;
    const int port = bridge.start (18991, unwritable, /*allowUnauthenticatedLoopback=*/true);
    REQUIRE (port != 0);
    REQUIRE (bridge.isRunning());
    REQUIRE_FALSE (unwritable.existsAsFile());

    juce::StreamingSocket c;
    REQUIRE (c.connect ("127.0.0.1", port, 1000));
    REQUIRE (sendLine (c, R"({"id":1,"op":"ping"})")); // no token, yet served
    const auto r = recvReply (c, 2000);
    REQUIRE ((bool) r.getProperty ("ok", false));

    // Even a wrong token is accepted — auth is truly disabled, not merely lenient.
    REQUIRE (sendLine (c, R"({"id":2,"op":"ping","token":"wrong"})"));
    const auto r2 = recvReply (c, 2000);
    REQUIRE ((bool) r2.getProperty ("ok", false));

    bridge.stop();
    parentFile.deleteFile();
}

TEST_CASE ("WebViewDriver scans to the next port when the preferred one is taken",
           "[webview_driver][bridge]")
{
    auto d1 = tempDisc ("wvd_disc_scan1.json");
    auto d2 = tempDisc ("wvd_disc_scan2.json");

    WebViewDriver first, second;
    const int p1 = first.start (19001, d1);
    REQUIRE (p1 != 0);

    const int p2 = second.start (p1, d2); // p1 is taken -> scans up
    REQUIRE (p2 != 0);
    REQUIRE (p2 > p1);
    REQUIRE (p2 <= p1 + 7); // within the 8-port scan window

    first.stop();
    second.stop();
}

TEST_CASE ("WebViewDriver session tokens are 128-bit random hex, fresh per start", "[webview_driver][bridge]")
{
    auto disc = tempDisc ("wvd_disc_token.json");
    WebViewDriver bridge;
    REQUIRE (bridge.start (19211, disc) != 0);
    const auto t1 = tokenOf (disc);
    bridge.stop();
    REQUIRE (bridge.start (19211, disc) != 0);
    const auto t2 = tokenOf (disc);
    bridge.stop();

    REQUIRE (t1.length() == 32);
    REQUIRE (t1.containsOnly ("0123456789abcdef"));
    REQUIRE (t1 != t2);
}

TEST_CASE ("WebViewDriver closes a connection after 3 failed auth attempts", "[webview_driver][bridge]")
{
    auto disc = tempDisc ("wvd_disc_authfail.json");
    WebViewDriver bridge;
    const int port = bridge.start (19221, disc);
    REQUIRE (port != 0);

    juce::StreamingSocket c;
    REQUIRE (c.connect ("127.0.0.1", port, 1000));
    for (int i = 1; i <= 3; ++i)
    {
        REQUIRE (sendLine (c, "{\"id\":" + juce::String (i) + ",\"op\":\"auth\",\"token\":\"wrong\"}"));
        const auto r = recvReply (c, 2000);
        REQUIRE (r.getProperty ("error", juce::var()).getProperty ("code", juce::var()).toString() == "AUTH_REQUIRED");
    }
    REQUIRE (waitForPeerClose (c, 2000)); // the third failure closes the connection

    // The right token still works on a fresh connection.
    auto ok = authedClient (port, tokenOf (disc));
    bridge.stop();
}

TEST_CASE ("WebViewDriver closes connections that never authenticate", "[webview_driver][bridge]")
{
    auto disc = tempDisc ("wvd_disc_authdeadline.json");
    WebViewDriver bridge;
    const int port = bridge.start (19231, disc);
    REQUIRE (port != 0);

    juce::StreamingSocket idle;
    const auto t0 = juce::Time::getMillisecondCounter();
    REQUIRE (idle.connect ("127.0.0.1", port, 1000));
    REQUIRE (waitForPeerClose (idle, 8000));
    const auto elapsed = juce::Time::getMillisecondCounter() - t0;
    REQUIRE (elapsed >= 4500u); // ~5 s grace to present the token
    REQUIRE (elapsed < 8000u);

    bridge.stop();
}

TEST_CASE ("WebViewDriver bounds what an unauthenticated client can make it parse", "[webview_driver][bridge]")
{
    auto disc = tempDisc ("wvd_disc_preauth.json");
    WebViewDriver bridge;
    const int port = bridge.start (19241, disc);
    REQUIRE (port != 0);

    // Deep nesting (under the pre-auth size cap) is rejected before parsing: no
    // reply, no crash, and it doesn't cost the client an auth attempt.
    juce::StreamingSocket c;
    REQUIRE (c.connect ("127.0.0.1", port, 1000));
    REQUIRE (sendLine (c, juce::String::repeatedString ("[", 3000)));
    REQUIRE (sendLine (c, R"({"id":1,"op":"ping"})"));
    const auto r = recvReply (c, 2000);
    REQUIRE ((int) r.getProperty ("id", -1) == 1);
    REQUIRE (r.getProperty ("error", juce::var()).getProperty ("code", juce::var()).toString() == "AUTH_REQUIRED");

    // A pre-auth line past ~4 KB closes the connection.
    const auto flood = juce::String::repeatedString ("a", 5000);
    REQUIRE (c.write (flood.toRawUTF8(), flood.length()) == flood.length());
    REQUIRE (waitForPeerClose (c, 2000));

    // An oversized JSON line with no token, or the wrong one, closes it unparsed.
    const auto pad = juce::String::repeatedString ("x", 10 * 1024);
    for (const auto& tokenMember : { juce::String(), juce::String (",\"token\":\"wrong\"") })
    {
        juce::StreamingSocket o;
        REQUIRE (o.connect ("127.0.0.1", port, 1000));
        REQUIRE (sendLine (o, "{\"id\":3,\"op\":\"ping\",\"pad\":\"" + pad + "\"" + tokenMember + "}"));
        REQUIRE (waitForPeerClose (o, 2000));
    }

    bridge.stop();
}

#if JUCE_MODAL_LOOPS_PERMITTED // eval replies are marshalled to the message thread
TEST_CASE ("WebViewDriver serves a large pre-auth request that carries the token inline", "[webview_driver][bridge]")
{
    auto disc = tempDisc ("wvd_disc_inline_token.json");
    WebViewDriver bridge;
    const int port = bridge.start (19281, disc);
    REQUIRE (port != 0);
    bridge.setEvalFunction ([] (const juce::String& code, WebViewDriver::EvalCallback cb) { cb (true, juce::var (code.length()), {}); });

    // The documented pattern: the token rides on the request itself — here a 10 KB
    // eval, well past the 4 KB pre-auth parse limit (and after the code member).
    juce::StreamingSocket c;
    REQUIRE (c.connect ("127.0.0.1", port, 1000));
    const auto code = juce::String::repeatedString ("a", 10 * 1024);
    REQUIRE (sendLine (c, "{\"id\":7,\"op\":\"eval\",\"code\":\"" + code + "\",\"token\":\"" + tokenOf (disc) + "\"}"));
    const auto r = recvReply (c, 3000);
    REQUIRE ((bool) r.getProperty ("ok", false));
    REQUIRE ((int) r.getProperty ("id", -1) == 7);
    REQUIRE ((int) r.getProperty ("result", -1) == 10 * 1024);

    // ...and the connection is now authenticated for what follows.
    REQUIRE (sendLine (c, R"({"id":8,"op":"ping"})"));
    REQUIRE ((bool) recvReply (c, 2000).getProperty ("ok", false));

    bridge.stop();
}

#if ! JUCE_WINDOWS
TEST_CASE ("WebViewDriver still replies to a client that half-closes after sending", "[webview_driver][bridge]")
{
    auto disc = tempDisc ("wvd_disc_halfclose.json");
    WebViewDriver bridge;
    const int port = bridge.start (19291, disc);
    REQUIRE (port != 0);

    // The evaluator answers only when the test says so — after the client's EOF.
    WebViewDriver::EvalCallback pending;
    bridge.setEvalFunction ([&pending] (const juce::String&, WebViewDriver::EvalCallback cb) { pending = std::move (cb); });

    auto c = authedClient (port, tokenOf (disc));
    REQUIRE (sendLine (*c, R"({"id":21,"op":"eval","code":"x"})"));
    for (int i = 0; i < 200 && ! pending; ++i) pumpMessages (5);
    REQUIRE (pending);

    REQUIRE (::shutdown (c->getRawSocketHandle(), SHUT_WR) == 0); // like `nc -N`
    pumpMessages (400); // the host's reader sees EOF well before the reply exists

    pending (true, juce::var (42), {});
    const auto r = recvReply (*c, 3000);
    REQUIRE ((int) r.getProperty ("id", -1) == 21);
    REQUIRE ((int) r.getProperty ("result", -1) == 42);
    REQUIRE (waitForPeerClose (*c, 2000)); // nothing else outstanding: the host closes

    // With nothing outstanding, a half-close is answered by a prompt close.
    auto idle = authedClient (port, tokenOf (disc));
    REQUIRE (::shutdown (idle->getRawSocketHandle(), SHUT_WR) == 0);
    REQUIRE (waitForPeerClose (*idle, 2000));

    bridge.stop();
}
#endif // ! JUCE_WINDOWS
#endif // JUCE_MODAL_LOOPS_PERMITTED

TEST_CASE ("WebViewDriver survives deeply nested JSON from an authenticated client", "[webview_driver][bridge]")
{
    auto disc = tempDisc ("wvd_disc_deep.json");
    WebViewDriver bridge;
    const int port = bridge.start (19251, disc);
    REQUIRE (port != 0);

    auto c = authedClient (port, tokenOf (disc));
    // 100000 levels would overflow a reader thread's stack inside JSON::parse.
    REQUIRE (sendLine (*c, juce::String::repeatedString ("[", 100000)));
    // Exactly 64 levels (the object + 63 arrays) is still served.
    REQUIRE (sendLine (*c, "{\"id\":2,\"op\":\"ping\",\"pad\":" + juce::String::repeatedString ("[", 63)
                               + juce::String::repeatedString ("]", 63) + "}"));
    const auto r = recvReply (*c, 2000);
    REQUIRE ((bool) r.getProperty ("ok", false)); // the connection lives on
    REQUIRE ((int) r.getProperty ("id", -1) == 2);

    bridge.stop();
}

TEST_CASE ("WebViewDriver stop() leaves a discovery file another instance overwrote", "[webview_driver][bridge]")
{
    auto disc = tempDisc ("wvd_disc_shared.json");
    WebViewDriver a, b;
    const int pa = a.start (19261, disc);
    const int pb = b.start (19261, disc); // same legacy path: b's record replaces a's
    REQUIRE (pa != 0);
    REQUIRE (pb != 0);
    REQUIRE ((int) juce::JSON::parse (disc.loadFileAsString()).getProperty ("port", 0) == pb);

    a.stop();
    REQUIRE (disc.existsAsFile()); // still b's record: a must not delete it
    REQUIRE ((int) juce::JSON::parse (disc.loadFileAsString()).getProperty ("port", 0) == pb);

    b.stop();
    REQUIRE_FALSE (disc.existsAsFile());
}

TEST_CASE ("WebViewDriver delivers concurrently pushed sink frames in seq order", "[webview_driver][bridge]")
{
    auto disc = tempDisc ("wvd_disc_seqorder.json");
    WebViewDriver bridge;
    const int port = bridge.start (19271, disc);
    REQUIRE (port != 0);
    auto c = authedClient (port, tokenOf (disc));

    static constexpr int kThreads = 4, kPerThread = 250; // static: MSVC won't implicitly capture a local constexpr
    std::vector<std::thread> pushers;
    for (int t = 0; t < kThreads; ++t)
        pushers.emplace_back ([&bridge]
        {
            for (int i = 0; i < kPerThread; ++i)
            {
                juce::DynamicObject::Ptr e (new juce::DynamicObject());
                e->setProperty ("kind", "console");
                bridge.pushSink (juce::var (e.get()));
            }
        });
    for (auto& t : pushers) t.join();

    const auto lines = recvLines (*c, kThreads * kPerThread, 5000);
    REQUIRE ((int) lines.size() == kThreads * kPerThread);
    juce::int64 prev = 0;
    for (const auto& v : lines)
    {
        const auto seq = (juce::int64) v.getProperty ("seq", -1);
        REQUIRE (seq > prev);
        prev = seq;
    }

    bridge.stop();
}

#endif // WEBVIEW_DRIVER_ENABLED
