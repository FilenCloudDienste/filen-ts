import { describe, expect, expectTypeOf, it } from "vitest"
import type { EntryAccess, File, UuidStr } from "@filen/sdk-rs"
import { AUDIO_FORMATS, CODE_FILE_EXTENSIONS, fileIconKey as sharedFileIconKey } from "@filen/shared"
import { codeLanguageExtensions } from "@filen/office/core/code"
import { narrowItem, asDirectoryOrFile, type DriveItem } from "@/features/drive/lib/item"
import {
	bufferedSizeCap,
	canOpenAsText,
	canPreview,
	canPreviewWith,
	CATEGORY_POLICY,
	CODE_DERIVATION_EXCLUSIONS,
	CODE_EXTENSIONS,
	EXTENSION_TIERS,
	fileTypeExtension,
	isStreamedCategory,
	itemTypeExtension,
	needsImageTransform,
	ENTRY_RANGE_BUFFER_CAP,
	opensAsLargeText,
	previewableSiblings,
	previewCategoryForExtension,
	previewType,
	PREVIEW_MAX_BYTES,
	SPREADSHEET_MAX_BYTES,
	TEXT_MAX_BYTES,
	TORRENT_MAX_BYTES,
	BINARY_ENTRY_MAX_BYTES,
	FONT_MAX_BYTES,
	type PreviewCategory,
	type StreamedCategory
} from "@/features/drive/lib/preview.logic"
import { anonPreviewability } from "@/features/publicLinks/lib/download.logic"
import { allowedMediaContentType } from "@/features/preview/lib/mediaType"
import { legacyUnprobedTransportStream } from "@/tests/support/legacySniff"
import { canOpenEntry } from "@/features/archive/lib/entryAccess.logic"
import { GEO_MAX_BYTES } from "@/features/preview/lib/geo/formats.logic"
import { DXF_MAX_BYTES } from "@/features/preview/lib/previewCaps"
import { previewKindLabelKey } from "@/features/drive/components/infoDialog.logic"
import { isPhotoCategory } from "@/features/photos/lib/predicate"
import { canEditImage, isTextCategory } from "@/features/drive/lib/previewSave.logic"
import { audioRoute } from "@/lib/media/audioRoute.logic"
import { HEIC_EXTENSIONS, IMAGE_FORMATS, streamsNatively } from "@/features/preview/lib/imageFormat"
import { capFor, deviceProfile, type DeviceProfile } from "@/lib/deviceProfile"
import { storeOf } from "@/tests/support/archiveEntries"
import { testUuid } from "@/tests/support/uuid"

// The policy table must reproduce the gates it replaced, row by row. The functions below are the gates as they were
// before the table, kept verbatim as the reference.

const MIB = 1024n * 1024n

const LEGACY_TEXT: ReadonlySet<PreviewCategory> = new Set(["text", "code", "markdown"])
const LEGACY_STREAMED: ReadonlySet<PreviewCategory> = new Set(["video", "audio", "image"])
const LEGACY_HEIC = new Set(["heic", "heif", "hif"])
const LEGACY_ENTRY: ReadonlySet<PreviewCategory> = new Set([
	"text",
	"code",
	"markdown",
	"pdf",
	"docx",
	"spreadsheet",
	"presentation",
	"image"
])
const LEGACY_KIND: Record<string, ReadonlySet<PreviewCategory>> = {
	image: new Set(["image", "rawImage"]),
	video: new Set(["video"]),
	audio: new Set(["audio"]),
	document: new Set(["pdf", "docx", "spreadsheet", "text", "markdown"])
}
const LEGACY_LABELS: Record<PreviewCategory, string | null> = {
	image: "drivePreviewKindImage",
	rawImage: "drivePreviewKindRawImage",
	video: "drivePreviewKindVideo",
	audio: "drivePreviewKindAudio",
	pdf: "drivePreviewKindPdf",
	docx: "drivePreviewKindDocx",
	spreadsheet: "drivePreviewKindSpreadsheet",
	presentation: "drivePreviewKindPresentation",
	ebook: "drivePreviewKindEbook",
	text: "drivePreviewKindText",
	code: "drivePreviewKindCode",
	markdown: "drivePreviewKindMarkdown",
	archive: "drivePreviewKindArchive",
	comic: "drivePreviewKindComic",
	iwork: "drivePreviewKindIwork",
	font: "drivePreviewKindFont",
	sqlite: "drivePreviewKindSqlite",
	geo: "drivePreviewKindGeo",
	model3d: "drivePreviewKindModel3d",
	cad: "drivePreviewKindCad",
	dicom: "drivePreviewKindDicom",
	torrent: "drivePreviewKindTorrent",
	email: "drivePreviewKindEmail",
	notebook: "drivePreviewKindNotebook",
	mailbox: "drivePreviewKindMailbox",
	subtitle: "drivePreviewKindSubtitle",
	calendar: "drivePreviewKindCalendar",
	contact: "drivePreviewKindContact",
	binaryInfo: "drivePreviewKindBinaryInfo",
	mermaid: "drivePreviewKindMermaid",
	other: null
}
const LEGACY_TRANSCODED = new Set(["mka", "ac3", "eac3", "ec3", "dts"])
const LEGACY_IMAGE_TIER = ["jpg", "jpeg", "png", "gif", "webp", "svg", "bmp", "ico", "apng", "avif", "heic", "heif", "hif"]
const JPEG_ALIASES = ["jfif", "jpe", "pjpeg", "pjp"]
// Formats our own decoders show, added after the policy table.
const DECODED_SINCE = ["qoi", "jxl", "svgz", "tif", "tiff", "psd", "psb", "eps", "epsf"]
const LEGACY_AUDIO_TIER = [
	"mp3",
	"m4a",
	"m4b",
	"aac",
	"wav",
	"ogg",
	"oga",
	"weba",
	"flac",
	"opus",
	"aiff",
	"aif",
	"caf",
	"mka",
	"ac3",
	"eac3",
	"ec3",
	"dts"
]

