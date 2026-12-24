import * as pdfjsNode from "pdfjs-dist/legacy/build/pdf.mjs"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
	classifyPdfError,
	openPdf,
	pdfDocumentParams,
	PdfReadError,
	type PdfDocument,
	type PdfJs,
	type PdfRangeTransport
} from "../dom/pdf/index"
import { isNonAppleWebKit } from "../dom/pdf/open"
import { buildSyntheticPdf } from "./pdfWriteFixtures"

interface FakeTask {
	params: unknown
	onPassword: unknown
	resolve: (document: PdfDocument) => void
	reject: (error: unknown) => void
	destroy: ReturnType<typeof vi.fn>
}

const transports: FakeTransport[] = []

class FakeTransport implements PdfRangeTransport {
	readonly length: number
	readonly ranges: [number, Uint8Array | null][] = []

	constructor(length: number) {
		this.length = length
		transports.push(this)
	}

	requestDataRange(_begin: number, _end: number): void {
		throw new Error("not replaced")
	}

	onDataRange(begin: number, chunk: Uint8Array | null): void {
		this.ranges.push([begin, chunk])
	}

	abort(): void {
		// Nothing to abort.
	}
}

function fakePdfJs(): { pdfjs: PdfJs; tasks: FakeTask[]; transports: FakeTransport[] } {
	const tasks: FakeTask[] = []

	transports.length = 0

	const pdfjs: PdfJs = {
		GlobalWorkerOptions: { workerSrc: "" },
		PDFDataRangeTransport: FakeTransport,
		getDocument(params) {
			let resolve: (document: PdfDocument) => void = () => undefined
			let reject: (error: unknown) => void = () => undefined
			const promise = new Promise<PdfDocument>((yes, no) => {
				resolve = yes
				reject = no
			})
			const task = { params, onPassword: null as unknown, resolve, reject, destroy: vi.fn(() => Promise.resolve()), promise }

			tasks.push(task)

			return task
		}
	}

	return { pdfjs, tasks, transports }
}

const DOCUMENT: PdfDocument = {
	numPages: 1,
	getPage: () => Promise.reject(new Error("unused")),
	getDestination: () => Promise.resolve(null),
	getPageIndex: () => Promise.resolve(0),
	getOutline: () => Promise.resolve(null),
	getMetadata: () => Promise.resolve({ info: {} })
}

const SCRIPT = { kind: "script", src: "/pdf.worker.mjs" } as const

function only<T>(list: readonly T[]): T {
	expect(list).toHaveLength(1)

	return list[0] as T
}

afterEach(() => {
	Reflect.deleteProperty(globalThis, "pdfjsWorker")
})

