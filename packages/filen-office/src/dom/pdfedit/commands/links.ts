import type { PdfLinkDestination, PdfRect } from "../../../core/pdfedit/annotations"
import { addLink, deleteLink, PDF_LINK_URI_MAX, PdfAnnotationError, setLink, withPageScope } from "../annotations/index"
import { PdfEngineRefusal } from "../context"
import { PDF_OUTLINE_TITLE_MAX } from "./outline"
import { isIndex, isRecord, isText, parseRect, type PdfCommandContext, type PdfCommandTable } from "./types"

// Link annotations (annotations/links.ts): made over a rect of a page, moved or pointed elsewhere, and removed. A link
// goes to a URL the shared link policy allows, the top of a page, or where a bookmark goes. Geometry is MuPDF page
// space. Locked links are refused ("notAllowed"); a missing one, a refused URL or a bookmark no longer there is a
// "badRequest".

// The deepest bookmark path taken.
const MAX_PATH = 64

export interface PdfLinkCommands {
	"links.add": { readonly page: number; readonly rect: PdfRect; readonly destination: PdfLinkDestination }
	// At least one of `rect` and `destination`.
	"links.set": { readonly page: number; readonly id: number; readonly rect?: PdfRect; readonly destination?: PdfLinkDestination }
	"links.delete": { readonly page: number; readonly id: number }
}

function parseDestination(value: unknown): PdfLinkDestination | null {
	if (!isRecord(value)) return null

	switch (value["kind"]) {
		case "uri":
			return isText(value["uri"], PDF_LINK_URI_MAX) && value["uri"].trim() !== "" ? { kind: "uri", uri: value["uri"] } : null
		case "page":
			return isIndex(value["page"]) ? { kind: "page", page: value["page"] } : null
		case "bookmark": {
			const path = value["path"]
			const was = value["was"]

			return Array.isArray(path) &&
				path.length > 0 &&
				path.length <= MAX_PATH &&
				path.every(isIndex) &&
				isText(was, PDF_OUTLINE_TITLE_MAX * 4)
				? { kind: "bookmark", path: [...path], was }
				: null
		}
		default:
			return null
	}
}

function target(args: unknown): { readonly page: number; readonly id: number } | null {
	return isRecord(args) && isIndex(args["page"]) && isIndex(args["id"]) ? { page: args["page"], id: args["id"] } : null
}

// Runs a link change with its pages closed afterwards, its errors as the editor's refusals.
function guarded<T>(context: PdfCommandContext, run: () => T): T {
	try {
		return withPageScope(context.document, run)
	} catch (error) {
		if (error instanceof PdfAnnotationError) {
			throw new PdfEngineRefusal(error.reason === "locked" ? "notAllowed" : "badRequest", error.message)
		}

		throw error
	}
}

export const LINK_COMMANDS: PdfCommandTable<PdfLinkCommands> = {
	"links.add": {
		tool: "annotate",
		parse: args => {
			if (!isRecord(args) || !isIndex(args["page"])) return null

			const rect = parseRect(args["rect"])
			const destination = parseDestination(args["destination"])

			return rect === null || destination === null ? null : { page: args["page"], rect, destination }
		},
		run: (context, args) =>
			guarded(context, () => {
				const created = addLink(context.document, args)

				return { pages: created.pages, created: created.ref }
			})
	},
	"links.set": {
		tool: "annotate",
		target: "id",
		parse: args => {
			const ref = target(args)

			if (ref === null || !isRecord(args)) return null

			const rect = args["rect"] === undefined ? undefined : parseRect(args["rect"])
			const destination = args["destination"] === undefined ? undefined : parseDestination(args["destination"])

			if (rect === null || destination === null || (rect === undefined && destination === undefined)) return null

			return { ...ref, ...(rect === undefined ? {} : { rect }), ...(destination === undefined ? {} : { destination }) }
		},
		run: (context, args) =>
			guarded(context, () =>
				setLink(context.document, args, {
					...(args.rect === undefined ? {} : { rect: args.rect }),
					...(args.destination === undefined ? {} : { destination: args.destination })
				})
			)
	},
	"links.delete": {
		tool: "annotate",
		target: "id",
		parse: target,
		run: (context, args) => guarded(context, () => deleteLink(context.document, args))
	}
}