// An iWork document (added after the policy table) is listed by the SDK like an archive: no cap.
function legacyBufferedSizeCap(category: PreviewCategory): bigint | null {
	if (category === "rawImage" || category === "archive" || category === "comic" || category === "iwork") {
		return null
	}

	if (category === "spreadsheet") {
		return SPREADSHEET_MAX_BYTES
	}

	return LEGACY_TEXT.has(category) ? TEXT_MAX_BYTES : PREVIEW_MAX_BYTES
}

function legacyNeedsImageTransform(item: DriveItem): boolean {
	return LEGACY_HEIC.has(itemTypeExtension(item))
}

function legacyCanPreview(item: DriveItem): boolean {
	const base = asDirectoryOrFile(item)

	if (base.type !== "file" || base.data.undecryptable) {
		return false
	}

	if (legacyUnprobedTransportStream(item)) {
		return true
	}

	const category = previewType(item)

	if (category === "other") {
		return false
	}

	if (LEGACY_STREAMED.has(category) && !legacyNeedsImageTransform(item)) {
		return true
	}

	if (category === "presentation") {
		return true
	}

	const cap = legacyBufferedSizeCap(category)

	return cap === null || base.data.size <= cap
}

function legacyAnon(item: DriveItem): string {
	const base = asDirectoryOrFile(item)

	if (base.type !== "file" || base.data.undecryptable) {
		return "unpreviewable"
	}

	if (legacyUnprobedTransportStream(item)) {
		return "previewable"
	}

	const category = previewType(item)

	if (category === "other") {
		return "unpreviewable"
	}

	if (category === "archive") {
		return "archive"
	}

	if (category === "video" || category === "audio") {
		return "previewable"
	}

	const cap = legacyBufferedSizeCap(category)

	return cap === null || base.data.size <= cap ? "previewable" : "too-large"
}

// Video, audio and RAW entries open at any size, their viewer deciding by the
// entry's access kind.
const ENTRY_BY_ACCESS: ReadonlySet<PreviewCategory> = new Set(["video", "audio", "rawImage"])

function legacyCanOpenEntry(name: string, size: number): boolean {
	const category = previewCategoryForExtension(fileTypeExtension(name, null))

	if (category !== null && ENTRY_BY_ACCESS.has(category)) {
		return true
	}

	const cap = category === null || !LEGACY_ENTRY.has(category) ? null : legacyBufferedSizeCap(category)

	return cap !== null && size <= Number(cap)
}

// The changes made on purpose since: a PDF opens in ranges up to the device's ceiling, on the drive and on a public
// link alike, a public link reads a deck in ranges at any size, and streams an image the inline route can serve. A
// text-family file opens at any size, above its cap in the large text viewer.
function opensAsText(item: DriveItem): boolean {
	return CATEGORY_POLICY[previewType(item)].textFamily
}

// An entry of a text kind opens above its cap as large text, up to what the SDK worker holds to serve its ranges.
function expectedCanOpenEntry(name: string, size: number): boolean {
	const category = previewCategoryForExtension(fileTypeExtension(name, null))
	const textFamily = category !== null && CATEGORY_POLICY[category].textFamily

	return legacyCanOpenEntry(name, size) || (textFamily && size <= Number(ENTRY_RANGE_BUFFER_CAP))
}

function withinPdfCeiling(item: DriveItem): boolean {
	const max = deviceProfile().pdfRangedMax

	return max === null || item.data.size <= max
}

function expectedCanPreview(item: DriveItem): boolean {
	return previewType(item) === "pdf" ? withinPdfCeiling(item) : opensAsText(item) || legacyCanPreview(item)
}

function expectedAnon(item: DriveItem): string {
	switch (previewType(item)) {
		case "pdf":
			return withinPdfCeiling(item) ? "previewable" : "too-large"
		case "presentation":
			return "previewable"
		case "image":
			return allowedMediaContentType(item) === null ? legacyAnon(item) : "previewable"
		default:
			return opensAsText(item) ? "previewable" : legacyAnon(item)
	}
}

function fileNamed(name: string, size: bigint, mime = "application/octet-stream"): DriveItem {
	const uuid: UuidStr = testUuid(`${name}:${String(size)}`)
	const file: File = {
		uuid,
		stableUUID: undefined,
		parent: "22222222-2222-2222-2222-222222222222",
		size,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 1_700_000_000_000n,
		chunks: 1n,
		canMakeThumbnail: true,
		meta: { type: "decoded", data: { name, mime, modified: 1_700_000_000_000n, size, key: "key", version: 2 } }
	}

	return narrowItem(file)
}

