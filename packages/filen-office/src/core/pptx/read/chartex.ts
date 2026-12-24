import { chartexDrawable } from "../../drawingml/chart/chartex"
import { partKey, ZipError, type Relationships } from "../../opc/index"
import { PresentationError } from "../../presentation/model"
import { XmlError, type XmlDocument } from "../../xml/index"

// A chartEx relationship (http://schemas.microsoft.com/office/2014/relationships/chartEx, a base relationshipKind
// does not list).
export function isChartEx(type: string): boolean {
	return type.endsWith("/chartEx")
}

// Whether each chartEx part `relationships` relates draws (chartexDrawable), so a slide reads a chartex mc:Choice over
// its Fallback only where the chart renders. Undefined when none is related; a part missing, over `limit` bytes or
// damaged does not draw. A read that failed otherwise (of a file a save replaced, too) is thrown: taken for a chart
// that does not draw, it would leave the slide its fallback and the save's read-back, which judges through this too, a
// difference to refuse.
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
			} catch (error) {
				if (!isDamage(error)) throw error
			}
		}

		draws ??= new Map()
		draws.set(key, drawable)
	}

	return draws === undefined ? undefined : part => draws.get(partKey(part)) === true
}

function isDamage(error: unknown): boolean {
	if (error instanceof PresentationError) return error.reason === "tooDeep" || error.reason === "tooLarge"

	return error instanceof XmlError || error instanceof ZipError
}
