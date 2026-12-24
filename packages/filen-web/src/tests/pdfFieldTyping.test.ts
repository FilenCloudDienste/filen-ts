// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest"
import type { PdfEditSessionModel } from "@filen/office/react/pdfedit"
import { pdfViewerKey } from "@/features/preview/lib/pdfKeys.logic"
import { FormOverlaySession, type FormDraftEdit } from "@/features/pdf/session/fieldOverlay.logic"
import { pdfToolLetterAllowed } from "@/features/pdf/lib/toolKeys"

// A letter typed into a field over the PDF (a form field, a text box being edited, a select) is typed there: the
// viewer's N, P and F and the tools' letters never take it, while on the page they still act. Text committed into a
// field is one undo step, however many ways it is committed before the editor runs it.

afterEach(() => {
	document.body.replaceChildren()
})

function press(key: string, target: EventTarget, change: { ctrlKey?: boolean; shiftKey?: boolean } = {}) {
	return { key, code: `Key${key.toUpperCase()}`, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, target, ...change }
}

function surfaceWith(html: string): { surface: HTMLElement; field: Element } {
	const surface = document.createElement("div")

	surface.innerHTML = `<div class="page" tabindex="0"></div><div class="overlay">${html}</div>`
	document.body.append(surface)

	const field = surface.querySelector(".overlay > *")

	if (field === null) throw new Error("no field")

	return { surface, field }
}

const FIELDS = [
	'<input type="text">',
	"<textarea></textarea>",
	"<select><option>a</option></select>",
	'<div contenteditable="true"><span>text</span></div>',
	'<div role="textbox"></div>'
]

describe("letters typed into a field over the PDF", () => {
	it.each(FIELDS)("are typed into %s, not taken by the viewer or a tool", html => {
		const { surface, field } = surfaceWith(html)
		const target = field.firstElementChild ?? field

		for (const letter of ["n", "p", "f", "N"]) {
			expect(pdfViewerKey(press(letter, target, { shiftKey: letter === "N" }), {}, false)).toBeUndefined()
		}

		expect(pdfToolLetterAllowed(target, surface)).toBe(false)
	})

	it("stay the viewer's keys on the page, and the viewer's zoom keeps Ctrl+= in a field", () => {
		const { surface, field } = surfaceWith('<input type="text">')
		const page = surface.querySelector(".page")

		if (page === null) throw new Error("no page")

		expect(pdfViewerKey(press("n", page), {}, false)).toBe("preview.pdfNextPage")
		expect(pdfViewerKey(press("p", page), {}, false)).toBe("preview.pdfPreviousPage")
		expect(pdfToolLetterAllowed(page, surface)).toBe(true)
		expect(
			pdfViewerKey(
				{ key: "=", code: "Equal", ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, target: field },
				{},
				false
			)
		).toBe("preview.pdfZoomIn")
	})
})