// One name per category, plus the rows that take another path through the gates (HEIC, SVG, decoded audio, a CSV, a
// probed transport stream, a template).
const NAMES = [
	"photo.jpg",
	"logo.svg",
	"photo.heic",
	"DSCF0001.HIF",
	"shot.nef",
	"movie.mp4",
	"film.mkv",
	"clip.ts",
	"song.mp3",
	"film.mka",
	"doc.pdf",
	"report.docx",
	"memo.dot",
	"book.xlsx",
	"table.csv",
	"deck.pptx",
	"deck.pot",
	"notes.txt",
	"script.js",
	"readme.md",
	"bundle.zip",
	"setup.msi"
]
const CAPS = [TEXT_MAX_BYTES, SPREADSHEET_MAX_BYTES, PREVIEW_MAX_BYTES]
const PDF_CEILINGS = [2048n * MIB, 8192n * MIB]
const SIZES = [0n, ...[...CAPS, ...PDF_CEILINGS].flatMap(cap => [cap - 1n, cap, cap + 1n]), 50n * 1024n * MIB]
// Categories that joined after the table, each pinned by its own row test below rather than by the legacy gates.
const ADDED_CATEGORIES: ReadonlySet<PreviewCategory> = new Set([
	"font",
	"sqlite",
	"ebook",
	"geo",
	"model3d",
	"cad",
	"torrent",
	"email",
	"notebook",
	"mailbox",
	"subtitle",
	"calendar",
	"contact",
	"binaryInfo",
	"mermaid",
	"dicom"
])
const CATEGORIES = (Object.keys(CATEGORY_POLICY) as PreviewCategory[]).filter(category => !ADDED_CATEGORIES.has(category))
const DIRECT: EntryAccess = { type: "direct", packedBytes: 10n }

describe("CATEGORY_POLICY reproduces the gates it replaced", () => {
	it("opens every text category past its cap as large text", () => {
		for (const [category, policy] of Object.entries(CATEGORY_POLICY)) {
			expect(policy.aboveCap, category).toBe(policy.textFamily ? "largeText" : "refuse")
		}
	})

	it.each(NAMES)("%s: canPreview and anonPreviewability at every size boundary", name => {
		for (const size of SIZES) {
			const item = fileNamed(name, size)

			expect(canPreview(item), `${name} @ ${String(size)}`).toBe(expectedCanPreview(item))
			expect(anonPreviewability(item), `${name} @ ${String(size)}`).toBe(expectedAnon(item))
		}
	})

	it.each(NAMES)("%s: archive entries open at every size boundary", name => {
		for (const size of SIZES) {
			const entrySize = Number(size)

			expect(canOpenEntry(storeOf([{ path: name, access: DIRECT, size: entrySize }]), 0), `${name} @ ${String(size)}`).toBe(
				expectedCanOpenEntry(name, entrySize)
			)
		}
	})

	it("keeps HEIC routing by the type extension", () => {
		for (const name of NAMES) {
			const item = fileNamed(name, 1024n)

			expect(needsImageTransform(item), name).toBe(legacyNeedsImageTransform(item))
		}

		expect(needsImageTransform(fileNamed("IMG_0001", 1024n, "image/heic"))).toBe(true)
		expect(needsImageTransform(fileNamed("photo.jpg", 1024n, "image/heic"))).toBe(false)
	})

	it.each(CATEGORIES)("%s: every per-category answer", category => {
		const policy = CATEGORY_POLICY[category]

		// "other" never reached the old cap (every gate refused it first); its row says what it is: none.
		expect(bufferedSizeCap(category, deviceProfile())).toBe(category === "other" ? null : legacyBufferedSizeCap(category))
		expect(isStreamedCategory(category)).toBe(LEGACY_STREAMED.has(category))
		expect(isTextCategory(category)).toBe(LEGACY_TEXT.has(category))
		expect(policy.textFamily).toBe(LEGACY_TEXT.has(category))
		expect(isPhotoCategory(category)).toBe(category === "image" || category === "rawImage" || category === "video")
		expect(previewKindLabelKey(category)).toBe(LEGACY_LABELS[category])
		expect(policy.entry !== "none").toBe(LEGACY_ENTRY.has(category) || ENTRY_BY_ACCESS.has(category))
		expect(policy.pager).toBe(category !== "audio" && category !== "other")
		expect(policy.aboveCap).toBe(policy.textFamily ? "largeText" : "refuse")

		for (const [kind, categories] of Object.entries(LEGACY_KIND)) {
			expect(policy.assistantKind === kind, `${category} as ${kind}`).toBe(categories.has(category))
		}
	})

	it("pages every previewable item but audio, as before", () => {
		const items = NAMES.flatMap(name => SIZES.map(size => fileNamed(name, size)))
		const legacy = items.filter(item => expectedCanPreview(item) && previewType(item) !== "audio")

		expect(previewableSiblings(items)).toEqual(legacy)
	})

	it("derives the streamed categories from the table", () => {
		expectTypeOf<StreamedCategory>().toEqualTypeOf<"image" | "video" | "audio">()
	})

	it("keeps the image and audio tiers, now read from IMAGE_FORMATS and AUDIO_FORMATS", () => {
		// Plus the JPEG aliases and our own decoders' formats, added after the policy table.
		expect(
			[...IMAGE_FORMATS.keys()].filter(extension => !JPEG_ALIASES.includes(extension) && !DECODED_SINCE.includes(extension))
		).toEqual(LEGACY_IMAGE_TIER)
		// Plus WMA and bare MP2/MPA, decoded by FFmpeg in the remux worker, and the synthesized MIDI and tracker
		// formats, added after the policy table.
		const synthesized = [...AUDIO_FORMATS].filter(([, format]) => format.synth !== undefined).map(([extension]) => extension)

		expect([...AUDIO_FORMATS.keys()]).toEqual([...LEGACY_AUDIO_TIER, "wma", "mp2", "mpa", ...synthesized])
		expect(audioRoute({ extension: "xm", contentType: null, demoted: false })).toBe("transcode")
		expect(audioRoute({ extension: "mp2", contentType: "audio/mpeg", demoted: false })).toBe("transcode")
		expect(previewCategoryForExtension("wma")).toBe("audio")
		expect(audioRoute({ extension: "wma", contentType: "audio/x-ms-wma", demoted: false })).toBe("transcode")
		expect([...HEIC_EXTENSIONS]).toEqual([...LEGACY_HEIC])

		for (const extension of LEGACY_AUDIO_TIER) {
			expect(previewCategoryForExtension(extension)).toBe("audio")
		}
	})

	it("transcodes exactly the audio it transcoded before", () => {
		for (const extension of LEGACY_AUDIO_TIER) {
			expect(audioRoute({ extension, contentType: "audio/x", demoted: false }), extension).toBe(
				LEGACY_TRANSCODED.has(extension) ? "transcode" : "direct"
			)
		}
	})

	it("offers the image editor for every image but SVG", () => {
		for (const extension of [...LEGACY_IMAGE_TIER, ...JPEG_ALIASES]) {
			expect(canEditImage(fileNamed(`photo.${extension}`, 1024n), "drive"), extension).toBe(extension !== "svg")
		}

		expect(canEditImage(fileNamed("IMG_0001", 1024n, "image/svg+xml"), "drive")).toBe(false)
	})
})

