import { vi, describe, it, expect } from "vitest"
import pathModule from "path"

// @ts-expect-error __DEV__ is a React Native global
globalThis.__DEV__ = true

// isDirUsable delegates the trash check to isTrashParent (real impl reads
// parent.tag === ParentUuid_Tags.Trash). Stub @/lib/sdkUnwrap directly so the
// helpers test stays light (the real module pulls the whole SDK + cache).
vi.mock("@/lib/sdkUnwrap", () => ({
	isTrashParent: (parent: { tag?: string } | null | undefined) => parent?.tag === "Trash"
}))

// type-only import of Dir from @filen/sdk-rs is erased at runtime, but the module
// graph still resolves it — stub it to avoid pulling the native SDK into this test.
vi.mock("@filen/sdk-rs", () => ({}))

// cameraUploadHelpers imports isHeicFile from @/lib/imageConversion to decide which files the
// convertHeic option actually rewrites (.heic/.heif/.hif → .jpg). Stub it with a faithful, dependency-
// free re-implementation so this light test does not pull imageConversion's heavy graph
// (expo-image-manipulator / secureStore / tmp). The real isHeicFile has its own coverage.
vi.mock("@/lib/imageConversion", () => ({
	isHeicFile: (path: string) => {
		const lastSegment = path.slice(path.lastIndexOf("/") + 1)
		const dotIndex = lastSegment.lastIndexOf(".")

		if (dotIndex <= 0) {
			return false
		}

		return new Set([".heic", ".heif", ".hif", ".heics", ".heifs"]).has(lastSegment.slice(dotIndex).toLowerCase())
	}
}))

import { Paths } from "expo-file-system"
import {
	modifyAssetPathOnCollision,
	resolveCollisionSlot,
	collisionNameSuffix,
	sanitizePathSegment,
	albumFolderTitle,
	applyAfterActivationToggle,
	dedupTreeKey,
	stripFilenameExtension,
	effectiveCreationTimestamp,
	composeLocalTreePath,
	rawRemoteTreePath,
	isDirUsable,
	isReleasedSharedObjectError,
	withReleasedSharedObjectRetry,
	CAMERA_UPLOAD_REUPLOAD_DELETED_SECURE_STORE_KEY,
	type CollisionParams,
	hashEntryCoversPath,
	mergedHashEntryPaths,
	recordedHashEntry,
	recordsRemoteFile,
	recordedHashEntryPaths,
	recordedSlots,
	recordsSuffixedSlot,
	looksLikeDifferentPhoto,
	HASH_ENTRY_MAX_PATHS
} from "@/features/cameraUpload/cameraUploadHelpers"
import { mediaTriggerConfigKey } from "@/features/cameraUpload/mediaTriggerConfig"

// The PREVIOUS dedup-key pipeline (normalizeFilePathForSdk ∘ Paths.join), replicated
// verbatim so compatibility tests can prove the raw composition produces byte-identical
// keys for every name WITHOUT decodable %XX sequences. The real expo Paths.join
// percent-ENCODES its rest args and normalizeFilePathForSdk percent-DECODES segments —
// for plain names the two cancel out; for names with literal well-formed %XX they
// corrupt the key (the bug raw keys remove).
function oldNormalizeFilePathForSdk(filePath: string): string {
	let normalizedPath = filePath
		.trim()
		.replace(/^file:\/+/, "/")
		.split("/")
		.map(segment => {
			if (segment.length === 0) {
				return segment
			}

			try {
				return decodeURIComponent(segment)
			} catch {
				return segment
			}
		})
		.join("/")

	if (!normalizedPath.startsWith("/")) {
		normalizedPath = "/" + normalizedPath
	}

	if (normalizedPath.endsWith("/") && normalizedPath !== "/") {
		normalizedPath = normalizedPath.slice(0, -1)
	}

	return pathModule.posix.normalize(normalizedPath)
}

// ─── composeLocalTreePath / rawRemoteTreePath (raw dedup keys) ───────────

describe("composeLocalTreePath", () => {
	it("plain names: byte-identical to the previous join+normalize pipeline's output", () => {
		// For names without decodable %XX the old pipeline was an identity round-trip
		// (join percent-encoded, normalize percent-decoded). The raw composition must
		// produce the exact same key so existing md5-cache entries keep matching.
		const composed = composeLocalTreePath({ folderTitle: "Camera Roll", filename: "IMG_0001.jpg" })

		expect(composed).toBe("/Camera Roll/IMG_0001.jpg")
		expect(composed).toBe(oldNormalizeFilePathForSdk("Camera Roll/IMG_0001.jpg"))
		expect(composed.toLowerCase()).toBe("/camera roll/img_0001.jpg")
	})

	it("preserves a literal %20 in a filename (no percent-decoding)", () => {
		const composed = composeLocalTreePath({ folderTitle: "Camera Roll", filename: "photo %20 test.jpg" })

		expect(composed).toBe("/Camera Roll/photo %20 test.jpg")
		// The OLD pipeline corrupted this exact class of name (decode turned the
		// literal "%20" into a space), making local and remote keys diverge forever.
		expect(oldNormalizeFilePathForSdk("/Camera Roll/photo %20 test.jpg")).toBe("/Camera Roll/photo   test.jpg")
	})

	it("a literal %2F in a filename never gains a phantom path separator", () => {
		const composed = composeLocalTreePath({ folderTitle: "Camera Roll", filename: "a%2Fb.jpg" })

		expect(composed).toBe("/Camera Roll/a%2Fb.jpg")
		// Exactly two separators: leading + between folder and filename.
		expect(composed.split("/").length - 1).toBe(2)
		// The OLD pipeline decoded %2F into "/", splitting the filename into a
		// phantom extra segment.
		expect(oldNormalizeFilePathForSdk("/Camera Roll/a%2Fb.jpg")).toBe("/Camera Roll/a/b.jpg")
	})

	it("trims outer whitespace like the old pipeline did", () => {
		expect(composeLocalTreePath({ folderTitle: "Camera Roll", filename: "photo.jpg " })).toBe("/Camera Roll/photo.jpg")
	})
})

describe("rawRemoteTreePath", () => {
	it("returns the raw path verbatim (already-leading-slash case)", () => {
		expect(rawRemoteTreePath("/Camera Roll/photo.jpg")).toBe("/Camera Roll/photo.jpg")
	})

	it("ensures a leading slash without touching the segments", () => {
		expect(rawRemoteTreePath("Camera Roll/photo.jpg")).toBe("/Camera Roll/photo.jpg")
	})

	it("never percent-decodes: literal %20 and %2F stay literal", () => {
		expect(rawRemoteTreePath("/Camera Roll/photo %20 test.jpg")).toBe("/Camera Roll/photo %20 test.jpg")
		expect(rawRemoteTreePath("/Camera Roll/a%2Fb.jpg")).toBe("/Camera Roll/a%2Fb.jpg")
	})

	it("local and remote keys are identical for the same raw name (lowercased comparison)", () => {
		for (const filename of ["IMG_0001.jpg", "photo %20 test.jpg", "a%2Fb.jpg", "Invoice 50%.pdf"]) {
			const local = composeLocalTreePath({ folderTitle: "Camera Roll", filename }).toLowerCase()
			const remote = rawRemoteTreePath(`/Camera Roll/${filename}`).toLowerCase()

			expect(local).toBe(remote)
		}
	})
})

// ─── effectiveCreationTimestamp (ONE timestamp rule) ─────────────────────

describe("effectiveCreationTimestamp", () => {
	it("returns creationTime when present", () => {
		expect(effectiveCreationTimestamp({ creationTime: 1700000000000, modificationTime: 1800000000000 })).toBe(1700000000000)
	})

	it("falls back to modificationTime when creationTime is null", () => {
		expect(effectiveCreationTimestamp({ creationTime: null, modificationTime: 1800000000000 })).toBe(1800000000000)
	})

	it("falls back to 0 when both are null", () => {
		expect(effectiveCreationTimestamp({ creationTime: null, modificationTime: null })).toBe(0)
	})

	it("creationTime 0 is a valid epoch timestamp, NOT a fallback trigger", () => {
		expect(effectiveCreationTimestamp({ creationTime: 0, modificationTime: 1800000000000 })).toBe(0)
	})

	it("modificationTime 0 is a valid epoch fallback for null creationTime", () => {
		expect(effectiveCreationTimestamp({ creationTime: null, modificationTime: 0 })).toBe(0)
	})
})

