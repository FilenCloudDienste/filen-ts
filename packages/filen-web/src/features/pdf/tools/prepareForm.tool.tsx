import { FormInputIcon } from "lucide-react"
import { FieldPropertiesPane } from "@/features/pdf/forms/fieldProperties"
import { prepareFormKey } from "@/features/pdf/forms/prepareFormActions"
import { PrepareFormBar } from "@/features/pdf/forms/prepareFormBar"
import { PrepareFormOverlay } from "@/features/pdf/forms/prepareFormOverlay"
import { toolEnabled, whileActive, type PdfTool } from "@/features/pdf/tools/registry"

// Fill & Sign › Prepare form: a bar of field kinds over the pages (forms/prepareFormBar.tsx), fields placed, selected,
// moved, resized and deleted on the page (forms/prepareFormOverlay.tsx), the selected field's properties beside the
// pages (forms/fieldProperties.tsx), and Detect fields for a flat form. Changing a form's fields changes the document
// as no signature allows, so it is offered where content changes are.
export const PREPARE_FORM_TOOL: PdfTool = {
	id: "forms.prepare",
	ribbon: { tab: "fillSign", group: "form", order: 950 },
	labelKey: "previewPdfFormDesignTool",
	icon: FormInputIcon,
	toolClass: "content",
	actions: [],
	enabledWhen: policy => toolEnabled("content", policy),
	commands: ["forms.addField", "forms.updateField", "forms.moveField", "forms.deleteField", "forms.detectFields"],
	onKey: prepareFormKey,
	Overlay: PrepareFormOverlay,
	Panel: whileActive(PrepareFormBar),
	panelSlot: "top",
	Aside: FieldPropertiesPane
}