describe("pdf document parameters", () => {
	it("pins XFA off and logs errors only, with no base URL or password", () => {
		const params = pdfDocumentParams({ kind: "bytes", bytes: new Uint8Array([1]) }, { kind: "none" }, {})

		expect(params.enableXfa).toBe(false)
		expect(params.verbosity).toBe(0)
		expect("docBaseUrl" in params).toBe(false)
		expect("password" in params).toBe(false)
	})

	it("hands pdf.js a copy of the bytes, as it transfers and detaches what it is given", () => {
		const bytes = new Uint8Array([1, 2, 3])
		const params = pdfDocumentParams({ kind: "bytes", bytes }, { kind: "none" }, {})

		expect(params.data).toEqual(bytes)
		expect(params.data?.buffer).not.toBe(bytes.buffer)
	})

	it("serves inline assets without fetching, with the bundled standard fonts", async () => {
		const read = vi.fn((kind: string, filename: string) => Promise.resolve(new TextEncoder().encode(`${kind}/${filename}`)))
		const params = pdfDocumentParams({ kind: "bytes", bytes: new Uint8Array(1) }, { kind: "inline", read }, {})
		const Factory = params.BinaryDataFactory as new (urls: object) => {
			fetch(request: { kind: string; filename: string }): Promise<Uint8Array>
		}
		const factory = new Factory({ cMapUrl: null })

		expect(new TextDecoder().decode(await factory.fetch({ kind: "wasmUrl", filename: "jbig2.wasm" }))).toBe("wasmUrl/jbig2.wasm")
		expect(params.useWorkerFetch).toBe(false)
		expect(params.useSystemFonts).toBe(false)
	})

	it("passes asset directories and limits through", () => {
		const params = pdfDocumentParams(
			{ kind: "bytes", bytes: new Uint8Array(1) },
			{ kind: "urls", cMapUrl: "/cmaps/", standardFontDataUrl: "/fonts/", wasmUrl: "/wasm/" },
			{ maxImageSize: 80_000_000, canvasMaxAreaInBytes: 1024 }
		)

		expect(params).toMatchObject({
			cMapUrl: "/cmaps/",
			cMapPacked: true,
			standardFontDataUrl: "/fonts/",
			wasmUrl: "/wasm/",
			maxImageSize: 80_000_000,
			canvasMaxAreaInBytes: 1024
		})
		expect(params.useWorkerFetch).toBeUndefined()
	})

	it("turns OffscreenCanvas off on WebKit outside Apple platforms only", () => {
		const agents = {
			linuxWebKit: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
			epiphany:
				"Mozilla/5.0 (X11; Ubuntu; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15 Epiphany/605.1.15",
			macSafari:
				"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
			iPhone: "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1",
			iPad: "Mozilla/5.0 (iPad; CPU OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1",
			linuxChrome: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
			headlessChrome: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/142.0.0.0 Safari/537.36",
			windowsEdge:
				"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36 Edg/142.0.0.0",
			linuxFirefox: "Mozilla/5.0 (X11; Linux x86_64; rv:145.0) Gecko/20100101 Firefox/145.0"
		}
		const offscreen = (userAgent: string): boolean | undefined => {
			vi.stubGlobal("navigator", { userAgent })

			try {
				return pdfDocumentParams({ kind: "bytes", bytes: new Uint8Array(1) }, { kind: "none" }, {}).isOffscreenCanvasSupported
			} finally {
				vi.unstubAllGlobals()
			}
		}

		expect(isNonAppleWebKit(agents.linuxWebKit)).toBe(true)
		expect(isNonAppleWebKit(agents.epiphany)).toBe(true)
		expect(offscreen(agents.linuxWebKit)).toBe(false)

		for (const agent of [
			agents.macSafari,
			agents.iPhone,
			agents.iPad,
			agents.linuxChrome,
			agents.headlessChrome,
			agents.windowsEdge,
			agents.linuxFirefox
		]) {
			expect(isNonAppleWebKit(agent)).toBe(false)
			expect(offscreen(agent)).toBeUndefined()
		}
	})

	it("turns streaming and read-ahead off together for a ranged source", () => {
		const params = pdfDocumentParams(
			{ kind: "ranges", length: 10, read: () => Promise.resolve(new Uint8Array(1)) },
			{ kind: "none" },
			{}
		)

		expect(params).toMatchObject({ disableStream: true, disableAutoFetch: true, rangeChunkSize: 256 * 1024 })
		expect(params.data).toBeUndefined()
	})
})

