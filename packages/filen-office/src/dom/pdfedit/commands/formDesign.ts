import {
	isDesignFieldKind,
	PDF_FIELD_EXPORT_MAX,
	PDF_FIELD_MAX_LENGTH,
	PDF_FIELD_NAME_MAX,
	PDF_FIELD_OPTION_MAX,
	PDF_FIELD_OPTIONS_MAX,
	PDF_FIELD_TOOLTIP_MAX,
	type PdfDesignFieldKind,
	type PdfFieldProperties
} from "../../../core/pdfedit/formDesign"
import type { PdfWidgetOption } from "../../../core/pdfedit/state"
import { PdfEngineRefusal } from "../context"
import { MAX_FIELD_DEPTH } from "../fields"
import { addDetectedFields } from "../formDetect"
import { addFormField, deleteFormField, formFieldNames, moveFormField, PdfFormDesignError, refuseXfa, updateFormField } from "../formDesign"
import { isIndex, isPageList, isRecord, isText, parseRect, requirePage, type PdfCommandContext, type PdfCommandTable } from "./types"

// Preparing a form (formDesign.ts): fields added (drawn, or detected on the pages), their properties changed, moved,
// resized and deleted, each one journal operation. Changing the form's fields is a change to the document a signature
// never allows, so it counts as content; a form with XFA is refused.

// Coordinates a field's rectangle may take (points).
const COORDINATE = 100_000
// A field's smallest side.
const MIN_SIDE = 2
// The longest fully qualified name a group may have: a partial name per level of the field tree, joined by periods.
const GROUP_NAME_MAX = (PDF_FIELD_NAME_MAX + 1) * MAX_FIELD_DEPTH

export type PdfFieldRect = readonly [number, number, number, number]

export interface PdfFormDesignCommands {
	"forms.addField": {
		readonly page: number
		readonly kind: PdfDesignFieldKind
		// Page space (points, origin top left, y down).
		readonly rect: PdfFieldRect
		readonly name: string | null
		// A radio button joins this group (its fully qualified name).
		readonly group: string | null
		readonly tooltip: string
	}
	"forms.updateField": { readonly page: number; readonly widget: number; readonly properties: PdfFieldProperties }
	"forms.moveField": { readonly page: number; readonly widget: number; readonly rect: PdfFieldRect }
	"forms.deleteField": { readonly page: number; readonly widget: number }
	"forms.detectFields": { readonly pages: readonly number[] }
}

function fieldRect(value: unknown): PdfFieldRect | null {
	const rect = parseRect(value, -COORDINATE, COORDINATE)

	return rect !== null && rect[2] - rect[0] >= MIN_SIDE && rect[3] - rect[1] >= MIN_SIDE ? rect : null
}

function optionalText(value: unknown, max: number): string | null | undefined {
	return value === null ? null : isText(value, max) ? value : undefined
}

function parseAdd(args: unknown): PdfFormDesignCommands["forms.addField"] | null {
	if (!isRecord(args) || !isIndex(args["page"]) || !isDesignFieldKind(args["kind"])) return null

	const rect = fieldRect(args["rect"])
	const name = optionalText(args["name"], PDF_FIELD_NAME_MAX)
	const group = optionalText(args["group"], GROUP_NAME_MAX)
	const tooltip = args["tooltip"]

	if (rect === null || name === undefined || group === undefined || !isText(tooltip, PDF_FIELD_TOOLTIP_MAX)) return null

	return { page: args["page"], kind: args["kind"], rect, name, group, tooltip }
}

function parseOptions(value: unknown): PdfWidgetOption[] | null {
	if (!Array.isArray(value) || value.length > PDF_FIELD_OPTIONS_MAX) return null

	const options: PdfWidgetOption[] = []

	for (const item of value as unknown[]) {
		if (!isRecord(item) || !isText(item["value"], PDF_FIELD_OPTION_MAX) || !isText(item["label"], PDF_FIELD_OPTION_MAX)) return null

		options.push({ value: item["value"], label: item["label"] })
	}

	return options
}

const FLAGS = ["required", "readOnly", "multiline", "editable", "multiSelect"] as const
const KEYS: ReadonlySet<string> = new Set([...FLAGS, "name", "tooltip", "maxLength", "options", "exportValue"])

