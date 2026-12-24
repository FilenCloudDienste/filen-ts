import { describe, expect, it, vi } from "vitest"
import type { TFunction } from "i18next"
import type { AnyFile } from "@filen/sdk-rs"
import { savePortReader, savePortWriter, type SavePortEnd } from "@filen/shared/savePort"
import { PDF_DESKTOP_MEMORY } from "@filen/office/core/pdfedit"
import type { PdfCommandResult, PdfEditState } from "@filen/office/core/pdfedit"
import { PdfEditSessionModel } from "@filen/office/react/pdfedit"
import type { DriveItem } from "@/features/drive/lib/item"
import { PdfPagesController, type PdfPagesHost } from "@/features/pdf/pages/pagesController"
import {
	BOOKMARK_STARTS_SLACK,
	bookmarkStarts,
	cropMargins,
	hasMargins,
	pageShown,
	unrotateMargins
} from "@/features/pdf/pages/pagesSurface.logic"
import { extendSelection, rangeAnchor } from "@/features/pdf/pages/organise.logic"
import { sessionBehind } from "@/features/pdf/pages/followPages"
import type { PdfEngine } from "@/features/pdf/session/engineWorker"
import { previewPdfPages } from "@/locales/en/previewPdf/pages"

// A drive PDF's sync range channel: its close counted (the real one holds a Web Lock and a shared buffer).
const syncRange = vi.hoisted(() => ({ closed: 0 }))

vi.mock("@/lib/media/syncRange", async importOriginal => ({
	...(await importOriginal<typeof import("@/lib/media/syncRange")>()),
	openSyncRange: (file: { size: bigint }) => {
		const { port1 } = new MessageChannel()

		return Promise.resolve({
			channel: { buffer: new SharedArrayBuffer(8), port: port1, length: Number(file.size) },
			close: () => {
				syncRange.closed++
			}
		})
	}
}))

// The pages controller: page ids and the selection following each change, the live region's sentence, the last-page
// refusal, the rail's current page against the viewer's, a second PDF's password prompt, and new files made one at a
// time (written, checked, uploaded, ended); and the crop geometry helpers.

const t = ((key: string, params: Record<string, unknown> = {}) => {
	const catalog: Record<string, string> = previewPdfPages
	const count = params["count"]
	const plural = typeof count === "number" ? catalog[`${key}_${count === 1 ? "one" : "other"}`] : undefined
	const text = plural ?? catalog[key] ?? key

	return text.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(params[name]))
}) as unknown as TFunction<"preview">

function state(pageCount: number, extra: Partial<PdfEditState> = {}): PdfEditState {
	return { pageCount, tagged: false, revision: 1, ...extra } as unknown as PdfEditState
}

interface FakeSession {
	readonly session: PdfEditSessionModel
	readonly dispatched: { command: string; args: unknown }[]
	readonly calls: { op: string; args: unknown }[]
	count: number
}

// A session whose commands answer with the pages `touched` gives back, its engine with `engine`.
function fakeSession(
	count: number,
	touched: (command: string, args: unknown) => { readonly pages: number[]; readonly count: number; readonly tagged?: boolean },
	engine: (op: string, args: unknown) => Promise<unknown> = () => Promise.resolve(null)
): FakeSession {
	const fake: FakeSession = {
		session: null as unknown as PdfEditSessionModel,
		dispatched: [],
		calls: [],
		count
	}
	const session = {
		getSnapshot: () => ({ state: state(fake.count) }),
		dispatch: (command: string, args: unknown, _op?: unknown, transfer?: Transferable[]): Promise<PdfCommandResult> => {
			fake.dispatched.push({ command, args })

			// As postMessage would: a transferred buffer is detached here.
			if (transfer !== undefined) structuredClone(args, { transfer })

			const result = touched(command, args)

			fake.count = result.count

			return Promise.resolve({ pages: result.pages, state: state(result.count, { tagged: result.tagged ?? false }), widgets: [] })
		},
		engine: {
			call: (op: string, args: unknown) => {
				fake.calls.push({ op, args })

				return engine(op, args)
			},
			queued: () => ({ promise: Promise.reject(new Error("no renders")), cancel: () => undefined })
		}
	}

	Object.assign(fake, { session })

	return fake
}

function host(
	fake: FakeSession,
	overrides: Partial<PdfPagesHost> = {}
): PdfPagesHost & { failed: string[]; copied: string[][]; reduced: [string, number, number][] } {
	const failed: string[] = []
	const copied: string[][] = []
	const reduced: [string, number, number][] = []

	return {
		t,
		edit: change => {
			void change(fake.session)
		},
		access: "authed",
		password: () => undefined,
		memory: () => PDF_DESKTOP_MEMORY,
		openVerifier: () => Promise.reject(new Error("no verifier")),
		openEditor: () => Promise.reject(new Error("no editor")),
		write: () => Promise.resolve(null),
		writeFile: () => Promise.resolve(null),
		fileSize: 1000,
		onCopied: names => {
			copied.push([...names])
		},
		onReduced: (name, _item, size, original) => {
			reduced.push([name, size, original])
		},
		onFailed: key => {
			failed.push(key)
		},
		failed,
		copied,
		reduced,
		...overrides
	}
}

async function settle(): Promise<void> {
	for (let turn = 0; turn < 10; turn++) await Promise.resolve()
}

