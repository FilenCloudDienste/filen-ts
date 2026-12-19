// @vitest-environment jsdom

import { readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { bytesSource } from "@filen/office/core/opc"
import type { DocxRtfDocument, DocxRtfOpen, DocxRtfOpenOptions } from "@filen/office/dom/docx/rtf"
import { RtfDocument, type RtfOpened } from "@/features/preview/components/rtfDocument"
import { linkedFileItem } from "@/tests/fixtures/sdk"
import "@/lib/i18n"

// A password-encrypted OpenDocument text file: the prompt in its place, the password tried where the worker holds the
// document, then the viewer or the editor on what it opened (saves are sealed there again).

const state = vi.hoisted(() => ({
	opens: [] as (string | undefined)[],
	released: 0
}))

function document(): DocxRtfDocument {
	return {
		host: () => {
			throw new Error("no engine in this test")
		},
		bytes: bytesSource(new Uint8Array(0)),
		untranslated: 0,
		gate: [],
		integrity: "verified",
		take: () => Promise.resolve(new Uint8Array([1, 2, 3])),
		macros: false,
		macroPackage: () => Promise.reject(new Error("no macros in this test")),
		prove: () => Promise.resolve([]),
		write: () => Promise.reject(new Error("no writes in this test")),
		convertEdited: () => Promise.reject(new Error("no conversions in this test")),
		release: () => {
			state.released += 1
		}
	}
}

vi.mock("@/features/preview/lib/docxEngine", () => ({
	docxRtf: { open: () => Promise.resolve({ kind: "notRtf" }) },
	docxOdt: {
		open: (_bytes: Uint8Array, options: DocxRtfOpenOptions = {}): Promise<DocxRtfOpen> => {
			state.opens.push(options.password)

			if (options.password === undefined) return Promise.resolve({ kind: "notRtf", lock: "needsPassword" })
			if (options.password !== "filen") return Promise.resolve({ kind: "notRtf", lock: "wrongPassword" })

			return Promise.resolve({ kind: "opened", document: document() })
		}
	}
}))

const ITEM = linkedFileItem("letter.odt", { size: 7419n })
const BYTES = new Uint8Array([9])
const FIXTURES = join(import.meta.dirname, "..", "..", "..", "filen-office", "src", "tests", "fixtures", "odt")

function Shown({ opened }: { opened: RtfOpened }) {
	return (
		<p>
			{opened.editing === undefined ? "viewing" : `editing ${String(opened.editing.docx.length)}`} {opened.integrity ?? "plain"}
		</p>
	)
}

function submit(password: string): void {
	fireEvent.change(screen.getByLabelText("Password", { selector: "input" }), { target: { value: password } })
	fireEvent.click(screen.getByRole("button", { name: "Open" }))
}

afterEach(() => {
	cleanup()
	state.opens = []
	state.released = 0
})

describe("password-encrypted OpenDocument text", () => {
	it("asks for the password before the editor opens, retries a wrong one, then edits", async () => {
		render(
			<RtfDocument
				item={ITEM}
				name="letter.odt"
				bytes={new Uint8Array([9])}
				edit
				format="odt"
				unopened={() => <p>standard viewer</p>}
			>
				{opened => <Shown opened={opened} />}
			</RtfDocument>
		)

		expect(await screen.findByRole("dialog", { name: "Password-protected document" })).toBeTruthy()

		submit("nope")
		expect((await screen.findByRole("alert")).textContent).toBe("That password isn't right. Try again.")

		submit("filen")
		expect(await screen.findByText("editing 3 verified")).toBeTruthy()
		expect(state.opens).toEqual([undefined, "nope", "filen"])
	})

	it("releases the unlocked document when the preview closes", async () => {
		const view = render(
			<RtfDocument
				item={ITEM}
				name="letter.odt"
				bytes={new Uint8Array([9])}
				edit
				format="odt"
			>
				{opened => <Shown opened={opened} />}
			</RtfDocument>
		)

		await screen.findByRole("dialog", { name: "Password-protected document" })
		submit("filen")
		await screen.findByText("editing 3 verified")
		// Held while the editor shows it (its writes and proof need it).
		await new Promise(resolve => setTimeout(resolve, 0))
		expect(screen.getByText("editing 3 verified")).toBeTruthy()
		expect(state.released).toBe(0)
		view.unmount()
		expect(state.released).toBe(1)
	})

	it("switches between viewing and editing on the held document without asking again", async () => {
		const shown = (edit: boolean) => (
			<RtfDocument
				item={ITEM}
				name="letter.odt"
				bytes={BYTES}
				edit={edit}
				format="odt"
			>
				{opened => <Shown opened={opened} />}
			</RtfDocument>
		)
		const view = render(shown(true))

		await screen.findByRole("dialog", { name: "Password-protected document" })
		submit("filen")
		await screen.findByText("editing 3 verified")

		view.rerender(shown(false))
		expect(await screen.findByText("viewing verified")).toBeTruthy()
		view.rerender(shown(true))
		expect(await screen.findByText("editing 3 verified")).toBeTruthy()
		expect(screen.queryByRole("dialog")).toBeNull()
		expect(state.opens).toEqual([undefined, "filen"])
		expect(state.released).toBe(0)

		view.unmount()
		expect(state.released).toBe(1)
	})

	it("probes a file shown only: an encrypted one asks for its password", async () => {
		render(
			<RtfDocument
				item={ITEM}
				name="letter.odt"
				bytes={new Uint8Array(readFileSync(join(FIXTURES, "encrypted-aes-gcm.odt")))}
				edit={false}
				format="odt"
				unopened={() => <p>standard viewer</p>}
			>
				{opened => <Shown opened={opened} />}
			</RtfDocument>
		)

		expect(await screen.findByRole("dialog", { name: "Password-protected document" })).toBeTruthy()
		// Nothing was sent to the worker before the password.
		expect(state.opens).toEqual([])

		submit("filen")
		expect(await screen.findByText("viewing verified")).toBeTruthy()
	})

	it("leaves a file shown only without a password to the viewer", async () => {
		render(
			<RtfDocument
				item={ITEM}
				name="letter.odt"
				bytes={new Uint8Array([0x50, 0x4b, 5, 6, ...new Array<number>(18).fill(0)])}
				edit={false}
				format="odt"
				unopened={() => <p>standard viewer</p>}
			>
				{opened => <Shown opened={opened} />}
			</RtfDocument>
		)

		expect(await screen.findByText("standard viewer")).toBeTruthy()
		expect(state.opens).toEqual([])
	})
})
