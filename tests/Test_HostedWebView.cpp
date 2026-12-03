/*
  ==============================================================================
    Test_HostedWebView.cpp  (module: juce_webview_driver — hosted WebView fixture)

    Drives a real juce::WebBrowserComponent (WKWebView on macOS, WebView2 on
    Windows, WebKitGTK on Linux) with the driver attached the way a host attaches
    it (withCapture + connect), over the real loopback protocol. The pages come
    from the component's resource provider; the tests wait for its
    pageFinishedLoading callback.

    The window is click-through, takes no keyboard focus, has no taskbar entry and
    sits beyond every display; it is never brought to the front or activated, so a
    run on a developer machine shows nothing and steals no focus. A run whose
    window lands on a display fails before loading anything.

    The `[webview2_serialisation]` cases run keepUndefined over an evaluator that
    reports undefined, a throw and a SyntaxError as null, the way WebView2's
    ExecuteScript does. On Windows that is the driver's own evaluator; elsewhere
    the test builds one from the WebView's, so each engine's parser checks the
    same scripts.
  ==============================================================================
*/

#include <juce_webview_driver/juce_webview_driver.h>

#if WEBVIEW_DRIVER_ENABLED

#include <juce_webview_driver/detail/EvalCompletion.h>

#include <catch2/catch_test_macros.hpp>

#include <cmath>
#include <cstring>
#include <map>
#include <memory>
#include <optional>

using webview_driver::WebViewDriver;

namespace
{
using Files = std::map<juce::String, juce::String>; // resource path -> content

void pump (int ms) { juce::MessageManager::getInstance()->runDispatchLoopUntil (ms); }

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

enum class Evaluator { asConnected, webView2Style };

class HostedPage
{
public:
    HostedPage (Files filesIn, Evaluator evaluator)
        : files (std::move (filesIn)),
          bridge (std::make_shared<WebViewDriver>()),
          browser (webview_driver::withCapture (options(), bridge))
    {
        holder.addAndMakeVisible (browser);
        holder.setSize (480, 320);
        browser.setBounds (holder.getLocalBounds());
        holder.setWantsKeyboardFocus (false);
        browser.setWantsKeyboardFocus (false);

        const auto& displays = juce::Desktop::getInstance().getDisplays();
        if (displays.displays.isEmpty())
            return;

        const auto screens = displays.getTotalBounds (false);
        holder.setTopLeftPosition (screens.getRight() + 2000, screens.getBottom() + 2000);
        holder.addToDesktop (juce::ComponentPeer::windowIsTemporary
                             | juce::ComponentPeer::windowIgnoresKeyPresses
                             | juce::ComponentPeer::windowIgnoresMouseClicks);
        holder.setVisible (true);

        if (auto* peer = holder.getPeer(); peer == nullptr || displays.getRectangleList (false).intersectsRectangle (peer->getBounds()))
        {
            holder.setVisible (false);
            placementProblem = "the fixture window landed on a display";
            return;
        }

        webview_driver::connect (*bridge, browser, holder);
        if (evaluator == Evaluator::webView2Style)
        {
           #if JUCE_WINDOWS
            // connect() already wraps WebView2's own evaluator.
           #else
            bridge->setEvalFunction (webview_driver::detail::keepUndefined (webView2StyleEvaluator (browser)));
           #endif
        }

        discovery = juce::File::getSpecialLocation (juce::File::tempDirectory)
                        .getChildFile ("wvd_hosted_" + juce::String (juce::Random::getSystemRandom().nextInt (1 << 30)) + ".json");
        port = bridge->start (19400 + juce::Random::getSystemRandom().nextInt (400), discovery);

        browser.goToURL (juce::WebBrowserComponent::getResourceProviderRoot());
    }

    ~HostedPage()
    {
        bridge->stop();
        holder.removeFromDesktop();
        discovery.deleteFile();
    }

    /** Empty when the page is loaded and the client is authenticated; else why not. */
    juce::String open()
    {
        if (placementProblem.isNotEmpty()) return placementProblem;
        if (port == 0)                     return "the bridge did not start";

        const auto deadline = juce::Time::getMillisecondCounter() + 30000;
        while (browser.loads == 0 && juce::Time::getMillisecondCounter() < deadline)
            pump (20);
        if (browser.loads == 0)
            return "the page did not finish loading within 30 s";

        if (! socket.connect ("127.0.0.1", port, 2000))
            return "could not connect to the bridge";

        const auto token = juce::JSON::parse (discovery.loadFileAsString()).getProperty ("token", {}).toString();
        auto auth = request ("auth", { { "token", token } });
        if (! (bool) auth.getProperty ("ok", false))
            return "auth failed: " + juce::JSON::toString (auth, true);

        // pageFinishedLoading can precede the document's own scripts on some backends.
        while (juce::Time::getMillisecondCounter() < deadline)
        {
            if (eval ("document.readyState === 'complete' && window.fixtureReady === true").getProperty ("result", {}) == juce::var (true))
                return {};
            pump (20);
        }
        return "the page's script did not run";
    }

