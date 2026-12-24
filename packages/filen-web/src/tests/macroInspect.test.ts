import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { strToU8, zipSync } from "fflate"
import { inspectMacros, type InspectMacrosOptions, type MacroInspection } from "@filen/office/dom/macros/inspect"
import { BLOCK_BYTES } from "@filen/shared/videos"
import { MACRO_INSPECTION_KILL_MS, MACRO_INSPECTION_TOTAL_MS, MACRO_PROJECT_LIMITS } from "@filen/office/core/macros/limits"
import { BASIC_EVENT_LIMIT } from "@filen/office/core/macros/basic/odf"
import { XLM_LIMITS } from "@filen/office/core/macros/xlm"
import { crc32, DEFAULT_ZIP_LIMITS } from "@filen/office/core/opc"
import {
	MACRO_INSPECT_FAILURES,
	MacroInspectionSchema,
	inspectMacrosInWorker,
	parseMacroInspectReply
} from "@/features/office/macros/inspect"
import { exposeRangePort } from "@/lib/media/rangePort"
import { runPreviewDisposers } from "@/lib/workers/previewDisposers"

vi.mock("@/workers/macroInspect.worker.ts?worker", () => ({ default: vi.fn() }))

// The page side of macro inspection: a throwaway worker per inspection,
// terminated after its reply and by a 10 s kill timer whatever it is doing; the reply validated with arktype before
// anything reads it; a broken inspection reported as unreadable, never as "no macros".

class FakeWorker extends EventTarget {
	readonly posted: unknown[] = []
	readonly transfers: (readonly Transferable[] | undefined)[] = []
	terminated = 0

	postMessage(data: unknown, transfer?: Transferable[]): void {
		this.posted.push(data)
		this.transfers.push(transfer)
	}

	terminate(): void {
		this.terminated++
	}

	reply(data: unknown): void {
		this.dispatchEvent(new MessageEvent("message", { data }))
	}
}

function start(options: { signal?: AbortSignal; transfer?: boolean } = {}): { worker: FakeWorker; result: Promise<MacroInspection> } {
	const worker = new FakeWorker()
	const result = inspectMacrosInWorker(new Uint8Array([1, 2, 3]), { ...options, createWorker: () => worker as unknown as Worker })

	return { worker, result }
}

const DIGEST = "a".repeat(64)

type ProjectInspection = Extract<MacroInspection, { kind: "project" }>
type ReadableProject = Extract<ProjectInspection["project"], { readable: true }>
type FoundXlm = Extract<ProjectInspection["xlm"], { kind: "found" }>

const MODULE: ReadableProject["modules"][number] = {
	name: "Module1",
	kind: "standard",
	library: undefined,
	source: 'Sub Hello()\r\n    MsgBox "Hi"\r\nEnd Sub\r\n',
	attributes: [{ name: "VB_Name", value: '"Module1"', member: undefined }],
	hidden: false,
	readOnly: false,
	stomped: true
}

const READABLE: ReadableProject = {
	container: "ooxml",
	language: "vba",
	xlm: undefined,
	scripts: [],
	dialogs: [],
	readable: true,
	name: "VBAProject",
	codepage: 1252,
	lockedForViewing: true,
	modules: [MODULE],
	refusedLibraries: [],
	projectReferences: [],
	events: []
}

const SIGNATURE_DETAILS: ProjectInspection["signature"]["signatures"][number] = {
	format: "agile",
	state: "weak",
	subjectName: "‮Microsoft Corporation",
	issuerName: undefined,
	notBefore: 0,
	notAfter: 1,
	digestAlgorithm: "SHA-256",
	signatureAlgorithm: "RSA 2048"
}

const SIGNATURE: ProjectInspection["signature"] = { state: "weak", signatures: [SIGNATURE_DETAILS] }

const XLM_SHEET: FoundXlm["xlm"]["sheets"][number] = { name: "Macro1", formulas: [{ ref: "A1", formula: '=EXEC("calc")' }] }

const XLM_FOUND: FoundXlm = { kind: "found", xlm: { sheets: [XLM_SHEET], autoNames: ["Auto_Open"] } }

const PROJECT: ProjectInspection = {
	kind: "project",
	project: READABLE,
	projectDigest: DIGEST,
	signature: SIGNATURE,
	stomped: true,
	xlm: XLM_FOUND
}

const EVENT = { event: "dom:click", library: "Standard", module: "Module1", procedure: "Main", location: "Sheet1", trigger: true }