describe("page changes", () => {
	it("keeps a moved page's id, follows it with the current page and says where it went", async () => {
		const fake = fakeSession(4, () => ({ pages: [0, 1, 2], count: 4 }))
		const controller = new PdfPagesController()
		const navigate = vi.fn()

		controller.bind(host(fake))
		controller.setNavigator(navigate)
		controller.sync(4)

		const ids = controller.getSnapshot().ids

		controller.choose(2)
		controller.move([2], { before: 0 })
		await settle()

		const view = controller.getSnapshot()

		expect(fake.dispatched).toEqual([{ command: "pages.move", args: { order: [2, 0, 1, 3] } }])
		expect(view.ids).toEqual([ids[2], ids[0], ids[1], ids[3]])
		expect(view.current).toBe(0)
		expect(navigate).toHaveBeenLastCalledWith(0)
		expect(view.announcement).toBe("Page 3 moved to position 1")
		expect(view.changed).toEqual([ids[2], ids[0], ids[1]])
	})

	it("deletes, duplicates and inserts with new ids where pages are new, and the selection following", async () => {
		const fake = fakeSession(4, (command, args) => {
			if (command === "pages.delete") return { pages: [1, 2], count: 3 }
			if (command === "pages.duplicate") return { pages: [1, 2, 3], count: 4 }

			return { pages: [1], count: (fake.count += 0) + 1, tagged: (args as { at?: number }).at === 1 }
		})
		const controller = new PdfPagesController()

		controller.bind(host(fake))
		controller.sync(4)

		const ids = controller.getSnapshot().ids

		controller.select(new Set([1, 3]))
		controller.remove([1])
		await settle()
		expect(controller.getSnapshot().ids).toEqual([ids[0], ids[2], ids[3]])
		expect([...controller.getSnapshot().selected]).toEqual([2])
		expect(controller.getSnapshot().announcement).toBe("Page 2 deleted")

		controller.duplicate([0])
		await settle()

		const duplicated = controller.getSnapshot().ids

		expect(duplicated).toHaveLength(4)
		expect(duplicated[0]).toBe(ids[0])
		expect(ids).not.toContain(duplicated[1])
		expect(controller.getSnapshot().announcement).toBe("Page 1 duplicated")

		controller.choose(0)
		controller.insertBlank()
		await settle()
		expect(fake.dispatched.at(-1)).toEqual({ command: "pages.insertBlank", args: { at: 1, count: 1 } })
		expect(controller.getSnapshot().ids).toHaveLength(5)
		expect(controller.getSnapshot().announcement).toBe("Page inserted at position 2")
		// A tagged document's notice shows once.
		expect(controller.getSnapshot().taggedNotice).toBe(true)
		controller.dismissTagged()
		controller.choose(0)
		controller.insertBlank()
		await settle()
		expect(controller.getSnapshot().taggedNotice).toBe(false)
	})

	it("refuses to delete every page, and big or empty pictures, without asking the engine", () => {
		const fake = fakeSession(2, () => ({ pages: [], count: 2 }))
		const controller = new PdfPagesController()
		const bound = host(fake)

		controller.bind(bound)
		controller.sync(2)
		controller.remove([0, 1])
		controller.insertImage(new File([], "empty.png"))
		expect(fake.dispatched).toEqual([])
		expect(bound.failed).toEqual(["previewPdfPagesLastPage", "previewPdfPagesInsertImageFailed"])
	})

	it("moves an inserted picture's bytes to the engine instead of copying them", async () => {
		const fake = fakeSession(2, () => ({ pages: [1], count: 3 }))
		const controller = new PdfPagesController()

		controller.bind(host(fake))
		controller.sync(2)
		controller.insertImage(new File([new Uint8Array(16)], "scan.png"))

		for (let turn = 0; turn < 5 && fake.dispatched.length === 0; turn++) await new Promise(resolve => setTimeout(resolve, 0))

		const sent = fake.dispatched[0]

		expect(sent?.command).toBe("pages.insertImage")
		expect((sent?.args as { bytes: Uint8Array }).bytes.byteLength).toBe(0)
	})

	it("lays page marks out in the engine, then adds them as one step with the overlay moved, not copied", async () => {
		const spec = {
			kind: "bates",
			prefix: "X",
			suffix: "",
			start: 1,
			digits: 3,
			slot: "bottomRight",
			margin: { x: 36, y: 36 },
			style: { face: "sans", bold: false, size: 10, color: 0, opacity: 1 }
		} as const
		const fake = fakeSession(
			3,
			() => ({ pages: [0, 2], count: 3 }),
			op => Promise.resolve(op === "marksPrepare" ? { bytes: new Uint8Array(8), missing: false } : null)
		)
		const controller = new PdfPagesController()

		controller.bind(host(fake))
		controller.sync(3)

		expect(await controller.addMarks([0, 2], spec)).toBe(true)
		expect(fake.calls).toEqual([{ op: "marksPrepare", args: { pages: [0, 2], spec } }])
		expect(fake.dispatched[0]?.command).toBe("pageMarks.add")
		expect(fake.dispatched[0]?.args).toMatchObject({ pages: [0, 2], kind: "bates" })
		expect((fake.dispatched[0]?.args as { overlay: Uint8Array }).overlay.byteLength).toBe(0)
		expect(controller.getSnapshot().announcement).toBe("Marks added to 2 pages")

		// A layout the engine refuses adds nothing and resolves false (the editor reports it).
		const refused = fakeSession(
			3,
			() => ({ pages: [], count: 3 }),
			() => Promise.reject(new Error("refused"))
		)
		const other = new PdfPagesController()

		other.bind(
			host(refused, {
				edit: change => {
					void change(refused.session).catch(() => undefined)
				}
			})
		)
		expect(await other.addMarks([0], spec)).toBe(false)
		expect(refused.dispatched).toEqual([])
	})

	it("tells of characters no font draws once the marks were added", async () => {
		const spec = { kind: "watermark" } as never

		for (const missing of [true, false]) {
			const told = vi.fn()
			const fake = fakeSession(
				2,
				() => ({ pages: [0], count: 2 }),
				() => Promise.resolve({ bytes: new Uint8Array(8), missing })
			)
			const controller = new PdfPagesController()

			Object.assign(fake.session, { onMissingGlyphs: told })
			controller.bind(host(fake))
			controller.sync(2)
			expect(await controller.addMarks([0], spec)).toBe(true)
			expect(told).toHaveBeenCalledTimes(missing ? 1 : 0)
		}
	})

	it("keeps a page chosen in the rail current while it shows, then follows the view", () => {
		const controller = new PdfPagesController()

		controller.sync(5)
		controller.choose(4)
		// The view cannot bring the last page to the top: it reports the page above it.
		controller.viewerPage(3, page => page === 4 || page === 3)
		expect(controller.getSnapshot().current).toBe(4)
		// Scrolled away: the view's page is the current one again.
		controller.viewerPage(1, page => page === 1)
		expect(controller.getSnapshot().current).toBe(1)
		controller.viewerPage(2, () => true)
		expect(controller.getSnapshot().current).toBe(2)
	})

	it("keeps the selection when a range is extended to a page, and drops it on a plain choice", async () => {
		const controller = new PdfPagesController()

		controller.sync(5)
		controller.select(new Set([1, 2, 3]))
		controller.choose(3)
		expect([...controller.getSnapshot().selected]).toEqual([1, 2, 3])
		await settle()
		controller.choose(2)
		expect(controller.getSnapshot().selected.size).toBe(0)
		expect(controller.targets()).toEqual([2])
	})

	it("asks a second PDF's password again after a wrong one, and inserts nothing when cancelled", async () => {
		let attempts = 0
		const fake = fakeSession(
			2,
			() => ({ pages: [2, 3], count: 4 }),
			(op, args) => {
				if (op !== "attachSource") return Promise.resolve(null)

				attempts++

				return Promise.resolve(
					(args as { password?: string }).password === "secret"
						? { status: "open", source: 7, pageCount: 2 }
						: { status: "password" }
				)
			}
		)
		const controller = new PdfPagesController()

		controller.bind(host(fake))
		controller.sync(2)
		controller.choose(1)
		controller.insertPdf({ kind: "device", file: new File([new Uint8Array(10)], "other.pdf") })
		await vi.waitFor(() => {
			expect(controller.getSnapshot().password).toEqual({ attempt: "initial" })
		})
		controller.answerPassword("nope")
		await vi.waitFor(() => {
			expect(controller.getSnapshot().password).toEqual({ attempt: "retry" })
		})
		controller.answerPassword("secret")
		await vi.waitFor(() => {
			expect(fake.dispatched).toEqual([{ command: "pages.insertFrom", args: { at: 2, source: 7, pages: [0, 1] } }])
		})
		expect(attempts).toBe(3)
		expect(controller.getSnapshot().announcement).toBe("2 pages inserted at position 3")

		controller.insertPdf({ kind: "device", file: new File([new Uint8Array(10)], "locked.pdf") })
		await vi.waitFor(() => {
			expect(controller.getSnapshot().password).not.toBeNull()
		})
		controller.answerPassword(null)
		await settle()
		expect(fake.dispatched).toHaveLength(1)
		controller.sessionChanged(null)
	})

	it("releases a drive PDF held for inserting once when the viewer goes, even with the session unchanged", async () => {
		syncRange.closed = 0

		const fake = fakeSession(
			2,
			() => ({ pages: [2], count: 3 }),
			op => Promise.resolve(op === "attachSource" ? { status: "open", source: 3, pageCount: 1 } : null)
		)
		const controller = new PdfPagesController()

		controller.bind(host(fake))
		controller.sync(2)
		controller.insertPdf({ kind: "drive", file: { size: 10n } as unknown as AnyFile })
		await vi.waitFor(() => {
			expect(fake.dispatched).toHaveLength(1)
		})
		// The same session goes on: nothing is released yet.
		controller.sessionChanged(fake.session)
		expect(syncRange.closed).toBe(0)

		controller.dispose()
		controller.dispose()
		expect(syncRange.closed).toBe(1)
	})
})

