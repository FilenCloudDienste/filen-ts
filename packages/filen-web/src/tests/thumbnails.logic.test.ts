import { describe, expect, it } from "vitest"
import type { File, SharedDir, SharedFile, SharedRootDir } from "@filen/sdk-rs"
import { narrowItem, type DriveItem } from "@/features/drive/lib/item"
import { RAW_IMAGE_EXTENSIONS } from "@/features/drive/lib/preview.logic"
import {
	pdfThumbReadBudget,
	rowRank,
	thumbnailCategory,
	THUMB_MAX_DIM,
	THUMB_PDF_READ_MAX,
	THUMB_PDF_READ_MIN,
	THUMB_SDK_MAX_HEIGHT,
	THUMB_SVG_SIZE_GATE
} from "@/features/drive/lib/thumbnails.logic"
import { testUuid } from "@/tests/support/uuid"
import { mockDir, sharerRole, receiverRole } from "@/tests/fixtures/sdk"

// Past every byte ceiling a thumbnail has (64 MiB).
const BIG = 67_108_865n

// Mirrors item.test.ts's own fixture helpers — this file needs the same six-arm coverage to prove
// thumbnailCategory routes the "file" arm only.
function mockFile(overrides: Partial<File> = {}): File {
	return {
		uuid: testUuid("file"),
		stableUUID: undefined,
		parent: testUuid("parent"),
		size: 1_024n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 1_700_000_000_000n,
		chunks: 1n,
		canMakeThumbnail: true,
		meta: {
			type: "decoded",
			data: { name: "photo.jpg", mime: "image/jpeg", modified: 1_700_000_000_000n, size: 1_024n, key: "key", version: 2 }
		},
		...overrides
	}
}

function mockSharedRootDir(overrides: Partial<SharedRootDir> = {}): SharedRootDir {
	return {
		inner: {
			uuid: testUuid("sroot"),
			color: "default",
			timestamp: 1_700_000_000_000n,
			meta: { type: "decoded", data: { name: "SharedRoot" } }
		},
		sharingRole: sharerRole(42, "sharer@filen.io"),
		writeAccess: true,
		...overrides
	}
}

function mockSharedDir(overrides: Partial<SharedDir> = {}): SharedDir {
	return {
		inner: mockDir({ uuid: testUuid("sdir"), meta: { type: "decoded", data: { name: "SharedChild" } } }),
		sharedTag: true,
		...overrides
	}
}

function mockSharedFile(overrides: Partial<SharedFile> = {}): SharedFile {
	return {
		uuid: testUuid("sfile"),
		size: 2_048n,
		region: "de-1",
		bucket: "filen-1",
		chunks: 2n,
		timestamp: 1_700_000_000_000n,
		canMakeThumbnail: false,
		meta: {
			type: "decoded",
			data: { name: "shared.jpg", mime: "image/jpeg", modified: 1_700_000_000_000n, size: 2_048n, key: "k", version: 2 }
		},
		sharingRole: receiverRole(7, "receiver@filen.io"),
		sharedTag: true,
		...overrides
	}
}

// One-stop builder for the routing matrix below — mirrors preview.logic.test.ts's own fileNamed.
function fileNamed(name: string, options: { canMakeThumbnail?: boolean; size?: bigint; undecryptable?: boolean } = {}): DriveItem {
	const { canMakeThumbnail = true, size = 1_024n, undecryptable = false } = options

	return narrowItem(
		mockFile({
			canMakeThumbnail,
			size,
			meta: undecryptable
				? { type: "encrypted", data: "ciphertext" }
				: {
						type: "decoded",
						data: { name, mime: "application/octet-stream", modified: 1_700_000_000_000n, size, key: "key", version: 2 }
					}
		})
	)
}

