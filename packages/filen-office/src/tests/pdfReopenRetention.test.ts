// @vitest-environment happy-dom
import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { expect, it } from "vitest"
import { usePdfDocument, type PdfDocumentHandle, type PdfDocumentOptions } from "../react/pdf/usePdfDocument"
import type { PdfDomDocument } from "../react/pdf/types"
import { liveHeap } from "./liveHeap"
import { expectCollected } from "./retained"

// A reopen exists to free memory: the documents before it must not stay reachable from the one shown.

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)

type PdfJs = Parameters<typeof usePdfDocument>[0]

const SOURCE = { kind: "bytes", bytes: new Uint8Array([1]) } as const
const OPTIONS: PdfDocumentOptions = { worker: { kind: "script", src: "/worker.mjs" } }

async function settle(): Promise<void> {
	for (let k = 0; k < 6; k++) await act(() => new Promise(resolve => setTimeout(resolve, 0)))
}

it("lets the documents of earlier reopens go", async () => {
	const documents: WeakRef<PdfDomDocument>[] = []
	// Counted by hand: a mock keeps what it was called on.
	let destroyed = 0
	const pdfjs = {
		GlobalWorkerOptions: { workerSrc: "" },
		getDocument: () => {
			const document = { numPages: 1 } as PdfDomDocument

			documents.push(new WeakRef(document))

			return {
				promise: Promise.resolve(document),
				destroy: () => {
					destroyed++

					return Promise.resolve()
				},
				onPassword: null
			}
		}
	} as unknown as PdfJs
	const latest: { handle: PdfDocumentHandle | null } = { handle: null }

	function Harness(): null {
		latest.handle = usePdfDocument(pdfjs, SOURCE, OPTIONS)

		return null
	}

	// Through Reflect: this test project has no DOM typings.
	const container = Reflect.construct(Reflect.get(globalThis, "DocumentFragment") as new () => DocumentFragment, [])
	const root = createRoot(container)

	act(() => {
		root.render(createElement(Harness))
	})
	await settle()

	for (let reopened = 1; reopened <= 4; reopened++) {
		act(() => {
			latest.handle?.reopen()
		})
		await settle()
		expect(latest.handle?.state.status).toBe("ready")
		expect(documents).toHaveLength(reopened + 1)
		expect(destroyed).toBe(reopened)
	}

	await liveHeap()

	// React may hold the render before the last one, and its document with it.
	for (const document of documents.slice(0, -2)) expectCollected(document)

	act(() => {
		root.unmount()
	})
})
