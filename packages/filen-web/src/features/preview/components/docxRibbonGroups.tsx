import type { ReactNode } from "react"
import type { TFunction } from "i18next"
import {
	AlignCenterIcon,
	ArrowDownToLineIcon,
	ArrowDownUpIcon,
	BetweenHorizontalEndIcon,
	BookAIcon,
	BookmarkIcon,
	BracesIcon,
	CalendarIcon,
	CaptionsIcon,
	CircleCheckIcon,
	ChevronLeftIcon,
	ChevronRightIcon,
	EyeIcon,
	FileDiffIcon,
	GitCompareArrowsIcon,
	ImageIcon,
	ImagesIcon,
	Link2Icon,
	LibraryIcon,
	LinkIcon,
	ListTreeIcon,
	LockIcon,
	MailIcon,
	MessageSquarePlusIcon,
	MessagesSquareIcon,
	MinusIcon,
	OmegaIcon,
	PaletteIcon,
	PanelBottomIcon,
	PanelTopIcon,
	QuoteIcon,
	RefreshCwIcon,
	SeparatorHorizontalIcon,
	Settings2Icon,
	SlidersHorizontalIcon,
	SigmaIcon,
	SuperscriptIcon,
	TableCellsMergeIcon,
	TableIcon,
	TableOfContentsIcon,
	TagIcon,
	TypeIcon,
	UsersIcon
} from "lucide-react"
import type { DocxEditorCommandType } from "@filen/office/core/docx/edit"
import type { DocxMarkupMode } from "@filen/office/dom/docx"
import type { DocxToolbarCommand, DocxToolbarSlotProps } from "@/features/preview/components/docxEditor.logic"
import {
	ChartMenu,
	ConvertNotesMenu,
	FormControlMenu,
	PageNumbersMenu,
	PicturesMenu,
	ShapesMenu,
	SmartArtMenu,
	TableMenu,
	WordArtButton
} from "@/features/preview/components/docxInsertMenu"
import { slotCommand } from "@/features/preview/components/docxRibbon.logic"
import { DocxCommandButton } from "@/features/preview/components/docxRibbonControls"
import { DecideMenu, MarkupMenu, NewCommentButton, StepButton, TrackChangesButton } from "@/features/preview/components/docxReviewMenu"
import type { ReviewView } from "@/features/preview/components/docxReview.logic"
import { DocxProtectButtons, type DocxProtectRequest, type DocxProtectionControls } from "@/features/preview/components/docxRestrictEditing"
import {
	TableAlignment,
	TableCellSize,
	TableDesign,
	TableData,
	TableMerge,
	TableRowsColumns,
	type DocxTableTabProps
} from "@/features/preview/components/docxTableMenu"
import type { RibbonGroup } from "@/features/office/components/ribbon/officeRibbon"

// The Word ribbon's Insert, References, Review and Table tabs as groups (officeRibbon.tsx fits them): each group once
// a command of it is labelled, its controls from the tab's own files. Widths are what the controls take, as
// ribbonFit estimates them.

function has(commands: readonly DocxToolbarCommand[], ...types: DocxEditorCommandType[]): boolean {
	return types.some(type => slotCommand(commands, type) !== undefined)
}

function commandButton(props: DocxToolbarSlotProps, type: DocxEditorCommandType, icon: ReactNode, input: boolean, text: boolean) {
	return (
		<DocxCommandButton
			key={type}
			{...props}
			type={type}
			icon={icon}
			input={input}
			text={text}
		/>
	)
}

