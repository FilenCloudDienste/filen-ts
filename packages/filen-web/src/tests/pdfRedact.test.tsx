// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { RedactionFailure, RedactionFinding, RedactionMark, RedactionQuery } from "@filen/office/core/pdfedit/redactVerify"
import type { PdfEditSessionModel } from "@filen/office/react/pdfedit"
import type { PdfDomDocument } from "@filen/office/react/pdf"
import type { PdfToolContext, PdfToolSaveOutcome } from "@/features/pdf/tools/registry"
import { previewPdfRedaction } from "@/locales/en/previewPdf/redaction"

vi.mock("react-i18next", () => ({
	useTranslation: () => ({
		t: (key: string, params?: Record<string, unknown>) => (params === undefined ? key : `${key} ${JSON.stringify(params)}`)
	})
}))

const logError = vi.fn()

vi.mock("@/lib/log", () => ({ log: { error: logError, warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))

const toastError = vi.fn()

vi.mock("sonner", () => ({ toast: { error: toastError, success: vi.fn() } }))

const { FindRedactPanel } = await import("@/features/pdf/redact/findRedactPanel")
const { RedactionMarksList } = await import("@/features/pdf/redact/redactionMarksList")
const { ApplyRedactionsDialog } = await import("@/features/pdf/redact/applyRedactionsDialog")
const { applyRedactions, findForRedaction, rememberSearch } = await import("@/features/pdf/redact/redactFlow")
const { RedactAreaPanel, RedactFindPanel } = await import("@/features/pdf/redact/redactPanel")
const { RedactAreaOverlay } = await import("@/features/pdf/redact/redactOverlay")
const { PageViewport } = await import("@filen/office/react/pdfedit")
const { addTerm, failureReason, findQuery, markLabel, redactedCopyName } = await import("@/features/pdf/redact/redaction.logic")

const suffix = (number: number): string => (number <= 1 ? "redacted" : `redacted ${String(number)}`)

const finding = (id: string, page: number, text: string): RedactionFinding => ({
	id,
	page,
	text,
	quads: [[0, 0, 1, 0, 0, 1, 1, 1]],
	source: { kind: "term", index: 0 }
})

const mark = (id: number, kind: RedactionMark["kind"], page = 0): RedactionMark => ({ id, page, kind, rect: [0, 0, 10, 10], quads: [] })

function first(elements: readonly HTMLElement[]): HTMLElement {
	const [element] = elements

	if (element === undefined) throw new Error("no element")

	return element
}

// jsdom lays nothing out, and the results' virtualizer renders no rows into a viewport of no size: every element
// reports a 440px client height (ten rows) until restored.
function sizedViewport(): { restore: () => void } {
	const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(440)

	return {
		restore: () => {
			height.mockRestore()
		}
	}
}

describe("redaction rules", () => {
	it("names the redacted copy beside the original", () => {
		expect(redactedCopyName("report.pdf", suffix, new Set())).toBe("report (redacted).pdf")
		expect(redactedCopyName("report.PDF", suffix, new Set(["report (redacted).pdf"]))).toBe("report (redacted 2).pdf")
		expect(redactedCopyName("notes", suffix, new Set())).toBe("notes (redacted).pdf")
	})

	it("words every failure with a reason string that exists", () => {
		const failures: RedactionFailure[] = [
			{ code: "revisions", count: 2 },
			{ code: "text", page: 3 },
			{ code: "image", page: 1 },
			{ code: "drawing", page: 2 },
			{ code: "term", term: "Ada", place: "page", page: 4 },
			{ code: "term", term: "Ada", place: "page" },
			...(["annotation", "field", "bookmark", "metadata", "attachment", "tags", "file"] as const).map(place => ({
				code: "term" as const,
				term: "Ada",
				place
			})),
			...(["info", "xmp", "attachments", "scripts", "pieceInfo"] as const).map(what => ({ code: "metadata" as const, what })),
			{ code: "hiddenData" },
			{ code: "unreadable", page: 9 }
		]

		for (const failure of failures) expect(previewPdfRedaction[failureReason(failure).key]).toBeTypeOf("string")

		expect(failureReason({ code: "text", page: 3 })).toEqual({
			key: "previewPdfRedactReasonText",
			params: { page: 3, term: "", text: "" }
		})
		expect(failureReason({ code: "term", term: "Ada", place: "page" }).key).toBe("previewPdfRedactReasonTermFile")
	})

	it("keeps the exact apply and failure strings", () => {
		expect(previewPdfRedaction.previewPdfRedactApplyWarning).toBe(
			"Applying redactions permanently deletes the marked text, image areas and drawings. Drawings that touch an area mark are deleted completely, including parts outside the mark. Text that is part of an image or a drawing is only removed where it is marked."
		)
		expect(previewPdfRedaction.previewPdfRedactVerifyFailed).toBe(
			"The redacted file didn't pass the check, so it wasn't saved: {{reason}}."
		)
	})

	it("adds trimmed, distinct terms and builds the query", () => {
		expect(addTerm(["a"], "  b ")).toEqual(["a", "b"])
		expect(addTerm(["a"], "a")).toEqual(["a"])
		expect(addTerm(["a"], "   ")).toEqual(["a"])
		expect(findQuery({ terms: ["x"], patterns: ["@@-####"], matchCase: true, wholeWord: false, presets: ["emails"] })).toEqual({
			terms: [{ text: "x", matchCase: true, wholeWord: false }],
			presets: ["emails"],
			patterns: [{ text: "@@-####", matchCase: true, wholeWord: false }]
		})
	})

	it("labels marks by kind", () => {
		expect(markLabel(mark(1, "area")).key).toBe("previewPdfRedactMarkArea")
		expect(markLabel(mark(1, "page")).key).toBe("previewPdfRedactMarkPage")
		expect(markLabel({ ...mark(1, "text"), text: "x".repeat(80) }).params.text).toHaveLength(60)
		expect(markLabel({ ...mark(1, "text"), text: "" }).key).toBe("previewPdfRedactMarkTextUnknown")
		expect(markLabel(mark(1, "text")).key).toBe("previewPdfRedactMarkTextUnknown")
	})
})

describe("redaction controls", () => {
	it("searches the typed terms with the options and marks the selected results", () => {
		const viewport = sizedViewport()
		const onSearch = vi.fn()
		const onMark = vi.fn()
		const props = { searching: false, failed: false, onSearch, onMark, onClose: vi.fn() }
		const { rerender } = render(
			<FindRedactPanel
				findings={null}
				{...props}
			/>
		)

		fireEvent.change(screen.getByLabelText("previewPdfFindRedactTermLabel"), { target: { value: "Ada Lovelace" } })
		fireEvent.click(screen.getByLabelText("previewPdfFindRedactMatchCase"))
		fireEvent.click(screen.getByLabelText("previewPdfFindRedactPhones"))
		fireEvent.click(screen.getByRole("button", { name: "previewPdfFindRedactSearch" }))

		expect(onSearch).toHaveBeenCalledWith(
			{ terms: [{ text: "Ada Lovelace", matchCase: true, wholeWord: false }], presets: ["phoneNumbers"], patterns: [] },
			expect.objectContaining({ terms: ["Ada Lovelace"] })
		)

		const findings = [finding("0:0", 0, "Ada Lovelace"), finding("2:0", 2, "+1 555 010 7788")]

		rerender(
			<FindRedactPanel
				findings={findings}
				{...props}
			/>
		)

		expect(screen.getByText('previewPdfFindRedactResults {"count":2}')).toBeTruthy()
		fireEvent.click(screen.getByLabelText(/\+1 555 010 7788/))
		fireEvent.click(screen.getByRole("button", { name: 'previewPdfFindRedactMark {"count":1}' }))
		expect(onMark).toHaveBeenCalledWith([findings[0]])

		// A new search selects every result again.
		rerender(
			<FindRedactPanel
				findings={[...findings]}
				{...props}
			/>
		)
		expect(screen.getByRole("button", { name: 'previewPdfFindRedactMark {"count":2}' })).toBeTruthy()
		viewport.restore()
	})

	it("searches custom patterns and every ready-made search", () => {
		const onSearch = vi.fn()

		render(
			<FindRedactPanel
				findings={null}
				searching={false}
				failed={false}
				onSearch={onSearch}
				onMark={vi.fn()}
				onClose={vi.fn()}
			/>
		)

		const pattern = screen.getByLabelText("previewPdfFindRedactPatternLabel")

		expect(pattern.getAttribute("aria-describedby")).toBeTruthy()
		expect(screen.getByText("previewPdfFindRedactPatternHint")).toBeTruthy()
		fireEvent.change(pattern, { target: { value: "@@-####" } })
		fireEvent.submit(pattern)
		expect(screen.getByRole("button", { name: 'previewPdfFindRedactRemovePattern {"pattern":"@@-####"}' })).toBeTruthy()
		fireEvent.change(pattern, { target: { value: " ###-## " } })

		for (const label of [
			"previewPdfFindRedactCards",
			"previewPdfFindRedactIbans",
			"previewPdfFindRedactSsns",
			"previewPdfFindRedactDates"
		])
			fireEvent.click(screen.getByLabelText(label))

		fireEvent.click(screen.getByRole("button", { name: "previewPdfFindRedactSearch" }))
		expect(onSearch).toHaveBeenCalledWith(
			{
				terms: [],
				presets: ["creditCards", "ibans", "ssns", "dates"],
				patterns: [
					{ text: "@@-####", matchCase: false, wholeWord: false },
					{ text: "###-##", matchCase: false, wholeWord: false }
				]
			},
			expect.objectContaining({ patterns: ["@@-####", "###-##"] })
		)
	})

	it("says a failed search failed, never that nothing matched", () => {
		const props = { searching: false, onSearch: vi.fn(), onMark: vi.fn(), onClose: vi.fn() }
		const { rerender } = render(
			<FindRedactPanel
				findings={null}
				failed={false}
				{...props}
			/>
		)

		// The status is there (empty) before any search, so its outcome is announced.
		expect(screen.getByRole("status").textContent).toBe("")

		rerender(
			<FindRedactPanel
				findings={null}
				failed
				{...props}
			/>
		)

		expect(screen.getByRole("status").textContent).toBe("previewPdfFindRedactFailed")
		expect(screen.queryByText("previewPdfFindRedactNoResults")).toBeNull()
	})

	it("reports an engine failure of a search as no findings, logged and not remembered", async () => {
		const failure = new Error("engine trap")
		const call = vi.fn((op: string): Promise<RedactionFinding[]> =>
			op === "redactFind" ? Promise.reject(failure) : Promise.resolve([])
		)
		const session = { engine: { call } } as unknown as Parameters<typeof findForRedaction>[0]
		const query = { terms: [{ text: "Ada", matchCase: false, wholeWord: false }], presets: [] }

		await expect(findForRedaction(session, query)).resolves.toBeNull()
		expect(logError).toHaveBeenCalledWith("pdf", expect.any(String), { error: failure })

		call.mockImplementation(() => Promise.resolve([finding("0:0", 0, "Ada")]))
		await expect(findForRedaction(session, query)).resolves.toHaveLength(1)
	})

	it("lists the marks, removes one and opens the apply dialog", () => {
		const viewport = sizedViewport()

		const onRemove = vi.fn()
		const onApply = vi.fn()
		const marks = [{ ...mark(7, "text", 0), text: "Ada" }, mark(9, "area", 2)]

		render(
			<RedactionMarksList
				marks={marks}
				onRemove={onRemove}
				onApply={onApply}
			/>
		)

		expect(screen.getByText('previewPdfRedactMarked {"count":2}')).toBeTruthy()
		expect(screen.getByText('previewPdfRedactMarkText {"page":0,"term":"","text":"Ada"}')).toBeTruthy()
		expect(screen.getByText('previewPdfPageNumber {"page":3}')).toBeTruthy()
		// Each ✕ is named after its own mark.
		fireEvent.click(
			screen.getByRole("button", {
				name: `previewPdfRedactRemoveMark ${JSON.stringify({ index: 2, mark: 'previewPdfRedactMarkArea {"page":0,"term":"","text":""}', page: 3 })}`
			})
		)
		expect(onRemove).toHaveBeenCalledWith(marks[1])
		fireEvent.click(screen.getByRole("button", { name: "previewPdfRedactApply" }))
		expect(onApply).toHaveBeenCalled()
		viewport.restore()
	})

	it("lists marks written directly in their page, whose removal no command can name, without removing them", () => {
		const viewport = sizedViewport()
		const consoleError = vi.spyOn(console, "error")
		const onRemove = vi.fn()

		render(
			<RedactionMarksList
				marks={[mark(0, "area", 0), mark(0, "area", 1), mark(7, "area", 2)]}
				onRemove={onRemove}
				onApply={vi.fn()}
			/>
		)

		const buttons = screen.getAllByRole("button", { name: /^previewPdfRedactRemoveMark/ })

		for (const button of buttons) fireEvent.click(button)

		expect(buttons.map(button => button.getAttribute("aria-disabled"))).toEqual(["true", "true", null])
		expect(onRemove.mock.calls).toEqual([[mark(7, "area", 2)]])
		// Every row has a key of its own.
		expect(consoleError).not.toHaveBeenCalled()
		consoleError.mockRestore()
		viewport.restore()
	})

	it("moves focus to the mark in a removed one's place, then the one before, then the heading", () => {
		const viewport = sizedViewport()

		const marks = [mark(1, "area", 0), mark(2, "area", 0), mark(3, "page", 1)]
		const props = { onRemove: vi.fn(), onApply: vi.fn() }
		const { rerender } = render(
			<RedactionMarksList
				marks={marks}
				{...props}
			/>
		)
		const remove = (index: number): HTMLElement => {
			const button = screen.getAllByRole("button", { name: /^previewPdfRedactRemoveMark/ })[index]

			if (button === undefined) throw new Error("missing remove button")

			return button
		}

		remove(1).focus()
		fireEvent.click(remove(1))
		rerender(
			<RedactionMarksList
				marks={[marks[0], marks[2]].filter(entry => entry !== undefined)}
				{...props}
			/>
		)
		expect(document.activeElement).toBe(remove(1))

		fireEvent.click(remove(1))
		rerender(
			<RedactionMarksList
				marks={marks.slice(0, 1)}
				{...props}
			/>
		)
		expect(document.activeElement).toBe(remove(0))

		fireEvent.click(remove(0))
		rerender(
			<RedactionMarksList
				marks={[]}
				{...props}
			/>
		)
		expect(document.activeElement).toBe(screen.getByRole("heading", { name: 'previewPdfRedactMarked {"count":0}' }))
		viewport.restore()
	})

	it("disables Apply while nothing is marked", () => {
		render(
			<RedactionMarksList
				marks={[]}
				onRemove={vi.fn()}
				onApply={vi.fn()}
			/>
		)

		expect(screen.getByRole<HTMLButtonElement>("button", { name: "previewPdfRedactApply" }).disabled).toBe(true)
	})

	it("applies with Sanitize on and a redacted copy by default, and says why a check failed", () => {
		const onApply = vi.fn()
		const props = {
			open: true,
			onOpenChange: vi.fn(),
			fileName: "contract.pdf",
			// The mocked t returns keys, so the first suffix reads as its key.
			takenNames: new Set(["contract (previewpdfredactcopysuffix).pdf"]),
			canSaveInPlace: true,
			tagged: false,
			busy: false,
			onApply
		}
		const { rerender } = render(
			<ApplyRedactionsDialog
				{...props}
				failure={null}
			/>
		)

		expect(screen.getByText("previewPdfRedactApplyWarning")).toBeTruthy()
		expect(screen.queryByText("previewPdfTagged")).toBeNull()
		expect(screen.getByLabelText<HTMLInputElement>("previewPdfRedactSanitize").checked).toBe(true)
		fireEvent.click(screen.getByRole("button", { name: "previewPdfRedactApplyConfirm" }))
		expect(onApply).toHaveBeenLastCalledWith({
			sanitize: true,
			removeAnnotations: true,
			destination: { kind: "copy", name: 'contract (previewPdfRedactCopySuffixNumbered {"number":2}).pdf' }
		})

		fireEvent.click(screen.getByLabelText("previewPdfRedactSanitize"))
		fireEvent.click(screen.getByRole("radio", { name: "previewPdfRedactSaveInPlace" }))
		fireEvent.click(screen.getByRole("button", { name: "previewPdfRedactApplyConfirm" }))
		expect(onApply).toHaveBeenLastCalledWith({ sanitize: false, removeAnnotations: true, destination: { kind: "inPlace" } })

		rerender(
			<ApplyRedactionsDialog
				{...props}
				failure={{ code: "text", page: 2 }}
			/>
		)

		expect(screen.getByRole("alert").textContent).toContain("previewPdfRedactVerifyFailed")
		expect(screen.getByRole("alert").textContent).toContain("previewPdfRedactReasonText")

		// A document with accessibility tags is told a redaction may leave them incomplete.
		rerender(
			<ApplyRedactionsDialog
				{...props}
				tagged
				failure={null}
			/>
		)

		expect(screen.getByText("previewPdfTagged")).toBeTruthy()
	})
})

// An editor session keeping its history as labels (dispatch adds one, undo and redo move it), its marks, the
// searches its engine ran and how many reads of the marks asked for their text (the panel's), with the pages each asked
// for. Every change makes a new document revision touching no page; `change` makes one touching `pages`, and `gate`
// (awaited by every read of the marks) holds reads back.
function historySession(
	options: { history?: string[]; marks?: RedactionMark[]; failing?: boolean; found?: () => RedactionFinding[] } = {}
) {
	const history = [...(options.history ?? [])]
	const redo: string[] = []
	const finds: RedactionQuery[] = []
	const textReads: { count: number; pages: (readonly number[] | undefined)[] } = { count: 0, pages: [] }
	const dispatched: [string, unknown][] = []
	const reads = { gate: Promise.resolve(), fail: false }
	const listeners = new Set<() => void>()
	let snapshot = {
		state: { revision: 1, undoLabel: history.at(-1) ?? null, tagged: false, pageCount: 10 },
		document: {},
		touched: [] as readonly number[],
		pending: 0
	}
	const tell = (): void => {
		for (const listener of listeners) listener()
	}
	const changed = (touched: readonly number[] = [], pageCount = snapshot.state.pageCount): void => {
		snapshot = {
			...snapshot,
			state: { revision: snapshot.state.revision + 1, undoLabel: history.at(-1) ?? null, tagged: false, pageCount },
			document: {},
			touched
		}
		tell()
	}
	const setPending = (pending: number): void => {
		snapshot = { ...snapshot, pending }
		tell()
	}
	// A save ended and kept the history: a new revision of the same document.
	const saved = (): void => {
		snapshot = { ...snapshot, state: { ...snapshot.state, revision: snapshot.state.revision + 1 } }
		tell()
	}
	const session = {
		getSnapshot: () => snapshot,
		subscribe: (listener: () => void) => {
			listeners.add(listener)

			return () => {
				listeners.delete(listener)
			}
		},
		dispatch: (command: string, args: unknown) => {
			history.push(command)
			dispatched.push([command, args])
			redo.length = 0
			changed()

			return Promise.resolve({})
		},
		undo: (count = 1) => {
			for (let step = 0; step < count; step++) {
				const label = history.pop()

				if (label !== undefined) redo.push(label)
			}

			changed()

			return Promise.resolve({})
		},
		redo: () => {
			const label = redo.pop()

			if (label !== undefined) history.push(label)

			changed()

			return Promise.resolve({})
		},
		engine: {
			call: (op: string, args: { query?: RedactionQuery; text?: boolean; pages?: readonly number[] }) => {
				if (options.failing === true) return Promise.reject(new Error("engine trap"))

				if (op === "redactMarks") {
					if (args.text === true) {
						textReads.count++
						textReads.pages.push(args.pages)
					}

					const read = (options.marks ?? [mark(1, "area", 0)]).filter(entry => args.pages?.includes(entry.page) ?? true)
					const { fail } = reads

					return reads.gate.then(() => (fail ? Promise.reject(new Error("engine closed")) : read))
				}

				if (op === "redactFind" && args.query !== undefined) finds.push(args.query)

				return Promise.resolve(options.found?.() ?? [])
			}
		}
	} as unknown as PdfEditSessionModel

	return { session, history, finds, textReads, dispatched, reads, changed, setPending, saved }
}

function toolContext(session: PdfEditSessionModel, save: (session: PdfEditSessionModel) => Promise<PdfToolSaveOutcome>): PdfToolContext {
	return {
		edit: (change: (current: PdfEditSessionModel) => Promise<unknown>) => {
			void change(session)
		},
		swap: { subscribe: () => () => undefined, getSnapshot: () => ({ kind: "view" }) },
		finish: vi.fn(),
		host: {
			fileName: "contract.pdf",
			takenNames: () => Promise.resolve(new Set<string>()),
			canSaveInPlace: true,
			save: () => save(session),
			close: vi.fn()
		}
	} as unknown as PdfToolContext
}

const inPlace = { sanitize: true, removeAnnotations: true, destination: { kind: "inPlace" }, copySuffix: suffix } as const

describe("applying redactions", () => {
	it("undoes the version save's flatten step with the redaction steps when the save fails", async () => {
		const { session, history } = historySession({ history: ["annotations.add"] })
		const context = toolContext(session, async current => {
			// Flatten annotations: the save's own step on top, then the save fails.
			await current.dispatch("annotations.flatten", {})

			return { status: "failed", error: new Error("upload failed") }
		})

		expect(await applyRedactions(context, inPlace)).toMatchObject({ kind: "failed" })
		expect(history).toEqual(["annotations.add"])
	})

	it("keeps a flatten step an earlier save left below the redaction steps", async () => {
		const { session, history } = historySession({ history: ["annotations.flatten"] })
		const context = toolContext(session, () => Promise.resolve({ status: "failed", error: new Error("upload failed") }))

		expect(await applyRedactions(context, inPlace)).toMatchObject({ kind: "failed" })
		expect(history).toEqual(["annotations.flatten"])
	})

	it("puts back a flatten step on top with no redaction step under it", async () => {
		// Applying fails before any step: the flatten on top is not the save's.
		const { session, history } = historySession({ history: ["annotations.flatten"], failing: true })
		const context = toolContext(session, () => Promise.resolve({ status: "saved", name: null }))

		expect(await applyRedactions(context, inPlace)).toMatchObject({ kind: "failed" })
		expect(history).toEqual(["annotations.flatten"])
	})

	it("tells a save that did not start from nothing to apply", async () => {
		const empty = historySession({ marks: [] })

		expect(
			await applyRedactions(
				toolContext(empty.session, () => Promise.resolve({ status: "saved", name: null })),
				inPlace
			)
		).toEqual({
			kind: "cancelled",
			reason: "nothing"
		})

		const { session, history } = historySession()

		expect(
			await applyRedactions(
				toolContext(session, () => Promise.resolve({ status: "cancelled" })),
				inPlace
			)
		).toEqual({
			kind: "cancelled",
			reason: "save"
		})
		expect(history).toEqual([])
	})

	it("searches each distinct remembered query once before applying", async () => {
		const { session, finds } = historySession()
		const query = (matchCase: boolean): RedactionQuery => ({ terms: [{ text: "Ada", matchCase, wholeWord: false }], presets: [] })

		for (let search = 0; search < 5; search++) rememberSearch(session, query(false))

		await applyRedactions(
			toolContext(session, () => Promise.resolve({ status: "saved", name: null })),
			inPlace
		)
		expect(finds).toEqual([query(false)])

		rememberSearch(session, query(true))
		finds.length = 0
		await applyRedactions(
			toolContext(session, () => Promise.resolve({ status: "saved", name: null })),
			inPlace
		)
		expect(finds).toEqual([query(false), query(true)])
	})

	it("scrubs nothing for a search that found nothing", async () => {
		const query: RedactionQuery = { terms: [{ text: "draft", matchCase: false, wholeWord: false }], presets: [] }
		const { session, dispatched } = historySession()

		rememberSearch(session, query)
		await applyRedactions(
			toolContext(session, () => Promise.resolve({ status: "saved", name: null })),
			inPlace
		)

		expect(dispatched).toEqual([
			["redact.apply", { page: 0, removeAnnotations: true, terms: [], sanitize: true }],
			["redact.sanitize", {}]
		])
	})

	it("says once that the save failed when it could not start, and nothing when there was nothing to apply", async () => {
		toastError.mockClear()

		const { session } = historySession()
		const view = render(
			<RedactAreaPanel
				context={toolContext(session, () => Promise.resolve({ status: "cancelled" }))}
				document={{} as PdfDomDocument}
				active
				phone={false}
			/>
		)

		await waitFor(() => {
			expect(screen.getByRole<HTMLButtonElement>("button", { name: "previewPdfRedactApply" }).disabled).toBe(false)
		})
		fireEvent.click(screen.getByRole("button", { name: "previewPdfRedactApply" }))
		fireEvent.click(screen.getByRole("radio", { name: "previewPdfRedactSaveInPlace" }))
		fireEvent.click(screen.getByRole("button", { name: "previewPdfRedactApplyConfirm" }))
		await waitFor(() => {
			expect(toastError).toHaveBeenCalledTimes(1)
		})
		expect(toastError).toHaveBeenCalledWith("previewPdfSaveFailed")
		view.unmount()
	})
})

describe("the marks list in the panel", () => {
	it("reads the marks with their text once when an apply ends, not for each page it applies", async () => {
		toastError.mockClear()

		const { session, history, textReads } = historySession({
			marks: [mark(1, "text", 0), mark(2, "text", 1), mark(3, "text", 2), mark(4, "text", 3)]
		})
		const view = render(
			<RedactAreaPanel
				context={toolContext(session, () => Promise.resolve({ status: "failed", error: new Error("upload failed") }))}
				document={{} as PdfDomDocument}
				active
				phone={false}
			/>
		)

		await waitFor(() => {
			expect(screen.getByRole<HTMLButtonElement>("button", { name: "previewPdfRedactApply" }).disabled).toBe(false)
		})
		expect(textReads.count).toBe(1)
		fireEvent.click(screen.getByRole("button", { name: "previewPdfRedactApply" }))
		fireEvent.click(screen.getByRole("radio", { name: "previewPdfRedactSaveInPlace" }))
		fireEvent.click(screen.getByRole("button", { name: "previewPdfRedactApplyConfirm" }))
		await waitFor(() => {
			expect(toastError).toHaveBeenCalledWith("previewPdfRedactSaveFailed")
		})
		// Four pages applied and undone again: eight changes while the apply ran, one read after it.
		expect(history).toEqual([])
		await waitFor(() => {
			expect(textReads.count).toBe(2)
		})
		await new Promise(resolve => setTimeout(resolve, 20))
		expect(textReads.count).toBe(2)
		view.unmount()
	})

	it("follows the editor to the session a save opened, without a read that failed", async () => {
		const held = historySession({ marks: [] })
		const fresh = historySession({ marks: [mark(1, "area", 3)] })
		const listeners = new Set<() => void>()
		let session = held.session
		const swap = {
			subscribe: (listener: () => void) => {
				listeners.add(listener)

				return () => {
					listeners.delete(listener)
				}
			},
			getSnapshot: () => ({ kind: "editing", session })
		}
		const context = {
			...toolContext(held.session, () => Promise.resolve({ status: "cancelled" })),
			swap
		} as unknown as PdfToolContext
		const view = render(
			<RedactAreaPanel
				context={context}
				document={{} as PdfDomDocument}
				active
				phone={false}
			/>
		)
		const apply = (): HTMLButtonElement => screen.getByRole<HTMLButtonElement>("button", { name: "previewPdfRedactApply" })

		await waitFor(() => {
			expect(held.textReads.count).toBe(1)
		})
		expect(apply().disabled).toBe(true)
		act(() => {
			session = fresh.session

			for (const listener of listeners) listener()
		})
		await waitFor(() => {
			expect(apply().disabled).toBe(false)
		})
		expect(fresh.textReads.pages).toEqual([undefined])
		expect(held.textReads.count).toBe(1)
		view.unmount()
		expect(listeners.size).toBe(0)
	})

	it("shows a mark's page when its row is chosen", async () => {
		const viewport = sizedViewport()

		const { session } = historySession({ marks: [mark(4, "area", 0), mark(5, "area", 2)] })
		const show = vi.fn()
		const context = {
			...toolContext(session, () => Promise.resolve({ status: "cancelled" })),
			pages: { show }
		} as unknown as PdfToolContext
		const view = render(
			<RedactAreaPanel
				context={context}
				document={{} as PdfDomDocument}
				active
				phone={false}
			/>
		)
		const row = await screen.findByText('previewPdfPageNumber {"page":3}')

		fireEvent.click(row)
		expect(show).toHaveBeenCalledWith(2)
		view.unmount()
		viewport.restore()
	})
})

describe("the marks list after a change", () => {
	const names = (): (string | null)[] => screen.queryAllByRole("listitem").map(row => row.querySelector("span")?.textContent ?? null)
	const text = (value: string): string => `previewPdfRedactMarkText ${JSON.stringify({ page: 0, term: "", text: value })}`
	const textMark = (id: number, page: number, value: string): RedactionMark => ({ ...mark(id, "text", page), text: value })

	async function open(marks: RedactionMark[]) {
		const viewport = sizedViewport()
		const held = historySession({ marks })
		const view = render(
			<RedactAreaPanel
				context={toolContext(held.session, () => Promise.resolve({ status: "cancelled" }))}
				document={{} as PdfDomDocument}
				active
				phone={false}
			/>
		)

		await waitFor(() => {
			expect(names()).toHaveLength(marks.length)
		})
		expect(held.textReads.pages).toEqual([undefined])

		return {
			...held,
			close: () => {
				view.unmount()
				viewport.restore()
			}
		}
	}

	it("reads again only the pages the change touched, in document order", async () => {
		const marks = [textMark(1, 0, "a"), textMark(2, 3, "b"), textMark(3, 3, "c"), textMark(4, 7, "d")]
		const { changed, textReads, close } = await open(marks)

		marks.splice(1, 1, textMark(9, 3, "new"))
		act(() => {
			changed([3])
		})
		await waitFor(() => {
			expect(names()).toEqual([text("a"), text("new"), text("c"), text("d")])
		})
		expect(textReads.pages).toEqual([undefined, [3]])
		close()
	})

	it("loses no page of changes made in one go or while a read is under way", async () => {
		const marks = [textMark(1, 0, "a"), textMark(2, 3, "b"), textMark(3, 7, "c")]
		const { changed, reads, textReads, close } = await open(marks)
		let release = (): void => undefined

		reads.gate = new Promise(resolve => {
			release = resolve
		})
		act(() => {
			marks.splice(0, 1)
			changed([0])
			marks.splice(0, 1)
			changed([3])
			changed([7])
		})
		expect(textReads.pages).toEqual([undefined, [0]])
		await act(async () => {
			release()
			await reads.gate
		})
		await waitFor(() => {
			expect(names()).toEqual([text("c")])
		})
		expect(textReads.pages).toEqual([undefined, [0], [3, 7]])
		close()
	})

	it("reads everything once pages were removed", async () => {
		const marks = [textMark(1, 1, "a"), textMark(2, 9, "b")]
		const { changed, textReads, close } = await open(marks)

		marks.splice(0, 2, textMark(1, 0, "a"))
		act(() => {
			changed([0, 1, 2, 3, 4, 5, 6, 7, 8], 9)
		})
		await waitFor(() => {
			expect(names()).toEqual([text("a")])
		})
		expect(textReads.pages).toEqual([undefined, undefined])
		close()
	})

	it("reads everything with the change after a read that failed", async () => {
		const marks = [textMark(1, 0, "a"), textMark(2, 3, "b")]
		const { changed, reads, textReads, close } = await open(marks)

		reads.fail = true
		marks.splice(1, 1)
		await act(async () => {
			changed([3])
			await Promise.resolve()
		})
		reads.fail = false
		expect(names()).toHaveLength(2)
		act(() => {
			changed([5])
		})
		await waitFor(() => {
			expect(names()).toEqual([text("a")])
		})
		expect(textReads.pages).toEqual([undefined, [3], undefined])
		close()
	})

	it("reads everything once a save the read was refused for has ended", async () => {
		const marks = [textMark(1, 0, "a"), textMark(2, 3, "b")]
		const { changed, saved, setPending, reads, textReads, close } = await open(marks)

		reads.fail = true
		marks.splice(1, 1)
		await act(async () => {
			changed([3])
			await Promise.resolve()
		})
		reads.fail = false
		// Nothing is tried again before the save has ended.
		act(() => {
			setPending(1)
			setPending(0)
		})
		expect(textReads.pages).toEqual([undefined, [3]])
		expect(names()).toHaveLength(2)
		act(() => {
			saved()
		})
		await waitFor(() => {
			expect(names()).toEqual([text("a")])
		})
		expect(textReads.pages).toEqual([undefined, [3], undefined])
		close()
	})

	it("reads nothing for a change to come, a save or a revision that touched no page", async () => {
		const { changed, saved, setPending, textReads, close } = await open([textMark(1, 0, "a")])

		act(() => {
			setPending(1)
			setPending(0)
			saved()
			changed([])
		})
		await new Promise(resolve => setTimeout(resolve, 5))
		expect(textReads.count).toBe(1)
		close()
	})
})

// The panel over a session whose engine finds what `found` returns now, searched for "Ada" once.
async function searched(found: () => RedactionFinding[]) {
	const viewport = sizedViewport()
	const scrolled = vi.fn()

	Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: scrolled })

	const held = historySession({ marks: [], found })
	// What the panel's changes run on; `queue` holds them back while set.
	const state: { session: PdfEditSessionModel; queue: (() => void)[] | null } = { session: held.session, queue: null }
	const kinds: (string | undefined)[] = []
	const context = {
		...toolContext(held.session, () => Promise.resolve({ status: "cancelled" })),
		edit: (change: (current: PdfEditSessionModel) => Promise<unknown>, _dropped?: () => void, kind?: string) => {
			const run = (): void => {
				void change(state.session)
			}

			kinds.push(kind)

			if (state.queue === null) run()
			else state.queue.push(run)
		}
	} as unknown as PdfToolContext
	const view = render(
		<RedactFindPanel
			context={context}
			document={{} as PdfDomDocument}
			active
			phone={false}
		/>
	)

	fireEvent.change(await screen.findByLabelText("previewPdfFindRedactTermLabel"), { target: { value: "Ada" } })
	fireEvent.click(screen.getByRole("button", { name: "previewPdfFindRedactSearch" }))
	await screen.findByText(/^previewPdfFindRedactResults/)

	return {
		...held,
		state,
		kinds,
		scrolled,
		marked: () => held.dispatched.filter(([command]) => command === "redact.markFindings").map(([, args]) => args),
		close: () => {
			view.unmount()
			viewport.restore()
			Reflect.deleteProperty(Element.prototype, "scrollIntoView")
		}
	}
}

