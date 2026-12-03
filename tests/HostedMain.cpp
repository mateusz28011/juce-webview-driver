/*
  ==============================================================================
    HostedMain.cpp  (module: juce_webview_driver — hosted WebView fixture only)

    Catch2 entry point of webview_driver_hosted_tests, which create a real
    juce::WebBrowserComponent. On Linux that component runs WebKitGTK in a child
    process: JUCE starts it by executing this binary with
    --juce-gtkwebkitfork-child, and does so only for what it considers a
    standalone app. A test runner has no JUCEApplication, so it says it is one and
    serves the child itself.
  ==============================================================================
*/

#define CATCH_CONFIG_RUNNER
#include <catch2/catch_session.hpp>
#include <juce_gui_extra/juce_gui_extra.h>

#if JUCE_LINUX || JUCE_BSD
extern "C" int juce_gtkWebkitMain (int argc, const char* const* argv);
#endif

int main (int argc, char* argv[])
{
   #if JUCE_LINUX || JUCE_BSD
    if (argc >= 2 && juce::String (argv[1]) == "--juce-gtkwebkitfork-child")
        return juce_gtkWebkitMain (argc, argv);

    juce::JUCEApplicationBase::createInstance = [] () -> juce::JUCEApplicationBase* { return nullptr; };
   #endif

    juce::ScopedJuceInitialiser_GUI juceInit;
    return Catch::Session().run (argc, argv);
}