function unreadable(reason: string): MacroInspection {
	return { kind: "unreadable", container: undefined, reason, xlm: { kind: "none" } }
}

describe("inspectMacrosInWorker", () => {
	beforeEach(() => {
		vi.useFakeTimers()
	})

	afterEach(() => {
		runPreviewDisposers()
		vi.useRealTimers()
	})

	it("posts the bytes as a copy by default, and transfers the buffer only when asked", () => {
		const copied = start()

		expect(copied.worker.posted[0]).toEqual(new Uint8Array([1, 2, 3]))
		expect(copied.worker.transfers[0]).toBeUndefined()

		const transferred = start({ transfer: true })

		// Both end at sign-out (afterEach).
		copied.result.catch(() => undefined)
		transferred.result.catch(() => undefined)

		expect(transferred.worker.transfers[0]).toHaveLength(1)
		expect(transferred.worker.transfers[0]?.[0]).toBeInstanceOf(ArrayBuffer)
	})

	it("returns the validated inspection and terminates the worker after it", async () => {
		const { worker, result } = start()

		worker.reply({ ok: true, inspection: PROJECT })

		await expect(result).resolves.toEqual(PROJECT)
		expect(worker.terminated).toBe(1)

		// A second reply from the ended worker is ignored.
		worker.reply({ ok: true, inspection: { kind: "none", xlm: { kind: "none" } } })
		expect(worker.terminated).toBe(1)
	})

	it("terminates a stuck worker at the kill timer and reports the project unreadable", async () => {
		const { worker, result } = start()
		let settled = false

		void result.then(() => {
			settled = true
		})

		await vi.advanceTimersByTimeAsync(MACRO_INSPECTION_KILL_MS - 1)
		expect(worker.terminated).toBe(0)
		expect(settled).toBe(false)

		await vi.advanceTimersByTimeAsync(1)
		expect(worker.terminated).toBe(1)
		await expect(result).resolves.toEqual(unreadable(MACRO_INSPECT_FAILURES.timeout))

		// A late reply after the kill changes nothing.
		worker.reply({ ok: true, inspection: PROJECT })
		expect(worker.terminated).toBe(1)
	})

	it("pins the kill timer at 10 s", () => {
		expect(MACRO_INSPECTION_KILL_MS).toBe(10_000)
	})

	it("clears the kill timer once the inspection ends", async () => {
		const { worker, result } = start()

		worker.reply({ ok: true, inspection: PROJECT })
		await result
		expect(vi.getTimerCount()).toBe(0)
	})

	it("reports a malformed reply as unreadable and terminates the worker", async () => {
		const { worker, result } = start()

		worker.reply({ ok: true, inspection: { ...PROJECT, extra: 1 } })

		await expect(result).resolves.toEqual(unreadable(MACRO_INSPECT_FAILURES.invalid))
		expect(worker.terminated).toBe(1)
	})

	it("reports a failed inspection as unreadable", async () => {
		const { worker, result } = start()

		worker.reply({ ok: false, error: "WebCrypto is not available" })

		await expect(result).resolves.toEqual(unreadable(MACRO_INSPECT_FAILURES.failed))
		expect(worker.terminated).toBe(1)
	})

	it("reports a worker error and an unreadable message as unreadable", async () => {
		const broken = start()

		broken.worker.dispatchEvent(new Event("error"))
		await expect(broken.result).resolves.toEqual(unreadable(MACRO_INSPECT_FAILURES.failed))
		expect(broken.worker.terminated).toBe(1)

		const garbled = start()

		garbled.worker.dispatchEvent(new Event("messageerror"))
		await expect(garbled.result).resolves.toEqual(unreadable(MACRO_INSPECT_FAILURES.invalid))
		expect(garbled.worker.terminated).toBe(1)
	})

	it("terminates the worker and rejects on abort", async () => {
		const controller = new AbortController()
		const { worker, result } = start({ signal: controller.signal })

		controller.abort()

		await expect(result).rejects.toMatchObject({ name: "AbortError" })
		expect(worker.terminated).toBe(1)
		expect(vi.getTimerCount()).toBe(0)
	})

	it("starts no worker for an already aborted signal", async () => {
		const create = vi.fn()

		await expect(inspectMacrosInWorker(new Uint8Array(1), { signal: AbortSignal.abort(), createWorker: create })).rejects.toMatchObject(
			{
				name: "AbortError"
			}
		)
		expect(create).not.toHaveBeenCalled()
	})

	it("terminates the worker at sign-out", async () => {
		const { worker, result } = start()

		runPreviewDisposers()

		await expect(result).rejects.toMatchObject({ name: "AbortError" })
		expect(worker.terminated).toBe(1)
	})
})

