import { CROP_TOOL } from "@/features/pdf/tools/crop.tool"
import { FILL_SIGN_TOOLS } from "@/features/pdf/tools/fillSign.tool"
import { FORMS_TOOL } from "@/features/pdf/tools/forms.tool"
import { FORM_FILL_TOOL } from "@/features/pdf/tools/formFill.tool"
import { OCR_TOOL } from "@/features/pdf/tools/ocr.tool"
import { COMPARE_TOOL } from "@/features/pdf/tools/compare.tool"
import { PREPARE_FORM_TOOL } from "@/features/pdf/tools/prepareForm.tool"
import { PROTECT_DOCUMENT_TOOL } from "@/features/pdf/tools/protect.tool"
import { REDACT_AREA_TOOL, REDACT_FIND_TOOL, REDACT_TEXT_TOOL } from "@/features/pdf/tools/redact.tool"
import { PAGES_TOOLS } from "@/features/pdf/tools/pages.tool"
import { SIGN_CERTIFICATE_TOOL } from "@/features/pdf/tools/sign.tool"
import { TEXT_ADD_TOOL, TEXT_EDIT_TOOL } from "@/features/pdf/tools/textEdit.tool"
import { LINK_TOOL } from "@/features/pdf/tools/link.tool"
import { SELECT_TOOL } from "@/features/pdf/tools/select.tool"
import { HAND_TOOL } from "@/features/pdf/tools/hand.tool"
import { TEXT_BOX_TOOL } from "@/features/pdf/tools/textBox.tool"
import { DRAW_TOOL } from "@/features/pdf/tools/draw.tool"
import { MARKUP_TOOL } from "@/features/pdf/tools/markup.tool"
import { SHAPES_TOOL } from "@/features/pdf/tools/shapes.tool"
import { MEASURE_TOOL } from "@/features/pdf/tools/measure.tool"
import { STAMP_TOOL } from "@/features/pdf/tools/stamp.tool"
import {
	ATTACH_FILE_TOOL,
	ATTACHMENTS_TOOL,
	COMMENTS_TOOL,
	EXPORT_COMMENTS_TOOL,
	IMPORT_COMMENTS_TOOL,
	NOTE_TOOL
} from "@/features/pdf/tools/comment.tool"
import type { PdfTool } from "@/features/pdf/tools/registry"

// Every PDF tool, one line per feature module.
export const PDF_TOOLS: readonly PdfTool[] = [
	FORMS_TOOL,
	FORM_FILL_TOOL,
	PREPARE_FORM_TOOL,
	...FILL_SIGN_TOOLS,
	SELECT_TOOL,
	HAND_TOOL,
	TEXT_BOX_TOOL,
	DRAW_TOOL,
	MARKUP_TOOL,
	SHAPES_TOOL,
	MEASURE_TOOL,
	STAMP_TOOL,
	NOTE_TOOL,
	ATTACH_FILE_TOOL,
	COMMENTS_TOOL,
	IMPORT_COMMENTS_TOOL,
	EXPORT_COMMENTS_TOOL,
	ATTACHMENTS_TOOL,
	...PAGES_TOOLS,
	CROP_TOOL,
	PROTECT_DOCUMENT_TOOL,
	REDACT_AREA_TOOL,
	REDACT_TEXT_TOOL,
	REDACT_FIND_TOOL,
	TEXT_EDIT_TOOL,
	TEXT_ADD_TOOL,
	LINK_TOOL,
	OCR_TOOL,
	COMPARE_TOOL,
	SIGN_CERTIFICATE_TOOL
]

// The tools on a device that can never run the assistant's model (the ribbon leaves the assistant's out).
export const PDF_TOOLS_WITHOUT_ASSISTANT: readonly PdfTool[] = PDF_TOOLS.filter(tool => tool.assistant !== true)