// ─── collisionNameSuffix ───────────────────────────────────────────────

describe("collisionNameSuffix", () => {
	it("iteration 0 appends the contentHash directly", () => {
		expect(collisionNameSuffix({ iteration: 0, asset: { name: "IMG_0001.jpg", contentHash: "1700000000" } })).toBe("_1700000000")
	})

	it("iteration 1 appends the xxHash32 hex of name + contentHash", () => {
		expect(collisionNameSuffix({ iteration: 1, asset: { name: "IMG_0001.jpg", contentHash: "1700000000" } })).toMatch(/^_[0-9a-f]+$/)
	})

	it("returns null for iteration >= 2 (exhausted)", () => {
		expect(collisionNameSuffix({ iteration: 2, asset: { name: "IMG_0001.jpg", contentHash: "1" } })).toBeNull()
	})

	it("the suffix is exactly what modifyAssetPathOnCollision embeds into the path", () => {
		for (const iteration of [0, 1]) {
			const asset = { name: "IMG_0001.jpg", contentHash: "1700000000" }
			const suffix = collisionNameSuffix({ iteration, asset })
			const path = modifyAssetPathOnCollision({ iteration, path: "/camera roll/img_0001.jpg", asset })

			expect(suffix).not.toBeNull()
			expect(path).toBe(`/camera roll/img_0001${suffix}.jpg`)
		}
	})

	it("suffixes contain only filename-safe characters (no sanitization needed)", () => {
		for (const iteration of [0, 1]) {
			const suffix = collisionNameSuffix({ iteration, asset: { name: "IMG_0001.jpg", contentHash: "1700000000" } })

			expect(suffix).toMatch(/^_[a-z0-9_-]+$/)
		}
	})
})

describe("CAMERA_UPLOAD_REUPLOAD_DELETED_SECURE_STORE_KEY", () => {
	it("is a stable secureStore key (persisted setting — never rename)", () => {
		expect(CAMERA_UPLOAD_REUPLOAD_DELETED_SECURE_STORE_KEY).toBe("cameraUploadReuploadDeleted")
	})
})

// ─── sanitizePathSegment ──────────────────────────────────────────────────────

describe("sanitizePathSegment", () => {
	it("replaces all forward slashes with underscores", () => {
		expect(sanitizePathSegment("A1B2C3/L0/020")).toBe("A1B2C3_L0_020")
	})

	it("replaces a single slash", () => {
		expect(sanitizePathSegment("foo/bar")).toBe("foo_bar")
	})

	it("returns an empty string unchanged", () => {
		expect(sanitizePathSegment("")).toBe("")
	})

	it("leaves a segment with no slashes unchanged", () => {
		expect(sanitizePathSegment("Screenshots")).toBe("Screenshots")
	})

	it("replaces multiple consecutive slashes", () => {
		expect(sanitizePathSegment("a//b///c")).toBe("a__b___c")
	})

	it("replaces a leading slash", () => {
		expect(sanitizePathSegment("/leading")).toBe("_leading")
	})

	it("replaces a trailing slash", () => {
		expect(sanitizePathSegment("trailing/")).toBe("trailing_")
	})
})

// ─── albumFolderTitle (merge scheme: folder = trimmed title; dups share a folder) ──

describe("albumFolderTitle", () => {
	it("returns a normal album title unchanged", () => {
		expect(albumFolderTitle("Screenshots")).toBe("Screenshots")
	})

	it("preserves casing (no lowercasing) so the folder round-trips with the remote key", () => {
		expect(albumFolderTitle("Camera Roll")).toBe("Camera Roll")
	})

	it("trims leading and trailing whitespace", () => {
		expect(albumFolderTitle("  Vacation  ")).toBe("Vacation")
	})

	it("preserves inner whitespace", () => {
		expect(albumFolderTitle("Family Trip 2024")).toBe("Family Trip 2024")
	})

	it("replaces forward slashes with underscores (path-segment safety)", () => {
		expect(albumFolderTitle("Trips/2024")).toBe("Trips_2024")
	})

	it("never leaves a forward slash in the result", () => {
		for (const title of ["a/b", "/leading", "trailing/", "a//b///c", " x/y "]) {
			expect(albumFolderTitle(title)).not.toContain("/")
		}
	})

	it("returns null for an empty title", () => {
		expect(albumFolderTitle("")).toBeNull()
	})

	it("returns null for a whitespace-only title (caller must skip it)", () => {
		expect(albumFolderTitle("   ")).toBeNull()
	})

	it("a slash-only title is non-empty after trim and sanitizes to underscores (not skipped)", () => {
		expect(albumFolderTitle("/")).toBe("_")
	})

	it("preserves unicode / emoji titles verbatim", () => {
		expect(albumFolderTitle("Sommer ☀️ 2024")).toBe("Sommer ☀️ 2024")
	})

	it("MERGE: two different albums with the same title resolve to the same folder", () => {
		// The core of the merge scheme — the name depends only on the title, never the
		// album id, so same-titled albums deliberately share one server folder.
		expect(albumFolderTitle("Camera Roll")).toBe(albumFolderTitle("Camera Roll"))
		expect(albumFolderTitle("Camera Roll")).toBe("Camera Roll")
	})

	it("MERGE: titles differing only by surrounding whitespace also share a folder", () => {
		expect(albumFolderTitle(" Camera Roll ")).toBe(albumFolderTitle("Camera Roll"))
	})

	it("preserves case — does not lowercase the title (the remote handles case-insensitive merging)", () => {
		expect(albumFolderTitle("Trip")).not.toBe(albumFolderTitle("trip"))
	})

	it("is deterministic for the same title", () => {
		expect(albumFolderTitle("Screenshots")).toBe(albumFolderTitle("Screenshots"))
	})

	it("composes into a clean single-folder tree path", () => {
		const folderTitle = albumFolderTitle("Camera Roll")

		expect(folderTitle).not.toBeNull()

		if (folderTitle !== null) {
			const path = composeLocalTreePath({ folderTitle, filename: "IMG_0001.jpg" })

			expect(path).toBe("/Camera Roll/IMG_0001.jpg")
			expect(path.split("/").length - 1).toBe(2)
		}
	})
})

// ─── modifyAssetPathOnCollision ──────────────────────────────────────────────

// Helper with sensible defaults; the caller always supplies iteration.
function collision(overrides: Partial<CollisionParams> & { iteration: number }): string | null {
	const { iteration, ...rest } = overrides

	return modifyAssetPathOnCollision({
		path: "/camera roll/img_0001.jpg",
		asset: {
			name: "IMG_0001.jpg",
			contentHash: "abc123hash"
		},
		...rest,
		iteration
	})
}

