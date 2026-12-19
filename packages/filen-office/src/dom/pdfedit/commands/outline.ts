import { PdfEngineRefusal } from "../context"
import {
	addOutlineItem,
	deleteOutlineItem,
	moveOutlineItem,
	OutlineEditError,
	renameOutlineItem,
	setOutlineItemPage
} from "../pages/outline"
import { checkPage, isIndex, isRecord, isText, type PdfCommandContext, type PdfCommandTable } from "./types"

// Bookmarks (pages/outline.ts): add, rename, point at another page, move and delete. An item is named by its path (its
// index among its parent's items at each level) and the title shown for it, which must still match: an outline read
// before another change is refused rather than applied to the wrong item. Bookmarks change no page's rendering.

// The longest title taken (UTF-16 code units).
export const PDF_OUTLINE_TITLE_MAX = 1000
// The deepest path taken (the viewer flattens no deeper).
const MAX_PATH = 64

export interface PdfOutlineCommands {
	// A new item going to the top of `page` (0-based) among the items of the item at `parent` ([]: the top level),
	// before its item `index` (at the end past the last).
	"outline.add": { readonly parent: readonly number[]; readonly index: number; readonly title: string; readonly page: number }
	// `was`: the item's title as shown.
	"outline.rename": { readonly path: readonly number[]; readonly was: string; readonly title: string }
	"outline.setPage": { readonly path: readonly number[]; readonly was: string; readonly page: number }
	// To the items of the item at `parent` (its path before the move) before its item `index`, counted without the item
	// moved.
	"outline.move": {
		readonly path: readonly number[]
		readonly was: string
		readonly parent: readonly number[]
		readonly index: number
	}
	// The item and everything under it.
	"outline.delete": { readonly path: readonly number[]; readonly was: string }
}

function isPath(value: unknown, empty: boolean): value is readonly number[] {
	return Array.isArray(value) && (empty || value.length > 0) && value.length <= MAX_PATH && value.every(isIndex)
}

// A title the user typed: not blank, bounded.
function isTitle(value: unknown): value is string {
	return isText(value, PDF_OUTLINE_TITLE_MAX) && value.trim().length > 0
}

function isWas(value: unknown): value is string {
	return isText(value, PDF_OUTLINE_TITLE_MAX * 4)
}

// The outline change, its refusal as the engine's; no page redraws.
function run(change: () => void): number[] {
	try {
		change()
	} catch (error) {
		if (error instanceof OutlineEditError) throw new PdfEngineRefusal("badRequest", `outline: ${error.reason}`)

		throw error
	}

	return []
}

function page(context: PdfCommandContext, value: number): number {
	checkPage(context.document, value, "no such page")

	return value
}

export const OUTLINE_COMMANDS: PdfCommandTable<PdfOutlineCommands> = {
	"outline.add": {
		// Bookmarks are what the document's assembly permission covers with its pages (ISO 32000-1 Table 22, bit 11).
		tool: "pages",
		parse: args => {
			if (!isRecord(args)) return null

			const { parent, index, title, page: target } = args

			return isPath(parent, true) && isIndex(index) && isTitle(title) && isIndex(target)
				? { parent, index, title: title.trim(), page: target }
				: null
		},
		run: (context, { parent, index, title, page: target }) =>
			run(() => {
				addOutlineItem(context.document, parent, index, title, page(context, target))
			})
	},
	"outline.rename": {
		tool: "pages",
		parse: args => {
			if (!isRecord(args)) return null

			const { path, was, title } = args

			return isPath(path, false) && isWas(was) && isTitle(title) ? { path, was, title: title.trim() } : null
		},
		run: (context, { path, was, title }) =>
			run(() => {
				renameOutlineItem(context.document, path, was, title)
			})
	},
	"outline.setPage": {
		tool: "pages",
		parse: args => {
			if (!isRecord(args)) return null

			const { path, was, page: target } = args

			return isPath(path, false) && isWas(was) && isIndex(target) ? { path, was, page: target } : null
		},
		run: (context, { path, was, page: target }) =>
			run(() => {
				setOutlineItemPage(context.document, path, was, page(context, target))
			})
	},
	"outline.move": {
		tool: "pages",
		parse: args => {
			if (!isRecord(args)) return null

			const { path, was, parent, index } = args

			return isPath(path, false) && isWas(was) && isPath(parent, true) && isIndex(index) ? { path, was, parent, index } : null
		},
		run: (context, { path, was, parent, index }) =>
			run(() => {
				moveOutlineItem(context.document, path, was, parent, index)
			})
	},
	"outline.delete": {
		tool: "pages",
		parse: args => {
			if (!isRecord(args)) return null

			const { path, was } = args

			return isPath(path, false) && isWas(was) ? { path, was } : null
		},
		run: (context, { path, was }) =>
			run(() => {
				deleteOutlineItem(context.document, path, was)
			})
	}
}
