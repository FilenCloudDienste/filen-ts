export { addDocumentAttachment, addFileAttachment, attachmentName, removeDocumentAttachment, type PdfAttachedFile } from "./attach"
export { addReply, setReviewState } from "./comments"
export {
	addCallout,
	addImageStamp,
	addInk,
	addInkStroke,
	addLine,
	addMeasure,
	addPolyShape,
	addPresetStamp,
	addShape,
	addStickyNote,
	addTextBox,
	addTextMarkup,
	type PdfAuthored,
	type PdfCreated,
	type PdfStrokeStyle,
	type PdfTextBoxStyle
} from "./create"
export {
	deleteAnnotation,
	moveAnnotation,
	resizeAnnotation,
	setAnnotationStyle,
	setAnnotationText,
	setCalloutAnchor,
	setHiddenForEditing,
	type PdfAnnotationStyle
} from "./edit"
export { flattenAnnotations } from "./flatten"
export {
	addLink,
	deleteLink,
	listAnnotationAttachments,
	listDocumentAttachments,
	listLinks,
	PDF_LINK_URI_MAX,
	readAttachment,
	setLink
} from "./links"
export { listAnnotations, plainTextOf, readAnnotation, readCommentThreads } from "./read"
export { PdfAnnotationError, withPageScope } from "./shared"
export { importXfdf, readXfdfPage, xfdfNeedsTextLayout } from "./xfdf"