// A document of labelled pages (P1, P2, ...) whose changes wait until `run`, as while the editor starts or a save holds
// it.
function waitingDocument(count: number, engine?: (op: string, args: unknown) => Promise<unknown>) {
	let pages = Array.from({ length: count }, (_, index) => `P${String(index + 1)}`)
	const applyCommand = (command: string, args: unknown): void => {
		const given = args as { pages: number[]; order: number[]; at: number; count?: number }

		if (command === "pages.move") pages = given.order.map(page => pages[page] ?? "")
		else if (command === "pages.delete") pages = pages.filter((_, page) => !given.pages.includes(page))
		else if (command === "pages.duplicate")
			pages = pages.flatMap((page, at) => (given.pages.includes(at) ? [page, `${page}'`] : [page]))
		else if (command === "pages.insertBlank") pages.splice(given.at, 0, "new")
		else if (command === "pages.insertFrom") pages.splice(given.at, 0, ...given.pages.map(page => `X${String(page + 1)}`))
	}
	const fake = fakeSession(
		count,
		(command, args) => {
			applyCommand(command, args)

			return { pages: [], count: pages.length }
		},
		engine
	)
	const waiting: { change: (session: PdfEditSessionModel) => Promise<unknown>; kind: string | undefined }[] = []
	const errors: unknown[] = []
	const bound = host(fake, {
		edit: (change, _dropped, kind) => {
			waiting.push({ change, kind })
		}
	})
	const controller = new PdfPagesController()

	controller.bind(bound)
	controller.sync(count)

	return {
		fake,
		controller,
		bound,
		errors,
		waiting,
		labels: () => pages.join(" "),
		run: async (): Promise<void> => {
			for (const { change } of waiting.splice(0)) {
				await change(fake.session).catch((error: unknown) => {
					errors.push(error)
				})
			}
		}
	}
}

describe("page changes waiting behind others", () => {
	it("moves on one place per press, and back again", async () => {
		const doc = waitingDocument(5)

		doc.controller.choose(0)
		doc.controller.move([0], { by: 1 })
		doc.controller.move([0], { by: 1 })
		doc.controller.move([0], { by: 1 })
		doc.controller.move([0], { by: -1 })
		await doc.run()
		expect(doc.labels()).toBe("P2 P3 P1 P4 P5")
		expect(doc.controller.getSnapshot().current).toBe(2)
		expect(doc.controller.getSnapshot().announcement).toBe("Page 4 moved to position 3")
	})

	it("stops at either end without a change", async () => {
		const doc = waitingDocument(3)

		// Nothing is waiting: the editor is not even asked.
		doc.controller.move([0], { by: -1 })
		expect(doc.waiting).toHaveLength(0)
		doc.controller.move([1], { by: 1 })
		doc.controller.move([1], { by: 1 })
		await doc.run()
		expect(doc.labels()).toBe("P1 P3 P2")
		expect(doc.fake.dispatched).toHaveLength(1)
	})

	it("drops pages before the page they were dropped on, or the next one left of those after it", async () => {
		const doc = waitingDocument(6)

		doc.controller.remove([0, 3])
		doc.controller.move([5], { before: 3 })
		doc.controller.move([1], { before: 6 })
		await doc.run()
		expect(doc.labels()).toBe("P3 P6 P5 P2")
	})

	it("deletes the pages chosen, once", async () => {
		const doc = waitingDocument(8)

		doc.controller.remove([1, 2, 3])
		doc.controller.remove([1, 2, 3])
		doc.controller.remove([4])
		await doc.run()
		expect(doc.labels()).toBe("P1 P6 P7 P8")
		expect(doc.fake.dispatched).toHaveLength(2)
		expect(doc.controller.getSnapshot().announcement).toBe("Page 2 deleted")
		expect(doc.errors).toEqual([])
	})

	it("keeps the last page when two deletes together ask for every page", async () => {
		const doc = waitingDocument(3)

		doc.controller.remove([0, 1])
		doc.controller.remove([2])
		await doc.run()
		expect(doc.labels()).toBe("P3")
		expect(doc.bound.failed).toEqual(["previewPdfPagesLastPage"])
	})

	it("turns, crops, copies and adds after the pages chosen", async () => {
		const doc = waitingDocument(6)

		doc.controller.setCurrent(3)
		doc.controller.move([0], { before: 6 })
		doc.controller.rotate([1, 3], 90)
		doc.controller.crop([2], { left: 1, top: 0, right: 0, bottom: 0 }, false)
		doc.controller.cropToContent([4])
		doc.controller.duplicate([1])
		doc.controller.insertBlank()
		await doc.run()
		expect(doc.fake.dispatched.slice(1, 4)).toEqual([
			{ command: "pages.rotate", args: { pages: [0, 2], degrees: 90 } },
			{ command: "crop.set", args: { pages: [1], margins: { left: 1, top: 0, right: 0, bottom: 0 } } },
			{ command: "crop.toContent", args: { pages: [3], padding: 0 } }
		])
		expect(doc.labels()).toBe("P2 P2' P3 P4 new P5 P6 P1")
	})

	it("adds after the nearest page left before the one it was asked after", async () => {
		const doc = waitingDocument(4)

		doc.controller.setCurrent(2)
		doc.controller.remove([1, 2])
		doc.controller.insertBlank()
		await doc.run()
		expect(doc.labels()).toBe("P1 new P4")
	})

	it("deletes the page chosen while a second PDF was still being read", async () => {
		const attach = Promise.withResolvers<unknown>()
		const doc = waitingDocument(6, op => (op === "attachSource" ? attach.promise : Promise.resolve(null)))

		doc.controller.insertPdf({ kind: "device", file: new File([new Uint8Array(10)], "other.pdf") })
		doc.controller.remove([4])

		const ran = doc.run()

		await settle()
		attach.resolve({ status: "open", source: 1, pageCount: 3 })
		await ran
		expect(doc.labels()).toBe("P1 X1 X2 X3 P2 P3 P4 P6")
		doc.controller.dispose()
	})

	it("reports a change whose pages an undo replaced, and changes nothing", async () => {
		const doc = waitingDocument(4)

		doc.controller.remove([1])
		doc.controller.rotate([1], 90)
		doc.controller.sync(5)
		await doc.run()
		expect(doc.fake.dispatched).toEqual([])
		expect(doc.errors).toHaveLength(2)
		expect(doc.controller.getSnapshot().changing).toBe(false)
	})

	it("waits for an undo still unanswered, and changes nothing once it brought a page back", async () => {
		for (const back of [1, 0]) {
			const answer = Promise.withResolvers<unknown>()
			const engine = { call: (op: string) => (op === "undo" ? answer.promise : dispatched(op)) }
			const dispatched = vi.fn((_op: string) => Promise.resolve({ pages: [], widgets: [], state: state(3) }))
			const document = { next: () => document, unrestricted: () => document }
			const open = {
				...state(4),
				restrictions: { print: true, edit: true, annotate: true, form: true, assemble: true, owner: false }
			}
			const session = new PdfEditSessionModel(engine as never, document as never, open)
			const errors: unknown[] = []
			const followed = vi.fn()
			const controller = new PdfPagesController()

			controller.bind(
				host(
					fakeSession(4, () => ({ pages: [], count: 4 })),
					{
						edit: change => {
							change(session).catch((error: unknown) => {
								errors.push(error)
							})
						}
					}
				)
			)
			controller.sync(4)
			void session.undo()
			controller.remove([2])
			controller
				.follow(async live => {
					await live.dispatch("annotations.delete", { page: 2, id: 1 })
					followed()
				})(session)
				.catch((error: unknown) => {
					errors.push(error)
				})
			await settle()
			expect(dispatched).not.toHaveBeenCalled()

			answer.resolve({ pages: [], widgets: [], state: { ...open, pageCount: 4 + back, revision: 2 } })
			await settle()
			expect(errors).toHaveLength(back === 1 ? 2 : 0)
			expect(dispatched).toHaveBeenCalledTimes(back === 1 ? 0 : 2)
			expect(followed).toHaveBeenCalledTimes(back === 1 ? 0 : 1)
			expect(controller.getSnapshot().changing).toBe(false)
		}
	})

	it("draws the pages an undo changed while a delete is unanswered, whether it is made or refused", async () => {
		for (const refused of [false, true]) {
			const fake = fakeSession(6, () => ({ pages: [4], count: 5 }))
			const dispatch = fake.session.dispatch.bind(fake.session)
			const answer = Promise.withResolvers<undefined>()
			const controller = new PdfPagesController()

			fake.session.dispatch = (...sent) => answer.promise.then(() => dispatch(...sent))
			controller.bind(
				host(fake, {
					edit: change => {
						change(fake.session).catch(() => undefined)
					}
				})
			)
			controller.sync(6)

			const { ids } = controller.getSnapshot()

			controller.remove([4])
			await settle()
			controller.invalidate(ids.slice(0, 3))
			// The delete's own, its pages by the ids before it.
			if (!refused) controller.invalidate(ids.slice(4, 5))
			// Nothing is drawn for a page about to go, or twice.
			expect(controller.getSnapshot().changed).toEqual([])

			if (refused) answer.reject(new Error("refused"))
			else answer.resolve(undefined)

			await settle()
			expect(controller.getSnapshot().changed).toEqual(refused ? ids.slice(0, 3) : [ids[0], ids[1], ids[2], ids[5]])

			// Said once: the next change redraws its own pages only.
			fake.session.dispatch = dispatch
			controller.rotate([4], 90)
			await settle()
			expect(controller.getSnapshot().changed).toEqual([controller.getSnapshot().ids[4]])
		}
	})

	it("marks and draws the pages chosen, and leaves out those gone", async () => {
		const doc = waitingDocument(5, op =>
			Promise.resolve(
				op === "marksPrepare"
					? { bytes: new Uint8Array(8), missing: false }
					: { bytes: new Uint8Array([1]), width: 1, height: 1, dpi: 72 }
			)
		)
		const spec = { kind: "watermark" } as never

		Object.assign(doc.bound, {
			writeFile: (_blob: Blob, extension: string, suffix: (number: number) => string) =>
				Promise.resolve({ outcome: { status: "success", item: { data: { uuid: "u" } } }, name: `${suffix(1)}.${extension}` })
		})
		doc.controller.remove([0, 1])

		const marked = doc.controller.addMarks([1, 2, 4], spec)
		const none = doc.controller.addMarks([0], spec)
		const drawn = doc.controller.exportImages([0, 3], "png", 72)

		expect(doc.waiting.map(entry => entry.kind ?? "change")).toEqual(["change", "change", "change", "read"])
		await doc.run()
		expect(await marked).toBe(true)
		expect(await none).toBe(false)
		expect(await drawn).toBe(true)
		expect(doc.fake.calls.filter(call => call.op === "marksPrepare").map(call => call.args)).toEqual([{ pages: [0, 2], spec }])
		expect(doc.fake.calls.filter(call => call.op === "pageImage").map(call => (call.args as { page: number }).page)).toEqual([1])
		expect(doc.bound.copied).toEqual([["page 2.png"]])
	})
})

