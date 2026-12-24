import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

/**
 * The platform-free core of the apps' third-party notices generators: license-file discovery, SPDX
 * election, copyright lifting and terms pooling. Node-only build tooling, reachable solely through the
 * "@filen/shared/tooling" subpath so it never enters an app bundle.
 *
 * A package whose license file cannot be found keeps its SPDX id and repository URL and points at no
 * text. Substituting another package's text of the same license would attribute the wrong copyright
 * holder, which is worse than an honest gap.
 */

const LICENSE_FILE = /^(LICEN[CS]E|COPYING)([-._].*)?$/i
const NOTICE_FILE = /^NOTICE([-._].*)?$/i

/** Some crates park the holder here rather than in the license file — rustix and linux-raw-sys do. */
const COPYRIGHT_FILE = /^COPYRIGHT([-._].*)?$/i

/** Lines that carry the holder rather than the terms. Lifted out so the terms can be deduplicated. */
const COPYRIGHT_LINE = /^\s*(copyright|\(c\)|©)\b/i

/**
 * Which license to elect from a dual-licensed package, lightest obligation first.
 *
 * "MIT OR Apache-2.0" is a choice offered to us. Electing MIT keeps the obligation to reproducing a
 * short notice; Apache-2.0 additionally requires propagating any NOTICE file and stating changes.
 * Copyleft alternatives sort last so a permissive option always wins when one is offered.
 */
const ELECTION_ORDER = ["MIT", "ISC", "BSD", "0BSD", "ZLIB", "UNLICENSE", "CC0", "APACHE", "UNICODE", "MPL"]

/**
 * Collapses an SPDX id or a license file name onto a family token, so "LICENSE-MIT", "MIT-0" and "MIT"
 * all meet. Order matters: Apache and MPL are tested before MIT because an SPDX id like
 * "Apache-2.0 WITH LLVM-exception" must not be read as anything else.
 */
function licenseFamily(value: string): string {
	const upper = value.toUpperCase()

	for (const [token, family] of [
		["APACHE", "APACHE"],
		["MPL", "MPL"],
		["UNLICENSE", "UNLICENSE"],
		["0BSD", "0BSD"],
		["BSD", "BSD"],
		["MIT", "MIT"],
		["ZLIB", "ZLIB"],
		["CC0", "CC0"],
		["ISC", "ISC"],
		["UNICODE", "UNICODE"],
		["GPL", "GPL"]
	] as const) {
		if (upper.includes(token)) {
			return family
		}
	}

	return upper
}

function rankLicense(family: string): number {
	const rank = ELECTION_ORDER.indexOf(family)

	return rank === -1 ? ELECTION_ORDER.length : rank
}

function stripOuterParens(expression: string): string {
	const trimmed = expression.trim()

	if (!trimmed.startsWith("(") || !trimmed.endsWith(")")) {
		return trimmed
	}

	let depth = 0

	for (let index = 0; index < trimmed.length; index++) {
		depth += trimmed[index] === "(" ? 1 : trimmed[index] === ")" ? -1 : 0

		// The opening paren closed before the end, so the pair does not enclose the whole expression.
		if (depth === 0 && index < trimmed.length - 1) {
			return trimmed
		}
	}

	return stripOuterParens(trimmed.slice(1, -1))
}

function splitTopLevel(expression: string, separator: string): string[] {
	const parts: string[] = []
	let depth = 0
	let start = 0

	for (let index = 0; index < expression.length; index++) {
		depth += expression[index] === "(" ? 1 : expression[index] === ")" ? -1 : 0

		if (depth === 0 && expression.startsWith(separator, index)) {
			parts.push(expression.slice(start, index))

			index += separator.length - 1
			start = index + 1
		}
	}

	parts.push(expression.slice(start))

	return parts.map(part => part.trim()).filter(part => part.length > 0)
}

/**
 * Splits an SPDX expression into its conjuncts — the obligations that ALL apply — each holding the
 * alternatives one may choose between.
 *
 * "MIT OR Apache-2.0" is one conjunct with two alternatives, so one text discharges it. "MIT AND Zlib"
 * is two conjuncts, so both texts must ship. Conflating them would under-attribute.
 */
function conjuncts(expression: string): string[][] {
	return splitTopLevel(stripOuterParens(expression), " AND ").map(conjunct =>
		splitTopLevel(stripOuterParens(conjunct), " OR ")
			// The legacy npm shorthand for OR.
			.flatMap(alternative => alternative.split("/"))
			.map(alternative => alternative.trim())
			.filter(alternative => alternative.length > 0)
	)
}

/** A conjunct's alternatives as families, best-ranked first. */
function rankAlternatives(alternatives: string[]): string[] {
	return alternatives.map(licenseFamily).sort((a, b) => rankLicense(a) - rankLicense(b))
}

/** A nested name resolves against the same root, so every filename test reads the last segment. */
function baseName(name: string): string {
	return name.slice(name.lastIndexOf("/") + 1)
}

/**
 * The names in `dir` to consider, reaching one level down when the top level holds nothing.
 *
 * A pod is a checkout rather than a published package, so its license can sit under the upstream
 * project's own directory — libdav1d keeps its at dav1d/COPYING. Names come back joined so the reader
 * resolves them against the same root.
 */