describe("modifyAssetPathOnCollision", () => {
	describe("iteration 0 — seconds-timestamp suffix", () => {
		it("appends contentHash (seconds-timestamp string) to the basename and returns lowercase trimmed path", () => {
			// The contentHash field carries a seconds-floored creation timestamp string.
			expect(collision({ iteration: 0 })).toBe("/camera roll/img_0001_abc123hash.jpg")
		})

		it("produces different paths for different contentHashes", () => {
			const a = collision({ iteration: 0, asset: { name: "IMG_0001.jpg", contentHash: "hash-a" } })
			const b = collision({ iteration: 0, asset: { name: "IMG_0001.jpg", contentHash: "hash-b" } })

			expect(a).not.toBe(b)
		})

		it("result is lowercased", () => {
			const result = collision({
				iteration: 0,
				path: "/Camera Roll/IMG_0001.JPG",
				asset: { name: "IMG_0001.JPG", contentHash: "SomeHash" }
			})

			expect(result).toBe(result?.toLowerCase())
		})

		it("preserves the file extension from the asset name", () => {
			const result = collision({
				iteration: 0,
				path: "/album/video.mov",
				asset: { name: "video.MOV", contentHash: "hash1" }
			})

			expect(result).toMatch(/\.mov$/)
		})
	})

	describe("iteration 1 — xxHash32 of name + contentHash", () => {
		it("returns a valid path with a lowercase hex hash suffix", () => {
			expect(collision({ iteration: 1 })).toMatch(/^\/camera roll\/img_0001_[0-9a-f]+\.jpg$/)
		})

		it("produces different paths for different contentHashes", () => {
			const a = collision({ iteration: 1, asset: { name: "IMG_0001.jpg", contentHash: "hash-a" } })
			const b = collision({ iteration: 1, asset: { name: "IMG_0001.jpg", contentHash: "hash-b" } })

			expect(a).not.toBe(b)
		})

		it("produces different paths for different filenames with the same contentHash", () => {
			const a = modifyAssetPathOnCollision({
				iteration: 1,
				path: "/album/img_0001.jpg",
				asset: { name: "IMG_0001.jpg", contentHash: "same-hash" }
			})
			const b = modifyAssetPathOnCollision({
				iteration: 1,
				path: "/album/img_0002.jpg",
				asset: { name: "IMG_0002.jpg", contentHash: "same-hash" }
			})

			expect(a).not.toBe(b)
		})

		it("iteration 0 and iteration 1 produce distinct paths for the same inputs", () => {
			const path0 = collision({ iteration: 0 })
			const path1 = collision({ iteration: 1 })

			expect(path0).not.toBe(path1)
		})
	})

	describe("exhausted iterations — returns null", () => {
		it("returns null at iteration 2 (first unsupported value)", () => {
			// The default case returns null for any iteration >= 2.
			expect(collision({ iteration: 2 })).toBeNull()
		})

		it("returns null for iteration 3", () => {
			expect(collision({ iteration: 3 })).toBeNull()
		})

		it("returns null for a large iteration number", () => {
			expect(collision({ iteration: 100 })).toBeNull()
		})
	})

	describe("invalid / degenerate paths", () => {
		it("returns null when asset name basename resolves to '.'", () => {
			// The null guard triggers when basename === ".".
			expect(
				modifyAssetPathOnCollision({
					iteration: 0,
					path: "/camera roll/.",
					asset: { name: ".", contentHash: "hash1" }
				})
			).toBeNull()
		})

		it("returns null when the path has no parent directory prefix", () => {
			// The parent is now extracted with plain string ops (no Paths.dirname),
			// so a bare filename — which can never be a valid tree key (keys are always
			// "/<album>/<name>") — deterministically returns null on every platform
			// instead of depending on dirname fallback behavior.
			const result = modifyAssetPathOnCollision({
				iteration: 0,
				path: "IMG_0001.jpg",
				asset: { name: "IMG_0001.jpg", contentHash: "hash1" }
			})

			expect(result).toBeNull()
		})

		it("a root-level path keeps resolving under '/' (no double slash)", () => {
			const result = modifyAssetPathOnCollision({
				iteration: 0,
				path: "/img_0001.jpg",
				asset: { name: "IMG_0001.jpg", contentHash: "hash1" }
			})

			expect(result).toBe("/img_0001_hash1.jpg")
		})
	})

	describe("determinism", () => {
		it("returns the same result on repeated calls with identical inputs (iteration 0)", () => {
			const params: CollisionParams = {
				iteration: 0,
				path: "/album/photo.png",
				asset: { name: "photo.png", contentHash: "hash1" }
			}

			expect(modifyAssetPathOnCollision(params)).toBe(modifyAssetPathOnCollision(params))
		})

		it("returns the same result on repeated calls with identical inputs (iteration 1)", () => {
			const params: CollisionParams = {
				iteration: 1,
				path: "/album/photo.png",
				asset: { name: "photo.png", contentHash: "hash1" }
			}

			expect(modifyAssetPathOnCollision(params)).toBe(modifyAssetPathOnCollision(params))
		})
	})

	describe("collision resolution loop — current behaviour", () => {
		it("iteration 0 → non-null, iteration 1 → non-null, iteration 2 → null (exhausted after 2 suffixes)", () => {
			const base: Omit<CollisionParams, "iteration"> = {
				path: "/album/img_0001.jpg",
				asset: { name: "IMG_0001.jpg", contentHash: "hash1" }
			}

			// Exactly two non-null iterations before exhaustion.
			expect(modifyAssetPathOnCollision({ ...base, iteration: 0 })).not.toBeNull()
			expect(modifyAssetPathOnCollision({ ...base, iteration: 1 })).not.toBeNull()
			expect(modifyAssetPathOnCollision({ ...base, iteration: 2 })).toBeNull()
		})

		it("the two non-null iterations produce distinct paths so a loop can allocate two extra slots", () => {
			const base: Omit<CollisionParams, "iteration"> = {
				path: "/album/img_0001.jpg",
				asset: { name: "IMG_0001.jpg", contentHash: "hash1" }
			}

			const path0 = modifyAssetPathOnCollision({ ...base, iteration: 0 })
			const path1 = modifyAssetPathOnCollision({ ...base, iteration: 1 })

			expect(path0).not.toBe(path1)
		})
	})

	describe("seconds-timestamp dedup (regression)", () => {
		it("two same-named assets at different creation seconds get different collision paths at iteration 0", () => {
			// Two IMG_0001.jpg assets created 1 second apart must get different paths.
			const a = modifyAssetPathOnCollision({
				iteration: 0,
				path: "/camera roll/img_0001.jpg",
				asset: { name: "IMG_0001.jpg", contentHash: String(Math.floor(1700000000000 / 1000)) }
			})
			const b = modifyAssetPathOnCollision({
				iteration: 0,
				path: "/camera roll/img_0001.jpg",
				asset: { name: "IMG_0001.jpg", contentHash: String(Math.floor(1700000001000 / 1000)) }
			})

			expect(a).not.toBe(b)
		})

		it("two same-named assets within the same second collapse to the same path (sub-second drift — deduped by design)", () => {
			// 700ms and 200ms within the same second both floor to "1700000000".
			const tsA = String(Math.floor(1700000000700 / 1000)) // "1700000000"
			const tsB = String(Math.floor(1700000000200 / 1000)) // "1700000000"

			const a = modifyAssetPathOnCollision({
				iteration: 0,
				path: "/camera roll/img_0001.jpg",
				asset: { name: "IMG_0001.jpg", contentHash: tsA }
			})
			const b = modifyAssetPathOnCollision({
				iteration: 0,
				path: "/camera roll/img_0001.jpg",
				asset: { name: "IMG_0001.jpg", contentHash: tsB }
			})

			expect(a).toBe(b)
			expect(a).toBe("/camera roll/img_0001_1700000000.jpg")
		})

		it("local and remote sides produce symmetric paths when both use seconds-floored timestamps", () => {
			// Local: String(Math.floor((creationTime ?? 0) / 1000))
			// Remote: String(Math.floor(Number(meta?.created ?? 0) / 1000))
			// Both must produce the same string for the same wall-clock second.
			const localMs = 1700000000700
			const remoteMs = 1700000000200 // same second, 500ms earlier

			const localHash = String(Math.floor(localMs / 1000))
			const remoteHash = String(Math.floor(remoteMs / 1000))

			const localPath = modifyAssetPathOnCollision({
				iteration: 0,
				path: "/camera roll/img_0001.jpg",
				asset: { name: "IMG_0001.jpg", contentHash: localHash }
			})
			const remotePath = modifyAssetPathOnCollision({
				iteration: 0,
				path: "/camera roll/img_0001.jpg",
				asset: { name: "IMG_0001.jpg", contentHash: remoteHash }
			})

			expect(localPath).toBe(remotePath)
			expect(localPath).toBe("/camera roll/img_0001_1700000000.jpg")
		})

		it("null creationTime falls back to '0' on both local and remote sides symmetrically", () => {
			// Local: Math.floor((null ?? 0) / 1000) = 0
			// Remote: Math.floor(Number(null ?? 0) / 1000) = 0
			// Both produce contentHash "0" — paths are symmetric.
			const nullCreationTime: number | null = null
			const nullCreated: bigint | null | undefined = null

			const localHash = String(Math.floor((nullCreationTime ?? 0) / 1000))
			const remoteHash = String(Math.floor(Number(nullCreated ?? 0) / 1000))

			expect(localHash).toBe("0")
			expect(remoteHash).toBe("0")

			const local = modifyAssetPathOnCollision({
				iteration: 0,
				path: "/camera roll/img_0001.jpg",
				asset: { name: "IMG_0001.jpg", contentHash: localHash }
			})
			const remote = modifyAssetPathOnCollision({
				iteration: 0,
				path: "/camera roll/img_0001.jpg",
				asset: { name: "IMG_0001.jpg", contentHash: remoteHash }
			})

			expect(local).toBe(remote)
		})
	})
})

