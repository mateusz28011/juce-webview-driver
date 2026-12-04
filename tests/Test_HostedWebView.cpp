/*
  ==============================================================================
    Test_HostedWebView.cpp  (module: juce_webview_driver — hosted WebView fixture)

    Drives a real juce::WebBrowserComponent (WKWebView on macOS, WebView2 on
    Windows, WebKitGTK on Linux) with the driver attached the way a host attaches
    it (withCapture + connect), over the real loopback protocol. The pages come
    from the component's resource provider. A page counts as ready once the
    component's pageFinishedLoading callback has fired and the page's own script
    has sent a native `fixtureReady` event; the message loop is pumped until those
    callbacks arrive, with a watchdog that reports which one never came. On
    Windows a WebView2 that loads nothing before the watchdog fires is replaced
    by a new one once (a cold runtime start, not the page), and HostedMain.cpp
    starts one WebView2 before the cases run.

    The window is click-through, takes no keyboard focus, has no taskbar entry and
    sits beyond every display. Its placement is checked on the hidden peer before
    it is shown, it is never brought to the front, and every case asserts through
    JUCE that no fixture component ever held the keyboard focus.

    The `[webview2_serialisation]` cases run keepUndefined over an evaluator that
    reports undefined, a throw and a SyntaxError as null, the way WebView2's
    ExecuteScript does, built from the WebView's own evaluator (on Windows that
    is WebView2's, as connect() uses it), so each engine's parser checks the same
    scripts. Every request is recorded, and each corpus case checks that the code
    that ran is the original minus only whitespace and comments after a real `;`.

    A missing display or WebView2 runtime fails a case with the reason; a build
    configured with -DWVD_HOSTED_TESTS=OFF leaves this fixture out instead.
  ==============================================================================
*/

#include <juce_webview_driver/juce_webview_driver.h>

#if WEBVIEW_DRIVER_ENABLED

#include <juce_webview_driver/detail/EvalCompletion.h>
#include "EvalCompletionCorpus.h"
#include "reference/EvalCompletion_afd313f.h"
#include "ChildRun.h"

#include <catch2/catch_test_macros.hpp>

#include <cmath>
#include <cstdio>
#include <cstring>
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <thread>
#include <vector>

#if JUCE_LINUX || JUCE_BSD
 #include <csignal>
 #include <sys/types.h>
 #include <sys/wait.h>
 #include <unistd.h>
#endif

#if JUCE_LINUX
extern char** environ;
#endif

using webview_driver::WebViewDriver;

namespace
{
using Files = std::map<juce::String, juce::String>; // resource path -> content

constexpr int watchdogMs = 30000;

/** Pumps the message loop until `done` holds (set by a callback) or the watchdog fires. */
template <typename Condition>
bool pumpUntil (Condition done, int timeoutMs = watchdogMs)
{
    const auto deadline = juce::Time::getMillisecondCounter() + (juce::uint32) timeoutMs;
    while (! done())
    {
        if (juce::Time::getMillisecondCounter() >= deadline)
            return false;
        juce::MessageManager::getInstance()->runDispatchLoopUntil (5);
    }
    return true;
}

class FixtureBrowser : public juce::WebBrowserComponent
{
public:
    using WebBrowserComponent::WebBrowserComponent;
    int loads = 0;
    void pageFinishedLoading (const juce::String&) override { ++loads; }
};

// What a host evaluator reports, collapsed the way WebView2's ExecuteScript does:
// a top-level undefined, a throw and a SyntaxError all become a null result.
WebViewDriver::EvalFn webView2StyleEvaluator (juce::WebBrowserComponent& browser)
{
    juce::Component::SafePointer<juce::WebBrowserComponent> wv (&browser);
    return [wv] (const juce::String& code, WebViewDriver::EvalCallback cb) mutable
    {
        if (auto* w = wv.getComponent())
            w->evaluateJavascript (code, [cb] (juce::WebBrowserComponent::EvaluationResult r)
            {
                const auto* res = r.getResult();
                cb (true, res != nullptr && ! res->isUndefined() ? *res : juce::var(), {});
            });
        else
            cb (false, juce::var(), "webview gone");
    };
}

#if JUCE_LINUX || JUCE_BSD
// Every live process below `root`, read from /proc.
std::set<pid_t> descendantsOf (pid_t root)
{
    std::multimap<pid_t, pid_t> children;
    for (const auto& entry : juce::RangedDirectoryIterator (juce::File ("/proc"), false, "*", juce::File::findDirectories))
    {
        const auto pid = entry.getFile().getFileName().getIntValue();
        if (pid <= 0) continue;
        const auto stat = entry.getFile().getChildFile ("stat").loadFileAsString();
        const auto afterName = stat.fromLastOccurrenceOf (")", false, false).trim(); // "S ppid ..."
        const auto fields = juce::StringArray::fromTokens (afterName, " ", "");
        if (fields.size() > 1)
            children.emplace ((pid_t) fields[1].getIntValue(), (pid_t) pid);
    }

    std::set<pid_t> out;
    std::vector<pid_t> todo { root };
    while (! todo.empty())
    {
        const auto p = todo.back();
        todo.pop_back();
        auto [b, e] = children.equal_range (p);
        for (auto it = b; it != e; ++it)
            if (out.insert (it->second).second)
                todo.push_back (it->second);
    }
    return out;
}

#if JUCE_BSD
juce::String processStartTime (pid_t pid)
{
    const auto stat = juce::File ("/proc/" + juce::String (pid) + "/stat").loadFileAsString();
    const auto fields = juce::StringArray::fromTokens (stat.fromLastOccurrenceOf (")", false, false).trim(), " ", "");
    return fields.size() > 19 ? fields[19] : juce::String();
}
#endif

bool processExists (pid_t pid)
{
    const auto stat = juce::File ("/proc/" + juce::String (pid) + "/stat").loadFileAsString();
    return stat.isNotEmpty();
}

// WebBrowserComponent's WebKitGTK child, if this process has one.
pid_t webKitChild()
{
    for (auto pid : descendantsOf (getpid()))
    {
        // The arguments are NUL-separated, so read bytes: a String ends at argv[0].
        juce::MemoryBlock cmdline;
        juce::File ("/proc/" + juce::String (pid) + "/cmdline").loadFileAsData (cmdline);
        if (std::string (static_cast<const char*> (cmdline.getData()), cmdline.getSize()).find ("--juce-gtkwebkitfork-child") != std::string::npos)
            return pid;
    }
    return 0;
}
#endif

// webView2StyleAfd313f: the same, through keepUndefined as of commit afd313f.
enum class Evaluator { asConnected, webView2Style, webView2StyleAfd313f };

class HostedPage : private juce::FocusChangeListener
{
public:
    HostedPage (Files filesIn, Evaluator evaluatorIn)
        : files (std::move (filesIn)),
          evaluator (evaluatorIn),
          bridge (std::make_shared<WebViewDriver>()),
          browser (std::make_unique<FixtureBrowser> (webview_driver::withCapture (options(), bridge)))
    {
        juce::Desktop::getInstance().addFocusChangeListener (this);

        holder.addAndMakeVisible (*browser);
        holder.setSize (480, 320);
        browser->setBounds (holder.getLocalBounds());
        holder.setWantsKeyboardFocus (false);
        browser->setWantsKeyboardFocus (false);

        const auto& displays = juce::Desktop::getInstance().getDisplays();
        if (displays.displays.isEmpty())
        {
            setupProblem = "no display to host a WebView (Linux: run under xvfb-run)";
            return;
        }

        const auto screens = displays.getTotalBounds (false);
        holder.setTopLeftPosition (screens.getRight() + 2000, screens.getBottom() + 2000);

        // Create the native window hidden and check where it is before showing it.
        holder.setVisible (false);
        holder.addToDesktop (juce::ComponentPeer::windowIsTemporary
                             | juce::ComponentPeer::windowIgnoresKeyPresses
                             | juce::ComponentPeer::windowIgnoresMouseClicks);

        auto* peer = holder.getPeer();
        if (peer == nullptr || displays.getRectangleList (false).intersectsRectangle (peer->getBounds()))
        {
            setupProblem = "the fixture window would land on a display";
            return;
        }
        holder.setVisible (true);

        webview_driver::connect (*bridge, *browser, holder);
        if (evaluator != Evaluator::asConnected)
            installEvaluator (evaluator);

        discovery = juce::File::getSpecialLocation (juce::File::tempDirectory)
                        .getChildFile ("wvd_hosted_" + juce::String (juce::Random::getSystemRandom().nextInt (1 << 30)) + ".json");
        port = bridge->start (19400 + juce::Random::getSystemRandom().nextInt (400), discovery);

        browser->goToURL (juce::WebBrowserComponent::getResourceProviderRoot());
    }

    ~HostedPage() override
    {
        bridge->stop();
        browser.reset();
       #if JUCE_WINDOWS
        // WebView2 closes its controller and browser process through posted
        // messages: let them run before the next page creates its own.
        juce::MessageManager::getInstance()->runDispatchLoopUntil (400);
       #endif
        holder.removeFromDesktop();
        juce::Desktop::getInstance().removeFocusChangeListener (this);
        discovery.deleteFile();
       #if JUCE_WINDOWS
        // Best effort: a browser process still shutting down may hold files in
        // it, and a folder left in the temp directory harms no later page.
        userDataFolder.deleteRecursively();
       #endif
    }