function licenseDirectory(dir: string): string[] {
	const names = readdirSync(dir)

	if (names.some(name => LICENSE_FILE.test(baseName(name)) || NOTICE_FILE.test(baseName(name)) || COPYRIGHT_FILE.test(baseName(name)))) {
		return names
	}

	return names.flatMap(name => {
		try {
			return readdirSync(join(dir, name)).map(nested => join(name, nested))
		} catch {
			return []
		}
	})
}

function readIfPresent(dir: string, name: string): string | null {
	try {
		const text = readFileSync(join(dir, name), "utf8")

		return text.trim().length > 0 ? text : null
	} catch {
		return null
	}
}

/**
 * The license texts that must ship with a package: one per conjunct of its declared expression.
 *
 * Election only happens WITHIN a conjunct, where the alternatives are a genuine choice. An expression
 * containing AND ships every license file the package has instead — the obligations are cumulative, so
 * over-shipping a text is safe where guessing which ones combine is not.
 */
function collectLicenseTexts(dir: string, declared: string): string[] {
	if (!existsSync(dir)) {
		return []
	}

	const names = licenseDirectory(dir)
	const licenses = names.filter(name => LICENSE_FILE.test(baseName(name)))
	const groups = conjuncts(declared)
	const chosen: string[] = []

	if (groups.length > 1) {
		chosen.push(...licenses)
	} else {
		const byFamily = new Map<string, string>()

		for (const name of licenses) {
			const family = licenseFamily(baseName(name))

			// A bare LICENSE/COPYING carries no family token — it is the fallback below, not a candidate,
			// otherwise it would win the election under its own filename.
			if (family !== licenseFamily("LICENSE") && !byFamily.has(family)) {
				byFamily.set(family, name)
			}
		}

		const ranked = rankAlternatives(groups[0] ?? [])
		const named = ranked.find(family => byFamily.has(family))
		const plain = licenses.find(name => /^(LICEN[CS]E|COPYING)$/i.test(baseName(name)))

		// The named file wins only if it IS the alternative we want. Otherwise the plain LICENSE is far
		// likelier to hold that alternative than a named file for a worse-ranked one: dompurify keeps
		// Apache-2.0 in LICENSE beside a LICENSE-MPL, and electing the MPL there would be backwards.
		const file =
			(named !== undefined && named === ranked[0] ? byFamily.get(named) : undefined) ??
			plain ??
			(named !== undefined ? byFamily.get(named) : undefined) ??
			licenses[0]

		if (file !== undefined) {
			chosen.push(file)
		}
	}

	// Apache-2.0 §4(d) requires a NOTICE file to travel with the distribution, so it ships alongside the
	// terms rather than instead of them.
	if (chosen.some(name => licenseFamily(name) === "APACHE") || licenseFamily(declared) === "APACHE") {
		chosen.push(...names.filter(name => NOTICE_FILE.test(baseName(name))))
	}

	chosen.push(...names.filter(name => COPYRIGHT_FILE.test(baseName(name))))

	return [...new Set(chosen)].map(name => readIfPresent(dir, name)).filter((text): text is string => text !== null)
}

/**
 * A short heading rather than license prose — "MIT License", "(The MIT License)". These sit ABOVE the
 * copyright in most real files, so the header region cannot end at the first non-blank line without the
 * copyright below them becoming unliftable.
 */
function isHeadingLine(line: string): boolean {
	const trimmed = line.trim()

	return trimmed.length > 0 && trimmed.length <= 60 && !/[.;:]$/.test(trimmed)
}

/**
 * Splits a license file into its copyright lines and the terms that follow.
 *
 * The header region runs until the first line of actual prose. Only lines matching COPYRIGHT_LINE are
 * ever lifted; headings are held back and restored, so widening the region changes where we stop
 * looking, never what counts as a copyright.
 */
export function splitCopyright(text: string): { copyright: string[]; terms: string } {
	const copyright: string[] = []
	const kept: string[] = []
	const heldBack: string[] = []
	let inHeader = true

	for (const line of text.split("\n")) {
		if (inHeader) {
			// A "Copyright" inside the terms (Apache-2.0 §4 names one) belongs to the license and must stay
			// put — which is exactly what ending the header region protects.
			if (COPYRIGHT_LINE.test(line)) {
				copyright.push(line.trim())

				continue
			}

			if (line.trim().length === 0) {
				if (heldBack.length > 0) {
					heldBack.push(line)
				}

				continue
			}

			if (isHeadingLine(line)) {
				heldBack.push(line)

				continue
			}

			inHeader = false

			kept.push(...heldBack, line)

			continue
		}

		kept.push(line)
	}

	return {
		copyright,
		// A file that was ALL header (a bare copyright notice with no terms) still yields its held-back
		// lines rather than an empty body.
		terms: (inHeader ? heldBack : kept).join("\n").trim()
	}
}

/**
 * A package's licensing as it will be rendered: every holder lifted out of every text that ships, and
 * the terms those texts leave behind.
 */
