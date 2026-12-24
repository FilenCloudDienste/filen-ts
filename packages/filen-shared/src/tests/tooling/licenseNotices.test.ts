import { afterEach, describe, expect, it } from "vitest"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
	describeCargoCrate,
	describedNotice,
	describeLicensing,
	emojiDataNotices,
	crateSourceDir,
	finalizeNotices,
	gitBlobId,
	HEIF_DECODERS,
	lockedCrates,
	npmPackageNotice,
	pinnedHeifDecoderNotices,
	poolLicenseTexts,
	repositoryOf,
	sortNoticeTexts,
	spdxOf,
	vendoredNotice,
	workspacePatches,
	type PoolableNotice
} from "@filen/shared/tooling"

// `printf "diff\n" | git hash-object --stdin`.
const GIT_BLOB_OF_DIFF = "e7794243bf97797747391c277f2adf2098484682"

const APACHE =
	"Apache License\nVersion 2.0, January 2004\n\nTERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION\n\nAPPENDIX: How to apply the Apache License to your work."

const dirs: string[] = []

function packageDir(files: Record<string, string>): string {
	const dir = mkdtempSync(join(tmpdir(), "notices-"))

	dirs.push(dir)

	for (const [name, text] of Object.entries(files)) {
		writeFileSync(join(dir, name), text)
	}

	return dir
}

afterEach(() => {
	for (const dir of dirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true })
	}
})

describe("describeLicensing", () => {
	it("elects the lightest alternative and lifts the holder out of the terms", () => {
		const dir = packageDir({
			"LICENSE-MIT": "MIT License\nCopyright (c) 2020 Someone\n\nPermission is hereby granted.",
			"LICENSE-APACHE": APACHE
		})

		expect(describeLicensing(dir, "(MIT OR Apache-2.0)")).toEqual({
			copyright: ["Copyright (c) 2020 Someone"],
			terms: ["MIT License\n\nPermission is hereby granted."]
		})
	})

	it("ships every license file for a conjunction", () => {
		const dir = packageDir({
			"LICENSE-MIT": "Permission is hereby granted.",
			"LICENSE-ZLIB": "This software is provided as-is."
		})

		expect(describeLicensing(dir, "MIT AND Zlib").terms.sort()).toEqual([
			"Permission is hereby granted.",
			"This software is provided as-is."
		])
	})

	it("describes nothing without a directory", () => {
		expect(describeLicensing(null, "MIT")).toEqual({ copyright: [], terms: [] })
	})
})

describe("describedNotice", () => {
	it("builds the entry in payload field order", () => {
		const dir = packageDir({ LICENSE: "Copyright (c) 2020 Someone\n\nPermission is hereby granted." })
		const entry = describedNotice({ name: "pkg", version: "1.0.0", license: "MIT", ecosystem: "npm", dir, repository: null })

		expect(Object.keys(entry)).toEqual(["name", "version", "license", "ecosystem", "copyright", "repository", "texts", "terms"])
		expect(entry).toEqual({
			name: "pkg",
			version: "1.0.0",
			license: "MIT",
			ecosystem: "npm",
			copyright: ["Copyright (c) 2020 Someone"],
			repository: null,
			texts: [],
			terms: ["Permission is hereby granted."]
		})
	})
})

