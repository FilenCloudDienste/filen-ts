import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { HEIF_DECODERS } from "@filen/shared/tooling"

const { assertInstalledVersion, libheifJsNotices, sdkWasmNotices } = await import("../../scripts/thirdPartyNoticesSources")

// The parts of the notices generator that run without a filen-rs checkout: git answers from a fixture.

const COMMIT = "f".repeat(40)
const PINS: Record<string, string> = { libheif: "a".repeat(40), libde265: "b".repeat(40), dav1d: "c".repeat(40) }
const FILES: Record<string, string> = {
	[`${COMMIT}:.gitmodules`]: Object.keys(PINS)
		.map(name => `[submodule "${name}"]\n\tpath = heif-decoder/deps/${name}\n\turl = https://github.com/upstream/${name}.git\n`)
		.join(""),
	[`${COMMIT}:.github/workflows/npm-publish.yml`]:
		"curl https://github.com/x/releases/download/wasi-sdk-33/wasi-sdk-33.0-arm64-macos.tar.gz",
	[`${PINS["libheif"] ?? ""}:COPYING`]: "GNU LESSER GENERAL PUBLIC LICENSE",
	[`${PINS["libheif"] ?? ""}:CMakeLists.txt`]: "project(libheif LANGUAGES C CXX VERSION 1.23.1)",
	[`${PINS["libheif"] ?? ""}:libheif/api/libheif/heif.h`]: "/*\n * Copyright (c) 2017 Heif Holder\n */",
	[`${PINS["libde265"] ?? ""}:COPYING`]: "GNU LESSER GENERAL PUBLIC LICENSE",
	[`${PINS["libde265"] ?? ""}:CMakeLists.txt`]: "project (libde265\n  VERSION 1.0.16)",
	[`${PINS["libde265"] ?? ""}:libde265/de265.h`]: "/*\n * Copyright (c) 2013 Hevc Holder\n */",
	[`${PINS["dav1d"] ?? ""}:COPYING`]: "Copyright © 2018, Av1 Holder\nAll rights reserved.\n\nRedistribution and use are permitted.",
	[`${PINS["dav1d"] ?? ""}:meson.build`]: "project('dav1d', ['c'],\n    version: '1.5.5')"
}

function fakeGit(overrides: Record<string, string> = {}, pins = PINS) {
	return (_checkout: string, args: string[]): string => {
		const [command = "", argument = ""] = args

		if (command === "rev-parse" && argument === "filen-js@9.9.9^{commit}") return `${COMMIT}\n`

		if (command === "ls-tree") {
			return Object.entries(pins)
				.map(([name, pin]) => `160000 commit ${pin}\theif-decoder/deps/${name}\n`)
				.join("")
		}

		if (command === "cat-file") return ""

		const text = overrides[argument] ?? FILES[argument]

		if (command !== "show" || text === undefined) throw new Error(`unexpected git ${args.join(" ")}`)

		return text
	}
}

const filenRs = { path: "/filen-rs", ref: "filen-js@9.9.9" }

describe("sdkWasmNotices", () => {
	it("describes every decoder the SDK's module links, at the release's pins, with the release's tag and commit", () => {
		const notices = sdkWasmNotices(filenRs, "9.9.9", fakeGit())

		expect(notices.map(({ name, version, license }) => [name, version, license])).toEqual([
			["libheif", "1.23.1", "LGPL-3.0-or-later"],
			["libde265", "1.0.16", "LGPL-3.0-or-later"],
			["dav1d", "1.5.5", "BSD-2-Clause"],
			["wasi-libc", "git 161b3195fc25", "MIT AND BSD-2-Clause"]
		])
		expect(notices.slice(0, 3).map(notice => notice.copyright[0])).toEqual([
			"Copyright (c) 2017 Heif Holder",
			"Copyright (c) 2013 Hevc Holder",
			"Copyright © 2018, Av1 Holder"
		])

		for (const { name } of HEIF_DECODERS) {
			const terms = notices.find(notice => notice.name === name)?.terms.join("\n")

			expect(terms, name).toContain("sdk-rs_bg.wasm, the WebAssembly module of @filen/sdk-rs 9.9.9")
			expect(terms, name).toContain(`https://github.com/upstream/${name}/tree/${PINS[name] ?? ""}`)
			expect(terms, name).toContain(`/filen-rs/tree/${COMMIT}, the release filen-js@9.9.9`)
		}

		const libc = notices[3]?.terms.join("\n")

		expect(libc).toContain("musl as a whole is licensed under the following standard MIT license")
		expect(libc).toContain("Redistributions in binary form must reproduce the above copyright")
	})

	it("refuses a decoder submodule the table does not list, and a release built with another wasi-sdk", () => {
		expect(() => sdkWasmNotices(filenRs, "9.9.9", fakeGit({}, { ...PINS, x265: "d".repeat(40) }))).toThrow("heif-decoder/deps/x265")
		expect(() =>
			sdkWasmNotices(
				filenRs,
				"9.9.9",
				fakeGit({ [`${COMMIT}:.github/workflows/npm-publish.yml`]: "/wasi-sdk-34/wasi-sdk-34.0-arm64-macos.tar.gz" })
			)
		).toThrow("wasi-sdk 34.0")
	})
})

describe("libheifJsNotices", () => {
	it("names libheif and the libde265 in the installed libheif-js, at the releases its module states", () => {
		const libraries = libheifJsNotices().filter(notice => notice.license === "LGPL-3.0-or-later")
		const wasm = readFileSync("node_modules/libheif-js/libheif-wasm/libheif.wasm", "latin1")

		expect(libraries.map(notice => notice.name)).toEqual(["libheif", "libde265"])

		for (const { name, version, copyright, terms } of libraries) {
			// Another key than the SDK's own copy of the same release has.
			const release = /^(\S+) \(libheif-js\)$/.exec(version)?.[1]

			expect(release, name).toBeDefined()
			expect(wasm.includes(`\0${release ?? ""}\0`), `${name} ${version}`).toBe(true)
			expect(copyright[0], name).toMatch(/Dirk Farin/)
			expect(terms.join("\n"), name).toContain("GNU LESSER GENERAL PUBLIC LICENSE")
		}

		// The package's license file opens with a statement about libheif alone.
		expect(libraries[1]?.terms[0]).toContain("libde265 is under the same license as libheif")
	})
})

describe("assertInstalledVersion", () => {
	it("refuses a package installed at another version than its pins were read for", () => {
		const { version } = JSON.parse(readFileSync("node_modules/mupdf/package.json", "utf8")) as { version: string }

		expect(() => {
			assertInstalledVersion("mupdf", version, "library pins")
		}).not.toThrow()
		expect(() => {
			assertInstalledVersion("mupdf", "0.0.0", "library pins")
		}).toThrow(`mupdf is installed at ${version}, its library pins are read for 0.0.0`)
	})
})