describe("a tool's change waiting behind page changes", () => {
	const ref = { page: 2, id: 9 }

	it("runs on the session itself while every page stands where it did", async () => {
		const doc = waitingDocument(4)
		let ranOn: PdfEditSessionModel | null = null
		const change = doc.controller.follow(session => {
			ranOn = session

			return Promise.resolve()
		})

		doc.controller.rotate([0], 90)
		await doc.run()
		await change(doc.fake.session)
		expect(ranOn).toBe(doc.fake.session)
	})

	it("follows its pages, nested ones too, in commands and engine requests", async () => {
		const doc = waitingDocument(5)
		const bytes = new Uint8Array([1, 2])
		const change = doc.controller.follow(async session => {
			await session.engine.call("widgets", { pages: [2, 4] })
			await session.dispatch("annotations.delete", ref)
			await session.dispatch("redact.markFindings", {
				findings: [
					{ page: 0, quads: [] },
					{ page: 4, quads: [] }
				]
			})
			await session.dispatch("links.set", { ...ref, destination: { kind: "page", page: 1 } })
			await session.dispatch("ocr.applyPage", { page: 3, pdf: bytes, matrix: [1, 0, 0, 1, 0, 0] })

			return session.getSnapshot().state.pageCount
		})

		doc.controller.remove([0])
		doc.controller.move([1], { before: 5 })
		await doc.run()
		doc.fake.dispatched.length = 0
		// P3 P4 P5 P2
		expect(await change(doc.fake.session)).toBe(4)
		expect(doc.fake.calls).toEqual([{ op: "widgets", args: { pages: [0, 2] } }])
		expect(doc.fake.dispatched).toEqual([
			{ command: "annotations.delete", args: { page: 0, id: 9 } },
			{ command: "redact.markFindings", args: { findings: [{ page: 2, quads: [] }] } },
			{ command: "links.set", args: { page: 0, id: 9, destination: { kind: "page", page: 3 } } },
			{ command: "ocr.applyPage", args: { page: 1, pdf: bytes, matrix: [1, 0, 0, 1, 0, 0] } }
		])
		expect((doc.fake.dispatched[3]?.args as { pdf: Uint8Array }).pdf).toBe(bytes)
	})

	it("ends quietly without a command once its page is gone, its own failure handling run", async () => {
		const doc = waitingDocument(4)
		const refused = vi.fn()
		const change = doc.controller.follow(session =>
			session.dispatch("annotations.delete", ref).catch((error: unknown) => {
				refused()

				throw error
			})
		)

		doc.controller.remove([2])
		await doc.run()
		doc.fake.dispatched.length = 0
		await expect(change(doc.fake.session)).resolves.toBeUndefined()
		expect(refused).toHaveBeenCalledTimes(1)
		expect(doc.fake.dispatched).toEqual([])
	})

	it("fails when an undo replaced the pages, and still runs one that names none", async () => {
		const doc = waitingDocument(4)
		const change = doc.controller.follow(session => session.dispatch("annotations.delete", ref))
		const whole = doc.controller.follow(session => session.dispatch("forms.reset", {}))

		doc.controller.sync(5)
		await expect(change(doc.fake.session)).rejects.toThrow("the pages")
		await whole(doc.fake.session)
		expect(doc.fake.dispatched).toEqual([{ command: "forms.reset", args: {} }])
	})

	it("leaves the page numbers alone that the run itself read from the engine", async () => {
		const doc = waitingDocument(4, op => Promise.resolve(op === "redactMarks" ? [{ page: 0, id: 1 }] : null))
		const seen: PdfEditSessionModel[] = []
		const change = doc.controller.follow(async session => {
			seen.push(session)

			for (const mark of await session.engine.call("redactMarks", {}))
				await session.dispatch("redact.apply", { page: mark.page, removeAnnotations: false, terms: [], sanitize: false })
		})

		doc.controller.remove([0])
		await doc.run()
		await change(doc.fake.session)
		expect(doc.fake.dispatched.at(-1)).toMatchObject({ command: "redact.apply", args: { page: 0 } })
		expect(seen.map(session => session === doc.fake.session)).toEqual([false])
		expect(seen.map(sessionBehind)).toEqual([doc.fake.session])
	})
})