// ─── resolveCollisionSlot ────────────────────────────────────────────────────

describe("resolveCollisionSlot", () => {
	const base = { name: "IMG_0001.JPG", sortSec: 1700000000, compress: false }

	it("takes the iteration-0 slot and reports its suffix", () => {
		const tree = { "/album/img_0001.jpg": 1 }

		expect(resolveCollisionSlot({ ...base, tree, path: "/album/img_0001.jpg" })).toEqual({
			path: "/album/img_0001_1700000000.jpg",
			suffix: "_1700000000"
		})
	})

	it("chains to iteration 1 when the iteration-0 slot is also taken", () => {
		const it0 = modifyAssetPathOnCollision({ iteration: 0, path: "/album/img_0001.jpg", asset: { name: "IMG_0001.JPG", contentHash: "1700000000" } })
		const it1 = modifyAssetPathOnCollision({ iteration: 1, path: it0 ?? "", asset: { name: "IMG_0001.JPG", contentHash: "1700000000" } })
		const tree = { "/album/img_0001.jpg": 1, [it0 ?? ""]: 1 }

		expect(resolveCollisionSlot({ ...base, tree, path: "/album/img_0001.jpg" })).toEqual({
			path: it1,
			suffix: collisionNameSuffix({ iteration: 1, asset: { name: "IMG_0001.JPG", contentHash: "1700000000" } })
		})
	})

	it("returns null once both iterations are taken", () => {
		const it0 = modifyAssetPathOnCollision({ iteration: 0, path: "/album/img_0001.jpg", asset: { name: "IMG_0001.JPG", contentHash: "1700000000" } })
		const it1 = modifyAssetPathOnCollision({ iteration: 1, path: it0 ?? "", asset: { name: "IMG_0001.JPG", contentHash: "1700000000" } })
		const tree = { "/album/img_0001.jpg": 1, [it0 ?? ""]: 1, [it1 ?? ""]: 1 }

		expect(resolveCollisionSlot({ ...base, tree, path: "/album/img_0001.jpg" })).toBeNull()
	})

	it("returns null for a degenerate path", () => {
		expect(resolveCollisionSlot({ ...base, tree: { "img_0001.jpg": 1 }, path: "img_0001.jpg" })).toBeNull()
	})

	it("applies dedupTreeKey to the name so compress keys stay extension-agnostic", () => {
		const tree = { "/album/img_0001": 1 }

		expect(resolveCollisionSlot({ ...base, compress: true, tree, path: "/album/img_0001" })).toEqual({
			path: "/album/img_0001_1700000000",
			suffix: "_1700000000"
		})
	})
})

// ─── applyAfterActivationToggle ──────────────────────────────────────────────

describe("applyAfterActivationToggle", () => {
	const baseConfig = {
		afterActivation: false,
		activationTimestamp: 0,
		enabled: true
	}

	it("stamps activationTimestamp with `now` when enabling (false → true)", () => {
		const result = applyAfterActivationToggle({
			config: baseConfig,
			enabled: true,
			now: 1700000000000
		})

		expect(result.afterActivation).toBe(true)
		expect(result.activationTimestamp).toBe(1700000000000)
	})

	it("resets activationTimestamp to 0 when disabling (true → false)", () => {
		const result = applyAfterActivationToggle({
			config: {
				afterActivation: true,
				activationTimestamp: 1700000000000,
				enabled: true
			},
			enabled: false,
			now: 1800000000000
		})

		expect(result.afterActivation).toBe(false)
		expect(result.activationTimestamp).toBe(0)
	})

	it("ignores `now` when disabling — timestamp is always 0, never the injected value", () => {
		const result = applyAfterActivationToggle({
			config: baseConfig,
			enabled: false,
			now: 1800000000000
		})

		expect(result.activationTimestamp).toBe(0)
	})

	it("preserves unrelated config fields", () => {
		const result = applyAfterActivationToggle({
			config: baseConfig,
			enabled: true,
			now: 1234
		})

		expect(result.enabled).toBe(true)
	})

	it("does not mutate the input config", () => {
		const config = {
			afterActivation: false,
			activationTimestamp: 0,
			enabled: true
		}

		applyAfterActivationToggle({
			config,
			enabled: true,
			now: 1234
		})

		expect(config.afterActivation).toBe(false)
		expect(config.activationTimestamp).toBe(0)
	})

	it("is deterministic for the same injected `now`", () => {
		const a = applyAfterActivationToggle({ config: baseConfig, enabled: true, now: 555 })
		const b = applyAfterActivationToggle({ config: baseConfig, enabled: true, now: 555 })

		expect(a).toEqual(b)
	})
})

// ─── dedupTreeKey + stripFilenameExtension (regression) ───────────────────

describe("stripFilenameExtension", () => {
	it("strips a trailing extension", () => {
		expect(stripFilenameExtension("photo.png")).toBe("photo")
	})

	it("strips only the LAST extension on multi-dot names", () => {
		expect(stripFilenameExtension("archive.tar.gz")).toBe("archive.tar")
	})

	it("returns the name unchanged when there is no extension", () => {
		expect(stripFilenameExtension("README")).toBe("README")
	})

	it("returns an empty string unchanged", () => {
		expect(stripFilenameExtension("")).toBe("")
	})

	it("collapses .png and .jpg of the same stem to the same value", () => {
		expect(stripFilenameExtension("photo.png")).toBe(stripFilenameExtension("photo.jpg"))
	})
})

