import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import {
	crateSourceDir,
	describeCargoCrate,
	HEIF_DECODERS,
	heifDecoderNotice,
	lockedCrates,
	readJson,
	submoduleUrl,
	vendoredNotice,
	type CollectedNotice
} from "@filen/shared/tooling"
import { BUNDLED_WASM } from "./generatePdfjsAssets"

// The parts of the notices generator (generateThirdPartyNotices.ts) that take their inputs as arguments, so its tests
// can run them without a native build.

/**
 * The symbol-font tables of @filen/shared/symbolFonts, from the record filen-office's generator keeps of their sources:
 * `record` is filen-office's THIRD_PARTY_NOTICES.md. The Word preview shows symbol-font characters with them.
 */
export function symbolFontNotices(record: string): CollectedNotice<"vendored">[] {
	// A section's first fenced block is the notice of the symbol mapping it records.
	const describe = (heading: string, name: string, version: RegExp, license: string, copyright: string, use: string) => {
		const body = record.split(`\n## ${heading}\n`)[1]?.split("\n## ")[0] ?? ""
		const source = /^- Source: (.+)$/m.exec(body)?.[1] ?? ""
		const found = version.exec(source)?.[1]
		const notice = /^```\n([\s\S]*?)\n```$/m.exec(body)?.[1]

		if (found === undefined || notice === undefined) {
			throw new Error(`filen-office/THIRD_PARTY_NOTICES.md: no version or notice text under "${heading}"`)
		}

		return vendoredNotice(
			{
				name,
				version: found,
				license,
				copyright: [copyright],
				repository: /(https:\/\/\S+)$/.exec(source)?.[1] ?? null,
				terms: [`${use}, re-encoded in packages/filen-shared/src. Source: ${source}`, notice]
			},
			"vendored"
		)
	}

	return [
		describe(
			"Unicode symbol-font mappings",
			"Unicode symbol-font mappings",
			/ of (\d{4}-\d{2}-\d{2}) /,
			"LicenseRef-Unicode-Mapping-Notice AND LicenseRef-Unicode-Terms-Of-Use",
			"Copyright Unicode, Inc.",
			"The characters Symbol, Wingdings, Wingdings 2, Wingdings 3 and Webdings draw (Unicode Terms of Use: https://www.unicode.org/copyright.html)"
		),
		describe(
			"Metafile symbol-font supplements",
			"Mac OS Symbol character set mapping",
			/ version (c\d+) /,
			"LicenseRef-Apple-Mapping-Disclaimer",
			"Copyright (c) 1994-2002, 2005 Apple Computer, Inc.",
			"The bracket, brace and integral pieces of Symbol, from Apple's mapping alone"
		)
	]
}

/** Where filen-rs keeps the decoder submodules its heif-decoder feature links. */
export const HEIF_DECODERS_DIR = "heif-decoder/deps"

/**
 * The third-party crates a Cargo.lock locks, each read from cargo's local sources under `roots`. A version locked from
 * two sources is one notice: described from its crates.io copy when there is one, which stands for a git fork of it too,
 * else an error when two git sources are attributed differently.
 */
export function crateNotices(lock: string, roots: readonly string[]): CollectedNotice<"rust">[] {
	const byId = new Map<string, CollectedNotice<"rust">>()

	for (const crate of lockedCrates(lock)) {
		const dir = crateSourceDir(roots, crate)

		if (dir === undefined) {
			throw new Error(`no local source for crate ${crate.name}-${crate.version} — run cargo fetch in filen-rs`)
		}

		const id = `${crate.name}-${crate.version}`
		const notice = describeCargoCrate(crate.name, crate.version, dir)
		const previous = byId.get(id)

		if (previous !== undefined && JSON.stringify(previous) !== JSON.stringify(notice)) {
			throw new Error(`crate ${id} is locked twice with differing attribution (${previous.license} vs ${notice.license})`)
		}

		byId.set(id, notice)
	}

	return [...byId.values()]
}

/**
 * The C and C++ decoders linked into the SDK, read from the filen-rs checkout at `filenRs`. `commit` is that checkout's
 * HEAD and `submodules` its `git submodule status` of HEIF_DECODERS_DIR: one line per submodule, led by a space only
 * when it is checked out at the commit filen-rs pins.
 */
