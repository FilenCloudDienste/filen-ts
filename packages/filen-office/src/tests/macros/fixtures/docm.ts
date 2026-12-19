// A test-only macro-enabled Word document (.docm): the body given, a VBA project of the modules given in
// word/vbaProject.bin, related from the main part. Fixtures for the e2e suite and the Word host tests; never shipped.

import { buildDocx } from "../../docxSynthetic"
import { projectStreams, vbaProjectBin, type FixtureModule } from "./project"

const MACRO_MAIN = "application/vnd.ms-word.document.macroEnabled.main+xml"
const VBA_PROJECT_TYPE = "application/vnd.ms-office.vbaProject"

// A paragraph with a w:fldSimple MACROBUTTON and no result: it shows its display text.
export function macroButtonParagraph(macro: string, display: string): string {
	const instruction = ` MACROBUTTON ${macro} ${display} `.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")

	return `<w:p><w:fldSimple w:instr="${instruction}"/></w:p>`
}

export async function macroDocm(options: {
	readonly modules: readonly FixtureModule[]
	// Inner XML of w:body.
	readonly body: string
	readonly projectName?: string
}): Promise<Uint8Array> {
	const bin = await vbaProjectBin(projectStreams({ name: options.projectName ?? "Project", modules: options.modules }))

	return buildDocx({
		body: options.body,
		mainContentType: MACRO_MAIN,
		relationships: [{ id: "rIdVba", type: "vbaProject", target: "vbaProject.bin" }],
		parts: [{ name: "word/vbaProject.bin", contentType: VBA_PROJECT_TYPE, data: bin }]
	})
}