describe("dedupTreeKey", () => {
	it("returns the full path verbatim when compress is OFF (extension preserved)", () => {
		expect(dedupTreeKey({ path: "/camera roll/photo.png", compress: false })).toBe("/camera roll/photo.png")
	})

	it("strips the extension when compress is ON (extension-agnostic key)", () => {
		expect(dedupTreeKey({ path: "/camera roll/photo.png", compress: true })).toBe("/camera roll/photo")
	})

	it("applies the same transform to bare filenames (collision-suffix base)", () => {
		expect(dedupTreeKey({ path: "photo.png", compress: true })).toBe("photo")
		expect(dedupTreeKey({ path: "photo.heic", compress: false, convertHeic: true })).toBe("photo.jpg")
		expect(dedupTreeKey({ path: "doc.png", compress: false, convertHeic: true })).toBe("doc.png")
		expect(dedupTreeKey({ path: "photo.heic", compress: true, convertHeic: true })).toBe("photo")
	})

	it("compress ON: .png and .jpg of the same stem collapse to one key (symmetry)", () => {
		// Local lists the source .png; remote (after compression won) lists .jpg.
		// Both must dedup to the identical key or the asset re-uploads every sync.
		const local = dedupTreeKey({ path: "/camera roll/photo.png", compress: true })
		const remote = dedupTreeKey({ path: "/camera roll/photo.jpg", compress: true })

		expect(local).toBe(remote)
		expect(local).toBe("/camera roll/photo")
	})

	it("compress ON: .png and .jpg of the same stem do NOT collapse when compress is OFF", () => {
		// With compress off the upload never renames, so different extensions are
		// genuinely different files and must stay distinct.
		const png = dedupTreeKey({ path: "/camera roll/photo.png", compress: false })
		const jpg = dedupTreeKey({ path: "/camera roll/photo.jpg", compress: false })

		expect(png).not.toBe(jpg)
	})

	it("compress ON: a path with no extension is returned unchanged", () => {
		expect(dedupTreeKey({ path: "/camera roll/photo", compress: true })).toBe("/camera roll/photo")
	})

	it("compress ON: distinct stems stay distinct", () => {
		const a = dedupTreeKey({ path: "/camera roll/a.png", compress: true })
		const b = dedupTreeKey({ path: "/camera roll/b.jpg", compress: true })

		expect(a).not.toBe(b)
	})

	it("convertHeic ON: a .heic key is NORMALIZED to its post-conversion .jpg (NOT stripped)", () => {
		// convertHeic rewrites ONLY .heic/.heif → .jpg, so the key maps to the post-conversion
		// name. It must NOT strip the extension wholesale — that collapsed distinct non-HEIC
		// siblings onto one key (see the data-loss regression below).
		expect(dedupTreeKey({ path: "/camera roll/photo.heic", compress: false, convertHeic: true })).toBe("/camera roll/photo.jpg")
	})

	it("convertHeic ON: normalizes .hif, and a path with '#' in the album title or the file name", () => {
		expect(dedupTreeKey({ path: "/camera roll/dsc0001.hif", compress: false, convertHeic: true })).toBe("/camera roll/dsc0001.jpg")
		expect(dedupTreeKey({ path: "/trip #1/img_0001.heic", compress: false, convertHeic: true })).toBe("/trip #1/img_0001.jpg")
		expect(dedupTreeKey({ path: "/trip/photo #3.heic", compress: false, convertHeic: true })).toBe("/trip/photo #3.jpg")
	})

	it("convertHeic ON: local .heic and remote .jpg collapse to one key (HEIC→JPG symmetry)", () => {
		// listLocal lists the source .heic (→ normalized to .jpg); listRemote lists the already-
		// converted .jpg (not HEIC → left verbatim). Both land on the identical key or the asset
		// re-uploads every sync.
		const local = dedupTreeKey({ path: "/camera roll/photo.heic", compress: false, convertHeic: true })
		const remote = dedupTreeKey({ path: "/camera roll/photo.jpg", compress: false, convertHeic: true })

		expect(local).toBe(remote)
		expect(local).toBe("/camera roll/photo.jpg")
	})

	it("convertHeic ON: distinct non-HEIC siblings sharing a stem stay on SEPARATE keys (data-loss regression)", () => {
		// THE BUG: stripping the extension off EVERY file when convertHeic is on collapsed e.g.
		// doc.png and doc.mp4 onto the same key "doc" — one overwrote the other in the tree and
		// was silently never backed up. convertHeic never rewrites these, so they must stay distinct.
		const png = dedupTreeKey({ path: "/camera roll/doc.png", compress: false, convertHeic: true })
		const mp4 = dedupTreeKey({ path: "/camera roll/doc.mp4", compress: false, convertHeic: true })

		expect(png).toBe("/camera roll/doc.png")
		expect(mp4).toBe("/camera roll/doc.mp4")
		expect(png).not.toBe(mp4)
	})

	it("convertHeic ON: a native .jpg is left verbatim (not HEIC, nothing to normalize)", () => {
		expect(dedupTreeKey({ path: "/camera roll/pic.jpg", compress: false, convertHeic: true })).toBe("/camera roll/pic.jpg")
	})

	it("convertHeic ON: a native .jpg and a same-stem .png stay distinct (no over-merge)", () => {
		const jpg = dedupTreeKey({ path: "/camera roll/x.jpg", compress: false, convertHeic: true })
		const png = dedupTreeKey({ path: "/camera roll/x.png", compress: false, convertHeic: true })

		expect(jpg).not.toBe(png)
	})

	it("keeps the full path when BOTH compress and convertHeic are OFF", () => {
		expect(dedupTreeKey({ path: "/camera roll/photo.heic", compress: false, convertHeic: false })).toBe("/camera roll/photo.heic")
	})
})

// Toggle-safety: users flip compress / convertHeic at will, even mid-run. The dedup key must be
// INTERNALLY symmetric in every state (local and remote agree within a sync) so a settings change
// never makes a synced asset look "missing remotely" and re-upload forever. Toggling BETWEEN states
// may re-key (a different state keys differently), but each state is self-consistent, so a toggle
// costs at most a one-time re-hash — never a perpetual re-upload. The integration loop tests live in
// cameraUpload.test.ts.
describe("dedup key symmetry across compress/convertHeic states", () => {
	it("local .heic and remote .jpg collapse to the SAME key in every rewrite state", () => {
		const localHeic = "/camera roll/photo.heic"
		const remoteJpg = "/camera roll/photo.jpg"
		const rewriteStates = [
			{ compress: true, convertHeic: false },
			{ compress: false, convertHeic: true },
			{ compress: true, convertHeic: true }
		]

		for (const state of rewriteStates) {
			expect(dedupTreeKey({ path: localHeic, ...state })).toBe(dedupTreeKey({ path: remoteJpg, ...state }))
		}
	})

	it("compress strips to the stem; convertHeic normalizes HEIC to .jpg (the two states key differently)", () => {
		const path = "/camera roll/photo.heic"
		const compressOnly = dedupTreeKey({ path, compress: true, convertHeic: false })
		const convertOnly = dedupTreeKey({ path, compress: false, convertHeic: true })
		const both = dedupTreeKey({ path, compress: true, convertHeic: true })

		// compress is extension-agnostic (the uploaded ext is unpredictable); convertHeic maps the
		// deterministic .heic → .jpg rewrite. compress dominates when both are on.
		expect(compressOnly).toBe("/camera roll/photo")
		expect(convertOnly).toBe("/camera roll/photo.jpg")
		expect(both).toBe("/camera roll/photo")
		expect(compressOnly).not.toBe(convertOnly)
	})

	it("both-OFF keeps the full source extension; each rewrite state re-keys away from it", () => {
		const path = "/camera roll/photo.heic"

		expect(dedupTreeKey({ path, compress: false, convertHeic: false })).toBe("/camera roll/photo.heic")
		expect(dedupTreeKey({ path, compress: true, convertHeic: false })).not.toBe(
			dedupTreeKey({ path, compress: false, convertHeic: false })
		)
		expect(dedupTreeKey({ path, compress: false, convertHeic: true })).not.toBe(
			dedupTreeKey({ path, compress: false, convertHeic: false })
		)
	})
})

// ─── convertHeic collision key symmetry (local .heic vs remote uploaded .jpg) ──

describe("convertHeic collision key symmetry", () => {
	it("a HEIC collision member's local resolved key equals the remote uploaded file's key", () => {
		// Local lists photo.heic; it collides at the normalized base key and resolves via the
		// collision suffix. The upload writes photo_<suffix>.jpg remotely (suffix composed AFTER
		// the HEIC→jpg rewrite); listRemote keys that verbatim. Both sides must land on the
		// identical key or the member re-uploads forever.
		const contentHash = String(Math.floor(1700000000000 / 1000))
		const localBaseKey = dedupTreeKey({ path: "/camera roll/photo.heic", compress: false, convertHeic: true })
		const localResolved = modifyAssetPathOnCollision({
			iteration: 0,
			path: localBaseKey,
			asset: {
				name: dedupTreeKey({ path: "photo.heic", compress: false, convertHeic: true }),
				contentHash
			}
		})
		const remoteKey = dedupTreeKey({ path: `/camera roll/photo_${contentHash}.jpg`, compress: false, convertHeic: true })

		expect(localResolved).toBe(remoteKey)
		expect(localResolved).toBe(`/camera roll/photo_${contentHash}.jpg`)
	})
})

