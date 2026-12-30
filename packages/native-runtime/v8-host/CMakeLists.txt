cmake_minimum_required(VERSION 3.21)
project(forgeax_v8_host LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

# ---------------------------------------------------------------------------
# Platform & Architecture Detection
# ---------------------------------------------------------------------------
if(ANDROID)
  if(ANDROID_ABI STREQUAL "arm64-v8a")
    set(FORGEAX_TARGET_KEY "android-arm64")
  elseif(ANDROID_ABI STREQUAL "armeabi-v7a")
    set(FORGEAX_TARGET_KEY "android-armv7")
  elseif(ANDROID_ABI STREQUAL "x86_64")
    set(FORGEAX_TARGET_KEY "android-x64")
  else()
    message(FATAL_ERROR "Unsupported ANDROID_ABI: ${ANDROID_ABI}")
  endif()
elseif(IOS)
  enable_language(OBJCXX)
  set(FORGEAX_TARGET_KEY "ios-arm64")
elseif(APPLE)
  if(CMAKE_SYSTEM_PROCESSOR MATCHES "arm64|aarch64")
    set(FORGEAX_TARGET_KEY "darwin-arm64")
  else()
    set(FORGEAX_TARGET_KEY "darwin-x64")
  endif()
elseif(WIN32)
  set(FORGEAX_TARGET_KEY "win32-x64")
else()
  if(CMAKE_SYSTEM_PROCESSOR MATCHES "aarch64|arm64")
    set(FORGEAX_TARGET_KEY "linux-arm64")
  else()
    set(FORGEAX_TARGET_KEY "linux-x64")
  endif()
endif()

message(STATUS "[forgeax-v8-host] Target platform: ${FORGEAX_TARGET_KEY}")

# ---------------------------------------------------------------------------
# Configurable Options
# ---------------------------------------------------------------------------
option(FORGEAX_ENABLE_INSPECTOR "Enable V8 Inspector support (Debug / DevTools)" ON)
option(FORGEAX_WIN_STATIC_CRT "Use static MSVC CRT (/MT) on Windows instead of /MD" OFF)
option(FORGEAX_ALLOW_NAPI_UNDEFINED
  "Allow undefined napi_* symbols on macOS when linking dual-mode libforgeax_native.a" OFF)

if(WIN32)
  set(_FORGEAX_DEFAULT_HOME "$ENV{USERPROFILE}")
else()
  set(_FORGEAX_DEFAULT_HOME "$ENV{HOME}")
endif()

set(FORGEAX_V8_SDK_DIR
  "${_FORGEAX_DEFAULT_HOME}/.cache/forgeax/runtimes/puerts-v8-13.6.233.17"
  CACHE PATH "Path to V8 SDK directory containing v8-sdk-manifest.json (zero-code SDK swap)")

set(FORGEAX_NATIVE_LIB ""
  CACHE FILEPATH "Path to Layer 1 libforgeax_native.<target>.{a,lib,dylib,so}")

# ---------------------------------------------------------------------------
# Resolve V8 SDK from v8-sdk-manifest.json (or fallback layout)
# ---------------------------------------------------------------------------
set(V8_SDK_INCLUDE_DIR "")
set(V8_SDK_LIBRARIES "")
set(V8_SDK_DEFINES "")

set(_V8_MANIFEST "${FORGEAX_V8_SDK_DIR}/v8-sdk-manifest.json")
if(EXISTS "${_V8_MANIFEST}")
  file(READ "${_V8_MANIFEST}" _V8_MANIFEST_JSON)

  string(JSON _V8_VER ERROR_VARIABLE _ERR GET "${_V8_MANIFEST_JSON}" "v8Version")
  string(JSON _V8_INC ERROR_VARIABLE _ERR GET "${_V8_MANIFEST_JSON}" "includeDir")
  set(V8_SDK_INCLUDE_DIR "${FORGEAX_V8_SDK_DIR}/${_V8_INC}")

  # Feature flags -> exact V8 ABI compile macros
  string(JSON _V8_PTR_COMP ERROR_VARIABLE _ERR_PC GET "${_V8_MANIFEST_JSON}" "features" "pointerCompression")
  if(NOT _ERR_PC AND _V8_PTR_COMP STREQUAL "ON")
    list(APPEND V8_SDK_DEFINES V8_COMPRESS_POINTERS)
  endif()

  string(JSON _V8_SANDBOX ERROR_VARIABLE _ERR_SB GET "${_V8_MANIFEST_JSON}" "features" "sandbox")
  if(NOT _ERR_SB AND _V8_SANDBOX STREQUAL "ON")
    list(APPEND V8_SDK_DEFINES V8_ENABLE_SANDBOX)
  endif()

  string(JSON _V8_SMI31 ERROR_VARIABLE _ERR_SMI GET "${_V8_MANIFEST_JSON}" "features" "smi31Bit")
  if(NOT _ERR_SMI AND _V8_SMI31 STREQUAL "ON")
    list(APPEND V8_SDK_DEFINES V8_31BIT_SMIS_ON_64BIT_ARCH)
  endif()

  string(JSON _V8_WASM ERROR_VARIABLE _ERR_WASM GET "${_V8_MANIFEST_JSON}" "features" "webassembly")
  if(NOT _ERR_WASM AND _V8_WASM STREQUAL "ON")
    list(APPEND V8_SDK_DEFINES FORGEAX_V8_ENABLE_WEBASSEMBLY)
  endif()

  # Global defines
  string(JSON _GDEF_LEN ERROR_VARIABLE _ERR_GD LENGTH "${_V8_MANIFEST_JSON}" "defines")
  if(NOT _ERR_GD AND _GDEF_LEN GREATER 0)
    math(EXPR _GDEF_LAST "${_GDEF_LEN} - 1")
    foreach(_IDX RANGE 0 ${_GDEF_LAST})
      string(JSON _DEF GET "${_V8_MANIFEST_JSON}" "defines" ${_IDX})
      list(APPEND V8_SDK_DEFINES "${_DEF}")
    endforeach()
  endif()

  # Per-platform libraries
  set(_LIB_FIELD "libraries")
  if(WIN32 AND FORGEAX_WIN_STATIC_CRT)
    string(JSON _TRY_MT ERROR_VARIABLE _ERR_MT TYPE "${_V8_MANIFEST_JSON}" "platforms" "${FORGEAX_TARGET_KEY}" "librariesStaticCrt")
    if(NOT _ERR_MT)
      set(_LIB_FIELD "librariesStaticCrt")
    endif()
  endif()

  string(JSON _LIBS_LEN ERROR_VARIABLE _ERR_PL LENGTH "${_V8_MANIFEST_JSON}" "platforms" "${FORGEAX_TARGET_KEY}" "${_LIB_FIELD}")
  if(_ERR_PL)
    message(FATAL_ERROR "Platform '${FORGEAX_TARGET_KEY}' not found in ${_V8_MANIFEST}: ${_ERR_PL}")
  endif()
  if(_LIBS_LEN GREATER 0)
    math(EXPR _LIBS_LAST "${_LIBS_LEN} - 1")
    foreach(_IDX RANGE 0 ${_LIBS_LAST})
      string(JSON _REL_LIB GET "${_V8_MANIFEST_JSON}" "platforms" "${FORGEAX_TARGET_KEY}" "${_LIB_FIELD}" ${_IDX})
      set(_ABS_LIB "${FORGEAX_V8_SDK_DIR}/${_REL_LIB}")
      if(NOT EXISTS "${_ABS_LIB}")
        message(FATAL_ERROR "V8 library declared in manifest not found: ${_ABS_LIB}")
      endif()
      list(APPEND V8_SDK_LIBRARIES "${_ABS_LIB}")
    endforeach()
  endif()

  # Per-platform defines
  string(JSON _PDEF_LEN ERROR_VARIABLE _ERR_PD LENGTH "${_V8_MANIFEST_JSON}" "platforms" "${FORGEAX_TARGET_KEY}" "defines")
  if(NOT _ERR_PD AND _PDEF_LEN GREATER 0)
    math(EXPR _PDEF_LAST "${_PDEF_LEN} - 1")
    foreach(_IDX RANGE 0 ${_PDEF_LAST})
      string(JSON _DEF GET "${_V8_MANIFEST_JSON}" "platforms" "${FORGEAX_TARGET_KEY}" "defines" ${_IDX})
      list(APPEND V8_SDK_DEFINES "${_DEF}")
    endforeach()
  endif()

  message(STATUS "[forgeax-v8-host] Loaded V8 SDK manifest: v${_V8_VER} (${FORGEAX_V8_SDK_DIR})")
else()
  # Fallback discovery for custom SDK directories without v8-sdk-manifest.json
  if(EXISTS "${FORGEAX_V8_SDK_DIR}/include/v8.h")
    set(V8_SDK_INCLUDE_DIR "${FORGEAX_V8_SDK_DIR}/include")
  elseif(EXISTS "${FORGEAX_V8_SDK_DIR}/Inc/v8.h")
    set(V8_SDK_INCLUDE_DIR "${FORGEAX_V8_SDK_DIR}/Inc")
  else()
    message(FATAL_ERROR "Cannot locate v8-sdk-manifest.json or v8.h under FORGEAX_V8_SDK_DIR=${FORGEAX_V8_SDK_DIR}")
  endif()

  find_library(_V8_FALLBACK_LIB
    NAMES wee8 v8_monolith
    PATHS "${FORGEAX_V8_SDK_DIR}/lib" "${FORGEAX_V8_SDK_DIR}/Lib"
    NO_DEFAULT_PATH)
  if(NOT _V8_FALLBACK_LIB)
    message(FATAL_ERROR "Cannot locate libwee8.a or libv8_monolith.a under ${FORGEAX_V8_SDK_DIR}")
  endif()
  set(V8_SDK_LIBRARIES "${_V8_FALLBACK_LIB}")
  message(STATUS "[forgeax-v8-host] Using fallback V8 SDK: ${V8_SDK_LIBRARIES}")
endif()

# ---------------------------------------------------------------------------
# Resolve Layer 1 Native Runtime Static/Dynamic Library
# ---------------------------------------------------------------------------
set(_NATIVE_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../native")
set(_NATIVE_INCLUDE_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../include")

if(NOT FORGEAX_NATIVE_LIB)
  if(WIN32)
    set(_CANDIDATES
      "${_NATIVE_DIR}/forgeax_native.${FORGEAX_TARGET_KEY}.lib"
      "${_NATIVE_DIR}/libforgeax_native.${FORGEAX_TARGET_KEY}.lib")
  elseif(APPLE)
    set(_CANDIDATES
      "${_NATIVE_DIR}/libforgeax_native.${FORGEAX_TARGET_KEY}.a"
      "${_NATIVE_DIR}/libforgeax_native.${FORGEAX_TARGET_KEY}.dylib")
  else()
    set(_CANDIDATES
      "${_NATIVE_DIR}/libforgeax_native.${FORGEAX_TARGET_KEY}.a"
      "${_NATIVE_DIR}/libforgeax_native.${FORGEAX_TARGET_KEY}.so")
  endif()
  foreach(_C ${_CANDIDATES})
    if(EXISTS "${_C}")
      set(FORGEAX_NATIVE_LIB "${_C}")
      break()
    endif()
  endforeach()
endif()

if(NOT FORGEAX_NATIVE_LIB OR NOT EXISTS "${FORGEAX_NATIVE_LIB}")
  message(FATAL_ERROR "Layer 1 native library not found for ${FORGEAX_TARGET_KEY}. Pass -DFORGEAX_NATIVE_LIB=<path> or build packages/native-runtime.")
endif()
message(STATUS "[forgeax-v8-host] Layer 1 native library: ${FORGEAX_NATIVE_LIB}")

# ---------------------------------------------------------------------------
# Core Layer 2 V8 Host Static Library
# ---------------------------------------------------------------------------
set(FORGEAX_V8_HOST_CORE_SOURCES
  src/binding_v8_generated.cc
  src/v8_host.cc
  src/v8_profiler_bridge.cc
  src/esm_loader.cc
  src/worker_pool.cc
  src/inspector_stub.cc
)

add_library(forgeax_v8_host_core STATIC ${FORGEAX_V8_HOST_CORE_SOURCES})

target_include_directories(forgeax_v8_host_core
  PUBLIC
    "${CMAKE_CURRENT_SOURCE_DIR}/src"
    "${_NATIVE_INCLUDE_DIR}"
)
target_include_directories(forgeax_v8_host_core
  SYSTEM PUBLIC
    "${V8_SDK_INCLUDE_DIR}"
)

target_compile_definitions(forgeax_v8_host_core
  PUBLIC
    ${V8_SDK_DEFINES}
    $<$<BOOL:${WIN32}>:NOMINMAX>
    $<$<BOOL:${FORGEAX_ENABLE_INSPECTOR}>:FORGEAX_ENABLE_INSPECTOR=1>
)

if(MSVC)
  target_compile_options(forgeax_v8_host_core PUBLIC /Zc:__cplusplus /utf-8)
  target_compile_options(forgeax_v8_host_core PRIVATE /W4 /EHsc /GR-)
  if(FORGEAX_WIN_STATIC_CRT)
    set_property(TARGET forgeax_v8_host_core PROPERTY MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
  else()
    set_property(TARGET forgeax_v8_host_core PROPERTY MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>DLL")
  endif()
else()
  target_compile_options(forgeax_v8_host_core PRIVATE
    -Wall -Wextra -Wno-unused-parameter -fno-rtti
    -fvisibility=hidden -fvisibility-inlines-hidden
    -ffunction-sections -fdata-sections
  )
endif()

# Platform system libraries required by Layer 1 (wgpu/vello/blitz/codec) + V8
set(FORGEAX_PLATFORM_SYS_LIBS "")
if(ANDROID)
  list(APPEND FORGEAX_PLATFORM_SYS_LIBS android log dl m)
elseif(IOS)
  list(APPEND FORGEAX_PLATFORM_SYS_LIBS
    "-framework Metal"
    "-framework QuartzCore"
    "-framework Foundation"
    "-framework UIKit"
    "-framework CoreFoundation"
    "-framework CoreGraphics"
    "-framework CoreText"
    "-framework CoreVideo"
    "-framework Security"
    objc
    iconv
  )
elseif(APPLE)
  list(APPEND FORGEAX_PLATFORM_SYS_LIBS
    "-framework Metal"
    "-framework QuartzCore"
    "-framework CoreFoundation"
    "-framework Foundation"
    "-framework AppKit"
    "-framework CoreGraphics"
    "-framework CoreText"
    "-framework CoreVideo"
    "-framework ApplicationServices"
    "-framework Carbon"
    "-framework ColorSync"
    "-framework CoreServices"
    objc
    iconv
  )
elseif(WIN32)
  list(APPEND FORGEAX_PLATFORM_SYS_LIBS
    winmm dbghelp shlwapi ws2_32 user32 gdi32 bcrypt d3d12 dxgi ole32 advapi32 ntdll userenv imm32 dwmapi uxtheme psapi shell32
  )
else()
  list(APPEND FORGEAX_PLATFORM_SYS_LIBS pthread dl m)
endif()

target_link_libraries(forgeax_v8_host_core
  PUBLIC
    ${V8_SDK_LIBRARIES}
    "${FORGEAX_NATIVE_LIB}"
    ${FORGEAX_PLATFORM_SYS_LIBS}
)

# ---------------------------------------------------------------------------
# Target Output per Platform
# ---------------------------------------------------------------------------
if(ANDROID)
  # Android shared library loaded by ForgeaxGameActivity (16 KB ELF page alignment + c++_shared).
  # Hide all non-JNI symbols (`--exclude-libs,ALL` + `-fvisibility=hidden`) and fold identical
  # code sections (`--icf=safe`) to minimize `.dynsym`/`.text` footprint in Release APKs.
  add_library(forgeax_v8_host SHARED src/android_jni.cc)
  target_compile_options(forgeax_v8_host PRIVATE -fvisibility=hidden -fno-rtti)
  target_link_libraries(forgeax_v8_host PRIVATE forgeax_v8_host_core)
  target_link_options(forgeax_v8_host PRIVATE
    "-Wl,-z,max-page-size=16384"
    "-Wl,-z,common-page-size=16384"
    "-Wl,--gc-sections"
    "-Wl,--exclude-libs,ALL"
    "-Wl,--icf=safe"
  )
elseif(IOS)
  # iOS static library linked into Xcode app alongside libwee8.a & libforgeax_native.ios-arm64.a
  add_library(forgeax_v8_host STATIC src/ios_host_bridge.mm)
  target_compile_options(forgeax_v8_host PRIVATE -fobjc-arc)
  target_link_libraries(forgeax_v8_host PUBLIC forgeax_v8_host_core)
else()
  # Desktop CLI executable (`forgeax-v8-host`) for macOS / Linux / Windows
  if(APPLE)
    set(FORGEAX_DESKTOP_HTTP_SRC src/desktop_http_apple.mm)
  elseif(WIN32)
    set(FORGEAX_DESKTOP_HTTP_SRC src/desktop_http_win.cc)
  else()
    set(FORGEAX_DESKTOP_HTTP_SRC src/desktop_http_stub.cc)
  endif()
  add_executable(forgeax-v8-host src/main_desktop.cc ${FORGEAX_DESKTOP_HTTP_SRC})
  if(APPLE)
    set_source_files_properties(src/desktop_http_apple.mm PROPERTIES COMPILE_FLAGS "-fobjc-arc")
  elseif(WIN32)
    target_link_libraries(forgeax-v8-host PRIVATE winhttp)
  endif()
  target_link_libraries(forgeax-v8-host PRIVATE forgeax_v8_host_core)

  # Opt-in C++ unit test verifying V8Host::PumpOnce() time-slices self-reposting V8 platform tasks.
  add_executable(forgeax-v8-host-pump-budget-test EXCLUDE_FROM_ALL test/test_pump_budget.cc)
  target_link_libraries(forgeax-v8-host-pump-budget-test PRIVATE forgeax_v8_host_core)

  add_executable(forgeax-v8-host-touch-test EXCLUDE_FROM_ALL test/test_touch_bridge.cc)
  target_link_libraries(forgeax-v8-host-touch-test PRIVATE forgeax_v8_host_core)

  add_executable(forgeax-v8-host-owned-bytes-test EXCLUDE_FROM_ALL test/test_owned_bytes.cc)
  target_link_libraries(forgeax-v8-host-owned-bytes-test PRIVATE forgeax_v8_host_core)

  if(APPLE)
    target_link_options(forgeax_v8_host_core INTERFACE "-Wl,-dead_strip")
    if(FORGEAX_ALLOW_NAPI_UNDEFINED)
      # Permits linking against a dual-mode libforgeax_native.darwin-*.a built with napi-binding;
      # pure --c-abi-only archives do not require dynamic_lookup.
      target_link_options(forgeax-v8-host PRIVATE "-Wl,-undefined,dynamic_lookup")
      target_link_options(forgeax-v8-host-pump-budget-test PRIVATE "-Wl,-undefined,dynamic_lookup")
      target_link_options(forgeax-v8-host-touch-test PRIVATE "-Wl,-undefined,dynamic_lookup")
      target_link_options(forgeax-v8-host-owned-bytes-test PRIVATE "-Wl,-undefined,dynamic_lookup")
    endif()
  elseif(WIN32)
    # Stage Windows SDK dxcompiler.dll + dxil.dll next to forgeax-v8-host.exe so DX12
    # uses DXC (SM 6.x) even on end-user machines without the Windows SDK installed.
    file(GLOB _FORGEAX_WIN_DXC_CANDIDATES "C:/Program Files (x86)/Windows Kits/10/bin/*/x64/dxcompiler.dll")
    if(_FORGEAX_WIN_DXC_CANDIDATES)
      list(SORT _FORGEAX_WIN_DXC_CANDIDATES ORDER DESCENDING)
      list(GET _FORGEAX_WIN_DXC_CANDIDATES 0 _FORGEAX_WIN_DXC_DLL)
      get_filename_component(_FORGEAX_WIN_DXC_DIR "${_FORGEAX_WIN_DXC_DLL}" DIRECTORY)
      add_custom_command(TARGET forgeax-v8-host POST_BUILD
        COMMAND ${CMAKE_COMMAND} -E copy_if_different "${_FORGEAX_WIN_DXC_DLL}" "$<TARGET_FILE_DIR:forgeax-v8-host>/dxcompiler.dll"
        COMMENT "Staging dxcompiler.dll beside forgeax-v8-host.exe for DX12 DXC"
      )
      if(EXISTS "${_FORGEAX_WIN_DXC_DIR}/dxil.dll")
        add_custom_command(TARGET forgeax-v8-host POST_BUILD
          COMMAND ${CMAKE_COMMAND} -E copy_if_different "${_FORGEAX_WIN_DXC_DIR}/dxil.dll" "$<TARGET_FILE_DIR:forgeax-v8-host>/dxil.dll"
          COMMENT "Staging dxil.dll beside forgeax-v8-host.exe for DX12 DXC"
        )
      endif()
    endif()
  elseif(UNIX)
    target_link_options(forgeax-v8-host PRIVATE "-Wl,--gc-sections")
    target_link_options(forgeax-v8-host-pump-budget-test PRIVATE "-Wl,--gc-sections")
    target_link_options(forgeax-v8-host-touch-test PRIVATE "-Wl,--gc-sections")
    target_link_options(forgeax-v8-host-owned-bytes-test PRIVATE "-Wl,--gc-sections")
  endif()
endif()