describe("openPdf", () => {
	it("points pdf.js at the worker script", () => {
		const { pdfjs } = fakePdfJs()

		openPdf(pdfjs, { kind: "bytes", bytes: new Uint8Array(1) }, { worker: SCRIPT, onPassword: () => undefined })

		expect(pdfjs.GlobalWorkerOptions.workerSrc).toBe("/pdf.worker.mjs")
	})

	it("hands pdf.js the host's shared worker and leaves the worker script alone", () => {
		const { pdfjs, tasks } = fakePdfJs()
		const worker = { shared: true }

		openPdf(pdfjs, { kind: "bytes", bytes: new Uint8Array(1) }, { worker: { kind: "shared", worker }, onPassword: () => undefined })

		expect(Reflect.get(tasks[0]?.params as object, "worker")).toBe(worker)
		expect(pdfjs.GlobalWorkerOptions.workerSrc).toBe("")
	})

	it("refuses the in-thread worker when the host did not load pdf.js's worker module", async () => {
		const { pdfjs, tasks } = fakePdfJs()
		const opening = openPdf(
			pdfjs,
			{ kind: "bytes", bytes: new Uint8Array(1) },
			{ worker: { kind: "inThread" }, onPassword: () => undefined }
		)

		await expect(opening.promise.catch(classifyPdfError)).resolves.toEqual({ type: "error", kind: "workerUnavailable" })
		expect(tasks).toHaveLength(0)
	})

	it("opens with the in-thread worker once the worker module is loaded", () => {
		const { pdfjs, tasks } = fakePdfJs()

		Reflect.set(globalThis, "pdfjsWorker", { WorkerMessageHandler: () => undefined })
		openPdf(pdfjs, { kind: "bytes", bytes: new Uint8Array(1) }, { worker: { kind: "inThread" }, onPassword: () => undefined })

		expect(tasks).toHaveLength(1)
		expect(pdfjs.GlobalWorkerOptions.workerSrc).toBe("")
	})

	it("asks for a password and answers it on the same task", async () => {
		const { pdfjs, tasks } = fakePdfJs()
		const reasons: string[] = []
		const opening = openPdf(
			pdfjs,
			{ kind: "bytes", bytes: new Uint8Array(1) },
			{ worker: SCRIPT, onPassword: reason => reasons.push(reason) }
		)
		const task = only(tasks)
		const update = vi.fn()

		expect(opening.password("early")).toBe(false)
		;(task.onPassword as (update: (password: string) => void, reason: number) => void)(update, 1)
		expect(opening.password("wrong")).toBe(true)
		expect(opening.password("again")).toBe(false)
		;(task.onPassword as (update: (password: string) => void, reason: number) => void)(update, 2)
		expect(opening.password("right")).toBe(true)
		expect(reasons).toEqual(["required", "incorrect"])
		expect(update.mock.calls).toEqual([["wrong"], ["right"]])

		task.resolve(DOCUMENT)
		await expect(opening.promise).resolves.toBe(DOCUMENT)
		expect(tasks).toHaveLength(1)
	})

	it("tries the other forms of a password over 127 bytes before calling it incorrect", () => {
		const { pdfjs, tasks } = fakePdfJs()
		const reasons: string[] = []
		const opening = openPdf(
			pdfjs,
			{ kind: "bytes", bytes: new Uint8Array(1) },
			{ worker: SCRIPT, onPassword: reason => reasons.push(reason) }
		)
		const ask = only(tasks).onPassword as (update: (password: string) => void, reason: number) => void
		const update = vi.fn()
		const typed = `ﬁ${"密".repeat(43)}`

		ask(update, 1)
		expect(opening.password(typed)).toBe(true)
		ask(update, 2)
		// Not asked for meanwhile: the attempt is still running.
		expect(opening.password("early")).toBe(false)
		ask(update, 2)
		expect(reasons).toEqual(["required"])
		ask(update, 2)
		expect(reasons).toEqual(["required", "incorrect"])
		expect(update.mock.calls).toEqual([[typed], [`fi${"密".repeat(43)}`], [`fi${"密".repeat(41)}`]])

		// A short one has a single attempt.
		expect(opening.password("ﬁx")).toBe(true)
		ask(update, 2)
		expect(update).toHaveBeenCalledTimes(4)
		expect(reasons).toEqual(["required", "incorrect", "incorrect"])
	})

	it("opens a file sealed with a password cut at a character with the password as typed", async () => {
		const { bytes } = await buildSyntheticPdf({ pages: 1, password: "я".repeat(63) })
		const reasons: string[] = []
		const typed = ["wrong", "я".repeat(64)]
		const opening = openPdf(
			pdfjsNode,
			{ kind: "bytes", bytes: new Uint8Array(bytes) },
			{
				worker: { kind: "script", src: pdfjsNode.GlobalWorkerOptions.workerSrc },
				onPassword: reason => {
					reasons.push(reason)
					opening.password(typed.shift() ?? "")
				}
			}
		)

		expect((await opening.promise).numPages).toBe(1)
		expect(reasons).toEqual(["required", "incorrect"])
		await opening.destroy()
	})

	it("destroys the task and ignores a password after that", async () => {
		const { pdfjs, tasks } = fakePdfJs()
		const opening = openPdf(pdfjs, { kind: "bytes", bytes: new Uint8Array(1) }, { worker: SCRIPT, onPassword: () => undefined })
		const task = only(tasks)

		;(task.onPassword as (update: (password: string) => void, reason: number) => void)(() => undefined, 1)
		await opening.destroy()

		expect(task.destroy).toHaveBeenCalledTimes(1)
		expect(opening.password("late")).toBe(false)
	})

	it("serves ranged requests in reads of at most maxRead bytes, merged into one answer", async () => {
		const { pdfjs, transports } = fakePdfJs()
		const file = Uint8Array.from({ length: 100 }, (_, index) => index)
		const read = vi.fn((offset: number, length: number) => Promise.resolve(file.slice(offset, offset + length)))

		openPdf(pdfjs, { kind: "ranges", length: 100, read, maxRead: 16 }, { worker: SCRIPT, onPassword: () => undefined })

		const transport = only(transports)

		transport.requestDataRange(10, 50)
		await vi.waitFor(() => {
			expect(transport.ranges).toHaveLength(1)
		})

		expect(read.mock.calls).toEqual([
			[10, 16],
			[26, 16],
			[42, 8]
		])
		expect(transport.ranges[0]).toEqual([10, file.slice(10, 50)])
	})

	it("runs a request's reads in parallel, at most readsInFlight at once, in file order", async () => {
		const { pdfjs, transports } = fakePdfJs()
		const file = Uint8Array.from({ length: 100 }, (_, index) => index)
		const waiting: (() => void)[] = []
		let running = 0
		let peak = 0
		const read = vi.fn(async (offset: number, length: number) => {
			running++
			peak = Math.max(peak, running)
			await new Promise<void>(resolve => waiting.push(resolve))
			running--

			return file.slice(offset, offset + length)
		})

		openPdf(
			pdfjs,
			{ kind: "ranges", length: 100, read, maxRead: 10, readsInFlight: 3 },
			{ worker: SCRIPT, onPassword: () => undefined }
		)

		const transport = only(transports)

		transport.requestDataRange(0, 100)

		while (transport.ranges.length === 0) {
			await Promise.resolve()

			// Answer the newest read first, so completion order differs from file order.
			waiting.pop()?.()
			await new Promise(resolve => setTimeout(resolve, 0))
		}

		expect(peak).toBe(3)
		expect(read.mock.calls.map(call => call[0])).toEqual([0, 10, 20, 30, 40, 50, 60, 70, 80, 90])
		expect(transport.ranges[0]).toEqual([0, file])
	})

	it("hands a request one read covers to pdf.js as read, without a copy", async () => {
		const { pdfjs, transports } = fakePdfJs()
		const answer = new Uint8Array(40)

		openPdf(
			pdfjs,
			{ kind: "ranges", length: 100, read: () => Promise.resolve(answer), maxRead: 64 },
			{ worker: SCRIPT, onPassword: () => undefined }
		)

		const transport = only(transports)

		transport.requestDataRange(10, 50)
		await vi.waitFor(() => {
			expect(transport.ranges).toHaveLength(1)
		})

		expect(transport.ranges[0]?.[1]).toBe(answer)
	})

	it("says once when every byte of the file has been read", async () => {
		const { pdfjs, transports } = fakePdfJs()
		const onFullyRead = vi.fn()

		openPdf(
			pdfjs,
			{ kind: "ranges", length: 30, read: (_offset, length) => Promise.resolve(new Uint8Array(length)) },
			{ worker: SCRIPT, onPassword: () => undefined, onFullyRead }
		)

		const transport = only(transports)

		transport.requestDataRange(20, 30)
		await vi.waitFor(() => {
			expect(transport.ranges).toHaveLength(1)
		})
		expect(onFullyRead).not.toHaveBeenCalled()

		transport.requestDataRange(0, 20)
		await vi.waitFor(() => {
			expect(onFullyRead).toHaveBeenCalledTimes(1)
		})
	})

	it("reports the bytes handed over and the reads pending as each read starts and settles", async () => {
		const { pdfjs, transports } = fakePdfJs()
		const onRangeReads = vi.fn()
		const answers: (() => void)[] = []

		openPdf(
			pdfjs,
			{
				kind: "ranges",
				length: 30,
				read: (_offset, length) =>
					new Promise<Uint8Array>(resolve => {
						answers.push(() => {
							resolve(new Uint8Array(length))
						})
					})
			},
			{ worker: SCRIPT, onPassword: () => undefined, onRangeReads }
		)

		const transport = only(transports)

		transport.requestDataRange(0, 10)
		transport.requestDataRange(10, 25)
		expect(onRangeReads.mock.calls).toEqual([
			[0, 1],
			[0, 2]
		])

		answers[0]?.()
		await vi.waitFor(() => {
			expect(onRangeReads).toHaveBeenLastCalledWith(10, 1)
		})

		answers[1]?.()
		await vi.waitFor(() => {
			expect(onRangeReads).toHaveBeenLastCalledWith(25, 0)
		})
		expect(onRangeReads).toHaveBeenCalledTimes(4)
	})

	it("counts a failed read as settled", async () => {
		const { pdfjs, transports } = fakePdfJs()
		const onRangeReads = vi.fn()

		const opening = openPdf(
			pdfjs,
			{ kind: "ranges", length: 30, read: () => Promise.reject(new Error("offline")) },
			{ worker: SCRIPT, onPassword: () => undefined, onRangeReads }
		)

		only(transports).requestDataRange(0, 10)
		await expect(opening.promise).rejects.toThrow()
		expect(onRangeReads).toHaveBeenLastCalledWith(0, 0)
	})

	it("fails the open when one of a request's parallel reads fails", async () => {
		const { pdfjs, transports } = fakePdfJs()
		const opening = openPdf(
			pdfjs,
			{
				kind: "ranges",
				length: 40,
				read: (offset, length) => (offset === 20 ? Promise.reject(new Error("bridge")) : Promise.resolve(new Uint8Array(length))),
				maxRead: 10
			},
			{ worker: SCRIPT, onPassword: () => undefined }
		)

		only(transports).requestDataRange(0, 40)

		await expect(opening.promise).rejects.toBeInstanceOf(PdfReadError)
		expect(only(transports).ranges).toEqual([])
	})

	it("fails the open when a ranged read fails before the document opened", async () => {
		const { pdfjs, transports } = fakePdfJs()
		const opening = openPdf(
			pdfjs,
			{ kind: "ranges", length: 10, read: () => Promise.reject(new Error("bridge")) },
			{ worker: SCRIPT, onPassword: () => undefined }
		)

		only(transports).requestDataRange(0, 10)

		await expect(opening.promise).rejects.toBeInstanceOf(PdfReadError)
		await expect(opening.promise.catch(classifyPdfError)).resolves.toEqual({ type: "error", kind: "transportFailed" })
	})

	it("refuses a short or oversized read instead of handing pdf.js a gap", async () => {
		const { pdfjs, transports } = fakePdfJs()
		const opening = openPdf(
			pdfjs,
			{ kind: "ranges", length: 10, read: () => Promise.resolve(new Uint8Array(0)) },
			{ worker: SCRIPT, onPassword: () => undefined }
		)

		only(transports).requestDataRange(0, 10)

		await expect(opening.promise).rejects.toBeInstanceOf(PdfReadError)
		expect(only(transports).ranges).toEqual([])
	})

	it("reports a ranged read that fails after the document opened", async () => {
		const { pdfjs, tasks, transports } = fakePdfJs()
		const onReadError = vi.fn()
		const opening = openPdf(
			pdfjs,
			{ kind: "ranges", length: 10, read: () => Promise.reject(new Error("bridge")) },
			{ worker: SCRIPT, onPassword: () => undefined, onReadError }
		)

		only(tasks).resolve(DOCUMENT)
		await opening.promise
		only(transports).requestDataRange(0, 10)

		await vi.waitFor(() => {
			expect(onReadError).toHaveBeenCalledTimes(1)
		})
	})
})

describe("classifyPdfError", () => {
	it("maps pdf.js exceptions by name, never passing their messages on", () => {
		const named = (name: string, extra: object = {}): object => ({ name, message: "document-controlled text", ...extra })

		expect(classifyPdfError(named("PasswordException", { code: 2 }))).toEqual({ type: "password", reason: "incorrect" })
		expect(classifyPdfError(named("PasswordException", { code: 1 }))).toEqual({ type: "password", reason: "required" })
		expect(classifyPdfError(named("InvalidPDFException"))).toEqual({ type: "error", kind: "invalidDocument" })
		expect(classifyPdfError(named("ResponseException"))).toEqual({ type: "error", kind: "transportFailed" })
		expect(classifyPdfError(named("RenderingCancelledException"))).toEqual({ type: "aborted" })
		expect(classifyPdfError(named("AbortException"))).toEqual({ type: "aborted" })
		expect(classifyPdfError(named("UnknownErrorException"))).toEqual({ type: "error", kind: "unknown" })
		expect(classifyPdfError("text")).toEqual({ type: "error", kind: "unknown" })
		expect(classifyPdfError(null)).toEqual({ type: "error", kind: "unknown" })
	})
})