describe("precedence tiers", () => {
	// Every extension listed in more than one tier, and the tier that wins it.
	it("resolves each overlap to the first tier listing it", () => {
		const seen = new Map<string, PreviewCategory>()
		const overlaps: Record<string, PreviewCategory> = {}

		for (const [extensions, category] of EXTENSION_TIERS) {
			for (const extension of extensions) {
				const winner = seen.get(extension)

				if (winner === undefined) {
					seen.set(extension, category)
				} else {
					overlaps[extension] = winner
				}
			}
		}

		// Grammars the code tier derives that an earlier tier keeps, and a .cbr, a RAR the comic reader opens.
		expect(overlaps).toEqual({
			svg: "image",
			md: "markdown",
			markdown: "markdown",
			mkd: "markdown",
			gpx: "geo",
			kml: "geo",
			cbr: "comic",
			mbox: "mailbox"
		})

		for (const [extension, winner] of Object.entries(overlaps)) {
			expect(previewCategoryForExtension(extension)).toBe(winner)
		}
	})

	it("derives code from every grammar but the binary ones, keeping the shared code set", () => {
		const derived = codeLanguageExtensions().filter(extension => !CODE_FILE_EXTENSIONS.has(extension))
		// Kept by an earlier tier (GPX and KML by the geo viewer, mbox by the mailbox viewer), or code already (TypeScript's
		// module and CommonJS sources).
		const settled = new Set(["svg", "md", "markdown", "mkd", "mts", "cts", "gpx", "kml", "mbox"])

		expect(CODE_DERIVATION_EXCLUSIONS).toEqual(new Set(["mo", "sig", "pgp", "p", "z80"]))
		expect(CODE_EXTENSIONS.size).toBe(CODE_FILE_EXTENSIONS.size + derived.length - CODE_DERIVATION_EXCLUSIONS.size)

		for (const extension of CODE_FILE_EXTENSIONS) {
			expect(previewCategoryForExtension(extension), extension).toBe("code")
		}

		const newlyCode = derived.filter(extension => !CODE_DERIVATION_EXCLUSIONS.has(extension) && !settled.has(extension))

		// 179 grammar extensions routed nowhere before, less .mkd (Markdown), .mbox (mailbox) and the five binary ones.
		expect(newlyCode).toHaveLength(179 - 1 - 1 - 5)

		for (const extension of newlyCode) {
			expect(previewCategoryForExtension(extension), extension).toBe("code")
		}

		expect(["vhd", "yml", "pl", "mts", "cts"].map(previewCategoryForExtension)).toEqual(Array(5).fill("code"))
	})

	it("keeps a ZX Spectrum snapshot out of code, behind Open as text", () => {
		expect(previewCategoryForExtension("z80")).toBeNull()
		expect(canOpenAsText(fileNamed("game.z80", 49_179n))).toBe(true)
	})

	it("keeps the binary grammar extensions out of code, behind Open as text", () => {
		for (const extension of CODE_DERIVATION_EXCLUSIONS) {
			expect(previewCategoryForExtension(extension), extension).toBeNull()
			expect(canOpenAsText(fileNamed(`blob.${extension}`, 1024n)), extension).toBe(true)
			expect(CODE_EXTENSIONS.has(extension), extension).toBe(false)
		}
	})

	// A derived code extension never has a glyph that says otherwise (a disk image, an executable); a mailbox reads as
	// text.
	it("gives no code extension another type's glyph", () => {
		const noMedia = { isImage: () => false, isVideo: () => false, isAudio: () => false }

		for (const extension of CODE_EXTENSIONS) {
			if (previewCategoryForExtension(extension) === "code") {
				expect(["code", "txt", "other"], extension).toContain(sharedFileIconKey(extension, noMedia))
			}
		}
	})

	it("opens .mkd as Markdown", () => {
		expect(previewType(fileNamed("README.mkd", 1024n))).toBe("markdown")
	})

	it("can be iterated more than once", () => {
		const first = EXTENSION_TIERS.map(([extensions]) => [...extensions].length)

		expect(EXTENSION_TIERS.map(([extensions]) => [...extensions].length)).toEqual(first)
	})
})