describe("the selection's range anchor", () => {
	const anchorOf = (controller: PdfPagesController): number => {
		const { ids, anchor, selected, current } = controller.getSnapshot()

		return rangeAnchor(ids, anchor, selected, current)
	}
	// What the rail does for Shift with a click or an arrow.
	const extend = (controller: PdfPagesController, index: number): number[] => {
		const from = anchorOf(controller)

		controller.select(extendSelection(controller.getSnapshot().selected, from, index, "range"))
		controller.setAnchor(from)
		controller.choose(index)

		return [...controller.getSnapshot().selected]
	}

	it("stays while a range is extended, and moves with a plain choice", async () => {
		const controller = new PdfPagesController()

		controller.sync(8)
		controller.choose(1)
		await settle()
		expect(extend(controller, 4)).toEqual([1, 2, 3, 4])
		await settle()
		expect(extend(controller, 6)).toEqual([1, 2, 3, 4, 5, 6])
		await settle()
		expect(extend(controller, 0)).toEqual([0, 1])
		await settle()
		controller.choose(5)
		await settle()
		expect(extend(controller, 7)).toEqual([5, 6, 7])
	})

	it("is the page toggled in, and the current page once the view moved on", async () => {
		const controller = new PdfPagesController()

		controller.sync(30)
		controller.choose(2)
		await settle()
		controller.select(new Set([2, 6]))
		controller.setAnchor(6)
		await settle()
		expect(extend(controller, 8)).toEqual([6, 7, 8])
		await settle()
		controller.setCurrent(20)
		expect(extend(controller, 21)).toEqual([20, 21])
	})

	it("follows its page through a move, and falls back to the current page once it is gone", async () => {
		const doc = waitingDocument(6)

		doc.controller.choose(1)
		await settle()
		extend(doc.controller, 2)
		await settle()
		doc.controller.move([1, 2], { by: 2 })
		await doc.run()
		expect(extend(doc.controller, 5)).toEqual([3, 4, 5])
		await settle()
		doc.controller.remove([3])
		await doc.run()
		expect(anchorOf(doc.controller)).toBe(doc.controller.getSnapshot().current)
	})
})

