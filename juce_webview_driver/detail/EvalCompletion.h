/*
  ==============================================================================

    EvalCompletion.h  (module: juce_webview_driver)

    WebView2's ExecuteScript returns a script's completion value as JSON, so a
    top-level `undefined` arrives as `null`, like a thrown exception or a script
    that does not parse. keepUndefined() wraps such an evaluator so that a script
    made of one expression statement reports `undefined` and `null` apart, while
    the code keeps running as a script of the page:

      - The first request is one script: three parse-only probes inside a function
        that is never called, then the code once, as the argument of an arrow
        function at the top level. The code is not inside any helper scope, so it
        reads and writes the page's globals (none of them are shadowed), and no
        eval or Function is involved, so a CSP without 'unsafe-eval' is fine.
      - The engine's own parser decides which scripts are wrapped, never their
        leading tokens. The probes accept a script that is one expression
        statement: it parses as an expression, `((code))`; it does not begin a
        declaration (`while (0) code * 0` rejects function, class, async function
        and `let [`); and it does not begin with a block (`() => code * 0` rejects
        an arrow's block body). Any other script makes the whole request an early
        SyntaxError, so none of it runs.
      - The arrow maps undefined and null to per-request tags. A bare null therefore
        means the code threw, its value serialises to null, or the script did not
        parse. A second request, the same script inside `if (0) { }`, parses the
        same and runs nothing: if it parses, the code already ran and the answer
        is null; only if it does not parse did nothing run, and the code then runs
        once as written. Such a statement script keeps WebView2's `null` for
        `undefined`.

    One trailing semicolon is left out of the expression copies (`void 0;`): the
    last character of a valid script, when it is a semicolon, ends its last
    statement or sits in a trailing line comment, and neither changes what one
    expression statement means.

    Header-only so the hosted fixture can drive it against WKWebView and
    WebKitGTK as well (tests/Test_HostedWebView.cpp).

  ==============================================================================
*/

#pragma once

#if WEBVIEW_DRIVER_ENABLED

#include "WebViewDriver.h"

#include <functional>
#include <utility>

namespace webview_driver::detail
{

struct EvalCompletionScripts
{
    juce::String tagged;     // the probes, then the code once with its undefined/null tagged
    juce::String parseOnly;  // `tagged` inside `if (0) { }`: parses the same, runs nothing
    juce::String undefinedTag, nullTag, parsedTag;
};

inline EvalCompletionScripts makeEvalCompletionScripts (const juce::String& code, const juce::String& nonce)
{
    auto expr = code.trimEnd();
    if (expr.endsWithChar (';'))
        expr = expr.dropLastCharacters (1);

    EvalCompletionScripts s;
    s.undefinedTag = nonce + ":u";
    s.nullTag      = nonce + ":n";
    s.parsedTag    = nonce + ":p";

    s.tagged = "(() => { while (0)\n" + expr + "\n* 0; (() =>\n" + expr + "\n* 0); ((\n" + expr + "\n)) });\n"
               "((v) => v === void 0 ? \"" + s.undefinedTag + "\" : v === null ? \"" + s.nullTag + "\" : v)((\n"
             + expr + "\n))";
    s.parseOnly = "if (0) {\n" + s.tagged + "\n} else \"" + s.parsedTag + "\"";
    return s;
}

/** Wraps a WebView2-style evaluator (top-level undefined, a throw and a script that
    does not parse all arrive as a null result) so that an expression script reports
    undefined as var::undefined(). Every code path runs the code at most once.
    `nonce` makes each request's tags unguessable; tests pass a fixed one. */
inline WebViewDriver::EvalFn keepUndefined (WebViewDriver::EvalFn evaluate,
                                            std::function<juce::String()> nonce = [] { return juce::Uuid().toString(); })
{
    return [run = std::move (evaluate), makeNonce = std::move (nonce)] (const juce::String& code, WebViewDriver::EvalCallback done)
    {
        const auto s = makeEvalCompletionScripts (code, makeNonce());

        run (s.tagged, [run, code, s, done] (bool ok, juce::var result, juce::String error)
        {
            if (ok && result.isString())
            {
                if (result.toString() == s.undefinedTag) return done (true, juce::var::undefined(), {});
                if (result.toString() == s.nullTag)      return done (true, juce::var(), {});
            }

            if (ok && ! result.isVoid() && ! result.isUndefined())
                return done (true, result, {});

            // A null result or a failed request: did the script parse (so the code ran)?
            run (s.parseOnly, [run, code, s, done, ok, error] (bool probeOk, juce::var parsed, juce::String probeError)
            {
                if (probeOk && parsed.isString() && parsed.toString() == s.parsedTag)
                    return ok ? done (true, juce::var(), {}) : done (false, juce::var(), error);

                if (! probeOk)
                    return done (false, juce::var(), probeError);

                run (code, done); // not an expression statement: nothing has run yet
            });
        });
    };
}

} // namespace webview_driver::detail

#endif // WEBVIEW_DRIVER_ENABLED