describe("compress-rename key symmetry through the collision suffix", () => {
	it("local (.png, stem name) and remote (.jpg, stem name) collision suffixes match at iteration 0", () => {
		// listLocal strips the extension from both the key AND the collision name when
		// compress is on; listRemote does the same. The seconds-timestamp suffix path
		// must therefore be identical for the same physical asset across both trees.
		const contentHash = String(Math.floor(1700000000000 / 1000))

		const local = modifyAssetPathOnCollision({
			iteration: 0,
			path: dedupTreeKey({ path: "/camera roll/photo.png", compress: true }),
			asset: { name: stripFilenameExtension("photo.png"), contentHash }
		})
		const remote = modifyAssetPathOnCollision({
			iteration: 0,
			path: dedupTreeKey({ path: "/camera roll/photo.jpg", compress: true }),
			asset: { name: stripFilenameExtension("photo.jpg"), contentHash }
		})

		expect(local).toBe(remote)
		// No extension leaks into the suffix path.
		expect(local).not.toMatch(/\.(png|jpg)$/)
	})

	it("local (.png, stem name) and remote (.jpg, stem name) collision suffixes match at iteration 1", () => {
		const contentHash = String(Math.floor(1700000000000 / 1000))

		const local = modifyAssetPathOnCollision({
			iteration: 1,
			path: dedupTreeKey({ path: "/camera roll/photo.png", compress: true }),
			asset: { name: stripFilenameExtension("photo.png"), contentHash }
		})
		const remote = modifyAssetPathOnCollision({
			iteration: 1,
			path: dedupTreeKey({ path: "/camera roll/photo.jpg", compress: true }),
			asset: { name: stripFilenameExtension("photo.jpg"), contentHash }
		})

		expect(local).toBe(remote)
	})
})

// ─── MULTI-DOT filenames must not diverge under compress ────────────────

describe("compress collision key symmetry for multi-dot filenames", () => {
	// Regression: `dedupTreeKey` under compress strips only the LAST extension, leaving a
	// still-dotted stem (e.g. "vacation.2024"). modifyAssetPathOnCollision used to re-split that
	// stem via Paths.extname (reading ".2024" as an extension) and inserted the suffix MID-stem
	// ("vacation_<T>.2024"), while the uploaded remote name appends the suffix to the whole stem
	// ("vacation.2024_<T>.jpg"). The two dedup keys then diverged and the photo re-uploaded on
	// every fresh-device / evicted-cache sync (cloud version churn). Single-dot names were already
	// symmetric, which is why this class went unnoticed.
	it("local collision key equals the remote uploaded file's key for a multi-dot name (iteration 0)", () => {
		const contentHash = String(Math.floor(1700000000000 / 1000))
		const filename = "vacation.2024.png"

		// LOCAL: the base key strips the real trailing extension, then the collision loop resolves
		// the suffix from the extension-stripped name.
		const localBaseKey = dedupTreeKey({ path: `/camera roll/${filename}`, compress: true })
		const localResolved = modifyAssetPathOnCollision({
			iteration: 0,
			path: localBaseKey,
			asset: {
				name: dedupTreeKey({ path: filename, compress: true }),
				contentHash
			},
			compress: true
		})

		// REMOTE: the upload composes the suffix onto the FULL stem after the .png → .jpg rewrite,
		// writing "vacation.2024_<suffix>.jpg"; listRemote strips the .jpg for its key.
		const suffix = collisionNameSuffix({
			iteration: 0,
			asset: { name: dedupTreeKey({ path: filename, compress: true }), contentHash }
		})
		const uploadedRemoteName = `vacation.2024${suffix}.jpg`
		const remoteKey = dedupTreeKey({ path: `/camera roll/${uploadedRemoteName}`, compress: true })

		expect(localResolved).toBe(remoteKey)
		expect(localResolved).toBe(`/camera roll/vacation.2024_${contentHash}`)
	})

	it("local collision key equals the remote uploaded file's key for a multi-dot name (iteration 1)", () => {
		const contentHash = String(Math.floor(1700000000000 / 1000))
		const filename = "my.photo.final.png"
		const collisionName = dedupTreeKey({ path: filename, compress: true })

		const localResolved = modifyAssetPathOnCollision({
			iteration: 1,
			path: dedupTreeKey({ path: `/camera roll/${filename}`, compress: true }),
			asset: {
				name: collisionName,
				contentHash
			},
			compress: true
		})

		const suffix = collisionNameSuffix({ iteration: 1, asset: { name: collisionName, contentHash } })
		const remoteKey = dedupTreeKey({ path: `/camera roll/my.photo.final${suffix}.jpg`, compress: true })

		expect(localResolved).toBe(remoteKey)
		expect(localResolved).toBe(`/camera roll/my.photo.final${suffix}`)
	})

	it("single-dot names remain symmetric (compress path unaffected)", () => {
		const contentHash = String(Math.floor(1700000000000 / 1000))
		const filename = "photo.png"

		const localResolved = modifyAssetPathOnCollision({
			iteration: 0,
			path: dedupTreeKey({ path: `/camera roll/${filename}`, compress: true }),
			asset: {
				name: dedupTreeKey({ path: filename, compress: true }),
				contentHash
			},
			compress: true
		})

		expect(localResolved).toBe(`/camera roll/photo_${contentHash}`)
	})
})

// ─── ONE timestamp rule keeps null-creationTime keys symmetric ──────────

describe("null-creationTime local/remote key symmetry through the upload round-trip", () => {
	it("the local identity (creationTime ?? modificationTime ?? 0) mirrors remotely because the upload sends the SAME value as `created`", () => {
		// The remote side derives its hash from `meta.created` — which IS the value
		// this pipeline uploaded: effectiveCreationTimestamp(info). So whatever the
		// local fallback resolves to (modificationTime here), the remote listing
		// reproduces it and the keys stay symmetric. (The previous rule — local key
		// falls back to 0 while the upload sent modificationTime — made the remote
		// key diverge for every null-creationTime asset with a modificationTime.)
		const info = { creationTime: null, modificationTime: 9999000 }
		const uploadedCreated = effectiveCreationTimestamp(info)

		expect(uploadedCreated).toBe(9999000)

		const localHash = String(Math.floor(effectiveCreationTimestamp(info) / 1000))
		const remoteCreated: bigint = BigInt(uploadedCreated) // what the next listing returns
		const remoteHash = String(Math.floor(Number(remoteCreated ?? 0) / 1000))

		expect(localHash).toBe("9999")
		expect(remoteHash).toBe("9999")
		expect(localHash).toBe(remoteHash)

		// The collision paths built from the symmetric hashes match.
		const local = modifyAssetPathOnCollision({
			iteration: 0,
			path: "/camera roll/img_0001.jpg",
			asset: { name: "IMG_0001.jpg", contentHash: localHash }
		})
		const remote = modifyAssetPathOnCollision({
			iteration: 0,
			path: "/camera roll/img_0001.jpg",
			asset: { name: "IMG_0001.jpg", contentHash: remoteHash }
		})

		expect(local).toBe(remote)
	})

	it("both-null timestamps resolve to epoch 0 on both sides (created=0 survives the upload)", () => {
		// effectiveCreationTimestamp(null, null) = 0; the upload sends created=0
		// (transferCore null-guards instead of falsy-dropping), so the remote
		// `meta.created ?? 0` produces "0" either way — symmetric.
		const info = { creationTime: null, modificationTime: null }

		expect(effectiveCreationTimestamp(info)).toBe(0)

		const localHash = String(Math.floor(effectiveCreationTimestamp(info) / 1000))
		const remoteHash = String(Math.floor(Number(0n) / 1000))

		expect(localHash).toBe("0")
		expect(remoteHash).toBe("0")
	})
})

// ─── isDirUsable (camera-upload destination availability) ────────────────────

