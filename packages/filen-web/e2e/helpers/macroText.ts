import { preview } from "@/locales/en/preview"

// The macro UI's English strings with their placeholders filled: `{{key}}` by a value, and a `<key/>` tag (text from
// the file, rendered on its own) by that text.
export function macroText(template: string, values: Readonly<Record<string, string | number>>): string {
	return template.replace(/\{\{(\w+)\}\}|<(\w+)\/>/g, (match, variable: string | undefined, tag: string | undefined) => {
		const value = values[variable ?? tag ?? ""]

		return value === undefined ? match : String(value)
	})
}

// A project's language and signature state, as the banner and View code show it.
export function macroDescriptor(language: "VBA" | "LibreOffice Basic"): string {
	return macroText(preview.previewOfficeMacroDescriptor, { language, signature: preview.previewOfficeMacroSignatureUnsigned })
}

// The banner of an unsigned project whose macros are off.
export function macroBannerDisabled(language: "VBA" | "LibreOffice Basic"): string {
	return macroText(preview.previewOfficeMacroBannerDisabled, { descriptor: macroDescriptor(language) })
}

// The confirm before a macro runs: "Run Module.Proc?".
export function macroRunConfirm(name: string): string {
	return macroText(preview.previewOfficeMacroRunConfirmTitle, { name })
}
