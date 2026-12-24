import { OdfNs } from "../../odf/namespaces"
import type { XlsxSheetView } from "../../xlsx/model/types"
import { escapeAttribute, Namespaces, parseXml, XmlEditor, type XmlDocument } from "../../xml/index"

// settings.xml written again where the view an edit changed is held (ODF 1.3 Part 3 §3.10, LibreOffice's
// "ooo:view-settings"): the active sheet, and per sheet its frozen or split panes, scroll position, active cell, zoom and grid,
// as settings.ts reads them; whether row and column headers show (the view's HasColumnRowHeaders, one for every
// sheet); and whether it calculates automatically ("ooo:configuration-settings" AutoCalculate).
// Every other byte stays as it was.

export interface SheetViewState {
	readonly name: string
	// The name the source's settings know the sheet by (renamed since), undefined for a new sheet.
	readonly sourceName: string | undefined
	readonly view: XlsxSheetView
	readonly changed: boolean
}

interface Item {
	readonly name: string
	readonly type: string
	readonly value: string
}

// The items a sheet's view comes to (settings.ts view() read backwards): frozen panes (split mode 2), else a split
// window (mode 1, positions in pixels), else none. With no rows frozen or split LibreOffice shows the bottom pane, so
// PositionBottom holds the view's row then, as PositionTop does for readers that take it from there.
function viewItems(view: XlsxSheetView): Item[] {
	const items: Item[] = [
		{ name: "CursorPositionX", type: "int", value: String(view.activeCol) },
		{ name: "CursorPositionY", type: "int", value: String(view.activeRow) },
		{ name: "PositionLeft", type: "int", value: String(view.leftCol) },
		{ name: "PositionTop", type: "int", value: String(view.topRow) },
		{ name: "ZoomValue", type: "int", value: String(view.zoom) },
		{ name: "ShowGrid", type: "boolean", value: view.gridLines ? "true" : "false" }
	]

	const frozen = view.frozen
	const split = frozen === null ? view.split : undefined

	if (split !== undefined) {
		const x = Math.max(0, Math.round(split.x))
		const y = Math.max(0, Math.round(split.y))

		items.push(
			{ name: "HorizontalSplitMode", type: "short", value: x > 0 ? "1" : "0" },
			{ name: "VerticalSplitMode", type: "short", value: y > 0 ? "1" : "0" },
			{ name: "HorizontalSplitPosition", type: "int", value: String(x) },
			{ name: "VerticalSplitPosition", type: "int", value: String(y) },
			{ name: "ActiveSplitRange", type: "short", value: y > 0 ? (x > 0 ? "3" : "2") : x > 0 ? "1" : "2" },
			{ name: "PositionRight", type: "int", value: String(x > 0 ? split.topLeftCol : 0) },
			{ name: "PositionBottom", type: "int", value: String(y > 0 ? split.topLeftRow : view.topRow) }
		)

		return items
	}

	const cols = frozen?.cols ?? 0
	const rows = frozen?.rows ?? 0

	items.push(
		{ name: "HorizontalSplitMode", type: "short", value: cols > 0 ? "2" : "0" },
		{ name: "VerticalSplitMode", type: "short", value: rows > 0 ? "2" : "0" },
		{ name: "HorizontalSplitPosition", type: "int", value: String(cols > 0 ? view.leftCol + cols : 0) },
		{ name: "VerticalSplitPosition", type: "int", value: String(rows > 0 ? view.topRow + rows : 0) },
		// The pane the cursor is in: 3 bottom right, 2 bottom left, 1 top right (LibreOffice's ScSplitPos).
		{ name: "ActiveSplitRange", type: "short", value: rows > 0 ? (cols > 0 ? "3" : "2") : cols > 0 ? "1" : "2" },
		{ name: "PositionRight", type: "int", value: String(cols > 0 ? (frozen?.topLeftCol ?? view.leftCol + cols) : 0) },
		{ name: "PositionBottom", type: "int", value: String(rows > 0 ? (frozen?.topLeftRow ?? view.topRow + rows) : view.topRow) }
	)

	return items
}

function itemMarkup(prefix: string, item: Item): string {
	return `<${prefix}config-item ${prefix}name="${escapeAttribute(item.name)}" ${prefix}type="${item.type}">${escapeAttribute(item.value)}</${prefix}config-item>`
}

function elements(document: XmlDocument, node: number): number[] {
	const out: number[] = []

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) out.push(child)

	return out
}