describe("isDirUsable", () => {
	it("returns true for a directory with a real (Uuid) parent", () => {
		const dir = { uuid: "dir-uuid", parent: { tag: "Uuid", inner: ["parent-uuid"] } } as any

		expect(isDirUsable(dir)).toBe(true)
	})

	it("returns false when the directory is undefined (permanently deleted on the server)", () => {
		expect(isDirUsable(undefined)).toBe(false)
	})

	it("returns false when the directory is in the trash (parent tag Trash)", () => {
		const dir = { uuid: "dir-uuid", parent: { tag: "Trash" } } as any

		expect(isDirUsable(dir)).toBe(false)
	})
})

// ─── withReleasedSharedObjectRetry ───────────────────────────────────────────
//
// Shields the remaining expo shared-object calls against the registry read/write
// race (#40): a spurious "already released" rejection on a live object succeeds
// on an immediate retry; every other failure propagates unchanged.

describe("withReleasedSharedObjectRetry", () => {
	const releasedError = new Error(
		"Call to function 'Asset.getUri' has been rejected.\n→ Caused by: The 1st argument cannot be cast to type class expo.modules.medialibrary.next.objects.asset.Asset (received class java.lang.Integer)\n→ Caused by: Cannot use shared object that was already released"
	)

	it("recognises the released-shared-object error chain", () => {
		expect(isReleasedSharedObjectError(releasedError)).toBe(true)
		expect(isReleasedSharedObjectError(new Error("some other failure"))).toBe(false)
		expect(isReleasedSharedObjectError("Cannot use shared object that was already released")).toBe(false)
	})

	it("retries once after a spurious released-object rejection and returns the retry's result", async () => {
		let calls = 0

		const result = await withReleasedSharedObjectRetry(async () => {
			calls++

			if (calls === 1) {
				throw releasedError
			}

			return "file:///media/photo.jpg"
		})

		expect(result).toBe("file:///media/photo.jpg")
		expect(calls).toBe(2)
	})

	it("does not retry other errors", async () => {
		let calls = 0

		await expect(
			withReleasedSharedObjectRetry(async () => {
				calls++

				throw new Error("album query failed")
			})
		).rejects.toThrow("album query failed")

		expect(calls).toBe(1)
	})

	it("rethrows when the retry fails again (genuinely released object)", async () => {
		let calls = 0

		await expect(
			withReleasedSharedObjectRetry(async () => {
				calls++

				throw releasedError
			})
		).rejects.toThrow("already released")

		expect(calls).toBe(2)
	})
})

describe("per-path hash shield helpers", () => {
	it("a legacy entry (no paths) covers every path", () => {
		const entry = { md5: "m", verifiedModificationTime: 1 }

		expect(hashEntryCoversPath(entry, "/a/x.jpg")).toBe(true)
		expect(hashEntryCoversPath(entry, "/b/y.jpg")).toBe(true)
	})

	it("a paths-carrying entry covers only its listed paths", () => {
		const entry = { md5: "m", verifiedModificationTime: 1, paths: ["/trip/x.jpg"] }

		expect(hashEntryCoversPath(entry, "/trip/x.jpg")).toBe(true)
		expect(hashEntryCoversPath(entry, "/recents/x.jpg")).toBe(false)
	})

	it("mergedHashEntryPaths appends new paths and dedupes existing ones", () => {
		const entry = { md5: "m", verifiedModificationTime: 1, paths: ["/a/x.jpg"] }

		expect(mergedHashEntryPaths(entry, "/b/x.jpg")).toEqual(["/a/x.jpg", "/b/x.jpg"])
		expect(mergedHashEntryPaths(entry, "/a/x.jpg")).toEqual(["/a/x.jpg"])
		// A previous legacy entry contributes nothing — the rewrite narrows it to the concrete path.
		expect(mergedHashEntryPaths({ md5: "m", verifiedModificationTime: 1 }, "/a/x.jpg")).toEqual(["/a/x.jpg"])
		expect(mergedHashEntryPaths(undefined, "/a/x.jpg")).toEqual(["/a/x.jpg"])
	})

	it("caps the covered set at HASH_ENTRY_MAX_PATHS, dropping the oldest", () => {
		const paths = Array.from({ length: HASH_ENTRY_MAX_PATHS }, (_, i) => `/p${i}/x.jpg`)
		const merged = mergedHashEntryPaths({ md5: "m", verifiedModificationTime: 1, paths }, "/new/x.jpg")

		expect(merged).toHaveLength(HASH_ENTRY_MAX_PATHS)
		expect(merged[0]).toBe("/p1/x.jpg")
		expect(merged[merged.length - 1]).toBe("/new/x.jpg")
	})
})

describe("collision suffix of a name that reads as a URL", () => {
	it("goes before the extension, by plain text", () => {
		const basenameSpy = vi.spyOn(Paths, "basename")

		expect(
			modifyAssetPathOnCollision({
				iteration: 0,
				path: "/trip/sale: 50% off.jpg",
				asset: { name: "Sale: 50% off.jpg", contentHash: "20" }
			})
		).toBe("/trip/sale: 50% off_20.jpg")
		expect(basenameSpy).not.toHaveBeenCalled()

		basenameSpy.mockRestore()
	})
})

describe("recordsRemoteFile", () => {
	it("matches the file's full name, or its stem as recorded under Compress", () => {
		expect(recordsRemoteFile(["/a/img_1.jpg"], "/a/img_1.jpg")).toBe(true)
		expect(recordsRemoteFile(["/a/img_1"], "/a/img_1.jpg")).toBe(true)
		expect(recordsRemoteFile(["/a/img_1.heic", "/b/img_1.jpg"], "/a/img_1.jpg")).toBe(false)
		expect(recordsRemoteFile([], "/a/img_1.jpg")).toBe(false)
	})
})

describe("recordedHashEntry", () => {
	const write = { md5: "new", verifiedModificationTime: 2, path: "/b/x.jpg" }

	it("keeps paths recorded for the same content, from both entries", () => {
		expect(
			recordedHashEntry({
				...write,
				previous: { md5: "new", verifiedModificationTime: 1, paths: ["/a/x.jpg"] },
				live: { md5: "new", verifiedModificationTime: 1, paths: ["/c/x.jpg"] }
			})
		).toEqual({ md5: "new", verifiedModificationTime: 2, paths: ["/a/x.jpg", "/c/x.jpg", "/b/x.jpg"] })
	})

	it("turns paths recorded for other content stale, and the written one current", () => {
		const entry = recordedHashEntry({
			...write,
			previous: { md5: "old", verifiedModificationTime: 1, paths: ["/a/x.jpg", "/b/x.jpg"], stalePaths: ["/c/x.jpg"] },
			live: undefined
		})

		expect(entry.paths).toEqual(["/b/x.jpg"])
		expect(entry.stalePaths?.sort()).toEqual(["/a/x.jpg", "/c/x.jpg"])
		expect(hashEntryCoversPath(entry, "/a/x.jpg")).toBe(false)
		expect(recordedHashEntryPaths(entry)).toHaveLength(3)
	})

	it("takes the live entry's word over the snapshot's", () => {
		expect(
			recordedHashEntry({
				...write,
				previous: { md5: "old", verifiedModificationTime: 1, paths: ["/a/x.jpg", "/b/x.jpg"] },
				live: { md5: "new", verifiedModificationTime: 2, paths: ["/a/x.jpg"], stalePaths: ["/b/x.jpg"] }
			})
		).toEqual({ md5: "new", verifiedModificationTime: 2, paths: ["/a/x.jpg", "/b/x.jpg"] })
	})

	it("narrows a legacy entry to the written path and caps both lists", () => {
		expect(recordedHashEntry({ ...write, previous: { md5: "new", verifiedModificationTime: 1 }, live: undefined })).toEqual({
			md5: "new",
			verifiedModificationTime: 2,
			paths: ["/b/x.jpg"]
		})
		expect(recordedHashEntryPaths({ md5: "m", verifiedModificationTime: 1 })).toBeUndefined()

		const many = (prefix: string) => Array.from({ length: HASH_ENTRY_MAX_PATHS }, (_, i) => `/${prefix}${i}/x.jpg`)
		const entry = recordedHashEntry({
			...write,
			previous: { md5: "new", verifiedModificationTime: 1, paths: many("p"), stalePaths: many("s") },
			live: { md5: "old", verifiedModificationTime: 1, paths: many("q") }
		})

		expect(entry.paths).toHaveLength(HASH_ENTRY_MAX_PATHS)
		expect(entry.paths).toContain("/b/x.jpg")
		expect(entry.stalePaths).toHaveLength(HASH_ENTRY_MAX_PATHS)
	})
})

