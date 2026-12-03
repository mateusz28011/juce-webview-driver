/*
  ==============================================================================

    EvalCompletion.h  (module: juce_webview_driver)

    WebView2's ExecuteScript returns a script's completion value as JSON, so a
    top-level `undefined` arrives as `null`, like a thrown exception or a script
    that does not parse. keepUndefined() wraps such an evaluator so that a script
    made of one expression statement reports `undefined` and `null` apart, while
    the code keeps running as a script of the page:

      - A tagged request is one script: parse-only probes inside a function that
        is never called, then the expression once, as the argument of an arrow
        function at the top level. The code is not inside any helper scope, so it
        reads and writes the page's globals (none of them are shadowed), and no
        eval or Function is involved, so a CSP without 'unsafe-eval' is fine.
      - The engine's parser decides what is wrapped. The probes append nothing
        after the code: `((code))` must parse (one expression), and
        `while (0) code` must parse (so it does not begin a declaration: function,
        class, async function, `let [`). A leading block is the one case these
        positions cannot tell from an object literal, so the leading trivia is
        scanned lexically (whitespace, line and block comments): a script whose
        first token is `{`, or that starts with anything the scan does not know
        (`-`, `<`, non-ASCII), runs as written. If a probe fails, the whole
        request is an early SyntaxError and none of it runs.
      - The arrow maps undefined and null to per-request tags. A bare null means
        the code threw, its value serialises to null, or the script did not
        parse. A parse-only request (the same script inside `if (0) { }`) tells
        these apart: if it parses, the code already ran and the answer is null.
      - A script that is no expression may still be one expression statement
        followed by `;` and trivia (`void 0; // done`). For each of its last few
        semicolons, a parse-only request checks that the original parses as a
        script, that the part before the semicolon passes the probes, and that
        the rest is trivia: `(a.<rest>b)` parses only if the rest holds no token.
        The first cut that passes runs tagged. If none does, the code runs once as
        written, and such a statement script keeps WebView2's `null` for
        `undefined`.
      - Evaluations run one at a time, in the order they arrive, so a script
        whose classification takes several requests is never overtaken by a
        later one. A plain expression takes one request. A request unanswered
        for kEvalDeadlineMs fails its evaluation and the ones queued behind it,
        so a lost WebView2 callback cannot hold the bridge up for good.

    Header-only so the hosted fixture can drive it against WKWebView and
    WebKitGTK as well (tests/Test_HostedWebView.cpp).

  ==============================================================================
*/

#pragma once

#if WEBVIEW_DRIVER_ENABLED

#include "WebViewDriver.h"

#include <deque>
#include <functional>
#include <memory>
#include <utility>

