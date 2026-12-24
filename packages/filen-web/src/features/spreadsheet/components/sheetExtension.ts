import { Fragment, isValidElement, type ReactNode } from "react"
import type { SheetGridExtension, SheetShortcut } from "@filen/office/react/sheet"
import type { CfMenuAction } from "@/features/spreadsheet/data/cf.logic"
import type { WhatIfAction } from "@/features/spreadsheet/data/whatIf.logic"
import type { SheetPageLayoutCommands } from "@/features/spreadsheet/print/useSheetPrint"

// What a feature adds to the sheet view, from a hook of its own that SheetBody calls: the grid's paint layers,
// decorators and pointer hook, overlays over the cells, items in the grid's menu and the shortcuts it handles. Every
// part is optional; SheetBody composes them in a fixed order.
export interface SheetBodyExtension {
	// Unique among the view's extensions (the menu group's key).
	readonly id: string
	readonly grid?: SheetGridExtension
	// Rendered over the cells (SheetGrid's children): placed with SheetGridHandle.cellRect, re-placed on onFrame.
	readonly overlay?: ReactNode
	// A group of the grid's context menu, after the structure and merge items.
	readonly menuItems?: ReactNode
	// Rendered beside the grid (dialogs, sheets): outside the context menu's trigger.
	readonly dialogs?: ReactNode
	// A keyboard shortcut (react/sheet/keys.ts) before SheetBody's own handling: true takes it.
	readonly shortcut?: (shortcut: SheetShortcut) => boolean
	// What the ribbon runs of the feature (absent: not offered now).
	readonly ribbon?: SheetRibbonCommands
	// Holds typed text not in the workbook yet.
	readonly unsent?: boolean
	// Writes what of it a save takes along; resolves once the workbook has it or refused it, with whether text is left
	// unsent.
	readonly settle?: () => Promise<boolean>
	// Brings the text left unsent into view and gives it the keyboard, when it is on no sheet or cell on screen.
	readonly showUnsent?: () => void
}

// The features' commands the ribbon offers, each present only while it can run: the active cell's comment and note,
// the Series dialog, data validation, the data tools, conditional formatting, the selected object's tools.
export interface SheetRibbonCommands {
	readonly newComment?: () => void
	readonly note?: {
		// The active cell holds one: Edit note, Show or hide, Delete; else New note.
		readonly exists: boolean
		readonly shown: boolean
		readonly toggle: () => void
		readonly remove: () => void
	}
	readonly fillSeries?: () => void
	readonly customLists?: () => void
	readonly dataValidation?: () => void
	// Data ▸ Data validation ▸ Circle invalid data, and Clear validation circles while they are drawn.
	readonly validationCircles?: { readonly circle: () => void; readonly clear: (() => void) | undefined }
	readonly removeDuplicates?: () => void
	readonly textToColumns?: () => void
	readonly flashFill?: () => void
	// Data ▸ Subtotal, Consolidate and Advanced filter: a workbook's.
	readonly subtotal?: () => void
	readonly consolidate?: () => void
	readonly advancedFilter?: () => void
	readonly formatAsTable?: () => void
	// Data ▸ Edit Links.
	readonly editLinks?: () => void
	// Data ▸ What-If Analysis (a workbook's); `scenarios`: the Scenario Manager is offered; `dataTable`: Data Table is
	// offered (a format that keeps it).
	readonly whatIf?: { readonly run: (action: WhatIfAction) => void; readonly scenarios: boolean; readonly dataTable: boolean }
	readonly conditionalFormat?: (action: CfMenuAction) => void
	readonly object?: {
		readonly chart: boolean
		readonly altText: (() => void) | undefined
		readonly remove: (() => void) | undefined
	}
	readonly editChart?: () => void
	// The Page Layout tab: a workbook whose page setup is written here.
	readonly pageLayout?: SheetPageLayoutCommands
	// Formulas ▸ Function Library and Formula Auditing: each present while it can run.
	readonly formulaTools?: {
		readonly insertFunction: (() => void) | undefined
		readonly tracePrecedents: (() => void) | undefined
		readonly traceDependents: (() => void) | undefined
		readonly removeArrows: (() => void) | undefined
		readonly errorChecking: (() => void) | undefined
		readonly arrowsShown: boolean
	}
	// Review ▸ Proofing ▸ Spelling.
	readonly spelling?: () => void
	// View ▸ Page Break Preview: the pages' edges drawn on the grid (a workbook's).
	readonly pageBreakPreview?: { readonly shown: boolean; readonly toggle: () => void }
}

// Every feature's ribbon commands, as one.
export function ribbonCommands(extensions: readonly SheetBodyExtension[]): SheetRibbonCommands {
	return extensions.reduce<SheetRibbonCommands>(
		(all, extension) => (extension.ribbon === undefined ? all : { ...all, ...extension.ribbon }),
		{}
	)
}

export function gridExtensions(extensions: readonly SheetBodyExtension[]): SheetGridExtension[] {
	const grid: SheetGridExtension[] = []

	for (const extension of extensions) if (extension.grid !== undefined) grid.push(extension.grid)

	return grid
}

// Whether a menu group renders anything: one built of conditional parts (null, false, fragments of them) can come
// out empty, and an empty group gets no separator.
export function rendersItems(node: ReactNode): boolean {
	if (node === null || node === undefined || typeof node === "boolean" || node === "") return false
	if (Array.isArray(node)) return node.some(rendersItems)
	if (isValidElement<{ children?: ReactNode }>(node) && node.type === Fragment) return rendersItems(node.props.children)

	return true
}

export function menuGroups(extensions: readonly SheetBodyExtension[]): { readonly id: string; readonly node: ReactNode }[] {
	const groups: { id: string; node: ReactNode }[] = []

	for (const extension of extensions) if (rendersItems(extension.menuItems)) groups.push({ id: extension.id, node: extension.menuItems })

	return groups
}

// The first extension that takes `shortcut`.
export function extensionShortcut(extensions: readonly SheetBodyExtension[], shortcut: SheetShortcut): boolean {
	return extensions.some(extension => extension.shortcut?.(shortcut) === true)
}