export function describeLicensing(dir: string | null, declared: string): { copyright: string[]; terms: string[] } {
	const copyright: string[] = []
	const terms: string[] = []

	// A COPYRIGHT file goes through the same header region as any other. Lifting every copyright line in
	// it instead reads wrapped clause text ("...retain the above copyright / notice, this list of
	// conditions...") as a holder.
	for (const text of dir === null ? [] : collectLicenseTexts(dir, declared)) {
		const split = splitCopyright(text)

		copyright.push(...split.copyright)

		if (split.terms.length > 0) {
			terms.push(split.terms)
		}
	}

	// A holder repeated across a package's own files (LICENSE-MIT and LICENSE-APACHE usually agree) is
	// one holder, not two.
	return { copyright: [...new Set(copyright)], terms }
}

/** One package's attribution as the generated payload stores it. */
export type NoticeEntry<E extends string = string> = {
	name: string
	version: string
	license: string
	ecosystem: E
	copyright: string[]
	repository: string | null
	/** Indices into the deduplicated boilerplate table. Empty when no license file was found. */
	texts: number[]
}

/** An entry before its terms are pooled — carries the verbatim texts the dedup pass replaces. */
export type CollectedNotice<E extends string = string> = NoticeEntry<E> & { terms: string[] }

/**
 * A collected entry for the package whose license files live in `dir`. Key order is fixed: it is the
 * payload's field order, and callers compare entries through JSON.stringify.
 */
export function describedNotice<E extends string>(fields: {
	name: string
	version: string
	license: string
	ecosystem: E
	dir: string | null
	repository: string | null
}): CollectedNotice<E> {
	const licensing = describeLicensing(fields.dir, fields.license)

	return {
		name: fields.name,
		version: fields.version,
		license: fields.license,
		ecosystem: fields.ecosystem,
		copyright: licensing.copyright,
		repository: fields.repository,
		texts: [],
		terms: licensing.terms
	}
}

