import type { Options } from "react-hotkeys-hook"
import { IN_EDITORS_AND_FIELDS } from "@/lib/keymap/useAction"

// The scope of office.print where it opens a print dialog: in editors and fields, and on the dialog's radio buttons too
// (the PDF dialog's focus starts on one), so the browser's own print never runs from the key while the dialog is open.
export const PRINT_KEYS: Options = {
	...IN_EDITORS_AND_FIELDS,
	enableOnFormTags: ["option", "textbox", "input", "textarea", "radio"]
}
