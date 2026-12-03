/*
  ==============================================================================
    EvalCompletionCorpus.h  (module: juce_webview_driver — tests)

    Statement scripts for keepUndefined: one expression statement, its `;` and
    trailing whitespace and comments, each with the expression before that real
    terminator. The unit tests check which cut each one runs; the hosted fixture
    runs every one through the module's keepUndefined and the one of commit
    afd313f (tests/reference) on a real engine.
  ==============================================================================
*/

#pragma once

#include <juce_core/juce_core.h>

#include <utility>
#include <vector>

namespace eval_completion_corpus
{

/** { script, the expression before its real terminator } */
inline const std::vector<std::pair<juce::String, juce::String>>& statementScripts()
{
    static const std::vector<std::pair<juce::String, juce::String>> corpus {
        // Semicolons inside trailing comments.
        { "++calls; // ;;;;",                         "++calls" },
        { "++calls; /* ;;;; */ // ;;;;\n",            "++calls" },
        { "++calls; // ;\n// ;\n// ;\n// ;\n// ;",    "++calls" },
        { "void 0; // ;;;;",                          "void 0" },
        { "void 0 /*;*/ ; //;",                       "void 0 /*;*/ " },
        // Semicolons inside strings, templates and regular expressions.
        { "f(\";//\"); // c;",                        "f(\";//\")" },
        { "++calls, void \";//;//;//;//\";",          "++calls, void \";//;//;//;//\"" },
        { "++calls, `;//${ { a: ';//' }.a };//`; // c", "++calls, `;//${ { a: ';//' }.a };//`" },
        { "++calls, /;\\/\\/[;/]/.source; // c",      "++calls, /;\\/\\/[;/]/.source" },
        { "++calls, 1 / 2 / 3; // c;",                "++calls, 1 / 2 / 3" },
        { "f(';', \";\", `;${';'}`); /* ; */ // ;",  "f(';', \";\", `;${';'}`)" },
        { "a = /;\\//g; // ;",                      "a = /;\\//g" },
        { "x = y / 2; // ;",                          "x = y / 2" },
        { "x = typeof /;/; // ;",                     "x = typeof /;/" },
        { "x = `${ `;//${';'}` }`;\n// ;\n",          "x = `${ `;//${';'}` }`" },
        { "x = 'it\\'s;//'; // ;",                    "x = 'it\\'s;//'" },
        { "x = a\n/ b; // ;",                         "x = a\n/ b" },
        // Annex B's HTML-like comments.
        { "++calls; <!-- comment",                    "++calls" },
        { "++calls;\n--> comment",                    "++calls" },
        { "++calls;\n  --> comment\n",                "++calls" },
        { "++calls; // a\n--> b <!-- c",              "++calls" },
        { "void 0;\n--> ;\n<!-- ;",                    "void 0" },
        // A regular expression where a statement starts: after a control-flow
        // header, else, do, a label and a block.
        { "(() => { if (true) /\"/.test(\";//;//;//;//\") })();",            "(() => { if (true) /\"/.test(\";//;//;//;//\") })()" },
        { "(() => { if (true) /'/; })(); /*\n*/ --> done",                  "(() => { if (true) /'/; })()" },
        { "(() => { if (0) ; else /\"/.test(\";//;//;//;//\") })();",        "(() => { if (0) ; else /\"/.test(\";//;//;//;//\") })()" },
        { "(() => { do /\"/.test(\";//;//;//;//\"); while (0) })();",        "(() => { do /\"/.test(\";//;//;//;//\"); while (0) })()" },
        { "(() => { for (const s of [1]) /\"/.test(\";//;//;//;//\") })();", "(() => { for (const s of [1]) /\"/.test(\";//;//;//;//\") })()" },
        { "(() => { while (0) /\"/.test(\";//;//;//;//\") })();",            "(() => { while (0) /\"/.test(\";//;//;//;//\") })()" },
        { "(() => { l: /\"/.test(\";//;//;//;//\") })();",                   "(() => { l: /\"/.test(\";//;//;//;//\") })()" },
        { "(() => { {} /\"/.test(\";//;//;//;//\") })();",                   "(() => { {} /\"/.test(\";//;//;//;//\") })()" },
        { "(() => { if (1) {} else {} /\"/.test(\";//;//;//;//\") })();",    "(() => { if (1) {} else {} /\"/.test(\";//;//;//;//\") })()" },
        // ... but division after a call, an object literal and a function expression.
        { "x = f(a) / 2 / 3; // ;",                                        "x = f(a) / 2 / 3" },
        { "x = {} / 2 / 3; // ;",                                          "x = {} / 2 / 3" },
        { "x = function () {} / 2 / 3; // ;",                              "x = function () {} / 2 / 3" },
        // The lexer reads the `}` of a function declaration as an object literal's,
        // so the slash after it as a division and the string's `;//` as a terminator
        // and a comment.
        { "(() => { function f() {} /\"/.test(\";//;//;//;//\") })();",      "(() => { function f() {} /\"/.test(\";//;//;//;//\") })()" },
        { "(() => { function f() {} /\"/.test(\";//;//;//\") })(); // ;",    "(() => { function f() {} /\"/.test(\";//;//;//\") })()" },
        // ... and here a string that reaches the line end: the lexer gives up, and
        // only the scan for trailing trivia finds the terminator, which must not
        // read the `/*` before it as a comment.
        { "(() => { function f() {} /'/; })(), void \"/*\";\n--> done",       "(() => { function f() {} /'/; })(), void \"/*\"" },
        { "(() => { function f() {} /'/; })(), void \"/*\"; /*\n*/ --> done", "(() => { function f() {} /'/; })(), void \"/*\"" },
    };
    return corpus;
}

} // namespace eval_completion_corpus