describe("describeCargoCrate", () => {
	it("reads license and repository from Cargo.toml", () => {
		const dir = packageDir({
			"Cargo.toml": '[package]\nname = "crate"\nlicense = "MIT OR Apache-2.0"\nrepository = "https://github.com/o/crate"\n',
			"LICENSE-MIT": "Copyright (c) 2020 Someone\n\nPermission is hereby granted.",
			"LICENSE-APACHE": APACHE
		})

		expect(describeCargoCrate("crate", "1.0.0", dir)).toEqual({
			name: "crate",
			version: "1.0.0",
			license: "MIT OR Apache-2.0",
			ecosystem: "rust",
			copyright: ["Copyright (c) 2020 Someone"],
			repository: "https://github.com/o/crate",
			texts: [],
			terms: ["Permission is hereby granted."]
		})
	})

	it("is UNKNOWN without a directory or manifest", () => {
		const expected = { license: "UNKNOWN", repository: null, copyright: [], terms: [] }

		expect(describeCargoCrate("crate", "1.0.0", null)).toMatchObject(expected)
		expect(describeCargoCrate("crate", "1.0.0", packageDir({}))).toMatchObject(expected)
	})

	it("describes a workspace checkout by the member that declares the crate", () => {
		const root = packageDir({
			"Cargo.toml": '[workspace]\nmembers = ["codec", "codec-derive"]\n',
			LICENSE: "Copyright (c) 2019 Root\n\nRoot terms apply."
		})

		for (const member of ["codec", "codec-derive"]) {
			mkdirSync(join(root, member))
			writeFileSync(
				join(root, member, "Cargo.toml"),
				`[package]\nname = "${member}"\nlicense = "MIT"\nrepository = "https://github.com/o/${member}"\n\n[lib]\nname = "codec"\n`
			)
		}

		writeFileSync(join(root, "codec", "LICENSE"), "Copyright (c) 2020 Member\n\nMember terms apply.")

		expect(describeCargoCrate("codec", "1.0.0", root)).toMatchObject({
			license: "MIT",
			repository: "https://github.com/o/codec",
			copyright: ["Copyright (c) 2020 Member"],
			terms: ["Member terms apply."]
		})
		// A member without a license file is covered by the workspace's.
		expect(describeCargoCrate("codec-derive", "1.0.0", root)).toMatchObject({
			license: "MIT",
			repository: "https://github.com/o/codec-derive",
			copyright: ["Copyright (c) 2019 Root"],
			terms: ["Root terms apply."]
		})
	})

	it("reads the fields a workspace member inherits from the workspace root", () => {
		const root = packageDir({
			"Cargo.toml":
				'[workspace]\nmembers = ["dotted", "inline", "silent"]\n\n[workspace.package]\nlicense = "MIT"\nrepository = "https://github.com/o/workspace"\n'
		})
		const members = {
			dotted: "license.workspace = true\nrepository.workspace = true\n",
			inline: "license = { workspace = true }\nrepository = { workspace = true }\n",
			// Inherits nothing, so cargo gives it no license either.
			silent: ""
		}

		for (const [member, fields] of Object.entries(members)) {
			mkdirSync(join(root, member))
			writeFileSync(join(root, member, "Cargo.toml"), `[package]\nname = "${member}"\n${fields}`)
		}

		const inherited = { license: "MIT", repository: "https://github.com/o/workspace" }

		expect(describeCargoCrate("dotted", "1.0.0", root)).toMatchObject(inherited)
		expect(describeCargoCrate("inline", "1.0.0", root)).toMatchObject(inherited)
		expect(describeCargoCrate("silent", "1.0.0", root)).toMatchObject({ license: "UNKNOWN", repository: null })
	})
})

describe("finalizeNotices", () => {
	it("pools terms, drops them and sorts by name then version", () => {
		const entry = (name: string, version: string, license: string, terms: string[]) => ({
			name,
			version,
			license,
			ecosystem: "npm" as const,
			copyright: [],
			repository: null,
			texts: [],
			terms
		})

		const { texts, notices } = finalizeNotices([
			entry("b", "1.0.0", "Apache-2.0", [APACHE]),
			entry("a", "2.0.0", "MIT", ["Permission is hereby granted."]),
			entry("a", "1.0.0", "MIT", [])
		])

		expect(texts).toEqual([APACHE, "Permission is hereby granted."])
		expect(notices.map(notice => [notice.name, notice.version, notice.texts])).toEqual([
			["a", "1.0.0", []],
			["a", "2.0.0", [1]],
			["b", "1.0.0", [0]]
		])
		expect(notices.every(notice => !("terms" in notice))).toBe(true)
	})
})

describe("sortNoticeTexts", () => {
	it("orders the texts and points every entry at the same texts as before", () => {
		const entry = (name: string, texts: number[]) => ({
			name,
			version: "1.0.0",
			license: "MIT",
			ecosystem: "npm" as const,
			copyright: [],
			repository: null,
			texts
		})
		const payload = { texts: ["MIT b", "Apache", "MIT a"], notices: [entry("x", [0, 2]), entry("y", [1]), entry("z", [])] }
		const sorted = sortNoticeTexts(payload)

		expect(sorted.texts).toEqual(["Apache", "MIT a", "MIT b"])
		expect(sorted.notices.map(notice => notice.texts.map(index => sorted.texts[index]))).toEqual([["MIT b", "MIT a"], ["Apache"], []])
	})
})