    /** Empty when the page is ready and the client is authenticated; else why not. */
    juce::String open()
    {
        if (setupProblem.isNotEmpty()) return setupProblem;
        if (port == 0)                 return "the bridge did not start";

        const auto ready = [this] { return browser->loads > 0 && pageReady; };
        auto opened = pumpUntil (ready);
        juce::String retried;
       #if JUCE_WINDOWS
        // A WebView2 that never loads its first page has met a cold runtime, not
        // the page: start a new one once. A page that loaded but whose script never
        // reported is not retried.
        if (! opened && browser->loads == 0)
        {
            std::printf ("hosted fixture: no page load within %d s; retrying with a new WebView2\n", watchdogMs / 1000);
            std::fflush (stdout);
            recreateBrowser();
            opened = pumpUntil (ready);
            retried = " (also on a second WebView2, started after the first never loaded)";
        }
       #endif
        if (! opened)
            return (browser->loads == 0 ? "pageFinishedLoading never fired"
                                        : "the page's script never sent fixtureReady") + retried;

        if (! socket.connect ("127.0.0.1", port, 2000))
            return "could not connect to the bridge";

        const auto token = juce::JSON::parse (discovery.loadFileAsString()).getProperty ("token", {}).toString();
        auto auth = request ("auth", { { "token", token } });
        if (! (bool) auth.getProperty ("ok", false))
            return "auth failed: " + juce::JSON::toString (auth, true);

       #if JUCE_WINDOWS
        if (! describe ("navigator.userAgent").contains ("Edg/"))
            return "WebView2 runtime unavailable: JUCE fell back to another backend";
       #endif
        return {};
    }

    /** The bridge's discovery record (port and token), for a client of its own. */
    const juce::File& discoveryFile() const { return discovery; }

    /** True if any fixture component held the keyboard focus at any point. */
    bool tookFocus() const
    {
        auto* peer = holder.getPeer();
        return focusTaken || holder.hasKeyboardFocus (true) || (peer != nullptr && peer->isFocused());
    }

    int send (const juce::String& op, std::initializer_list<std::pair<juce::String, juce::var>> fields)
    {
        juce::DynamicObject::Ptr msg (new juce::DynamicObject());
        const int id = ++lastId;
        msg->setProperty ("id", id);
        msg->setProperty ("op", op);
        for (const auto& [k, v] : fields)
            msg->setProperty (k, v);

        const auto line = juce::JSON::toString (juce::var (msg.get()), true) + "\n";
        socket.write (line.toRawUTF8(), (int) line.getNumBytesAsUTF8());
        return id;
    }

    /** The first frame matching `wanted` (replies are kept for later waits). */
    template <typename Predicate>
    juce::var waitForFrame (Predicate wanted, int timeoutMs = watchdogMs)
    {
        const auto deadline = juce::Time::getMillisecondCounter() + (juce::uint32) timeoutMs;
        for (;;)
        {
            for (auto it = frames.begin(); it != frames.end(); ++it)
                if (wanted (*it))
                {
                    auto f = *it;
                    frames.erase (it);
                    return f;
                }

            if (juce::Time::getMillisecondCounter() >= deadline)
                return {};

            // Socket bytes or a marshalled eval completion, whichever comes first.
            juce::MessageManager::getInstance()->runDispatchLoopUntil (1);
            if (socket.waitUntilReady (true, 1) > 0)
            {
                char buf[16384];
                const int n = socket.read (buf, sizeof (buf), false);
                if (n <= 0) return {};
                pending += juce::String::fromUTF8 (buf, n);
                for (int nl; (nl = pending.indexOfChar ('\n')) >= 0; pending = pending.substring (nl + 1))
                    frames.push_back (juce::JSON::parse (pending.substring (0, nl)));
            }
        }
    }

    juce::var reply (int id) { return waitForFrame ([id] (const juce::var& f) { return (int) f.getProperty ("id", -1) == id; }); }

    juce::var request (const juce::String& op, std::initializer_list<std::pair<juce::String, juce::var>> fields)
    {
        return reply (send (op, fields));
    }

    /** "undefined", the result as compact JSON, or "error: <message>". */
    static juce::String describeReply (const juce::var& r)
    {
        if (! r.isObject())                  return "no reply";
        if (! (bool) r.getProperty ("ok", false))
            return "error: " + r.getProperty ("error", {}).getProperty ("message", {}).toString();
        if (! r.getDynamicObject()->hasProperty ("result"))
            return "undefined";
        const auto result = r.getProperty ("result", {});
        if (result.isDouble() && std::floor ((double) result) == (double) result) // WKWebView reports 42 as 42.0
            return juce::String ((juce::int64) (double) result);
        return juce::JSON::toString (result, true);
    }

    /** Evaluates `code` as a 0.9 client does (asking for `undefined`), or as a 0.8.x
        client does (`keepUndefined` false: the field is left out). */
    juce::String describe (const juce::String& code, bool keepUndefined = true)
    {
        return describeReply (keepUndefined ? request ("eval", { { "code", code }, { "keepUndefined", true } })
                                            : request ("eval", { { "code", code } }));
    }

    /** The requests keepUndefined sent, with Evaluator::webView2Style. */
    std::vector<juce::String> sentScripts;

    /** With Evaluator::webView2Style: a request it returns true for is recorded but
        does not reach the WebView until releaseHeld() (it stays unanswered). */
    std::function<bool (const juce::String&)> hold;
    std::vector<std::pair<juce::String, WebViewDriver::EvalCallback>> held;

    /** Sends the held requests to the WebView now. */
    void releaseHeld()
    {
        auto h = std::move (held);
        held.clear();
        for (auto& [script, cb] : h)
            webView2StyleEvaluator (*browser) (script, std::move (cb));
    }

    /** connect() run again on the same live WebView: a new keepUndefined evaluator
        replaces the bridge's one. */
    void reconnect() { installEvaluator (Evaluator::webView2Style); }

private:
   #if JUCE_WINDOWS
    /** Replaces the WebView with a new one in a user data folder of its own,
        wired to the bridge as the first was, and loads the page again. */
    void recreateBrowser()
    {
        holder.removeChildComponent (browser.get());
        browser.reset();
        juce::MessageManager::getInstance()->runDispatchLoopUntil (400);
        userDataFolder.deleteRecursively();
        userDataFolder = newUserDataFolder();
        pageReady = false;

        browser = std::make_unique<FixtureBrowser> (webview_driver::withCapture (options(), bridge));
        browser->setWantsKeyboardFocus (false);
        holder.addAndMakeVisible (*browser);
        browser->setBounds (holder.getLocalBounds());
        webview_driver::connect (*bridge, *browser, holder);
        if (evaluator != Evaluator::asConnected)
            installEvaluator (evaluator);
        browser->goToURL (juce::WebBrowserComponent::getResourceProviderRoot());
    }

    static juce::File newUserDataFolder()
    {
        return juce::File::getSpecialLocation (juce::File::tempDirectory)
                   .getNonexistentChildFile ("wvd_hosted_webview2_" + juce::String::toHexString (juce::Random::getSystemRandom().nextInt64()), "", false);
    }
   #endif

    // keepUndefined over the WebView's own evaluator (on Windows, WebView2's,
    // as connect() wires it), with every request it sends recorded.
    void installEvaluator (Evaluator kind)
    {
        WebViewDriver::EvalFn recorded = [this, inner = webView2StyleEvaluator (*browser)] (const juce::String& script, WebViewDriver::EvalCallback cb) mutable
        {
            sentScripts.push_back (script);
            if (hold != nullptr && hold (script))
                held.emplace_back (script, std::move (cb));
            else
                inner (script, std::move (cb));
        };
        bridge->setEvalFunction (kind == Evaluator::webView2Style
                                     ? webview_driver::detail::keepUndefined (std::move (recorded))
                                     : webview_driver::reference_afd313f::keepUndefined (std::move (recorded)));
    }

    void globalFocusChanged (juce::Component* focused) override
    {
        if (focused != nullptr && (focused == &holder || holder.isParentOf (focused)))
            focusTaken = true;
    }

    juce::WebBrowserComponent::Options options()
    {
        auto o = juce::WebBrowserComponent::Options{}
                     .withNativeIntegrationEnabled()
                     .withKeepPageLoadedWhenBrowserIsHidden()
                     .withEventListener ("fixtureReady", [this] (juce::var) { pageReady = true; })
                     .withResourceProvider ([this] (const juce::String& path) -> std::optional<juce::WebBrowserComponent::Resource>
                     {
                         const auto key = path == "/" ? juce::String ("/index.html") : path;
                         const auto it  = files.find (key);
                         if (it == files.end())
                             return std::nullopt;
                         const auto* utf8 = it->second.toRawUTF8();
                         std::vector<std::byte> data ((const std::byte*) utf8, (const std::byte*) utf8 + std::strlen (utf8));
                         return juce::WebBrowserComponent::Resource { std::move (data), key.endsWith (".js") ? "text/javascript" : "text/html" };
                     });
       #if JUCE_WINDOWS
        o = o.withBackend (juce::WebBrowserComponent::Options::Backend::webview2)
             .withWinWebView2Options (juce::WebBrowserComponent::Options::WinWebView2{}
                 .withUserDataFolder (userDataFolder));
       #endif
        return o;
    }

