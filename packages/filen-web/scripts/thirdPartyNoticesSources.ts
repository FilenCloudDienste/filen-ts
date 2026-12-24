import { readFileSync } from "node:fs"
import { gitIn, pinnedHeifDecoderNotices, readJson, vendoredNotice, type CollectedNotice } from "@filen/shared/tooling"

// The parts of the notices generator (generateThirdPartyNotices.ts) its tests run without a filen-rs checkout. Paths are
// relative to the package root.

/** Throws when `pkg` is installed at another version than the one its hand-read `pins` were read for. */
export function assertInstalledVersion(pkg: string, version: string, pins: string): void {
	const installed = readJson(`node_modules/${pkg}/package.json`)?.["version"]

	if (installed !== version) {
		throw new Error(`${pkg} is installed at ${String(installed)}, its ${pins} are read for ${version}: read them again`)
	}
}

/**
 * What filen-rs's heif-decoder feature links into the SDK's WebAssembly module (the page's: the service worker's build
 * has the feature too, but nothing in it reaches the decoders, so its module contains none of this) beside the crates
 * of its Cargo.lock: its decoder submodules, and the C library of the wasi-sdk its release workflow installs. That is
 * wasi-libc, whose musl (MIT) and cloudlibc (BSD-2-Clause) parts keep their own licenses. Its other third-party parts
 * need no notice: dlmalloc is CC0, emmalloc (MIT) is not in the release's libc.a, and nothing refers to its musl-fts
 * (BSD-3-Clause), so that is not linked. wasi-libc's own code and wasi-sdk's libc++, libc++abi and compiler-rt are under
 * LLVM's exception to Apache-2.0, which asks no attribution of an object form.
 */
const SDK_WASM = "sdk-rs_bg.wasm"
const FILEN_RS_RELEASE_WORKFLOW = ".github/workflows/npm-publish.yml"
const WASI_SDK_VERSION = "33.0"
// The wasi-libc commit that release's VERSION file names.
const WASI_LIBC_COMMIT = "161b3195fc25"
const WASI_LIBC_REPOSITORY = "https://github.com/WebAssembly/wasi-libc"
const WASI_LIBC_LICENSES = "scripts/licenses/wasi-libc"

/** `filenRs` is the checkout and the ref the SDK's crates were read at (filenRsReleaseLock). */
export function sdkWasmNotices(
	filenRs: { readonly path: string; readonly ref: string },
	sdkVersion: string,
	git: typeof gitIn = gitIn
): CollectedNotice<"vendored">[] {
	const { path, ref } = filenRs
	const commit = git(path, ["rev-parse", `${ref.replace(/^worktree@/, "")}^{commit}`]).trim()
	const linkedInto = `Linked statically into ${SDK_WASM}, the WebAssembly module of @filen/sdk-rs ${sdkVersion}`
	const wasiSdk = /\/wasi-sdk-(\d+\.\d+)-/.exec(git(path, ["show", `${commit}:${FILEN_RS_RELEASE_WORKFLOW}`]))?.[1]

	if (wasiSdk !== WASI_SDK_VERSION) {
		throw new Error(
			`filen-rs ${ref} is built with wasi-sdk ${String(wasiSdk)}, its wasi-libc is read for ${WASI_SDK_VERSION}: read it again`
		)
	}

	return [
		...pinnedHeifDecoderNotices(
			path,
			commit,
			source => `${linkedInto}, which filen-rs's heif-decoder feature builds with it: ${source}, the release ${ref}.`,
			git
		).map(({ notice }) => notice),
		vendoredNotice(
			{
				name: "wasi-libc",
				version: `git ${WASI_LIBC_COMMIT}`,
				license: "MIT AND BSD-2-Clause",
				copyright: [
					"Copyright © 2005-2020 Rich Felker, et al.",
					"Copyright (c) 2015-2017 Nuxi (https://nuxi.nl/) and contributors."
				],
				repository: WASI_LIBC_REPOSITORY,
				terms: [
					`The C library of wasi-sdk ${WASI_SDK_VERSION}, with its musl and cloudlibc parts, whose licenses follow. ${linkedInto}. Source: ${WASI_LIBC_REPOSITORY}/tree/${WASI_LIBC_COMMIT}.`,
					...["musl-COPYRIGHT", "cloudlibc-LICENSE"].map(file => readFileSync(`${WASI_LIBC_LICENSES}/${file}`, "utf8"))
				]
			},
			"vendored"
		)
	]
}