describe("new files of pages", () => {
	// An engine holding written files: checkSaved passes, writeOutput streams `bytes` over the save port.
	function copyEngine(bytes: Uint8Array, check: { ok: boolean } = { ok: true }) {
		return async (op: string, args: unknown): Promise<unknown> => {
			switch (op) {
				case "extractBegin":
					return { status: "written", size: bytes.length, pageCount: 1, encryption: "None", flattenedSignatures: 0 }
				case "serveOutput":
					return null
				case "writeOutput": {
					const writer = savePortWriter((args as { port: SavePortEnd }).port)

					writer.announce()
					await writer.write(bytes)
					await writer.close()
					writer.commit()

					return { uploaded: await writer.uploaded }
				}
				case "saveEnd":
					return { state: state(3), heapBytes: 0, history: "kept" }
				default:
					return check
			}
		}
	}

	function verifier(check: { ok: boolean }): () => Promise<PdfEngine> {
		return () =>
			Promise.resolve({
				client: { call: () => Promise.resolve(check) },
				opened: { status: "open" },
				close: () => Promise.resolve({ heapBytes: 0 })
			} as unknown as PdfEngine)
	}

	it("writes, checks and uploads each file in turn, then deletes the extracted pages", async () => {
		const bytes = new Uint8Array([37, 80, 68, 70])
		const fake = fakeSession(3, () => ({ pages: [0], count: 2 }), copyEngine(bytes))
		const uploads: number[][] = []
		const controller = new PdfPagesController()
		const bound = host(fake, {
			openVerifier: verifier({ ok: true }),
			write: async (content, suffix) => {
				const reader = savePortReader(content.port)
				const read: number[] = []

				for (let chunk = await reader.read(); chunk !== undefined; chunk = await reader.read()) read.push(...chunk)

				reader.settled(true)
				uploads.push(read)

				return {
					outcome: { status: "success", item: { data: { uuid: "u" } } as DriveItem },
					name: `copy ${suffix(1)}.pdf`
				} as never
			}
		})

		controller.bind(bound)
		controller.sync(3)

		const saved = await controller.makeCopies(
			[
				{ ranges: [{ first: 1, last: 1 }], suffix: () => "a" },
				{ ranges: [{ first: 3, last: 3 }], suffix: () => "b" }
			],
			{ protect: false, deletes: [0], failedKey: "previewPdfExtractFailed" }
		)

		expect(saved).toBe(true)
		expect(uploads).toEqual([
			[37, 80, 68, 70],
			[37, 80, 68, 70]
		])
		expect(bound.copied).toEqual([["copy a.pdf", "copy b.pdf"]])
		expect(fake.calls.filter(call => call.op === "extractBegin").map(call => (call.args as { pages: number[] }).pages)).toEqual([
			[0],
			[2]
		])
		expect(fake.calls.filter(call => call.op === "saveEnd").map(call => (call.args as { outcome: string }).outcome)).toEqual([
			"copied",
			"copied"
		])
		expect(fake.dispatched).toEqual([{ command: "pages.delete", args: { pages: [0] } }])
		expect(controller.getSnapshot().progress).toBeUndefined()
	})

	it("frees the engine and fails the job when the upload is refused without reading the port", async () => {
		const engine = copyEngine(new Uint8Array([37, 80, 68, 70]))
		let writeOutput: "pending" | "settled" = "pending"
		const fake = fakeSession(
			3,
			() => ({ pages: [], count: 3 }),
			async (op, args) => {
				if (op !== "writeOutput") return engine(op, args)

				// The engine's write waits for the upload's pulls; only an abort on the other end lets it go.
				return engine(op, args).finally(() => {
					writeOutput = "settled"
				})
			}
		)
		const controller = new PdfPagesController()
		const bound = host(fake, {
			openVerifier: verifier({ ok: true }),
			// Over quota: answered at once, the port never read.
			write: () => Promise.resolve({ outcome: { status: "error" }, name: "copy.pdf" } as never)
		})

		controller.bind(bound)
		controller.sync(3)

		const saved = await controller.makeCopies([{ ranges: [{ first: 1, last: 1 }], suffix: () => "a" }], {
			protect: false,
			deletes: [],
			failedKey: "previewPdfSplitFailed"
		})

		expect(saved).toBe(false)
		expect(bound.failed).toEqual(["previewPdfSplitFailed"])
		expect(controller.getSnapshot().progress).toBeUndefined()
		expect(fake.calls.filter(call => call.op === "saveEnd").map(call => (call.args as { outcome: string }).outcome)).toEqual(["failed"])
		await vi.waitFor(() => {
			expect(writeOutput).toBe("settled")
		})
	})

	it("records the files made before one fails, says it failed once and deletes nothing", async () => {
		const fake = fakeSession(5, () => ({ pages: [], count: 0 }), copyEngine(new Uint8Array([37, 80, 68, 70])))
		const recorded: string[] = []
		let writes = 0
		const controller = new PdfPagesController()
		const bound = host(fake, {
			openVerifier: verifier({ ok: true }),
			write: async (content, suffix) => {
				writes++

				// The third upload is refused (a connection drop), its port never read.
				if (writes === 3) return { outcome: { status: "error" }, name: "copy.pdf" } as never

				const reader = savePortReader(content.port)

				while ((await reader.read()) !== undefined) {
					// Drained.
				}

				reader.settled(true)

				return {
					outcome: { status: "success", item: { data: { uuid: `u${String(writes)}` } } as DriveItem },
					name: `copy ${suffix(1)}.pdf`
				} as never
			},
			onCopied: (names, items) => {
				bound.copied.push([...names])

				for (const made of items) recorded.push(made.data.uuid)
			}
		})

		controller.bind(bound)
		controller.sync(5)

		const saved = await controller.makeCopies(
			["a", "b", "c", "d", "e"].map((suffix, index) => ({ ranges: [{ first: index + 1, last: index + 1 }], suffix: () => suffix })),
			{ protect: false, deletes: [0, 1, 2, 3, 4], failedKey: "previewPdfExtractFailed" }
		)

		expect(saved).toBe(false)
		expect(writes).toBe(3)
		expect(bound.copied).toEqual([["copy a.pdf", "copy b.pdf"]])
		expect(recorded).toEqual(["u1", "u2"])
		expect(bound.failed).toEqual(["previewPdfExtractFailed"])
		expect(fake.dispatched).toEqual([])
		expect(controller.getSnapshot().progress).toBeUndefined()
	})

	it("uploads nothing and deletes nothing when a file fails its check", async () => {
		const fake = fakeSession(3, () => ({ pages: [], count: 2 }), copyEngine(new Uint8Array([1])))
		const write = vi.fn()
		const controller = new PdfPagesController()
		const bound = host(fake, { openVerifier: verifier({ ok: false }), write })

		controller.bind(bound)
		controller.sync(3)

		const saved = await controller.makeCopies([{ ranges: [{ first: 1, last: 2 }], suffix: () => "a" }], {
			protect: false,
			deletes: [0, 1],
			failedKey: "previewPdfSplitFailed"
		})

		expect(saved).toBe(false)
		expect(write).not.toHaveBeenCalled()
		expect(bound.failed).toEqual(["previewPdfSplitFailed"])
		expect(fake.calls.filter(call => call.op === "saveEnd").map(call => (call.args as { outcome: string }).outcome)).toEqual(["failed"])
		expect(fake.dispatched).toEqual([])
	})

	it("says it failed, and settles, when the editor never starts", async () => {
		const fake = fakeSession(3, () => ({ pages: [], count: 3 }), copyEngine(new Uint8Array([1])))
		const controller = new PdfPagesController()
		const bound = host(fake, {
			edit: (_change, dropped) => {
				dropped?.()
			}
		})

		controller.bind(bound)
		controller.sync(3)

		const saved = await controller.makeCopies([{ ranges: [{ first: 1, last: 1 }], suffix: () => "a" }], {
			protect: false,
			deletes: [0],
			failedKey: "previewPdfSplitFailed"
		})

		expect(saved).toBe(false)
		expect(controller.getSnapshot().progress).toBeUndefined()
		expect(bound.failed).toEqual(["previewPdfSplitFailed"])
		expect(fake.calls).toEqual([])
	})

	it("copies and deletes the pages chosen when others went first, and is a read without deletes", async () => {
		const doc = waitingDocument(5, copyEngine(new Uint8Array([37, 80, 68, 70])))

		Object.assign(doc.bound, {
			openVerifier: verifier({ ok: true }),
			write: async (content: { port: MessagePort }) => {
				const reader = savePortReader(content.port)

				while ((await reader.read()) !== undefined) {
					// Drained.
				}

				reader.settled(true)

				return { outcome: { status: "success", item: { data: { uuid: "u" } } }, name: "copy.pdf" }
			}
		})
		doc.controller.remove([0, 1])

		const parts = [
			{ ranges: [{ first: 1, last: 1 }], suffix: () => "a" },
			{ ranges: [{ first: 2, last: 3 }], suffix: () => "b" }
		]
		const saved = doc.controller.makeCopies(parts, { protect: false, deletes: [1, 2], failedKey: "previewPdfExtractFailed" })
		const gone = doc.controller.makeCopies(parts.slice(0, 1), { protect: false, deletes: [], failedKey: "previewPdfSplitFailed" })

		expect(doc.waiting.map(entry => entry.kind ?? "change")).toEqual(["change", "change", "read"])
		await doc.run()
		expect(await saved).toBe(true)
		expect(await gone).toBe(false)
		expect(doc.fake.calls.filter(call => call.op === "extractBegin").map(call => (call.args as { pages: number[] }).pages)).toEqual([
			[0]
		])
		expect(doc.bound.failed).toEqual(["previewPdfSplitFailed"])
		expect(doc.labels()).toBe("P4 P5")
	})

	it("settles at once, showing no progress, when nothing is bound", async () => {
		const controller = new PdfPagesController()

		expect(
			await controller.makeCopies([{ ranges: [{ first: 1, last: 1 }], suffix: () => "a" }], {
				protect: false,
				deletes: [],
				failedKey: "previewPdfExtractFailed"
			})
		).toBe(false)
		expect(controller.getSnapshot().progress).toBeUndefined()
	})

	it("settles as saved when the files were made and deleting the pages fails, the failure left to the editor", async () => {
		const fake = fakeSession(
			3,
			command => {
				if (command === "pages.delete") throw new Error("refused")

				return { pages: [], count: 3 }
			},
			copyEngine(new Uint8Array([37, 80, 68, 70]))
		)
		const refused: unknown[] = []
		const controller = new PdfPagesController()
		const bound = host(fake, {
			edit: change => {
				change(fake.session).catch((error: unknown) => {
					refused.push(error)
				})
			},
			openVerifier: verifier({ ok: true }),
			write: async (content, suffix) => {
				const reader = savePortReader(content.port)

				while ((await reader.read()) !== undefined) {
					// Drained.
				}

				reader.settled(true)

				return {
					outcome: { status: "success", item: { data: { uuid: "u" } } as DriveItem },
					name: `copy ${suffix(1)}.pdf`
				} as never
			}
		})

		controller.bind(bound)
		controller.sync(3)

		const saved = await controller.makeCopies([{ ranges: [{ first: 1, last: 1 }], suffix: () => "a" }], {
			protect: false,
			deletes: [0],
			failedKey: "previewPdfExtractFailed"
		})

		expect(saved).toBe(true)
		expect(bound.copied).toEqual([["copy a.pdf"]])
		expect(controller.getSnapshot().progress).toBeUndefined()
		await vi.waitFor(() => {
			expect(refused).toHaveLength(1)
		})
	})
})