describe("parseMacroInspectReply", () => {
	it("accepts every inspection kind", () => {
		const none: MacroInspection = { kind: "none", xlm: { kind: "unreadable", reason: "bad" } }
		const broken: MacroInspection = { kind: "unreadable", container: "xls", reason: "unknown dir id", xlm: { kind: "none" } }
		const failedClosed: MacroInspection = {
			kind: "project",
			project: {
				container: "odf",
				language: "basic",
				xlm: undefined,
				scripts: ["Scripts/python/a.py"],
				dialogs: [],
				readable: false,
				reason: "cap"
			},
			projectDigest: DIGEST,
			signature: { state: "notVerified", signatures: [] },
			stomped: false,
			xlm: { kind: "none" }
		}

		for (const inspection of [none, broken, failedClosed, PROJECT]) {
			expect(parseMacroInspectReply({ ok: true, inspection })).toEqual(inspection)
		}
	})

	it("rejects undeclared keys at every level", () => {
		const readable = READABLE
		const signature = SIGNATURE
		const module = MODULE

		const variants: unknown[] = [
			{ ...PROJECT, extra: true },
			{ ...PROJECT, project: { ...readable, extra: true } },
			{ ...PROJECT, project: { ...readable, modules: [{ ...module, run: true }] } },
			{
				...PROJECT,
				project: { ...readable, modules: [{ ...module, attributes: [{ name: "a", value: "b", member: undefined, x: 1 }] }] }
			},
			{ ...PROJECT, signature: { ...signature, trusted: true } },
			{ ...PROJECT, signature: { ...signature, signatures: [{ ...SIGNATURE_DETAILS, publisher: "Microsoft" }] } },
			{ ...PROJECT, xlm: { kind: "none", extra: 1 } },
			{ kind: "none", xlm: { kind: "none" }, consent: true }
		]

		for (const inspection of variants) {
			expect(parseMacroInspectReply({ ok: true, inspection })).toEqual(unreadable(MACRO_INSPECT_FAILURES.invalid))
		}

		expect(parseMacroInspectReply({ ok: true, inspection: PROJECT, extra: 1 })).toEqual(unreadable(MACRO_INSPECT_FAILURES.invalid))
	})

	it("rejects wrong values", () => {
		const variants: unknown[] = [
			{ ...PROJECT, projectDigest: "A".repeat(64) },
			{ ...PROJECT, projectDigest: "a".repeat(63) },
			{ ...PROJECT, signature: { state: "trusted", signatures: [] } },
			{ ...PROJECT, stomped: "no" },
			{ kind: "nothing", xlm: { kind: "none" } },
			{ kind: "unreadable", container: "zip", reason: "x", xlm: { kind: "none" } },
			null,
			"project"
		]

		for (const inspection of variants) {
			expect(parseMacroInspectReply({ ok: true, inspection })).toEqual(unreadable(MACRO_INSPECT_FAILURES.invalid))
		}

		for (const reply of [null, undefined, 1, { ok: "true" }, { ok: false }, { ok: false, error: 1 }]) {
			expect(parseMacroInspectReply(reply)).toEqual(unreadable(MACRO_INSPECT_FAILURES.invalid))
		}
	})

	it("caps the module count at the project limit", () => {
		const many = { ...PROJECT, project: { ...READABLE, modules: Array.from({ length: 1001 }, () => MODULE) } }

		expect(parseMacroInspectReply({ ok: true, inspection: many })).toEqual(unreadable(MACRO_INSPECT_FAILURES.invalid))
		expect(
			MacroInspectionSchema({ ...many, project: { ...many.project, modules: many.project.modules.slice(0, 1000) } })
		).not.toBeInstanceOf(Error)
	})

	it("caps every other list and string at what the producer can emit", () => {
		const project = READABLE
		const signature = SIGNATURE
		const module = MODULE
		const xlm = XLM_FOUND
		const sheet = XLM_SHEET

		const formulaCap = XLM_LIMITS.formulas + 1
		const oversized: unknown[] = [
			{ ...PROJECT, signature: { ...signature, signatures: Array.from({ length: 5 }, () => SIGNATURE_DETAILS) } },
			{ ...PROJECT, project: { ...project, events: Array.from({ length: BASIC_EVENT_LIMIT + 1 }, () => EVENT) } },
			{
				...PROJECT,
				project: { ...project, dialogs: Array.from({ length: DEFAULT_ZIP_LIMITS.maxEntries + 1 }, () => "Dialogs/D.xml") }
			},
			{
				...PROJECT,
				project: {
					...project,
					refusedLibraries: Array.from({ length: MACRO_PROJECT_LIMITS.modules + 1 }, () => ({ name: "L", reason: "linked" }))
				}
			},
			{
				...PROJECT,
				project: { ...project, modules: [{ ...module, source: "x".repeat(MACRO_PROJECT_LIMITS.sourcePerModule + 1) }] }
			},
			{
				...PROJECT,
				xlm: {
					kind: "found",
					xlm: { ...xlm.xlm, sheets: [{ ...sheet, formulas: Array.from({ length: formulaCap }, () => sheet.formulas[0]) }] }
				}
			}
		]

		for (const inspection of oversized) {
			expect(parseMacroInspectReply({ ok: true, inspection })).toEqual(unreadable(MACRO_INSPECT_FAILURES.invalid))
		}

		expect(
			MacroInspectionSchema({ ...PROJECT, project: { ...project, events: Array.from({ length: BASIC_EVENT_LIMIT }, () => EVENT) } })
		).not.toBeInstanceOf(Error)
		// A project at the dialog limit also lists the Dialogs/ index files, so the list passes the module count.
		expect(
			MacroInspectionSchema({
				...PROJECT,
				project: { ...project, dialogs: Array.from({ length: MACRO_PROJECT_LIMITS.modules + 2 }, () => "Dialogs/D.xml") }
			})
		).not.toBeInstanceOf(Error)
	})
})