// `comments` the Review tab's commands (a new comment is offered on both).
export function docxInsertGroups(
	props: DocxToolbarSlotProps,
	comments: readonly DocxToolbarCommand[],
	t: TFunction<"preview">
): RibbonGroup[] {
	const groups: RibbonGroup[] = []
	const button = (type: DocxEditorCommandType, icon: ReactNode, input: boolean, text: boolean) =>
		commandButton(props, type, icon, input, text)

	if (has(props.commands, "insert.pageBreak")) {
		groups.push({
			id: "pages",
			label: t("previewDocxRibbonPages"),
			icon: SeparatorHorizontalIcon,
			width: 110,
			priority: 1,
			single: true,
			content: button("insert.pageBreak", <SeparatorHorizontalIcon />, false, true)
		})
	}

	if (has(props.commands, "table.insert")) {
		groups.push({
			id: "tables",
			label: t("previewDocxRibbonTables"),
			icon: TableIcon,
			width: 82,
			priority: 6,
			single: true,
			content: <TableMenu {...props} />
		})
	}

	if (has(props.commands, "image.insert", "shape.insert", "chart.insert", "smartArt.insert")) {
		groups.push({
			id: "illustrations",
			label: t("previewOfficeRibbonIllustrations"),
			icon: ImageIcon,
			width: 340,
			priority: 6,
			content: (
				<>
					<PicturesMenu {...props} />
					<ShapesMenu {...props} />
					<SmartArtMenu {...props} />
					<ChartMenu {...props} />
				</>
			)
		})
	}

	if (has(props.commands, "link.set", "bookmark.add")) {
		groups.push({
			id: "links",
			label: t("previewOfficeRibbonLinks"),
			icon: LinkIcon,
			width: 150,
			priority: 5,
			content: (
				<>
					{button("link.set", <LinkIcon />, true, true)}
					{button("bookmark.add", <BookmarkIcon />, true, true)}
				</>
			)
		})
	}

	if (has(comments, "comment.add")) {
		groups.push({
			id: "comments",
			label: t("previewOfficeRibbonComments"),
			icon: MessageSquarePlusIcon,
			width: 120,
			priority: 4,
			single: true,
			content: (
				<NewCommentButton
					{...props}
					commands={comments}
				/>
			)
		})
	}

	if (has(props.commands, "header.edit", "footer.edit", "insert.pageNumber", "insert.pageCount")) {
		groups.push({
			id: "headerFooter",
			label: t("previewDocxRibbonHeaderFooter"),
			icon: PanelTopIcon,
			width: 190,
			priority: 3,
			content: (
				<>
					{button("header.edit", <PanelTopIcon />, false, true)}
					{button("footer.edit", <PanelBottomIcon />, false, true)}
					<PageNumbersMenu {...props} />
				</>
			)
		})
	}

	if (has(props.commands, "textBox.insert", "insert.date", "insert.field", "control.insert")) {
		groups.push({
			id: "text",
			label: t("previewDocxRibbonText"),
			icon: BracesIcon,
			width: 170,
			priority: 2,
			content: (
				<>
					{button("textBox.insert", <TypeIcon />, true, false)}
					<WordArtButton {...props} />
					{button("insert.date", <CalendarIcon />, true, false)}
					{button("insert.field", <BracesIcon />, true, false)}
					<FormControlMenu {...props} />
				</>
			)
		})
	}

	if (has(props.commands, "equation.insert", "insert.symbol", "insert.horizontalLine")) {
		groups.push({
			id: "symbols",
			label: t("previewDocxRibbonSymbols"),
			icon: OmegaIcon,
			width: 90,
			priority: 2,
			content: (
				<>
					{button("equation.insert", <SigmaIcon />, true, false)}
					{button("insert.symbol", <OmegaIcon />, true, false)}
					{button("insert.horizontalLine", <MinusIcon />, false, false)}
				</>
			)
		})
	}

	return groups
}

