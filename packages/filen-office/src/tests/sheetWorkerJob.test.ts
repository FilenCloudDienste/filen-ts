import { MessageChannel, type MessagePort } from "node:worker_threads"
import { describe, expect, it, vi } from "vitest"
import { passwordOdfSealing } from "../core/odf/crypto"
import type { SheetHost, SheetOpenResult, SheetSessionApi } from "../core/sheet/protocol"
import { checkSheetPassword, sheetJobs, sheetWorkerHost, type SheetWorkerLike } from "../dom/sheet/client"
import { XlsxDocument } from "../core/xlsx/edit/document"
import { sheetPasswordJob } from "../dom/sheet/jobs"
import { SHEET_PASSWORD_JOB } from "../dom/sheet/messages"
import { workbookOpener } from "../dom/sheet/host"
import { serveSheetWorker, type SheetWorkerJob } from "../dom/sheet/worker"
import { SHEET_PDF_JOB, sheetPdf, type SheetPdfRequest } from "../react/sheet/print/pdfClient"
import { sheetPdfJob } from "../react/sheet/print/pdfJob"
import { DEFAULT_PAGE_SETUP } from "../core/sheet/print/setup"
import { nodeFontAssets } from "./sheetPdfFixtures"
import { inflatedStreams } from "./pdfWriteFixtures"
import { agileStreams, encryptedOfficeFile } from "./encryption/testing"
import { encryptedXlsStream, xlsFile, xlsNumber, xlsWorkbookStream, type XlsEncryptOptions, type XlsSheetSpec } from "./encryption/xls"
import { encryptedEntry, odsBytes, table } from "./odsFixtures"
import { BASIC, buildFixture, firstTile, tileEntry } from "./sheetSessionFixtures"

// Jobs a sheet worker runs beside a session: progress reaches the page, an abort reaches the job, a protected file's
// password is checked against it as stored, and nothing a job reads is held for the page's grid.

function workerPair(jobs: Readonly<Record<string, SheetWorkerJob>>): { host: SheetHost; close: () => void } {
	const { port1, port2 } = new MessageChannel()
	const page: SheetWorkerLike = {
		postMessage: (message, transfer) => port1.postMessage(message, transfer ?? []),
		addEventListener: (type, listener) => {
			if (type === "message") port1.on("message", (data: unknown) => listener({ data }))
		}
	}

	serveSheetWorker(
		{
			post: (message, transfer) => port2.postMessage(message, [...transfer]),
			listen: onMessage => {
				port2.on("message", onMessage)
			}
		},
		workbookOpener(),
		jobs
	)

	return {
		host: sheetWorkerHost(page),
		close: () => {
			;(port1 as MessagePort).close()
			;(port2 as MessagePort).close()
		}
	}
}

function opened(result: SheetOpenResult): SheetSessionApi {
	if (result.kind !== "opened") throw new Error(`expected an open, got ${result.kind}`)

	return result.session
}

