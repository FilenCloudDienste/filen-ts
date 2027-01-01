import { afterEach, describe, expect, it } from "vitest"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { crateNotices, heifDecoderNotices, pdfjsAssetNotices, symbolFontNotices } from "../../scripts/thirdPartyNoticesSources"

/**
 * The parts of the notices generator that can run without a native build: the committed payload needs a release
 * machine, so the crates and vendored components are checked against fixtures and the installed pdfjs-dist.
 */

const PDFJS_ROOT = path.join(__dirname, "..", "..", "node_modules", "pdfjs-dist")
const FILEN_RS_COMMIT = "f".repeat(40)
const PINS = { libheif: "a".repeat(40), libde265: "b".repeat(40), dav1d: "c".repeat(40) }

const LGPL = "* The library is distributed under the terms of the GNU Lesser General Public License.\n\nGNU LESSER GENERAL PUBLIC LICENSE\n"

const FILEN_RS_FILES: Record<string, string> = {
	".gitmodules": Object.keys(PINS)
		.map(name => `[submodule "${name}"]\n\tpath = heif-decoder/deps/${name}\n\turl = https://github.com/upstream/${name}.git\n`)
		.join(""),
	"heif-decoder/deps/libheif/COPYING": LGPL,
	"heif-decoder/deps/libheif/CMakeLists.txt": "project(libheif LANGUAGES C CXX VERSION 1.23.1)\n",
	"heif-decoder/deps/libheif/libheif/api/libheif/heif.h": "/*\n * HEIF codec.\n * Copyright (c) 2017 Heif Holder\n */\n",
	"heif-decoder/deps/libde265/COPYING": LGPL,
	"heif-decoder/deps/libde265/CMakeLists.txt": "project (libde265\n  VERSION 1.0.16)\n",
	"heif-decoder/deps/libde265/libde265/de265.h": "/*\n * Copyright (c) 2013 Hevc Holder\n */\n",
	"heif-decoder/deps/dav1d/COPYING": "Copyright © 2018, Av1 Holder\nAll rights reserved.\n\nRedistribution and use are permitted.\n",
	"heif-decoder/deps/dav1d/meson.build": "project('dav1d', ['c'],\n    version: '1.5.5')\n"
}

const submoduleStatus = (prefix = " ") =>
	Object.entries(PINS)
		.map(([name, pin]) => `${prefix}${pin} heif-decoder/deps/${name} (v1)\n`)
		.join("")

const dirs: string[] = []

function fixture(files: Record<string, string>): string {
	const root = mkdtempSync(path.join(tmpdir(), "mobile-notices-"))

	dirs.push(root)

	for (const [name, text] of Object.entries(files)) {
		mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
		writeFileSync(path.join(root, name), text)
	}

	return root
}

afterEach(() => {
	for (const dir of dirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true })
	}
})

