/**
 * URI-encoding regression suite for the offline lib.
 *
 * Guards the class of bug where disk addressing bypasses expo-file-system's encoding
 * pipeline: the (patched — see the expo-file-system patch in patches/) `encodePathChars`
 * runs ONLY on Paths.join / File-Directory-constructor REST arguments. Pre-joining a raw
 * decrypted name into a single string (`base + rawPath`) skips it, so names containing
 * `[ ] ^ |` (and friends) reach the native layer raw and every stat misses — the
 * on-device symptom is "Missing on disk after sync: …" for any such filename
 * (regression, originally fixed in f855d5d).
 *
 * Uses the encoding-faithful strict mock (@/tests/mocks/strictUriExpoFileSystem), which
 * keys its backing store by the fully-encoded uri exactly like the native layer does —
 * a raw-bracket lookup can never match a properly-stored file.
 */
import { vi, describe, it, expect, beforeEach } from "vitest"

vi.mock("expo-crypto", async () => await import("@/tests/mocks/expoCrypto"))

vi.mock("expo-file-system", async () => await import("@/tests/mocks/strictUriExpoFileSystem"))

const H = vi.hoisted(() => {
	const holders: {
		// Raw root-relative paths (leading "/") the fake downloader materializes, with sizes.
		downloadPlan: { path: string; size: number }[]
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		listing: { files: any[]; dirs: any[] }
		// What a single-file download writes to its destination; null leaves the destination alone.
		fileBytes: Uint8Array | null
	} = {
		downloadPlan: [],
		fileBytes: null,
		listing: {
			files: [],
			dirs: []
		}
	}

	return holders
})

vi.mock("@/features/transfers/transfers", () => ({
	default: {
		// Mirrors the REAL SDK downloader: writes bytes to disk natively under their RAW
		// names — on device those land at the correctly-encoded native paths.
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		download: async (args: any) => {
			const { strictFs, strictFsHelpers } = await import("@/tests/mocks/strictUriExpoFileSystem")

			if (H.fileBytes) {
				strictFs.set(args.destination.uri, H.fileBytes)
			}

			for (const planned of H.downloadPlan) {
				strictFsHelpers.writeFileAt(args.destination.uri, planned.path, new Uint8Array(planned.size))
			}

			return {
				files: [],
				directories: []
			}
		}
	}
}))

vi.mock("@/lib/auth", () => ({
	default: {
		getSdkClients: async () => ({
			authedSdkClient: {
				listDirRecursiveWithPaths: async () => H.listing
			}
		})
	}
}))

vi.mock("@/lib/cache", () => ({
	default: {
		directoryUuidToAnySharedDirWithContext: new Map()
	}
}))

vi.mock("@/features/drive/queries/useDriveItems.query", () => ({
	driveItemsQueryUpdate: vi.fn()
}))

vi.mock("@/lib/sdkUnwrap", async () => await import("@/tests/mocks/sdkUnwrapSynthetic"))

vi.mock("@/lib/sdkErrors", () => ({ unwrapSdkError: () => null }))

vi.mock("@filen/sdk-rs", async () => ({
	...(await import("@/tests/mocks/sdkRs")),
	ErrorKind: {
		FolderNotFound: "FolderNotFound"
	}
}))

import { strictFs, strictFsHelpers } from "@/tests/mocks/strictUriExpoFileSystem"
import { Offline, VERSION as OFFLINE_VERSION } from "@/features/offline/offline"
import type { DriveItem } from "@/types"
import { makeFileItem, makeDirItem, makeParent, makeListingFile, makeListingDir } from "@/tests/fixtures/offline"
import type { OfflineParent } from "@/features/offline/offlineHelpers"

const TREE_UUID = "11111111-1111-4111-8111-111111111111"
const PARENT_UUID = "22222222-2222-4222-8222-222222222222"
const BASE_DIR_URI = `file:///shared/group.io.filen.app/offline/v${OFFLINE_VERSION}`
const TREE_DIR_URI = `${BASE_DIR_URI}/directories/${TREE_UUID}`