describe("sheet worker jobs", () => {
	it("runs a job beside the session, with its progress on the page and its answer back", async () => {
		const { host, close } = workerPair({
			count: async (args, context) => {
				const layout = await context.session.layout(0)

				context.progress({ step: 1 })
				context.progress({ step: 2 })

				return { args, rows: layout.rowCount }
			}
		})
		const session = opened(await host.open(buildFixture(BASIC), { kind: "xlsx" }, () => undefined))
		const jobs = sheetJobs(session)
		const progress: unknown[] = []

		expect(jobs).not.toBeNull()
		expect(await jobs?.job("count", { x: 1 }, { onProgress: value => progress.push(value) })).toEqual({ args: { x: 1 }, rows: 3 })
		expect(progress).toEqual([{ step: 1 }, { step: 2 }])
		await expect(jobs?.job("missing", null)).rejects.toThrow("Unknown job missing")
		host.dispose()
		close()
	})

	it("aborts a job when the page's signal does", async () => {
		const { host, close } = workerPair({
			wait: async (_args, context) => {
				while (!context.signal.aborted) await new Promise(resolve => setTimeout(resolve, 1))

				throw new Error("aborted in the worker")
			}
		})
		const session = opened(await host.open(buildFixture(BASIC), { kind: "xlsx" }, () => undefined))
		const controller = new AbortController()
		const running = sheetJobs(session)?.job("wait", null, { signal: controller.signal })

		controller.abort()
		await expect(running).rejects.toThrow("aborted in the worker")
		host.dispose()
		close()
	})

	it("checks a protected workbook's password against the file as stored, keeping nothing", async () => {
		const { host, close } = workerPair(sheetPasswordJob())
		const stored = await encryptedOfficeFile(agileStreams(buildFixture(BASIC), "secret"))
		const locked = await host.open(stored.slice(), { kind: "xlsx" }, () => undefined)

		if (locked.kind !== "needsPassword") throw new Error(locked.kind)

		const unlocked = await locked.locked.unlock("secret")

		if (!unlocked.ok) throw new Error(unlocked.reason)

		expect(await checkSheetPassword(unlocked.session, stored, "wrong")).toBe("wrong")
		expect(await checkSheetPassword(unlocked.session, stored, "secret")).toBe("accepted")

		const defaulted = await encryptedOfficeFile(agileStreams(buildFixture(BASIC), "VelvetSweatshop"))

		expect(await checkSheetPassword(unlocked.session, defaulted, "")).toBe("default")
		expect(await checkSheetPassword(unlocked.session, buildFixture(BASIC), "secret")).toBe("failed")
		host.dispose()
		close()
	}, 60_000)

	it("checks an encrypted OpenDocument spreadsheet's password, an empty one without deriving a key", async () => {
		const { host, close } = workerPair(sheetPasswordJob())
		const session = opened(await host.open(buildFixture(BASIC), { kind: "xlsx" }, () => undefined))
		const plain = odsBytes({ body: table("Sheet1", "") })
		const stored = await (await passwordOdfSealing("secret")).seal(plain)

		expect(await checkSheetPassword(session, stored, "wrong")).toBe("wrong")
		expect(await checkSheetPassword(session, stored, "secret")).toBe("accepted")
		expect(await checkSheetPassword(session, plain, "secret")).toBe("failed")

		// The manifest names an encrypted stream the package lacks, which only a password that is tried finds out.
		const damaged = odsBytes({ body: table("Sheet1", ""), manifestEntries: encryptedEntry("missing.xml") })

		expect(await checkSheetPassword(session, damaged, "")).toBe("wrong")
		expect(await checkSheetPassword(session, damaged, "secret")).toBe("failed")
		host.dispose()
		close()
	}, 60_000)

	it("checks an Excel 97–2003 workbook's password, the default one first", async () => {
		const { host, close } = workerPair(sheetPasswordJob())
		const session = opened(await host.open(buildFixture(BASIC), { kind: "xlsx" }, () => undefined))
		const sheets: readonly XlsSheetSpec[] = [{ name: "Sheet1", records: [xlsNumber(0, 0, 12.5)] }]
		const encrypted = (options: XlsEncryptOptions): Promise<Uint8Array> => xlsFile(encryptedXlsStream(sheets, options).encrypted)

		for (const scheme of ["xor", "rc4", "cryptoApiRc4"] as const) {
			const stored = await encrypted({ scheme, password: "secret" })

			expect(await checkSheetPassword(session, stored, "")).toBe("wrong")
			expect(await checkSheetPassword(session, stored, "wrong")).toBe("wrong")
			expect(await checkSheetPassword(session, stored, "secret")).toBe("accepted")
			expect(await checkSheetPassword(session, await encrypted({ scheme, password: "VelvetSweatshop" }), "")).toBe("default")
		}

		expect(await checkSheetPassword(session, await xlsFile(xlsWorkbookStream(sheets)), "secret")).toBe("failed")
		// A FilePass of a cipher no password opens here.
		expect(await checkSheetPassword(session, await xlsFile(xlsWorkbookStream(sheets, Uint8Array.of(2, 0, 0, 0))), "secret")).toBe(
			"failed"
		)
		host.dispose()
		close()
	})

	it("answers an abort during the check of an OpenDocument or Excel 97–2003 password as aborted", async () => {
		const check = sheetPasswordJob()[SHEET_PASSWORD_JOB]
		const sealed = await (await passwordOdfSealing("secret")).seal(odsBytes({ body: table("Sheet1", "") }))
		const legacy = await xlsFile(encryptedXlsStream([{ name: "Sheet1", records: [] }], { scheme: "rc4", password: "secret" }).encrypted)
		const context = { signal: { aborted: true }, progress: () => undefined } as never

		for (const bytes of [sealed, legacy]) expect(await check?.({ bytes, password: "secret" }, context)).toBe("aborted")
	})

	it("gives tiles for a print without holding them for the grid or counting their looks as sent", async () => {
		const { host, close } = workerPair({})
		const session = opened(await host.open(buildFixture(BASIC), { kind: "xlsx" }, () => undefined))
		const printed = await session.query("print.tiles", { sheet: 0, coordinates: Uint32Array.of(0, 0), known: 0 })

		expect(printed.tiles).toHaveLength(1)
		expect(printed.styles.from).toBe(0)
		expect(printed.styles.styles.length).toBeGreaterThan(0)

		// The grid's own first tile still brings every look it needs.
		const tile = await firstTile(session, 0)

		expect(tile.count).toBe(printed.tiles[0]?.count)
		expect(sheetJobs({ ...session, job: undefined } as unknown as SheetSessionApi)).toBeNull()
		host.dispose()
		close()
	})

	it("answers the print rows again after a page took them across (each answer owns its buffers)", async () => {
		const { host, close } = workerPair({
			rows: async (_args, context) => {
				const rows = await context.session.query("print.rows", { sheet: 0 })

				return rows?.indices.length ?? -1
			}
		})
		const session = opened(await host.open(buildFixture(BASIC), { kind: "xlsx" }, () => undefined))
		const first = await session.query("print.rows", { sheet: 0 })
		const second = await session.query("print.rows", { sheet: 0 })

		expect(second?.indices.length).toBe(first?.indices.length)
		expect(await sheetJobs(session)?.job("rows", null)).toBe(first?.indices.length)
		host.dispose()
		close()
	})
	it("answers a PDF export whose session is closed or whose host is disposed as closed, not as a failure", async () => {
		const pending: SheetWorkerJob = async (_args, context) => {
			while (!context.signal.aborted) await new Promise(resolve => setTimeout(resolve, 1))

			throw new Error("aborted in the worker")
		}

		for (const end of ["close", "dispose"] as const) {
			const { host, close } = workerPair({ [SHEET_PDF_JOB]: pending })
			const session = opened(await host.open(buildFixture(BASIC), { kind: "xlsx" }, () => undefined))
			const pdf = sheetPdf(session, {} as never)

			await new Promise(resolve => setTimeout(resolve, 5))

			if (end === "close") session.close()
			else host.dispose()

			expect(await pdf).toEqual({ ok: false, reason: "closed" })
			host.dispose()
			close()
		}
	})
	it("makes the same PDF twice when asked for a deterministic one, and a new file identifier otherwise", async () => {
		const { host, close } = workerPair(sheetPdfJob(nodeFontAssets))
		const result = await host.open(buildFixture(BASIC), { kind: "xlsx" }, () => undefined)

		if (result.kind !== "opened") throw new Error(`expected an open, got ${result.kind}`)

		const used = { startRow: 0, startCol: 0, endRow: 2, endCol: 1 }
		const request: SheetPdfRequest = {
			sheets: [{ sheet: result.info.activeSheet, name: "Sheet1", setup: DEFAULT_PAGE_SETUP, used, ranges: [used] }],
			values: { file: "book.xlsx", path: "", date: "", time: "" },
			title: "book",
			lang: "en",
			kind: "xlsx",
			summaries: result.info.sheets,
			date1904: false,
			showFormulas: false
		}
		const bytes = async (deterministic: boolean): Promise<Uint8Array> => {
			const pdf = await sheetPdf(result.session, request, { deterministic })

			if (!pdf.ok) throw new Error(`expected a PDF, got ${pdf.reason}`)

			return new Uint8Array(await pdf.blob.arrayBuffer())
		}

		const first = await bytes(true)

		expect(await bytes(true)).toEqual(first)
		expect(await bytes(false)).not.toEqual(first)

		const archival = await sheetPdf(result.session, request, { deterministic: true, pdfa: true })

		if (!archival.ok) throw new Error(`expected a PDF, got ${archival.reason}`)

		const archived = new Uint8Array(await archival.blob.arrayBuffer())
		const text = Buffer.from(archived).toString("latin1")

		expect(text).toContain("<pdfaid:part>2</pdfaid:part>")
		expect(inflatedStreams(archived)).toContain("/GTS_PDFA1")
		expect(Buffer.from(first).toString("latin1")).not.toContain("pdfaid:part")
		host.dispose()
		close()
	})
})