    juce::Component holder;
    Files files;
    Evaluator evaluator;
   #if JUCE_WINDOWS
    // Each page's own: a WebView2 environment created while the previous
    // page's browser process still holds a shared folder may never finish.
    juce::File userDataFolder = newUserDataFolder();
   #endif
    std::shared_ptr<WebViewDriver> bridge;
    std::unique_ptr<FixtureBrowser> browser;
    juce::File discovery;
    juce::StreamingSocket socket;
    juce::String pending, setupProblem;
    std::vector<juce::var> frames;
    int port = 0, lastId = 0;
    bool pageReady = false, focusTaken = false;
};

// Globals named like anything a wrapper might use, plus a side-effect counter.
// The page reports itself ready through JUCE's native event channel.
const juce::String pageGlobals = "var v = 10, json = 'page json', calls = 0, nonce = 'page nonce', probe = 'page probe';\n"
                                 "window.__JUCE__.backend.emitEvent('fixtureReady', {});\n";

Files plainPage()
{
    return { { "/index.html", "<!doctype html><html><head><meta charset=\"utf-8\"><title>wvd fixture</title></head>"
                              "<body><button id=\"b\" onclick=\"this.dataset.clicked = 'yes'\">b</button>"
                              "<script>" + pageGlobals + "</script></body></html>" } };
}

// script-src 'self' without 'unsafe-eval' (and without 'unsafe-inline'): the
// page's own script comes from a file.
Files cspPage()
{
    return { { "/index.html", "<!doctype html><html><head><meta charset=\"utf-8\">"
                              "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'self'; script-src 'self'\">"
                              "<title>wvd csp fixture</title><script>window.inlineRan = true;</script></head>"
                              "<body><script src=\"page.js\"></script></body></html>" },
             { "/page.js", "try { eval('1'); window.pageEval = 'allowed'; } catch (e) { window.pageEval = 'blocked'; }\n" + pageGlobals } };
}

// A scroll container rotated by 45deg (a 200 px square: a diamond 283 px across),
// with overflow:hidden so no scrollbar narrows its scrollport on any engine,
// centred at (240, 160) and scrolled to (100, 0). Its 600 px content holds:
// - #corner, a 38 px button turned back by -45deg, so its box is axis-aligned
//   on the page: x and y 93.94..131.94. The container's upper-left edge is
//   x + y = 258.58, so only a right triangle with 5.3 px legs at the button's
//   bottom-right corner shows, between every point of a probe grid over its box;
// - #far, a 40 px button at (500, 500), wholly outside the scrollport until it
//   is scrolled in.
// Each click records the button and the client point it arrived at.
Files rotatedScrollerPage()
{
    return { { "/index.html", "<!doctype html><html><head><meta charset=\"utf-8\"><title>wvd rotated fixture</title><style>"
                              "html, body { margin: 0; padding: 0; overflow: hidden; }"
                              "#scroller { position: absolute; left: 140px; top: 60px; width: 200px; height: 200px;"
                              " overflow: hidden; transform: rotate(45deg); background: #ddd; }"
                              "#content { position: relative; width: 600px; height: 600px; }"
                              "button { position: absolute; margin: 0; padding: 0; border: 0; }"
                              "#corner { left: 57.8776px; top: 137.5685px; width: 38px; height: 38px; transform: rotate(-45deg); background: #c33; }"
                              "#far { left: 500px; top: 500px; width: 40px; height: 40px; background: #33c; }"
                              "</style></head><body>"
                              "<div id=\"scroller\"><div id=\"content\"><button id=\"corner\"></button><button id=\"far\"></button></div></div>"
                              "<script>window.clicks = [];"
                              "for (const b of document.querySelectorAll('button'))"
                              " b.addEventListener('click', (e) => clicks.push({ id: b.id, x: e.clientX, y: e.clientY }));"
                              "const s = document.getElementById('scroller'); s.scrollLeft = 100; s.scrollTop = 0;\n"
                              + pageGlobals + "</script></body></html>" } };
}

// A page whose <dialog> and popover sit inside #frame, a 60x20 box at the top
// left with a transform and overflow:hidden: the containing block of an
// ordinary fixed box, which would clip it to nothing. Opened, each is in the
// top layer, drawn in the middle of the viewport, and the buttons inside get
// their clicks. Each click records the button it landed on.
Files topLayerPage()
{
    return { { "/index.html", "<!doctype html><html><head><meta charset=\"utf-8\"><title>wvd top layer fixture</title><style>"
                              "html, body { margin: 0; padding: 0; overflow: hidden; }"
                              "#frame { position: absolute; left: 0; top: 0; width: 60px; height: 20px;"
                              " overflow: hidden; transform: translate(0, 0); }"
                              "dialog, [popover] { margin: auto; width: 160px; height: 80px; padding: 0; border: 0; }"
                              "button { width: 120px; height: 40px; margin: 20px; padding: 0; border: 0; }"
                              "</style></head><body>"
                              "<div id=\"frame\">"
                              "<dialog id=\"dlg\"><button id=\"in-dialog\">in dialog</button></dialog>"
                              "<div id=\"pop\" popover=\"manual\"><button id=\"in-popover\">in popover</button></div>"
                              "</div>"
                              "<script>window.clicks = [];"
                              "for (const b of document.querySelectorAll('button'))"
                              " b.addEventListener('click', () => clicks.push(b.id));\n"
                              + pageGlobals + "</script></body></html>" } };
}

// An engine without :modal and :popover-open (they throw), with five dialogs;
// every click records the id of each element it reaches (capture phase).
// - #mless: modeless, in #frame (60x20, transformed, overflow hidden), its
//   target (a div: show() focuses no button, so the frame does not scroll to
//   it) 100 px to the right: hidden by the frame;
// - #mless2: modeless, in #frame2 (overflow hidden, no transform: no containing
//   block for a fixed box), its fixed child button drawn at (300, 200);
// - #strip: modal, at x -196: only a 4 px strip of it and its button shows;
// - #mless3: modeless, in #frame3 (like #frame), its target #in-mless3 with
//   only its top 4 px inside the frame;
// - #sdlg: modeless, in a frame like #frame in the shadow root of #shost, a
//   box drawn under it; the dialog's <slot> shows the host's own child
//   #in-slot outside the frame, so only the host is under it.
Files noModalPage()
{
    return { { "/index.html", "<!doctype html><html><head><meta charset=\"utf-8\"><title>wvd no :modal fixture</title><style>"
                              "html, body { margin: 0; padding: 0; overflow: hidden; }"
                              "#frame, #frame2 { position: absolute; left: 0; width: 60px; height: 20px; overflow: hidden; }"
                              "#frame { top: 0; transform: translate(0, 0); } #frame2 { top: 40px; }"
                              "dialog { margin: 0; padding: 0; border: 0; width: 160px; height: 80px; }"
                              "#mless, #mless2 { position: absolute; inset: 0 auto auto 0; }"
                              "#in-mless { margin-left: 100px; width: 120px; height: 30px; }"
                              "#fixed-child { position: fixed; left: 300px; top: 200px; width: 80px; height: 30px; }"
                              "#strip { position: fixed; left: -196px; top: 300px; width: 200px; height: 60px; }"
                              "#in-strip { margin: 0; width: 200px; height: 40px; }"
                              "#frame3 { position: absolute; left: 0; top: 80px; width: 60px; height: 20px; overflow: hidden; transform: translate(0, 0); }"
                              "#mless3 { position: absolute; inset: 0 auto auto 0; }"
                              "#in-mless3 { margin-top: 16px; width: 60px; height: 30px; }"
                              "#shost { position: absolute; left: 0; top: 120px; width: 400px; height: 100px; }"
                              "#in-slot { margin-left: 100px; width: 120px; height: 30px; }"
                              "</style></head><body>"
                              "<div id=\"frame\"><dialog id=\"mless\"><div id=\"in-mless\">hidden</div></dialog></div>"
                              "<div id=\"frame2\"><dialog id=\"mless2\"><button id=\"fixed-child\">fixed</button></dialog></div>"
                              "<dialog id=\"strip\"><button id=\"in-strip\">strip</button></dialog>"
                              "<div id=\"frame3\"><dialog id=\"mless3\"><div id=\"in-mless3\">strip</div></dialog></div>"
                              "<div id=\"shost\"><div id=\"in-slot\">slotted</div></div>"
                              "<script>document.getElementById('shost').attachShadow({ mode: 'open' }).innerHTML ="
                              " '<div style=\"position: absolute; left: 0; top: 0; width: 60px; height: 20px; overflow: hidden; transform: translate(0, 0)\">'"
                              " + '<dialog id=\"sdlg\" style=\"margin: 0; padding: 0; border: 0; width: 160px; height: 80px; position: absolute; inset: 0 auto auto 0\">'"
                              " + '<slot></slot></dialog></div>';\n"
                              "(function () { var m = Element.prototype.matches;"
                              " Element.prototype.matches = function (s) {"
                              " if (s === ':modal' || s === ':popover-open') throw new SyntaxError(s); return m.call(this, s); }; })();"
                              "window.clicks = [];"
                              "document.addEventListener('click', function (e) { clicks.push(e.target.id || e.target.tagName); }, true);\n"
                              + pageGlobals + "</script></body></html>" } };
}

using wvd_tests::ChildRun;

// Runs a child process and everything it starts (see ChildRun.h) while this
// thread pumps the message loop, for at most timeoutMs.
ChildRun runChild (const juce::StringArray& args, int timeoutMs)
{
    std::vector<std::string> argv;
    for (const auto& a : args)
        argv.push_back (a.toStdString());
    return wvd_tests::runChildTree (argv, timeoutMs, [] { juce::MessageManager::getInstance()->runDispatchLoopUntil (5); });
}

// Runs a client script (tests/hosted/*.mjs) on Node against page while this
// thread pumps the message loop the bridge's evals run on, and returns the JSON
// object it printed last.
juce::var runClientScript (HostedPage& page, const char* nodePath, const char* scriptPath)
{
    const juce::File node (nodePath), script (scriptPath);
    if (! node.existsAsFile())
        FAIL (("node not found at " + node.getFullPathName()).toStdString());

    const auto run = runChild ({ node.getFullPathName(), script.getFullPathName(), page.discoveryFile().getFullPathName() }, 60000);
    INFO ("client output: " << run.output);
    REQUIRE (run.started);
    REQUIRE (run.started);
    REQUIRE (run.terminated);
    REQUIRE (run.finished);
    CHECK (run.collected);
    CHECK (run.exitCode == 0);

    const auto line = juce::StringArray::fromLines (juce::String::fromUTF8 (run.output.data(), (int) run.output.size()).trim()).strings.getLast();
    const auto result = juce::JSON::parse (line);
    REQUIRE (result.isObject());
    CHECK (result.getProperty ("error", {}).toString().isEmpty());
    return result;
}

// A page that cannot open (no display, no WebView2 runtime, a setup failure)
// fails the case with the reason.
#define OPEN_PAGE(page)                                                                         \
    {                                                                                           \
        const auto problem = (page).open();                                                     \
        INFO (problem);                                                                         \
        REQUIRE (problem.isEmpty());                                                            \
    }
} // namespace

