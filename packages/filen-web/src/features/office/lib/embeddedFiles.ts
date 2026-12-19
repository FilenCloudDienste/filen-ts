import { isCompoundFile } from "@filen/office/core/cfb"
import {
	bytesSource,
	embeddedFile,
	embeddedObjects,
	OpcError,
	OpcPackage,
	ZipError,
	type EmbeddedFile,
	type EmbeddedObject
} from "@filen/office/core/opc"
import { macrotaskYield } from "@filen/office/dom/docx"
import { fileBytes, type DownloadAsContext } from "@/features/drive/lib/downloadAs"
import type { DriveItem } from "@/features/drive/lib/item"
import { downloadBlob } from "@/lib/downloadBlob"

// The files embedded in an Office Open XML document (an attached PDF, an embedded workbook), read from the saved file
// or from the package an editor's session already holds (a presentation's, a PowerPoint 97–2003 deck's converted one),
// and handed out only as downloads: typed application/octet-stream whatever they are, so the browser saves them and
// never opens or runs them. Linked objects are not parts of the file and are never followed.

// The formats whose embedded objects are package parts (Office Open XML).
export const EMBEDDING_EXTENSIONS: ReadonlySet<string> = new Set([
	"docx",
	"docm",
	"dotx",
	"dotm",
	"xlsx",
	"xlsm",
	"xltx",
	"xltm",
	"xlsb",
	"pptx",
	"pptm",
	"potx",
	"potm",
	"ppsx",
	"ppsm"
])

const SLICE_MS = 10

function slicing() {
	return { pause: macrotaskYield(), sliceMs: SLICE_MS, now: () => performance.now() }
}

// The package a session holds, read where it lives (a presentation session's worker).
export interface HeldEmbeddings {
	embeddedObjects(): Promise<readonly EmbeddedObject[]>
	embeddedFile(part: string): Promise<EmbeddedFile | null>
}

export type EmbeddedListing =
	// `save` downloads one listed file: false when its part no longer holds one.
	| { readonly kind: "list"; readonly objects: readonly EmbeddedObject[]; readonly save: (object: EmbeddedObject) => Promise<boolean> }
	// An encrypted document: its parts are sealed in it.
	| { readonly kind: "protected" }

const NONE: EmbeddedListing = { kind: "list", objects: [], save: () => Promise.resolve(false) }

// The embedded files of `item` as saved, each named and flagged by embeddedObjects; the package is kept to read the
// one picked again (nothing inflated is held meanwhile).
export async function listEmbeddedFiles(item: DriveItem, context: DownloadAsContext, signal: AbortSignal): Promise<EmbeddedListing> {
	const { bytes } = await fileBytes(item, context, signal)

	if (isCompoundFile(bytes)) return { kind: "protected" }

	let pkg: OpcPackage

	try {
		pkg = await OpcPackage.open(bytesSource(bytes))
	} catch (error) {
		if (error instanceof ZipError || error instanceof OpcError) return NONE

		throw error
	}

	return {
		kind: "list",
		objects: await embeddedObjects(pkg, slicing()),
		save: async object => {
			const found = await embeddedFile(object.part, await pkg.read(object.part, slicing()))

			return found !== undefined && download(found)
		}
	}
}

// The embedded files of the package `held` keeps, each read there when picked.
export async function listHeldEmbeddedFiles(held: HeldEmbeddings): Promise<EmbeddedListing> {
	return {
		kind: "list",
		objects: await held.embeddedObjects(),
		save: async object => {
			const found = await held.embeddedFile(object.part)

			return found !== null && download(found)
		}
	}
}

function download(found: EmbeddedFile): true {
	const { bytes } = found
	// A view of a buffer of its own is given as it is; one of shared memory is copied.
	const owned = bytes.buffer instanceof ArrayBuffer ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : bytes.slice()

	downloadBlob(found.name, new Blob([owned], { type: "application/octet-stream" }))

	return true
}