describe("a sheet worker's engine", () => {
	// Rows of a value and two formulas, a volatile one before them that nothing reads.
	const ROWS = 12_000
	const body = `<sheetData><row r="1"><c r="E1"><f>TODAY()</f><v>1</v></c></row>${Array.from({ length: ROWS }, (_, i) => {
		const r = String(i + 2)

		return `<row r="${r}"><c r="A${r}"><v>${r}</v></c><c r="B${r}"><f>A${r}*2+SUM(A${r},A${r})</f><v>1</v></c><c r="C${r}"><f>IF(B${r}&gt;1,A${r},0)</f><v>1</v></c></row>`
	}).join("")}</sheetData>`

	// The workbook open in a worker, once its session starts to prepare what viewing it shows. `building`: the engine's
	// own build, after the cells it is built from are known.
	async function preparing() {
		// Turns by timers: a port posting to itself, as the worker's turns do, starves other ports in Node, not in browsers.
		vi.stubGlobal("MessageChannel", undefined)

		const prototype = XlsxDocument.prototype as unknown as { buildingEngine: () => Generator<void, unknown> }
		const building = vi.spyOn(prototype, "buildingEngine")
		const prepare = XlsxDocument.prototype.prepare
		let prepared: Promise<void> = Promise.resolve()
		let started = (): void => undefined
		const start = new Promise<void>(resolve => (started = resolve))

		vi.spyOn(XlsxDocument.prototype, "prepare").mockImplementation(function (this: XlsxDocument, ...args) {
			// Every look at the clock ends a slice, however fast the machine.
			let now = Date.now()

			vi.spyOn(Date, "now").mockImplementation(() => (now += 10))
			started()

			return (prepared = prepare.apply(this, args))
		})

		const { host, close } = workerPair({})
		const session = opened(await host.open(buildFixture({ sheets: [{ name: "One", body }] }), { kind: "xlsx" }, () => undefined))

		await start

		return { session, building, prepared: () => prepared, close: () => (host.dispose(), close()) }
	}

	it("answers tiles while it reads which cells a viewed workbook calculates again", { timeout: 30_000 }, async () => {
		const { session, building, prepared, close } = await preparing()
		const tile = await firstTile(session, 0)

		expect(building).not.toHaveBeenCalled()
		expect(tile.count).toBeGreaterThan(0)
		await prepared()
		expect(building).toHaveBeenCalledTimes(1)
		// Today's serial, not the file's.
		expect(tileEntry(await firstTile(session, 0), 0, 4)?.text).not.toBe("1")
		close()
	})

	it("ends reading them when the session closes meanwhile", { timeout: 30_000 }, async () => {
		const { session, building, prepared, close } = await preparing()

		session.close()
		await prepared()
		expect(building).not.toHaveBeenCalled()
		close()
	})
})