/** The body of one table of a Cargo.toml, empty when it has none. */
function cargoTable(manifest: string, table: string): string {
	return manifest.split(/^\[/m).find(section => section.startsWith(`${table}]`)) ?? ""
}

/** The value of a `key = "value"` line of a Cargo.toml or one of its tables. */
function cargoString(toml: string, key: string): string | undefined {
	return new RegExp(`^\\s*${key}\\s*=\\s*"([^"]+)"`, "m").exec(toml)?.[1]
}

/** The name in the `[package]` table of the Cargo.toml in `dir`. Undefined for a virtual workspace, which has none. */
function cargoPackageName(dir: string): string | undefined {
	return cargoString(cargoTable(readIfPresent(dir, "Cargo.toml") ?? "", "package"), "name")
}

/** Where under `dir` the crate's own Cargo.toml is: a git checkout can be a workspace the crate is a member of. */
function crateManifestDir(dir: string, name: string): string {
	if (cargoPackageName(dir) === name) {
		return dir
	}

	const member = readdirSync(dir, { recursive: true, encoding: "utf8" })
		.filter(path => baseName(path) === "Cargo.toml")
		.sort((a, b) => a.length - b.length)
		.map(path => dirname(join(dir, path)))
		.find(candidate => cargoPackageName(candidate) === name)

	return member ?? dir
}

/**
 * A Rust crate unpacked at `dir`, described from its Cargo.toml. A null or manifest-less dir is UNKNOWN. A workspace
 * member takes the fields it marks `workspace = true` from the workspace root, whose license file covers a member without
 * one of its own.
 */
export function describeCargoCrate(name: string, version: string, dir: string | null): CollectedNotice<"rust"> {
	const crateDir = dir === null ? null : crateManifestDir(dir, name)
	const manifest = crateDir === null ? "" : (readIfPresent(crateDir, "Cargo.toml") ?? "")
	const field = (key: string): string | undefined => {
		const inherited = new RegExp(`^\\s*${key}(?:\\.workspace\\s*=\\s*true|\\s*=\\s*\\{\\s*workspace\\s*=\\s*true)`, "m").test(manifest)

		return (
			cargoString(manifest, key) ??
			(inherited && dir !== null
				? cargoString(cargoTable(readIfPresent(dir, "Cargo.toml") ?? "", "workspace.package"), key)
				: undefined)
		)
	}
	const license = field("license") ?? "UNKNOWN"
	const licensed = crateDir === dir || describeLicensing(crateDir, license).terms.length > 0

	return describedNotice({
		name,
		version,
		license,
		ecosystem: "rust",
		dir: licensed ? crateDir : dir,
		repository: field("repository") ?? null
	})
}

/**
 * A component committed to the repository as built output (a library compiled from a pinned release, say)
 * rather than installed, so no package manager reports it. Whoever vendors it states its licensing: the
 * copyright lines, and as terms the verbatim license texts plus anything the license asks to accompany the
 * build, such as where its source is.
 */
export type VendoredComponent = {
	name: string
	version: string
	license: string
	copyright: string[]
	repository: string | null
	terms: string[]
}

/** The collected entry for a vendored component. Throws when it would ship without a license text or holder. */
export function vendoredNotice<E extends string>(component: VendoredComponent, ecosystem: E): CollectedNotice<E> {
	const label = `${component.name}@${component.version}`

	if (component.name.length === 0 || component.version.length === 0) {
		throw new Error(`vendored component ${label} needs a name and a version`)
	}

	if (component.terms.length === 0 || component.terms.some(term => term.trim().length === 0)) {
		throw new Error(`vendored component ${label} has an empty or missing license text`)
	}

	if (component.copyright.length === 0) {
		throw new Error(`vendored component ${label} names no copyright holder`)
	}

	return {
		name: component.name,
		version: component.version,
		license: component.license,
		ecosystem,
		copyright: [...new Set(component.copyright)],
		repository: component.repository,
		texts: [],
		terms: [...component.terms]
	}
}

/**
 * The standard emoji set the chats resolve shortcodes with and web's picker offers (src/emojis/emojiData.gen.ts), shipped
 * as data: emojibase-data's English names, keywords and shortcodes (MIT), whose names and keywords are Unicode CLDR's
 * annotations (Unicode License v3). emojibase-data is a devDependency of filen-web, whose scripts/emojiData.ts writes the
 * file, so no npm tree lists it. `webRoot` is the filen-web package directory.
 */
export function emojiDataNotices(webRoot: string): CollectedNotice<"vendored">[] {
	const pkg = join(webRoot, "node_modules", "emojibase-data")
	const version = readJson(join(pkg, "package.json"))?.["version"]

	if (typeof version !== "string") {
		throw new Error(`no emojibase-data version in ${pkg} — run \`pnpm install\` at the repo root`)
	}

	const output = "packages/filen-shared/src/emojis/emojiData.gen.ts"

	return [
		vendoredNotice(
			{
				name: "emojibase-data",
				version,
				license: "MIT",
				copyright: ["Copyright (c) 2017-2019 Miles Johnson"],
				repository: "https://github.com/milesj/emojibase",
				terms: [
					`The English emoji names, keywords, groups and the iamcal and GitHub shortcodes from emojibase-data ${version}, as ${output}.`,
					readFileSync(join(pkg, "LICENSE"), "utf8")
				]
			},
			"vendored"
		),
		vendoredNotice(
			{
				name: "Unicode CLDR emoji annotations",
				version: `emojibase-data ${version}`,
				license: "Unicode-3.0",
				copyright: ["Copyright © 1991-2026 Unicode, Inc."],
				repository: "https://github.com/unicode-org/cldr",
				terms: [
					`The English emoji names and keywords emojibase-data ${version} takes from CLDR's annotations, as ${output}. CLDR's data files are under the Unicode License v3, its repository's license file follows.`,
					readFileSync(join(webRoot, "scripts", "licenses", "cldr", "LICENSE"), "utf8")
				]
			},
			"vendored"
		)
	]
}

/**
 * Pools every entry's terms, then emits the payload entries without them, ordered by name then version.
 * Entries `verbatim` selects keep their texts byte for byte (they share only identical copies).
 */
export function finalizeNotices<E extends string>(
	collected: CollectedNotice<E>[],
	verbatim: (entry: CollectedNotice<E>) => boolean = () => false
): { texts: string[]; notices: NoticeEntry<E>[] } {
	const texts = poolLicenseTexts(collected, verbatim)
	const notices = collected
		.map(({ terms: _terms, ...entry }) => entry)
		.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))

	return { texts, notices }
}

/**
 * The payload with its texts in code-unit order and every entry's indices remapped. The table's order means nothing (an
 * entry lists its own texts in order), and like texts side by side are what deflate's 32 KiB window can match, so the
 * shipped payload compresses smaller.
 */
export function sortNoticeTexts<E extends string>(payload: {
	texts: string[]
	notices: NoticeEntry<E>[]
}): {
	texts: string[]
	notices: NoticeEntry<E>[]
} {
	const order = payload.texts
		.map((_, index) => index)
		.sort((a, b) => {
			const x = payload.texts[a] ?? ""
			const y = payload.texts[b] ?? ""

			return x < y ? -1 : x > y ? 1 : 0
		})
	const moved = new Map(order.map((from, to) => [from, to]))

	return {
		texts: order.map(index => payload.texts[index] ?? ""),
		notices: payload.notices.map(notice => ({ ...notice, texts: notice.texts.map(index => moved.get(index) ?? index) }))
	}
}

export function readJson(path: string): Record<string, unknown> | null {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
	} catch {
		return null
	}
}

export function spdxOf(value: unknown): string {
	if (typeof value === "string") {
		return value
	}

	if (value && typeof value === "object" && typeof (value as { type?: unknown }).type === "string") {
		return (value as { type: string }).type
	}

	if (Array.isArray(value) && value[0] && typeof value[0] === "object") {
		const first = value[0] as { type?: unknown }

		return typeof first.type === "string" ? first.type : "UNKNOWN"
	}

	return "UNKNOWN"
}

export function repositoryOf(value: unknown): string | null {
	if (typeof value === "string") {
		return value
	}

	if (value && typeof value === "object" && typeof (value as { url?: unknown }).url === "string") {
		return (value as { url: string }).url.replace(/^git\+/, "").replace(/\.git$/, "")
	}

	return null
}

