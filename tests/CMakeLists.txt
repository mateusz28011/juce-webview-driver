# ==============================================================================
#  juce_webview_driver — standalone test build
#
#  Builds and runs the C++ bridge tests WITHOUT the host application, so the
#  module stays self-testing after it is extracted into its own OSS repo.
#
#  Run:
#     cmake -S tests -B build/test
#     cmake --build build/test
#     ctest --test-dir build/test --output-on-failure
#
#  The hosted WebView fixture is part of the default build and fails when it
#  cannot run (no display, no WebView). Without a display, build the unit tests
#  only:
#     cmake -S tests -B build/test -DWVD_HOSTED_TESTS=OFF
#
#  JUCE + Catch2 are fetched on first configure. To reuse a local JUCE checkout
#  (no download), point at it:
#     cmake -S tests -B build/test -DWVD_JUCE_DIR=/path/to/JUCE
# ==============================================================================
cmake_minimum_required(VERSION 3.22)
project(webview_driver_tests VERSION 0.9.0 LANGUAGES C CXX)

include(FetchContent)

# --- JUCE (reuse a local checkout if given, else fetch) -----------------------
set(WVD_JUCE_DIR "" CACHE PATH "Path to an existing JUCE source tree; empty = fetch")
set(WVD_JUCE_TAG "9.0.6" CACHE STRING "JUCE tag to fetch when WVD_JUCE_DIR is empty")
if(WVD_JUCE_DIR)
    message(STATUS "juce_webview_driver tests: using local JUCE at ${WVD_JUCE_DIR}")
    add_subdirectory("${WVD_JUCE_DIR}" "${CMAKE_BINARY_DIR}/juce" EXCLUDE_FROM_ALL)
    set(wvd_juce_src "${WVD_JUCE_DIR}")
else()
    message(STATUS "juce_webview_driver tests: fetching JUCE ${WVD_JUCE_TAG}")
    FetchContent_Declare(juce
        GIT_REPOSITORY https://github.com/juce-framework/JUCE.git
        GIT_TAG ${WVD_JUCE_TAG}
        GIT_SHALLOW TRUE)
    FetchContent_MakeAvailable(juce)
    set(wvd_juce_src "${juce_SOURCE_DIR}")
endif()
get_directory_property(wvd_juce_version DIRECTORY "${wvd_juce_src}" DEFINITION JUCE_VERSION)

# --- Catch2 -------------------------------------------------------------------
FetchContent_Declare(Catch2
    GIT_REPOSITORY https://github.com/catchorg/Catch2.git
    GIT_TAG v3.12.0
    GIT_SHALLOW TRUE)
FetchContent_MakeAvailable(Catch2)

# --- the module under test ----------------------------------------------------
# Exercise the same root CMakeLists used by consumer FetchContent_MakeAvailable,
# rather than bypassing it with a test-only direct juce_add_module call.
add_subdirectory("${CMAKE_CURRENT_LIST_DIR}/.." "${CMAKE_BINARY_DIR}/wvd-module")

# --- test runner --------------------------------------------------------------
juce_add_console_app(webview_driver_tests PRODUCT_NAME "webview_driver_tests")

target_sources(webview_driver_tests PRIVATE
    TestMain.cpp
    Test_WebViewDriver.cpp)

target_compile_features(webview_driver_tests PRIVATE cxx_std_17)

target_compile_definitions(webview_driver_tests PRIVATE
    JUCE_WEB_BROWSER=1          # the module folds into WebBrowserComponent::Options
    JUCE_USE_CURL=0
    WEBVIEW_DRIVER_ENABLED=1  # force-on regardless of build config
    JUCE_MODAL_LOOPS_PERMITTED=1) # runDispatchLoopUntil for the message-loop pump

target_link_libraries(webview_driver_tests PRIVATE
    juce_webview_driver
    Catch2::Catch2
    juce::juce_recommended_config_flags
    juce::juce_recommended_warning_flags)

