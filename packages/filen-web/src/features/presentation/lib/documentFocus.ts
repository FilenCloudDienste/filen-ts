import { coarsePointer } from "@/features/office/components/ribbon/phoneMedia"

// What takes the deck's keyboard focus: the show's stage while one runs; the Slide Sorter's grid, which hides the slide,
// its notes and any text open in them; the body being edited (the notes or a slide's text), as PowerPoint does; else the
// slide.
export function documentFocusTarget(root: Element | null, editingText: boolean, slide: HTMLElement | null): HTMLElement | null {
	const find = (selector: string): HTMLElement | null => root?.querySelector<HTMLElement>(selector) ?? null

	return (
		find("[data-fo-show-stage]") ??
		find("[data-fo-slide-sorter] [role='listbox']") ??
		(editingText ? find("[data-fo-text-editor] [contenteditable]") : null) ??
		slide
	)
}

// The same as a macro run or its prompt ends: nothing where that is a text and the main pointer a finger, since focusing
// it would open the on-screen keyboard over the slide.
export function macroRunFocusTarget(root: Element | null, editingText: boolean, slide: HTMLElement | null): HTMLElement | null {
	const target = documentFocusTarget(root, editingText, slide)

	return target?.hasAttribute("contenteditable") === true && coarsePointer() ? null : target
}