// The table of contents, footnotes and endnotes, captions and cross-references, the index, updating fields.
export function docxReferencesGroups(props: DocxToolbarSlotProps, t: TFunction<"preview">): RibbonGroup[] {
	const groups: RibbonGroup[] = []
	const button = (type: DocxEditorCommandType, icon: ReactNode, input: boolean, text: boolean) =>
		commandButton(props, type, icon, input, text)

	if (has(props.commands, "toc.insert", "toc.update")) {
		groups.push({
			id: "toc",
			label: t("previewDocxRibbonToc"),
			icon: TableOfContentsIcon,
			width: 220,
			priority: 3,
			content: (
				<>
					{button("toc.insert", <TableOfContentsIcon />, true, true)}
					{button("toc.update", <RefreshCwIcon />, false, true)}
				</>
			)
		})
	}

	if (has(props.commands, "note.insertFootnote", "note.insertEndnote", "note.convertAll", "note.options")) {
		groups.push({
			id: "notes",
			label: t("previewDocxInsertNotes"),
			icon: SuperscriptIcon,
			width: 290,
			priority: 2,
			content: (
				<>
					{button("note.insertFootnote", <SuperscriptIcon />, false, true)}
					{button("note.insertEndnote", <ArrowDownToLineIcon />, false, true)}
					<ConvertNotesMenu {...props} />
					{button("note.options", <Settings2Icon />, true, false)}
				</>
			)
		})
	}

	if (has(props.commands, "caption.insert", "toc.insertFigures", "crossref.insert")) {
		groups.push({
			id: "captions",
			label: t("previewDocxRibbonCaptions"),
			icon: CaptionsIcon,
			width: 260,
			priority: 2,
			content: (
				<>
					{button("caption.insert", <CaptionsIcon />, true, true)}
					{button("toc.insertFigures", <ImagesIcon />, true, false)}
					{button("crossref.insert", <Link2Icon />, true, true)}
				</>
			)
		})
	}

	if (has(props.commands, "index.mark", "index.insert")) {
		groups.push({
			id: "index",
			label: t("previewDocxRibbonIndex"),
			icon: BookAIcon,
			width: 200,
			priority: 1,
			content: (
				<>
					{button("index.mark", <TagIcon />, true, true)}
					{button("index.insert", <ListTreeIcon />, false, false)}
				</>
			)
		})
	}

	if (has(props.commands, "citation.insert", "bibliography.insert")) {
		groups.push({
			id: "citations",
			label: t("previewDocxRibbonCitations"),
			icon: QuoteIcon,
			width: 220,
			priority: 1,
			content: (
				<>
					{button("citation.insert", <QuoteIcon />, true, true)}
					{button("bibliography.insert", <LibraryIcon />, false, true)}
				</>
			)
		})
	}

	if (has(props.commands, "merge.recipients", "merge.insertField", "merge.preview")) {
		groups.push({
			id: "mailMerge",
			label: t("previewDocxRibbonMailMerge"),
			icon: MailIcon,
			width: 300,
			priority: 1,
			content: (
				<>
					{button("merge.recipients", <UsersIcon />, true, true)}
					{button("merge.insertField", <BracesIcon />, true, false)}
					{button("merge.preview", <EyeIcon />, true, false)}
				</>
			)
		})
	}

	if (has(props.commands, "field.updateAll")) {
		groups.push({
			id: "fields",
			label: t("previewDocxRibbonFields"),
			icon: RefreshCwIcon,
			width: 140,
			priority: 1,
			single: true,
			content: button("field.updateAll", <RefreshCwIcon />, false, true)
		})
	}

	return groups
}