# Linux WebBrowserComponent needs GTK/WebKit headers via pkg-config; JUCE only
# wires them for targets flagged as needing the browser.
if(CMAKE_SYSTEM_NAME STREQUAL "Linux" OR CMAKE_SYSTEM_NAME MATCHES ".*BSD")
    set_target_properties(webview_driver_tests PROPERTIES JUCE_NEEDS_WEB_BROWSER TRUE)
    target_link_libraries(webview_driver_tests PRIVATE juce::pkgconfig_JUCE_BROWSER_LINUX_DEPS)
endif()

enable_testing()
add_test(NAME webview_driver_tests COMMAND webview_driver_tests)
# Retired evaluators across JUCE's shutdown and the binary's unload
# (ShutdownMain.cpp). Its last check runs during static destruction, after
# main() returned, so the output decides: every check prints FAILED when it fails.
juce_add_console_app(webview_driver_shutdown_tests PRODUCT_NAME "webview_driver_shutdown_tests")
target_sources(webview_driver_shutdown_tests PRIVATE ShutdownMain.cpp)
target_compile_features(webview_driver_shutdown_tests PRIVATE cxx_std_17)
target_compile_definitions(webview_driver_shutdown_tests PRIVATE
    JUCE_WEB_BROWSER=1
    JUCE_USE_CURL=0
    WEBVIEW_DRIVER_ENABLED=1)
target_link_libraries(webview_driver_shutdown_tests PRIVATE
    juce_webview_driver
    juce::juce_recommended_config_flags
    juce::juce_recommended_warning_flags)
if(CMAKE_SYSTEM_NAME STREQUAL "Linux" OR CMAKE_SYSTEM_NAME MATCHES ".*BSD")
    set_target_properties(webview_driver_shutdown_tests PROPERTIES JUCE_NEEDS_WEB_BROWSER TRUE)
    target_link_libraries(webview_driver_shutdown_tests PRIVATE juce::pkgconfig_JUCE_BROWSER_LINUX_DEPS)
endif()
add_test(NAME webview_driver_shutdown_tests COMMAND webview_driver_shutdown_tests)
set_tests_properties(webview_driver_shutdown_tests PROPERTIES
    PASS_REGULAR_EXPRESSION "unload settled and destroyed at unload"
    FAIL_REGULAR_EXPRESSION "FAILED")

# Hidden from the default run because it needs a decimal-comma locale (on Linux:
# sudo locale-gen de_DE.UTF-8); here it must run, and fails without one.
add_test(NAME webview_driver_locale_tests COMMAND webview_driver_tests "[locale]")

# --- hosted WebView fixture ---------------------------------------------------
# A real WebBrowserComponent with the driver attached, driven over the loopback
# protocol (Test_HostedWebView.cpp). Needs a WebView backend: WKWebView on macOS,
# WebKitGTK on Linux (and a display: xvfb-run in CI), WebView2 on Windows, whose
# SDK comes from NuGet (pass -DJUCE_WEBVIEW2_PACKAGE_LOCATION=<dir> if it is not
# in the default NuGet folder).
#
# On by default: a missing SDK or Node (the [reveal] case runs the Node client)
# fails the configure step, and a missing display or WebView fails the test, so a
# run never passes without it. -DWVD_HOSTED_TESTS=OFF leaves it out, for a
# machine without a display and for the JUCE 8 cell in CI.
option(WVD_HOSTED_TESTS "Build and run the hosted WebView fixture (fails when it cannot run)" ON)

set(wvd_hosted_args "")
set(wvd_hosted_problem "")
if(WVD_HOSTED_TESTS AND WIN32)
    list(APPEND CMAKE_MODULE_PATH "${JUCE_CMAKE_UTILS_DIR}")
    find_package(WebView2 QUIET)
    if(WebView2_FOUND)
        set(wvd_hosted_args NEEDS_WEBVIEW2 TRUE)
    else()
        set(wvd_hosted_problem "the WebView2 SDK was not found (install the Microsoft.Web.WebView2 NuGet package, or pass -DJUCE_WEBVIEW2_PACKAGE_LOCATION=<dir>)")
    endif()
