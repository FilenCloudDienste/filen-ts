import type { PlaceholderType } from "../model"

// PowerPoint's placeholder names (the Selection Pane lists them so), in the file's own language like every name it writes.
export const PLACEHOLDER_NAMES: Readonly<Partial<Record<PlaceholderType, string>>> = {
	title: "Title",
	ctrTitle: "Title",
	subTitle: "Subtitle",
	body: "Text Placeholder",
	obj: "Content Placeholder",
	pic: "Picture Placeholder",
	chart: "Chart Placeholder",
	tbl: "Table Placeholder",
	dgm: "SmartArt Placeholder",
	media: "Media Placeholder",
	clipArt: "Clip Art Placeholder",
	dt: "Date Placeholder",
	ftr: "Footer Placeholder",
	sldNum: "Slide Number Placeholder"
}

export const TITLE_TYPES: ReadonlySet<PlaceholderType> = new Set(["title", "ctrTitle"])

// A layout's footer placeholders in order, with the indices PowerPoint gives them.
export const LAYOUT_FOOTERS: readonly { readonly type: PlaceholderType; readonly idx: number }[] = [
	{ type: "dt", idx: 10 },
	{ type: "ftr", idx: 11 },
	{ type: "sldNum", idx: 12 }
]

export const FOOTER_TYPES: ReadonlySet<PlaceholderType> = new Set(LAYOUT_FOOTERS.map(footer => footer.type))

// The types a layout's Title and Footers commands make.
export const LAYOUT_TOGGLED_TYPES: readonly PlaceholderType[] = ["title", ...FOOTER_TYPES]

// The highest index PowerPoint gives a layout's footers; a placeholder inserted later takes one past every index in use.
export const LAST_FOOTER_IDX = Math.max(...LAYOUT_FOOTERS.map(footer => footer.idx))