describe("recordedSlots", () => {
	const asset = { originalPath: "/Trip/Photo.HEIC", name: "Photo.HEIC", sortSec: 20 }
	const slots = (paths: string[], settings: { compress: boolean; convertHeic: boolean }) => [...recordedSlots({ ...asset, ...settings, paths })]

	it("maps a path recorded under other settings to its key under those in force", () => {
		expect(slots(["/trip/photo.jpg"], { compress: false, convertHeic: false })).toEqual([
			{ path: "/trip/photo.heic", suffix: "", recordedPath: "/trip/photo.jpg", remoteKeys: ["/trip/photo.heic", "/trip/photo.jpg"] }
		])
		expect(slots(["/trip/photo_20"], { compress: false, convertHeic: true })).toEqual([
			{ path: "/trip/photo_20.jpg", suffix: "_20", recordedPath: "/trip/photo_20", remoteKeys: ["/trip/photo_20.jpg"] }
		])
	})

	it("lists slots of the settings in force first, and none of another directory, name or second", () => {
		expect(
			slots(["/trip/photo.jpg", "/trip/photo_20.heic", "/trip/photo_21.heic", "/trip/photo2.heic", "/other/photo.heic"], {
				compress: false,
				convertHeic: false
			}).map(slot => slot.recordedPath)
		).toEqual(["/trip/photo_20.heic", "/trip/photo.jpg"])
	})
})

describe("recordsSuffixedSlot", () => {
	it("looks for the suffix after the asset's own stem only", () => {
		expect(recordsSuffixedSlot(["/my_trip/img_1.jpg", "/other/img_1_20.jpg"], "/my_trip/img_1")).toBe(false)
		expect(recordsSuffixedSlot(["/my_trip/img_1.jpg", "/my_trip/img_1_20.jpg"], "/my_trip/img_1")).toBe(true)
		expect(recordsSuffixedSlot(["/my_trip/img_1_20"], "/my_trip/img_1")).toBe(true)
	})
})

describe("looksLikeDifferentPhoto", () => {
	const HOUR = 60 * 60 * 1000
	const at = 1_600_000_000_000
	const local = { creationTime: at, modificationTime: at }

	it("needs both times to disagree, creation by more than the zones span", () => {
		expect(looksLikeDifferentPhoto(local, { created: BigInt(at - 27 * HOUR), modified: BigInt(at - HOUR) })).toBe(true)
		expect(looksLikeDifferentPhoto(local, { created: BigInt(at + 27 * HOUR), modified: BigInt(at + HOUR) })).toBe(true)
		expect(looksLikeDifferentPhoto(local, { created: BigInt(at - 26 * HOUR), modified: BigInt(at - HOUR) })).toBe(false)
		expect(looksLikeDifferentPhoto(local, { created: BigInt(at - 27 * HOUR), modified: BigInt(at + 400) })).toBe(false)
	})

	it("never decides on an unknown time", () => {
		const other = { created: BigInt(at - 1000 * HOUR), modified: BigInt(at - HOUR) }

		expect(looksLikeDifferentPhoto({ ...local, creationTime: null }, other)).toBe(false)
		expect(looksLikeDifferentPhoto(local, { ...other, created: undefined })).toBe(false)
		expect(looksLikeDifferentPhoto(local, { ...other, created: 0n })).toBe(false)
		expect(looksLikeDifferentPhoto(local, { ...other, modified: 0n })).toBe(false)
		expect(looksLikeDifferentPhoto(local, null)).toBe(false)
	})
})

describe("blake3ToHex", () => {
	it("pads every byte to two characters", async () => {
		// The whole point is meeting a hex digest produced elsewhere. Dropping the leading zero of a
		// byte below 0x10 yields a shorter string that silently never matches — and only for digests
		// that happen to contain a low byte, so it would pass a casual test.
		const { blake3ToHex } = await import("@/features/cameraUpload/cameraUploadHelpers")

		expect(blake3ToHex(new Uint8Array([0, 15, 16, 255]).buffer)).toBe("000f10ff")
	})

	it("emits lowercase, which is the form the local hasher returns", async () => {
		const { blake3ToHex } = await import("@/features/cameraUpload/cameraUploadHelpers")
		const hex = blake3ToHex(new Uint8Array([0xab, 0xcd, 0xef]).buffer)

		expect(hex).toBe("abcdef")
		expect(hex).toBe(hex.toLowerCase())
	})

	it("renders a full 32-byte digest as 64 characters", async () => {
		const { blake3ToHex } = await import("@/features/cameraUpload/cameraUploadHelpers")

		expect(blake3ToHex(new Uint8Array(32).fill(0x7f).buffer)).toHaveLength(64)
	})

	it("encodes every byte value as toString(16) padded to two digits", async () => {
		const { blake3ToHex } = await import("@/features/cameraUpload/cameraUploadHelpers")
		const bytes = Array.from({ length: 256 }, (_, byte) => byte)

		expect(blake3ToHex(new Uint8Array(bytes).buffer)).toBe(bytes.map(byte => byte.toString(16).padStart(2, "0")).join(""))
	})
})

describe("parentTreePath", () => {
	it("returns the directory a tree path sits in", async () => {
		const { parentTreePath } = await import("@/features/cameraUpload/cameraUploadHelpers")

		expect(parentTreePath("/Camera Roll/photo.jpg")).toBe("/Camera Roll")
		expect(parentTreePath("/Camera Roll/2024/photo.jpg")).toBe("/Camera Roll/2024")
	})

	it("returns the root for a path with no directory component", async () => {
		// Grouping these under "" instead would make the root its own bucket AND collide with nothing,
		// so a root-level remote file would never cancel a root-level upload.
		const { parentTreePath } = await import("@/features/cameraUpload/cameraUploadHelpers")

		expect(parentTreePath("/photo.jpg")).toBe("/")
		expect(parentTreePath("photo.jpg")).toBe("/")
	})
})

describe("mediaTriggerConfigKey", () => {
	const base = {
		albumIds: ["b", "a"],
		afterActivation: false,
		activationTimestamp: 1000,
		compress: false,
		remoteDir: { inner: [{ uuid: "dir-1" }] }
	}

	it("does not depend on the order albums were selected in", () => {
		expect(mediaTriggerConfigKey({ ...base, albumIds: ["a", "b"] })).toBe(mediaTriggerConfigKey(base))
	})

	it("changes with every setting that decides which photos a pass uploads", () => {
		const key = mediaTriggerConfigKey(base)

		expect(mediaTriggerConfigKey({ ...base, albumIds: ["a"] })).not.toBe(key)
		expect(mediaTriggerConfigKey({ ...base, afterActivation: true })).not.toBe(key)
		expect(mediaTriggerConfigKey({ ...base, compress: true })).not.toBe(key)
		expect(mediaTriggerConfigKey({ ...base, remoteDir: { inner: [{ uuid: "dir-2" }] } })).not.toBe(key)
		expect(mediaTriggerConfigKey({ ...base, remoteDir: null })).not.toBe(key)
	})

	it("ignores the activation timestamp while the activation cut-off is off", () => {
		expect(mediaTriggerConfigKey({ ...base, activationTimestamp: 5000 })).toBe(mediaTriggerConfigKey(base))
		expect(mediaTriggerConfigKey({ ...base, afterActivation: true, activationTimestamp: 5000 })).not.toBe(
			mediaTriggerConfigKey({ ...base, afterActivation: true })
		)
	})
})
