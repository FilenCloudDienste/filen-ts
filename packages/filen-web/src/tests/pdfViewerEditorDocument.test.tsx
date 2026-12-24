// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import "@/lib/i18n"
import { registerAllActions } from "@/lib/keymap/actions"
import type { PdfEditSwap } from "@/features/pdf/session/swap"
import type { DriveItem } from "@/features/drive/lib/item"
import { linkedFileItem } from "@/tests/fixtures/sdk"
import { createTestQueryClient, queryClientWrapper } from "@/tests/testQueryClient"

// The PDF viewer mounting its source while the editor already has the document (back from the signed version, a lost
// range port): the editor's document shows without pdf.js opening the file, against a stand-in pdf.js that rejects a
// document destroyed before it loaded as pdf.js does, and a stand-in engine.

interface Range {
	readonly status: "success" | "error"
	readonly source: unknown
	readonly refetch: () => void
}

const { documents, engine, editor, port } = vi.hoisted(() => {
	const listeners = new Set<() => void>()
	const read = (_offset: number, length: number): Promise<Uint8Array> => Promise.resolve(new Uint8Array(length))
	const range: Range = { status: "success", source: { kind: "ranges", length: 10_000, read }, refetch: () => undefined }
	const port = {
		opened: 0,
		current: range,
		range,
		listeners,
		set: (next: Range): void => {
			port.current = next

			for (const listener of listeners) listener()
		}
	}

	return {
		// The documents pdf.js opened; while `held`, they load only when the test says so.
		documents: { opened: 0, held: false, load: [] as (() => void)[] },
		// While `held`, the engine opens only when the test says so.
		engine: { held: false, open: [] as (() => void)[], fields: [] as unknown[] },
		editor: { swap: null as PdfEditSwap | null },
		port
	}
})

const STATE = {
	revision: 0,
	pageCount: 3,
	dirty: false,
	canUndo: false,
	canRedo: false,
	undoLabel: null,
	redoLabel: null,
	changes: [],
	versions: 1,
	signatures: { fields: [] },
	restrictions: { owner: true, edit: true, annotate: true, form: true, assemble: true, print: true },
	tools: { content: null },
	encryption: { method: "None", access: "owner" },
	security: { pending: null },
	form: { kind: "none" },
	redacting: false,
	tagged: false,
	ownFile: false
}

// The verifier's report: a signature later changes followed, or none it can match without pdf.js's own reading.
function report(fields: unknown): unknown {
	return {
		revisions: 2,
		dss: false,
		signatures: [
			{
				field: "Signature1",
				page: 0,
				rect: [0, 0, 10, 10],
				kind: "signature",
				subFilter: "ETSI.CAdES.detached",
				state: fields === null ? "unverifiable" : "changed",
				invalidReason: null,
				unverifiableReason: fields === null ? "parserMismatch" : null,
				changes: fields === null ? null : { allowed: true, kinds: ["annotation"] },
				signedLength: 4,
				revision: 1,
				signer: null,
				chain: [],
				name: "Ada",
				reason: null,
				location: null,
				contactInfo: null,
				claimedTime: null,
				timestampTime: null,
				certification: null,
				digest: "SHA-256",
				algorithm: "RSA 2048",
				expiredAtClaimedTime: false,
				notYetValidAtClaimedTime: false
			}
		]
	}
}

function fakeEngine(): unknown {
	let revision = 0
	const call = (op: string, args: { fields?: unknown }): Promise<unknown> => {
		switch (op) {
			case "state":
				return Promise.resolve(STATE)
			case "dispatch":
				return Promise.resolve({
					pages: [0],
					state: { ...STATE, revision: ++revision, dirty: true, canUndo: true },
					widgets: []
				})
			case "verifySignatures":
				engine.fields.push(args.fields)

				return Promise.resolve(report(args.fields))
			default:
				return new Promise(() => undefined)
		}
	}

	return {
		client: { call, queued: (op: string, args: object) => ({ promise: call(op, args), cancel: () => undefined }) },
		opened: { status: "open", access: "none", document: { encryption: "None" } },
		close: () => Promise.resolve({ heapBytes: 0 })
	}
}

vi.mock("@/features/pdf/session/engineWorker", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/pdf/session/engineWorker")>()),
	openPdfEngine: (options: { role: string }) =>
		engine.held && options.role === "edit"
			? new Promise(resolve => {
					engine.open.push(() => {
						resolve(fakeEngine())
					})
				})
			: Promise.resolve(fakeEngine())
}))

