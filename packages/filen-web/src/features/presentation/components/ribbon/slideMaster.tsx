import { useTranslation } from "react-i18next"
import {
	CopyPlusIcon,
	FootprintsIcon,
	HeadingIcon,
	LayoutTemplateIcon,
	PencilIcon,
	PlusIcon,
	SquareDashedIcon,
	TextIcon,
	Trash2Icon,
	XIcon
} from "lucide-react"
import { MASTER_PLACEHOLDER_KINDS, hasFooters, hasText, hasTitle, type MasterPlaceholderKind } from "@filen/office/core/presentation"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu"
import { RibbonButton, RibbonMenuTrigger } from "@/features/office/components/ribbon/ribbonControls"
import type { PresentationGroups } from "@/features/presentation/components/ribbon/tabs"
import { usePresentationEditor } from "@/features/presentation/hooks/usePresentationSession"
import { useCommandMenuFocus } from "@/features/preview/components/docxInsert.logic"
import type { PreviewKey } from "@/lib/i18n"

// The Slide Master tab (shown only in the Slide Master view, PowerPoint's): Edit Master (Insert Layout, Duplicate,
// Delete, Rename), Master Layout (Insert Placeholder and the Title and Footers of a layout; the Title, Text and
// Footers of a master, as its Master Layout dialog puts them back) and Close Master View. The commands act on the
// layout or master shown; a master takes no inserted placeholders (as PowerPoint's).

const BUTTON = 30
const TEXT_BUTTON = 108
const MENU = 44

const PLACEHOLDER_KEYS: Readonly<Record<MasterPlaceholderKind, PreviewKey>> = {
	content: "previewPptxRibbonPlaceholderContent",
	text: "previewPptxRibbonPlaceholderText",
	picture: "previewPptxRibbonPlaceholderPicture",
	chart: "previewPptxRibbonPlaceholderChart",
	table: "previewPptxRibbonPlaceholderTable",
	smartart: "previewPptxRibbonPlaceholderSmartArt",
	media: "previewPptxRibbonPlaceholderMedia"
}

export const slideMasterGroups: PresentationGroups = context => [
	{
		id: "editMaster",
		label: context.t("previewPptxRibbonEditMaster", { ns: "preview" }),
		icon: LayoutTemplateIcon,
		width: TEXT_BUTTON + 3 * BUTTON,
		priority: 3,
		content: <EditMasterControls />
	},
	{
		id: "masterLayout",
		label: context.t("previewPptxRibbonMasterLayout", { ns: "preview" }),
		icon: SquareDashedIcon,
		// A layout's: Insert Placeholder, Title and Footers; a master's has Text too.
		width: MENU + (context.masterLevel === "layout" ? 2 : 3) * BUTTON,
		priority: 2,
		content: <MasterLayoutControls />
	},
	{
		id: "closeMaster",
		label: context.t("previewPptxRibbonCloseMasterView", { ns: "preview" }),
		icon: XIcon,
		width: TEXT_BUTTON + 16,
		priority: Infinity,
		single: true,
		content: <CloseMasterViewButton />
	}
]

function EditMasterControls() {
	const { t } = useTranslation("preview")
	const scope = usePresentationEditor()

	if (scope === undefined) return null

	const { editor, view } = scope
	const master = view.master
	const shown = master.ref === undefined ? undefined : editor.document.info?.layouts?.find(layout => layout.ref === master.ref)
	const layout = shown !== undefined
	const disabled = !editor.editable || master.ref === undefined

	return (
		<>
			<RibbonButton
				label={t("previewPptxRibbonInsertLayout")}
				icon={<PlusIcon />}
				text={t("previewPptxRibbonInsertLayout")}
				disabled={disabled}
				onClick={master.insertLayout}
			/>
			<RibbonButton
				label={t("previewPptxRibbonDuplicateLayout")}
				icon={<CopyPlusIcon />}
				disabled={disabled || !layout}
				onClick={master.duplicateLayout}
			/>
			<RibbonButton
				label={t("previewPptxRibbonDeleteLayout")}
				icon={<Trash2Icon />}
				disabled={disabled || !layout}
				onClick={master.deleteLayout}
			/>
			<RibbonButton
				label={t("previewPptxRibbonRenameLayout")}
				icon={<PencilIcon />}
				disabled={disabled}
				onClick={master.askRename}
			/>
		</>
	)
}

function MasterLayoutControls() {
	const { t } = useTranslation("preview")
	const scope = usePresentationEditor()
	const focus = useCommandMenuFocus()

	if (scope === undefined) return null

	const { editor, view } = scope
	const master = view.master
	const layout = master.ref !== undefined && editor.document.info?.layouts?.some(each => each.ref === master.ref) === true
	const render = master.ref === undefined ? undefined : editor.document.renders.get(master.ref)
	// A layout's or master's own placeholders are known once it rendered.
	const disabled = !editor.editable || master.ref === undefined || render === undefined

	return (
		<>
			<DropdownMenu onOpenChange={focus.opened}>
				<RibbonMenuTrigger
					label={t("previewPptxRibbonInsertPlaceholder")}
					icon={<SquareDashedIcon />}
					disabled={disabled || !layout}
				/>
				<DropdownMenuContent
					align="start"
					finalFocus={focus.finalFocus}
					data-preview-surface
				>
					{MASTER_PLACEHOLDER_KINDS.map(kind => (
						<DropdownMenuItem
							key={kind}
							onClick={() => {
								focus.kept()
								master.insertPlaceholder(kind)
							}}
						>
							{t(PLACEHOLDER_KEYS[kind])}
						</DropdownMenuItem>
					))}
				</DropdownMenuContent>
			</DropdownMenu>
			<RibbonButton
				label={t("previewPptxRibbonLayoutTitleToggle")}
				icon={<HeadingIcon />}
				disabled={disabled}
				pressed={render !== undefined && hasTitle(render)}
				onClick={master.toggleTitle}
			/>
			{layout ? null : (
				<RibbonButton
					label={t("previewPptxRibbonMasterTextToggle")}
					icon={<TextIcon />}
					disabled={disabled}
					pressed={render !== undefined && hasText(render)}
					onClick={master.toggleText}
				/>
			)}
			<RibbonButton
				label={t("previewPptxRibbonLayoutFootersToggle")}
				icon={<FootprintsIcon />}
				disabled={disabled}
				pressed={render !== undefined && hasFooters(render)}
				onClick={master.toggleFooters}
			/>
		</>
	)
}

export function CloseMasterViewButton() {
	const { t } = useTranslation("preview")
	const scope = usePresentationEditor()

	if (scope === undefined) return null

	return (
		<RibbonButton
			label={t("previewPptxRibbonCloseMasterView")}
			icon={<XIcon />}
			text={t("previewPptxRibbonCloseMasterView")}
			onClick={scope.view.master.close}
		/>
	)
}

// View ▸ Master Views: the Slide Master view.
export function SlideMasterViewButton() {
	const { t } = useTranslation("preview")
	const scope = usePresentationEditor()

	if (scope === undefined || !scope.view.master.available) return null

	return (
		<RibbonButton
			label={t("previewPptxRibbonSlideMasterView")}
			icon={<LayoutTemplateIcon />}
			text={t("previewPptxRibbonSlideMasterView")}
			pressed={scope.view.master.ref !== undefined}
			onClick={scope.view.master.ref === undefined ? scope.view.master.open : scope.view.master.close}
		/>
	)
}