// Checks what the last evaluation ran of `code`: the whole script (as written, or
// as one tagged expression), or the part before a `;` that the engine confirms is
// the script's own terminator with only whitespace and comments after it.
// `firstRequest` is the first request of that evaluation in page.sentScripts.
void checkRanOnlyTheCode (HostedPage& page, size_t firstRequest, const juce::String& code)
{
    juce::String ran; // the last request that could run code: not a parse-only one
    for (auto i = page.sentScripts.size(); i-- > firstRequest;)
        if (! page.sentScripts[i].startsWith ("if (0) {"))
        {
            ran = page.sentScripts[i];
            break;
        }
    INFO ("code: " << code << "\nran: " << ran);
    REQUIRE (ran.isNotEmpty());
    if (ran == code)
        return;

    const juce::String call = " : v)((\n";
    int kept = -1;
    for (int k = code.length(); k >= 0 && kept < 0; --k)
        if (ran.endsWith (call + code.substring (0, k) + "\n))"))
            kept = k;
    REQUIRE (kept >= 0);
    if (kept == code.length())
        return;

    // `{` + kept + `;}` + rest parses only if that `;` is a token of the original
    // (otherwise the `}` sits in a comment or literal and the block never closes),
    // and `(a.` + rest + `b)` only if the rest holds no token.
    REQUIRE (code[kept] == ';');
    const auto literal = [] (const juce::String& t) { return juce::JSON::toString (juce::var (t)); };
    const auto rest = code.substring (kept + 1);
    CHECK (page.describe ("(() => { try { Function('{' + " + literal (code.substring (0, kept)) + " + ';}' + " + literal (rest) + ");"
                          " Function('(a.\\n' + " + literal (rest) + " + '\\nb)'); return true } catch (e) { return String(e) } })()")
           == "true");
}

//==============================================================================
TEST_CASE ("A hosted WebView answers eval, bounds, eval_big and sink through the driver's real callbacks",
           "[hosted]")
{
    HostedPage page (plainPage(), Evaluator::asConnected);
    OPEN_PAGE (page)

    CHECK (page.describe ("void 0") == "undefined");
    CHECK (page.describe ("null") == "null");
    CHECK (page.describe ("6 * 7") == "42");
    CHECK (page.describe ("'text'") == "\"text\"");
    CHECK (page.describe ("({ a: [1, 2] }).a.length") == "2");

    // The page's globals are the ones the code sees and changes.
    CHECK (page.describe ("v + 1") == "11");
    CHECK (page.describe ("json") == "\"page json\"");
    CHECK (page.describe ("++calls") == "1");
    CHECK (page.describe ("calls") == "1");

    CHECK (page.describe ("document.getElementById('b').click(), document.getElementById('b').dataset.clicked") == "\"yes\"");

    const auto bounds = page.request ("bounds", {});
    CHECK ((int) bounds.getProperty ("w", 0) == 480);
    CHECK ((int) bounds.getProperty ("h", 0) == 320);

    // Above WKWebView's ~100 KB single-return stall, so eval_big must chunk it.
    const auto big = page.request ("eval_big", { { "code", "'x'.repeat(250000)" } });
    CHECK ((bool) big.getProperty ("ok", false));
    CHECK (big.getProperty ("result", {}).toString() == juce::String::repeatedString ("x", 250000));

    // The capture script injected by withCapture streams the page's console.
    CHECK (page.describe ("console.log('wvd sink probe'), 1") == "1");
    const auto sink = page.waitForFrame ([] (const juce::var& f)
    {
        return f.getProperty ("op", {}).toString() == "sink"
            && juce::JSON::toString (f.getProperty ("event", {}), true).contains ("wvd sink probe");
    });
    CHECK (sink.isObject());

    CHECK_FALSE (page.tookFocus());
}

// Pumps the message loop until the page holds a request back (at most 10 s).
bool waitForHeld (HostedPage& page)
{
    return pumpUntil ([&] { return ! page.held.empty(); }, 10000);
}

// eval_big keeps the value in a page slot between chunk reads, with no time
// limit. When connect() runs again on the same live WebView mid-read, the
// cleanup cannot go through the retired evaluator: it goes through the new one.
TEST_CASE ("A hosted WebView frees an eval_big page slot through the new evaluator after a reconnect",
           "[hosted][eval_big]")
{
    HostedPage page (plainPage(), Evaluator::webView2Style);
    OPEN_PAGE (page)
    const juce::String slots = "Object.keys(window.__webviewDriverBig || {}).length";

    page.hold = [] (const juce::String& script) { return script.startsWith ("/*eval_big:chunk"); };
    const int id = page.send ("eval_big", { { "code", "'y'.repeat(250000)" } });
    REQUIRE (waitForHeld (page)); // the first chunk read, never answered
    page.hold = nullptr;
    CHECK (page.describe (slots) == "1");
    page.reconnect();

    const auto interrupted = page.reply (id);
    CHECK_FALSE ((bool) interrupted.getProperty ("ok", true));
    CHECK (interrupted.getProperty ("error", {}).getProperty ("message", {}).toString().contains ("evaluator replaced"));
    CHECK (page.describe (slots) == "0");
}

// A read may pause between chunks for as long as its client waits (a 0.8.1 client
// may ask for 120 s): nothing in the page drops the value meanwhile.
TEST_CASE ("A hosted WebView keeps an eval_big value through a long pause between chunk reads",
           "[hosted][eval_big]")
{
    HostedPage page (plainPage(), Evaluator::webView2Style);
    OPEN_PAGE (page)

    // Record every timer the page arms; firing them all below is any amount of time passing.
    REQUIRE (page.describe ("(function () { window.armed = []; var st = window.setTimeout;"
                            " window.setTimeout = function (f, ms) { var id = st.apply(window, arguments);"
                            " armed.push(f); return id; }; return 1 })()") == "1");

    page.hold = [] (const juce::String& script) { return script.startsWith ("/*eval_big:chunk ") && script.contains (" 60000*/"); };
    const int id = page.send ("eval_big", { { "code", "'z'.repeat(250000)" } });
    REQUIRE (waitForHeld (page)); // the second chunk read, held back
    page.hold = nullptr;
    CHECK (page.describe ("armed.forEach(function (f) { f() }), armed.length") == "0");
    page.releaseHeld();

    const auto whole = page.reply (id);
    REQUIRE ((bool) whole.getProperty ("ok", false));
    CHECK (whole.getProperty ("result", {}).toString() == juce::String::repeatedString ("z", 250000));
}

// eval_big evaluates the expression in the page's own scope: page globals named
// like anything the host's helper script uses are the ones it reads.
TEST_CASE ("A hosted WebView's eval_big expression sees the page's globals, whatever their names",
           "[hosted][eval_big]")
{
    HostedPage page (plainPage(), Evaluator::asConnected);
    OPEN_PAGE (page)
    REQUIRE (page.describe ("(function () { window.t = function (x) { return 'hello ' + x };"
                            " window.K = 'K'; window.u = 'u'; window.l = 'l'; window.s = 's'; window.g = 'g'; window.o = 'o';"
                            " window.e = 'e'; window.r = 'r'; window.c = 'c'; window.i = 'i'; return 1 })()") == "1");
    const auto big = page.request ("eval_big", { { "code", "t(\"greeting\") + K + u + l + v + s + g + o + e + r + c + i" } });
    INFO (juce::JSON::toString (big, true));
    REQUIRE ((bool) big.getProperty ("ok", false));
    CHECK (big.getProperty ("result", {}).toString() == "hello greetingKul10sgoerci");
}

