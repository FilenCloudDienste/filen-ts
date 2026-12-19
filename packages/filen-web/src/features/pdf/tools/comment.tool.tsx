import { FileDownIcon, FileUpIcon, MessageSquarePlusIcon, MessagesSquareIcon, PaperclipIcon, PinIcon } from "lucide-react"
import { AttachOverlay, NoteOverlay } from "@/features/pdf/annotations/annotationOverlays"
import { placingKey } from "@/features/pdf/annotations/annotationKeys"
import { annotationStoreOf } from "@/features/pdf/annotations/annotationStore"
import { exportComments, importComments } from "@/features/pdf/comments/xfdfExchange"
import { pdfToolAction } from "@/features/pdf/lib/toolKeys"
import { editorUnavailable, toolEnabled, type PdfPolicyState, type PdfTool, type PdfToolVerdict } from "@/features/pdf/tools/registry"

// Home › Comment (C): a click (or Enter on the page in view) places a sticky note, written in the Comments panel; Attach
// file places a file attachment the same way, asking for the file. The Comments button shows every thread (replies,
// resolve, edit, delete); Import and Export comments exchange them with other editors as XFDF files; Attachments lists
// the files the document carries (downloaded, never opened), adds and removes them. Reading needs the editor, so each
// starts it.

// Reading needs the editor's engine, which reads the file from Filen.
function readable(policy: PdfPolicyState): PdfToolVerdict {
	return editorUnavailable(policy) ?? { enabled: true }
}

export const NOTE_TOOL: PdfTool = {
	id: "annotations.note",
	ribbon: { tab: "home", group: "comment", order: 700 },
	labelKey: "previewPdfAnnotToolNote",
	icon: MessageSquarePlusIcon,
	toolClass: "annotate",
	actions: [pdfToolAction("annotations.note", "c", "preview:previewPdfKeyToolNote")],
	enabledWhen: policy => toolEnabled("annotate", policy),
	commands: ["annotations.note", "annotations.reply", "annotations.state", "annotations.text", "annotations.delete"],
	onKey: placingKey,
	Overlay: NoteOverlay
}

export const ATTACH_FILE_TOOL: PdfTool = {
	id: "annotations.attachFile",
	ribbon: { tab: "home", group: "comment", order: 705 },
	labelKey: "previewPdfAnnotToolAttachFile",
	icon: PinIcon,
	toolClass: "annotate",
	actions: [],
	enabledWhen: policy => toolEnabled("annotate", policy),
	commands: ["annotations.fileAttachment"],
	onKey: placingKey,
	Overlay: AttachOverlay
}

export const COMMENTS_TOOL: PdfTool = {
	id: "annotations.comments",
	ribbon: { tab: "home", group: "comment", order: 710 },
	labelKey: "previewPdfCommentsTitle",
	icon: MessagesSquareIcon,
	toolClass: "annotate",
	actions: [],
	enabledWhen: readable,
	commands: [],
	run: context => {
		const store = annotationStoreOf(context.swap)

		store.openComments(!store.getState().commentsOpen)
		context.swap.warm()
	}
}

export const ATTACHMENTS_TOOL: PdfTool = {
	id: "annotations.attachments",
	ribbon: { tab: "home", group: "comment", order: 720 },
	labelKey: "previewPdfAnnotAttachments",
	icon: PaperclipIcon,
	toolClass: "annotate",
	actions: [],
	enabledWhen: readable,
	commands: ["annotations.attach", "annotations.detach", "annotations.delete"],
	run: context => {
		annotationStoreOf(context.swap).openAttachments(true)
		context.swap.warm()
	}
}

export const IMPORT_COMMENTS_TOOL: PdfTool = {
	id: "annotations.importComments",
	ribbon: { tab: "home", group: "comment", order: 712 },
	labelKey: "previewPdfCommentsImport",
	icon: FileUpIcon,
	toolClass: "annotate",
	actions: [],
	enabledWhen: policy => toolEnabled("annotate", policy),
	commands: ["annotations.importXfdf"],
	run: context => {
		importComments(context)
	}
}

export const EXPORT_COMMENTS_TOOL: PdfTool = {
	id: "annotations.exportComments",
	ribbon: { tab: "home", group: "comment", order: 714 },
	labelKey: "previewPdfCommentsExport",
	icon: FileDownIcon,
	toolClass: "annotate",
	actions: [],
	enabledWhen: readable,
	commands: [],
	run: context => {
		void exportComments(context)
	}
}