describe("thumbnailCategory", () => {
	// The SDK owns every still image now — plain raster, HEIC and camera RAW alike — and its own
	// canMakeThumbnail flag is the only thing consulted. There is deliberately no extension allowlist
	// mirroring it here, so these cases prove the routing, not a format list.
	it.each(["jpg", "jpeg", "png", "gif", "webp", "bmp", "avif", "heic", "heif"])("%s -> sdk when canMakeThumbnail is true", ext => {
		expect(thumbnailCategory(fileNamed(`photo.${ext}`))).toBe("sdk")
	})

	it.each([...RAW_IMAGE_EXTENSIONS])("camera RAW %s -> sdk when canMakeThumbnail is true", ext => {
		expect(thumbnailCategory(fileNamed(`shot.${ext}`))).toBe("sdk")
	})

	// The inverse of what this file used to pin. The browser decode that ignored this flag is gone;
	// the SDK is the only producer for a still image, so its own "I cannot thumbnail this" is final.
	it("routes a gzipped SVG with the SVGs, under the same size gate", () => {
		expect(thumbnailCategory(fileNamed("logo.svgz", { canMakeThumbnail: false }))).toBe("svg")
		expect(thumbnailCategory(fileNamed("logo.svgz", { canMakeThumbnail: false, size: THUMB_SVG_SIZE_GATE + 1n }))).toBe("none")
	})

	it("routes a Photoshop file to its embedded thumbnail, whatever the SDK says", () => {
		expect(thumbnailCategory(fileNamed("art.psd", { canMakeThumbnail: false }))).toBe("psd")
		expect(thumbnailCategory(fileNamed("art.psb", { canMakeThumbnail: false }))).toBe("psd")
	})

	it("routes an unread Illustrator file to its head read, and a read one to the PDF generator or to none", () => {
		expect(thumbnailCategory(fileNamed("logo.ai", { canMakeThumbnail: false }))).toBe("illustrator")
		expect(thumbnailCategory(fileNamed("logo.ai", { canMakeThumbnail: false }), "pdfCompatible")).toBe("pdf")
		expect(thumbnailCategory(fileNamed("logo.ai", { canMakeThumbnail: false }), "notPdfCompatible")).toBe("none")
	})

	it("routes an unread .ts that may be a transport stream to its head read, and nothing else", () => {
		expect(thumbnailCategory(fileNamed("clip.ts", { canMakeThumbnail: false, size: 564n }))).toBe("transportStream")
		expect(thumbnailCategory(fileNamed("clip.mts", { canMakeThumbnail: false, size: BIG }))).toBe("transportStream")
		expect(thumbnailCategory(fileNamed("index.ts", { canMakeThumbnail: false, size: 563n }))).toBe("none")
		expect(thumbnailCategory(fileNamed("lib.d.ts", { canMakeThumbnail: false, size: BIG }))).toBe("none")
		expect(thumbnailCategory(fileNamed("server.ts", { canMakeThumbnail: false, size: BIG }), "notTransportStream")).toBe("none")
		expect(thumbnailCategory(fileNamed("notes.txt", { canMakeThumbnail: false, size: BIG }))).toBe("none")
	})

	it("routes an EPS file to its preview picture", () => {
		expect(thumbnailCategory(fileNamed("figure.eps", { canMakeThumbnail: false }))).toBe("eps")
		expect(thumbnailCategory(fileNamed("figure.epsf", { canMakeThumbnail: true }))).toBe("eps")
	})

	it("routes a JPEG XL to the browser's own decoder, whatever the SDK says", () => {
		expect(thumbnailCategory(fileNamed("photo.jxl", { canMakeThumbnail: false }))).toBe("raster")
		expect(thumbnailCategory(fileNamed("photo.JXL", { canMakeThumbnail: true }))).toBe("raster")
	})

	it("routes to none when canMakeThumbnail is false — the SDK's own answer is the gate", () => {
		expect(thumbnailCategory(fileNamed("photo.jpg", { canMakeThumbnail: false }))).toBe("none")
	})

	// No extension allowlist stands between the flag and the sdk arm: a format this app has never
	// heard of still thumbnails if the SDK says it can, which is exactly why the flag is the single
	// source of truth rather than a JS list that would drift from it.
	it("routes an unfamiliar extension to sdk purely on the flag", () => {
		expect(thumbnailCategory(fileNamed("mystery.qoi"))).toBe("sdk")
	})

	it("is case-insensitive on the extension", () => {
		expect(thumbnailCategory(fileNamed("PHOTO.JPG"))).toBe("sdk")
		expect(thumbnailCategory(fileNamed("SHOT.NEF"))).toBe("sdk")
	})

	// svg is rasterised client-side whatever the flag says, and never handed to the SDK's decoders.
	it("svg -> svg regardless of canMakeThumbnail, up to its own size gate", () => {
		expect(thumbnailCategory(fileNamed("vector.svg"))).toBe("svg")
		expect(thumbnailCategory(fileNamed("VECTOR.SVG", { canMakeThumbnail: false }))).toBe("svg")
		expect(thumbnailCategory(fileNamed("vector.svg", { size: THUMB_SVG_SIZE_GATE }))).toBe("svg")
		expect(thumbnailCategory(fileNamed("vector.svg", { size: THUMB_SVG_SIZE_GATE + 1n }))).toBe("none")
	})

	// Order guard: video and pdf both carry canMakeThumbnail false (Rust decodes neither), so they
	// have to be claimed by extension BEFORE the flag check or they would fall to "none" and lose the
	// client-side generators that do handle them.
	it.each(["3gp", "3g2", "qt", "mk3d"])("%s, an mp4 or Matroska family name, takes the video generator", ext => {
		expect(thumbnailCategory(fileNamed(`clip.${ext}`, { canMakeThumbnail: false }))).toBe("video")
	})

	// Decided before any read: the generator finds no keyframes in these containers.
	it.each(["ogv", "avi", "wmv", "flv", "mpg", "vob"])("%s -> none, without a probe", ext => {
		expect(thumbnailCategory(fileNamed(`clip.${ext}`, { canMakeThumbnail: false }))).toBe("none")
	})

	it.each(["mp4", "mov", "webm", "m4v", "mkv"])("%s -> video despite canMakeThumbnail false, and size-gate exempt", ext => {
		expect(thumbnailCategory(fileNamed(`clip.${ext}`, { canMakeThumbnail: false, size: BIG }))).toBe("video")
	})

	it("pdf -> pdf despite canMakeThumbnail false", () => {
		expect(thumbnailCategory(fileNamed("doc.pdf", { canMakeThumbnail: false }))).toBe("pdf")
	})

	it.each(["exe", "zip", "txt"])("%s -> none when the SDK cannot thumbnail it", ext => {
		expect(thumbnailCategory(fileNamed(`file.${ext}`, { canMakeThumbnail: false }))).toBe("none")
	})

	it("a dotfile with no real extension still routes on the flag alone", () => {
		expect(thumbnailCategory(fileNamed(".gitignore", { canMakeThumbnail: false }))).toBe("none")
		expect(thumbnailCategory(fileNamed(".gitignore"))).toBe("sdk")
	})

	// pdf.js reads page 1 in ranges, so a pdf of any size routes to pdf; what it may read is budgeted instead.
	describe("pdf read budget", () => {
		it("is pdf at any size", () => {
			expect(thumbnailCategory(fileNamed("doc.pdf", { canMakeThumbnail: false, size: 10n * BIG }))).toBe("pdf")
		})

		it("reads at least 16 MiB, at most 64 MiB, and never less than the whole file below that", () => {
			const MIB = 1024 * 1024

			expect(THUMB_PDF_READ_MIN).toBe(16 * MIB)
			expect(THUMB_PDF_READ_MAX).toBe(64 * MIB)
			expect(pdfThumbReadBudget(1024)).toBe(16 * MIB)
			expect(pdfThumbReadBudget(40 * MIB)).toBe(40 * MIB)
			expect(pdfThumbReadBudget(64 * MIB)).toBe(64 * MIB)
			expect(pdfThumbReadBudget(1024 * MIB)).toBe(64 * MIB)
		})
	})

	// The point of dropping the gate from the sdk arm: a 90 MB RAW is precisely the file whose camera
	// already embedded a full-size JPEG the SDK can lift out with a couple of range reads, and the SDK
	// enforces its own byte ceiling internally either way.
	describe("the sdk arm is NOT size-gated", () => {
		it("a large still image still routes to sdk", () => {
			expect(thumbnailCategory(fileNamed("photo.jpg", { size: BIG }))).toBe("sdk")
		})

		it("a 90 MB RAW still routes to sdk", () => {
			expect(thumbnailCategory(fileNamed("shot.nef", { size: 94_371_840n }))).toBe("sdk")
		})
	})

	describe("undecryptable — no metadata to route on", () => {
		it("resolves none regardless of extension-bearing history or the flag", () => {
			expect(thumbnailCategory(fileNamed("photo.jpg", { undecryptable: true }))).toBe("none")
		})
	})

	describe("non-file arms — always none", () => {
		it("a directory", () => {
			expect(thumbnailCategory(narrowItem(mockDir()))).toBe("none")
		})

		it("a sharedRootDirectory", () => {
			expect(thumbnailCategory(narrowItem(mockSharedRootDir()))).toBe("none")
		})

		it("a nested sharedDirectory", () => {
			expect(thumbnailCategory(narrowItem({ ...mockSharedDir(), sharingRole: sharerRole(1, "a@filen.io") }))).toBe("none")
		})
	})

	// A shared file carries the same decrypted meta and the SDK's own canMakeThumbnail as an owned one,
	// and the SDK thumbnails any AnyFile, so it routes identically.
	describe("shared file arms — routed exactly like an owned file", () => {
		const sharedMeta = (name: string) =>
			({
				type: "decoded",
				data: { name, mime: "application/octet-stream", modified: 1_700_000_000_000n, size: 2_048n, key: "k", version: 2 }
			}) as const

		function nestedSharedFile(name: string, canMakeThumbnail: boolean): DriveItem {
			return narrowItem({
				...mockFile({ uuid: testUuid("nested"), canMakeThumbnail, meta: sharedMeta(name) }),
				sharingRole: sharerRole(2, "b@filen.io")
			})
		}

		it("a sharedRootFile image the SDK can thumbnail -> sdk", () => {
			const item = narrowItem(mockSharedFile({ canMakeThumbnail: true }))

			expect(item.type).toBe("sharedRootFile")
			expect(thumbnailCategory(item)).toBe("sdk")
		})

		it("a nested sharedFile image the SDK can thumbnail -> sdk", () => {
			const item = nestedSharedFile("photo.heic", true)

			expect(item.type).toBe("sharedFile")
			expect(thumbnailCategory(item)).toBe("sdk")
		})

		it("shared video and pdf take their client-side generators", () => {
			expect(thumbnailCategory(narrowItem(mockSharedFile({ meta: sharedMeta("clip.mp4") })))).toBe("video")
			expect(thumbnailCategory(nestedSharedFile("doc.pdf", false))).toBe("pdf")
		})

		it("the SDK's own refusal still wins for a shared file", () => {
			expect(thumbnailCategory(narrowItem(mockSharedFile({ canMakeThumbnail: false })))).toBe("none")
			expect(thumbnailCategory(nestedSharedFile("notes.txt", false))).toBe("none")
		})

		it("an undecryptable shared file -> none", () => {
			expect(thumbnailCategory(narrowItem(mockSharedFile({ canMakeThumbnail: true, meta: { type: "encrypted", data: "x" } })))).toBe(
				"none"
			)
		})
	})
})

describe("THUMB_SDK_MAX_HEIGHT", () => {
	// Pinned because the asymmetry is the whole point: the SDK accepts an embedded preview when
	// preview_long_side * 2 >= max(maxWidth, maxHeight), so a square 384 request would accept a 192px
	// EXIF stamp — mush in a tile twice that size. Doubling only the height raises that bar to 384px
	// without changing what the result is scaled to.
	it("is twice THUMB_MAX_DIM, never equal to it", () => {
		expect(THUMB_SDK_MAX_HEIGHT).toBe(THUMB_MAX_DIM * 2)
		expect(THUMB_SDK_MAX_HEIGHT).toBe(768)
	})
})

describe("rowRank", () => {
	const visible = { startIndex: 10, endIndex: 14 }

	it("ranks visible rows first, then rows below nearest first, then rows above last", () => {
		const order = [16, 3, 12, 15, 9].sort((a, b) => rowRank(a, visible) - rowRank(b, visible))

		expect(order).toEqual([12, 15, 16, 9, 3])
	})

	it("ranks every row as visible before the virtualizer has a range", () => {
		expect(rowRank(0, null)).toBe(0)
		expect(rowRank(500, null)).toBe(0)
	})
})