describe("poolLicenseTexts", () => {
	function notice(license: string, terms: string[]): PoolableNotice {
		return { license, terms, texts: [] }
	}

	it("pools whitespace variants and lends the Apache text only to Apache-elected packages", () => {
		const mit = notice("MIT", ["Permission is  hereby\ngranted."])
		const wrapped = notice("MIT", ["Permission is hereby granted."])
		const apache = notice("Apache-2.0", [APACHE])
		const bareApache = notice("Apache-2.0 OR GPL-3.0", [])
		const bareMit = notice("MIT OR Apache-2.0", [])

		const texts = poolLicenseTexts([mit, wrapped, apache, bareApache, bareMit])

		expect(texts).toEqual(["Permission is  hereby\ngranted.", APACHE])
		expect([mit.texts, wrapped.texts, apache.texts, bareApache.texts, bareMit.texts]).toEqual([[0], [0], [1], [1], []])
	})

	it("shares only identical texts with an entry that keeps its texts verbatim", () => {
		const mit = notice("MIT", ["Permission is  hereby\ngranted."])
		const kept = notice("MIT", ["Permission is hereby\fgranted."])
		const same = notice("MIT", ["Permission is hereby\fgranted."])
		const apache = notice("Apache-2.0", [APACHE])
		const texts = poolLicenseTexts([mit, kept, same, apache], entry => entry !== mit)

		expect(texts).toEqual(["Permission is  hereby\ngranted.", "Permission is hereby\fgranted.", APACHE])
		expect([mit.texts, kept.texts, same.texts]).toEqual([[0], [1], [1]])
	})

	it("throws when no canonical Apache text was pooled", () => {
		expect(() => poolLicenseTexts([notice("MIT", ["Permission is hereby granted."])])).toThrow(/canonical Apache-2.0/)
	})
})

describe("manifest fields", () => {
	it("reads SPDX ids and repository urls in their legacy shapes", () => {
		expect(spdxOf("MIT")).toBe("MIT")
		expect(spdxOf({ type: "ISC" })).toBe("ISC")
		expect(spdxOf([{ type: "BSD-3-Clause" }])).toBe("BSD-3-Clause")
		expect(spdxOf(undefined)).toBe("UNKNOWN")
		expect(repositoryOf({ url: "git+https://github.com/a/b.git" })).toBe("https://github.com/a/b")
		expect(repositoryOf(undefined)).toBeNull()
	})
})

describe("vendoredNotice", () => {
	const component = {
		name: "codec",
		version: "1.0.0",
		license: "LGPL-2.1-or-later",
		copyright: ["Copyright (c) the library developers", "Copyright (c) the library developers"],
		repository: "https://example.com/codec.git",
		terms: ["Built from codec 1.0.0 with --enable-decoder=x.", "LGPL terms"]
	}

	it("shapes the entry in the payload's field order, terms kept verbatim and holders deduplicated", () => {
		const entry = vendoredNotice(component, "vendored")

		expect(JSON.stringify(entry)).toBe(
			JSON.stringify({
				name: "codec",
				version: "1.0.0",
				license: "LGPL-2.1-or-later",
				ecosystem: "vendored",
				copyright: ["Copyright (c) the library developers"],
				repository: "https://example.com/codec.git",
				texts: [],
				terms: ["Built from codec 1.0.0 with --enable-decoder=x.", "LGPL terms"]
			})
		)
	})

	it("refuses a component that would ship without a license text or a holder", () => {
		expect(() => vendoredNotice({ ...component, terms: [] }, "vendored")).toThrow("codec@1.0.0")
		expect(() => vendoredNotice({ ...component, terms: [" "] }, "vendored")).toThrow("license text")
		expect(() => vendoredNotice({ ...component, copyright: [] }, "vendored")).toThrow("copyright")
		expect(() => vendoredNotice({ ...component, version: "" }, "vendored")).toThrow("version")
	})
})

