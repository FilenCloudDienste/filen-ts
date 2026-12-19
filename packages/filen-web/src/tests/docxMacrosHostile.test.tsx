// @vitest-environment happy-dom
import { useEffect } from "react"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { Integer, ObjectIdentifier, OctetString, Sequence, fromBER } from "asn1js"
import { ExtKeyUsage, RSAPublicKey } from "pkijs"
import { macroButtonParagraph, macroDocm } from "@filen/office/testing/macroDocm"
import type { MacroDocument } from "@/features/office/macros/useMacroDocument"
import type { MacroTriggerShape } from "@/features/office/macros/runController"

// Word documents whose macros try to run on their own (Document_Open, AutoOpen, AutoExec, Auto_Open, AutoClose):
// opening the document, enabling its macros and saving it run nothing, and nothing loads the project into a sandbox
// before a run is asked for. A trigger on a hidden or invisible field is refused; the first real trigger asks first.

const sandbox = vi.hoisted(() => ({ made: 0, procedures: 0, run: 0 }))

vi.mock("@/lib/log", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), warning: vi.fn(), success: vi.fn() }) }))
vi.mock("@/lib/storage/adapter", () => ({
	kvGet: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve(),
	kvKeys: () => Promise.resolve([]),
	kvDeletePrefix: () => Promise.resolve()
}))
// The inspection in this thread (the worker runs the same entry).
vi.mock("@/features/office/macros/inspect", async () => {
	const { inspectMacros } = await import("@filen/office/dom/macros/inspect")
	const der = { asn1js: { Integer, ObjectIdentifier, OctetString, Sequence, fromBER }, pkijs: { ExtKeyUsage, RSAPublicKey } }

	return { inspectMacrosInWorker: (input: Uint8Array) => inspectMacros(input, { der }) }
})
vi.mock("@/features/office/macros/findings", async () => ({
	...(await vi.importActual<typeof import("@/features/office/macros/findings")>("@/features/office/macros/findings")),
	findMacroRefusals: () => Promise.resolve([])
}))
vi.mock("@/features/office/macros/sandboxHost", () => ({
	MacroSandboxHost: class {
		constructor() {
			sandbox.made++
		}

		procedures() {
			sandbox.procedures++

			return Promise.resolve([
				{ index: 0, module: "Module1", name: "Stamp", notRunnable: undefined },
				{ index: 1, module: "ThisDocument", name: "Document_Open", notRunnable: undefined }
			])
		}

		run() {
			sandbox.run++

			return Promise.reject(new Error("no runs here"))
		}

		stop = vi.fn()

		remove = vi.fn()

		dispose = vi.fn()
	}
}))

const { useMacroDocument } = await import("@/features/office/macros/useMacroDocument")
const { DocxMacroHost } = await import("@/features/preview/lib/docxMacroHost")

const UUID = "0b8f6f4e-7c1a-4b6e-9d3e-2a6f1c9e8d70"
const AUTO_RAN = 'ActiveDocument.Content.InsertBefore "AUTO RAN "'
let bytes: Uint8Array<ArrayBuffer>

beforeAll(async () => {
	const docm = await macroDocm({
		modules: [
			{
				name: "ThisDocument",
				kind: "document",
				source: `Attribute VB_Name = "ThisDocument"\r\nPrivate Sub Document_Open()\r\n    ${AUTO_RAN}\r\nEnd Sub\r\nPrivate Sub Document_Close()\r\n    ${AUTO_RAN}\r\nEnd Sub\r\n`
			},
			{
				name: "Module1",
				kind: "standard",
				source: [
					'Attribute VB_Name = "Module1"',
					`Sub AutoOpen()\r\n    ${AUTO_RAN}\r\nEnd Sub`,
					`Sub AutoExec()\r\n    ${AUTO_RAN}\r\nEnd Sub`,
					`Sub Auto_Open()\r\n    ${AUTO_RAN}\r\nEnd Sub`,
					`Sub AutoClose()\r\n    ${AUTO_RAN}\r\nEnd Sub`,
					'Sub Stamp()\r\n    ActiveDocument.Content.InsertBefore "Stamped "\r\nEnd Sub',
					""
				].join("\r\n")
			}
		],
		body: `<w:p><w:r><w:t>Hostile document</w:t></w:r></w:p>${macroButtonParagraph("Module1.Stamp", '"Click to stamp"')}`
	})

	bytes = new Uint8Array(docm)
})

