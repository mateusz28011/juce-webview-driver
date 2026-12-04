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
        scanned lexically (ECMAScript whitespace and line terminators, line and
        block comments): a script whose first token is `{`, or that starts with
        anything the scan does not know (an HTML-like comment `-->` or `<!--`,
        non-ASCII other than whitespace), runs as written. If a probe fails, the
        whole request is an early SyntaxError and none of it runs.
      - The arrow maps undefined and null to per-request tags. A bare null means
        the code threw, its value serialises to null, or the script did not
        parse. A parse-only request (the same script inside `if (0) { }`) tells
        these apart: if it parses, the code already ran and the answer is null.
      - A script that is no expression may still be one expression statement
        followed by `;` and trivia (`void 0; // done;`). A forward lexical pass
        that reads comments (Annex B's HTML-like ones included), strings,
        template literals and regular expressions names the last `;` token that
        only trivia follows; after it come the other semicolons that a backward
        pass finds followed only by trivia, first to last, in case the lexer read
        a `/` the wrong way: at most kMaxTerminators, the cuts commit afd313f
        tried. Then at most kMoreTerminators more: the terminator of a lexer that
        also reads where statements start (after a control-flow header, a block,
        a label), and the last and first semicolon that only trivia follows when
        a block comment across lines counts as a line break. For each cut, a
        parse-only request checks that the original parses as a script, that the
        part before the semicolon passes the probes, that the rest is trivia
        (`(a.<rest>b)` parses only if the rest holds no token), and that the part
        before it ends outside any comment or literal: it must parse with `))`
        right after it on its last line, as the last check of the request, so the `;`
        is a token of the original and what runs is the original minus only its
        trailing trivia. The first cut that passes runs tagged. If none does, the
        code runs once as written, and such a statement script keeps WebView2's
        `null` for `undefined`.
      - Evaluations that recover `undefined` run one at a time, in the order
        they arrive, so a script whose classification takes several requests is
        never overtaken by a later one. A plain expression takes one request. A
        request unanswered for kEvalDeadlineMs fails its evaluation and the ones
        queued behind it, so a lost WebView2 callback cannot hold the bridge up
        for good.
      - An evaluation that runs as written (a request without keepUndefined,
        every eval_big request) goes to WebView2 the moment it arrives, as
        before keepUndefined existed: it waits for nothing and has no deadline.
        WebView2 runs scripts in the order they are submitted, so such scripts
        run in arrival order among themselves; one may run before an earlier
        recovering evaluation that is still queued or between two of its
        requests (that evaluation's script itself runs in its last request).

    Header-only so the hosted fixture can drive it against WKWebView and
    WebKitGTK as well (tests/Test_HostedWebView.cpp).

  ==============================================================================
*/

#pragma once

#if WEBVIEW_DRIVER_ENABLED

#include "WebViewDriver.h"

#include <algorithm>
#include <atomic>
#include <cstdint>
#include <deque>
#include <functional>
#include <memory>
#include <mutex>
#include <utility>
#include <vector>

namespace webview_driver::detail
{

inline bool isLineTerminator (juce::juce_wchar c)
{
    return c == '\n' || c == '\r' || c == 0x2028 || c == 0x2029;
}

/** ECMAScript WhiteSpace (TAB, VT, FF, ZWNBSP and every Zs space) or LineTerminator. */
inline bool isWhiteSpaceOrLineTerminator (juce::juce_wchar c)
{
    switch (c)
    {
        case 0x09: case 0x0b: case 0x0c: case 0x20: case 0xa0: case 0x1680:
        case 0x202f: case 0x205f: case 0x3000: case 0xfeff:
            return true;
        default:
            return (c >= 0x2000 && c <= 0x200a) || isLineTerminator (c);
    }
}

/** True if the first token after the leading whitespace and comments may start an
    expression statement as far as a lexical scan can tell: not `{`, and nothing
    the scan does not know (HTML-like comments, other non-ASCII). */
inline bool mayStartExpressionStatement (const juce::String& code)
{
    auto p = code.getCharPointer();
    for (;;)
    {
        const auto c = *p;
        if (isWhiteSpaceOrLineTerminator (c))
        {
            ++p;
        }
        else if (c == '/' && p[1] == '/')
        {
            while (*p != 0 && ! isLineTerminator (*p))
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
            // `-->` at a line start and `<!--` anywhere open a comment (Annex B).
            return c != 0 && c < 0x80 && c != '{' && c != '<' && ! (c == '-' && p[1] == '-' && p[2] == '>');
        }
    }
}

/** At most this many candidate terminators are tried for one statement script. */
constexpr int kMaxTerminators = 4;

inline std::vector<juce::juce_wchar> scriptChars (const juce::String& code)
{
    std::vector<juce::juce_wchar> c;
    for (auto p = code.getCharPointer(); ! p.isEmpty();)
        c.push_back (p.getAndAdvance());
    return c;
}

/** Identifier and number characters, escapes and non-ASCII letters included. */
inline bool isWordChar (juce::juce_wchar ch)
{
    return ch == '$' || ch == '_' || ch == '\\'
        || (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9')
        || (ch >= 0x80 && ! isWhiteSpaceOrLineTerminator (ch));
}

/** The index of the last `;` token that only whitespace and comments follow, or -1.
    One forward pass that reads comments (Annex B's `<!--` anywhere and `-->` at a
    line start included), strings, template literals with their substitutions and
    regular expressions, so a semicolon inside any of them is no candidate. As in
    other tokenisers, the previous token decides whether `/` starts a regular
    expression; the parser checks the result. -1 as well when a literal or comment
    does not end. With `readStatements` false, a `/` after `)`, `}`, try or finally
    always divides, as in commit afd313f. */
inline int lexedTerminator (const std::vector<juce::juce_wchar>& c, bool readStatements = true)
{
    const auto n = (int) c.size();
    const auto at = [&] (int i) -> juce::juce_wchar { return i < n ? c[(size_t) i] : 0; };

    int i = 0, last = -1;
    bool tokenAfterLast = false, regexAllowed = true, lineStart = true, afterDot = false;
    bool startsStatement = true;      // the next token may begin a statement (so `{` opens a block)
    bool wordStartedStatement = false; // the previous token is a word that began a statement (a label before `:`)
    juce::String prevWord;             // the previous token, if it is a word
    std::vector<int> substitutions;   // the `{` still open inside each `${` being read
    std::vector<bool> parens;         // for each open `(`: is it an if/while/for/with header?
    std::vector<bool> braces;         // for each open `{`: is it a block?

    const auto skipLine = [&] { while (i < n && ! isLineTerminator (c[(size_t) i])) ++i; };

    // From just after a backtick or a substitution's `}` to the closing backtick or the next `${`.
    const auto readTemplate = [&]
    {
        while (i < n)
        {
            const auto ch = c[(size_t) i];
            if (ch == '\\')                     { i += 2; }
            else if (ch == '`')                  { ++i; regexAllowed = false; return true; }
            else if (ch == '$' && at (i + 1) == '{') { i += 2; substitutions.push_back (0); regexAllowed = true; return true; }
            else                                 { ++i; }
        }
        return false;
    };

    static const juce::StringArray controlHeaders { "for", "if", "while", "with" };
    static const juce::StringArray keywordsBeforeStatement { "do", "else", "finally", "try" };
    static const juce::StringArray keywordsBeforeExpression { "await", "case", "delete", "do", "else", "extends", "in",
                                                              "instanceof", "new", "of", "return", "throw", "typeof",
                                                              "void", "yield" };

    while (i < n)
    {
        const auto ch = c[(size_t) i], next = at (i + 1);

        if (isLineTerminator (ch))                { lineStart = true; ++i; continue; }
        if (isWhiteSpaceOrLineTerminator (ch))    { ++i; continue; }
        if (ch == '/' && next == '/')             { skipLine(); continue; }
        if (ch == '<' && next == '!' && at (i + 2) == '-' && at (i + 3) == '-') { skipLine(); continue; }
        if (ch == '-' && next == '-' && at (i + 2) == '>' && lineStart)         { skipLine(); continue; }
        if (ch == '/' && next == '*')
        {
            auto j = i + 2;
            for (; j < n && ! (c[(size_t) j] == '*' && at (j + 1) == '/'); ++j)
                if (isLineTerminator (c[(size_t) j]))
                    lineStart = true; // a comment across lines counts as a line break
            if (j >= n)
                return -1;
            i = j + 2;
            continue;
        }

        lineStart = false;
        const auto wasAfterDot = std::exchange (afterDot, false);
        const auto atStatementStart = std::exchange (startsStatement, false);
        const auto labelCandidate = std::exchange (wordStartedStatement, false);
        const auto previousWord = std::exchange (prevWord, juce::String());

        if (ch == ';')
        {
            last = i++;
            tokenAfterLast = false;
            regexAllowed = true;
            startsStatement = true;
            continue;
        }
        tokenAfterLast = true;

        if (ch == '"' || ch == '\'')
        {
            for (++i; i < n && c[(size_t) i] != ch;)
            {
                if (c[(size_t) i] == '\\')
                    i += (at (i + 1) == '\r' && at (i + 2) == '\n') ? 3 : 2;
                else if (c[(size_t) i] == '\n' || c[(size_t) i] == '\r')
                    return -1;
                else
                    ++i;
            }
            if (i++ >= n)
                return -1;
            regexAllowed = false;
        }
        else if (ch == '`')
        {
            ++i;
            if (! readTemplate())
                return -1;
        }
        else if (ch == '}' && ! substitutions.empty() && substitutions.back() == 0)
        {
            substitutions.pop_back();
            ++i;
            if (! readTemplate())
                return -1;
        }
        else if (ch == '/' && regexAllowed)
        {
            bool inClass = false;
            for (++i; i < n && (inClass || c[(size_t) i] != '/');)
            {
                const auto r = c[(size_t) i];
                if (isLineTerminator (r))
                    return -1;
                if (r == '[') inClass = true;
                if (r == ']') inClass = false;
                i += r == '\\' ? 2 : 1;
            }
            if (i++ >= n)
                return -1;
            while (i < n && isWordChar (c[(size_t) i]))
                ++i; // flags
            regexAllowed = false;
        }
        else if ((ch >= '0' && ch <= '9') || (ch == '.' && next >= '0' && next <= '9'))
        {
            for (++i; i < n; ++i)
            {
                const auto d = c[(size_t) i], prev = c[(size_t) i - 1];
                if (! (isWordChar (d) || d == '.' || ((d == '+' || d == '-') && (prev == 'e' || prev == 'E'))))
                    break;
            }
            regexAllowed = false;
        }
        else if (isWordChar (ch))
        {
            const auto start = i;
            while (i < n && isWordChar (c[(size_t) i]))
                ++i;
            const juce::String word (juce::CharPointer_UTF32 (c.data() + start), (size_t) (i - start));
            regexAllowed = ! wasAfterDot && (keywordsBeforeExpression.contains (word)
                                             || (readStatements && keywordsBeforeStatement.contains (word)));
            startsStatement = ! wasAfterDot && keywordsBeforeStatement.contains (word);
            wordStartedStatement = atStatementStart;
            prevWord = wasAfterDot ? juce::String() : word;
        }
        else if ((ch == '+' || ch == '-') && next == ch)
        {
            i += 2;
            regexAllowed = false;
        }
        else if (ch == '(')
        {
            parens.push_back (controlHeaders.contains (previousWord));
            regexAllowed = true;
            ++i;
        }
        else if (ch == ')')
        {
            // After an if/while/for/with header a statement starts, so `/` opens a
            // regular expression; after any other `)` it divides.
            const auto header = ! parens.empty() && parens.back();
            if (! parens.empty()) parens.pop_back();
            startsStatement = header;
            regexAllowed = header && readStatements;
            ++i;
        }
        else if (ch == '{')
        {
            // A block where a statement may start (after `;`, a header, else, do,
            // `=>`, a label or another block's brace), else an object literal.
            if (! substitutions.empty()) ++substitutions.back();
            braces.push_back (atStatementStart);
            regexAllowed = true;
            startsStatement = atStatementStart;
            ++i;
        }
        else if (ch == '}')
        {
            // A statement may follow a block, not an object literal or a function body read as one.
            if (! substitutions.empty()) --substitutions.back();
            const auto block = ! braces.empty() && braces.back();
            if (! braces.empty()) braces.pop_back();
            startsStatement = block;
            regexAllowed = block && readStatements;
            ++i;
        }
        else
        {
            afterDot = ch == '.' && next != '.';
            regexAllowed = ch != ']';
            startsStatement = (ch == ':' && labelCandidate) || (ch == '=' && next == '>');
            if (ch == '=' && next == '>')
                ++i; // `=>`: an arrow body `{` is a block
            i += (ch == '.' && next == '.' && at (i + 2) == '.') ? 3 : 1;
        }
    }

    return last >= 0 && ! tokenAfterLast ? last : -1;
}

/** The character indices of the semicolons that only whitespace and comments
    follow, as far as a scan that knows no literals can tell, first to last. A
    semicolon inside a literal or comment may pass; the parser rejects such a cut.
    One backward pass over every suffix, read from its own start: whether the rest
    is trivia when read from position i, on a line start (where `-->` opens a
    comment) or not. A block comment across lines ends on a line start; with
    `blockCommentsBreakLines` false (as in commit afd313f) no block comment does. */
inline std::vector<int> triviaTerminators (const std::vector<juce::juce_wchar>& c, bool blockCommentsBreakLines = true)
{
    const auto n = (int) c.size();
    const auto at = [&] (int i) -> juce::juce_wchar { return i < n ? c[(size_t) i] : 0; };

    // trivia[s][i]: c[i..] is whitespace and comments only, read with i on a line start (s = 1) or not.
    std::vector<bool> trivia[2] { std::vector<bool> ((size_t) n + 1, false), std::vector<bool> ((size_t) n + 1, false) };
    trivia[0][(size_t) n] = trivia[1][(size_t) n] = true;

    int lineEnd = n;                        // the first line terminator at or after i
    int closeAfter1 = -1, closeAfter2 = -1; // the first `*/` at or after i + 1, i + 2
    std::vector<int> found;                 // last to first

    for (int i = n - 1; i >= 0; --i)
    {
        const auto ch   = c[(size_t) i];
        const auto next = at (i + 1);

        if (isLineTerminator (ch))
            lineEnd = i;

        for (int s = 0; s < 2; ++s)
        {
            bool t = false;
            if (isLineTerminator (ch))
                t = trivia[1][(size_t) i + 1];
            else if (isWhiteSpaceOrLineTerminator (ch))
                t = trivia[s][(size_t) i + 1];
            else if ((ch == '/' && next == '/')
                     || (ch == '<' && next == '!' && at (i + 2) == '-' && at (i + 3) == '-')
                     || (ch == '-' && next == '-' && at (i + 2) == '>' && s == 1))
                t = trivia[1][(size_t) lineEnd];
            else if (ch == '/' && next == '*' && closeAfter2 >= 0)
                t = trivia[blockCommentsBreakLines && (s == 1 || lineEnd < closeAfter2) ? 1 : 0][(size_t) closeAfter2 + 2];
            trivia[s][(size_t) i] = t;
        }

        if (ch == ';' && trivia[0][(size_t) i + 1])
            found.push_back (i);

        closeAfter2 = closeAfter1;
        if (ch == '*' && next == '/')
            closeAfter1 = i;
    }

    return { found.rbegin(), found.rend() };
}

/** At most this many more candidate terminators than commit afd313f tried. */
constexpr int kMoreTerminators = 2;

/** The cuts to try for a statement script. First exactly the ones commit afd313f
    tried, in its order, so no script it ran as an expression runs as written now:
    its lexer's terminator, then the semicolons that only trivia follows (as its
    scan saw it), first to last, at most kMaxTerminators. Then at most
    kMoreTerminators of: the terminator of the lexer that reads statements, and
    the last and first of the semicolons that only trivia follows. */
inline juce::Array<int> terminatorCandidates (const juce::String& code)
{
    const auto c = scriptChars (code);

    juce::Array<int> cuts;
    if (const auto lexed = lexedTerminator (c, false); lexed >= 0)
        cuts.add (lexed);
    for (auto i : triviaTerminators (c, false))
        if (cuts.size() < kMaxTerminators)
            cuts.addIfNotAlreadyThere (i);

    const auto limit = cuts.size() + kMoreTerminators;
    const auto add = [&cuts, limit] (int i) { if (i >= 0 && cuts.size() < limit) cuts.addIfNotAlreadyThere (i); };
    const auto trivia = triviaTerminators (c);
    add (lexedTerminator (c));
    if (! trivia.empty())
    {
        add (trivia.back());
        add (trivia.front());
    }
    return cuts;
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

    /** `code` is `expr;rest`: code parses as a script, expr passes the probes, rest is
        trivia, and expr ends outside any comment or literal, so its `;` is the
        script's own terminator: last in the request, `)) })` on its last line
        must close the arrow, which nothing after it could do if expr swallowed it. */
    juce::String cutProbe (const juce::String& code, const juce::String& expr, const juce::String& rest) const
    {
        return parseOnly ("if (0) {\n" + code + "\n}\n" + probes (expr) + "(a.\n" + rest + "\nb);\n"
                          "(() => { ((\n" + expr + ")) });");
    }
};

/** How long one WebView2 request may go unanswered before its evaluation fails. */
constexpr int kEvalDeadlineMs = 30000;

/** Runs `f` on the message thread after `ms` milliseconds. */
using ScheduleFn = std::function<void (int ms, std::function<void()> f)>;

/** One evaluation queued in a KeepUndefined evaluator. */
struct KeepUndefinedEvaluation
{
    juce::String code;
    WebViewDriver::EvalCallback done;
    EvalCompletionScripts s;
    juce::Array<int> cuts; // candidate terminators still to try, first first
    int request = 0;       // the request in flight; earlier answers and deadlines are stale
    bool settled = false;  // done has been called

    // Answers once, then lets go of the callback (an eval_big job and the
    // result it has read so far) and the script: the deadline timer keeps
    // this object until it fires, up to kEvalDeadlineMs after the answer.
    void settle (bool ok, juce::var value, juce::String error)
    {
        if (settled)
            return;
        settled = true;
        auto callback = std::move (done);
        done = nullptr;
        code = {};
        s    = {};
        cuts.clear();
        callback (ok, std::move (value), std::move (error));
    }
};

/** The queue of a KeepUndefined evaluator. */
struct KeepUndefinedQueue
{
    WebViewDriver::EvalFn run;
    ScheduleFn schedule;
    std::deque<std::shared_ptr<KeepUndefinedEvaluation>> queue;
    std::shared_ptr<KeepUndefinedEvaluation> current; // the evaluation in flight, if any
    // Run as written, unanswered. Owned here, so one whose answer the WebView
    // drops is still failed when the evaluator is replaced. (An eval_big job
    // holds this evaluator only weakly, so the two never own each other.)
    std::vector<std::shared_ptr<KeepUndefinedEvaluation>> direct;
    bool busy = false;
    bool cancelled = false;
    std::atomic<bool> retired { false }; // set by retire(), on any thread
    // Held by retire() and around every check-and-submit to `run`, so that once
    // retire() returns no request reaches the WebView. Recursive: an evaluator
    // may answer inside `run`, and that answer may submit again.
    std::recursive_mutex gate;
    juce::String retiredWhy; // under `gate`

    // Any thread: from now on no answer, deadline or new evaluation dispatches
    // anything; a submission in progress finishes first. The first of them on
    // the message thread (or the cancellation the caller posts) fails what is
    // owed with the first retirement's `why`.
    void retire (const juce::String& why)
    {
        std::lock_guard<std::recursive_mutex> lk (gate);
        if (retired.load())
            return;
        retiredWhy = why;
        retired.store (true);
    }

    juce::String whyRetired()
    {
        std::lock_guard<std::recursive_mutex> lk (gate);
        return retiredWhy;
    }

    // Message thread: false once cancelled or retired (cancelling a retired queue now).
    bool live()
    {
        if (! cancelled && retired.load())
            cancel (whyRetired());
        return ! cancelled;
    }

    // Message thread: submits `script` unless the evaluator is retired or
    // cancelled, atomically with respect to retire(). False if it did not.
    bool submit (const juce::String& script, WebViewDriver::EvalCallback answer, std::function<void()> beforeRun = nullptr)
    {
        {
            std::lock_guard<std::recursive_mutex> lk (gate);
            if (! cancelled && ! retired.load())
            {
                if (beforeRun)
                    beforeRun();
                run (script, std::move (answer));
                return true;
            }
        }
        live(); // fails what is owed, outside the gate
        return false;
    }

    // Fails what is owed and ignores whatever arrives later. The answers go out
    // before this returns; the evaluations are let go of first, so an answer
    // that evaluates again (an eval_big job cleaning up) finds this cancelled.
    void cancel (const juce::String& why)
    {
        if (cancelled)
            return;
        cancelled = true;
        busy = false;
        auto owed = std::move (queue);
        queue.clear();
        if (current != nullptr)
            owed.push_front (std::move (current));
        current = nullptr;
        for (auto& e : direct)
            owed.push_back (std::move (e));
        direct.clear();
        for (auto& e : owed)
            e->settle (false, juce::var(), why);
    }

    // Dropped without cancel(): what it still owes is answered all the same.
    ~KeepUndefinedQueue() { cancel (retired.load() ? whyRetired() : juce::String ("not completed: evaluator replaced")); }
};

// Callbacks hold the queue weakly and check that it is live: once the evaluator
// is retired, cancelled or dropped, a late answer or deadline does nothing.
struct KeepUndefinedSteps
{
    using Q = std::shared_ptr<KeepUndefinedQueue>;
    using E = std::shared_ptr<KeepUndefinedEvaluation>;
    using Handler = std::function<void (const Q&, bool, juce::var, juce::String)>;

    static void next (const Q& q)
    {
        if (q->busy || q->queue.empty())
            return;
        q->busy = true;
        auto e = q->queue.front();
        q->queue.pop_front();
        q->current = e;

        if (mayStartExpressionStatement (e->code))
            tryExpression (q, e, e->code, false);
        else
            runAsWritten (q, e);
    }

    static void finish (const Q& q, const E& e, bool ok, juce::var value, juce::String error)
    {
        q->current = nullptr;
        e->settle (ok, std::move (value), std::move (error));
        q->busy = false;
        next (q);
    }

    // The request in flight never answered: fail it and everything behind it.
    static void expire (const Q& q, const E& e)
    {
        auto behind = std::move (q->queue);
        q->queue.clear();
        q->current = nullptr;
        e->settle (false, juce::var(), "WebView2 did not complete the evaluation within "
                                           + juce::String (kEvalDeadlineMs / 1000) + " s");
        for (auto& b : behind)
            b->settle (false, juce::var(), "not run: an earlier WebView2 evaluation did not complete");
        q->busy = false;
        next (q);
    }

    // Sends one request of `e` and hands its answer to `onAnswer`, unless the
    // evaluation has settled (its deadline passed) by then.
    static void send (const Q& q, const E& e, const juce::String& script, Handler onAnswer)
    {
        const auto request = ++e->request;
        std::weak_ptr<KeepUndefinedQueue> weak = q;

        q->submit (script, [weak, e, request, handle = std::move (onAnswer)] (bool ok, juce::var value, juce::String error)
        {
            auto qq = weak.lock();
            if (qq != nullptr && qq->live() && ! e->settled && e->request == request)
                handle (qq, ok, std::move (value), std::move (error));
        },
        [q, weak, e, request]
        {
            q->schedule (kEvalDeadlineMs, [weak, e, request]
            {
                auto qq = weak.lock();
                if (qq != nullptr && qq->live() && ! e->settled && e->request == request)
                    expire (qq, e);
            });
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

                // Nothing ran. Try the semicolons before trailing trivia as the statement's end.
                e->cuts = terminatorCandidates (e->code);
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

/** The evaluator keepUndefined() returns. Calling it recovers `undefined`, in
    the queue. asWritten() runs a script as written in one request (WebView2's
    `null` for `undefined`), submitted at once with no deadline, as before
    keepUndefined existed. */
struct KeepUndefined
{
    std::shared_ptr<KeepUndefinedQueue> queue;
    std::function<juce::String()> makeNonce;

    void operator() (const juce::String& code, WebViewDriver::EvalCallback done) const { enqueue (code, std::move (done)); }
    void asWritten (const juce::String& code, WebViewDriver::EvalCallback done) const
    {
        if (refused (done))
            return;

        auto e  = std::make_shared<KeepUndefinedEvaluation>();
        e->done = std::move (done);
        queue->direct.push_back (e);

        std::weak_ptr<KeepUndefinedQueue> weak = queue;
        // Retired since refused(): submit() fails it (it is in `direct`) instead.
        queue->submit (code, [weak, e] (bool ok, juce::var value, juce::String error)
        {
            auto q = weak.lock();
            if (q == nullptr || ! q->live() || e->settled)
                return;
            auto& pending = q->direct;
            pending.erase (std::remove (pending.begin(), pending.end(), e), pending.end());
            e->settle (ok, std::move (value), std::move (error));
        });
    }

    /** Fails the evaluation in flight and every queued one with `why`, at once, and
        makes later answers, deadlines and evaluations do nothing but fail. Call it on
        the message thread. */
    void cancel (const juce::String& why) const { queue->cancel (why); }

    /** Callable on any thread: once it returns, answers, deadlines and new
        evaluations dispatch nothing and no request reaches the WebView (a
        submission in progress finishes first); the first of them on the message
        thread, or a cancel(), fails what is still owed with the first `why`. */
    void retire (const juce::String& why) const { queue->retire (why); }

private:
    bool refused (WebViewDriver::EvalCallback& done) const
    {
        if (queue->live())
            return false;
        if (done)
            done (false, juce::var(), "not run: evaluator replaced");
        return true;
    }

    void enqueue (const juce::String& code, WebViewDriver::EvalCallback done) const
    {
        if (refused (done))
            return;

        auto e  = std::make_shared<KeepUndefinedEvaluation>();
        e->code = code;
        e->done = std::move (done);

        const auto n = makeNonce();
        e->s.undefinedTag = n + ":u";
        e->s.nullTag      = n + ":n";
        e->s.parsedTag    = n + ":p";

        queue->queue.push_back (std::move (e));
        KeepUndefinedSteps::next (queue);
    }
};

inline void registerRetiredEvaluatorsDrain(); // below, with what it registers

/** Wraps a WebView2-style evaluator (top-level undefined, a throw and a script that
    does not parse all arrive as a null result) so that an expression script reports
    undefined as var::undefined(). Every code path runs the code at most once, and
    these evaluations run one at a time in arrival order. A request still unanswered
    after kEvalDeadlineMs fails its evaluation and every one queued behind it (those
    never ran); a late answer is ignored and later evaluations run as usual. The
    returned EvalFn holds a KeepUndefined (std::function::target): the bridge runs a
    request that did not ask for `undefined` through its asWritten(), which submits
    it at once with no deadline. When the evaluator is replaced or the bridge stops,
    the bridge retires it on its own thread (late answers dispatch nothing from then
    on) and cancels it on the message thread. Dropping it without cancel() fails
    what it still owes. Call it on the message thread: it also registers, there,
    what releases retired evaluators at JUCE's shutdown (RetiredEvaluatorsDrain).
    `nonce` makes each request's tags unguessable and `schedule` arms the
    deadline; tests pass their own. */
inline WebViewDriver::EvalFn keepUndefined (WebViewDriver::EvalFn evaluate,
                                            std::function<juce::String()> nonce = [] { return juce::Uuid().toString(); },
                                            ScheduleFn schedule = [] (int ms, std::function<void()> f)
                                            { juce::Timer::callAfterDelay (ms, std::move (f)); })
{
    registerRetiredEvaluatorsDrain();
    auto q      = std::make_shared<KeepUndefinedQueue>();
    q->run      = std::move (evaluate);
    q->schedule = std::move (schedule);
    return KeepUndefined { std::move (q), std::move (nonce) };
}

/** Posts `f` to the message thread; false if JUCE refused (then `f` is gone). */
using PostFn = std::function<bool (std::function<void()> f)>;

inline bool postToMessageThread (std::function<void()> f)
{
    return juce::MessageManager::callAsync (std::move (f));
}

struct RetiredEvaluatorsDrain;

/** Retired evaluators waiting for the message thread, which settles what they
    owe and destroys them (releaseRetiredEvaluators): a release it runs, the next
    retirement there, or JUCE's own shutdown (the RetiredEvaluatorsDrain that
    keepUndefined() registered, deleted on the message thread before the leak
    detector runs). Once JUCE has shut down there is no MessageManager and so
    no WebView: a retirement then releases at once, on its own thread, and what
    a lost post left held is released when the binary unloads
    (RetiredEvaluatorsAtUnload). Never destroyed, so neither the drain, a late
    retirement nor the unload can reach it after its destruction; it is one
    small block per load of the binary. */
struct RetiredEvaluators
{
    std::mutex mutex;
    std::vector<WebViewDriver::EvalFn> held;   // each queue at most once
    bool releasePosted = false;                // a posted release has not run yet
    std::uint64_t postClaim = 0;               // bumped by each retirement that posts: names the post releasePosted is for
    bool joinedPost = false;                   // a retirement joined that post instead of posting
    RetiredEvaluatorsDrain* drainAtShutdown = nullptr; // set and cleared on the message thread only

    static RetiredEvaluators& get()
    {
        static auto* r = new RetiredEvaluators();
        return *r;
    }
};

/** Message thread: fails what the retired evaluators held for it still owe and
    lets go of them, here. */
inline void releaseRetiredEvaluators()
{
    std::vector<WebViewDriver::EvalFn> retired;
    {
        auto& r = RetiredEvaluators::get();
        std::lock_guard<std::mutex> lk (r.mutex);
        retired.swap (r.held);
        r.releasePosted = false;
    }
    for (auto& fn : retired)
        if (auto* k = fn.target<KeepUndefined>())
            k->queue->live(); // cancels: an answer may evaluate again, so no lock is held
    retired.clear();
}

/** Deleted by JUCE's shutdown on the message thread: releases what is held. */
struct RetiredEvaluatorsDrain : juce::DeletedAtShutdown
{
    ~RetiredEvaluatorsDrain() override
    {
        {
            auto& r = RetiredEvaluators::get();
            std::lock_guard<std::mutex> lk (r.mutex);
            if (r.drainAtShutdown == this)
                r.drainAtShutdown = nullptr;
        }
        releaseRetiredEvaluators();
    }
};

/** Message thread only: registers the drain if a MessageManager exists and none
    is registered. Never off the message thread, where constructing a
    DeletedAtShutdown would race JUCE's shutdown (deleteAll() clears its list
    without the lock while the MessageManager still exists) and could be dropped
    undeleted. Every evaluator that can be held comes from keepUndefined(),
    which calls this, so one is registered before any can be held. */
inline void registerRetiredEvaluatorsDrain()
{
    if (! juce::MessageManager::existsAndIsCurrentThread())
        return;
    auto& r = RetiredEvaluators::get();
    std::lock_guard<std::mutex> lk (r.mutex);
    if (r.drainAtShutdown == nullptr)
    {
        r.drainAtShutdown = new RetiredEvaluatorsDrain();
        // None registered: the first here, or JUCE shut down since the last.
        // A release posted before that shutdown never runs, so it no longer
        // counts as in flight (at worst a post is made twice).
        r.releasePosted = false;
    }
}

/** At static destruction (the process exiting, or a plugin binary unloading),
    with no MessageManager left: releases what is still held, which a release
    posted while JUCE shut down (after the drain ran) left there. With a
    MessageManager still present, nothing is touched. */
struct RetiredEvaluatorsAtUnload
{
    ~RetiredEvaluatorsAtUnload()
    {
        if (juce::MessageManager::getInstanceWithoutCreating() == nullptr)
            releaseRetiredEvaluators();
    }
};

/** Arms RetiredEvaluatorsAtUnload, once: a function-local static, whose
    destructor every compiler registers when it is first reached (an inline
    variable's is not run by MSVC). retireEvaluator() calls it before it holds
    anything, so it is destroyed before anything constructed earlier, such as a
    ScopedJuceInitialiser_GUI with static storage duration (then a
    MessageManager still exists and it touches nothing). */
inline void releaseRetiredEvaluatorsAtUnload()
{
    static RetiredEvaluatorsAtUnload atUnload;
    static_cast<void> (atUnload);
}

/** How many posts one retirement makes when JUCE refuses them while other
    retirements join them. */
constexpr int kMaxReleasePosts = 3;

/** An evaluator that was replaced or stopped: keepUndefined()'s is retired before
    this returns, on any thread, so a late answer dispatches nothing (no eval_big
    chunk read or cleanup through it) and no request reaches its WebView. It is
    then held for the message thread, where what it still owes fails with `why`
    and it is destroyed: at once on the message thread, else through a posted
    release. Posts are coalesced: one is in flight at a time, made when there was
    none, and the others join it. If JUCE refuses it (a quit is under way), the
    retirement that made it posts again when another joined it meanwhile (at most
    kMaxReleasePosts posts), and otherwise leaves it to the next retirement; a
    refusal that comes back after a newer post was made leaves that post in
    place. What is held is released by the next retirement on the message thread
    (the bridge's stop() there) or at JUCE's shutdown, never settled or destroyed
    on another thread while a MessageManager exists, where an eval_big cleanup it
    owes would reach the replacement WebView. With none (JUCE has shut down, as
    for a bridge with static storage duration or one that outlives its
    ScopedJuceInitialiser_GUI), there is no WebView and no message thread to wait
    for: it is released here, with whatever else is held. An evaluator is held
    once however often it is retired; a retirement of one already held drops its
    own copy under the lock, while the held copy keeps the queue alive, so a
    worker never holds its last reference. No DeletedAtShutdown is constructed
    here: keepUndefined() has registered the drain on the message thread. Any
    other evaluator is let go of here, as before.

    Not covered (each needs JUCE's shutdown to call into this module): an
    evaluator held while a MessageManager still exists during static
    destruction (the drain gone, a post lost) stays held when the binary
    unloads; and keepUndefined() called from a DeletedAtShutdown destructor,
    during JUCE's shutdown, registers a drain that JUCE never deletes. */
inline void retireEvaluator (WebViewDriver::EvalFn old, const juce::String& why, const PostFn& post = postToMessageThread)
{
    auto* k = old != nullptr ? old.target<KeepUndefined>() : nullptr;
    const bool releaseHere = juce::MessageManager::getInstanceWithoutCreating() == nullptr
                          || juce::MessageManager::existsAndIsCurrentThread();
    std::uint64_t claim = 0; // the post this retirement makes, if any
    if (k != nullptr)
    {
        releaseRetiredEvaluatorsAtUnload();
        k->retire (why);
        auto& r = RetiredEvaluators::get();
        std::lock_guard<std::mutex> lk (r.mutex);
        const auto same = [q = k->queue.get()] (const WebViewDriver::EvalFn& f)
        {
            auto* h = f.target<KeepUndefined>();
            return h != nullptr && h->queue.get() == q;
        };
        if (std::none_of (r.held.begin(), r.held.end(), same))
            r.held.push_back (std::move (old));
        else
            old = nullptr; // held already: that copy keeps the queue alive, so it is not destroyed here
        if (! releaseHere)
        {
            if (r.releasePosted)
                r.joinedPost = true;
            else
            {
                r.releasePosted = true;
                r.joinedPost = false;
                claim = ++r.postClaim;
            }
        }
    }
    if (releaseHere)
    {
        releaseRetiredEvaluators();
        return;
    }
    for (int posts = 1; claim != 0; ++posts)
    {
        if (post ([] { releaseRetiredEvaluators(); }))
            return;
        auto& r = RetiredEvaluators::get();
        std::lock_guard<std::mutex> lk (r.mutex);
        if (! r.releasePosted || r.postClaim != claim)
            return; // released meanwhile, or a newer post is in flight: not this one's to clear
        if (r.joinedPost && ! r.held.empty() && posts < kMaxReleasePosts)
        {
            r.joinedPost = false; // a retirement joined the refused post: post again for it
            claim = ++r.postClaim;
            continue;
        }
        r.releasePosted = false; // refused: the next retirement posts again
        claim = 0;
    }
}

} // namespace webview_driver::detail

#endif // WEBVIEW_DRIVER_ENABLED