// The view a package gets when it has none: ooo:view-settings > Views > one entry (LibreOffice's ViewId), the config
// namespace under `prefix`.
function viewEntryMarkup(prefix: string): string {
	return `<${prefix}config-item-map-entry>${itemMarkup(prefix, { name: "ViewId", type: "string", value: "view1" })}</${prefix}config-item-map-entry>`
}

function viewsMarkup(prefix: string): string {
	return `<${prefix}config-item-map-indexed ${prefix}name="Views">${viewEntryMarkup(prefix)}</${prefix}config-item-map-indexed>`
}

function viewSetMarkup(prefix: string): string {
	return `<${prefix}config-item-set ${prefix}name="ooo:view-settings">${viewsMarkup(prefix)}</${prefix}config-item-set>`
}

// settings.xml for a package without one, of the package's own ODF version (content.xml's, else its manifest's), as
// each of its parts must be (Part 2 §4.3). xmlns:ooo declares the prefix of the "ooo:view-settings" name LibreOffice
// looks the views up by.
export function emptySettings(version: string | undefined): string {
	return `<?xml version="1.0" encoding="UTF-8"?><office:document-settings xmlns:office="${OdfNs.office}" xmlns:config="${OdfNs.config}" xmlns:ooo="${OdfNs.ooo}"${version === undefined ? "" : ` office:version="${escapeAttribute(version)}"`}><office:settings>${viewSetMarkup("config:")}</office:settings></office:document-settings>`
}

