import type { ByteSource } from "../opc/io"
import type { InflateHook } from "../opc/zipReader"
import { sheetOpenFailure, XlsxReadError } from "../xlsx/read/index"
import { workbookReadLimits } from "../xlsx/read/limits"
import { cellStylesFeature } from "../xlsx/edit/cellStyles"
import { XlsxDocument } from "../xlsx/edit/document"
import { XLSX_FEATURES, type XlsxSessionOpen } from "../sheet/commands"
import type { SheetEncryption, SheetEncryptionRefusal, SheetEvent, SheetSessionOptions } from "../sheet/protocol"
import { sheetRegistry, type SheetFeature } from "../sheet/registry"
import { RenderStyleTable, SheetSession, sessionFeature } from "../sheet/session"
import { openOds } from "./open"
import { odsWriter } from "./write/writer"

// An OpenDocument spreadsheet as a session of the xlsx document: every sheet read at open (content.xml is one
// stream), editable and saved through odsWriter. A password-encrypted package opens through `password` and its saves
// are sealed again under it; without one (or with a wrong one) it answers "password". An encryption no password
// opens is refused.
export type OdsSessionOpen =
	| XlsxSessionOpen
	| { readonly kind: "refused"; readonly reason: SheetEncryptionRefusal }
	| { readonly kind: "password"; readonly wrong: boolean }

// Named cell styles are neither read from nor written to an OpenDocument file (only its default style is), so the
// commands that apply and define them are not offered: what they made would be lost on save.
const ODS_FEATURES = XLSX_FEATURES.filter(feature => feature !== cellStylesFeature)

export async function openOdsSession(
	source: ByteSource,
	options: SheetSessionOptions,
	onEvent: (event: SheetEvent) => void,
	features: readonly SheetFeature<XlsxDocument>[] = [],
	inflate?: InflateHook,
	password?: string
): Promise<OdsSessionOpen> {
	const opened = await openOds(source, {
		...(options.maxCells !== undefined && { readLimits: workbookReadLimits(options.maxCells) }),
		...(options.slicing !== undefined && { slicing: options.slicing }),
		...(options.signal !== undefined && { signal: options.signal }),
		...(inflate !== undefined && { inflate }),
		...(password !== undefined && { password })
	})

	if (!opened.ok) {
		switch (opened.reason) {
			case "aborted":
				return { kind: "aborted" }
			case "encrypted":
				return { kind: "refused", reason: "unsupported" }
			case "damagedEncryption":
				return { kind: "refused", reason: "damaged" }
			case "password":
			case "wrongPassword":
				return { kind: "password", wrong: opened.reason === "wrongPassword" }
			default:
				return { kind: "failed", reason: sheetOpenFailure(opened.reason), message: opened.message }
		}
	}

	const unlocked = opened.encryption
	// What the session reports (the integrity); odsWriter seals the saves with the same sealing.
	const encryption: SheetEncryption | undefined =
		unlocked === undefined
			? undefined
			: {
					sealer: { released: false, seal: zip => unlocked.sealing.seal(zip) },
					integrity: unlocked.integrity,
					sealed: source,
					release: () => undefined
				}
	const styles = new RenderStyleTable()
	const document = new XlsxDocument(opened.workbook, styles, {
		kind: options.kind,
		...(options.settings !== undefined && { settings: options.settings }),
		...(encryption !== undefined && { encryption }),
		...(options.editSigned !== undefined && { editSigned: options.editSigned }),
		...(opened.macroPackage !== undefined && { macroPackage: opened.macroPackage }),
		writer: odsWriter(opened.workbook, inflate, unlocked === undefined ? undefined : { sealing: unlocked.sealing, source })
	})
	const session = new SheetSession(
		document,
		styles,
		{ features: own => sheetRegistry([...ODS_FEATURES, ...features, sessionFeature(own)]) },
		options,
		onEvent
	)

	try {
		const info = await session.start(options.signal)

		return { kind: "opened", session, info }
	} catch (error) {
		session.close()

		if (error instanceof XlsxReadError) {
			if (error.code === "aborted") return { kind: "aborted" }

			return { kind: "failed", reason: error.code === "tooLarge" ? "tooLarge" : "malformed", message: error.message }
		}

		throw error
	}
}