export type InstalledNpmPackage = {
	name: string
	version: string
	/** Null when pnpm reports the version without a path — kept so a drift guard still counts it. */
	dir: string | null
}

/**
 * The installed npm packages that ship with `workspacePackage`, read from pnpm rather than from a
 * lockfile, in pnpm's report order.
 *
 * `--prod` follows only `dependencies` edges: a package reachable ONLY through devDependencies is
 * dropped, one reachable through both is kept — the same thing npm's `dev` flag meant. `--no-optional`
 * drops optionalDependencies, whose install set is decided per machine, so counting them would make the
 * payload depend on where it was generated. The `...` on the filter is load-bearing: without it pnpm
 * reports the package's own tree only, and everything @filen/shared brings in silently vanishes from the
 * attribution. @filen/shared itself is a workspace member, is not reported, and is correctly absent.
 */
export function listInstalledNpm(workspacePackage: string, cwd?: string): InstalledNpmPackage[] {
	let raw: string

	try {
		raw = execFileSync("pnpm", ["licenses", "list", "--json", "--prod", "--no-optional", "--filter", `${workspacePackage}...`], {
			...(cwd === undefined ? {} : { cwd }),
			encoding: "utf8",
			maxBuffer: 256 * 1024 * 1024
		})
	} catch (error) {
		throw new Error(
			`\`pnpm licenses list\` failed — pnpm 12 must be on PATH and \`pnpm install\` must have run at the repo root: ${
				error instanceof Error ? error.message : String(error)
			}`,
			{ cause: error }
		)
	}

	const grouped = JSON.parse(raw) as Record<string, { name?: unknown; versions?: unknown; paths?: unknown }[]>
	const installed: InstalledNpmPackage[] = []

	for (const entries of Object.values(grouped)) {
		for (const { name, versions, paths } of entries) {
			if (typeof name !== "string" || !Array.isArray(versions)) {
				continue
			}

			// versions[i] pairs with paths[i]: one name can be installed at several versions.
			for (let index = 0; index < versions.length; index++) {
				const version: unknown = versions[index]
				const dir: unknown = Array.isArray(paths) ? paths[index] : undefined

				if (typeof version !== "string" || version.length === 0) {
					throw new Error(`pnpm licenses entry for ${name} has no version`)
				}

				installed.push({ name, version, dir: typeof dir === "string" && dir.length > 0 ? dir : null })
			}
		}
	}

	if (installed.length === 0) {
		throw new Error("`pnpm licenses list` reported no packages — run `pnpm install` at the repo root")
	}

	return installed
}

/** A collected notice: `terms` are its verbatim texts, `texts` receives their pooled indices. */
export type PoolableNotice = {
	license: string
	terms: string[]
	texts: number[]
}

/**
 * Deduplicates every entry's terms into one table, appending each entry's indices to its `texts`, and
 * backfills the canonical Apache-2.0 text. An MIT file is byte-identical everywhere once its copyright
 * line is lifted, so this is what makes the payload a reasonable size at all.
 */
export function poolLicenseTexts<T extends PoolableNotice>(collected: T[], verbatim: (entry: T) => boolean = () => false): string[] {
	const texts: string[] = []
	const textIndex = new Map<string, number>()
	const exactIndex = new Map<string, number>()

	for (const entry of collected) {
		const exact = verbatim(entry)

		for (const terms of entry.terms) {
			// Keyed on whitespace-normalised text, but the FIRST occurrence is stored verbatim: two packages
			// whose MIT terms differ only in line wrapping share one copy; any real difference in wording still
			// separates them. An entry that promises its texts verbatim shares only an identical copy.
			const key = terms.replace(/\s+/g, " ").trim().toLowerCase()
			const existing = exact ? exactIndex.get(terms) : textIndex.get(key)

			if (existing !== undefined) {
				entry.texts.push(existing)

				continue
			}

			entry.texts.push(texts.length)

			if (!textIndex.has(key)) textIndex.set(key, texts.length)

			exactIndex.set(terms, texts.length)
			texts.push(terms)
		}
	}

	// Apache-2.0's license file carries no holder — its appendix is a placeholder, and attribution lives in
	// a NOTICE instead. One canonical copy therefore serves every package that elected it but shipped no
	// file, which is also what lets a Maven module meet the obligation from its POM declaration alone.
	// This does NOT generalise: an MIT or BSD file IS the holder, so lending one would attribute the wrong
	// author — those stay honestly text-less.
	const canonicalApache =
		texts
			.map((text, index) => ({ index, text }))
			// The text must BE the document, not merely contain it: a package that bundles a full Apache copy
			// inside a longer file would otherwise win and lend its own terms to everyone.
			.filter(
				({ text }) =>
					text.trimStart().startsWith("Apache License") &&
					text.includes("Version 2.0, January 2004") &&
					text.includes("TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION") &&
					text.includes("APPENDIX: How to apply the Apache License to your work")
			)
			// Shortest of the complete copies: they differ only in how the original was indented.
			.sort((a, b) => a.text.length - b.text.length)
			.map(({ index }) => index)[0] ?? -1

	if (canonicalApache === -1) {
		throw new Error("no canonical Apache-2.0 text was pooled — every Apache-declaring package would ship without terms")
	}

	for (const entry of collected) {
		if (entry.texts.length === 0 && rankAlternatives(conjuncts(entry.license)[0] ?? [])[0] === "APACHE") {
			entry.texts.push(canonicalApache)
		}
	}

	return texts
}