describe("profile caps", () => {
	const base = deviceProfile()
	const native: DeviceProfile = { ...base, heicNative: "yes" }
	const notNative: DeviceProfile = { ...base, heicNative: "no" }

	it("evaluates a cap that is a function of the profile", () => {
		const cap = (profile: DeviceProfile) => (profile.mobile ? 64n * MIB : 256n * MIB)

		expect(capFor(cap, { ...base, mobile: true })).toBe(64n * MIB)
		expect(capFor(cap, { ...base, mobile: false })).toBe(256n * MIB)
		expect(capFor(null, base)).toBeNull()
		expect(capFor(32n, base)).toBe(32n)
	})

	it("streams HEIC natively only where the profile says the browser decodes it", () => {
		const heic = IMAGE_FORMATS.get("heic")

		expect(heic).toBeDefined()

		if (heic === undefined) {
			return
		}

		expect(streamsNatively(heic, native)).toBe(true)
		expect(streamsNatively(heic, notNative)).toBe(false)
		expect(streamsNatively(heic, base)).toBe(false)
	})

	it("admits a 300 MiB HEIC uncapped where it streams natively, and refuses it elsewhere", () => {
		const big = fileNamed("photo.heic", 300n * MIB)

		expect(canPreviewWith(big, native)).toBe(true)
		expect(canPreviewWith(big, notNative)).toBe(false)
		expect(needsImageTransform(big, native)).toBe(false)
		expect(needsImageTransform(big, notNative)).toBe(true)
	})
})

describe("added category rows", () => {
	it.each(["face.ttf", "face.otf", "face.woff", "face.woff2"])(
		"%s opens as a font up to 64 MiB, on the drive, a link and in an archive",
		name => {
			expect(previewType(fileNamed(name, 1024n))).toBe("font")
			expect(canPreview(fileNamed(name, FONT_MAX_BYTES))).toBe(true)
			expect(canPreview(fileNamed(name, FONT_MAX_BYTES + 1n))).toBe(false)
			expect(anonPreviewability(fileNamed(name, FONT_MAX_BYTES))).toBe("previewable")
			expect(anonPreviewability(fileNamed(name, FONT_MAX_BYTES + 1n))).toBe("too-large")
			expect(canOpenEntry(storeOf([{ path: name, access: DIRECT, size: Number(FONT_MAX_BYTES) }]), 0)).toBe(true)
			expect(canOpenEntry(storeOf([{ path: name, access: DIRECT, size: Number(FONT_MAX_BYTES) + 1 }]), 0)).toBe(false)
		}
	)

	it("reads an extensionless font by its stored type", () => {
		expect(previewType(fileNamed("face", 1024n, "font/woff2"))).toBe("font")
		expect(previewType(fileNamed("face", 1024n, "application/x-font-ttf"))).toBe("font")
	})

	it("gives a font the kind label and keeps it out of Photos, the assistant and text", () => {
		const policy = CATEGORY_POLICY.font

		expect(previewKindLabelKey("font")).toBe("drivePreviewKindFont")
		expect(isPhotoCategory("font")).toBe(false)
		expect(isTextCategory("font")).toBe(false)
		expect(policy.assistantKind).toBeNull()
		expect(policy.pager).toBe(true)
	})
})

describe("the sqlite row", () => {
	it.each(["app.sqlite", "app.sqlite3", "app.db3", "app.s3db", "app.sl3"])(
		"%s opens at any size on the drive and a link, whole up to 256 MiB in an archive",
		name => {
			expect(previewType(fileNamed(name, 1024n))).toBe("sqlite")
			expect(canPreview(fileNamed(name, 50n * 1024n * MIB))).toBe(true)
			expect(anonPreviewability(fileNamed(name, 50n * 1024n * MIB))).toBe("previewable")
			expect(canOpenEntry(storeOf([{ path: name, access: DIRECT, size: Number(PREVIEW_MAX_BYTES) }]), 0)).toBe(true)
			expect(canOpenEntry(storeOf([{ path: name, access: DIRECT, size: Number(PREVIEW_MAX_BYTES) + 1 }]), 0)).toBe(false)
		}
	)

	it("reads an extensionless database by its stored type, and a .db only once its head is read", () => {
		expect(previewType(fileNamed("data", 1024n, "application/vnd.sqlite3"))).toBe("sqlite")
		expect(previewType(fileNamed("data", 1024n, "application/x-sqlite3"))).toBe("sqlite")
		expect(previewType(fileNamed("app.db", 1024n))).toBe("other")
		expect(canPreview(fileNamed("app.db", 50n * 1024n * MIB))).toBe(true)
		expect(previewKindLabelKey("sqlite")).toBe("drivePreviewKindSqlite")
		expect(isPhotoCategory("sqlite")).toBe(false)
	})
})

describe("the geo row", () => {
	it.each(["ride.gpx", "places.kml", "places.kmz", "area.geojson"])("%s opens as a track up to the text cap, everywhere", name => {
		expect(previewType(fileNamed(name, 1024n))).toBe("geo")
		expect(canPreview(fileNamed(name, TEXT_MAX_BYTES))).toBe(true)
		expect(canPreview(fileNamed(name, TEXT_MAX_BYTES + 1n))).toBe(false)
		expect(anonPreviewability(fileNamed(name, TEXT_MAX_BYTES))).toBe("previewable")
		expect(canOpenEntry(storeOf([{ path: name, access: DIRECT, size: Number(TEXT_MAX_BYTES) }]), 0)).toBe(true)
	})

	it("offers a larger track as text, but not a zipped one", () => {
		for (const name of ["ride.gpx", "places.kml", "area.geojson"]) {
			expect(canOpenAsText(fileNamed(name, TEXT_MAX_BYTES)), name).toBe(false)
			expect(canOpenAsText(fileNamed(name, TEXT_MAX_BYTES + 1n)), name).toBe(true)
		}

		expect(canOpenAsText(fileNamed("places.kmz", TEXT_MAX_BYTES + 1n))).toBe(false)
		expect(canOpenAsText(fileNamed("track", TEXT_MAX_BYTES + 1n, "application/gpx+xml"))).toBe(true)
		expect(canOpenAsText(fileNamed("places", TEXT_MAX_BYTES + 1n, "application/vnd.google-earth.kmz"))).toBe(false)
	})

	it("reads an extensionless track by its stored type, and keeps topojson and json elsewhere", () => {
		expect(previewType(fileNamed("track", 1024n, "application/gpx+xml"))).toBe("geo")
		expect(previewType(fileNamed("shapes", 1024n, "application/geo+json"))).toBe("geo")
		expect(previewType(fileNamed("world.topojson", 1024n))).toBe("other")
		expect(previewType(fileNamed("data.json", 1024n))).toBe("code")
		expect(previewKindLabelKey("geo")).toBe("drivePreviewKindGeo")
		// The text cap, so View source reads the bytes the plot was drawn from.
		expect(BigInt(GEO_MAX_BYTES)).toBe(TEXT_MAX_BYTES)
	})
})