// As in 0.8.1, the expression runs inside a function of its own with no
// parameters: `arguments` is empty, `new.target` is allowed (undefined), and a
// direct eval's `var` stays local to it, not a page global.
TEST_CASE ("A hosted WebView's eval_big expression runs in a function scope of its own, as in 0.8.1",
           "[hosted][eval_big]")
{
    HostedPage page (plainPage(), Evaluator::asConnected);
    OPEN_PAGE (page)
    auto big = [&page] (const char* code)
    {
        const auto r = page.request ("eval_big", { { "code", code } });
        return (bool) r.getProperty ("ok", false) ? r.getProperty ("result", {}).toString()
                                                  : "error: " + r.getProperty ("error", {}).getProperty ("message", {}).toString();
    };
    CHECK (big ("arguments.length") == "0");
    CHECK (big ("typeof new.target") == "undefined");
    CHECK (big ("(eval('var q = 1'), typeof q) + ' ' + typeof window.q") == "number undefined");
    CHECK (page.describe ("typeof window.q") == "\"undefined\"");
}

TEST_CASE ("A hosted WebView answers a request that does not ask for undefined as a 0.8.x host did",
           "[hosted][webview2_serialisation]")
{
    // keepUndefined over a WebView2-style evaluator: the script runs once, as
    // written, and its undefined arrives as null.
    HostedPage page (plainPage(), Evaluator::webView2Style);
    OPEN_PAGE (page)
    for (const auto* code : { "void 0", "void 0; // done", "++calls, void 0" })
    {
        INFO (code);
        const auto first = page.sentScripts.size();
        CHECK (page.describe (code, false) == "null");
        REQUIRE (page.sentScripts.size() == first + 1);
        CHECK (page.sentScripts[first] == code);
    }
    CHECK (page.describe ("calls", false) == "1");

    // The WebView as connect() wires it: WebView2 gives null, as 0.8.x did; WKWebView
    // and WebKitGTK give undefined (a 0.8.x host's reply there was not JSON at all).
    HostedPage connected (plainPage(), Evaluator::asConnected);
    OPEN_PAGE (connected)
   #if JUCE_WINDOWS
    CHECK (connected.describe ("void 0", false) == "null");
   #else
    CHECK (connected.describe ("void 0", false) == "undefined");
   #endif
    CHECK (connected.describe ("void 0") == "undefined");
}

TEST_CASE ("A hosted WebView keeps undefined and null apart, and runs each script once",
           "[hosted][webview2_serialisation]")
{
    HostedPage page (plainPage(), Evaluator::webView2Style);
    OPEN_PAGE (page)
    // The same scripts, in the same order, on a page of its own through the
    // keepUndefined of commit afd313f: whatever it reports as undefined, the
    // module's must too.
    HostedPage reference (plainPage(), Evaluator::webView2StyleAfd313f);
    OPEN_PAGE (reference)

    const auto describe = [&page, &reference] (const juce::String& code)
    {
        const auto first = page.sentScripts.size();
        const auto result = page.describe (code);
        checkRanOnlyTheCode (page, first, code);
        if (reference.describe (code) == "undefined")
        {
            INFO ("afd313f reported undefined for: " << code);
            CHECK (result == "undefined");
        }
        return result;
    };

    CHECK (describe ("void 0") == "undefined");
    CHECK (describe ("void 0;") == "undefined");
    CHECK (describe ("void 0; // a comment") == "undefined");
    CHECK (describe ("void 0 /* a */ ; /* b; */ // c;\n") == "undefined");
    CHECK (describe ("true ? void 0 : () => {}") == "undefined");
    CHECK (describe ("(() => {})()") == "undefined");
    CHECK (describe ("null") == "null");
    CHECK (describe ("null;  ") == "null");
    CHECK (describe ("typeof undefined") == "\"undefined\"");

    // Globals named like the wrapper's parameter or anything else are the page's.
    CHECK (describe ("v + 1") == "11");
    CHECK (describe ("json") == "\"page json\"");
    CHECK (describe ("nonce + ', ' + probe") == "\"page nonce, page probe\"");
    CHECK (describe ("v = 20") == "20");
    CHECK (describe ("v") == "20");

    // Side effects happen exactly once, whichever path the script takes.
    CHECK (describe ("++calls") == "1");
    CHECK (describe ("++calls;") == "2");
    CHECK (describe ("calls += 1, void 0") == "undefined");
    CHECK (describe ("calls") == "3");
    CHECK (describe ("calls += 1; void 0") == "null");   // a statement script: WebView2's limit
    CHECK (describe ("calls") == "4");
    describe ("++calls, missingFunction()");               // throws after the increment
    CHECK (describe ("calls") == "5");
    describe ("++calls, NaN");                             // a value that serialises to null
    CHECK (describe ("calls") == "6");
    CHECK (describe ("calls += 1, void 0; // a comment") == "undefined");
    CHECK (describe ("calls") == "7");
    CHECK (describe ("(calls += 1) ? void 0 : () => {}") == "undefined");
    CHECK (describe ("calls") == "8");

    // An envelope-style replay trap: objects that serialise to null.
    CHECK (describe ("Object.prototype.toJSON = function () { return null; }, 0") == "0");
    describe ("++calls, {}");
    CHECK (describe ("delete Object.prototype.toJSON") == "true");
    CHECK (describe ("calls") == "9");

    // A leading decrement, any ECMAScript whitespace before the code, and
    // semicolons inside the trailing comments.
    CHECK (describe ("--calls, void 0") == "undefined");
    CHECK (describe ("calls") == "8");
    int expectedCalls = 8;
    for (const juce::juce_wchar ws : { 0xa0, 0xfeff, 0x1680, 0x2000, 0x202f, 0x205f, 0x3000, 0x2028, 0x2029, 0x0b, 0x0c })
    {
        INFO ("whitespace U+" << juce::String::toHexString ((int) ws));
        CHECK (describe (juce::String::charToString (ws) + "calls += 1, void 0") == "undefined");
        CHECK (describe ("calls") == juce::String (++expectedCalls));
    }
    CHECK (describe ("calls += 1, void 0; // ;;;;") == "undefined");
    CHECK (describe ("calls") == juce::String (++expectedCalls));
    CHECK (describe ("calls += 1, void 0; /* ;;;; */ // ;;;;\n// ;\n") == "undefined");
    CHECK (describe ("calls") == juce::String (++expectedCalls));
    CHECK (describe ("calls += 1, String(';//'); // ;") == "\";//\"");
    CHECK (describe ("calls") == juce::String (++expectedCalls));
    // An HTML-like comment at a line start hides a leading block from the scan.
    CHECK (describe ("\n--> a comment\n{ label: 6 }") == "6");

    // A cut never lands in a comment or literal, so only trailing trivia is dropped:
    // the semicolon in this line comment is no terminator, and both lines run.
    CHECK (describe ("calls = 3") == "3");
    CHECK (describe ("--calls // ; /*\ncalls += 2; // */") == "4");
    CHECK (describe ("calls") == "4");
    // Semicolons in literals followed by `//` use up no cut: four of them here.
    CHECK (describe ("calls += 1, void \";//;//;//;//\";") == "undefined");
    CHECK (describe ("calls") == "5");
    CHECK (describe ("calls += 1, `;//${ ';//' }`; // ;") == "\";//;//\"");
    CHECK (describe ("calls") == "6");
    CHECK (describe ("calls += 1, /;\\/\\/[;/]/.test(';//;'); // ;") == "true");
    CHECK (describe ("calls") == "7");
    CHECK (describe ("calls += 1, calls / 2 / 4; // ;") == "1");
    CHECK (describe ("calls") == "8");
    // Annex B's HTML-like comments are trailing trivia too.
    CHECK (describe ("calls += 1, void 0; <!-- an HTML-like comment") == "undefined");
    CHECK (describe ("calls += 1, void 0;\n--> an HTML-like comment") == "undefined");
    CHECK (describe ("calls += 1, void 0; /* a */\n  --> b <!-- c\n") == "undefined");
    CHECK (describe ("calls") == "11");

    // A regular expression where a statement starts, with `;//` inside a literal:
    // after a control-flow header, else, do, a label and a block. Each runs once.
    const juce::String trap = "/\"/.test(\";//;//;//;//\")";
    const juce::StringArray forms {
                              "(() => { ++calls; if (true) " + trap + " })();",
                              "(() => { ++calls; if (true) /'/; })(); /*\n*/ --> done",
                              "(() => { ++calls; if (0) ; else " + trap + " })();",
                              "(() => { ++calls; do " + trap + "; while (0) })();",
                              "(() => { ++calls; for (const s of [1]) " + trap + " })();",
                              "(() => { ++calls; l: " + trap + " })();",
                              "(() => { ++calls; {} " + trap + " })();",
                              // a slash the lexer reads the wrong way: one more request
                              "(() => { ++calls; function f() {} " + trap + " })();" };
    for (const auto& form : forms)
    {
        INFO (form);
        const auto before = describe ("calls").getIntValue();
        CHECK (describe (form) == "undefined");
        CHECK (describe ("calls").getIntValue() == before + 1);
    }

    // The unit tests' corpus of statement scripts, on a real parser.
    for (const auto& [code, expected] : eval_completion_corpus::statementScripts())
    {
        INFO (code);
        describe (code);
    }
    CHECK (describe ("(() => { ++calls; function f() {} /\"/.test(\";//;//;//\") })(); // ;") == "undefined");
    CHECK (describe ("(() => { ++calls; function f() {} /'/; })(), void \"/*\";\n--> done") == "undefined");
    CHECK (describe ("(() => { ++calls; function f() {} /'/; })(), void \"/*\"; /*\n*/ --> done") == "undefined");

    // Declarations stay declarations of the page (a statement script runs as written).
    CHECK (describe ("var declaredVar = 1; void 0") == "null");
    CHECK (describe ("declaredVar") == "1");
    CHECK (describe ("function declaredFn() { return 7 }") == "null");
    CHECK (describe ("declaredFn()") == "7");
    CHECK (describe ("async/*comment*/ function declaredAsync() {}") == "null");
    CHECK (describe ("typeof declaredAsync") == "\"function\"");
    CHECK (describe ("class DeclaredClass {}") == "null");
    CHECK (describe ("typeof DeclaredClass") == "\"function\"");
    CHECK (describe ("let [destructured] = [5]") == "null");
    CHECK (describe ("destructured") == "5");

    // A block is a block, not an object literal; ASI keeps statements apart.
    CHECK (describe ("{} + 1") == "1");
    CHECK (describe ("{ label: 3 }") == "3");
    CHECK (describe ("/* lead */ { label: 4 }") == "4");
    CHECK (describe ("declaredVar = 2\ndeclaredVar + 1") == "3");
    CHECK (describe ("declaredVar = 5; if (1) declaredVar") == "5");
    CHECK (describe ("// a leading comment\nvoid 0") == "undefined");
    CHECK (describe ("void 0 // a trailing comment;") == "undefined");

    CHECK_FALSE (page.tookFocus());
}