/**
 * The patch pnpm applies to a package, by `name@version` (or a bare name, for every version), from the workspace
 * file's patchedDependencies. What ships is the patched source, so its notice names the patch.
 */
export function workspacePatches(workspaceFile: string): Map<string, string> {
	const patches = new Map<string, string>()
	let inSection = false

	for (const line of readFileSync(workspaceFile, "utf8").split("\n")) {
		if (!/^\s/.test(line)) {
			inSection = line.trimEnd() === "patchedDependencies:"

			continue
		}

		const match = inSection ? /^\s+'?(.+?)'?:\s+(\S+)\s*$/.exec(line) : null

		if (match?.[1] !== undefined && match[2] !== undefined) {
			patches.set(match[1], match[2])
		}
	}

	return patches
}

/** A file's git blob id: the SHA-1 of "blob <size>\0" and its bytes, what git names its content by. */
export function gitBlobId(path: string): string {
	const bytes = readFileSync(path)

	return createHash("sha1")
		.update(`blob ${String(bytes.length)}\0`)
		.update(bytes)
		.digest("hex")
}

/** Where a patch is named exactly, by its git blob, for as long as any build that shipped it is deployed. */
export interface PatchBlobs {
	// The directory the workspace's patch paths are relative to (the repository root).
	readonly root: string
	// The URL prefix the blob id is appended to.
	readonly url: string
}

/**
 * The notice for an npm package installed at `dir`, or null when its manifest cannot be read. A package pnpm patches
 * leads with the patch it ships with (MPL-2.0 and the LGPL ask that recipients learn where the modified source is):
 * by path, and with `blobs` by its git blob too, which stays exact once the file changes or leaves the default branch.
 */
export function npmPackageNotice(
	pkg: { name: string; version: string; dir: string },
	patches: ReadonlyMap<string, string>,
	repository: string,
	blobs?: PatchBlobs
): CollectedNotice<"npm"> | null {
	const { name, version, dir } = pkg
	const id = `${name}@${version}`
	const manifest = readJson(join(dir, "package.json"))

	if (!manifest) {
		return null
	}

	const manifestVersion = manifest["version"]

	if (typeof manifestVersion === "string" && manifestVersion !== version) {
		throw new Error(`${id}: pnpm says ${version}, ${dir}/package.json says ${manifestVersion} — run pnpm install`)
	}

	const entry = describedNotice({
		name,
		version,
		license: spdxOf(manifest["license"] ?? manifest["licenses"]),
		ecosystem: "npm",
		dir,
		repository: repositoryOf(manifest["repository"])
	})
	const patch = patches.get(id) ?? patches.get(name)

	if (patch === undefined) {
		return entry
	}

	const blob = blobs === undefined ? null : gitBlobId(join(blobs.root, patch))
	const pointer = blob === null ? "" : `: git blob ${blob}, at ${blobs?.url ?? ""}/${blob}`

	return {
		...entry,
		terms: [
			`Modified: ${name} ${version} as published, with the patch ${patch} from the filen-ts repository (${repository}) applied${pointer}. That patch is the whole of the change to its source.`,
			...entry.terms
		]
	}
}

/** A third-party crate locked in a Cargo.lock. */
export type LockedCrate = { name: string; version: string; source: string }

/** The third-party crates a Cargo.lock locks, in its order. Entries with no `source` are workspace members: first-party. */
export function lockedCrates(lock: string): LockedCrate[] {
	const crates: LockedCrate[] = []

	for (const [, name, version, source] of lock.matchAll(
		/\[\[package\]\]\nname = "([^"]+)"\nversion = "([^"]+)"(?:\nsource = "([^"]+)")?/g
	)) {
		if (name && version && source) {
			crates.push({ name, version, source })
		}
	}

	return crates
}

/** The crate sources cargo keeps on this machine: registry crates plus git-dependency checkouts. */
export function crateSourceRoots(): string[] {
	const roots: string[] = []

	for (const base of [join(homedir(), ".cargo", "registry", "src"), join(homedir(), ".cargo", "git", "checkouts")]) {
		if (!existsSync(base)) {
			continue
		}

		for (const entry of readdirSync(base)) {
			roots.push(join(base, entry))
		}
	}

	return roots
}

/**
 * Where cargo unpacked a locked crate on this machine, or undefined. A registry crate unpacks to <root>/<name>-<version>;
 * a git dependency to a checkout directory named after the abbreviated revision from the source URL's fragment.
 */
