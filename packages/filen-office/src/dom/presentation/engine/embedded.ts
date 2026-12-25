import { embeddedFile, embeddedObjects } from "../../../core/opc/index"
import { releasedMediaBytes } from "../../../core/pptx/write/parts"
import { PresentationError } from "../../../core/presentation/model"
import type { EmbeddedCapability } from "../engine"

// The files the deck's embedded objects hold (core/opc embeddedObject.ts), read from the package the session holds: a
// PresentationML deck's, or the one a PowerPoint 97–2003 deck was converted to (its ExOleObjStg storages are its
// ppt/embeddings parts). As of the last save or open; a deck without an OPC package (OpenDocument) holds none here.
export const embeddedCapability: EmbeddedCapability = {
	embeddedObjects: async context => {
		const opc = context.session.package.opc

		if (opc === undefined) return []

		const objects = await embeddedObjects(opc, context.slicing)

		if (context.signal.aborted) throw new PresentationError("aborted", "embeddedObjects")

		return objects
	},
	embeddedFile: async (context, part) => {
		const { deck, package: opened } = context.session
		const opc = opened.opc
		// An object an undo put back after a save let it go is read from what is held of it.
		const bytes = opc?.entry(part) === undefined ? releasedMediaBytes(deck, part)?.bytes : await opc.read(part, context.slicing)

		if (bytes === undefined) return null

		const found = await embeddedFile(part, bytes)

		if (context.signal.aborted) throw new PresentationError("aborted", "embeddedFile")

		// A copy of its own: the answer transfers it, and the read may be a view of a part the package keeps.
		return found === undefined ? null : { ...found, bytes: found.bytes.slice() }
	}
}