endif()
# JUCE 8's Linux WebKit child teardown (killChild) never returns once the child
# was killed by a signal; JUCE 9 handles it.
if(WVD_HOSTED_TESTS
   AND (CMAKE_SYSTEM_NAME STREQUAL "Linux" OR CMAKE_SYSTEM_NAME MATCHES ".*BSD")
   AND wvd_juce_version VERSION_LESS 9)
    set(wvd_hosted_problem "JUCE ${wvd_juce_version} cannot tear down a killed WebKit child on Linux (needs JUCE 9)")
endif()

if(NOT WVD_HOSTED_TESTS)
    message(STATUS "juce_webview_driver tests: hosted WebView fixture off (WVD_HOSTED_TESTS=OFF), unit tests only")
elseif(wvd_hosted_problem)
    message(FATAL_ERROR "juce_webview_driver tests: the hosted WebView fixture cannot be built: ${wvd_hosted_problem}. "
                        "Pass -DWVD_HOSTED_TESTS=OFF to build the unit tests only.")
else()
    juce_add_console_app(webview_driver_hosted_tests
        PRODUCT_NAME "webview_driver_hosted_tests"
        ${wvd_hosted_args})

    target_sources(webview_driver_hosted_tests PRIVATE
        HostedMain.cpp
        ChildRun.cpp
        Test_HostedWebView.cpp)

    target_compile_features(webview_driver_hosted_tests PRIVATE cxx_std_17)

    target_compile_definitions(webview_driver_hosted_tests PRIVATE
        JUCE_WEB_BROWSER=1
        JUCE_USE_CURL=0
        JUCE_USE_WIN_WEBVIEW2_WITH_STATIC_LINKING=1
        WEBVIEW_DRIVER_ENABLED=1
        JUCE_MODAL_LOOPS_PERMITTED=1)

    # The [reveal] cases drive the page with the real Node client.
    find_program(WVD_NODE_EXECUTABLE node)
    if(NOT WVD_NODE_EXECUTABLE)
        message(FATAL_ERROR "juce_webview_driver tests: the hosted WebView fixture cannot be built: node was not found "
                            "(its [reveal] case runs the Node client). "
                            "Pass -DWVD_HOSTED_TESTS=OFF to build the unit tests only.")
    endif()
    target_compile_definitions(webview_driver_hosted_tests PRIVATE
        WVD_NODE_EXECUTABLE="${WVD_NODE_EXECUTABLE}"
        WVD_REVEAL_CLICK_SCRIPT="${CMAKE_CURRENT_LIST_DIR}/hosted/reveal-click.mjs"
        WVD_TOP_LAYER_CLICK_SCRIPT="${CMAKE_CURRENT_LIST_DIR}/hosted/top-layer-click.mjs"
        WVD_NO_MODAL_CLICK_SCRIPT="${CMAKE_CURRENT_LIST_DIR}/hosted/no-modal-click.mjs")

    target_link_libraries(webview_driver_hosted_tests PRIVATE
        juce_webview_driver
        Catch2::Catch2
        juce::juce_recommended_config_flags
        juce::juce_recommended_warning_flags)

    if(CMAKE_SYSTEM_NAME STREQUAL "Linux" OR CMAKE_SYSTEM_NAME MATCHES ".*BSD")
        set_target_properties(webview_driver_hosted_tests PROPERTIES JUCE_NEEDS_WEB_BROWSER TRUE)
        target_link_libraries(webview_driver_hosted_tests PRIVATE juce::pkgconfig_JUCE_BROWSER_LINUX_DEPS)
    endif()

    add_test(NAME webview_driver_hosted_tests COMMAND webview_driver_hosted_tests)
    set_tests_properties(webview_driver_hosted_tests PROPERTIES TIMEOUT 300)
endif()