describe("emojiDataNotices", () => {
	it("lists emojibase-data and the CLDR annotations it carries, with the installed version and both licenses", () => {
		const root = packageDir({})
		const pkg = join(root, "node_modules", "emojibase-data")
		const cldr = join(root, "scripts", "licenses", "cldr")

		mkdirSync(pkg, { recursive: true })
		mkdirSync(cldr, { recursive: true })
		writeFileSync(join(pkg, "package.json"), JSON.stringify({ version: "18.0.0" }))
		writeFileSync(join(pkg, "LICENSE"), "MIT terms")
		writeFileSync(join(cldr, "LICENSE"), "Unicode terms")

		const notices = emojiDataNotices(root)

		expect(notices.map(({ name, version, license, ecosystem }) => [name, version, license, ecosystem])).toEqual([
			["emojibase-data", "18.0.0", "MIT", "vendored"],
			["Unicode CLDR emoji annotations", "emojibase-data 18.0.0", "Unicode-3.0", "vendored"]
		])
		expect(notices.map(notice => notice.terms.at(-1))).toEqual(["MIT terms", "Unicode terms"])

		// The file the notices name is the one shipped.
		const shipped = /as packages\/filen-shared\/(\S+\.ts)\./.exec(notices[0]?.terms[0] ?? "")?.[1] ?? ""

		expect(existsSync(new URL(`../../../${shipped}`, import.meta.url))).toBe(true)
	})

	it("refuses a filen-web without emojibase-data installed", () => {
		expect(() => emojiDataNotices(packageDir({}))).toThrow("pnpm install")
	})
})

describe("pinnedHeifDecoderNotices", () => {
	const commit = "f".repeat(40)
	const pin = "a".repeat(40)
	const gitmodules = HEIF_DECODERS.map(
		({ name, path }) => `[submodule "${path}"]\n\tpath = ${path}\n\turl = https://github.com/upstream/${name}.git\n`
	).join("")
	const tree = HEIF_DECODERS.map(({ path }) => `160000 commit ${pin}\t${path}\n`).join("")
	const git = (answers: { tree?: string; gitmodules?: string; initialised?: boolean }) => (_dir: string, args: string[]) => {
		switch (args[0]) {
			case "ls-tree":
				return answers.tree ?? tree
			case "cat-file":
				if (answers.initialised === false) throw new Error("bad object")

				return ""
			default:
				if (args[1] === `${commit}:.gitmodules`) return answers.gitmodules ?? gitmodules

				// Every file at once: the readers each pick their own line.
				return "Copyright (c) 2017 Holder\nproject(libheif VERSION 1.2.3)\nproject(libde265 VERSION 1.2.3)\nproject('dav1d', version: '1.2.3')\n"
		}
	}
	const run = (answers: Parameters<typeof git>[0]) =>
		pinnedHeifDecoderNotices("/filen-rs", commit, source => `Linked: ${source}.`, git(answers))

	it("describes each decoder at its pin, naming the filen-rs commit that pins it", () => {
		const decoders = run({})

		expect(decoders.map(({ pin: at, notice }) => [notice.name, notice.version, at])).toEqual(
			HEIF_DECODERS.map(({ name }) => [name, "1.2.3", pin])
		)

		for (const { notice } of decoders) {
			expect(notice.repository).toBe(`https://github.com/upstream/${notice.name}`)
			expect(notice.copyright[0]).toBe("Copyright (c) 2017 Holder")
			expect(notice.terms[1]).toBe(
				`Linked: ${notice.name} 1.2.3 from https://github.com/upstream/${notice.name}/tree/${pin}, the submodule heif-decoder/deps/${notice.name} of filen-rs at https://github.com/FilenCloudDienste/filen-rs/tree/${commit}.`
			)
		}
	})

	it("refuses a decoder it does not know, one that is gone, and a submodule without its pinned commit", () => {
		expect(() => run({ tree: `${tree}160000 commit ${pin}\theif-decoder/deps/x265\n` })).toThrow("heif-decoder/deps/x265")
		expect(() => run({ tree: tree.split("\n").slice(1).join("\n") })).toThrow("no submodule at heif-decoder/deps/libheif")
		expect(() => run({ gitmodules: "" })).toThrow("no submodule at heif-decoder/deps/libheif")
		// The update alone only gets the pin of what is checked out, which need not be the commit described.
		expect(() => run({ initialised: false })).toThrow(
			`git submodule update --init heif-decoder/deps/libheif in /filen-rs, then git -C /filen-rs/heif-decoder/deps/libheif fetch origin ${pin}`
		)
	})
})

