import type { DocxCommandLabels, DocxCommandVariant } from "@/features/preview/components/docxEditor.logic"

// Pictures: inserted from the Insert menu, the clipboard or a drop (docxImageInsert.tsx); shapes, text boxes,
// WordArt, charts and SmartArt from the Insert tab; several selected with shift and a click, grouped; resized, moved and cropped with their handles on the pages (docxObjectHandles.tsx);
// the rest from the Picture (Shape Format) group (docxDrawingMenu.tsx) and the context menu.
export const DRAWINGS_LABELS: Required<DocxCommandLabels<"drawings">> = {
	"image.insert": "previewDocxInsertPicture",
	"drawing.resize": "previewDocxPictureResize",
	"drawing.position": "previewDocxPictureMove",
	"drawing.wrap": "previewDocxPictureWrap",
	"drawing.altText": "previewDocxPictureAltText",
	"drawing.rotate": "previewDocxPictureRotate",
	"drawing.crop": "previewDocxPictureCrop",
	"drawing.delete": "previewDocxPictureDelete",
	"shape.insert": "previewDocxInsertShapes",
	"textBox.insert": "previewDocxInsertTextBox",
	"drawing.text": "previewDocxShapeEditText",
	"drawing.order": "previewDocxShapeArrange",
	"drawing.group": "previewDocxShapeGroup",
	"drawing.ungroup": "previewDocxShapeUngroup",
	"drawing.fill": "previewDocxShapeFill",
	"drawing.outline": "previewDocxShapeOutline",
	"chart.insert": "previewPptxInsertChart",
	"smartArt.insert": "previewPptxSmartArtInsert"
}

// Wrap text ▸ each way, in Word's order.
export const WRAP_VARIANTS: readonly DocxCommandVariant[] = [
	{ label: "previewDocxWrapInline", command: { type: "drawing.wrap", mode: "inline" } },
	{ label: "previewDocxWrapSquare", command: { type: "drawing.wrap", mode: "square" } },
	{ label: "previewDocxWrapTight", command: { type: "drawing.wrap", mode: "tight" } },
	{ label: "previewDocxWrapThrough", command: { type: "drawing.wrap", mode: "through" } },
	{ label: "previewDocxWrapTopAndBottom", command: { type: "drawing.wrap", mode: "topAndBottom" } },
	{ label: "previewDocxWrapBehind", command: { type: "drawing.wrap", mode: "behind" } },
	{ label: "previewDocxWrapInFront", command: { type: "drawing.wrap", mode: "inFront" } }
]

// Arrange ▸ each step, as Word's Bring Forward and Send Backward menus list them.
export const ORDER_VARIANTS: readonly DocxCommandVariant[] = [
	{ label: "previewDocxBringForward", command: { type: "drawing.order", to: "forward" } },
	{ label: "previewDocxBringToFront", command: { type: "drawing.order", to: "front" } },
	{ label: "previewDocxSendBackward", command: { type: "drawing.order", to: "backward" } },
	{ label: "previewDocxSendToBack", command: { type: "drawing.order", to: "back" } }
]

// Rotate ▸ each turn.
export const ROTATE_VARIANTS: readonly DocxCommandVariant[] = [
	{ label: "previewDocxRotateRight", command: { type: "drawing.rotate", by: 90 } },
	{ label: "previewDocxRotateLeft", command: { type: "drawing.rotate", by: 270 } },
	{ label: "previewDocxRotateHalf", command: { type: "drawing.rotate", by: 180 } }
]