TEST_CASE ("A hosted WebView runs pipelined evals in the order they were sent",
           "[hosted][webview2_serialisation]")
{
    HostedPage page (plainPage(), Evaluator::webView2Style);
    OPEN_PAGE (page)

    // A 0.8.x client's request (run as written) goes to the WebView at once and
    // runs first. Of the two that ask for undefined, the first is a statement
    // script, whose fallback takes several requests; the second must still run
    // after it.
    const int legacy = page.send ("eval", { { "code", "v = v * 10" } });
    const int first  = page.send ("eval", { { "code", "v = 1; void 0" }, { "keepUndefined", true } });
    const int second = page.send ("eval", { { "code", "v = v + 2" }, { "keepUndefined", true } });
    CHECK (HostedPage::describeReply (page.reply (legacy)) == "100");
    CHECK (HostedPage::describeReply (page.reply (first)) == "null");
    CHECK (HostedPage::describeReply (page.reply (second)) == "3");
    CHECK (page.describe ("v") == "3");

    CHECK_FALSE (page.tookFocus());
}

TEST_CASE ("A hosted WebView under a CSP without 'unsafe-eval' evaluates and keeps undefined apart",
           "[hosted][webview2_serialisation][csp]")
{
    for (auto evaluator : { Evaluator::asConnected, Evaluator::webView2Style })
    {
        HostedPage page (cspPage(), evaluator);
        OPEN_PAGE (page)

        // The policy is in force: the page's own script may not eval, and an inline
        // script does not run. (Code run by the host itself is not bound by it.)
        CHECK (page.describe ("pageEval") == "\"blocked\"");
        CHECK (page.describe ("typeof inlineRan") == "\"undefined\"");

        CHECK (page.describe ("void 0") == "undefined");
        CHECK (page.describe ("void 0; // a comment") == "undefined");
        CHECK (page.describe ("null") == "null");
        CHECK (page.describe ("v + 1") == "11");
        CHECK (page.describe ("++calls") == "1");
        CHECK (page.describe ("calls") == "1");
       #if JUCE_WINDOWS
        const bool collapsesStatements = true; // connect() wraps WebView2's evaluator
       #else
        const bool collapsesStatements = evaluator == Evaluator::webView2Style;
       #endif
        CHECK (page.describe ("var fromStatement = 2; void 0") == (collapsesStatements ? "null" : "undefined"));
        CHECK (page.describe ("fromStatement") == "2");
        CHECK (page.describe ("calls = 3") == "3");
        CHECK (page.describe ("--calls // ; /*\ncalls += 2; // */") == "4"); // both lines ran
        CHECK (page.describe ("calls += 1, void \";//;//;//;//\";") == "undefined");
        CHECK (page.describe ("calls") == "5");

        CHECK_FALSE (page.tookFocus());
    }
}

// The runner of the client scripts owns the child's process tree: at its timeout
// it kills the child and everything the child started, even a process started
// just before the kill that never got to say so, or one that left the child's
// process group and session with stdio of its own (detached), checks that they
// all ended, and returns within a bound with the output read to EOF. A child
// that ends on its own leaves nothing running behind it either.
TEST_CASE ("The hosted test runner kills a child's whole process tree at its timeout and returns within a bound",
           "[hosted][runner]")
{
   #if ! defined (WVD_NODE_EXECUTABLE)
    FAIL ("node was not found at configure time: this case runs a Node child");
   #else
    const juce::String node (WVD_NODE_EXECUTABLE);

    // A child that never ends; one whose grandchild holds the output pipe for 30 s;
    // one that starts such a grandchild and then never prints its pid; one that
    // starts a detached grandchild with its own stdio and runs on; and one that
    // starts such a grandchild and ends (after 300 ms, so that it is seen).
    const juce::String spawn = "const c = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'],"
                               " { stdio: ['ignore', 'inherit', 'inherit'] });";
    const juce::String detach = "const c = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'],"
                                " { detached: true, stdio: 'ignore' }); c.unref();";
    const juce::String writePid = " require('fs').writeFileSync(process.argv[1], String(c.pid));";
    struct Case { juce::String code; bool pidFile, finishes; };
    const std::vector<Case> cases {
        { "process.stdout.write('started\\n'); setInterval(() => {}, 1000);", false, false },
        { spawn + " process.stdout.write('started ' + c.pid + '\\n'); setInterval(() => {}, 1000);", false, false },
        { spawn + writePid + " setInterval(() => {}, 1000);", true, false },
        { detach + writePid + " setInterval(() => {}, 1000);", true, false },
        { detach + writePid + " setTimeout(() => process.exit(0), 300);", true, true },
    };
    for (const auto& c : cases)
    {
        INFO (c.code);
        const juce::TemporaryFile pidFile (".pid"); // unique: runs of this case may overlap
        const auto t0 = juce::Time::getMillisecondCounter();
        // The 5 s timeout runs from the child's start signal (its line, or its
        // pid file), which it has 60 s to give: a cold Node start on a hosted
        // runner can take seconds, and that is not what is tested here.
        const auto file = pidFile.getFile();
        const wvd_tests::StartSignal started = [&c, file] (const std::string& output)
        {
            return c.pidFile ? file.loadFileAsString().getIntValue() > 0
                             : output.find ('\n') != std::string::npos;
        };
        std::vector<std::string> args { node.toStdString(), "-e", c.code.toStdString() };
        if (c.pidFile)
            args.push_back (file.getFullPathName().toStdString());
        const auto run = wvd_tests::runChildTree (args, 5000, [] { juce::MessageManager::getInstance()->runDispatchLoopUntil (5); },
                                                  started, 60000);
        const auto elapsed = (int) (juce::Time::getMillisecondCounter() - t0);
        const auto output = juce::String::fromUTF8 (run.output.data(), (int) run.output.size());

        INFO ("output: " << output << ", " << elapsed << " ms, start signal after " << run.signalledAfterMs << " ms");
        CHECK (run.started);
        REQUIRE (run.signalledAfterMs >= 0); // it started within the budget
        CHECK (run.finished == c.finishes);
        if (c.finishes)
            CHECK (run.exitCode == 0);
        CHECK (run.terminated); // the child and everything it started have ended
        CHECK (run.collected);  // so the pipe reached EOF and the reader was joined
        CHECK (elapsed - run.signalledAfterMs < 18000); // from the start signal: the timeout, the kill and the drain
        if (! c.pidFile)
            CHECK (output.startsWith ("started"));

        const auto grandchild = c.pidFile ? pidFile.getFile().loadFileAsString().getIntValue()
                                          : output.fromFirstOccurrenceOf ("started ", false, false).getIntValue();
        if (c.pidFile || output.startsWith ("started "))
        {
            REQUIRE (grandchild > 0);
            CHECK (wvd_tests::processGone (grandchild, 2000));
        }
    }
   #endif
}

// A child that prints its start line and ends at once still has its start
// signal recorded: the output is checked again once it is all read.
TEST_CASE ("The hosted test runner records the start signal of a child that prints it and ends at once", "[hosted][runner]")
{
   #if ! defined (WVD_NODE_EXECUTABLE)
    FAIL ("node was not found at configure time: this case runs a Node child");
   #else
    const std::string node (WVD_NODE_EXECUTABLE);
    const wvd_tests::StartSignal started = [] (const std::string& output) { return output.find ('\n') != std::string::npos; };
    const auto run = wvd_tests::runChildTree ({ node, "-e", "process.stdout.write('started\\n')" }, 5000,
                                              [] { juce::MessageManager::getInstance()->runDispatchLoopUntil (5); },
                                              started, 60000);
    INFO ("output: " << run.output);
    CHECK (run.started);
    CHECK (run.finished);
    CHECK (run.exitCode == 0);
    CHECK (run.output == "started\n");
    CHECK (run.signalledAfterMs >= 0);
   #endif
}

// A program that cannot be run is reported as not started, not as a child that
// ran and failed (on Linux the subreaper's exec of it is what fails).
TEST_CASE ("The hosted test runner reports a program it cannot run as not started", "[hosted][runner]")
{
    const auto missing = juce::File::getSpecialLocation (juce::File::tempDirectory)
                             .getNonexistentChildFile ("wvd_no_such_program", "");
    const auto t0 = juce::Time::getMillisecondCounter();
    const auto run = runChild ({ missing.getFullPathName() }, 5000);
    const auto elapsed = juce::Time::getMillisecondCounter() - t0;

    INFO ((int) elapsed << " ms");
    CHECK_FALSE (run.started);
    CHECK_FALSE (run.finished);
    CHECK (elapsed < 5000); // it does not wait for the timeout
}