namespace webview_driver::detail
{

/** True if the first token after the leading whitespace and comments may start an
    expression statement as far as a lexical scan can tell: not `{`, and nothing
    the scan does not know (HTML-like comments, non-ASCII whitespace). */
inline bool mayStartExpressionStatement (const juce::String& code)
{
    auto p = code.getCharPointer();
    for (;;)
    {
        const auto c = *p;
        if (c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\v' || c == '\f')
        {
            ++p;
        }
        else if (c == '/' && p[1] == '/')
        {
            while (*p != 0 && *p != '\n' && *p != '\r' && *p != 0x2028 && *p != 0x2029)
                ++p;
        }
        else if (c == '/' && p[1] == '*')
        {
            p += 2;
            while (*p != 0 && ! (*p == '*' && p[1] == '/'))
                ++p;
            if (*p == 0)
                return false;
            p += 2;
        }
        else
        {
            return c != 0 && c < 0x80 && c != '{' && c != '-' && c != '<';
        }
    }
}

struct EvalCompletionScripts
{
    juce::String undefinedTag, nullTag, parsedTag;

    juce::String probes (const juce::String& expr) const
    {
        return "(() => { while (0)\n" + expr + "\n; ((\n" + expr + "\n)) });\n";
    }

    /** The probes, then the expression once with its undefined/null tagged. */
    juce::String tagged (const juce::String& expr) const
    {
        return probes (expr)
             + "((v) => v === void 0 ? \"" + undefinedTag + "\" : v === null ? \"" + nullTag + "\" : v)((\n"
             + expr + "\n))";
    }

    /** Parses `script` and runs none of it; completes with parsedTag if it parsed. */
    juce::String parseOnly (const juce::String& script) const
    {
        return "if (0) {\n" + script + "\n} else \"" + parsedTag + "\"";
    }

    /** `code` is `expr;rest`: code parses as a script, expr passes the probes, rest is trivia. */
    juce::String cutProbe (const juce::String& code, const juce::String& expr, const juce::String& rest) const
    {
        return parseOnly ("if (0) {\n" + code + "\n}\n" + probes (expr) + "(a.\n" + rest + "\nb);");
    }
};

/** How long one WebView2 request may go unanswered before its evaluation fails. */
constexpr int kEvalDeadlineMs = 30000;

/** Runs `f` on the message thread after `ms` milliseconds. */
using ScheduleFn = std::function<void (int ms, std::function<void()> f)>;

/** Wraps a WebView2-style evaluator (top-level undefined, a throw and a script that
    does not parse all arrive as a null result) so that an expression script reports
    undefined as var::undefined(). Every code path runs the code at most once, and
    evaluations run one at a time in arrival order. A request still unanswered after
    kEvalDeadlineMs fails its evaluation and every one queued behind it (those never
    ran); a late answer is ignored and later evaluations run as usual. Call it on the
    message thread. `nonce` makes each request's tags unguessable and `schedule`
    arms the deadline; tests pass their own. */
inline WebViewDriver::EvalFn keepUndefined (WebViewDriver::EvalFn evaluate,
                                            std::function<juce::String()> nonce = [] { return juce::Uuid().toString(); },
                                            ScheduleFn schedule = [] (int ms, std::function<void()> f)
                                            { juce::Timer::callAfterDelay (ms, std::move (f)); })
{
    using Callback = WebViewDriver::EvalCallback;

    struct Evaluation
    {
        juce::String code;
        Callback done;
        EvalCompletionScripts s;
        juce::Array<int> cuts; // semicolon positions still to try, last first
        int request = 0;       // the request in flight; earlier answers and deadlines are stale
        bool settled = false;  // done has been called
    };

    struct Serial
    {
        WebViewDriver::EvalFn run;
        ScheduleFn schedule;
        std::deque<std::shared_ptr<Evaluation>> queue;
        bool busy = false;
    };

    // Callbacks hold the queue weakly: once the evaluator is dropped (the bridge
    // stopped), an evaluation in flight sends nothing more.
    struct Steps
    {
        using Q = std::shared_ptr<Serial>;
        using E = std::shared_ptr<Evaluation>;
        using Handler = std::function<void (const Q&, bool, juce::var, juce::String)>;

        static void next (const Q& q)
        {
            if (q->busy || q->queue.empty())
                return;
            q->busy = true;
            auto e = q->queue.front();
            q->queue.pop_front();

            if (mayStartExpressionStatement (e->code))
                tryExpression (q, e, e->code, false);
            else
                runAsWritten (q, e);
        }

        static void settle (const E& e, bool ok, juce::var value, juce::String error)
        {
            e->settled = true;
            e->done (ok, std::move (value), std::move (error));
        }

        static void finish (const Q& q, const E& e, bool ok, juce::var value, juce::String error)
        {
            settle (e, ok, std::move (value), std::move (error));
            q->busy = false;
            next (q);
        }

        // The request in flight never answered: fail it and everything behind it.
        static void expire (const Q& q, const E& e)
        {
            auto behind = std::move (q->queue);
            q->queue.clear();
            settle (e, false, juce::var(), "WebView2 did not complete the evaluation within "
                                               + juce::String (kEvalDeadlineMs / 1000) + " s");
            for (auto& b : behind)
                settle (b, false, juce::var(), "not run: an earlier WebView2 evaluation did not complete");
            q->busy = false;
            next (q);
        }

        // Sends one request of `e` and hands its answer to `onAnswer`, unless the
        // evaluation has settled (its deadline passed) by then.
        static void send (const Q& q, const E& e, const juce::String& script, Handler onAnswer)
        {
            const auto request = ++e->request;
            std::weak_ptr<Serial> weak = q;

            q->schedule (kEvalDeadlineMs, [weak, e, request]
            {
                auto qq = weak.lock();
                if (qq != nullptr && ! e->settled && e->request == request)
                    expire (qq, e);
            });

            q->run (script, [weak, e, request, handle = std::move (onAnswer)] (bool ok, juce::var value, juce::String error)
            {
                auto qq = weak.lock();
                if (qq != nullptr && ! e->settled && e->request == request)
                    handle (qq, ok, std::move (value), std::move (error));
            });
        }

        static void runAsWritten (const Q& q, const E& e)
        {
            send (q, e, e->code, [e] (const Q& qq, bool ok, juce::var value, juce::String error)
            {
                finish (qq, e, ok, std::move (value), std::move (error));
            });
        }

        // `parsed`: a parse-only request has already accepted this expression.
        static void tryExpression (const Q& q, const E& e, const juce::String& expr, bool parsed)
        {
            send (q, e, e->s.tagged (expr), [e, expr, parsed] (const Q& qq, bool ok, juce::var result, juce::String error)
            {
                if (ok && result.isString())
                {
                    if (result.toString() == e->s.undefinedTag) return finish (qq, e, true, juce::var::undefined(), {});
                    if (result.toString() == e->s.nullTag)      return finish (qq, e, true, juce::var(), {});
                }
                if (ok && ! result.isVoid() && ! result.isUndefined())
                    return finish (qq, e, true, result, {});

                if (parsed) // the code ran: its value serialises to null, or it threw
                    return ok ? finish (qq, e, true, juce::var(), {}) : finish (qq, e, false, juce::var(), error);

                send (qq, e, e->s.parseOnly (e->s.tagged (expr)), [e, ok, error] (const Q& q2, bool probeOk, juce::var p, juce::String probeError)
                {
                    if (probeOk && p.isString() && p.toString() == e->s.parsedTag)
                        return ok ? finish (q2, e, true, juce::var(), {}) : finish (q2, e, false, juce::var(), error);
                    if (! probeOk)
                        return finish (q2, e, false, juce::var(), probeError);

                    // Nothing ran. Try the last few semicolons as the statement's end.
                    // One forward pass: String::operator[] walks UTF-8 from the start.
                    int i = 0;
                    for (auto c = e->code.getCharPointer(); ! c.isEmpty(); ++c, ++i)
                        if (*c == ';')
                        {
                            e->cuts.insert (0, i);
                            if (e->cuts.size() > 4)
                                e->cuts.removeLast();
                        }
                    tryCut (q2, e);
                });
            });
        }

        static void tryCut (const Q& q, const E& e)
        {
            if (e->cuts.isEmpty())
                return runAsWritten (q, e);

            const auto at   = e->cuts.removeAndReturn (0);
            const auto expr = e->code.substring (0, at);
            const auto rest = e->code.substring (at + 1);

            send (q, e, e->s.cutProbe (e->code, expr, rest), [e, expr] (const Q& qq, bool ok, juce::var p, juce::String error)
            {
                if (! ok)
                    return finish (qq, e, false, juce::var(), error);
                if (p.isString() && p.toString() == e->s.parsedTag)
                    return tryExpression (qq, e, expr, true);
                tryCut (qq, e);
            });
        }
    };

    auto serial = std::make_shared<Serial>();
    serial->run      = std::move (evaluate);
    serial->schedule = std::move (schedule);

    return [serial, makeNonce = std::move (nonce)] (const juce::String& code, Callback done)
    {
        auto e  = std::make_shared<Evaluation>();
        e->code = code;
        e->done = std::move (done);

        const auto n = makeNonce();
        e->s.undefinedTag = n + ":u";
        e->s.nullTag      = n + ":n";
        e->s.parsedTag    = n + ":p";

        serial->queue.push_back (std::move (e));
        Steps::next (serial);
    };
}

} // namespace webview_driver::detail

#endif // WEBVIEW_DRIVER_ENABLED
