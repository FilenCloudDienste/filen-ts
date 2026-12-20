# @filen/desktop

The Filen desktop app (4.x): an Electron shell around the [filen-web](../filen-web) build. On top of the web app it adds sync (the `@filen/sdk-rs` Node-API addon in a utility process), network drives and servers through rclone, on macOS 14 and later, Filen in Finder (a File Provider extension), and, on Windows 10 version 2004 and later, Filen in File Explorer (a Cloud Files sync root kept by a helper process). It updates installed 3.x clients in place through the same update feed.

Agent-facing notes (packaging internals, the 3.x migration, signing order) are in [CLAUDE.md](CLAUDE.md).

## Requirements

| Tool    | Version                                                                                                                                                                                       |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node    | >= 24                                                                                                                                                                                         |
| pnpm    | >= 12                                                                                                                                                                                         |
| macOS   | Xcode and the Rust toolchain `filen-rs` pins, for the File Provider (see [Building](#building))                                                                                               |
| Windows | The Rust toolchain `filen-rs` pins, cmake, clang, meson, ninja, nasm (x64) and LLVM's clang-cl with an aarch64 Rust toolchain (arm64), for the Cloud Files helper (see [Building](#building)) |

## Development

Install once at the repo root (`pnpm install`); these run from this directory.

| Command             | Description                                                                                                                                                     |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm run dev`      | Stage this machine's addons, bundle, then run filen-web's Vite dev server with Electron on top: the page hot-reloads, main and preload need a restart           |
| `pnpm run dev:dist` | Same staging and bundle, then Electron serving the built `../filen-web/dist` (or `FILEN_DESKTOP_WEB_DIST`) with the deployment's headers. Build filen-web first |
| `pnpm run build`    | Bundle main, preload and the native host into `dist/` (esbuild)                                                                                                 |

## Building

`pnpm run dist` packages the app for the host OS into `release/` (extra arguments go to electron-builder, e.g. `pnpm run dist -- --mac dir`). It needs a filen-web build and never publishes.

On macOS the package includes the File Provider extension, built from the `filen-ios-file-provider/` and `filen-rs/` submodules with Xcode and the Rust toolchain `filen-rs` pins (`aarch64-apple-darwin` and `x86_64-apple-darwin` targets):

```bash
git submodule update --init -- packages/filen-desktop/filen-ios-file-provider packages/filen-desktop/filen-rs
```

Set `FILEN_DESKTOP_FP_APPEX` to an already built `FilenFileProvider.appex` to skip that build. Without the submodules or the override, the macOS package fails.

On Windows the package includes the Cloud Files helper `filen-cloud-files.exe`, built from the `filen-rs/` submodule (crate `filen-cloud-files`, feature `heif-decoder` for HEIC, HEIF and AVIF thumbnails) with the Rust toolchain it pins (`x86_64-pc-windows-msvc` and `aarch64-pc-windows-msvc` targets). The feature compiles filen-rs's vendored libheif, libde265 and dav1d, from filen-rs's own submodules, with cmake, clang, meson, ninja and, for x64, nasm (for arm64, an aarch64 Rust toolchain, meson 0.58 or newer and LLVM's clang-cl and lld-link on PATH, with which dav1d is compiled), and only for the machine it runs on: the arm64 helper is built on Windows on Arm (`node scripts/buildCloudFiles.ts --arch=arm64`; in CI the `cloud-files-arm64` job on `windows-11-arm`). Set `FILEN_DESKTOP_CLOUD_FILES_EXE_X64` or `FILEN_DESKTOP_CLOUD_FILES_EXE_ARM64` to a helper built that way, with the stamp of its build (`build/cloudFiles/stamp`) beside it as `<exe>.stamp`, to package it instead of building that architecture, and `FILEN_DESKTOP_CLOUD_FILES_RS` to another filen-rs checkout to build from it. Without the crate or a prebuilt helper, the Windows package fails.

```bash
git submodule update --init -- packages/filen-desktop/filen-rs
git -C packages/filen-desktop/filen-rs submodule update --init -- heif-decoder/deps
```

Filen in File Explorer runs only while the app runs: with the app quit, opening a file that is not downloaded yet fails with Windows error 362 ("The cloud file provider is not running"); downloaded files open as usual.

Signing out, setting an app lock or signing in to another account removes the Filen directory from File Explorer, keeping beside it what had not reached the drive. When that cannot finish (changed files that are not all on this computer and cannot be downloaded, offline; or the helper failed), the helper holds the directory: it stays listed in File Explorer, but no program can open its files that are not on this computer until it is removed or its user signs in again, and its changes keep uploading with the session it had (which goes at once when the removal failed for any other reason). The app tries again every few minutes and at the next start, and its Filen in File Explorer page says so and offers the signed-in account to remove its own directory anyway: what had not reached the drive is then kept in a directory beside it (changed files only partly downloaded saved incomplete and listed in a text file there), downloaded copies of files the drive has are deleted, and what of those changed files was never downloaded, and deletes and renames not carried to the drive yet, are lost.

Uninstalling (never an update) removes Filen in File Explorer for every Windows user of the computer who is signed in, whoever runs the uninstaller (a deployment tool runs it as SYSTEM; without Windows PowerShell, or for an install made for one user only, only the uninstalling user's): the helper runs as each of those users, without administrator rights, unregisters their Filen directory, keeps beside it what had not reached the drive, and removes its File Explorer entries, its data and its stored key (a small index of what was kept stays). A signed-out user's Filen directory stays registered with their data, as nothing can run as them; so does a directory with changed files that are not all on this computer, as nothing can download them during an uninstall. Meanwhile, files in it that are not on this computer cannot be opened. The uninstaller's log says what was done for each user.

## Verify

| Command              | Description                                         |
| -------------------- | --------------------------------------------------- |
| `pnpm run lint`      | oxlint plus an oxfmt format check                   |
| `pnpm run format`    | Format the package with oxfmt                       |
| `pnpm run typecheck` | `tsc -b --noEmit` over the solution `tsconfig.json` |
| `pnpm test`          | Unit tests (Vitest, `src/tests/*.test.ts`)          |
| `pnpm run verify`    | All three, as CI runs them                          |

## Release

A `filen-desktop@<version>` tag matching `package.json`'s version runs [`release-desktop.yml`](../../.github/workflows/release-desktop.yml): signed builds for every platform, end-to-end install and update tests ([`desktop-e2e.yml`](../../.github/workflows/desktop-e2e.yml), also nightly), then the update feed. [`build-desktop.yml`](../../.github/workflows/build-desktop.yml) packs an unsigned Linux build on every change.

A release publishes to two places: the GitHub release (every artifact plus `SHA256SUMS`) and the update feed on Cloudflare R2, served at releases.filen.io. [`scripts/uploadFeed.sh`](scripts/uploadFeed.sh) is the feed's only upload path: it stores the version under `desktop/releases/<version>/`, checks it against `SHA256SUMS`, and writes the `desktop/current.json` pointer last; `desktop/latest/<artifact>` redirects to the pointed version's copy. [`rollout-desktop.yml`](../../.github/workflows/rollout-desktop.yml) stages or pauses the live version, or rolls back or promotes to another version stored on R2, by rewriting only that pointer; every mode reads the version's manifests from R2, never from the GitHub release. Installs that already downloaded a version the feed no longer offers drop it at their next hourly check.

## Test build

[`desktop-test-build.yml`](../../.github/workflows/desktop-test-build.yml) builds every format the release builds, unsigned (ad-hoc signed on macOS), on every commit to main, and replaces the assets of the rolling release `desktop-test-latest` (never marked Latest or Pre-release, like every release here). `FILEN_DESKTOP_VARIANT=test` selects its identity ([`src/shared/desktopVariant.ts`](src/shared/desktopVariant.ts)): "Filen Test", `io.filen.desktop.test`, its own data directory, keychain entries, install location and Linux package, so it installs beside Filen without touching it. It never updates itself, ships neither Filen in Finder nor Filen in File Explorer, and its version is `<version>-test.<run number>`. Unset, every build is the release.

## Layout

| Path                   | What                                                                                                                             |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `src/main/`            | Electron main: window, tray, menu, updater, session vault, app lock, 3.x migration, `mounts/` (rclone), `sync/`, `fileProvider/` |
| `src/native/`          | The native host: a utility process running the sync engine on the sdk-rs addon                                                   |
| `src/preload/`         | The preload exposing `window.desktop`; its contract is `@filen/shared/desktop`                                                   |
| `src/shared/`          | IPC channel names and the main ↔ native-host protocol                                                                            |
| `native/fileProvider/` | Swift Node-API addon for the File Provider                                                                                       |
| `native/mac/`          | Swift Node-API addon for macOS: quarantine for downloads                                                                         |
| `native/shared/`       | Node-API module map and helpers the Swift addons share                                                                           |
| `scripts/`             | Build, dev, staging, packaging and update-feed scripts; `scripts/ci/` holds the e2e tests                                        |
| `electron-builder.ts`  | Packaging config                                                                                                                 |

The renderer is filen-web itself; desktop-only UI lives there behind `window.desktop`.