describe("the model3d row", () => {
	const CAP = 128n * MIB

	it.each(["part.stl", "mesh.obj", "scene.gltf", "scene.glb", "print.3mf", "scan.ply"])(
		"%s opens as a model up to 128 MiB, everywhere",
		name => {
			expect(previewType(fileNamed(name, 1024n))).toBe("model3d")
			expect(canPreview(fileNamed(name, CAP))).toBe(true)
			expect(canPreview(fileNamed(name, CAP + 1n))).toBe(false)
			expect(anonPreviewability(fileNamed(name, CAP))).toBe("previewable")
			expect(canOpenEntry(storeOf([{ path: name, access: DIRECT, size: Number(CAP) }]), 0)).toBe(true)
		}
	)

	it("reads an extensionless model by its stored type, and a .obj whose head is not text as nothing", () => {
		expect(previewType(fileNamed("part", 1024n, "model/stl"))).toBe("model3d")
		expect(previewType(fileNamed("scene", 1024n, "model/gltf-binary"))).toBe("model3d")
		// FBX and USDZ are not previewed: the download card.
		expect(previewType(fileNamed("scene", 1024n, "model/vnd.usdz+zip"))).toBe("other")
		expect(previewType(fileNamed("rig.fbx", 1024n))).toBe("other")
		expect(previewType(fileNamed("scene.usdz", 1024n))).toBe("other")
		expect(canPreview(fileNamed("rig.fbx", 1024n))).toBe(false)
		expect(canPreview(fileNamed("scene.usdz", 1024n))).toBe(false)
		expect(previewType(fileNamed("mesh.obj", 1024n), "wavefront")).toBe("model3d")
		expect(previewType(fileNamed("main.obj", 1024n), "notWavefront")).toBe("other")
		expect(previewKindLabelKey("model3d")).toBe("drivePreviewKindModel3d")
		expect(isPhotoCategory("model3d")).toBe(false)
	})
})

describe("the cad row", () => {
	it("opens a .dxf up to 16 MiB, on the drive, a link and in an archive, and a larger one as text", () => {
		const CAP = 16n * MIB

		expect(previewType(fileNamed("plan.dxf", 1024n))).toBe("cad")
		expect(previewType(fileNamed("PLAN.DXF", 1024n))).toBe("cad")
		expect(canPreview(fileNamed("plan.dxf", CAP))).toBe(true)
		expect(canPreview(fileNamed("plan.dxf", CAP + 1n))).toBe(false)
		expect(anonPreviewability(fileNamed("plan.dxf", CAP))).toBe("previewable")
		expect(canOpenEntry(storeOf([{ path: "plan.dxf", access: DIRECT, size: Number(CAP) }]), 0)).toBe(true)
		expect(BigInt(DXF_MAX_BYTES)).toBe(CAP)
		// Under the text cap, so View source reads the bytes the drawing was built from.
		expect(BigInt(DXF_MAX_BYTES)).toBeLessThanOrEqual(TEXT_MAX_BYTES)
		expect(canOpenAsText(fileNamed("plan.dxf", CAP))).toBe(false)
		expect(canOpenAsText(fileNamed("plan.dxf", CAP + 1n))).toBe(true)
		// Past the text cap it opens in the large text viewer, read in ranges.
		expect(canOpenAsText(fileNamed("plan.dxf", TEXT_MAX_BYTES + 1n))).toBe(true)
	})

	it("reads an extensionless drawing by its stored type, and leaves DWG a download", () => {
		expect(previewType(fileNamed("plan", 1024n, "image/vnd.dxf"))).toBe("cad")
		expect(previewType(fileNamed("plan", 1024n, "application/dxf"))).toBe("cad")
		expect(previewType(fileNamed("plan.dwg", 1024n))).toBe("other")
		expect(previewKindLabelKey("cad")).toBe("drivePreviewKindCad")
		expect(isPhotoCategory("cad")).toBe(false)
		expect(isTextCategory("cad")).toBe(false)
	})
})

describe("the torrent row", () => {
	it("opens a .torrent up to 16 MiB, on the drive, a link and in an archive, and by its stored type", () => {
		expect(previewType(fileNamed("linux.torrent", 1024n))).toBe("torrent")
		expect(previewType(fileNamed("download", 1024n, "application/x-bittorrent"))).toBe("torrent")
		expect(canPreview(fileNamed("linux.torrent", TORRENT_MAX_BYTES))).toBe(true)
		expect(canPreview(fileNamed("linux.torrent", TORRENT_MAX_BYTES + 1n))).toBe(false)
		expect(anonPreviewability(fileNamed("linux.torrent", TORRENT_MAX_BYTES))).toBe("previewable")
		expect(canOpenEntry(storeOf([{ path: "linux.torrent", access: DIRECT, size: Number(TORRENT_MAX_BYTES) }]), 0)).toBe(true)
		expect(previewKindLabelKey("torrent")).toBe("drivePreviewKindTorrent")
		expect(isPhotoCategory("torrent")).toBe(false)
		expect(isTextCategory("torrent")).toBe(false)
	})
})

