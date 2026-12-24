import type { PdfEditSessionModel } from "@filen/office/react/pdfedit"
import { isImeKeydown } from "@filen/shared/keymap"
import { focusPdfPages, inPdfPanelControl, inPdfPanelField, pdfToolLetterAllowed } from "@/features/pdf/lib/toolKeys"
import { toolInEffect, type PdfPolicyState, type PdfTool, type PdfToolContext } from "@/features/pdf/tools/registry"
import { pdfSurfaceKey } from "@/features/pdf/tools/toolKeys.logic"
import { OPEN_OVERLAY_SELECTOR } from "@/lib/keymap/dialogGuard"
import { isMacPlatform } from "@/lib/keymap/kbd.logic"
import { isRecordingCombo } from "@/lib/keymap/registry"
import { log } from "@/lib/log"
import { toast } from "sonner"

// The editor session's tool glue the viewer runs: keys on the page surface, and the Save option that draws the
// annotations into the pages first.

const MAC = isMacPlatform()

// With "Flatten annotations" chosen, every annotation is drawn into its page (one undo step) before `save` writes the
// document, where the document allows it (a signed one keeps its annotations).
export async function flattenedFirst<T>(session: PdfEditSessionModel | null, flatten: boolean, save: () => Promise<T>): Promise<T> {
	if (flatten && session?.getSnapshot().state.tools.content === null) await session.dispatch("annotations.flatten", {})

	return save()
}

// An undo or redo from the ribbon or its keys: a failure is logged and told (`failed`), never dropped.
export function historyStep(step: () => Promise<unknown>, which: "undo" | "redo", failed: string): void {
	void step().catch((error: unknown) => {
		log.error("pdf", `${which} failed`, { error })
		toast.error(failed)
	})
}

export interface PdfSurfaceKeyDeps {
	readonly tools: readonly PdfTool[]
	readonly combos: Readonly<Record<string, string>>
	readonly activeTool: string | null
	readonly policy: PdfPolicyState
	readonly context: PdfToolContext
	readonly activate: (tool: string | null) => void
}

// Whether a dialog or menu is open over the layer `surface` is shown in: one that does not hold it and comes after it
// (layers are portaled in the order they open). The layer holding the surface (the preview overlay, a draft's own
// layer) and those under it do not count.
export function overlayOverSurface(surface: Element): boolean {
	for (const overlay of surface.ownerDocument.querySelectorAll(OPEN_OVERLAY_SELECTOR)) {
		if (!overlay.contains(surface) && (surface.compareDocumentPosition(overlay) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) return true
	}

	return false
}

// A keydown or keyup on the viewer. A tool letter picks its tool (an action tool runs). Enter, Escape, Delete, the
// arrows and Space go to the tool in effect, for the focused page (else `page`, the page in view). A control beside the
// pages keeps these keys, except Escape. An Escape that the active tool does not take ends that tool. Fields keep every
// key; only Escape in a field of the active tool's bar or panel still goes to the tool. Nothing is taken off the page
// surface, while a dialog or menu is open over it, an input method composes or a shortcut is being recorded. True when
// a tool took the key.
export function pdfToolSurfaceKey(event: KeyboardEvent, surface: Element, page: number, deps: PdfSurfaceKeyDeps): boolean {
	if (event.defaultPrevented || isImeKeydown(event) || isRecordingCombo() || overlayOverSurface(surface)) return false

	const escapesField = event.key === "Escape" && deps.activeTool !== null && inPdfPanelField(event.target, surface)

	if (!escapesField && !pdfToolLetterAllowed(event.target, surface)) return false

	const key = pdfSurfaceKey(event, deps.tools, deps.combos, MAC)

	if (key === null) return false

	const up = event.type === "keyup"

	if (key.kind === "tool") {
		if (up || event.repeat) return true

		const tool = key.tool

		if (!tool.enabledWhen(deps.policy).enabled) return true

		if (tool.run !== undefined) tool.run(deps.context)
		else deps.activate(tool.id)

		return true
	}

	// A held key repeats: Space stays held, Enter acts once, an arrow nudges again.
	if (key.key !== "Space" && up) return false

	const control = key.key !== "Escape" && inPdfPanelControl(event.target)

	if (control && !up) return false
	if ((key.key === "Space" || key.key === "Enter") && event.repeat) return deps.activeTool !== null

	const tool = toolInEffect(deps.tools, deps.activeTool)
	const took =
		tool?.onKey?.(
			{ kind: up ? "up" : "down", key: key.key, shift: event.shiftKey, alt: event.altKey, page: focusedPage(event.target) ?? page },
			deps.context
		) ?? false

	// Space let go on a control ends a hand held since the pages, and is still the control's: its release presses a button.
	if (control) return false
	if (key.key !== "Escape" || deps.activeTool === null) return took
	if (!took) deps.context.finish()

	keepPageFocus(event.target, surface)

	return true
}

// An Escape that ends a tool takes down what the tool showed, the focused element with it: the pages get the focus
// then, once that is rendered, so the next keys still act on them (not on the overlay, whose arrows page files).
function keepPageFocus(focused: EventTarget | null, surface: Element): void {
	requestAnimationFrame(() => {
		if (focused instanceof Element && !focused.isConnected && !surface.contains(surface.ownerDocument.activeElement))
			focusPdfPages(surface)
	})
}

// The 0-based page holding `target` (a page's tool layer focused from the keyboard), or null outside the pages.
function focusedPage(target: EventTarget | null): number | null {
	const number = target instanceof Element ? Number(target.closest("[data-page]")?.getAttribute("data-page")) : Number.NaN

	return Number.isInteger(number) && number >= 1 ? number - 1 : null
}