TEST_CASE ("The client clicks a small visible corner in a rotated scrollport, and reveals a clipped target by native scrolling",
           "[hosted][reveal]")
{
   #if ! defined (WVD_NODE_EXECUTABLE) || ! defined (WVD_REVEAL_CLICK_SCRIPT)
    FAIL ("node was not found at configure time: the client half of this case runs on Node");
   #else
    HostedPage page (rotatedScrollerPage(), Evaluator::asConnected);
    OPEN_PAGE (page)

    // The real client (tools/e2e.mjs) drives the page in a child process.
    const auto result = runClientScript (page, WVD_NODE_EXECUTABLE, WVD_REVEAL_CLICK_SCRIPT);

    // #corner: hit where its corner shows, without scrolling (a probe grid over
    // its box misses the triangle, and a reveal would scroll).
    const auto corner = result.getProperty ("corner", {});
    const auto* cornerClicks = corner.getProperty ("clicks", {}).getArray();
    REQUIRE (cornerClicks != nullptr);
    REQUIRE (cornerClicks->size() == 1);
    const auto& c = cornerClicks->getReference (0);
    CHECK (c.getProperty ("id", {}).toString() == "corner");
    const double cx = c.getProperty ("x", 0), cy = c.getProperty ("y", 0);
    INFO ("corner click at " << cx << ", " << cy);
    const double edge = 240.0 + 160.0 - 100.0 * std::sqrt (2.0), boxEnd = 93.94 + 38.0;
    CHECK (cx <= boxEnd + 0.5);
    CHECK (cy <= boxEnd + 0.5);
    CHECK (cx + cy >= edge - 0.5);
    CHECK (juce::JSON::toString (corner.getProperty ("scroll", {}), true) == "[100, 0]");

    // #far: scrolled in by the browser's own scrollIntoView, then clicked.
    const auto far = result.getProperty ("far", {});
    const auto* farClicks = far.getProperty ("clicks", {}).getArray();
    REQUIRE (farClicks != nullptr);
    REQUIRE (farClicks->size() == 2);
    CHECK (farClicks->getReference (1).getProperty ("id", {}).toString() == "far");
    const auto* scroll = far.getProperty ("scroll", {}).getArray();
    REQUIRE (scroll != nullptr);
    INFO ("scroll after the reveal: " << juce::JSON::toString (far.getProperty ("scroll", {}), true));
    CHECK ((double) scroll->getReference (1) > 0.0);

    CHECK_FALSE (page.tookFocus());
   #endif
}

TEST_CASE ("The client hits and clicks a modal dialog and a popover drawn in the top layer from inside a transformed, clipping box",
           "[hosted][reveal][top-layer]")
{
   #if ! defined (WVD_NODE_EXECUTABLE) || ! defined (WVD_TOP_LAYER_CLICK_SCRIPT)
    FAIL ("node was not found at configure time: the client half of this case runs on Node");
   #else
    HostedPage page (topLayerPage(), Evaluator::asConnected);
    OPEN_PAGE (page)

    const auto result = runClientScript (page, WVD_NODE_EXECUTABLE, WVD_TOP_LAYER_CLICK_SCRIPT);
    INFO ("client result: " << juce::JSON::toString (result, true));
    // The modal dialog: every engine the fixture runs on has showModal().
    const auto dialog = result.getProperty ("dialog", {});
    CHECK ((bool) dialog.getProperty ("hit", false));
    CHECK (juce::JSON::toString (dialog.getProperty ("clicks", {}), true) == "[\"in-dialog\"]");

    // The popover: in the top layer where the engine has the Popover API, else an
    // ordinary box that the frame clips away.
    const auto popover = result.getProperty ("popover", {});
    INFO ("Popover API: " << (bool) popover.getProperty ("supported", false));
    if ((bool) popover.getProperty ("supported", false))
    {
        CHECK ((bool) popover.getProperty ("hit", false));
        CHECK (juce::JSON::toString (popover.getProperty ("clicks", {}), true) == "[\"in-dialog\", \"in-popover\"]");
    }
    else
    {
        CHECK_FALSE ((bool) popover.getProperty ("hit", true));
    }
    CHECK_FALSE (page.tookFocus());
   #endif
}

// The same on an engine without :modal: every open dialog counts as top layer,
// and only what is really drawn on top is hit.
TEST_CASE ("Without :modal, the client clicks only what is drawn: a hidden modeless button gets no event, a fixed child and a modal strip do",
           "[hosted][reveal][top-layer]")
{
   #if ! defined (WVD_NODE_EXECUTABLE) || ! defined (WVD_NO_MODAL_CLICK_SCRIPT)
    FAIL ("node was not found at configure time: the client half of this case runs on Node");
   #else
    HostedPage page (noModalPage(), Evaluator::asConnected);
    OPEN_PAGE (page)

    const auto result = runClientScript (page, WVD_NODE_EXECUTABLE, WVD_NO_MODAL_CLICK_SCRIPT);
    INFO ("client result: " << juce::JSON::toString (result, true));
    REQUIRE ((bool) result.getProperty ("modalThrows", false));

    const auto mless = result.getProperty ("mless", {});
    CHECK_FALSE ((bool) mless.getProperty ("hit", true));
    CHECK (mless.getProperty ("result", {}).toString() != "clicked");
    CHECK (juce::JSON::toString (mless.getProperty ("clicks", {}), true) == "[]"); // no event on the frame or anything else

    const auto fixed = result.getProperty ("fixed", {});
    CHECK ((bool) fixed.getProperty ("hit", false));
    CHECK (juce::JSON::toString (fixed.getProperty ("clicks", {}), true) == "[\"fixed-child\"]");

    const auto strip = result.getProperty ("strip", {});
    CHECK ((bool) strip.getProperty ("hit", false));
    CHECK (juce::JSON::toString (strip.getProperty ("clicks", {}), true) == "[\"in-strip\"]");

    // A modeless dialog's target with 4 px inside the box that clips it: hit
    // there, with and without a position.
    for (const auto* key : { "strip4", "strip4At" })
    {
        INFO (key);
        const auto strip4 = result.getProperty (key, {});
        CHECK ((bool) strip4.getProperty ("hit", false));
        CHECK (juce::JSON::toString (strip4.getProperty ("clicks", {}), true) == "[\"in-mless3\"]");
    }

    // Slotted into a modeless dialog whose box hides it: only the shadow host,
    // outside the dialog in the flat tree, is under it. No event, with or
    // without a position.
    for (const auto* key : { "slotted", "slottedAt" })
    {
        INFO (key);
        const auto slotted = result.getProperty (key, {});
        CHECK_FALSE ((bool) slotted.getProperty ("hit", true));
        CHECK (slotted.getProperty ("result", {}).toString() != "clicked");
        CHECK (juce::JSON::toString (slotted.getProperty ("clicks", {}), true) == "[]");
    }
    CHECK_FALSE (page.tookFocus());
   #endif
}

#if JUCE_LINUX
// JUCE (9.0.6 too) sends "quit" down the child's pipe before reaping it; with the
// child already dead that write raises SIGPIPE, which would end this run.
struct IgnoreSigpipe
{
    struct sigaction old {};
    IgnoreSigpipe()
    {
        struct sigaction ignore {};
        ignore.sa_handler = SIG_IGN;
        sigemptyset (&ignore.sa_mask);
        sigaction (SIGPIPE, &ignore, &old);
    }
    ~IgnoreSigpipe() { sigaction (SIGPIPE, &old, nullptr); }
};

// Runs the hidden case `tag` as the workload of a subreaper (see HostedMain.cpp)
// and returns the subreaper's exit code, or -1 if it overran even its own
// deadline. `pidFile` goes to the workload as WVD_SUBREAPER_PIDFILE.
static int runUnderSubreaper (const char* tag, int deadlineMs, const juce::File& pidFile)
{
    auto self = juce::File::getSpecialLocation (juce::File::currentExecutableFile).getFullPathName().toStdString();
    const auto deadline = std::to_string (deadlineMs);
    std::vector<std::string> env { "WVD_SUBREAPER_PIDFILE=" + pidFile.getFullPathName().toStdString() };
    for (auto** e = environ; *e != nullptr; ++e)
        if (std::strncmp (*e, "WVD_SUBREAPER_PIDFILE=", 22) != 0)
            env.emplace_back (*e);

    // Nothing that allocates after fork.
    std::vector<char*> argv { self.data(), const_cast<char*> ("--wvd-subreaper"), const_cast<char*> (deadline.c_str()), const_cast<char*> (tag), nullptr };
    std::vector<char*> envp;
    for (auto& e : env)
        envp.push_back (e.data());
    envp.push_back (nullptr);

    const auto subreaper = fork();
    if (subreaper < 0)
        return -1;
    if (subreaper == 0)
    {
        execve (argv[0], argv.data(), envp.data());
        _exit (127);
    }

    // The subreaper ends itself and its tree by its deadline, plus at most 10 s of
    // killing. If it does not, tell it to stop, and kill it as a last resort.
    const auto waitFor = [subreaper] (int ms, int& status)
    {
        const auto until = juce::Time::getMillisecondCounter() + (juce::uint32) ms;
        pid_t done = 0;
        while ((done = waitpid (subreaper, &status, WNOHANG)) == 0 && juce::Time::getMillisecondCounter() < until)
            juce::Thread::sleep (20);
        return done == subreaper;
    };

    int status = 0;
    if (waitFor (deadlineMs + 30000, status))
        return WIFEXITED (status) ? WEXITSTATUS (status) : -1;

    kill (subreaper, SIGTERM);
    if (! waitFor (15000, status))
    {
        kill (subreaper, SIGKILL);
        waitpid (subreaper, &status, 0);
    }
    return -1;
}