describe("text committed into a form field", () => {
	// The editor still starting: changes wait in order until `run` (as PdfEditSwap.edit queues them).
	function startingEditor() {
		const queued: { readonly change: Parameters<FormDraftEdit>[0]; readonly dropped: () => void }[] = []
		const dispatched: string[] = []
		const session = {
			dispatch: (command: string, args: unknown) => {
				dispatched.push(`${command} ${JSON.stringify(args)}`)

				return Promise.resolve(null)
			}
		} as unknown as PdfEditSessionModel
		const edit: FormDraftEdit = (change, dropped) => {
			queued.push({ change, dropped })
		}
		const run = async (): Promise<void> => {
			await Promise.all(queued.splice(0).map(({ change }) => change(session)))
		}
		const drop = (): void => {
			for (const { dropped } of queued.splice(0)) dropped()
		}

		return { edit, run, drop, dispatched }
	}

	it("is set once when Enter, leaving the field and a save all commit it before the editor started", async () => {
		const form = new FormOverlaySession()
		const editor = startingEditor()

		form.setDraft(7, { page: 1, text: "Ada" })

		// Enter, then the blur of tabbing on.
		void form.commitText(7, 1, "Ada", editor.edit)
		void form.commitText(7, 1, "Ada", editor.edit)

		// Mod+S.
		const committed = form.commitDrafts(editor.edit)

		await editor.run()
		await committed

		expect(editor.dispatched).toEqual(['forms.setField {"page":1,"widget":7,"value":{"kind":"text","text":"Ada"}}'])
		expect(form.drafted()).toBe(false)
	})

	it("is set again after the change was dropped", async () => {
		const form = new FormOverlaySession()
		const editor = startingEditor()

		form.setDraft(7, { page: 1, text: "Ada" })

		const first = form.commitText(7, 1, "Ada", editor.edit)
		const saved = form.commitDrafts(editor.edit)

		editor.drop()
		expect(await first).toBe(false)
		await saved
		expect(form.drafted()).toBe(true)

		const second = form.commitText(7, 1, "Ada", editor.edit)

		await editor.run()
		expect(await second).toBe(true)
		expect(editor.dispatched).toHaveLength(1)
	})

	it("goes once it ran, also when the editor stores it differently, and is not sent again by a save", async () => {
		const form = new FormOverlaySession()
		const editor = startingEditor()

		form.setDraft(7, { page: 1, text: "12,5" })

		const first = form.commitText(7, 1, "12,5", editor.edit)

		expect(form.committing(7)).toBe(true)
		expect(form.draft(7)?.text).toBe("12,5")

		await editor.run()
		expect(await first).toBe(true)
		expect(form.committing(7)).toBe(false)
		expect(form.drafted()).toBe(false)

		await form.commitDrafts(editor.edit)
		await editor.run()
		expect(editor.dispatched).toHaveLength(1)
	})

	it("stays shown while a save commits it", async () => {
		const form = new FormOverlaySession()
		const editor = startingEditor()

		form.setDraft(7, { page: 1, text: "Ada" })

		const saved = form.commitDrafts(editor.edit)

		expect(form.draft(7)).toEqual({ page: 1, text: "Ada" })

		await editor.run()
		await saved
		expect(form.drafted()).toBe(false)
	})

	it("leaves text typed meanwhile a draft, the field's former value included", async () => {
		const form = new FormOverlaySession()
		const editor = startingEditor()

		form.setDraft(7, { page: 1, text: "Ada" })

		const first = form.commitText(7, 1, "Ada", editor.edit)

		form.setDraft(7, { page: 1, text: "" })
		// The field is still drawn with its former value, "".
		form.drawn(7, 1, "")
		expect(form.draft(7)?.text).toBe("")

		await editor.run()
		await first
		expect(form.draft(7)?.text).toBe("")

		form.drawn(7, 1, "Ada")
		expect(form.draft(7)?.text).toBe("")

		// Drawn with what was typed: nothing is left to commit.
		form.drawn(7, 1, "")
		expect(form.drafted()).toBe(false)
	})

	it("is kept with the page its field is on now", () => {
		const form = new FormOverlaySession()

		form.setDraft(7, { page: 1, text: "Ada" })
		form.drawn(7, 3, "")
		expect(form.draft(7)).toEqual({ page: 3, text: "Ada" })
		form.drawn(8, 3, "")
		expect(form.draft(8)).toBeUndefined()
	})

	it("tells its readers of every change of the text, and only of changes", () => {
		const form = new FormOverlaySession()
		const seen: (string | undefined)[] = []

		form.subscribe(() => {
			seen.push(form.draft(7)?.text)
		})
		form.setDraft(7, { page: 1, text: "A" })
		form.setDraft(7, { page: 1, text: "Ad" })
		form.setDraft(7, { page: 1, text: "Ad" })
		form.setDraft(7, null)
		form.setDraft(7, null)
		expect(seen).toEqual(["A", "Ad", undefined])
	})
})

describe("discarding the form's changes", () => {
	it("drops the drafts, the focus to give back and the required marks", () => {
		const form = new FormOverlaySession()
		let told = 0

		form.setDraft(7, { page: 1, text: "Ada" })
		form.noteFocus({ widget: 7, start: 0, end: 0 })
		form.warnRequired()
		form.subscribe(() => {
			told++
		})
		form.discard()

		expect(told).toBe(1)
		expect(form.drafted()).toBe(false)
		expect(form.requiredWarned()).toBe(false)
		expect(form.takeFocus(7)).toBeNull()
	})

	it.each(["dropped", "refused"])("is not undone by a save's commit that was %s after it", async ending => {
		const form = new FormOverlaySession()
		const changes: { readonly change: Parameters<FormDraftEdit>[0]; readonly dropped: () => void }[] = []

		form.setDraft(7, { page: 1, text: "Ada" })

		const saved = form.commitDrafts((change, dropped) => {
			changes.push({ change, dropped })
		})

		form.discard()
		expect(form.committing(7)).toBe(false)

		for (const { change, dropped } of changes) {
			if (ending === "dropped") dropped()
			else {
				await change({ dispatch: () => Promise.reject(new Error("closed")) } as unknown as PdfEditSessionModel).catch(
					() => undefined
				)
			}
		}

		await saved
		expect(form.drafted()).toBe(false)
	})

	it("keeps text typed after it when a commit from before it ends", async () => {
		const form = new FormOverlaySession()
		let dropped = (): void => undefined
		let run = (): Promise<unknown> => Promise.resolve()

		form.setDraft(7, { page: 1, text: "Ada" })

		const before = form.commitText(7, 1, "Ada", (change, onDropped) => {
			dropped = onDropped
			run = () => change({ dispatch: () => Promise.resolve(null) } as unknown as PdfEditSessionModel)
		})

		form.discard()
		form.setDraft(7, { page: 1, text: "Ada" })
		await run()
		dropped()
		await before
		expect(form.draft(7)?.text).toBe("Ada")
	})
})