/**
 * libheif-js (LGPL-3.0, described with the npm tree) is an Emscripten build of libheif with libde265 linked in, by
 * libheif's build-emscripten.sh at the release tag, whose AV1 and JPEG 2000 decoders are off by default. The package
 * names neither library's holder and does not mention libde265; its LICENSE is libheif's, whose license texts are
 * libde265's too.
 */
const LIBHEIF_JS_VERSION = "1.23.5"
// The workflow of the build it repackages (EMSCRIPTEN_VERSION).
const LIBHEIF_JS_BUILD = `https://github.com/catdad-experiments/libheif-emscripten/tree/v${LIBHEIF_JS_VERSION}`
const LIBHEIF_JS_EMSCRIPTEN = "3.1.61"
const EMSCRIPTEN_LICENSES = "src/vendor/ffmpeg-decoders/licenses"
const LIBHEIF_JS_LIBRARIES = [
	{
		name: "libheif",
		version: "1.23.5",
		copyright: "Copyright (c) 2017-2025 Dirk Farin <dirk.farin@gmail.com>",
		licensing: ""
	},
	{
		name: "libde265",
		version: "1.0.15",
		copyright: "Copyright (c) 2013-2014 struktur AG, Dirk Farin <farin@struktur.de>",
		licensing:
			" libde265 is under the same license as libheif, the GNU Lesser General Public License, version 3 or later: its text follows as in libheif's license file."
	}
]

export function libheifJsNotices(): CollectedNotice<"vendored">[] {
	assertInstalledVersion("libheif-js", LIBHEIF_JS_VERSION, "library pins")

	const license = readFileSync("node_modules/libheif-js/libheif-wasm/LICENSE", "utf8")

	const runtime = `linked into libheif-js ${LIBHEIF_JS_VERSION}'s WebAssembly module`
	const libraries = LIBHEIF_JS_LIBRARIES.map(({ name, version, copyright, licensing }) => {
		const repository = `https://github.com/strukturag/${name}`
		const source = `${repository}/tree/v${version}`

		return vendoredNotice(
			{
				name,
				// The SDK's module links its own copies, which can be the same release.
				version: `${version} (libheif-js)`,
				license: "LGPL-3.0-or-later",
				copyright: [copyright, `and the other copyright holders named in the source files at ${source}`],
				repository,
				terms: [
					`${name} ${version}, compiled into libheif-js ${LIBHEIF_JS_VERSION}'s WebAssembly module, which decodes HEIC images. Source: ${source}, built by ${LIBHEIF_JS_BUILD} with Emscripten ${LIBHEIF_JS_EMSCRIPTEN}.${licensing}`,
					license
				]
			},
			"vendored"
		)
	})

	return [
		...libraries,
		vendoredNotice(
			{
				name: "Emscripten",
				version: LIBHEIF_JS_EMSCRIPTEN,
				license: "MIT OR NCSA",
				copyright: ["Copyright (c) 2010-2014 Emscripten authors"],
				repository: "https://github.com/emscripten-core/emscripten",
				terms: [`The Emscripten runtime, ${runtime}.`, readFileSync(`${EMSCRIPTEN_LICENSES}/emscripten-LICENSE`, "utf8")]
			},
			"vendored"
		),
		vendoredNotice(
			{
				name: "musl",
				version: `Emscripten ${LIBHEIF_JS_EMSCRIPTEN}`,
				license: "MIT",
				copyright: ["Copyright © 2005-2020 Rich Felker, et al."],
				repository: "https://git.musl-libc.org/cgit/musl",
				terms: [
					`The musl C library, as bundled with Emscripten ${LIBHEIF_JS_EMSCRIPTEN}, ${runtime}.`,
					readFileSync(`${EMSCRIPTEN_LICENSES}/musl-COPYRIGHT`, "utf8")
				]
			},
			"vendored"
		)
	]
}