const captured: { macros: MacroDocument | undefined } = { macros: undefined }

function Harness({ host, fileUuid = UUID }: { host: InstanceType<typeof DocxMacroHost>; fileUuid?: string }) {
	const macros = useMacroDocument({
		projectHost: "word",
		fileName: "hostile.docm",
		fileUuid,
		read: () => Promise.resolve({ input: bytes }),
		adapter: host.adapter
	})

	useEffect(() => {
		captured.macros = macros
	})

	return (
		<div style={{ position: "relative" }}>
			{macros.banner}
			{macros.dialogs}
			{macros.layer()}
		</div>
	)
}

const VISIBLE: MacroTriggerShape = {
	hidden: false,
	x: 100,
	y: 100,
	width: 80,
	height: 16,
	area: { x: 0, y: 0, width: 816, height: 1056 },
	fillAlpha: undefined,
	lineAlpha: undefined,
	visibleText: true,
	picture: false
}

afterEach(() => {
	cleanup()
	sandbox.made = 0
	sandbox.procedures = 0
	sandbox.run = 0
	captured.macros = undefined
})

describe("hostile Word macros", () => {
	it("run nothing on open, on enabling or on a save, and load nothing into a sandbox before a run is asked for", async () => {
		const host = new DocxMacroHost()
		const adapter = vi.spyOn(host.adapter, "pauseAutosave")

		const { rerender } = render(<Harness host={host} />)

		fireEvent.click(await screen.findByRole("button", { name: "Enable…" }, { timeout: 5000 }))
		fireEvent.click(await screen.findByRole("button", { name: "Enable" }))
		await screen.findByRole("button", { name: "Run macro…" })

		// A save gives the file a new uuid: the consent follows the saved file (same project), and nothing runs.
		rerender(
			<Harness
				host={host}
				fileUuid="1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d"
			/>
		)
		await act(async () => {
			await new Promise(resolve => setTimeout(resolve, 50))
		})
		expect(screen.getByRole("button", { name: "Run macro…" })).toBeTruthy()
		expect(sandbox.procedures).toBe(0)
		expect(sandbox.run).toBe(0)
		expect(adapter).not.toHaveBeenCalled()
	})

	it("refuse a trigger on a hidden or invisible field and ask before the first real one", async () => {
		const host = new DocxMacroHost()

		render(<Harness host={host} />)

		// Before enabling, a trigger is an ordinary click.
		await screen.findByRole("button", { name: "Enable…" }, { timeout: 5000 })
		expect(await captured.macros?.trigger({ module: "Module1", procedure: "Stamp" }, VISIBLE)).toBe("disabled")

		fireEvent.click(screen.getByRole("button", { name: "Enable…" }))
		fireEvent.click(await screen.findByRole("button", { name: "Enable" }))
		await screen.findByRole("button", { name: "Run macro…" })

		for (const shape of [
			{ ...VISIBLE, hidden: true },
			{ ...VISIBLE, visibleText: false },
			{ ...VISIBLE, width: 0 },
			{ ...VISIBLE, x: 5000 }
		]) {
			expect(await captured.macros?.trigger({ module: "Module1", procedure: "Stamp" }, shape)).toBe("hidden")
		}

		expect(sandbox.procedures).toBe(0)

		let outcome: string | undefined

		await act(async () => {
			outcome = await captured.macros?.trigger({ module: "Module1", procedure: "Stamp" }, VISIBLE)
		})
		expect(outcome).toBe("confirm")
		await waitFor(() => {
			expect(screen.getByRole("alertdialog")).toBeTruthy()
		})
		// Asked, not run.
		expect(sandbox.run).toBe(0)
	})
})