describe("lockedCrates", () => {
	it("lists third-party crates and skips workspace members", () => {
		const lock = [
			"version = 4",
			"",
			"[[package]]",
			'name = "filen-sdk-rs"',
			'version = "0.5.32"',
			"",
			"[[package]]",
			'name = "libc"',
			'version = "0.2.191"',
			'source = "registry+https://github.com/rust-lang/crates.io-index"',
			"",
			"[[package]]",
			'name = "forked"',
			'version = "1.0.0"',
			'source = "git+https://github.com/example/forked?rev=abc#abcdef1234"',
			""
		].join("\n")

		expect(lockedCrates(lock)).toEqual([
			{ name: "libc", version: "0.2.191", source: "registry+https://github.com/rust-lang/crates.io-index" },
			{ name: "forked", version: "1.0.0", source: "git+https://github.com/example/forked?rev=abc#abcdef1234" }
		])
	})
})

describe("crateSourceDir", () => {
	it("finds a registry crate by name-version and a git crate by its abbreviated revision", () => {
		const root = packageDir({})

		mkdirSync(join(root, "libc-0.2.191"))
		mkdirSync(join(root, "abcdef1"))

		expect(crateSourceDir([root], { name: "libc", version: "0.2.191", source: "registry+x" })).toBe(join(root, "libc-0.2.191"))
		expect(crateSourceDir([root], { name: "forked", version: "1.0.0", source: "git+x#abcdef1234" })).toBe(join(root, "abcdef1"))
		expect(crateSourceDir([root], { name: "absent", version: "1.0.0", source: "registry+x" })).toBeUndefined()
	})
})

describe("workspacePatches and npmPackageNotice", () => {
	it("reads patchedDependencies and names the patch in the notice of a patched package", () => {
		const workspace = packageDir({
			"pnpm-workspace.yaml":
				"packages:\n  - packages/*\npatchedDependencies:\n  # why\n  'pkg@1.0.0': patches/pkg@1.0.0.patch\n  other: patches/other.patch\nallowBuilds:\n  x: true\n"
		})
		const patches = workspacePatches(join(workspace, "pnpm-workspace.yaml"))
		const dir = packageDir({
			"package.json": JSON.stringify({
				name: "pkg",
				version: "1.0.0",
				license: "MIT",
				repository: { type: "git", url: "git+https://github.com/o/pkg.git" }
			}),
			LICENSE: "Copyright (c) Someone\n\nPermission is hereby granted."
		})

		expect([...patches]).toEqual([
			["pkg@1.0.0", "patches/pkg@1.0.0.patch"],
			["other", "patches/other.patch"]
		])
		expect(npmPackageNotice({ name: "pkg", version: "1.0.0", dir }, patches, "https://repo")).toMatchObject({
			name: "pkg",
			license: "MIT",
			ecosystem: "npm",
			copyright: ["Copyright (c) Someone"],
			repository: "https://github.com/o/pkg",
			terms: [
				"Modified: pkg 1.0.0 as published, with the patch patches/pkg@1.0.0.patch from the filen-ts repository (https://repo) applied. That patch is the whole of the change to its source.",
				"Permission is hereby granted."
			]
		})
		// Named by its git blob too, from the root the patch paths are relative to.
		writeFileSync(join(workspace, "patches-file.patch"), "diff\n")
		expect(
			npmPackageNotice({ name: "pkg", version: "1.0.0", dir }, new Map([["pkg", "patches-file.patch"]]), "https://repo", {
				root: workspace,
				url: "https://blobs"
			})?.terms[0]
		).toBe(
			`Modified: pkg 1.0.0 as published, with the patch patches-file.patch from the filen-ts repository (https://repo) applied: git blob ${GIT_BLOB_OF_DIFF}, at https://blobs/${GIT_BLOB_OF_DIFF}. That patch is the whole of the change to its source.`
		)
		expect(gitBlobId(join(workspace, "patches-file.patch"))).toBe(GIT_BLOB_OF_DIFF)
		expect(() => npmPackageNotice({ name: "pkg", version: "2.0.0", dir }, patches, "https://repo")).toThrow(/run pnpm install/)
		expect(npmPackageNotice({ name: "pkg", version: "1.0.0", dir: join(dir, "missing") }, patches, "https://repo")).toBeNull()
	})
})