describe("smaller copies and pages as pictures", () => {
	// Uploads the held file over the save port, answering success.
	async function portUpload(content: { readonly port: MessagePort }, suffix: (number: number) => string) {
		const reader = savePortReader(content.port)

		while ((await reader.read()) !== undefined) {
			// drained
		}

		reader.settled(true)

		return { outcome: { status: "success", item: { data: { uuid: "r" } } as DriveItem }, name: `doc (${suffix(1)}).pdf` } as never
	}

	function reduceEngine(size: number) {
		return async (op: string, args: unknown): Promise<unknown> => {
			switch (op) {
				case "extractBegin":
					return { status: "written", size, pageCount: 3, encryption: "None", flattenedSignatures: 0, reducedImages: 2 }
				case "serveOutput":
					return null
				case "writeOutput": {
					const writer = savePortWriter((args as { port: SavePortEnd }).port)

					writer.announce()
					await writer.write(new Uint8Array(size))
					await writer.close()
					writer.commit()

					return { uploaded: await writer.uploaded }
				}
				case "saveEnd":
					return { state: state(3), heapBytes: 0, history: "kept" }
				default:
					return { ok: true }
			}
		}
	}

	const okVerifier = () =>
		Promise.resolve({
			client: { call: () => Promise.resolve({ ok: true }) },
			opened: { status: "open" },
			close: () => Promise.resolve({ heapBytes: 0 })
		} as unknown as PdfEngine)

	it("makes a smaller copy of every page and uploads it beside the PDF", async () => {
		const fake = fakeSession(3, () => ({ pages: [], count: 3 }), reduceEngine(400))
		const controller = new PdfPagesController()
		const bound = host(fake, { openVerifier: okVerifier, write: portUpload })

		controller.bind(bound)

		expect(await controller.reduceCopy("small", true, () => "reduced")).toBe("saved")
		expect(fake.calls.find(call => call.op === "extractBegin")?.args).toMatchObject({
			pages: [0, 1, 2],
			protect: true,
			reduce: "small"
		})
		expect(fake.calls.filter(call => call.op === "saveEnd").map(call => (call.args as { outcome: string }).outcome)).toEqual(["copied"])
		expect(bound.reduced).toEqual([["doc (reduced).pdf", 400, 1000]])
		expect(bound.failed).toEqual([])
		expect(controller.getSnapshot().progress).toBeUndefined()
	})

	it("saves nothing when the copy would not be smaller", async () => {
		const fake = fakeSession(3, () => ({ pages: [], count: 3 }), reduceEngine(1000))
		const controller = new PdfPagesController()
		const write = vi.fn(portUpload)
		const bound = host(fake, { openVerifier: okVerifier, write })

		controller.bind(bound)

		expect(await controller.reduceCopy("balanced", false, () => "reduced")).toBe("notSmaller")
		expect(write).not.toHaveBeenCalled()
		expect(fake.calls.filter(call => call.op === "saveEnd").map(call => (call.args as { outcome: string }).outcome)).toEqual(["failed"])
		expect(bound.failed).toEqual(["previewPdfReduceNotSmaller"])
	})

	it("saves each page as a picture in turn, and stops at the first failure", async () => {
		const drawn = (op: string, args: unknown): Promise<unknown> =>
			op === "pageImage"
				? Promise.resolve({ bytes: new Uint8Array([(args as { page: number }).page]), width: 1, height: 1, dpi: 150 })
				: Promise.resolve(null)
		const fake = fakeSession(4, () => ({ pages: [], count: 4 }), drawn)
		const controller = new PdfPagesController()
		const written: { name: string; type: string; size: number }[] = []
		const bound = host(fake, {
			writeFile: (blob, extension, suffix) => {
				const name = `doc (${suffix(1)}).${extension}`

				written.push({ name, type: blob.type, size: blob.size })

				return Promise.resolve(
					written.length === 3
						? null
						: ({ outcome: { status: "success", item: { data: { uuid: name } } as DriveItem }, name } as never)
				)
			}
		})

		controller.bind(bound)

		expect(await controller.exportImages([0, 2], "jpeg", 150)).toBe(true)
		expect(fake.calls.map(call => call.args)).toEqual([
			{ page: 0, format: "jpeg", dpi: 150, memory: PDF_DESKTOP_MEMORY },
			{ page: 2, format: "jpeg", dpi: 150, memory: PDF_DESKTOP_MEMORY }
		])
		expect(written).toEqual([
			{ name: "doc (page 1).jpg", type: "image/jpeg", size: 1 },
			{ name: "doc (page 3).jpg", type: "image/jpeg", size: 1 }
		])
		expect(bound.copied).toEqual([["doc (page 1).jpg", "doc (page 3).jpg"]])

		// The third upload fails: the page before it stays saved, the one after is never drawn.
		expect(await controller.exportImages([1, 3], "png", 72)).toBe(false)
		expect(written.slice(2).map(file => file.name)).toEqual(["doc (page 2).png"])
		expect(bound.failed).toEqual(["previewPdfExportImagesFailed"])
		expect(controller.getSnapshot().progress).toBeUndefined()
	})
})

describe("extracted pages as a new unsaved document", () => {
	const ops = (fake: FakeSession): string[] => fake.calls.map(call => call.op)

	// An engine holding the extracted pages (encrypted like the document when `encryption` says).
	function draftEngine(encryption = "None") {
		return (op: string): Promise<unknown> => {
			switch (op) {
				case "extractBegin":
					return Promise.resolve({ status: "written", size: 4321, pageCount: 2, encryption, flattenedSignatures: 0 })
				case "saveEnd":
					return Promise.resolve({ state: state(3), heapBytes: 0, history: "kept" })
				default:
					return Promise.resolve(null)
			}
		}
	}

	function engine(check: { ok: boolean }, closed: string[], name: string): PdfEngine {
		return {
			client: { call: () => Promise.resolve(check) },
			opened: { status: "open" },
			close: () => {
				closed.push(name)

				return Promise.resolve({ heapBytes: 0 })
			}
		} as unknown as PdfEngine
	}

	async function opened(encryption = "None") {
		const fake = fakeSession(3, () => ({ pages: [1, 2], count: 1 }), draftEngine(encryption))
		const closed: string[] = []
		const editors: { length: number; password: string | undefined }[] = []
		const write = vi.fn()
		const controller = new PdfPagesController()
		const bound = host(fake, {
			password: () => "secret",
			write,
			openVerifier: () => Promise.resolve(engine({ ok: true }, closed, "verifier")),
			openEditor: (channel, password) => {
				editors.push({ length: channel.length, password })

				return Promise.resolve(engine({ ok: true }, closed, "editor"))
			}
		})

		controller.bind(bound)
		controller.sync(3)

		const shown = await controller.openDraft(
			{ ranges: [{ first: 2, last: 3 }], suffix: () => "pages 2-3" },
			{ protect: true, deletes: [1, 2] }
		)

		return { fake, closed, editors, write, controller, bound, shown }
	}

	it("opens the pages as a draft held in the engine, writing no file and deleting nothing", async () => {
		const { fake, editors, write, controller, shown } = await opened()
		const draft = controller.getSnapshot().draft

		expect(shown).toBe(true)
		expect(draft).toMatchObject({ size: 4321, pageCount: 2, password: undefined })
		expect(draft?.suffix(1)).toBe("pages 2-3")
		expect(controller.getSnapshot().progress).toBeUndefined()
		expect(fake.calls.find(call => call.op === "extractBegin")?.args).toMatchObject({ pages: [1, 2], protect: true })

		// The draft's editor reads the bytes from the engine that holds them.
		await draft?.open(() => undefined)

		expect(editors).toEqual([{ length: 4321, password: undefined }])
		expect(ops(fake)).toEqual(["extractBegin", "serveOutput", "serveOutput"])
		expect(write).not.toHaveBeenCalled()
		expect(fake.dispatched).toEqual([])
	})

	it("deletes the extracted pages only once the draft was saved, after its editor let go of the bytes", async () => {
		const { fake, closed, controller } = await opened()

		await controller.getSnapshot().draft?.open(() => undefined)
		controller.closeDraft(true)
		await settle()

		expect(closed).toEqual(["verifier", "editor"])
		expect(fake.calls.filter(call => call.op === "saveEnd").map(call => call.args)).toEqual([{ outcome: "copied", next: "continue" }])
		expect(fake.dispatched).toEqual([{ command: "pages.delete", args: { pages: [1, 2] } }])
		expect(controller.getSnapshot().draft).toBeNull()
	})

	it("keeps every page when the draft is dropped, and the engine lets go of its bytes", async () => {
		const { fake, controller } = await opened()

		controller.closeDraft(false)
		await settle()

		expect(fake.calls.filter(call => call.op === "saveEnd").map(call => call.args)).toEqual([{ outcome: "failed", next: "continue" }])
		expect(fake.dispatched).toEqual([])
		expect(controller.getSnapshot().draft).toBeNull()
	})

	it("opens an encrypted draft with the document's password", async () => {
		const { editors, controller } = await opened("Standard V5 R6 256-bit AES")

		expect(controller.getSnapshot().draft?.password).toBe("secret")

		await controller.getSnapshot().draft?.open(() => undefined)

		expect(editors).toEqual([{ length: 4321, password: "secret" }])
		controller.closeDraft(false)
	})

	it("says it failed, and opens nothing, when the editor never starts", async () => {
		const fake = fakeSession(3, () => ({ pages: [], count: 3 }), draftEngine())
		const controller = new PdfPagesController()
		const bound = host(fake, {
			edit: (_change, dropped) => {
				dropped?.()
			}
		})

		controller.bind(bound)
		controller.sync(3)

		const shown = await controller.openDraft(
			{ ranges: [{ first: 1, last: 1 }], suffix: () => "page 1" },
			{ protect: false, deletes: [] }
		)

		expect(shown).toBe(false)
		expect(controller.getSnapshot().progress).toBeUndefined()
		expect(bound.failed).toEqual(["previewPdfExtractFailed"])
		expect(fake.calls).toEqual([])
	})

	it("opens the pages chosen when others went first, and says it failed when none is left or known", async () => {
		const doc = waitingDocument(5, draftEngine())
		const openPages = (first: number, last: number) =>
			doc.controller.openDraft({ ranges: [{ first, last }], suffix: () => "pages" }, { protect: true, deletes: [last - 1] })

		Object.assign(doc.bound, { openVerifier: () => Promise.resolve(engine({ ok: true }, [], "verifier")) })
		doc.controller.remove([0])

		const gone = openPages(1, 1)
		const kept = openPages(3, 4)
		const ran = doc.run()

		expect(await gone).toBe(false)
		expect(await kept).toBe(true)
		doc.controller.closeDraft(true)
		await ran
		expect(doc.fake.calls.find(call => call.op === "extractBegin")?.args).toMatchObject({ pages: [1, 2] })
		expect(doc.labels()).toBe("P2 P3 P5")

		const lost = openPages(1, 1)

		doc.controller.sync(5)
		await doc.run()
		expect(await lost).toBe(false)
		expect(doc.controller.getSnapshot().progress).toBeUndefined()
		expect(doc.bound.failed).toEqual(["previewPdfExtractFailed", "previewPdfExtractFailed"])
	})

	it("opens nothing when the pages fail their check", async () => {
		const fake = fakeSession(3, () => ({ pages: [], count: 3 }), draftEngine())
		const controller = new PdfPagesController()
		const bound = host(fake, { openVerifier: () => Promise.resolve(engine({ ok: false }, [], "verifier")) })

		controller.bind(bound)
		controller.sync(3)

		const shown = await controller.openDraft(
			{ ranges: [{ first: 1, last: 1 }], suffix: () => "page 1" },
			{ protect: false, deletes: [0] }
		)

		await settle()

		expect(shown).toBe(false)
		expect(controller.getSnapshot().draft).toBeNull()
		expect(bound.failed).toEqual(["previewPdfExtractFailed"])
		expect(fake.calls.filter(call => call.op === "saveEnd").map(call => (call.args as { outcome: string }).outcome)).toEqual(["failed"])
		expect(fake.dispatched).toEqual([])
	})
})