describe("marking the results of a search", () => {
	const markButton = (count: number): HTMLElement =>
		screen.getByRole("button", { name: `previewPdfFindRedactMark ${JSON.stringify({ count })}` })
	const args = (...findings: RedactionFinding[]): unknown => ({
		findings: findings.map(({ page, quads }) => ({ page, quads }))
	})

	it("marks the chosen results of an unchanged document as they are, without another search", async () => {
		const results = [finding("2:0", 2, "Ada"), finding("4:0", 4, "Ada")]
		const { finds, kinds, marked, scrolled, close } = await searched(() => results)

		expect(scrolled).toHaveBeenCalled()
		fireEvent.click(first(screen.getAllByRole("checkbox", { name: /^Ada/ })))
		fireEvent.click(markButton(1))
		await waitFor(() => {
			expect(marked()).toEqual([args(finding("4:0", 4, "Ada"))])
		})
		expect(finds).toHaveLength(1)
		// The search leaves the document as it is; marking does not.
		expect(kinds.slice(-2)).toEqual(["read", undefined])
		expect(screen.queryByText(/^previewPdfFindRedactResults/)).toBeNull()
		close()
	})

	it("marks nothing when pages moved since the search, and shows the results as they are now", async () => {
		let results = [finding("2:0", 2, "Ada"), finding("4:0", 4, "Ada")]
		const { changed, marked, finds, close } = await searched(() => results)

		results = [finding("1:0", 1, "Ada"), finding("3:0", 3, "Ada"), finding("3:1", 3, "Ada")]
		act(() => {
			changed([0, 1, 2, 3, 4, 5, 6, 7, 8], 9)
		})
		fireEvent.click(markButton(2))
		expect(await screen.findByText("previewPdfFindRedactChanged")).toBeTruthy()
		expect(screen.getByText(/previewPdfFindRedactResults/).textContent).toContain('{"count":3}')
		expect(marked()).toEqual([])
		expect(finds).toHaveLength(2)

		// The new results are of this revision: marked as they are, the message gone.
		fireEvent.click(markButton(3))
		await waitFor(() => {
			expect(marked()).toEqual([args(...results)])
		})
		expect(finds).toHaveLength(2)
		expect(screen.queryByText("previewPdfFindRedactChanged")).toBeNull()
		close()
	})

	it("keeps the choice over a change that moved nothing found", async () => {
		const results = [finding("2:0", 2, "Ada"), finding("4:0", 4, "Ada"), finding("4:1", 4, "Ada L.")]
		const { changed, marked, finds, close } = await searched(() => results)

		fireEvent.click(first(screen.getAllByRole("checkbox", { name: /^Ada/ })))
		act(() => {
			changed([2])
		})
		fireEvent.click(markButton(2))
		await waitFor(() => {
			expect(marked()).toEqual([args(...results.slice(1))])
		})
		expect(finds).toHaveLength(2)
		expect(screen.queryByText("previewPdfFindRedactChanged")).toBeNull()
		close()
	})

	it("does not carry a choice over between pages with the same findings, which may have changed places unseen", async () => {
		// A letterhead: the same text at the same place of every page.
		const results = [finding("0:0", 0, "Ada"), finding("1:0", 1, "Ada"), finding("2:0", 2, "Ada")]
		const { changed, marked, close } = await searched(() => results)

		fireEvent.click(first(screen.getAllByRole("checkbox", { name: /^Ada/ })))
		act(() => {
			changed([0, 1, 2])
		})
		fireEvent.click(markButton(2))
		expect(await screen.findByText("previewPdfFindRedactChanged")).toBeTruthy()
		expect(marked()).toEqual([])

		// With every one of them chosen it makes no difference.
		act(() => {
			changed([0, 1, 2])
		})
		fireEvent.click(markButton(3))
		await waitFor(() => {
			expect(marked()).toEqual([args(...results)])
		})
		close()
	})

	it("sees a page change still ahead of it when Mark was pressed, and another session", async () => {
		let results = [finding("2:0", 2, "Ada")]
		const { state, changed, marked, close } = await searched(() => results)

		state.queue = []
		fireEvent.click(markButton(1))
		results = [finding("1:0", 1, "Ada")]
		changed([0, 1, 2], 9)
		await act(async () => {
			for (const run of state.queue?.splice(0) ?? []) run()

			state.queue = null
			await Promise.resolve()
		})
		expect(await screen.findByText("previewPdfFindRedactChanged")).toBeTruthy()
		expect(marked()).toEqual([])

		// A save reopened the file on a fresh engine, its revisions counted from the start again.
		const fresh = historySession({ found: () => [finding("5:0", 5, "Ada")] })

		state.session = fresh.session
		fireEvent.click(markButton(1))
		await waitFor(() => {
			expect(fresh.finds).toHaveLength(1)
		})
		expect(await screen.findByText("previewPdfFindRedactChanged")).toBeTruthy()
		expect(fresh.dispatched).toEqual([])
		close()
	})

	it("offers no marking while a change is on its way, and marks nothing over an undo sent meanwhile", async () => {
		const { state, setPending, marked, finds, close } = await searched(() => [finding("2:0", 2, "Ada")])

		act(() => {
			setPending(1)
		})
		expect(markButton(1)).toHaveProperty("disabled", true)
		act(() => {
			setPending(0)
		})
		expect(markButton(1)).toHaveProperty("disabled", false)

		state.queue = []
		fireEvent.click(markButton(1))
		await act(async () => {
			setPending(1)

			for (const run of state.queue?.splice(0) ?? []) run()

			await Promise.resolve()
		})
		expect(await screen.findByText("previewPdfFindRedactChanged")).toBeTruthy()
		expect(finds).toHaveLength(2)
		expect(marked()).toEqual([])
		close()
	})
})

