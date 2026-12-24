// @vitest-environment happy-dom

import { useState } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { slideRef, type DeckOp } from "@filen/office/core/presentation"
import "@/lib/i18n"
import { assistant } from "@/locales/en/assistant"
import { registerAssistantNotesWriter } from "@/features/assistant/store/assistantTransform"
import { useAssistantStore } from "@/features/assistant/store/useAssistantStore"
import type { AssistantNotesOutcome, AssistantNotesRequest } from "@/features/assistant/types"
import { createShapeSelection, createTextEditing } from "@filen/office/react/presentation"
import { NotesDraft } from "@/features/presentation/components/notesDraft"
import { PresentationNotesPane } from "@/features/presentation/components/notesPane"
import type { PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"

// Speaker notes drafted from a slide: the slide's text read once from the worker (no edit state), the draft shown,
// Accept writes it as one setNotes; a draft with a number the slide does not hold cannot be added. Focus is the
// draft's only where it was lost with what started it, and the notes' again once the draft is over.

vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))

const MODEL = { id: "m", name: "Model", sizeBytes: 1 }
const SLIDE = slideRef(7)
let outcome: AssistantNotesOutcome
let seen: AssistantNotesRequest[] = []
let unregister: () => void
// What a draft waits for before it settles (undefined: it settles at once).
let held: Promise<void> | undefined

beforeEach(() => {
	seen = []
	held = undefined
	unregister = registerAssistantNotesWriter({
		run: async request => {
			seen.push(request)
			request.onText(outcome.ok ? outcome.text : "")
			await held

			return outcome
		},
		shutdown: () => undefined
	})
	useAssistantStore.setState({ modelState: { kind: "ready", model: MODEL } })
})

afterEach(() => {
	unregister()
	cleanup()
})

function mount() {
	const commands: DeckOp[] = []
	const text = vi.fn(() => Promise.resolve({ slides: [{ index: 2, text: "Q3 results\nRevenue +12 %", notes: "" }], truncated: false }))
	const editor = {
		session: { text },
		command: (op: DeckOp) => {
			commands.push(op)

			return Promise.resolve({ ok: true, revision: 1, dirty: true })
		}
	} as unknown as PresentationRibbonEditor
	const onClose = vi.fn()

	render(
		<NotesDraft
			editor={editor}
			slide={SLIDE}
			index={2}
			notesEmpty
			onClose={onClose}
		/>
	)

	return { commands, text, onClose }
}

describe("the speaker notes draft", () => {
	it("drafts from the slide's text and adds the draft as the slide's notes", async () => {
		outcome = { ok: true, text: "Revenue grew 12 percent.\nThanks.", truncated: false, foreignLinks: [], foreignNumbers: [] }

		const { commands, text, onClose } = mount()

		expect(await screen.findByText(/Revenue grew 12 percent/u)).toBeTruthy()
		expect(text).toHaveBeenCalledWith(2, 2, expect.any(Number))
		expect(seen[0]?.slideText).toBe("Q3 results\nRevenue +12 %")

		const accept = screen.getByRole("button", { name: new RegExp(assistant.assistantTransformAccept, "u") })

		await waitFor(() => {
			expect((accept as HTMLButtonElement).disabled).toBe(false)
		})
		fireEvent.click(accept)
		await waitFor(() => {
			expect(onClose).toHaveBeenCalled()
		})
		expect(commands).toEqual([
			{
				family: "notes",
				kind: "setNotes",
				slide: SLIDE,
				body: {
					bodyPr: {},
					paragraphs: [
						{ pPr: {}, runs: [{ kind: "r", text: "Revenue grew 12 percent.", rPr: {} }] },
						{ pPr: {}, runs: [{ kind: "r", text: "Thanks.", rPr: {} }] }
					]
				}
			}
		])
	})

	it("keeps a draft with a number the slide does not hold from being added", async () => {
		outcome = { ok: true, text: "Revenue grew 40 percent.", truncated: false, foreignLinks: [], foreignNumbers: ["40"] }

		const { commands } = mount()

		expect(await screen.findByRole("alert")).toBeTruthy()
		expect(screen.getByRole<HTMLButtonElement>("button", { name: new RegExp(assistant.assistantTransformAccept, "u") }).disabled).toBe(
			true
		)
		expect(commands).toEqual([])
	})

	it.each(["model-unavailable", "cancelled"] as const)("states a draft that ended as %s with the model still startable", async error => {
		outcome = { ok: false, error }
		useAssistantStore.setState({ modelState: { kind: "downloaded", model: MODEL, idleUnloaded: false } })
		mount()

		expect(await screen.findByText(assistant.assistantTransformFailed)).toBeTruthy()
		expect(screen.getByRole("button", { name: assistant.assistantTransformTryAgain })).toBeTruthy()
	})
})

