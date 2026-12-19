// A document's optional content groups (ISO 32000-1 §8.11, "layers"): read from pdf.js's OptionalContentConfig as
// the rows a layers list shows, in the /Order the document gives (nested arrays one level deeper, a string first in a
// nested array its label). Toggling sets a group's visibility on the config the pages render with.

// The part of pdf.js's OptionalContentConfig the viewer uses.
export interface PdfOptionalContentConfig {
	getOrder(): unknown
	getGroup(id: string): unknown
	setVisibility(id: string, visible?: boolean, preserveRB?: boolean): void
}

export interface PdfLayer {
	// The group's id; null for a label row (a nested /Order array's name), which toggles nothing.
	readonly id: string | null
	readonly name: string
	readonly depth: number
	readonly visible: boolean
}

// A hostile /Order (deep or huge) is cut off: the rows past these are not listed.
export const PDF_LAYERS_LIMIT = 2000
export const PDF_LAYERS_MAX_DEPTH = 16

// The config pdf.js gave, or null for anything else (an engine without optional content).
export function asOptionalContentConfig(value: unknown): PdfOptionalContentConfig | null {
	if (typeof value !== "object" || value === null) return null

	const getOrder: unknown = Reflect.get(value, "getOrder")
	const getGroup: unknown = Reflect.get(value, "getGroup")
	const setVisibility: unknown = Reflect.get(value, "setVisibility")

	return typeof getOrder === "function" && typeof getGroup === "function" && typeof setVisibility === "function"
		? (value as PdfOptionalContentConfig)
		: null
}

function groupOf(config: PdfOptionalContentConfig, id: string): { readonly name: string; readonly visible: boolean } | null {
	const group: unknown = config.getGroup(id)

	if (typeof group !== "object" || group === null) return null

	const name: unknown = Reflect.get(group, "name")
	const visible: unknown = Reflect.get(group, "visible")

	return { name: typeof name === "string" ? name : "", visible: visible !== false }
}

export function pdfLayers(config: PdfOptionalContentConfig): PdfLayer[] {
	const rows: PdfLayer[] = []
	const order: unknown = config.getOrder()

	const walk = (entries: readonly unknown[], depth: number): void => {
		for (const entry of entries) {
			if (rows.length >= PDF_LAYERS_LIMIT) return

			if (typeof entry === "string") {
				const group = groupOf(config, entry)

				if (group !== null) rows.push({ id: entry, name: group.name, depth, visible: group.visible })

				continue
			}

			if (typeof entry !== "object" || entry === null) continue

			const name: unknown = Reflect.get(entry, "name")
			const nested: unknown = Reflect.get(entry, "order")

			if (typeof name === "string" && name.length > 0) rows.push({ id: null, name, depth, visible: true })

			if (Array.isArray(nested) && depth + 1 < PDF_LAYERS_MAX_DEPTH) walk(nested as readonly unknown[], depth + 1)
		}
	}

	if (Array.isArray(order)) walk(order as readonly unknown[], 0)

	return rows
}
