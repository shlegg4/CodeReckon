# ReckonLens

ReckonLens is a VS Code extension that runs a native sidecar parser and displays architecture metrics as lightweight CodeLens annotations.

The extension frontend is TypeScript. The parser sidecar is a native C++ executable named `reckoner` built with CMake, tree-sitter, and the tree-sitter C++ grammar.

## Repository Layout

```text
.
├── CMakeLists.txt          # Native sidecar build
├── src/
│   ├── extension.ts        # VS Code extension entry point
│   └── main.cpp            # Native parser CLI
├── bin/                    # Published native binaries
│   ├── win32/reckoner.exe
│   └── darwin/
│       ├── reckoner-arm64
│       └── reckoner-x64
├── out/                    # Compiled extension JavaScript
├── package.json            # VS Code extension manifest
└── tsconfig.json
```

## Prerequisites

- Node.js and npm
- VS Code
- CMake 3.20 or newer
- A native compiler:
  - macOS: Xcode Command Line Tools
  - Windows: Visual Studio Build Tools with MSVC

## Install Extension Dependencies

```sh
npm install
```

Compile the extension frontend:

```sh
npm run compile
```

For active development:

```sh
npm run watch
```

## Build The Native Sidecar

The CMake build fetches tree-sitter and tree-sitter-cpp with `FetchContent`.

### macOS Apple Silicon

```sh
cmake -S . -B build/darwin-arm64 -DCMAKE_BUILD_TYPE=Release -DCMAKE_OSX_ARCHITECTURES=arm64
cmake --build build/darwin-arm64 --config Release
mkdir -p bin/darwin
cp build/darwin-arm64/reckoner bin/darwin/reckoner-arm64
chmod +x bin/darwin/reckoner-arm64
```

### macOS Intel

```sh
cmake -S . -B build/darwin-x64 -DCMAKE_BUILD_TYPE=Release -DCMAKE_OSX_ARCHITECTURES=x86_64
cmake --build build/darwin-x64 --config Release
mkdir -p bin/darwin
cp build/darwin-x64/reckoner bin/darwin/reckoner-x64
chmod +x bin/darwin/reckoner-x64
```

### Windows x64

From a Visual Studio developer shell:

```powershell
cmake -S . -B build\win32-x64 -A x64
cmake --build build\win32-x64 --config Release
New-Item -ItemType Directory -Force bin\win32
Copy-Item build\win32-x64\Release\reckoner.exe bin\win32\reckoner.exe
```

## Run The Extension Locally

1. Open this repository in VS Code.
2. Build the native binary for your platform and place it under `bin/` as described above.
3. Run `npm install`.
4. Run `npm run compile`.
5. Press `F5` and select `Run ReckonLens Extension`.
6. Open a C++ or TypeScript file in the Extension Development Host.
7. Save the file or run `ReckonLens: Analyze Active File`.

The extension analyzes files only on open and save, not on every keystroke.

## Sidecar Contract

The extension executes the platform binary with the target file path as its only argument:

```sh
reckoner path/to/source.cpp
```

The process must write JSON to stdout and diagnostics to stderr.

Current CodeLens rendering expects either a top-level array:

```json
[
  {
    "lineNumber": 12,
    "lcomScore": 0.85,
    "dependencies": ["Foo", "Bar"]
  }
]
```

or an object containing a `metrics` array:

```json
{
  "metrics": [
    {
      "lineNumber": 12,
      "lcomScore": 0.85,
      "dependencies": 2
    }
  ]
}
```

## Packaging

The extension manifest includes `bin/**` in the published package. Before packaging, make sure all required native binaries exist:

```text
bin/win32/reckoner.exe
bin/darwin/reckoner-arm64
bin/darwin/reckoner-x64
```