export function crateSourceDir(roots: readonly string[], crate: LockedCrate): string | undefined {
	const registry = roots.map(root => join(root, `${crate.name}-${crate.version}`)).find(existsSync)

	if (registry !== undefined) {
		return registry
	}

	const rev = /#([0-9a-f]+)$/.exec(crate.source)?.[1]

	if (rev === undefined) {
		return undefined
	}

	return roots
		.flatMap(root => {
			try {
				return readdirSync(root).map(entry => ({ entry, path: join(root, entry) }))
			} catch {
				return []
			}
		})
		.find(({ entry }) => rev.startsWith(entry))?.path
}

/**
 * A C or C++ decoder filen-rs links statically through its `heif-decoder` feature, vendored as a submodule. Its license
 * text is the file `licenseFile`, its holder the copyright line of `holderFile` (the LGPL license files name none of
 * their own) and its version the one its build file declares.
 */
export interface HeifDecoder {
	name: string
	// The submodule's path in filen-rs.
	path: string
	license: string
	licenseFile: string
	holderFile: string
	versionFile: string
	version: RegExp
}

export const HEIF_DECODERS: readonly HeifDecoder[] = [
	{
		name: "libheif",
		path: "heif-decoder/deps/libheif",
		license: "LGPL-3.0-or-later",
		licenseFile: "COPYING",
		holderFile: "libheif/api/libheif/heif.h",
		versionFile: "CMakeLists.txt",
		version: /project\s*\(\s*libheif\b[^)]*\bVERSION\s+(\d+(?:\.\d+)+)/
	},
	{
		name: "libde265",
		path: "heif-decoder/deps/libde265",
		license: "LGPL-3.0-or-later",
		licenseFile: "COPYING",
		holderFile: "libde265/de265.h",
		versionFile: "CMakeLists.txt",
		version: /project\s*\(\s*libde265\b[^)]*\bVERSION\s+(\d+(?:\.\d+)+)/
	},
	{
		name: "dav1d",
		path: "heif-decoder/deps/dav1d",
		license: "BSD-2-Clause",
		licenseFile: "COPYING",
		holderFile: "COPYING",
		versionFile: "meson.build",
		version: /project\s*\(\s*'dav1d'[^)]*\bversion\s*:\s*'(\d+(?:\.\d+)+)'/
	}
]

export function gitIn(checkout: string, args: string[]): string {
	return execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
}