// Comments, tracking (`markup` null for a document without comments or tracked changes), changes and protection
// (`protection` undefined while the document cannot be protected or stopped here; its dialogs are asked for with
// `onProtect`).
export function docxReviewGroups(
	props: DocxToolbarSlotProps,
	markup: DocxMarkupMode | null,
	onMarkupChange: (mode: DocxMarkupMode) => void,
	t: TFunction<"preview">,
	onProtect: (request: DocxProtectRequest) => void,
	protection?: DocxProtectionControls,
	review?: ReviewView
): RibbonGroup[] {
	const groups: RibbonGroup[] = []
	const track = has(props.commands, "review.track")

	if (has(props.commands, "comment.add", "comment.prev", "comment.next")) {
		groups.push({
			id: "comments",
			label: t("previewOfficeRibbonComments"),
			icon: MessagesSquareIcon,
			width: 176,
			priority: 4,
			content: (
				<>
					<NewCommentButton {...props} />
					<StepButton
						{...props}
						type="comment.prev"
						icon={<ChevronLeftIcon />}
					/>
					<StepButton
						{...props}
						type="comment.next"
						icon={<ChevronRightIcon />}
					/>
				</>
			)
		})
	}

	if (track || markup !== null) {
		groups.push({
			id: "tracking",
			label: t("previewDocxRibbonTracking"),
			icon: FileDiffIcon,
			width: (track ? 136 : 0) + (markup === null ? 0 : 44),
			priority: 5,
			content: (
				<>
					<TrackChangesButton {...props} />
					{markup === null ? null : (
						<MarkupMenu
							markup={markup}
							onMarkupChange={onMarkupChange}
							review={review}
						/>
					)}
				</>
			)
		})
	}

	if (has(props.commands, "review.prev", "review.next", "review.accept", "review.reject", "review.acceptAll", "review.rejectAll")) {
		groups.push({
			id: "changes",
			label: t("previewDocxRibbonChanges"),
			icon: CircleCheckIcon,
			width: 230,
			priority: 3,
			content: (
				<>
					<StepButton
						{...props}
						type="review.prev"
						icon={<ChevronLeftIcon />}
					/>
					<StepButton
						{...props}
						type="review.next"
						icon={<ChevronRightIcon />}
					/>
					<DecideMenu
						{...props}
						accept
						review={review}
					/>
					<DecideMenu
						{...props}
						accept={false}
						review={review}
					/>
				</>
			)
		})
	}

	if (has(props.commands, "review.compare")) {
		groups.push({
			id: "compare",
			label: t("previewDocxRibbonCompare"),
			icon: GitCompareArrowsIcon,
			width: 110,
			priority: 1,
			single: true,
			content: commandButton(props, "review.compare", <GitCompareArrowsIcon />, true, true)
		})
	}

	if (protection !== undefined) {
		groups.push({
			id: "protect",
			label: t("previewDocxRibbonProtect"),
			icon: LockIcon,
			width: track ? 300 : 150,
			priority: 2,
			contentKey: protection.mode,
			content: (
				<DocxProtectButtons
					controls={protection}
					lockTracking={track}
					onRequest={onProtect}
				/>
			)
		})
	}

	return groups
}

// The contextual Table tab, while the caret is in a table.
export function docxTableGroups(props: DocxTableTabProps, t: TFunction<"preview">): RibbonGroup[] {
	if (props.snapshot?.context.table == null) {
		return []
	}

	const groups: RibbonGroup[] = []

	if (
		has(
			props.commands,
			"table.row.insertAbove",
			"table.row.insertBelow",
			"table.column.insertLeft",
			"table.column.insertRight",
			"table.delete"
		)
	) {
		groups.push({
			id: "rowsColumns",
			label: t("previewDocxRibbonRowsColumns"),
			icon: BetweenHorizontalEndIcon,
			width: 166,
			priority: 5,
			content: <TableRowsColumns {...props} />
		})
	}

	if (has(props.commands, "table.cells.merge", "table.cell.split", "table.split", "table.distributeColumns", "table.distributeRows")) {
		groups.push({
			id: "merge",
			label: t("previewDocxRibbonMerge"),
			icon: TableCellsMergeIcon,
			width: 152,
			priority: 4,
			content: <TableMerge {...props} />
		})
	}

	if (has(props.commands, "table.sort", "table.toText")) {
		groups.push({
			id: "data",
			label: t("previewDocxTableData"),
			icon: ArrowDownUpIcon,
			width: 92,
			priority: 0,
			content: <TableData {...props} />
		})
	}

	if (has(props.commands, "table.autoFit", "table.row.height")) {
		groups.push({
			id: "cellSize",
			label: t("previewDocxRibbonTableCellSize"),
			icon: SlidersHorizontalIcon,
			width: 64,
			priority: 1,
			content: <TableCellSize {...props} />
		})
	}

	if (has(props.commands, "table.row.header", "table.cell.shading", "table.borders", "table.styleOption", "table.style")) {
		groups.push({
			id: "design",
			label: t("previewDocxRibbonTableDesign"),
			icon: PaletteIcon,
			width: 180,
			priority: 3,
			content: <TableDesign {...props} />
		})
	}

	if (has(props.commands, "table.align", "table.cell.vAlign", "table.cell.textDirection")) {
		groups.push({
			id: "alignment",
			label: t("previewOfficeRibbonAlignment"),
			icon: AlignCenterIcon,
			width: 132,
			priority: 2,
			content: <TableAlignment {...props} />
		})
	}

	return groups
}