// The exact on-device regression filename plus the rest of the native-fatal /
// encoding-sensitive set.
const NASTY_NAMES = [
	"MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.3].V2.mp3",
	"brackets [x] ^caret^ |pipe|.bin",
	"literal %20 percent.jpg",
	"plain spaces and 'quotes'.png",
	"umlauts äöü ß.txt",
	'braces {b} `tick` "quotes" <angle>.dat'
]

function fileUuid(index: number): string {
	const n = (index + 0x10).toString(16).padStart(8, "0")

	return `${n}-0000-4000-8000-${(index + 0x10).toString(16).padStart(12, "0")}`
}

function setupNastyTreeFixture(): { directory: DriveItem; parent: OfflineParent } {
	const files = NASTY_NAMES.map((name, index) => makeListingFile(fileUuid(index), name, name))

	H.listing = {
		files,
		dirs: []
	}
	H.downloadPlan = NASTY_NAMES.map(name => ({
		path: `/${name}`,
		size: 100
	}))

	return {
		directory: makeDirItem(TREE_UUID, "Nasty"),
		parent: makeParent(PARENT_UUID)
	}
}

describe("offline disk addressing survives URI-illegal filename characters", () => {
	beforeEach(() => {
		strictFsHelpers.reset()
		vi.clearAllMocks()
	})

	it("initial store of a tree with [ ] ^ | { } space % names commits without verify errors", async () => {
		const { directory, parent } = setupNastyTreeFixture()
		const offline = new Offline()

		// The regression threw "Missing on disk after sync: /MusicBrainz - … [id3v2.3].V2.mp3"
		// out of storeDirectory because the verify stat bypassed the encoding pipeline.
		const errors = await offline.storeDirectory({
			directory,
			parent
		})

		expect(errors).toEqual([])
		expect(strictFsHelpers.has(`${TREE_DIR_URI}/${TREE_UUID}.filenmeta`)).toBe(true)
	})

	it("a thorough (disk-verified) no-op pass over the committed tree reports zero errors", async () => {
		const { directory, parent } = setupNastyTreeFixture()
		const offline = new Offline()

		await offline.storeDirectory({
			directory,
			parent
		})

		const errors = await offline.reconcileTree({
			directory,
			parent,
			skipIndexUpdate: true,
			thorough: true
		})

		expect(errors).toEqual([])
	})

	it("getLocalFile resolves a nested file whose name contains brackets", async () => {
		const { directory, parent } = setupNastyTreeFixture()
		const offline = new Offline()

		await offline.storeDirectory({
			directory,
			parent
		})

		const nested = makeFileItem(fileUuid(0), NASTY_NAMES[0] as string)
		const localFile = await offline.getLocalFile(nested)

		expect(localFile).not.toBeNull()
		expect(localFile?.exists).toBe(true)
	})

	it("an index-only no-op pass over the committed tree is a true fixed point (no errors, meta untouched)", async () => {
		const { directory, parent } = setupNastyTreeFixture()
		const offline = new Offline()

		await offline.storeDirectory({
			directory,
			parent
		})

		const errors = await offline.reconcileTree({
			directory,
			parent,
			skipIndexUpdate: true
		})

		expect(errors).toEqual([])
	})

	it("a new file downloaded on its own into a new directory lands at its encoded path", async () => {
		const { directory, parent } = setupNastyTreeFixture()
		const offline = new Offline()

		await offline.storeDirectory({
			directory,
			parent
		})

		const newUuid = fileUuid(NASTY_NAMES.length)
		const [firstName = "", secondName = ""] = NASTY_NAMES

		H.listing = {
			files: [...H.listing.files, makeListingFile(newUuid, `${secondName}.d/new ${firstName}`, `new ${firstName}`)],
			dirs: [makeListingDir(fileUuid(NASTY_NAMES.length + 1), `${secondName}.d`, `${secondName}.d`)]
		}
		H.downloadPlan = []
		H.fileBytes = new Uint8Array(100)

		const errors = await offline.reconcileTree({
			directory,
			parent
		})

		H.fileBytes = null

		expect(errors).toEqual([])
		expect((await offline.getLocalFile(makeFileItem(newUuid, `new ${firstName}`)))?.exists).toBe(true)
	})
})