    juce::var request (const juce::String& op, std::initializer_list<std::pair<juce::String, juce::var>> fields, int timeoutMs = 20000)
    {
        juce::DynamicObject::Ptr msg (new juce::DynamicObject());
        const int id = ++lastId;
        msg->setProperty ("id", id);
        msg->setProperty ("op", op);
        for (const auto& [k, v] : fields)
            msg->setProperty (k, v);

        const auto line = juce::JSON::toString (juce::var (msg.get()), true) + "\n";
        if (socket.write (line.toRawUTF8(), (int) line.getNumBytesAsUTF8()) < 0)
            return {};

        const auto deadline = juce::Time::getMillisecondCounter() + (juce::uint32) timeoutMs;
        while (juce::Time::getMillisecondCounter() < deadline)
        {
            for (int nl; (nl = pending.indexOfChar ('\n')) >= 0;)
            {
                const auto frame = pending.substring (0, nl);
                pending = pending.substring (nl + 1);
                const auto parsed = juce::JSON::parse (frame);
                if ((int) parsed.getProperty ("id", -1) == id)
                    return parsed;
                received.add (frame); // sink frames and anything else
            }

            pump (2);
            if (socket.waitUntilReady (true, 2) > 0)
            {
                char buf[16384];
                const int n = socket.read (buf, sizeof (buf), false);
                if (n <= 0) return {};
                pending += juce::String::fromUTF8 (buf, n);
            }
        }
        return {};
    }

    juce::var eval (const juce::String& code) { return request ("eval", { { "code", code } }); }

    /** "undefined", the result as compact JSON, or "error: <message>". */
    juce::String describe (const juce::String& code)
    {
        const auto r = eval (code);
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

    juce::StringArray received;

private:
    juce::WebBrowserComponent::Options options()
    {
        auto o = juce::WebBrowserComponent::Options{}
                     .withNativeIntegrationEnabled()
                     .withKeepPageLoadedWhenBrowserIsHidden()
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
                 .withUserDataFolder (juce::File::getSpecialLocation (juce::File::tempDirectory).getChildFile ("wvd_hosted_webview2")));
       #endif
        return o;
    }

    juce::Component holder;
    Files files;
    std::shared_ptr<WebViewDriver> bridge;
    FixtureBrowser browser;
    juce::File discovery;
    juce::StreamingSocket socket;
    juce::String pending, placementProblem;
    int port = 0, lastId = 0;
};

// Globals named like anything a wrapper might use, plus a side-effect counter.
const juce::String pageGlobals = "var v = 10, json = 'page json', calls = 0, nonce = 'page nonce', probe = 'page probe';\n"
                                 "window.fixtureReady = true;\n";

Files plainPage()
{
    return { { "/index.html", "<!doctype html><html><head><meta charset=\"utf-8\"><title>wvd fixture</title>"
                              "<script>" + pageGlobals + "</script></head>"
                              "<body><button id=\"b\" onclick=\"this.dataset.clicked = 'yes'\">b</button></body></html>" } };
}

// script-src 'self' without 'unsafe-eval' (and without 'unsafe-inline'): the
// page's own script comes from a file.
Files cspPage()
{
    return { { "/index.html", "<!doctype html><html><head><meta charset=\"utf-8\">"
                              "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'self'; script-src 'self'\">"
                              "<title>wvd csp fixture</title><script>window.inlineRan = true;</script>"
                              "<script src=\"page.js\"></script></head><body></body></html>" },
             { "/page.js", "try { eval('1'); window.pageEval = 'allowed'; } catch (e) { window.pageEval = 'blocked'; }\n" + pageGlobals } };
}

#define OPEN_OR_SKIP(page)                                                     \
    if (juce::Desktop::getInstance().getDisplays().displays.isEmpty())        \
        SKIP ("no display to host a WebView (Linux: run under xvfb-run)");    \
    {                                                                          \
        const auto problem = (page).open();                                    \
        INFO (problem);                                                        \
        REQUIRE (problem.isEmpty());                                           \
    }                                                                          \
    if (! webViewIsReal (page))                                                \
        SKIP ("WebView2 runtime unavailable: JUCE fell back to another backend");

bool webViewIsReal (HostedPage& page)
{
   #if JUCE_WINDOWS
    return page.describe ("navigator.userAgent").contains ("Edg/");
   #else
    juce::ignoreUnused (page);
    return true;
   #endif
}
} // namespace