const GOOD: AssistantNotesOutcome = {
	ok: true,
	text: "Revenue grew 12 percent.",
	truncated: false,
	foreignLinks: [],
	foreignNumbers: []
}

function holdDraft(): () => Promise<void> {
	let release = (): void => undefined

	held = new Promise(resolve => {
		release = resolve
	})

	return async () => {
		await act(async () => {
			release()
			await held
		})
	}
}

function draftGroup(): HTMLElement {
	return screen.getByRole("group", { name: assistant.assistantNotesDraftLabel })
}

function button(label: string): HTMLButtonElement {
	return screen.getByRole<HTMLButtonElement>("button", { name: new RegExp(label, "u") })
}

describe("the speaker notes draft's focus", () => {
	it("takes the focus lost with what started it, so Escape discards it, then hands it to Accept", async () => {
		outcome = GOOD

		const settle = holdDraft()
		const { onClose } = mount()

		expect(document.activeElement).toBe(draftGroup())
		// fireEvent answers false for a prevented event: the file behind it stays open.
		expect(fireEvent.keyDown(draftGroup(), { key: "Escape" })).toBe(false)
		expect(onClose).toHaveBeenCalledTimes(1)

		await settle()
		await waitFor(() => {
			expect(document.activeElement).toBe(button(assistant.assistantTransformAccept))
		})
	})

	it("leaves focus the user moved meanwhile where it is", async () => {
		outcome = GOOD

		const title = document.createElement("input")

		document.body.append(title)

		const settle = holdDraft()

		mount()
		title.focus()
		await settle()
		await waitFor(() => {
			expect(button(assistant.assistantTransformAccept).disabled).toBe(false)
		})
		expect(document.activeElement).toBe(title)
		cleanup()

		// Nor does one that mounts (the notes shown again) take it.
		mount()
		expect(document.activeElement).toBe(title)
		title.remove()
	})

	it("keeps focus through Try again, whose button is disabled while it writes", async () => {
		outcome = { ...GOOD, truncated: true }
		mount()
		await waitFor(() => {
			expect(button(assistant.assistantTransformTryAgain).disabled).toBe(false)
		})

		const settle = holdDraft()

		outcome = GOOD
		button(assistant.assistantTransformTryAgain).focus()
		fireEvent.click(button(assistant.assistantTransformTryAgain))
		expect(document.activeElement).toBe(draftGroup())

		await settle()
		await waitFor(() => {
			expect(document.activeElement).toBe(button(assistant.assistantTransformAccept))
		})
	})

	it("keeps focus as the model's download starts, whose button goes away", () => {
		const model = { ...MODEL, sizeBytes: 100 }

		useAssistantStore.setState({ modelState: { kind: "not-downloaded", model } })

		const { onClose } = mount()

		button("Download").focus()
		act(() => {
			useAssistantStore.setState({ modelState: { kind: "downloading", model, receivedBytes: 0, waiting: false, resumed: false } })
		})
		expect(document.activeElement).toBe(draftGroup())
		expect(fireEvent.keyDown(draftGroup(), { key: "Escape" })).toBe(false)
		expect(onClose).toHaveBeenCalledTimes(1)
	})

	it("starts from the empty notes and gives focus back to them once discarded", async () => {
		outcome = GOOD

		const settle = holdDraft()
		const slide = {
			ref: SLIDE,
			index: 2,
			revision: 1,
			hidden: false,
			background: {},
			layers: [],
			notesText: "",
			animated: false
		} as unknown as NonNullable<PresentationRibbonEditor["render"]>
		const editor = {
			info: { slides: [], editable: true },
			render: slide,
			selection: createShapeSelection(),
			text: createTextEditing(),
			session: {
				text: () => Promise.resolve({ slides: [{ index: 2, text: "Q3 results", notes: "" }], truncated: false }),
				review: () => Promise.resolve({ slide: SLIDE, format: "modern", comments: [], notesText: "", can: {} })
			},
			command: () => Promise.resolve({ ok: true, revision: 1, dirty: true })
		} as unknown as PresentationRibbonEditor

		function Pane() {
			const [active, setActive] = useState(false)

			return (
				<PresentationNotesPane
					text=""
					phone={false}
					collapsed={false}
					onCollapsedChange={() => undefined}
					editor={editor}
					draft={{
						active,
						onStart: () => {
							setActive(true)
						},
						onClose: () => {
							setActive(false)
						}
					}}
				/>
			)
		}

		render(<Pane />)

		const start = await screen.findByRole("button", { name: assistant.assistantNotesDraft })

		start.focus()
		fireEvent.click(start)
		expect(document.activeElement).toBe(draftGroup())

		fireEvent.click(button(assistant.assistantTransformDiscard))

		const notes = (await screen.findByText("Click to add notes")).closest("[tabindex='0']")

		expect(notes).not.toBeNull()
		await waitFor(() => {
			expect(document.activeElement).toBe(notes)
		})
		await settle()
	})
})
