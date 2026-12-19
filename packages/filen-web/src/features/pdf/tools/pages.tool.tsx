import {
	CloudIcon,
	CopyIcon,
	DropletIcon,
	FileOutputIcon,
	FilePlusIcon,
	HashIcon,
	HardDriveIcon,
	ImageDownIcon,
	ImageIcon,
	LayoutGridIcon,
	PanelTopIcon,
	RotateCcwIcon,
	RotateCwIcon,
	ScissorsIcon,
	ShrinkIcon,
	Trash2Icon,
	type LucideIcon
} from "lucide-react"
import type { ComponentType } from "react"
import type { PdfCommandName } from "@filen/office/dom/pdfedit"
import {
	PdfBatesToolPanel,
	PdfExportImagesToolPanel,
	PdfExtractToolPanel,
	PdfHeaderFooterToolPanel,
	PdfInsertFromFilenToolPanel,
	PdfOrganiseToolPanel,
	PdfReduceToolPanel,
	PdfSplitToolPanel,
	PdfWatermarkToolPanel
} from "@/features/pdf/pages/pagesSurface"
import { pickFile } from "@/features/pdf/pages/pagesSurface.logic"
import {
	toolEnabled,
	whileActive,
	type PdfPolicyState,
	type PdfTool,
	type PdfToolContext,
	type PdfToolPanelProps,
	type PdfToolVerdict
} from "@/features/pdf/tools/registry"
import type { PdfPagesController } from "@/features/pdf/pages/pagesController"
import type { PreviewKey } from "@/lib/i18n"

// The Pages tab: Organise (the grid of every page), Insert (a blank page, a PDF from the drive or this device, a
// picture), the page actions (rotate, duplicate, delete) for the pages selected in the rail or the current page, and
// Extract / Split, which make new files beside the PDF, and the page marks (a watermark, a header and footer, Bates
// numbers). Page changes are refused on a signed or restricted PDF; new files can still be made of a signed one (its
// signatures drawn, not carried).

// Organise, Extract and Split read the pages of a signed PDF too: only the file's editability, being online and the
// author's restrictions decide.
function copiesEnabled(policy: PdfPolicyState): PdfToolVerdict {
	const verdict = toolEnabled("pages", policy)

	return !verdict.enabled && verdict.reasonKey === "previewPdfToolSigned" ? { enabled: true } : verdict
}

function action(
	id: string,
	group: string,
	order: number,
	labelKey: PreviewKey,
	icon: LucideIcon,
	commands: readonly PdfCommandName[],
	run: (pages: PdfPagesController) => void
): PdfTool {
	return {
		id,
		ribbon: { tab: "pages", group, order },
		labelKey,
		icon,
		toolClass: "pages",
		actions: [],
		enabledWhen: policy => toolEnabled("pages", policy),
		commands,
		run: (context: PdfToolContext) => {
			if (context.pages !== undefined) run(context.pages)
		}
	}
}

const ORGANISE: PdfTool = {
	id: "pages.organise",
	ribbon: { tab: "pages", group: "pagesOrganise", order: 100 },
	labelKey: "previewPdfPagesOrganise",
	icon: LayoutGridIcon,
	toolClass: "pages",
	actions: [],
	enabledWhen: copiesEnabled,
	commands: [
		"pages.move",
		"pages.rotate",
		"pages.delete",
		"pages.duplicate",
		"pages.insertBlank",
		"pages.insertImage",
		"pages.insertFrom"
	],
	Panel: whileActive(PdfOrganiseToolPanel),
	panelSlot: "top"
}

const INSERT_FROM_FILEN: PdfTool = {
	id: "pages.insertFromFilen",
	ribbon: { tab: "pages", group: "pagesInsert", order: 210 },
	labelKey: "previewPdfPagesInsertFromFilen",
	icon: CloudIcon,
	toolClass: "pages",
	actions: [],
	enabledWhen: policy => toolEnabled("pages", policy),
	commands: ["pages.insertFrom"],
	Panel: whileActive(PdfInsertFromFilenToolPanel)
}

const EXTRACT: PdfTool = {
	id: "pages.extract",
	ribbon: { tab: "pages", group: "pagesCopy", order: 400 },
	labelKey: "previewPdfPagesExtract",
	icon: FileOutputIcon,
	toolClass: "pages",
	actions: [],
	enabledWhen: copiesEnabled,
	commands: ["pages.delete"],
	Panel: whileActive(PdfExtractToolPanel)
}