describe("find & redact's fields", () => {
	it("search on Enter in an empty field: no disabled button of theirs submits", () => {
		const onSearch = vi.fn()

		render(
			<FindRedactPanel
				findings={null}
				searching={false}
				failed={false}
				onSearch={onSearch}
				onMark={vi.fn()}
				onClose={vi.fn()}
			/>
		)

		const field = screen.getByLabelText<HTMLInputElement>("previewPdfFindRedactTermLabel")
		const form = field.form

		// Enter submits a form of one text field unless its submit button is disabled.
		expect(form?.querySelectorAll("input")).toHaveLength(1)
		expect([...(form?.querySelectorAll("button") ?? [])].filter(button => button.type === "submit" && button.disabled)).toEqual([])
		fireEvent.change(field, { target: { value: "Ada" } })
		fireEvent.click(first(screen.getAllByRole("button", { name: "previewPdfFindRedactAddTerm" })))
		expect(field.value).toBe("")
		fireEvent.submit(field)
		expect(onSearch).toHaveBeenCalledWith(
			expect.objectContaining({ terms: [{ text: "Ada", matchCase: false, wholeWord: false }] }),
			expect.anything()
		)
	})
})

describe("an area drawn before the editor has the document", () => {
	// A 600 × 800 page as pdf.js draws it: its /Rotate in the viewport, the view box unrotated.
	it.each([0, 90, 180, 270])("is marked where it was drawn on a page with /Rotate %i", async rotate => {
		const dispatch = vi.fn(() => Promise.resolve({}))
		const context = {
			swap: {},
			edit: (change: (session: unknown) => Promise<unknown>) => {
				void change({ dispatch })
			}
		} as unknown as PdfToolContext

		render(
			<RedactAreaOverlay
				context={context}
				page={2}
				viewport={new PageViewport({ viewBox: [0, 0, 600, 800], scale: 2, rotation: rotate })}
				widgets={null}
				editing={false}
				document={{ getPage: () => Promise.resolve({ rotate }) } as unknown as PdfDomDocument}
				variant={null}
			/>
		)

		const surface = await screen.findByRole("group")

		Reflect.set(surface, "setPointerCapture", () => undefined)
		fireEvent.pointerDown(surface, { clientX: 200, clientY: 100, button: 0 })
		fireEvent.pointerMove(surface, { clientX: 520, clientY: 180 })

		const draft = surface.querySelector<HTMLElement>("div")

		expect([draft?.style.left, draft?.style.top, draft?.style.width, draft?.style.height]).toEqual(["200px", "100px", "320px", "80px"])
		fireEvent.pointerUp(surface, { clientX: 520, clientY: 180 })
		// The same place in the editor's page space, which the page's rotation is part of.
		expect(dispatch).toHaveBeenLastCalledWith("redact.markArea", { page: 2, rect: [100, 50, 260, 90] })

		// From the keyboard: its centre is the shown page's.
		const [width, height] = rotate % 180 === 0 ? [600, 800] : [800, 600]

		fireEvent.keyDown(surface, { key: "Enter" })
		fireEvent.keyDown(surface, { key: "Enter" })
		expect(dispatch).toHaveBeenLastCalledWith("redact.markArea", {
			page: 2,
			rect: [width / 2 - 80, height / 2 - 20, width / 2 + 80, height / 2 + 20]
		})
	})
})