describe("the email row", () => {
	// Read whole up to 64 MiB on the drive, a link and in an archive; read-only, its source too.
	it("opens a message up to 64 MiB everywhere, by its name or its stored type", () => {
		const CAP = 64n * MIB

		expect(previewType(fileNamed("mail.eml", 1024n))).toBe("email")
		expect(previewType(fileNamed("forwarded", 1024n, "message/rfc822"))).toBe("email")
		expect(canPreview(fileNamed("mail.eml", CAP))).toBe(true)
		expect(canPreview(fileNamed("mail.eml", CAP + 1n))).toBe(false)
		expect(previewType(fileNamed("outlook.msg", 1024n))).toBe("email")
		expect(canPreview(fileNamed("outlook.msg", CAP + 1n))).toBe(false)
		expect(anonPreviewability(fileNamed("mail.eml", CAP))).toBe("previewable")
		expect(canOpenEntry(storeOf([{ path: "mail.eml", access: DIRECT, size: Number(CAP) }]), 0)).toBe(true)
		expect(isTextCategory("email")).toBe(false)
		expect(previewKindLabelKey("email")).toBe("drivePreviewKindEmail")
	})
})

describe("the notebook row", () => {
	// A text-family file, its JSON source editable up to the text cap.
	it("opens a notebook at any size, editable as text", () => {
		expect(previewType(fileNamed("analysis.ipynb", 1024n))).toBe("notebook")
		expect(canPreview(fileNamed("analysis.ipynb", TEXT_MAX_BYTES))).toBe(true)
		// Past the cap it opens in the large text viewer.
		expect(canPreview(fileNamed("analysis.ipynb", TEXT_MAX_BYTES + 1n))).toBe(true)
		expect(anonPreviewability(fileNamed("analysis.ipynb", TEXT_MAX_BYTES + 1n))).toBe("previewable")
		expect(isTextCategory("notebook")).toBe(true)
		expect(CATEGORY_POLICY.notebook.editsAsText).toBe(true)
		expect(previewKindLabelKey("notebook")).toBe("drivePreviewKindNotebook")
	})
})

describe("the mailbox row", () => {
	// Read in ranges at any size on the drive and a link; an archive's entry whole up to the email cap; read-only.
	it("opens a mailbox at any size, inside an archive up to 64 MiB, never as text", () => {
		expect(previewType(fileNamed("inbox.mbox", 1024n))).toBe("mailbox")
		expect(canPreview(fileNamed("inbox.mbox", 50n * 1024n * MIB))).toBe(true)
		expect(anonPreviewability(fileNamed("inbox.mbox", 50n * 1024n * MIB))).toBe("previewable")
		expect(canOpenEntry(storeOf([{ path: "inbox.mbox", access: DIRECT, size: Number(64n * MIB) }]), 0)).toBe(true)
		expect(canOpenEntry(storeOf([{ path: "inbox.mbox", access: DIRECT, size: Number(64n * MIB) + 1 }]), 0)).toBe(false)
		expect(isTextCategory("mailbox")).toBe(false)
		expect(CATEGORY_POLICY.mailbox.editsAsText).toBe(false)
		expect(previewKindLabelKey("mailbox")).toBe("drivePreviewKindMailbox")
	})
})

describe("the binaryInfo row", () => {
	// Headers read in ranges: any size on the drive and a link; an archive's entry is read whole up to 8 MiB.
	it("opens executables and disk images at any size, and inside an archive up to 8 MiB", () => {
		for (const name of ["setup.exe", "foo.dll", "driver.sys", "boot.efi", "libfoo.so", "libfoo.dylib", "app.dmg", "ubuntu.iso"]) {
			expect(previewType(fileNamed(name, 1024n)), name).toBe("binaryInfo")
			expect(canPreview(fileNamed(name, 50n * 1024n * MIB)), name).toBe(true)
			expect(anonPreviewability(fileNamed(name, 50n * 1024n * MIB)), name).toBe("previewable")
			expect(canOpenEntry(storeOf([{ path: name, access: DIRECT, size: Number(BINARY_ENTRY_MAX_BYTES) }]), 0), name).toBe(true)
			expect(canOpenEntry(storeOf([{ path: name, access: DIRECT, size: Number(BINARY_ENTRY_MAX_BYTES) + 1 }]), 0), name).toBe(false)
		}

		expect(previewType(fileNamed("installer.msi", 1024n))).toBe("other")
		expect(previewType(fileNamed("program", 1024n, "application/x-msdownload"))).toBe("binaryInfo")
		expect(previewKindLabelKey("binaryInfo")).toBe("drivePreviewKindBinaryInfo")
		expect(isTextCategory("binaryInfo")).toBe(false)
		expect(CATEGORY_POLICY.binaryInfo).toMatchObject({ textFamily: false, editsAsText: false, assistantKind: null })
	})
})