vi.mock("@/features/pdf/session/usePdfEdit", async importOriginal => {
	const actual = await importOriginal<typeof import("@/features/pdf/session/usePdfEdit")>()

	return {
		...actual,
		usePdfEdit: (...args: Parameters<typeof actual.usePdfEdit>) => {
			const view = actual.usePdfEdit(...args)

			editor.swap = view.swap

			return view
		}
	}
})

vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvKeys: () => Promise.resolve([]),
	kvDelete: () => Promise.resolve(),
	kvGet: () => Promise.resolve(null),
	kvHas: () => Promise.resolve(false),
	kvEntriesJson: () => Promise.resolve([]),
	kvEntriesJsonInSlices: () => Promise.resolve([]),
	kvDeletePrefix: () => Promise.resolve(),
	kvDeleteIfAt: () => Promise.resolve([]),
	isMissingStorageMethod: () => false
}))

vi.mock("@/features/preview/hooks/usePreviewRangeSource", async () => {
	const { useEffect, useSyncExternalStore } = await import("react")

	return {
		usePreviewRangeSource: () => {
			useEffect(() => {
				port.opened++
			}, [])

			return useSyncExternalStore(
				listener => {
					port.listeners.add(listener)

					return () => {
						port.listeners.delete(listener)
					}
				},
				() => port.current
			)
		}
	}
})

vi.mock("@/features/preview/hooks/usePreviewBytes", () => {
	const result = { status: "success", bytes: new Uint8Array(8), refetch: () => undefined }

	return { usePreviewBytes: () => result }
})

function fakePage(): unknown {
	return {
		getViewport: () => ({ width: 100, height: 100, convertToViewportPoint: (x: number, y: number) => [x, y] }),
		render: () => ({ promise: Promise.resolve(), cancel: () => undefined }),
		cleanup: () => true,
		streamTextContent: () => [],
		getTextContent: () => Promise.resolve({ items: [] }),
		getAnnotations: () => Promise.resolve([]),
		userUnit: 1,
		rotate: 0
	}
}

vi.mock("pdfjs-dist", () => ({
	GlobalWorkerOptions: { workerSrc: "" },
	PDFDataRangeTransport: class {
		requestDataRange: (begin: number, end: number) => void = () => undefined
		onDataRange(): void {
			// Nothing asks for a range.
		}
	},
	TextLayer: class {
		readonly textDivs: HTMLElement[] = []
		readonly textContentItemsStr: string[] = []

		render(): Promise<void> {
			return Promise.resolve()
		}

		update(): void {
			// No text to lay out again.
		}

		cancel(): void {
			// Renders at once.
		}

		static cleanup(): void {
			// No measuring canvases.
		}
	},
	getDocument: () => {
		let destroyed = false
		const { promise, resolve, reject } = Promise.withResolvers<unknown>()
		const load = (): void => {
			if (destroyed) reject(new Error("Loading aborted"))
			else
				resolve({
					numPages: 3,
					getPage: () => Promise.resolve(fakePage()),
					getDestination: () => Promise.resolve(null),
					getPageIndex: () => Promise.resolve(0),
					getOutline: () => Promise.resolve(null),
					getMetadata: () => Promise.resolve({ info: {} }),
					getSignatures: () => Promise.resolve([{ fieldName: "Signature1", byteRange: [0, 1, 2, 2] }])
				})
		}

		documents.opened++

		if (documents.held) documents.load.push(load)
		else setTimeout(load, 0)

		return {
			promise,
			destroy: () => {
				destroyed = true

				return Promise.resolve()
			}
		}
	}
}))

class FakeIntersectionObserver {
	observe(): void {
		// Nothing scrolls.
	}

	unobserve(): void {
		// Nothing scrolls.
	}

	disconnect(): void {
		// Nothing scrolls.
	}
}

const { PdfViewer } = await import("@/features/preview/components/pdfViewer")

registerAllActions()

const HOST = { writable: true, onDirtyChange: () => undefined, saveRef: { current: null }, onSave: () => false }

function file(size: bigint): DriveItem {
	return linkedFileItem("signed.pdf", {
		uuid: "aaaaaaaa-0000-0000-0000-000000000003",
		mime: { Decrypted: "application/pdf" },
		size
	})
}

const SIZES = [
	{ kind: "buffered", size: 8n },
	{ kind: "ranged", size: 300n * 1024n * 1024n }
] as const

function signatureState(): string | null {
	return document.querySelector("[data-state][data-tone]")?.getAttribute("data-state") ?? null
}

