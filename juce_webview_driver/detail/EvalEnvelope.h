/*
  ==============================================================================

    EvalEnvelope.h  (module: juce_webview_driver)

    Keeps an `undefined` eval result apart from `null` on WebView2.

    WebView2's ExecuteScript JSON-encodes the script's value and reports
    `undefined` (and a thrown exception) as `null`, so by the time JUCE hands the
    result over, `void 0` and `null` look the same. WKWebView and WebKitGTK keep
    them apart: JUCE gives var::undefined() there, and the reply omits `result`.

    On WebView2, connect() therefore first runs an eval as an EXPRESSION inside
    a small arrow function that reports what it saw in an envelope object tagged
    with a per-connection nonce: `undefined`, a thrown exception, or the value
    as JSON. An expression has no declarations, so evaluating it inside the
    arrow (whose `this` is the global object) is the same as running it as a
    script. Code that a script would read differently from a parenthesised
    expression (a leading `{` block, a function or class declaration, a
    statement keyword) is never wrapped. Code that is not an expression at all
    (`var a = 1; a`) makes the wrapper a SyntaxError, which ExecuteScript also
    reports as `null` before anything ran: then the raw script runs as-is, once.
    Raw-script semantics are therefore unchanged; only the result is decoded.

    Pure string/var helpers, so the C++ tests cover them on every platform, and
    tests/e2e.test.mjs runs kEvalEnvelopeScript itself under node:vm (V8, the
    engine WebView2 uses).

  ==============================================================================
*/

#pragma once

#if WEBVIEW_DRIVER_ENABLED

namespace webview_driver::detail
{
#if JUCE_WINDOWS
inline constexpr bool kUseEvalEnvelope = true;  // WebView2
#else
inline constexpr bool kUseEvalEnvelope = false; // WKWebView / WebKitGTK keep undefined
#endif

// @NONCE@ is replaced first, then @CODE@ (on its own lines, so a trailing `//`
// comment in the code cannot swallow the closing parenthesis).
inline const char* kEvalEnvelopeScript = R"WVDENV((() => {
  let v;
  try {
    v = (
@CODE@
    );
  } catch (e) {
    return { "__wvdEnvelope": "@NONCE@", "threw": true };
  }
  if (v === undefined) return { "__wvdEnvelope": "@NONCE@", "undefined": true };
  let json = null;
  try { json = JSON.stringify(v); } catch (e) {}
  return { "__wvdEnvelope": "@NONCE@", "json": json === undefined ? null : json };
})())WVDENV";

/** True when `code` may run as a parenthesised expression with the same meaning
    it has as a script: it does not start (after whitespace and comments) with a
    block, a declaration or a statement keyword. */
inline bool canWrapAsExpression (const juce::String& code)
{
    auto p = code.getCharPointer();
    for (;;)
    {
        p.incrementToEndOfWhitespace();
        if (*p == '/' && p[1] == '/')      { while (! p.isEmpty() && *p != '\n') ++p; continue; }
        if (*p == '/' && p[1] == '*')
        {
            p += 2;
            while (! p.isEmpty() && ! (*p == '*' && p[1] == '/')) ++p;
            if (p.isEmpty()) return false;
            p += 2;
            continue;
        }
        break;
    }
    if (p.isEmpty() || *p == '{' || *p == ';')
        return false;

    juce::String word;
    for (auto q = p; q.isLetter(); ++q)
        word += *q;
    static const char* const statements[] = { "function", "class", "var", "const", "if", "for", "while",
                                              "do", "try", "switch", "throw", "return", "import", "export" };
    for (auto* s : statements)
        if (word == s)
            return false;
    if (word == "async")
        return ! juce::String (p + 5).trimStart().startsWith ("function");
    return true;
}

/** The envelope script for `code`, or an empty string when it must run raw. */
inline juce::String wrapEvalForEnvelope (const juce::String& code, const juce::String& nonce)
{
    if (! canWrapAsExpression (code))
        return {};
    return juce::String (kEvalEnvelopeScript).replace ("@NONCE@", nonce).replace ("@CODE@", code);
}

enum class EnvelopeResult
{
    notEnvelope, // the wrapper did not run (a SyntaxError): run the code raw
    value,       // `value` holds the result (null for a thrown exception, as raw)
    undefinedValue
};

/** Reads what the envelope script returned. */
inline EnvelopeResult decodeEvalEnvelope (const juce::var& result, const juce::String& nonce, juce::var& value)
{
    auto* obj = result.getDynamicObject();
    if (obj == nullptr || obj->getProperty ("__wvdEnvelope").toString() != nonce || nonce.isEmpty())
        return EnvelopeResult::notEnvelope;
    if ((bool) obj->getProperty ("undefined"))
        return EnvelopeResult::undefinedValue;
    const auto json = obj->getProperty ("json");
    value = json.isString() ? juce::JSON::fromString (json.toString()) : juce::var();
    return EnvelopeResult::value;
}
} // namespace webview_driver::detail

#endif
