import type { QuillOptions } from "quill"
import { RICH_TEXT_QUILL_FORMATS } from "@filen/shared/dom"

export function getQuillOptions({ placeholder, readOnly }: { placeholder?: string; readOnly?: boolean }): QuillOptions {
	return {
		modules: {
			toolbar: false
		},
		// Without this list Quill accepts every format, including pasted images and strikethrough that
		// the sanitizer removes on the next load.
		formats: [...RICH_TEXT_QUILL_FORMATS],
		placeholder,
		theme: "snow",
		readOnly: readOnly ?? false
	}
}