// Starts a process below this one that waits until it is killed, and writes its
// pid to the file named by WVD_SUBREAPER_PIDFILE.
static void startSleeper()
{
    const auto pid = fork();
    if (pid == 0)
        for (;;)
            pause();
    REQUIRE (pid > 0);
    REQUIRE (juce::File (juce::SystemStats::getEnvironmentVariable ("WVD_SUBREAPER_PIDFILE", {})).replaceWithText (juce::String (pid)));
}

// Runs as the workload of a subreaper (see the case below), so every process the
// page starts stays below the subreaper however its parent dies; whatever is
// still alive when this case ends is a leak, which the subreaper kills and reports.
TEST_CASE ("A forced teardown of a hosted WebKitGTK page, as a subreaper's workload",
           "[.hosted_teardown_in_subreaper]")
{
    const IgnoreSigpipe ignoreSigpipe;

    std::set<pid_t> tree;
    {
        HostedPage page (plainPage(), Evaluator::asConnected);
        OPEN_PAGE (page)
        CHECK (page.describe ("1 + 1") == "2");

        const auto child = webKitChild();
        REQUIRE (child != 0);
        tree = descendantsOf (getpid());
        REQUIRE (tree.count (child) == 1);

        // The child dies without a goodbye, as when it crashes or a CI job is cancelled.
        REQUIRE (kill (child, SIGKILL) == 0);
    } // the page is torn down here; JUCE must not hang on the signalled child

    // Orphans go to the subreaper, which reaps them.
    std::set<pid_t> left;
    pumpUntil ([&]
    {
        left = descendantsOf (getpid());
        for (auto pid : tree)
            if (processExists (pid))
                left.insert (pid);
        return left.empty();
    }, 15000);

    juce::StringArray names;
    for (auto pid : left)
        names.add (juce::String (pid) + " " + juce::File ("/proc/" + juce::String (pid) + "/cmdline").loadFileAsString().replaceCharacter ('\0', ' '));
    INFO (names.joinIntoString ("; "));
    CHECK (left.empty());
}

TEST_CASE ("A subreaper workload that crashes, leaving a process behind", "[.subreaper_crash]")
{
    startSleeper();
    raise (SIGKILL);
}

TEST_CASE ("A subreaper workload that hangs, with a process below it", "[.subreaper_hang]")
{
    startSleeper();
    for (;;)
        pause();
}

TEST_CASE ("A forced teardown of a hosted WebKitGTK page leaves no fixture processes behind",
           "[hosted][teardown]")
{
    // The case runs as the workload of a subreaper (exit code 0: it passed and
    // nothing outlived it); this process stays as it was.
    CHECK (runUnderSubreaper ("[.hosted_teardown_in_subreaper]", 120000, {}) == 0);
}

TEST_CASE ("The teardown subreaper kills and reaps all a crashing or hanging workload leaves",
           "[hosted][teardown]")
{
    struct Workload { const char* tag; int deadlineMs, exitCode; };
    for (const auto& w : { Workload { "[.subreaper_crash]", 60000, 120 },  // died of a signal
                           Workload { "[.subreaper_hang]",  8000,  121 } }) // overran the deadline
    {
        INFO (w.tag);
        const auto pidFile = juce::File::getSpecialLocation (juce::File::tempDirectory)
                                 .getChildFile ("wvd_subreaper_" + juce::String (juce::Random::getSystemRandom().nextInt (1 << 30)));
        CHECK (runUnderSubreaper (w.tag, w.deadlineMs, pidFile) == w.exitCode);
        const auto sleeper = (pid_t) pidFile.loadFileAsString().getIntValue();
        pidFile.deleteFile();
        REQUIRE (sleeper > 0);
        CHECK_FALSE (processExists (sleeper));
    }
}

// A stop signal that reaches the subreaper before it starts its workload (here
// one pending, blocked across exec, which the subreaper unblocks once its
// handlers are in place) ends it with 125, and nothing is started.
TEST_CASE ("A subreaper told to stop before it starts its workload starts nothing",
           "[hosted][teardown]")
{
    const auto marker = juce::File::getSpecialLocation (juce::File::tempDirectory)
                            .getChildFile ("wvd_subreaper_started_" + juce::String (juce::Random::getSystemRandom().nextInt (1 << 30)));
    marker.deleteFile();
    auto self = juce::File::getSpecialLocation (juce::File::currentExecutableFile).getFullPathName().toStdString();
    const std::string script = "echo started > '" + marker.getFullPathName().toStdString() + "'";

    // Nothing that allocates after fork.
    std::vector<char*> argv { self.data(), const_cast<char*> ("--wvd-subreaper"), const_cast<char*> ("60000"), const_cast<char*> ("--exec"),
                              const_cast<char*> ("/bin/sh"), const_cast<char*> ("-c"), const_cast<char*> (script.c_str()), nullptr };
    const auto subreaper = fork();
    REQUIRE (subreaper >= 0);
    if (subreaper == 0)
    {
        sigset_t term;
        sigemptyset (&term);
        sigaddset (&term, SIGTERM);
        sigprocmask (SIG_BLOCK, &term, nullptr);
        raise (SIGTERM); // pending until the subreaper unblocks it
        execv (argv[0], argv.data());
        _exit (127);
    }

    int status = 0;
    const auto until = juce::Time::getMillisecondCounter() + 30000u;
    pid_t done = 0;
    while ((done = waitpid (subreaper, &status, WNOHANG)) == 0 && juce::Time::getMillisecondCounter() < until)
        juce::Thread::sleep (20);
    if (done != subreaper)
    {
        kill (subreaper, SIGKILL);
        waitpid (subreaper, &status, 0);
    }
    REQUIRE (done == subreaper);
    CHECK (WIFEXITED (status));
    CHECK (WEXITSTATUS (status) == 125);
    CHECK_FALSE (marker.exists()); // the workload never ran
    marker.deleteFile();
}
#endif

#if JUCE_BSD
// No child subreaper here: the processes recorded before the kill are checked by
// their start time.
TEST_CASE ("A forced teardown of a hosted WebKitGTK page leaves no fixture processes behind",
           "[hosted][teardown]")
{
    // JUCE (9.0.6 too) sends "quit" down the child's pipe before reaping it; with
    // the child already dead that write raises SIGPIPE, which would end this run.
    struct IgnoreSigpipe
    {
        struct sigaction old {};
        IgnoreSigpipe()
        {
            struct sigaction ignore {};
            ignore.sa_handler = SIG_IGN;
            sigemptyset (&ignore.sa_mask);
            sigaction (SIGPIPE, &ignore, &old);
        }
        ~IgnoreSigpipe() { sigaction (SIGPIPE, &old, nullptr); }
    };

    // However the test ends, nothing it started outlives it: the processes below
    // this one now, and those recorded before the kill, which the kill may have
    // reparented away from this process (each checked by its start time).
    struct KillLeftovers
    {
        std::map<pid_t, juce::String> known; // pid -> start time

        void remember (const std::set<pid_t>& pids)
        {
            for (auto pid : pids)
                known.emplace (pid, processStartTime (pid));
        }

        ~KillLeftovers()
        {
            std::set<pid_t> leftovers = descendantsOf (getpid());
            for (const auto& [pid, started] : known)
                if (started.isNotEmpty() && processStartTime (pid) == started)
                    leftovers.insert (pid);
            for (auto pid : leftovers)
                kill (pid, SIGKILL);
            for (auto pid : leftovers)
                waitpid (pid, nullptr, 0); // our own children; others fail with ECHILD at once
        }
    };

    KillLeftovers killLeftovers;
    const IgnoreSigpipe ignoreSigpipe;

    std::set<pid_t> tree;
    {
        HostedPage page (plainPage(), Evaluator::asConnected);
        OPEN_PAGE (page)
        CHECK (page.describe ("1 + 1") == "2");

        const auto child = webKitChild();
        REQUIRE (child != 0);
        tree = descendantsOf (getpid());
        killLeftovers.remember (tree);
        REQUIRE (tree.count (child) == 1);

        // The child dies without a goodbye, as when it crashes or a CI job is cancelled.
        REQUIRE (kill (child, SIGKILL) == 0);
    } // the page is torn down here; JUCE must not hang on the signalled child

    std::set<pid_t> left;
    pumpUntil ([&]
    {
        left.clear();
        for (auto pid : tree)
            if (processExists (pid))
                left.insert (pid);
        return left.empty();
    }, 15000);

    juce::StringArray names;
    for (auto pid : left)
        names.add (juce::String (pid) + " " + juce::File ("/proc/" + juce::String (pid) + "/cmdline").loadFileAsString().replaceCharacter ('\0', ' '));
    INFO (names.joinIntoString ("; "));
    CHECK (left.empty());
    CHECK (descendantsOf (getpid()).empty());
}
#endif

#endif // WEBVIEW_DRIVER_ENABLED