/** The repository URL a .gitmodules text gives the submodule at `path`, without its `.git`. */
export function submoduleUrl(gitmodules: string, path: string): string | undefined {
	const section = gitmodules.split(/^\[submodule /m).find(entry => /^\s*path\s*=\s*(\S+)\s*$/m.exec(entry)?.[1] === path)

	return section === undefined ? undefined : /^\s*url\s*=\s*(\S+?)(?:\.git)?\s*$/m.exec(section)?.[1]
}

/**
 * One decoder's notice. `source` is the repository and commit filen-rs pins, `filenRsCommit` the filen-rs commit that
 * pins it, `read` returns the text of one of the decoder's files at its pin, and `linked` words what the decoder is
 * linked into around the description of its source.
 */
export function heifDecoderNotice(
	decoder: HeifDecoder,
	source: { readonly url: string; readonly pin: string },
	filenRsCommit: string,
	read: (file: string) => string,
	linked: (source: string) => string
): CollectedNotice<"vendored"> {
	const version = decoder.version.exec(read(decoder.versionFile))?.[1]

	if (version === undefined) {
		throw new Error(`${decoder.name} at ${source.pin}: no version in ${decoder.versionFile}`)
	}

	const tree = `${source.url}/tree/${source.pin}`
	const license = read(decoder.licenseFile)
	// The LGPL files name no holder of the library: it comes from the main header, the others are referred to the
	// source, and the file ships whole.
	const ownHolder = decoder.holderFile === decoder.licenseFile
	const holder = ownHolder ? undefined : /^\W*(Copyright \(c\) .+?)\s*$/im.exec(read(decoder.holderFile))?.[1]

	if (!ownHolder && holder === undefined) {
		throw new Error(`${decoder.name} at ${source.pin}: no copyright holder in ${decoder.holderFile}`)
	}

	const licensing =
		holder === undefined
			? splitCopyright(license)
			: { copyright: [holder, `and the other copyright holders named in the source files at ${tree}`], terms: license.trim() }

	return vendoredNotice(
		{
			name: decoder.name,
			version,
			license: decoder.license,
			copyright: licensing.copyright,
			repository: source.url,
			terms: [
				licensing.terms,
				linked(
					`${decoder.name} ${version} from ${tree}, the submodule ${decoder.path} of filen-rs at https://github.com/FilenCloudDienste/filen-rs/tree/${filenRsCommit}`
				)
			]
		},
		"vendored"
	)
}

/**
 * The decoders the filen-rs checkout at `checkout` pins at `commit`, whatever it has checked out: pins, URLs and files
 * are read from git objects, so its decoder submodules must be initialised. Throws on a decoder submodule HEIF_DECODERS
 * does not list, which would ship without a notice.
 */
export function pinnedHeifDecoderNotices(
	checkout: string,
	commit: string,
	linked: (source: string) => string,
	git: typeof gitIn = gitIn
): { pin: string; notice: CollectedNotice<"vendored"> }[] {
	const pins = new Map(
		[...new Set(HEIF_DECODERS.map(decoder => dirname(decoder.path)))]
			.flatMap(dir => [...git(checkout, ["ls-tree", commit, `${dir}/`]).matchAll(/^160000 commit ([0-9a-f]{40})\t(.+)$/gm)])
			.map(([, pin, path]) => [path, pin] as const)
	)
	const known = new Set(HEIF_DECODERS.map(decoder => decoder.path))
	const unlisted = [...pins.keys()].filter(path => path !== undefined && !known.has(path))

	if (unlisted.length > 0) {
		throw new Error(`filen-rs ${commit} vendors decoder submodules HEIF_DECODERS does not list: ${unlisted.join(", ")}`)
	}

	const gitmodules = git(checkout, ["show", `${commit}:.gitmodules`])

	return HEIF_DECODERS.map(decoder => {
		const pin = pins.get(decoder.path)
		const url = submoduleUrl(gitmodules, decoder.path)

		if (pin === undefined || url === undefined) {
			throw new Error(`filen-rs ${commit} has no submodule at ${decoder.path} (pin ${pin ?? "none"}, url ${url ?? "none"})`)
		}

		const submodule = join(checkout, decoder.path)

		try {
			git(submodule, ["cat-file", "-e", pin])
		} catch (error) {
			throw new Error(
				`${submodule} does not have ${pin} — run git submodule update --init ${decoder.path} in ${checkout}, then git -C ${submodule} fetch origin ${pin}`,
				{ cause: error }
			)
		}

		return {
			pin,
			notice: heifDecoderNotice(decoder, { url, pin }, commit, file => git(submodule, ["show", `${pin}:${file}`]), linked)
		}
	})
}

/** The value of a `--flag=value` command-line argument. */
export function argValue(flag: string, argv: readonly string[] = process.argv.slice(2)): string | undefined {
	return argv.find(arg => arg.startsWith(`${flag}=`))?.slice(flag.length + 1)
}

/**
 * Which filen-rs checkout the crate lists come from, and which candidate supplied it: `--filen-rs`, then
 * `FILEN_RS_PATH`, then `sibling` (a filen-rs checkout beside filen-ts).
 *
 * The apps' filen-rs submodules are deliberately NOT candidates: each is pinned by its own native build on its own
 * schedule and routinely sits at a different SDK release, so falling through to one would attribute one release's
 * crates to another's build.
 */
export function resolveFilenRsCheckout(sibling: string): { path: string; source: string } {
	const candidates: { path: string; source: string }[] = [
		{ path: argValue("--filen-rs") ?? "", source: "--filen-rs" },
		{ path: process.env["FILEN_RS_PATH"] ?? "", source: "FILEN_RS_PATH" },
		{ path: sibling, source: "sibling" }
	]

	for (const candidate of candidates) {
		if (candidate.path.length > 0 && existsSync(join(candidate.path, "Cargo.lock"))) {
			return candidate
		}
	}

	throw new Error(
		`no filen-rs checkout with a Cargo.lock — tried ${candidates.map(c => `${c.source}=${c.path.length > 0 ? c.path : "(unset)"}`).join(", ")}`
	)
}

/**
 * The workspace Cargo.lock of a filen-rs checkout at the RELEASE TAG `filen-js@<sdkVersion>`, after checking that the
 * tag's filen-sdk-rs declares that version.
 *
 * Reading the checkout's working tree instead would attribute whatever the branch happens to be at — measurably a
 * different crate set — and a version equality check alone cannot catch that, because the working tree still declares
 * the same version. `allowUntagged` reads the working tree when the tag is missing (a local experiment only): the ref is
 * then `worktree@<sha>`, which every payload test rejects.
 */
export function filenRsReleaseLock(checkout: string, sdkVersion: string, allowUntagged: boolean): { lock: string; ref: string } {
	const tag = `filen-js@${sdkVersion}`
	let ref = tag

	try {
		gitIn(checkout, ["rev-parse", "-q", "--verify", `refs/tags/${tag}`])
	} catch {
		if (!allowUntagged) {
			throw new Error(`${checkout} has no tag ${tag} — fetch it (git -C ${checkout} fetch --tags) or pass --allow-untagged`)
		}

		ref = `worktree@${gitIn(checkout, ["rev-parse", "--short", "HEAD"]).trim()}`
	}

	const atTag = ref === tag
	const cargoToml = atTag
		? gitIn(checkout, ["show", `${tag}:filen-sdk-rs/Cargo.toml`])
		: readFileSync(join(checkout, "filen-sdk-rs", "Cargo.toml"), "utf8")
	const lock = atTag ? gitIn(checkout, ["show", `${tag}:Cargo.lock`]) : readFileSync(join(checkout, "Cargo.lock"), "utf8")
	const declared = /^\s*version\s*=\s*"([^"]+)"/m.exec(cargoToml.split("[dependencies]")[0] ?? cargoToml)?.[1]

	if (declared !== sdkVersion) {
		throw new Error(`${checkout} at ${ref} declares filen-sdk-rs ${declared ?? "(none)"}, expected ${sdkVersion}`)
	}

	return { lock, ref }
}
