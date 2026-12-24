export { applyAddText, applyTextEdit, previewTextEdit, type TextEditResult } from "./apply"
export { fitTextEdit, type TextFitOutcome, type TextSpanChange } from "./fit"
export { prepareTextEdit, type PreparedTextEdit, type TextEditSource, type TextEditStyle } from "./prepare"
export { readStext, type PdfQuad, type PdfRect, type StextChar, type StextLine, type StextPage } from "./stext"
export {
	hitTestText,
	narrowTarget,
	newTextFrame,
	quadBounds,
	wrapsText,
	type HitTestOptions,
	type TextEditChar,
	type TextEditHit,
	type TextEditRefusal,
	type TextEditTarget
} from "./target"
