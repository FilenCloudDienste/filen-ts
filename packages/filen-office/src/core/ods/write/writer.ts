import type { InflateHook } from "../../opc/zipReader"
import type { ByteSource } from "../../opc/io"
import type { OdfSealing } from "../../odf/crypto"
import { isSealedOdfPackage } from "../../odf/encryption"
import { nativeDeflate } from "../../docx/write/zip"
import type { SheetViewOnlyReason } from "../../sheet/protocol"
import type { XlsxFormatWriter } from "../../xlsx/edit/document"
import type { XlsxWorkbookModel } from "../../xlsx/model/types"
import { odsSource, type OdsSource } from "../source"
import { ContentRefused, missingDeclarations } from "./content"
import { saveOds } from "./save"
import { odsCopied, odsEditBegins, odsEditRefusal } from "./check"
import { misbound, reboundBelowRoot } from "../read/scan"

// Why an OpenDocument workbook can never be saved here, known at open: content past what is materialised (a repeat
// beyond the caps), tables inside cells, or a namespace the writer names by its conventional prefix bound otherwise
// (under another prefix, as the default namespace, or that prefix to another namespace; at the root or below it):
// the writer would pass its elements by unseen.
export function viewOnly(source: OdsSource | undefined): SheetViewOnlyReason | null {
	if (source === undefined) return "legacyFormat"
	if (source.tables.some(table => table.truncated)) return "tooLarge"
	if (source.subTables) return "lossy"
	if (reboundBelowRoot(source.prefixes)) return "lossy"

	for (const [prefix, uri] of source.prefixes) if (misbound(prefix, uri)) return "lossy"

	try {
		missingDeclarations(source.prefixes)
	} catch (error) {
		if (error instanceof ContentRefused) return "lossy"

		throw error
	}

	return null
}

// A workbook opened through its password: its saves sealed again under it, an unedited one the file as read.
export interface OdsSealed {
	readonly sealing: OdfSealing
	// The file as it was read, sealed.
	readonly source: ByteSource
}

type WriterSave = Awaited<ReturnType<XlsxFormatWriter["save"]>>

async function sealedSave(saved: WriterSave, sealed: OdsSealed): Promise<WriterSave> {
	if (!saved.ok) return saved

	const deflate = nativeDeflate()

	try {
		const bytes = await sealed.sealing.seal(saved.bytes, deflate === undefined ? {} : { deflate })

		if (!(await isSealedOdfPackage(bytes))) return { ok: false, message: "The sealed save is not an encrypted package" }

		return { ok: true, bytes, changedParts: saved.changedParts }
	} catch (error) {
		return { ok: false, message: error instanceof Error ? error.message : String(error) }
	} finally {
		saved.bytes.fill(0)
	}
}

export function odsWriter(workbook: XlsxWorkbookModel, inflate: InflateHook | undefined, sealed?: OdsSealed): XlsxFormatWriter {
	return {
		viewOnly: viewOnly(odsSource(workbook)),
		begin: (document, command) => {
			document.workbook.changes.beginJournal?.()
			odsEditBegins(document, command)
		},
		copied: odsCopied,
		refused: document => document.workbook.changes.forgetJournal?.(),
		check: (document, touched, command) => odsEditRefusal(document, touched, command),
		save: async (document, options) => {
			// Unedited: the sealed file as read (a copy, the source kept), not a fresh seal under a new salt.
			if (sealed !== undefined && options.untouched)
				return { ok: true, bytes: (await sealed.source.read(0, sealed.source.size)).slice(), changedParts: [] }

			const saved = await saveOds(document, {
				untouched: options.untouched,
				...(options.slicing !== undefined && { slicing: options.slicing }),
				...(options.signal !== undefined && { signal: options.signal }),
				...(inflate !== undefined && { inflate })
			})

			return sealed === undefined ? saved : sealedSave(saved, sealed)
		}
	}
}