const SPLIT: PdfTool = {
	id: "pages.split",
	ribbon: { tab: "pages", group: "pagesCopy", order: 410 },
	labelKey: "previewPdfPagesSplit",
	icon: ScissorsIcon,
	toolClass: "pages",
	actions: [],
	enabledWhen: copiesEnabled,
	commands: [],
	Panel: whileActive(PdfSplitToolPanel)
}

// Pictures of pages are written unencrypted: offered only with owner access (an unencrypted document has it), which
// the security class stands for. Without it they would carry the pages past the password and the print restriction.
function imagesEnabled(policy: PdfPolicyState): PdfToolVerdict {
	const verdict = copiesEnabled(policy)

	return verdict.enabled && policy.tools?.security === "restricted" ? { enabled: false, reasonKey: "previewPdfOwnerRestricted" } : verdict
}

// New files of the pages as they now stand, beside the PDF: pictures of pages (Pages tab), and a smaller copy (Tools
// tab, its images downsampled). Offered like Extract: a signed PDF's copies carry no signatures.
const EXPORT_IMAGES: PdfTool = {
	id: "pages.exportImages",
	ribbon: { tab: "pages", group: "pagesCopy", order: 420 },
	labelKey: "previewPdfExportImagesMenu",
	icon: ImageDownIcon,
	toolClass: "pages",
	actions: [],
	enabledWhen: imagesEnabled,
	commands: [],
	Panel: whileActive(PdfExportImagesToolPanel)
}

const REDUCE: PdfTool = {
	id: "tools.reduce",
	ribbon: { tab: "tools", group: "reduce", order: 400 },
	labelKey: "previewPdfReduceMenu",
	icon: ShrinkIcon,
	toolClass: "pages",
	actions: [],
	enabledWhen: copiesEnabled,
	commands: [],
	Panel: whileActive(PdfReduceToolPanel)
}

// Page marks: drawn over the pages' content, so they are content changes (refused on a signed or restricted PDF).
function marksTool(id: string, order: number, labelKey: PreviewKey, icon: LucideIcon, Panel: ComponentType<PdfToolPanelProps>): PdfTool {
	return {
		id,
		ribbon: { tab: "pages", group: "pagesMarks", order },
		labelKey,
		icon,
		toolClass: "content",
		actions: [],
		enabledWhen: policy => toolEnabled("content", policy),
		commands: ["pageMarks.add"],
		Panel: whileActive(Panel)
	}
}

export const PAGES_TOOLS: readonly PdfTool[] = [
	ORGANISE,
	action("pages.insertBlank", "pagesInsert", 200, "previewPdfPagesInsertBlank", FilePlusIcon, ["pages.insertBlank"], pages => {
		pages.insertBlank()
	}),
	INSERT_FROM_FILEN,
	action("pages.insertFromDevice", "pagesInsert", 220, "previewPdfPagesInsertFromDevice", HardDriveIcon, ["pages.insertFrom"], pages => {
		pickFile("application/pdf,.pdf", file => {
			pages.insertPdf({ kind: "device", file })
		})
	}),
	action("pages.insertImage", "pagesInsert", 230, "previewPdfPagesInsertImage", ImageIcon, ["pages.insertImage"], pages => {
		pickFile("image/*", file => {
			pages.insertImage(file)
		})
	}),
	action("pages.rotateCcw", "pagesPage", 300, "previewPdfPagesRotateCcw", RotateCcwIcon, ["pages.rotate"], pages => {
		pages.rotate(pages.targets(), -90)
	}),
	action("pages.rotateCw", "pagesPage", 310, "previewPdfPagesRotateCw", RotateCwIcon, ["pages.rotate"], pages => {
		pages.rotate(pages.targets(), 90)
	}),
	action("pages.duplicate", "pagesPage", 320, "previewPdfPagesDuplicate", CopyIcon, ["pages.duplicate"], pages => {
		pages.duplicate(pages.targets())
	}),
	action("pages.delete", "pagesPage", 330, "previewPdfPagesDelete", Trash2Icon, ["pages.delete"], pages => {
		pages.remove(pages.targets())
	}),
	marksTool("pages.watermark", 500, "previewPdfMarksWatermark", DropletIcon, PdfWatermarkToolPanel),
	marksTool("pages.headerFooter", 510, "previewPdfMarksHeaderFooter", PanelTopIcon, PdfHeaderFooterToolPanel),
	marksTool("pages.bates", 520, "previewPdfMarksBates", HashIcon, PdfBatesToolPanel),
	EXTRACT,
	SPLIT,
	EXPORT_IMAGES,
	REDUCE
]
