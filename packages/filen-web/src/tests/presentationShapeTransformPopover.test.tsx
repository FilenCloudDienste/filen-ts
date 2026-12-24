// @vitest-environment jsdom

import { useState } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { toast } from "sonner"
import { slideRef, type DeckOp, type TextBody, type TextSeed } from "@filen/office/core/presentation"
import type { CommandResult } from "@filen/office/dom/presentation"
import "@/lib/i18n"
import { registerAssistantTransformer } from "@/features/assistant/store/assistantTransform"
import { useAssistantStore } from "@/features/assistant/store/useAssistantStore"
import { ShapeTransformPopover, type ShapeTransformRequest } from "@/features/presentation/components/shapeTransformPopover"
import { readShapeTexts } from "@/features/presentation/lib/shapeTextTransform"

// The whole-box transform once the slide changed under it: Accept all refuses, and Try again reads the boxes again
// (the open body's typing sent first), so its result can be applied.

vi.mock("sonner", () => ({ toast: vi.fn() }))

const SLIDE = slideRef(4)
const NOTHING = "There's no text here the assistant can change."

function body(text: string): TextBody {
	return { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text, rPr: {} }] }] }
}

let texts: Map<number, string>
let sent: string[]
let unregister: () => void
let commands: DeckOp[]
// What an open body holds, sent to the deck by the next flush.
let typed: (() => void) | undefined
let hold: Promise<void> | undefined

const session = {
	textSeed: async (shape: { id: number }): Promise<TextSeed> => {
		await hold

		const text = texts.get(shape.id)

		if (text === undefined) throw new Error("notFound")

		return { body: body(text) } as unknown as TextSeed
	}
}

function Host({ initial, onClose }: { initial: ShapeTransformRequest; onClose: () => void }) {
	const [request, setRequest] = useState<ShapeTransformRequest | null>(initial)

	return request === null ? null : (
		<ShapeTransformPopover
			request={request}
			session={session}
			command={op => {
				commands.push(op)

				return Promise.resolve({ ok: true, revision: 1, dirty: true } as CommandResult)
			}}
			flush={() => {
				typed?.()
				typed = undefined

				return Promise.resolve()
			}}
			anchor={() => new DOMRect()}
			onReread={setRequest}
			onClose={() => {
				setRequest(null)
				onClose()
			}}
		/>
	)
}

async function settle(): Promise<void> {
	await act(async () => {
		await new Promise(resolve => setTimeout(resolve, 0))
	})
}

async function show(): Promise<ReturnType<typeof vi.fn>> {
	const targets = [...texts.keys()].map(id => ({ shape: { slide: SLIDE, id }, body: "shape" as const }))
	const read = await readShapeTexts(session, targets, "rewrite")
	const onClose = vi.fn()

	if (!read.ok) throw new Error("not read")

	render(
		<Host
			initial={{ targets, items: read.items, skipped: read.skipped, kind: "rewrite", language: "en" }}
			onClose={onClose}
		/>
	)
	await settle()

	return onClose
}

async function click(name: RegExp): Promise<void> {
	fireEvent.click(screen.getByRole("button", { name }))
	await settle()
}

beforeEach(() => {
	texts = new Map([
		[1, "One"],
		[2, "Two"],
		[3, ""]
	])
	sent = []
	commands = []
	typed = undefined
	hold = undefined
	vi.mocked(toast).mockClear()
	unregister = registerAssistantTransformer({
		run: request => {
			sent.push(request.text)

			return Promise.resolve({ ok: true, text: `${request.text}!`, truncated: false, foreignLinks: [] })
		},
		shutdown: () => undefined
	})
	useAssistantStore.setState({ modelState: { kind: "ready", model: { id: "m", name: "Model", sizeBytes: 1 } } })
})

afterEach(() => {
	unregister()
	cleanup()
})

describe("ShapeTransformPopover", () => {
	it("keeps the texts it read for a Try again while nothing changed", async () => {
		await show()
		expect(sent).toEqual(["One", "Two"])
		await click(/Try again/)
		expect(sent).toEqual(["One", "Two", "One", "Two"])
		await click(/Accept all/)
		expect(commands).toHaveLength(1)
	})

	it("Try again after a change reads every box again, the skipped ones too, and applies the new result", async () => {
		const onClose = await show()

		// Typing still in the open body when Accept is pressed, and more of it before Try again.
		typed = () => texts.set(1, "One edited")
		await click(/Accept all/)
		expect(screen.getByRole("alert").textContent).toContain("The slide changed since you asked")
		expect(commands).toEqual([])

		sent = []
		typed = () => {
			texts.set(1, "One edited twice")
			texts.set(3, "Three")
		}
		await click(/Try again/)
		// One run, on the new texts only, in the slide's order.
		expect(sent).toEqual(["One edited twice", "Two", "Three"])
		expect(screen.queryByRole("alert")).toBeNull()
		expect(screen.queryByText(/Not changed/)).toBeNull()

		await click(/Accept all/)
		expect(commands).toHaveLength(1)

		const op = commands[0]

		expect(op?.family === "batch" ? op.ops : []).toMatchObject([
			{ kind: "setText", target: { id: 1 }, body: { paragraphs: [{ runs: [{ text: "One edited twice!" }] }] } },
			{ kind: "setText", target: { id: 2 }, body: { paragraphs: [{ runs: [{ text: "Two!" }] }] } },
			{ kind: "setText", target: { id: 3 }, body: { paragraphs: [{ runs: [{ text: "Three!" }] }] } }
		])
		expect(onClose).toHaveBeenCalledTimes(1)
	})

	it("closes and says so when no box holds text any more", async () => {
		const onClose = await show()

		texts.set(1, "")
		texts.delete(2)
		await click(/Accept all/)
		sent = []
		await click(/Try again/)
		expect(onClose).toHaveBeenCalledTimes(1)
		expect(toast).toHaveBeenCalledWith(NOTHING)
		expect(sent).toEqual([])
	})

	it("takes no second press while it reads, and drops what it read once closed", async () => {
		const onClose = await show()

		texts.set(1, "")
		texts.set(2, "")
		await click(/Accept all/)

		let release: () => void = () => undefined

		hold = new Promise(resolve => {
			release = resolve
		})
		sent = []
		await click(/Try again/)
		expect(screen.getByRole("button", { name: /Try again/ })).toHaveProperty("disabled", true)
		expect(screen.getByRole("button", { name: /Accept all/ })).toHaveProperty("disabled", true)
		await click(/Discard/)
		release()
		await settle()
		expect(onClose).toHaveBeenCalledTimes(1)
		expect(toast).not.toHaveBeenCalled()
		expect(sent).toEqual([])
	})
})