// settings.xml with the views given, AutoCalculate where `autoCalculate` is given and HasColumnRowHeaders where
// `headings` is; null when nothing in it
// changes. The entries of sheets no longer there are removed: a sheet may have taken such a name since.
// A settings.xml without a view (no office:settings, no ooo:view-settings, no Views or no entry in it) gets
// the levels it lacks, as emptySettings has them, and is kept only when the views given then change something.
export function writeSettings(
	bytes: Uint8Array,
	activeSheet: string,
	activeChanged: boolean,
	sheets: readonly SheetViewState[],
	autoCalculate?: boolean,
	headings?: boolean,
	grown = false
): Uint8Array | null {
	const document = parseXml(bytes)
	const namespaces = new Namespaces(document, { lenient: true })
	const editor = new XmlEditor(document)
	const config = (node: number, local: string): boolean =>
		namespaces.elementUri(node) === OdfNs.config && document.localName(node) === local
	const nameOf = (node: number): string | undefined => {
		for (const { name, value } of document.attributes(node)) if (name.endsWith(":name") || name === "name") return value

		return undefined
	}
	const root = document.documentElement()
	const declared = new Map<string, string>()

	for (const { name, value } of document.attributes(root)) if (name.startsWith("xmlns:")) declared.set(name.slice(6), value)

	const prefix = ((): string => {
		for (const [name, uri] of declared) if (uri === OdfNs.config) return `${name}:`

		let name = "config"

		for (let n = 2; declared.has(name); n++) name = `config${String(n)}`

		return `${name}:`
	})()
	const settings = elements(document, root).find(
		node => namespaces.elementUri(node) === OdfNs.office && document.localName(node) === "settings"
	)
	const viewSet =
		settings === undefined
			? undefined
			: elements(document, settings).find(node => config(node, "config-item-set") && nameOf(node) === "ooo:view-settings")
	const views =
		viewSet === undefined
			? undefined
			: elements(document, viewSet).find(node => config(node, "config-item-map-indexed") && nameOf(node) === "Views")
	const view = views === undefined ? undefined : elements(document, views).find(node => config(node, "config-item-map-entry"))

	if (view === undefined) {
		// A root that is not office:document-settings, or levels that still do not read back once added: not ours to write.
		if (grown || namespaces.elementUri(root) !== OdfNs.office || document.localName(root) !== "document-settings") return null

		if (views !== undefined) editor.append(views, viewEntryMarkup(prefix))
		else if (viewSet !== undefined) editor.append(viewSet, viewsMarkup(prefix))
		else if (settings !== undefined) editor.append(settings, viewSetMarkup(prefix))
		else {
			const office = document.prefix(root) === "" ? "" : `${document.prefix(root)}:`

			editor.append(root, `<${office}settings>${viewSetMarkup(prefix)}</${office}settings>`)
		}

		if (declared.get(prefix.slice(0, -1)) !== OdfNs.config) editor.setAttribute(root, `xmlns:${prefix.slice(0, -1)}`, OdfNs.config)
		if (!declared.has("ooo")) editor.setAttribute(root, "xmlns:ooo", OdfNs.ooo)

		return writeSettings(editor.serialize(), activeSheet, activeChanged, sheets, autoCalculate, headings, true)
	}

	const setItems = (entry: number, items: readonly Item[]): void => {
		const present = new Map<string, number>()

		for (const child of elements(document, entry)) {
			if (!config(child, "config-item")) continue

			const name = nameOf(child)

			if (name !== undefined) present.set(name, child)
		}

		const added: string[] = []

		for (const item of items) {
			const node = present.get(item.name)

			if (node === undefined) added.push(itemMarkup(prefix, item))
			else if (document.textContent(node) !== item.value) editor.setText(node, item.value)
		}

		if (added.length > 0) editor.append(entry, added.join(""))
	}

	if (activeChanged) setItems(view, [{ name: "ActiveTable", type: "string", value: activeSheet }])
	if (headings !== undefined) setItems(view, [{ name: "HasColumnRowHeaders", type: "boolean", value: headings ? "true" : "false" }])

	if (autoCalculate !== undefined && settings !== undefined) {
		const item: Item = { name: "AutoCalculate", type: "boolean", value: autoCalculate ? "true" : "false" }
		const configuration = elements(document, settings).find(
			node => config(node, "config-item-set") && nameOf(node) === "ooo:configuration-settings"
		)

		if (configuration !== undefined) setItems(configuration, [item])
		else
			editor.append(
				settings,
				`<${prefix}config-item-set ${prefix}name="ooo:configuration-settings">${itemMarkup(prefix, item)}</${prefix}config-item-set>`
			)
	}

	const tables = elements(document, view).find(node => config(node, "config-item-map-named") && nameOf(node) === "Tables")
	const listed = tables === undefined ? [] : elements(document, tables)
	const entries = new Map<string, number>()

	for (const entry of listed) {
		const name = nameOf(entry)

		if (name !== undefined) entries.set(name, entry)
	}

	const fresh: string[] = []

	for (const sheet of sheets) {
		const entry = sheet.sourceName === undefined ? undefined : entries.get(sheet.sourceName)

		if (entry !== undefined && sheet.name !== sheet.sourceName) editor.setAttribute(entry, `${prefix}name`, sheet.name)
		if (!sheet.changed) continue

		if (entry !== undefined) setItems(entry, viewItems(sheet.view))
		else
			fresh.push(
				`<${prefix}config-item-map-entry ${prefix}name="${escapeAttribute(sheet.name)}">${viewItems(sheet.view)
					.map(item => itemMarkup(prefix, item))
					.join("")}</${prefix}config-item-map-entry>`
			)
	}

	// Of entries sharing a name the last is the one read.
	const sources = new Set(sheets.map(sheet => sheet.sourceName))
	const orphans = listed.filter(entry => {
		const name = nameOf(entry)

		return name !== undefined && (!sources.has(name) || entries.get(name) !== entry)
	})

	// The map holds at least one entry.
	if (tables !== undefined && orphans.length > 0 && orphans.length === listed.length && fresh.length === 0) editor.remove(tables)
	else for (const orphan of orphans) editor.remove(orphan)

	if (fresh.length > 0) {
		if (tables !== undefined) editor.append(tables, fresh.join(""))
		else
			editor.append(view, `<${prefix}config-item-map-named ${prefix}name="Tables">${fresh.join("")}</${prefix}config-item-map-named>`)
	}

	return editor.changed ? editor.serialize() : null
}

// A view as settings.ts reads it, for telling whether an edit changed it. On an axis not frozen or split there is one
// position, the view's own: a pane's first row or column there says nothing.
export function sameView(a: XlsxSheetView, b: XlsxSheetView): boolean {
	const panes = (rows: number, cols: number, first: { readonly topLeftRow: number; readonly topLeftCol: number }): string =>
		`${rows},${cols},${rows > 0 ? first.topLeftRow : ""},${cols > 0 ? first.topLeftCol : ""}`
	const frozen = (view: XlsxSheetView): string => (view.frozen === null ? "" : panes(view.frozen.rows, view.frozen.cols, view.frozen))
	// Frozen panes win over a split window, as viewItems writes them.
	const split = (view: XlsxSheetView): string =>
		view.split === undefined || view.frozen !== null ? "" : panes(view.split.y, view.split.x, view.split)

	return (
		frozen(a) === frozen(b) &&
		split(a) === split(b) &&
		a.topRow === b.topRow &&
		a.leftCol === b.leftCol &&
		a.activeRow === b.activeRow &&
		a.activeCol === b.activeCol &&
		a.zoom === b.zoom &&
		a.gridLines === b.gridLines &&
		a.headings === b.headings
	)
}