async function mount(size: bigint): Promise<void> {
	render(
		<PdfViewer
			item={file(size)}
			alt="signed.pdf"
			editing={HOST}
		/>,
		{ wrapper: queryClientWrapper(createTestQueryClient()) }
	)
	await screen.findByRole("button", { name: "View signed version" })
}

function edit(): void {
	act(() => {
		editor.swap?.edit(session => session.dispatch("forms.reset", {}))
	})
}

async function editing(): Promise<void> {
	await waitFor(() => {
		expect(editor.swap?.getSnapshot().kind).toBe("editing")
	})
	await screen.findByRole("button", { name: "Undo" })
}

async function toSignedVersion(): Promise<void> {
	fireEvent.click(screen.getByRole("button", { name: "View signed version" }))
	await screen.findByRole("button", { name: "Back to current version" })
}

beforeEach(() => {
	documents.opened = 0
	documents.held = false
	documents.load = []
	engine.held = false
	engine.open = []
	engine.fields = []
	port.opened = 0
	port.current = port.range
	vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver)
	Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: () => undefined })
})

afterEach(() => {
	cleanup()
})

// The first test loads the whole viewer, which takes seconds on a busy machine.
describe.each(SIZES)("PdfViewer with the document in the editor ($kind)", { timeout: 30_000 }, ({ kind, size }) => {
	it("goes back from the signed version to the edited document without opening pdf.js again", async () => {
		await mount(size)
		edit()
		await editing()
		await toSignedVersion()

		const before = { documents: documents.opened, ports: port.opened }

		fireEvent.click(screen.getByRole("button", { name: "Back to current version" }))

		expect(await screen.findByRole("button", { name: "Undo" })).toBeTruthy()
		await waitFor(() => {
			expect(signatureState()).toBe("changedAllowed")
		})
		expect(screen.queryByText("This PDF couldn't be rendered.")).toBeNull()
		expect(documents.opened).toBe(before.documents)
		expect(port.opened).toBe(before.ports)

		// Checked against the signatures pdf.js read, a further change included.
		edit()
		await act(() => new Promise(resolve => setTimeout(resolve, 20)))
		expect(signatureState()).toBe("changedAllowed")
		expect(engine.fields).not.toContain(null)
	})

	it("opens pdf.js again once the edits are discarded there", async () => {
		await mount(size)
		edit()
		await editing()
		await toSignedVersion()
		fireEvent.click(screen.getByRole("button", { name: "Back to current version" }))
		await screen.findByRole("button", { name: "Undo" })

		const before = documents.opened

		act(() => {
			editor.swap?.close()
		})
		await waitFor(() => {
			expect(signatureState()).toBe("changedAllowed")
		})
		expect(documents.opened).toBe(before + 1)
		expect(screen.queryByRole("button", { name: "Undo" })).toBeNull()
		expect(screen.getByRole("tab", { name: "Home" })).toBeTruthy()
	})

	it("shows the editor's document when it is ready before pdf.js is back", async () => {
		await mount(size)
		engine.held = true
		edit()
		// The editor reads the document's facts before the view goes.
		await act(() => new Promise(resolve => setTimeout(resolve, 0)))
		await toSignedVersion()
		documents.held = true
		fireEvent.click(screen.getByRole("button", { name: "Back to current version" }))
		await act(async () => {
			for (const open of engine.open) open()
			await Promise.resolve()
		})
		await editing()
		await act(async () => {
			for (const load of documents.load) load()
			await new Promise(resolve => setTimeout(resolve, 0))
		})

		expect(screen.queryByText("This PDF couldn't be rendered.")).toBeNull()
		expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy()
	})

	it("keeps pdf.js's view when the editor takes over in place", async () => {
		await mount(size)

		const pages = document.querySelector('[data-page="1"]')

		expect(pages).not.toBeNull()
		edit()
		await editing()
		expect(document.querySelector('[data-page="1"]')).toBe(pages)
		expect(documents.opened).toBe(1)
	})

	if (kind === "ranged") {
		it("keeps the edited document on screen when the range port is lost", async () => {
			await mount(size)
			edit()
			await editing()
			act(() => {
				port.set({ ...port.range, status: "error" })
			})

			expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy()

			act(() => {
				port.set({ ...port.range })
			})
			await act(() => new Promise(resolve => setTimeout(resolve, 20)))
			expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy()
			expect(documents.opened).toBe(1)
		})
	}
})