describe("the calendar and contact rows", () => {
	// Text before they had viewers of their own, so every answer is still text's.
	it.each([
		["calendar", ["team.ics", "team.ical", "busy.ifb"]],
		["contact", ["people.vcf", "people.vcard"]]
	] as const)("opens %s files wherever text opens, as large text above the text cap, and saves them as text", (category, names) => {
		for (const name of names) {
			expect(previewType(fileNamed(name, 1024n)), name).toBe(category)
			expect(canPreview(fileNamed(name, TEXT_MAX_BYTES)), name).toBe(true)
			expect(opensAsLargeText(category, TEXT_MAX_BYTES, deviceProfile()), name).toBe(false)
			expect(canPreview(fileNamed(name, TEXT_MAX_BYTES + 1n)), name).toBe(true)
			expect(opensAsLargeText(category, TEXT_MAX_BYTES + 1n, deviceProfile()), name).toBe(true)
			expect(anonPreviewability(fileNamed(name, TEXT_MAX_BYTES + 1n)), name).toBe("previewable")
			expect(canOpenEntry(storeOf([{ path: name, access: DIRECT, size: Number(TEXT_MAX_BYTES) }]), 0), name).toBe(true)
			// Above the text cap as large text, up to what the SDK worker holds to serve an entry's ranges.
			expect(canOpenEntry(storeOf([{ path: name, access: DIRECT, size: Number(TEXT_MAX_BYTES) + 1 }]), 0), name).toBe(true)
			expect(canOpenEntry(storeOf([{ path: name, access: DIRECT, size: Number(ENTRY_RANGE_BUFFER_CAP) + 1 }]), 0), name).toBe(false)
		}

		expect(isTextCategory(category)).toBe(true)
		expect(CATEGORY_POLICY[category]).toMatchObject({ textFamily: true, editsAsText: true, assistantKind: "document", pager: true })
	})

	it("reads calendar and vCard types without an extension", () => {
		expect(previewType(fileNamed("invite", 1024n, "text/calendar"))).toBe("calendar")
		expect(previewType(fileNamed("card", 1024n, "text/directory"))).toBe("contact")
		expect(previewKindLabelKey("calendar")).toBe("drivePreviewKindCalendar")
		expect(previewKindLabelKey("contact")).toBe("drivePreviewKindContact")
	})
})

describe("the mermaid row", () => {
	// A downloads-only type before: it opens wherever and at any size text opens, and saves as text.
	it("opens diagram sources as text does and saves them as text", () => {
		for (const name of ["flow.mmd", "flow.mermaid"]) {
			expect(previewType(fileNamed(name, 1024n)), name).toBe("mermaid")
			expect(canPreview(fileNamed(name, TEXT_MAX_BYTES)), name).toBe(true)
			expect(canPreview(fileNamed(name, TEXT_MAX_BYTES + 1n)), name).toBe(true)
			expect(anonPreviewability(fileNamed(name, TEXT_MAX_BYTES)), name).toBe("previewable")
			expect(canOpenEntry(storeOf([{ path: name, access: DIRECT, size: Number(TEXT_MAX_BYTES) }]), 0), name).toBe(true)
		}

		expect(isTextCategory("mermaid")).toBe(true)
		expect(CATEGORY_POLICY.mermaid).toMatchObject({ textFamily: true, editsAsText: true, assistantKind: "document", pager: true })
		expect(previewKindLabelKey("mermaid")).toBe("drivePreviewKindMermaid")
	})
})

describe("the subtitle row", () => {
	// Text before it had a viewer of its own, so every answer is still text's: cap, entry, link, saves, assistant.
	it("opens subtitles wherever text opens, as large text above the text cap, and saves them as text", () => {
		for (const name of ["movie.srt", "movie.vtt", "movie.ass", "movie.ssa", "movie.smi", "movie.sami", "movie.sub"]) {
			const item = fileNamed(name, 1024n)

			expect(previewType(item), name).toBe("subtitle")
			expect(canPreview(fileNamed(name, TEXT_MAX_BYTES)), name).toBe(true)
			// A `.sub` may be VobSub images, which nothing shows: its cap stays.
			expect(canPreview(fileNamed(name, TEXT_MAX_BYTES + 1n)), name).toBe(name !== "movie.sub")
			expect(anonPreviewability(fileNamed(name, TEXT_MAX_BYTES + 1n)), name).toBe(name === "movie.sub" ? "too-large" : "previewable")
			expect(canOpenEntry(storeOf([{ path: name, access: DIRECT, size: Number(TEXT_MAX_BYTES) }]), 0), name).toBe(true)
		}

		expect(previewType(fileNamed("captions", 1024n, "text/vtt"))).toBe("subtitle")
		expect(previewKindLabelKey("subtitle")).toBe("drivePreviewKindSubtitle")
		expect(isTextCategory("subtitle")).toBe(true)
		expect(CATEGORY_POLICY.subtitle).toMatchObject({ textFamily: true, editsAsText: true, assistantKind: "document", pager: true })
		expect(isPhotoCategory("subtitle")).toBe(false)
	})
})

describe("the dicom row", () => {
	it.each(["IM0001.dcm", "series.dicom"])("%s opens at any size on the drive and a link, whole up to 256 MiB in an archive", name => {
		expect(previewType(fileNamed(name, 1024n))).toBe("dicom")
		expect(canPreview(fileNamed(name, 50n * 1024n * MIB))).toBe(true)
		expect(anonPreviewability(fileNamed(name, 50n * 1024n * MIB))).toBe("previewable")
		expect(canOpenEntry(storeOf([{ path: name, access: DIRECT, size: Number(PREVIEW_MAX_BYTES) }]), 0)).toBe(true)
		expect(canOpenEntry(storeOf([{ path: name, access: DIRECT, size: Number(PREVIEW_MAX_BYTES) + 1 }]), 0)).toBe(false)
	})

	it("reads an extensionless DICOM file by its stored type", () => {
		expect(previewType(fileNamed("IM0001", 1024n, "application/dicom"))).toBe("dicom")
		expect(previewKindLabelKey("dicom")).toBe("drivePreviewKindDicom")
		expect(isPhotoCategory("dicom")).toBe(false)
	})
})