// Whoever wrote the item chose its name: "../x" would put the data file, and the delete before the download, one level up.
describe("a standalone file whose name is not a single path component", () => {
	const FILE_UUID = "33333333-3333-4333-8333-333333333333"
	const SIBLING_UUID = "44444444-4444-4444-8444-444444444444"
	const FILES_DIR_URI = `${BASE_DIR_URI}/files`

	function filesOf(uuid: string): string[] {
		return [...strictFs].filter(([uri, entry]) => entry !== "dir" && uri.startsWith(`${FILES_DIR_URI}/${uuid}/`)).map(([uri]) => uri)
	}

	beforeEach(() => {
		strictFsHelpers.reset()
		strictFsHelpers.writeFileAt(FILES_DIR_URI, `${SIBLING_UUID}/keep.txt`, new Uint8Array(1))
		H.downloadPlan = []
	})

	it.each([
		["../x.jpg", ".._x.jpg"],
		["../../../../files/x.jpg", ".._.._.._.._files_x.jpg"],
		["..", "__"],
		["", "_"],
		["a/b.jpg", "a_b.jpg"]
	])("%j is stored, healed and found as %j inside its own directory", async (name, safe) => {
		const offline = new Offline()
		const item = makeFileItem(FILE_UUID, name, 3n)
		const parent = makeParent(PARENT_UUID)
		const expected = [`${FILES_DIR_URI}/${FILE_UUID}/${safe}`, `${FILES_DIR_URI}/${FILE_UUID}/${FILE_UUID}.filenmeta`].sort()

		H.fileBytes = new Uint8Array(3)

		await offline.storeFile({ file: item, parent })

		expect(filesOf(FILE_UUID).sort()).toEqual(expected)
		expect((await offline.getLocalFile(item))?.uri).toBe(expected.find(uri => uri.endsWith(`/${safe}`)))

		// The heal must not take its own data file for a stale one: this download delivers nothing.
		H.fileBytes = null

		await offline.redownloadStandaloneFile({ item, parent })

		expect(filesOf(FILE_UUID).sort()).toEqual(expected)
		expect(filesOf(SIBLING_UUID)).toHaveLength(1)
	})

	// Earlier versions joined the raw name, so "a/b.jpg" lies in a subdirectory of the item's own directory.
	it.each([
		["a/b.jpg", "a_b.jpg", true],
		["../x.jpg", ".._x.jpg", false]
	])("%j stored at its raw path is found only inside its own directory", async (name, safe, found) => {
		const item = makeFileItem(FILE_UUID, name, 3n)

		H.fileBytes = new Uint8Array(3)

		await new Offline().storeFile({ file: item, parent: makeParent(PARENT_UUID) })

		strictFs.delete(`${FILES_DIR_URI}/${FILE_UUID}/${safe}`)

		const rawUri = strictFsHelpers.writeFileAt(`${FILES_DIR_URI}/${FILE_UUID}`, name, new Uint8Array(3))
		const localFile = await new Offline().getLocalFile(item)

		expect(localFile?.uri ?? null).toBe(found ? rawUri : null)
	})

	it("a remote rename to such a name stays inside the directory", async () => {
		const offline = new Offline()
		const parent = makeParent(PARENT_UUID)

		H.fileBytes = new Uint8Array(3)

		await offline.storeFile({ file: makeFileItem(FILE_UUID, "x.jpg", 3n), parent })
		await offline.renameStandaloneFile({ item: makeFileItem(FILE_UUID, "../y.jpg", 3n), parent })

		expect(filesOf(FILE_UUID).sort()).toEqual([
			`${FILES_DIR_URI}/${FILE_UUID}/.._y.jpg`,
			`${FILES_DIR_URI}/${FILE_UUID}/${FILE_UUID}.filenmeta`
		])
		expect(filesOf(SIBLING_UUID)).toHaveLength(1)
	})
})