describe("crateNotices", () => {
	const lock = [
		'[[package]]\nname = "filen-sdk-rs"\nversion = "0.5.0"\n',
		'[[package]]\nname = "ruzstd"\nversion = "0.9.2"\nsource = "git+https://github.com/o/zstd-rs?rev=abc#abcdef1234"\n'
	].join("\n")

	it("describes a crate cargo checked out from git", () => {
		const root = fixture({
			"abcdef1/Cargo.toml": '[workspace]\nmembers = ["ruzstd"]\n',
			"abcdef1/LICENSE": "MIT License\nCopyright (c) 2019 Someone\n\nPermission is hereby granted.",
			"abcdef1/ruzstd/Cargo.toml": '[package]\nname = "ruzstd"\nlicense = "MIT"\nrepository = "https://github.com/o/zstd-rs"\n'
		})

		expect(crateNotices(lock, [root])).toEqual([
			{
				name: "ruzstd",
				version: "0.9.2",
				license: "MIT",
				ecosystem: "rust",
				copyright: ["Copyright (c) 2019 Someone"],
				repository: "https://github.com/o/zstd-rs",
				texts: [],
				terms: ["MIT License\n\nPermission is hereby granted."]
			}
		])
	})

	it("lists a crate version locked from two sources once, and refuses sources that differ in attribution", () => {
		const locked = (source: string) => `[[package]]\nname = "mime"\nversion = "2.0.5"\nsource = "${source}"\n`
		const registry = locked("registry+https://github.com/rust-lang/crates.io-index")
		const git = locked("git+https://github.com/o/mime?rev=abc#abcdef1234")
		const fork = locked("git+https://github.com/p/mime?rev=012#0123456789")
		const manifest = '[package]\nname = "mime"\nlicense = "MIT"\n'
		const copies = (forkHolder: string) =>
			fixture({
				"abcdef1/Cargo.toml": manifest,
				"abcdef1/LICENSE": "Copyright (c) 2015 A\n\nPermission is hereby granted.",
				"0123456/Cargo.toml": manifest,
				"0123456/LICENSE": `Copyright (c) 2015 ${forkHolder}\n\nPermission is hereby granted.`
			})

		expect(crateNotices(registry + git, [fixture({ "mime-2.0.5/Cargo.toml": manifest, "abcdef1/Cargo.toml": manifest })])).toHaveLength(
			1
		)
		expect(crateNotices(git + fork, [copies("A")])).toHaveLength(1)
		expect(() => crateNotices(git + fork, [copies("B")])).toThrow(/mime-2\.0\.5 is locked twice/)
	})

	it("refuses a crate with no local source", () => {
		expect(() => crateNotices(lock, [fixture({})])).toThrow(/ruzstd-0\.9\.2.*cargo fetch/)
	})
})

describe("heifDecoderNotices", () => {
	it("describes each decoder at its pinned commit, with the filen-rs commit it was read from", () => {
		const notices = heifDecoderNotices(fixture(FILEN_RS_FILES), FILEN_RS_COMMIT, submoduleStatus())

		expect(notices.map(({ name, version, license, ecosystem }) => ({ name, version, license, ecosystem }))).toEqual([
			{ name: "libheif", version: "1.23.1", license: "LGPL-3.0-or-later", ecosystem: "vendored" },
			{ name: "libde265", version: "1.0.16", license: "LGPL-3.0-or-later", ecosystem: "vendored" },
			{ name: "dav1d", version: "1.5.5", license: "BSD-2-Clause", ecosystem: "vendored" }
		])
		expect(notices.map(notice => notice.copyright[0])).toEqual([
			"Copyright (c) 2017 Heif Holder",
			"Copyright (c) 2013 Hevc Holder",
			"Copyright © 2018, Av1 Holder"
		])
		expect(notices[0]?.terms[0]).toBe(LGPL.trim())
		expect(notices[2]?.terms[0]).toContain("Redistribution and use are permitted.")

		for (const [name, pin] of Object.entries(PINS)) {
			const provenance = notices.find(notice => notice.name === name)?.terms[1]

			expect(provenance).toContain(`https://github.com/upstream/${name}/tree/${pin}`)
			expect(provenance).toContain(`/filen-rs/tree/${FILEN_RS_COMMIT}`)
			expect(provenance).not.toContain("Windows")
		}
	})

	it("refuses submodules that are missing or not at their pin", () => {
		const root = fixture(FILEN_RS_FILES)

		expect(() => heifDecoderNotices(root, FILEN_RS_COMMIT, submoduleStatus("-"))).toThrow(/git submodule update --init/)
		expect(() => heifDecoderNotices(root, FILEN_RS_COMMIT, submoduleStatus("+"))).toThrow(/git submodule update --init/)
		expect(() => heifDecoderNotices(root, FILEN_RS_COMMIT, "")).toThrow(/git submodule update --init/)
	})

	it("refuses a decoder submodule the table does not list", () => {
		const status = `${submoduleStatus()} ${"d".repeat(40)} heif-decoder/deps/x265 (v1)\n`

		expect(() => heifDecoderNotices(fixture(FILEN_RS_FILES), FILEN_RS_COMMIT, status)).toThrow("heif-decoder/deps/x265")
	})
})

