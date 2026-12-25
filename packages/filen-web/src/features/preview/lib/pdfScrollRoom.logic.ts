import { SCROLL_ROOM_ANY, scrollRoom, type ScrollRoom } from "@filen/office/dom"
import { isPdfCommandEnabled, type PdfViewerCommandType, type PdfViewerState } from "@filen/office/dom/pdf"

// The page column's room to scroll either way. Without room, the page commands that way are off, and the page shown
// stays the one most in view.
export type PdfScrollRoom = ScrollRoom

export const PDF_SCROLL_ROOM_ANY = SCROLL_ROOM_ANY

export const pdfScrollRoom = scrollRoom

// isPdfCommandEnabled, with the page steps also needing room to scroll their way.
export function pdfPageCommandEnabled(state: PdfViewerState, type: PdfViewerCommandType, room: PdfScrollRoom): boolean {
	switch (type) {
		case "page.previous":
		case "page.first":
			return room.back && isPdfCommandEnabled(state, type)
		case "page.next":
		case "page.last":
			return room.forward && isPdfCommandEnabled(state, type)
		default:
			return isPdfCommandEnabled(state, type)
	}
}