describe("the marks list with many marks", () => {
	it("mounts a window of the marks, and moves focus to the mark in a removed far one's place", () => {
		const viewport = sizedViewport()
		const marks = Array.from({ length: 5_000 }, (_, index) => mark(index + 1, "area", index))
		const props = { onRemove: vi.fn(), onApply: vi.fn() }
		const { rerender } = render(
			<RedactionMarksList
				marks={marks}
				{...props}
			/>
		)

		expect(screen.getAllByRole("listitem").length).toBeLessThan(40)

		const scroller = screen.getAllByRole("listitem")[0]?.closest("ul")?.parentElement

		if (scroller === null || scroller === undefined) throw new Error("no scroller")

		act(() => {
			scroller.scrollTop = 5_000 * 44
			scroller.dispatchEvent(new Event("scroll"))
		})

		const last = screen.getAllByRole("listitem").find(row => row.getAttribute("aria-posinset") === "5000")
		const remove = last?.querySelector<HTMLElement>("[data-mark-remove]")

		if (remove === null || remove === undefined) throw new Error("last mark not mounted")

		remove.focus()
		fireEvent.click(remove)
		expect(props.onRemove).toHaveBeenCalledWith(marks[4_999])
		rerender(
			<RedactionMarksList
				marks={marks.slice(0, -1)}
				{...props}
			/>
		)
		expect(document.activeElement?.closest("li")?.getAttribute("aria-posinset")).toBe("4999")
		viewport.restore()
	})
})