describe("pdfjsAssetNotices", () => {
	const text = (name: string) => readFileSync(path.join(PDFJS_ROOT, name), "utf8").trim()

	it("describes every asset family the PDF viewer embeds, with the license files pdfjs-dist ships for it", () => {
		const { version } = JSON.parse(text("package.json")) as { version: string }
		const notices = pdfjsAssetNotices(PDFJS_ROOT)

		expect(
			notices.map(notice => ({
				name: notice.name,
				license: notice.license,
				copyright: notice.copyright,
				texts: notice.terms.slice(0, -1)
			}))
		).toEqual([
			{
				name: "Foxit fonts",
				license: "BSD-3-Clause",
				copyright: ["Copyright 2014 PDFium Authors. All rights reserved."],
				texts: [text("standard_fonts/LICENSE_FOXIT")]
			},
			{
				name: "Liberation fonts",
				license: "GPL-2.0-only with exceptions",
				copyright: ["Copyright © 2007-2011 Red Hat, Inc. All rights reserved."],
				texts: [text("standard_fonts/LICENSE_LIBERATION")]
			},
			{
				name: "JBIG2 decoder (PDFium)",
				license: "BSD-3-Clause AND Apache-2.0",
				copyright: ["Copyright 2014 The PDFium Authors", "Copyright 2026 Mozilla Foundation"],
				texts: [text("wasm/LICENSE_JBIG2"), text("wasm/LICENSE_PDFJS_JBIG2")]
			},
			{
				name: "OpenJPEG",
				license: "BSD-2-Clause",
				copyright: expect.arrayContaining([
					"Copyright (c) 2002-2014, Universite catholique de Louvain (UCL), Belgium",
					"Copyright (c) 2012, CS Systemes d'Information, France",
					"Copyright (c) 2024, Mozilla Foundation"
				]),
				texts: [text("wasm/LICENSE_OPENJPEG"), text("wasm/LICENSE_PDFJS_OPENJPEG")]
			},
			{
				name: "Adobe CMap resources",
				license: "BSD-3-Clause",
				copyright: ["Copyright 1990-2009 Adobe Systems Incorporated."],
				texts: [text("cmaps/LICENSE")]
			}
		])
		expect(notices.every(notice => notice.version === version && notice.ecosystem === "vendored")).toBe(true)
		// The whole agreement ships, the GPL text it refers to included.
		expect(notices[1]?.terms[0]).toContain("GNU GENERAL PUBLIC LICENSE")
		// In the same directory, but never bundled.
		expect(notices.flatMap(notice => notice.terms).join("\n")).not.toMatch(/qcms|quickjs/i)
	})

	it("refuses an embedded font no entry covers", () => {
		const files = Object.fromEntries(
			[
				"package.json",
				"cmaps/LICENSE",
				...["standard_fonts", "wasm"].flatMap(dir => readdirSync(path.join(PDFJS_ROOT, dir)).map(name => `${dir}/${name}`))
			].map(name => [name, /LICENSE|\.json$/.test(name) ? readFileSync(path.join(PDFJS_ROOT, name), "utf8") : ""])
		)

		expect(pdfjsAssetNotices(fixture(files))).toHaveLength(5)
		expect(() => pdfjsAssetNotices(fixture({ ...files, "standard_fonts/NotoSans-Regular.ttf": "" }))).toThrow("NotoSans-Regular.ttf")
	})
})

describe("symbolFontNotices", () => {
	const record = readFileSync(path.join(__dirname, "..", "..", "..", "filen-office", "THIRD_PARTY_NOTICES.md"), "utf8")

	it("describes both sources of the symbol-font tables, with the notices they require", () => {
		const notices = symbolFontNotices(record)

		expect(notices.map(({ name, version }) => [name, version])).toEqual([
			["Unicode symbol-font mappings", "2012-11-06"],
			["Mac OS Symbol character set mapping", "c02"]
		])
		expect(notices[0]?.terms[1]).toContain("as long as this notice remains\nattached.")
		expect(notices[1]?.terms[1]).toContain("Apple Computer, Inc. (\"Apple\") makes no warranty")
	})

	it("refuses a record without them", () => {
		expect(() => symbolFontNotices("# Notices\n")).toThrow("Unicode symbol-font mappings")
	})
})