describe("crop drawn on a page", () => {
	const drawn = { page: 1, bounds: [0, 0, 600, 800], rect: [0, 0, 600, 500], viewRotation: 0 } as const

	it("goes with every change of the pages, which may turn or move its page", async () => {
		const fake = fakeSession(4, command => ({ pages: [0, 1, 2, 3], count: command === "pages.delete" ? 3 : 4 }))

		for (const change of [
			(controller: PdfPagesController) => {
				controller.rotate([1], 90)
			},
			(controller: PdfPagesController) => {
				controller.move([1], { before: 0 })
			},
			(controller: PdfPagesController) => {
				controller.remove([0])
			}
		]) {
			const controller = new PdfPagesController()

			fake.count = 4
			controller.bind(host(fake))
			controller.sync(4)
			controller.setCrop(drawn)
			change(controller)
			await settle()
			expect(controller.getSnapshot().crop).toBeNull()
		}
	})

	it("stays when the ids are first made, and goes when the page count changes or the editor closes", () => {
		const controller = new PdfPagesController()

		controller.setCrop(drawn)
		controller.sync(4)
		expect(controller.getSnapshot().crop).toBe(drawn)
		controller.sync(5)
		expect(controller.getSnapshot().crop).toBeNull()

		controller.setCrop(drawn)
		controller.sessionChanged(fakeSession(5, () => ({ pages: [], count: 5 })).session)
		expect(controller.getSnapshot().crop).toBe(drawn)
		controller.sessionChanged(null)
		expect(controller.getSnapshot().crop).toBeNull()
	})
})

describe("crop geometry", () => {
	it("turns margins drawn on a turned view back to the page's own", () => {
		const margins = { left: 1, top: 2, right: 3, bottom: 4 }

		expect(unrotateMargins(margins, 0)).toEqual(margins)
		expect(unrotateMargins(margins, 90)).toEqual({ top: 3, right: 4, bottom: 1, left: 2 })
		expect(unrotateMargins(margins, 180)).toEqual({ top: 4, right: 1, bottom: 2, left: 3 })
		expect(unrotateMargins(margins, 270)).toEqual({ top: 1, left: 4, bottom: 3, right: 2 })
		expect(unrotateMargins(margins, -90)).toEqual(unrotateMargins(margins, 270))
	})

	it("reads a crop's margins off its page box", () => {
		expect(cropMargins([0, 0, 600, 800], [10.004, 20, 590, 700])).toEqual({ left: 10, top: 20, right: 10, bottom: 100 })
		expect(hasMargins(cropMargins([0, 0, 600, 800], [0, 0, 600, 800]))).toBe(false)
	})

	it("finds where the top-level bookmarks start, once each", async () => {
		const document = {
			numPages: 5,
			getOutline: () =>
				Promise.resolve([
					{ title: "A", dest: [0, { name: "Fit" }], items: [{ title: "A.1", dest: [1, { name: "Fit" }], items: [] }] },
					{ title: "B", dest: [3, { name: "Fit" }], items: [] },
					{ title: "C", dest: [3, { name: "Fit" }], items: [] },
					{ title: "D", dest: null, items: [] }
				])
		}

		expect(await bookmarkStarts(document as never)).toEqual([0, 3])
	})

	it("stops looking bookmarks up once every page starts one, or past one lookup per page and a margin", async () => {
		let lookups = 0
		// 100,000 top-level bookmarks named "n", each going to page n modulo `spread`.
		const document = (numPages: number, spread: number) => ({
			numPages,
			getOutline: () =>
				Promise.resolve(Array.from({ length: 100_000 }, (_, index) => ({ title: "B", dest: String(index), items: [] }))),
			getDestination: (name: string) => {
				lookups++

				return Promise.resolve([Number(name) % spread, { name: "Fit" }])
			}
		})

		expect(await bookmarkStarts(document(3, 3) as never)).toEqual([0, 1, 2])
		expect(lookups).toBe(3)

		lookups = 0

		expect(await bookmarkStarts(document(10, 1) as never)).toEqual([0])
		expect(lookups).toBe(10 + BOOKMARK_STARTS_SLACK)
	})

	it("tells whether a page shows in the scroller", () => {
		let pageBox = { top: 400, bottom: 900 }
		const page = { getBoundingClientRect: () => pageBox }
		const scroller = {
			querySelector: (selector: string) => (selector === '[data-page="2"]' ? page : null),
			getBoundingClientRect: () => ({ top: 0, bottom: 500 })
		} as unknown as HTMLElement

		expect(pageShown(scroller, 1)).toBe(true)
		pageBox = { top: 600, bottom: 900 }
		expect(pageShown(scroller, 1)).toBe(false)
		expect(pageShown(scroller, 4)).toBe(false)
		expect(pageShown(null, 1)).toBe(false)
	})
})
