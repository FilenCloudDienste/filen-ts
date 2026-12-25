import type { XmlDocument } from "../xml/index"
import { OdtScanError } from "./scan"

// Lists in lists a deletion's record is read to.
const MAX_LEVELS = 128

// The paragraphs a tracked deletion's record holds (text:deletion, ODF Part 3 §5.5.5), in document order. LibreOffice
// records list items a deletion took as a text:list, an empty item last where it ends at the next one's start.
// `whole`: the record holds nothing else (a table).
export function deletedParagraphs(
	document: XmlDocument,
	name: (node: number) => string,
	deletion: number
): { readonly paragraphs: readonly number[]; readonly whole: boolean } {
	const paragraphs: number[] = []
	let whole = true
	const walk = (node: number, level: number): void => {
		if (level > MAX_LEVELS) throw new OdtScanError("Content is nested too deeply")

		for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
			const kind = name(child)

			if (kind === "text:p" || kind === "text:h") paragraphs.push(child)
			else if (kind === "text:list" || (level > 0 && (kind === "text:list-item" || kind === "text:list-header")))
				walk(child, level + 1)
			else if (kind !== "office:change-info") whole = false
		}
	}

	walk(deletion, 0)

	return { paragraphs, whole }
}