describe("macroInspect.worker", () => {
	it("answers its first message with the inspection, and ignores later ones", async () => {
		const scope = new EventTarget() as EventTarget & { postMessage: (data: unknown) => void }
		const replies: unknown[] = []

		scope.postMessage = data => {
			replies.push(data)
		}
		vi.stubGlobal("self", scope)
		vi.resetModules()
		await import("@/workers/macroInspect.worker")

		// Bytes that are no container: no macros.
		scope.dispatchEvent(new MessageEvent("message", { data: new Uint8Array([1, 2, 3, 4]) }))
		scope.dispatchEvent(new MessageEvent("message", { data: new Uint8Array([5]) }))
		await vi.waitFor(() => {
			expect(replies).toHaveLength(1)
		})

		const inspection = parseMacroInspectReply(replies[0])

		expect(["none", "unreadable"]).toContain(inspection.kind)
		expect(inspection).not.toEqual(unreadable(MACRO_INSPECT_FAILURES.invalid))
		expect(inspection).not.toEqual(unreadable(MACRO_INSPECT_FAILURES.failed))
	})

	it("refuses input that is neither bytes nor a range port with a size", async () => {
		const scope = new EventTarget() as EventTarget & { postMessage: (data: unknown) => void }
		const replies: unknown[] = []

		scope.postMessage = data => {
			replies.push(data)
		}
		vi.stubGlobal("self", scope)
		vi.resetModules()
		await import("@/workers/macroInspect.worker")

		scope.dispatchEvent(new MessageEvent("message", { data: "not bytes" }))
		expect(replies).toEqual([{ ok: false, error: "the inspection input is not a document" }])
	})

	it("refuses a range without a port or with a size that is no byte count", async () => {
		for (const data of [
			{ kind: "range", port: {}, size: 10 },
			{ kind: "range", port: new MessageChannel().port1, size: -1 },
			{ kind: "range", port: new MessageChannel().port1, size: 1.5 }
		]) {
			const scope = new EventTarget() as EventTarget & { postMessage: (data: unknown) => void }
			const replies: unknown[] = []

			scope.postMessage = reply => {
				replies.push(reply)
			}
			vi.stubGlobal("self", scope)
			vi.resetModules()
			await import("@/workers/macroInspect.worker")

			scope.dispatchEvent(new MessageEvent("message", { data }))
			expect(replies).toEqual([{ ok: false, error: "the inspection input is not a document" }])
		}
	})
})