export function parseFieldProperties(value: unknown): PdfFieldProperties | null {
	if (!isRecord(value) || Object.keys(value).some(key => !KEYS.has(key))) return null

	const properties: { -readonly [K in keyof PdfFieldProperties]: PdfFieldProperties[K] } = {}
	const { name, tooltip, maxLength, options, exportValue } = value

	for (const flag of FLAGS) {
		const flagValue = value[flag]

		if (flagValue === undefined) continue
		if (typeof flagValue !== "boolean") return null

		properties[flag] = flagValue
	}

	if (name !== undefined) {
		if (!isText(name, PDF_FIELD_NAME_MAX)) return null

		properties.name = name
	}

	if (tooltip !== undefined) {
		if (!isText(tooltip, PDF_FIELD_TOOLTIP_MAX)) return null

		properties.tooltip = tooltip
	}

	if (maxLength !== undefined) {
		if (!isIndex(maxLength) || maxLength > PDF_FIELD_MAX_LENGTH) return null

		properties.maxLength = maxLength
	}

	if (options !== undefined) {
		const parsed = parseOptions(options)

		if (parsed === null) return null

		properties.options = parsed
	}

	if (exportValue !== undefined) {
		if (!isText(exportValue, PDF_FIELD_EXPORT_MAX)) return null

		properties.exportValue = exportValue
	}

	return properties
}

function parseWidget(args: unknown): { readonly page: number; readonly widget: number } | null {
	return isRecord(args) && isIndex(args["page"]) && isIndex(args["widget"]) ? { page: args["page"], widget: args["widget"] } : null
}

function parseUpdate(args: unknown): PdfFormDesignCommands["forms.updateField"] | null {
	const target = parseWidget(args)
	const properties = isRecord(args) ? parseFieldProperties(args["properties"]) : null

	return target === null || properties === null ? null : { ...target, properties }
}

function parseMove(args: unknown): PdfFormDesignCommands["forms.moveField"] | null {
	const target = parseWidget(args)
	const rect = isRecord(args) ? fieldRect(args["rect"]) : null

	return target === null || rect === null ? null : { ...target, rect }
}

function parseDetect(args: unknown): PdfFormDesignCommands["forms.detectFields"] | null {
	if (!isRecord(args) || !isPageList(args["pages"])) return null

	return { pages: [...new Set(args["pages"])].sort((a, b) => a - b) }
}

// Runs a change, its refusals answered as the engine's.
function refused<T>(run: () => T): T {
	try {
		return run()
	} catch (error) {
		if (error instanceof PdfFormDesignError)
			throw new PdfEngineRefusal(error.reason === "xfa" ? "notAllowed" : "badRequest", `forms.${error.reason}`)

		throw error
	}
}

function detect(context: PdfCommandContext, pages: readonly number[]): number[] {
	for (const page of pages) requirePage(context, page)

	refuseXfa(context.document)

	const taken = formFieldNames(context.document)
	const changed: number[] = []

	for (const index of pages) {
		// Loaded and closed one at a time: a long document's pages are never all open at once.
		const page = context.document.loadPage(index)

		try {
			if (addDetectedFields(context.mupdf, context.document, page, taken) > 0) changed.push(index)
		} finally {
			page.destroy()
		}
	}

	return changed
}

export const FORM_DESIGN_COMMANDS: PdfCommandTable<PdfFormDesignCommands> = {
	"forms.addField": {
		tool: "content",
		changesForm: true,
		parse: parseAdd,
		run: (context, args) => {
			requirePage(context, args.page)

			const id = refused(() =>
				addFormField(context.document, context.page(args.page), {
					kind: args.kind,
					rect: args.rect,
					name: args.name,
					group: args.group,
					tooltip: args.tooltip
				})
			)

			return { pages: [args.page], created: { page: args.page, id } }
		}
	},
	"forms.updateField": {
		tool: "content",
		changesForm: true,
		target: "widget",
		parse: parseUpdate,
		run: (context, args) => {
			requirePage(context, args.page)

			return refused(() =>
				updateFormField(context.document, context.page(args.page), args.page, args.widget, args.properties, pageObject =>
					context.pageOf(pageObject)
				)
			).sort((a, b) => a - b)
		}
	},
	"forms.moveField": {
		tool: "content",
		target: "widget",
		parse: parseMove,
		run: (context, args) => {
			requirePage(context, args.page)
			refused(() => {
				moveFormField(context.document, context.page(args.page), args.widget, args.rect)
			})

			return [args.page]
		}
	},
	"forms.deleteField": {
		tool: "content",
		changesForm: true,
		target: "widget",
		parse: parseWidget,
		run: (context, args) => {
			requirePage(context, args.page)
			refused(() => {
				deleteFormField(context.document, context.page(args.page), args.widget)
			})

			return [args.page]
		}
	},
	"forms.detectFields": {
		tool: "content",
		changesForm: true,
		parse: parseDetect,
		run: (context, args) => refused(() => detect(context, args.pages))
	}
}