export function heifDecoderNotices(filenRs: string, commit: string, submodules: string): CollectedNotice<"vendored">[] {
	const status = new Map(
		[...submodules.matchAll(/^(.)([0-9a-f]{40}) (\S+)/gm)].map(([, state, pin, path]) => [path, { state, pin }] as const)
	)
	const known = new Set(HEIF_DECODERS.map(decoder => decoder.path))
	const unlisted = [...status.keys()].filter(path => path !== undefined && !known.has(path))

	if (unlisted.length > 0) {
		throw new Error(`filen-rs vendors decoder submodules HEIF_DECODERS does not list: ${unlisted.join(", ")}`)
	}

	const gitmodules = readFileSync(join(filenRs, ".gitmodules"), "utf8")

	return HEIF_DECODERS.map(decoder => {
		const submodule = status.get(decoder.path)

		if (submodule?.state !== " " || submodule.pin === undefined) {
			throw new Error(
				`filen-rs/${decoder.path} is not checked out at its pinned commit — run git submodule update --init ${HEIF_DECODERS_DIR} in filen-rs`
			)
		}

		const url = submoduleUrl(gitmodules, decoder.path)

		if (url === undefined) {
			throw new Error(`${decoder.name}: no url in filen-rs/.gitmodules`)
		}

		return heifDecoderNotice(
			decoder,
			{ url, pin: submodule.pin },
			commit,
			file => readFileSync(join(filenRs, decoder.path, file), "utf8"),
			source =>
				`Linked statically into the Filen SDK library (@filen/sdk-rs), the iOS File Provider extension and the Android documents provider, which filen-rs's heif-decoder feature builds with it: ${source}. That is the filen-rs commit this app builds its File Provider extension and documents provider from; @filen/sdk-rs is built from filen-rs at its own release.`
		)
	})
}

type PdfjsAsset = {
	name: string
	license: string
	/** Paths in pdfjs-dist. */
	files: string[]
	/** Matches each holder's copyright line in `files`. */
	holders: RegExp
}

const DATED_COPYRIGHT = /\bCopyright (?:\(c\) )?\d{4}.*?(?=\s*$)/gim

const PDFJS_FONTS: readonly (PdfjsAsset & { prefix: string })[] = [
	{
		name: "Foxit fonts",
		prefix: "Foxit",
		license: "BSD-3-Clause",
		files: ["standard_fonts/LICENSE_FOXIT"],
		holders: DATED_COPYRIGHT
	},
	{
		// Red Hat's agreement: the GPL version 2, whose text the file includes, with exceptions for embedding.
		name: "Liberation fonts",
		prefix: "Liberation",
		license: "GPL-2.0-only with exceptions",
		files: ["standard_fonts/LICENSE_LIBERATION"],
		holders: /Copyright © [\d-]+ Red Hat, Inc\. All rights reserved\./g
	}
]

// By wasm file, each under its own license and the one of the pdf.js wrapper compiled with it.
const PDFJS_WASM: Readonly<Record<string, PdfjsAsset>> = {
	"jbig2.wasm": {
		name: "JBIG2 decoder (PDFium)",
		license: "BSD-3-Clause AND Apache-2.0",
		files: ["wasm/LICENSE_JBIG2", "wasm/LICENSE_PDFJS_JBIG2"],
		holders: DATED_COPYRIGHT
	},
	"openjpeg.wasm": {
		name: "OpenJPEG",
		license: "BSD-2-Clause",
		files: ["wasm/LICENSE_OPENJPEG", "wasm/LICENSE_PDFJS_OPENJPEG"],
		holders: DATED_COPYRIGHT
	}
}

const PDFJS_CMAPS: PdfjsAsset = {
	name: "Adobe CMap resources",
	license: "BSD-3-Clause",
	files: ["cmaps/LICENSE"],
	holders: DATED_COPYRIGHT
}

/**
 * The third-party assets of pdf.js that generatePdfjsAssets.ts embeds into the PDF viewer, read from the pdfjs-dist
 * installed at `pdfjsRoot`. Its own package license covers none of them.
 */
export function pdfjsAssetNotices(pdfjsRoot: string): CollectedNotice<"vendored">[] {
	const uncovered = readdirSync(join(pdfjsRoot, "standard_fonts")).filter(
		file => !file.startsWith("LICENSE") && !PDFJS_FONTS.some(font => file.startsWith(font.prefix))
	)

	if (uncovered.length > 0) {
		throw new Error(`pdfjs-dist ships fonts no notice covers: ${uncovered.join(", ")}`)
	}

	const wasm = BUNDLED_WASM.map(file => {
		const asset = PDFJS_WASM[file]

		if (asset === undefined) {
			throw new Error(`no notice covers the bundled ${file}`)
		}

		return asset
	})

	const version = readJson(join(pdfjsRoot, "package.json"))?.["version"]

	if (typeof version !== "string") {
		throw new Error(`no pdfjs-dist version in ${pdfjsRoot}`)
	}

	return [...PDFJS_FONTS, ...wasm, PDFJS_CMAPS].map(asset => {
		const texts = asset.files.map(file => readFileSync(join(pdfjsRoot, file), "utf8").trim())

		return vendoredNotice(
			{
				name: asset.name,
				version,
				license: asset.license,
				copyright: texts.flatMap(text => text.match(asset.holders) ?? []),
				repository: "https://github.com/mozilla/pdf.js",
				terms: [...texts, `Embedded unmodified in the app's PDF viewer, as published in pdfjs-dist ${version}.`]
			},
			"vendored"
		)
	})
}