describe("an inspection through a range port", () => {
	const ports: MessagePort[] = []

	afterEach(() => {
		runPreviewDisposers()
		vi.useRealTimers()

		for (const port of ports.splice(0)) port.close()
	})

	function startRange(options: { signal?: AbortSignal } = {}): { worker: FakeWorker; result: Promise<MacroInspection> } {
		const worker = new FakeWorker()
		const { port1, port2 } = new MessageChannel()

		ports.push(port1, port2)

		const result = inspectMacrosInWorker(
			{ kind: "range", port: port1, size: 4096 },
			{ ...options, createWorker: () => worker as unknown as Worker }
		)

		return { worker, result }
	}

	// The inspection worker over a served port: every message it posts, up to its reply.
	async function runWorker(read: (start: number, end: number) => Promise<Uint8Array>, damaged = false, size = 4): Promise<unknown[]> {
		const scope = new EventTarget() as EventTarget & { postMessage: (data: unknown) => void }
		const posted: unknown[] = []
		const { port1, port2 } = new MessageChannel()

		ports.push(port1, port2)
		exposeRangePort(port1, read, new AbortController(), (bytes, crc) => crc32(bytes, crc) + (damaged ? 1 : 0))
		scope.postMessage = data => {
			posted.push(data)
		}
		vi.stubGlobal("self", scope)
		vi.resetModules()
		await import("@/workers/macroInspect.worker")
		scope.dispatchEvent(new MessageEvent("message", { data: { kind: "range", port: port2, size } }))
		await vi.waitFor(() => {
			expect(posted.some(message => typeof message === "object" && message !== null && "ok" in message)).toBe(true)
		})

		return posted
	}

	it("hands the port and the size to the worker, the port transferred", () => {
		const worker = new FakeWorker()
		const { port1 } = new MessageChannel()

		void inspectMacrosInWorker({ kind: "range", port: port1, size: 4096 }, { createWorker: () => worker as unknown as Worker }).catch(
			() => undefined
		)
		expect(worker.posted).toEqual([{ kind: "range", port: port1, size: 4096 }])
		expect(worker.transfers).toEqual([[port1]])
		worker.reply({ ok: false, error: "x" })
		port1.close()
	})

	it("does not count a pending read against the kill timer", async () => {
		vi.useFakeTimers()

		const { worker, result } = startRange()

		worker.reply({ read: "start" })
		await vi.advanceTimersByTimeAsync(MACRO_INSPECTION_KILL_MS * 1.5)
		expect(worker.terminated).toBe(0)

		worker.reply({ read: "end" })
		worker.reply({ ok: true, inspection: PROJECT })
		await expect(result).resolves.toEqual(PROJECT)
		expect(worker.terminated).toBe(1)
		expect(vi.getTimerCount()).toBe(0)
	})

	it("adds up the time between reads and kills a parser stuck after one", async () => {
		vi.useFakeTimers()

		const { worker, result } = startRange()

		for (let i = 0; i < 3; i++) {
			await vi.advanceTimersByTimeAsync(3000)
			worker.reply({ read: "start" })
			await vi.advanceTimersByTimeAsync(20_000)
			worker.reply({ read: "end" })
		}

		await vi.advanceTimersByTimeAsync(MACRO_INSPECTION_KILL_MS - 9001)
		expect(worker.terminated).toBe(0)
		await vi.advanceTimersByTimeAsync(1)
		expect(worker.terminated).toBe(1)
		await expect(result).resolves.toEqual(unreadable(MACRO_INSPECT_FAILURES.timeout))
		expect(vi.getTimerCount()).toBe(0)
	})

	it("resumes the kill timer only once every read has ended", async () => {
		vi.useFakeTimers()

		const { worker, result } = startRange()

		worker.reply({ read: "start" })
		worker.reply({ read: "start" })
		worker.reply({ read: "end" })
		await vi.advanceTimersByTimeAsync(MACRO_INSPECTION_KILL_MS)
		expect(worker.terminated).toBe(0)

		worker.reply({ read: "end" })
		await vi.advanceTimersByTimeAsync(MACRO_INSPECTION_KILL_MS)
		expect(worker.terminated).toBe(1)
		await expect(result).resolves.toEqual(unreadable(MACRO_INSPECT_FAILURES.timeout))
	})

	it("ends an inspection whose reads never do at the total limit", async () => {
		vi.useFakeTimers()

		const { worker, result } = startRange()

		worker.reply({ read: "start" })
		await vi.advanceTimersByTimeAsync(MACRO_INSPECTION_TOTAL_MS - 1)
		expect(worker.terminated).toBe(0)
		await vi.advanceTimersByTimeAsync(1)
		expect(worker.terminated).toBe(1)
		await expect(result).resolves.toEqual(unreadable(MACRO_INSPECT_FAILURES.timeout))
		expect(vi.getTimerCount()).toBe(0)
	})

	it("ends on abort and at sign-out while a read is pending", async () => {
		vi.useFakeTimers()

		const controller = new AbortController()
		const aborted = startRange({ signal: controller.signal })
		const signedOut = startRange()

		aborted.worker.reply({ read: "start" })
		signedOut.worker.reply({ read: "start" })
		controller.abort()
		await expect(aborted.result).rejects.toMatchObject({ name: "AbortError" })
		runPreviewDisposers()
		await expect(signedOut.result).rejects.toMatchObject({ name: "AbortError" })
		expect(aborted.worker.terminated).toBe(1)
		expect(signedOut.worker.terminated).toBe(1)
		expect(vi.getTimerCount()).toBe(0)
	})

	it("reports a malformed notice, or one in an inspection of bytes, as an invalid result", async () => {
		for (const notice of [{ read: "pause" }, { read: "start", extra: 1 }]) {
			const { worker, result } = startRange()

			worker.reply(notice)
			await expect(result).resolves.toEqual(unreadable(MACRO_INSPECT_FAILURES.invalid))
		}

		const bytes = start()

		bytes.worker.reply({ read: "start" })
		await expect(bytes.result).resolves.toEqual(unreadable(MACRO_INSPECT_FAILURES.invalid))
	})

	it("tells the page when each of the worker's reads starts and ends", async () => {
		const pending = Promise.withResolvers<Uint8Array>()
		const run = runWorker(() => pending.promise)

		pending.resolve(new Uint8Array([1, 2, 3, 4]))

		const posted = await run
		const notices = posted.slice(0, -1)

		expect(notices.length).toBeGreaterThan(0)
		expect(notices).toEqual(notices.map((_, i) => ({ read: i % 2 === 0 ? "start" : "end" })))
		expect(notices.length % 2).toBe(0)
		expect(parseMacroInspectReply(posted.at(-1))).toEqual({ kind: "none", xlm: { kind: "none" } })
	})

	it("reads each block of the document at most once, and finds the project the bytes hold", async () => {
		const xml = (body: string) => strToU8(`<?xml version="1.0" encoding="UTF-8"?>${body}`)
		const library = 'xmlns:library="http://openoffice.org/2000/library" xmlns:xlink="http://www.w3.org/1999/xlink"'
		const bytes = zipSync(
			{
				mimetype: strToU8("application/vnd.oasis.opendocument.presentation"),
				"content.xml": xml('<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"/>'),
				"Basic/script-lc.xml": xml(
					`<library:libraries ${library}><library:library library:name="Standard" library:link="false"/></library:libraries>`
				),
				"Pictures/a.bin": new Uint8Array(BLOCK_BYTES * 3).fill(7),
				"Basic/Standard/script-lb.xml": xml(
					`<library:library ${library} library:name="Standard" library:readonly="false" library:passwordprotected="false"><library:element library:name="Module1"/></library:library>`
				),
				"Basic/Standard/Module1.xml": xml(
					'<script:module xmlns:script="http://openoffice.org/2000/script" script:name="Module1" script:language="StarBasic">Sub Main\nEnd Sub</script:module>'
				),
				"empty.xml": new Uint8Array(0)
			},
			{ level: 0 }
		)
		const reads = new Map<number, number>()
		const posted = await runWorker(
			(start, end) => {
				for (let block = Math.floor(start / BLOCK_BYTES); block * BLOCK_BYTES < end; block++) {
					reads.set(block, (reads.get(block) ?? 0) + 1)
				}

				return Promise.resolve(bytes.slice(start, end))
			},
			false,
			bytes.length
		)
		const inspection = parseMacroInspectReply(posted.at(-1))
		const whole = await inspectMacros(bytes, { der: {} } as InspectMacrosOptions)

		expect(inspection).toMatchObject({ kind: "project", project: { container: "odf", readable: true } })
		expect(inspection).toEqual(whole)
		// The archive's tail search reaches into block 2; block 1 holds nothing but the picture.
		expect([...reads.entries()].sort(([a], [b]) => a - b)).toEqual([
			[0, 1],
			[2, 1],
			[3, 1]
		])
	})

	it("ends a read that failed or arrived damaged before it reports the failure", async () => {
		for (const posted of [
			await runWorker(() => Promise.reject(new Error("offline"))),
			await runWorker(() => Promise.resolve(new Uint8Array([1, 2, 3, 4])), true)
		]) {
			expect(posted).toEqual([{ read: "start" }, { read: "end" }, { ok: false, error: expect.any(String) as string }])
		}
	})
})