//==============================================================================
TEST_CASE ("A hosted WebView answers eval, bounds, eval_big and sink through the driver's real callbacks",
           "[hosted]")
{
    HostedPage page (plainPage(), Evaluator::asConnected);
    OPEN_OR_SKIP (page)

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
    page.describe ("1"); // a round trip, so the sink frame has arrived
    CHECK (page.received.joinIntoString ("\n").contains ("wvd sink probe"));
}

TEST_CASE ("A hosted WebView keeps undefined and null apart, and runs each script once",
           "[hosted][webview2_serialisation]")
{
    HostedPage page (plainPage(), Evaluator::webView2Style);
    OPEN_OR_SKIP (page)

    CHECK (page.describe ("void 0") == "undefined");
    CHECK (page.describe ("void 0;") == "undefined");
    CHECK (page.describe ("(() => {})()") == "undefined");
    CHECK (page.describe ("null") == "null");
    CHECK (page.describe ("null;  ") == "null");
    CHECK (page.describe ("typeof undefined") == "\"undefined\"");

    // Globals named like the wrapper's parameter or anything else are the page's.
    CHECK (page.describe ("v + 1") == "11");
    CHECK (page.describe ("json") == "\"page json\"");
    CHECK (page.describe ("nonce + ', ' + probe") == "\"page nonce, page probe\"");
    CHECK (page.describe ("v = 20") == "20");
    CHECK (page.describe ("v") == "20");

    // Side effects happen exactly once, whichever path the script takes.
    CHECK (page.describe ("++calls") == "1");
    CHECK (page.describe ("++calls;") == "2");
    CHECK (page.describe ("calls += 1, void 0") == "undefined");
    CHECK (page.describe ("calls") == "3");
    CHECK (page.describe ("calls += 1; void 0") == "null");   // a statement script: WebView2's limit
    CHECK (page.describe ("calls") == "4");
    page.describe ("++calls, missingFunction()");               // throws after the increment
    CHECK (page.describe ("calls") == "5");
    page.describe ("++calls, NaN");                             // a value that serialises to null
    CHECK (page.describe ("calls") == "6");

    // An envelope-style replay trap: objects that serialise to null.
    CHECK (page.describe ("Object.prototype.toJSON = function () { return null; }, 0") == "0");
    page.describe ("++calls, {}");
    CHECK (page.describe ("delete Object.prototype.toJSON") == "true");
    CHECK (page.describe ("calls") == "7");

    // Declarations stay declarations of the page (a statement script runs as written).
    CHECK (page.describe ("var declaredVar = 1; void 0") == "null");
    CHECK (page.describe ("declaredVar") == "1");
    CHECK (page.describe ("function declaredFn() { return 7 }") == "null");
    CHECK (page.describe ("declaredFn()") == "7");
    CHECK (page.describe ("async/*comment*/ function declaredAsync() {}") == "null");
    CHECK (page.describe ("typeof declaredAsync") == "\"function\"");
    CHECK (page.describe ("class DeclaredClass {}") == "null");
    CHECK (page.describe ("typeof DeclaredClass") == "\"function\"");
    CHECK (page.describe ("let [destructured] = [5]") == "null");
    CHECK (page.describe ("destructured") == "5");

    // A block is a block, not an object literal; ASI keeps statements apart.
    CHECK (page.describe ("{} + 1") == "1");
    CHECK (page.describe ("{ label: 3 }") == "3");
    CHECK (page.describe ("declaredVar = 2\ndeclaredVar + 1") == "3");
    CHECK (page.describe ("// a leading comment\nvoid 0") == "undefined");
    CHECK (page.describe ("void 0 // a trailing comment;") == "undefined");
}

TEST_CASE ("A hosted WebView under a CSP without 'unsafe-eval' evaluates and keeps undefined apart",
           "[hosted][webview2_serialisation][csp]")
{
    for (auto evaluator : { Evaluator::asConnected, Evaluator::webView2Style })
    {
        HostedPage page (cspPage(), evaluator);
        OPEN_OR_SKIP (page)

        // The policy is in force: the page's own script may not eval, and an inline
        // script does not run. (Code run by the host itself is not bound by it.)
        CHECK (page.describe ("pageEval") == "\"blocked\"");
        CHECK (page.describe ("typeof inlineRan") == "\"undefined\"");

        CHECK (page.describe ("void 0") == "undefined");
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
    }
}

#endif // WEBVIEW_DRIVER_ENABLED
