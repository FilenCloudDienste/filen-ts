import { retypePackage } from "@filen/office/core/templates"
import { uploadConvertedCopy } from "@/features/drive/lib/convertedCopy"
import { type DriveItem } from "@/features/drive/lib/item"
import { loadDriveFileBytes } from "@/features/preview/lib/fileBytes"
import { type ErrorDTO } from "@/lib/sdk/errors"

// New document from template (a .dotx, .dotm or .ott) and Save as template (a .docx, .docm or .odt): the saved file's
// package with its type changed (retypePackage), uploaded beside it under the copy-name rule. The file itself is left
// as it is.

export type DocxTemplateAction = "fromTemplate" | "asTemplate"

const FROM_TEMPLATE: ReadonlySet<string> = new Set(["dotx", "dotm", "ott"])
const AS_TEMPLATE: ReadonlySet<string> = new Set(["docx", "docm", "odt"])

// What the File menu offers for a file of this name; undefined: neither (RTF, a Word 97–2003 file).
export function docxTemplateAction(name: string): DocxTemplateAction | undefined {
	const dot = name.lastIndexOf(".")
	const extension = dot < 0 ? "" : name.slice(dot + 1).toLowerCase()

	return FROM_TEMPLATE.has(extension) ? "fromTemplate" : AS_TEMPLATE.has(extension) ? "asTemplate" : undefined
}

export type DocxTemplateOutcome =
	| { readonly status: "saved"; readonly item: DriveItem; readonly name: string }
	// `dto`: why the upload failed; null: the file is not a package that has a template form (an encrypted one).
	| { readonly status: "error"; readonly dto: ErrorDTO | null }

// The file as saved (its read is not kept in the preview cache), not what an editor holds unsaved.
export async function runDocxTemplateAction(item: DriveItem, action: DocxTemplateAction): Promise<DocxTemplateOutcome> {
	const bytes = await loadDriveFileBytes(item, undefined, { cache: false })
	const retyped = await retypePackage(bytes, action === "fromTemplate" ? "document" : "template")

	if (retyped === undefined) {
		return { status: "error", dto: null }
	}

	// Already of that kind: `bytes` itself, the buffer the open document may still read, which the upload would take.
	return await uploadConvertedCopy(item, retyped.unchanged ? retyped.bytes.slice() : retyped.bytes, retyped.extension)
}
