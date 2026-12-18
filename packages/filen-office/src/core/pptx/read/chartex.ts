import { chartexDrawable } from "../../drawingml/chart/chartex"
import { partKey, type Relationships } from "../../opc/index"
import { type XmlDocument } from "../../xml/index"

// A chartEx relationship (http://schemas.microsoft.com/office/2014/relationships/chartEx, a base relationshipKind
// does not list).
export function isChartEx(type: string): boolean {
	return type.endsWith("/chartEx")
}

// Whether each chartEx part `relationships` relates draws (chartexDrawable), so a slide reads a chartex mc:Choice over
// its Fallback only where the chart renders. Undefined when none is related; a part missing, over `limit` bytes or
// unreadable does not draw. The open and the save's read-back judge alike through this.
export async function chartexDraws(
	relationships: Relationships,
	size: (part: string) => number | undefined,
	xml: (part: string) => Promise<XmlDocument>,
	limit: number
): Promise<((part: string) => boolean) | undefined> {
	let draws: Map<string, boolean> | undefined

	for (const relationship of relationships.all) {
		if (relationship.external || relationship.partName === undefined || !isChartEx(relationship.type)) continue

		const part = `/${relationship.partName}`
		const key = partKey(part)

		if (draws?.has(key) === true) continue

		const bytes = size(part)
		let drawable = false

		if (bytes !== undefined && bytes <= limit) {
			try {
				drawable = chartexDrawable(await xml(part))
			} catch {
				drawable = false
			}
		}

		draws ??= new Map()
		draws.set(key, drawable)
	}

	return draws === undefined ? undefined : part => draws.get(partKey(part)) === true
}
