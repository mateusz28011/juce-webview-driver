# Runs webview_driver_shutdown_tests (ShutdownMain.cpp) and fails unless it
# exits with 0, prints no FAILED line and reports "0 failed".
# Usage: cmake -DEXE=<path> -P RunShutdownTests.cmake
execute_process(COMMAND "${EXE}" RESULT_VARIABLE result OUTPUT_VARIABLE out ERROR_VARIABLE err)
message("${out}${err}")
if(NOT result STREQUAL "0")
    message(FATAL_ERROR "webview_driver_shutdown_tests exited with ${result}")
endif()
if(out MATCHES "FAILED" OR NOT out MATCHES "(^|\n)0 failed\n")
    message(FATAL_ERROR "webview_driver_shutdown_tests reported a failed check")
endif()