describe("find & redact with many results", () => {
	it("mounts a window of rows, counts and marks every selected finding", () => {
		const viewport = sizedViewport()
		const onMark = vi.fn()
		const findings = Array.from({ length: 20_000 }, (_, index) => finding(`${String(index)}:0`, index, `match ${String(index)}`))

		render(
			<FindRedactPanel
				findings={findings}
				searching={false}
				failed={false}
				onSearch={vi.fn()}
				onMark={onMark}
				onClose={vi.fn()}
			/>
		)

		const rows = screen.getAllByRole("listitem")

		expect(rows.length).toBeGreaterThan(0)
		expect(rows.length).toBeLessThan(100)
		expect(screen.getByRole("status").textContent).toBe('previewPdfFindRedactResults {"count":20000}')

		fireEvent.click(screen.getByLabelText(/^match 3previewPdfPageNumber/))
		fireEvent.click(screen.getByRole("button", { name: 'previewPdfFindRedactMark {"count":19999}' }))

		const marked = onMark.mock.calls[0]?.[0] as RedactionFinding[]

		expect(marked).toHaveLength(19_999)
		expect(marked.some(item => item.id === "3:0")).toBe(false)
		expect(marked.at(-1)?.id).toBe("19999:0")
		viewport.restore()
	})
})
