cmake_minimum_required(VERSION 3.20)

if(CMAKE_HOST_APPLE AND NOT DEFINED CMAKE_OSX_ARCHITECTURES)
    # Produces an Apple Silicon binary on M1/M2 hosts while remaining overrideable:
    # cmake -S . -B build -DCMAKE_OSX_ARCHITECTURES=arm64
    set(CMAKE_OSX_ARCHITECTURES "arm64" CACHE STRING "Build architecture for macOS")
endif()

project(reckoner
    VERSION 0.1.0
    LANGUAGES C CXX
)

include(FetchContent)

set(CMAKE_C_STANDARD 11)
set(CMAKE_C_STANDARD_REQUIRED ON)
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

FetchContent_Declare(
    tree_sitter
    GIT_REPOSITORY https://github.com/tree-sitter/tree-sitter.git
    # v0.21.1 exists as an npm package version, but not as a git tag.
    # v0.22.0 supports ABI language version 14, matching tree-sitter-cpp v0.22.2.
    GIT_TAG v0.22.0
    GIT_SHALLOW TRUE
    SOURCE_SUBDIR cmake-populate-only
)

FetchContent_Declare(
    tree_sitter_cpp
    GIT_REPOSITORY https://github.com/tree-sitter/tree-sitter-cpp.git
    GIT_TAG v0.22.2
    GIT_SHALLOW TRUE
    SOURCE_SUBDIR cmake-populate-only
)

FetchContent_MakeAvailable(tree_sitter tree_sitter_cpp)

add_library(tree-sitter STATIC
    ${tree_sitter_SOURCE_DIR}/lib/src/lib.c
)

target_include_directories(tree-sitter
    PUBLIC
        ${tree_sitter_SOURCE_DIR}/lib/include
    PRIVATE
        ${tree_sitter_SOURCE_DIR}/lib/src
)

add_library(tree-sitter-cpp STATIC
    ${tree_sitter_cpp_SOURCE_DIR}/src/parser.c
    ${tree_sitter_cpp_SOURCE_DIR}/src/scanner.c
)

target_include_directories(tree-sitter-cpp
    PUBLIC
        ${tree_sitter_SOURCE_DIR}/lib/include
    PRIVATE
        ${tree_sitter_cpp_SOURCE_DIR}/src
)

target_link_libraries(tree-sitter-cpp
    PUBLIC tree-sitter
)

add_executable(reckoner
    src/main.cpp
)

target_link_libraries(reckoner
    PRIVATE tree-sitter-cpp
)

if(MSVC)
    target_compile_options(reckoner PRIVATE /W4 /permissive- /O2)
elseif(CMAKE_CXX_COMPILER_ID MATCHES "Clang|GNU")
    target_compile_options(reckoner PRIVATE -Wall -Wextra -Wpedantic -O3)
endif()

# Build:
#   cmake -S . -B build -DCMAKE_BUILD_TYPE=Release
#   cmake --build build --config Release
#
# Run:
#   ./build/reckoner path/to/file.cpp
