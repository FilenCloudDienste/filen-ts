// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { useEffect } from "react"
import "@/lib/i18n"
import { CellFlag, type SheetCommand, type SheetSessionApi } from "@filen/office/core/sheet"
import type { SheetThread } from "@/features/spreadsheet/comments/annotations.logic"
import type { SheetCellPointer, SheetGridHandle, SheetGridModel, SheetGridState, SheetShortcut } from "@filen/office/react/sheet"
import type { SheetHandle } from "@/features/spreadsheet/hooks/useSheetSession"
import type { SheetBodyExtension } from "@/features/spreadsheet/components/sheetExtension"
import { openGrid, workbook } from "@/tests/sheetMenusFixtures"
import { GridHarness } from "@/tests/sheetMenusHarness"
import { previewSheetNotes } from "@/locales/en/previewSheet/notes"
import { ShownNotes } from "@/features/spreadsheet/comments/shownNotes"

// Notes, comments and links in the sheet view, over a session on the in-thread host: Shift+F2 writes a note under
// the documents settings' author (its text starting with the author's line), a pointer resting on the cell shows it,
// Ctrl/Cmd+K links the cell, and Ctrl/Cmd+click on the link goes through the untrusted-domain confirmation.

const { intercept } = vi.hoisted(() => ({ intercept: vi.fn((_href: string) => true) }))

// The documents settings' author name (`stored`), and what the first-time author-name question answers (`answer`, null
// for declined) while none is stored; `pending`, when set, is the question still being resolved.
const author: { stored: string | null; answer: string | null; pending: Promise<string | null> | null } = vi.hoisted(() => ({
	stored: "Jan",
	answer: null,
	pending: null
}))

vi.mock("@/features/office/lib/officeSettings", () => ({
	useOfficeSettings: () => ({ authorName: author.stored, autosave: false, loaded: true }),
	ensureAuthorName: () => author.pending ?? Promise.resolve(author.stored ?? author.answer)
}))

vi.mock("@/lib/trustedLinks/useTrustedLinkGate", () => ({
	useTrustedLinkGate: () => ({ intercept, onClick: () => undefined, onAuxClick: () => undefined, dialog: null })
}))

const { useSheetAnnotations } = await import("@/features/spreadsheet/comments/useSheetAnnotations")

type NotesKey = keyof typeof previewSheetNotes

// A string as shown: its English text once the catalog holds it, else its key.
function label(key: NotesKey): RegExp {
	const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

	return new RegExp(`^(${escape(previewSheetNotes[key])}|${escape(key)})$`)
}

// The grid's handle as overlays use it: every cell on screen at a fixed box.
const HANDLE = {
	cellRect: () => ({ x: 40, y: 20, width: 64, height: 20 }),
	onFrame: () => () => undefined,
	focus: () => undefined
} as unknown as SheetGridHandle

interface Probe {
	pointer: ((event: SheetCellPointer) => unknown) | null
	shortcut: ((key: SheetShortcut) => boolean) | null
}

function Annotations({
	grid,
	handle = HANDLE,
	canEdit = true,
	onExtension
}: {
	grid: SheetGridState
	handle?: SheetGridHandle | undefined
	canEdit?: boolean
	onExtension: (extension: SheetBodyExtension) => void
}) {
	const extension = useSheetAnnotations({
		grid,
		gridRef: { current: handle },
		handle: { session: grid.model.session } as unknown as SheetHandle,
		canEdit,
		text: false
	})

	useEffect(() => {
		onExtension(extension)
	})

	return (
		<>
			<div style={{ position: "relative" }}>{extension.overlay}</div>
			{extension.dialogs}
		</>
	)
}

// The session's author, as the sheet sets it from the documents settings.
function configureAuthor(model: SheetGridModel, name: string): void {
	// The grid model's read source is the whole session.
	;(model.session as unknown as SheetSessionApi).configure({ author: name })
}

function select(model: SheetGridModel, row: number, col: number): void {
	act(() => {
		model.choose({
			active: { row, col },
			anchor: { row, col },
			focus: { row, col },
			ranges: [{ startRow: row, startCol: col, endRow: row, endCol: col }]
		})
	})
}

describe("sheet notes and links in the view", () => {
	it(
		"writes a note from Shift+F2 under the author, shows it on hover, links a cell and asks before following it",
		{ timeout: 30_000 },
		async () => {
			const model = await openGrid(
				await workbook([
					{
						name: "One",
						rows: [
							["a", "b"],
							["c", "d"]
						]
					}
				]),
				"xlsx"
			)
			const probe: Probe = { pointer: null, shortcut: null }

			render(
				<GridHarness model={model}>
					{grid => (
						<Annotations
							grid={grid}
							onExtension={extension => {
								probe.pointer = extension.grid?.pointer ?? null
								probe.shortcut = extension.shortcut ?? null
							}}
						/>
					)}
				</GridHarness>
			)

			select(model, 1, 1)
			act(() => {
				expect(probe.shortcut?.("note")).toBe(true)
			})

			const field = await screen.findByRole("textbox", { name: label("previewSheetNoteText") }, { timeout: 10_000 })

			expect((field as HTMLTextAreaElement).value).toBe("Jan:\n")
			fireEvent.change(field, { target: { value: "Jan:\nlooks right" } })
			fireEvent.click(screen.getByRole("button", { name: label("previewSheetNoteSave") }))

			await waitFor(async () => {
				expect(await model.session.query("note.get", { sheet: model.getSnapshot().sheet, row: 1, col: 1 })).toMatchObject({
					text: "Jan:\nlooks right",
					author: "Jan"
				})
			})

			// A pointer resting on the cell shows the note, read-only.
			await waitFor(() => {
				expect(model.entry(model.getSnapshot().sheet, 1, 1)).not.toBeNull()
			})
			act(() => {
				probe.pointer?.({ kind: "hover", row: 1, col: 1, clientX: 0, clientY: 0 })
			})

			const card = await screen.findByRole("tooltip", {}, { timeout: 2000 })

			expect(card.textContent).toContain("looks right")
			act(() => {
				probe.pointer?.({ kind: "leave" })
			})
			await waitFor(() => {
				expect(screen.queryByRole("tooltip")).toBeNull()
			})

			// Ctrl/Cmd+K links the cell; Ctrl/Cmd+click on it asks before the domain opens.
			select(model, 0, 0)
			act(() => {
				expect(probe.shortcut?.("hyperlink")).toBe(true)
			})
			fireEvent.change(await screen.findByRole("textbox", { name: label("previewSheetLinkAddress") }), {
				target: { value: "filen.io/docs" }
			})
			fireEvent.click(screen.getByRole("button", { name: label("previewSheetLinkApply") }))

			await waitFor(async () => {
				expect(await model.session.query("link.get", { sheet: model.getSnapshot().sheet, row: 0, col: 0 })).toMatchObject({
					url: "https://filen.io/docs"
				})
			})
			await waitFor(() => {
				expect(model.getSnapshot().active.flags & CellFlag.HYPERLINK).not.toBe(0)
			})
			act(() => {
				probe.pointer?.({ kind: "hover", row: 0, col: 0, clientX: 0, clientY: 0 })
			})
			await waitFor(() => {
				const taken = probe.pointer?.({
					kind: "down",
					row: 0,
					col: 0,
					clientX: 0,
					clientY: 0,
					pointerType: "mouse",
					ctrlKey: true,
					metaKey: true,
					shiftKey: false,
					altKey: false,
					editing: false
				})

				expect(taken).toBe(true)
				expect(intercept).toHaveBeenCalledWith("https://filen.io/docs")
			})
		}
	)
})

describe("sheet annotations around the author name and links to other sheets", () => {
	function mount(model: SheetGridModel, handle?: SheetGridHandle): Probe {
		const probe: Probe = { pointer: null, shortcut: null }

		render(
			<GridHarness model={model}>
				{grid => (
					<Annotations
						grid={grid}
						handle={handle}
						onExtension={extension => {
							probe.pointer = extension.grid?.pointer ?? null
							probe.shortcut = extension.shortcut ?? null
						}}
					/>
				)}
			</GridHarness>
		)

		return probe
	}

	async function ready(model: SheetGridModel, row: number, col: number, flag: number): Promise<void> {
		await waitFor(() => {
			expect(model.entry(model.getSnapshot().sheet, row, col)).not.toBeNull()
		})
		select(model, row, col)
		await waitFor(() => {
			expect(model.getSnapshot().active.flags & flag).not.toBe(0)
		})
	}

	it("keeps an edited note's card and text while the author name is declined", { timeout: 30_000 }, async () => {
		const model = await openGrid(await workbook([{ name: "One", rows: [["a", "b"]] }]), "xlsx")
		const sheet = model.getSnapshot().sheet

		configureAuthor(model, "Jan")
		expect((await model.command({ type: "note.set", sheet, row: 0, col: 1, text: "old" })).ok).toBe(true)

		const probe = mount(model)

		author.stored = null
		author.answer = null

		try {
			await ready(model, 0, 1, CellFlag.NOTE)
			act(() => {
				expect(probe.shortcut?.("note")).toBe(true)
			})

			const field = await screen.findByRole("textbox", { name: label("previewSheetNoteText") }, { timeout: 10_000 })

			fireEvent.change(field, { target: { value: "new words" } })
			await act(async () => {
				fireEvent.click(screen.getByRole("button", { name: label("previewSheetNoteSave") }))
				await Promise.resolve()
			})

			// Declined: nothing written, the card and its text still there.
			expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: label("previewSheetNoteText") }).value).toBe("new words")
			expect(await model.session.query("note.get", { sheet, row: 0, col: 1 })).toMatchObject({ text: "old" })

			author.answer = "Ann"
			await waitFor(() => {
				expect(screen.getByRole<HTMLButtonElement>("button", { name: label("previewSheetNoteSave") }).disabled).toBe(false)
			})
			fireEvent.click(screen.getByRole("button", { name: label("previewSheetNoteSave") }))

			await waitFor(async () => {
				expect(await model.session.query("note.get", { sheet, row: 0, col: 1 })).toMatchObject({ text: "new words" })
			})
			expect(screen.queryByRole("textbox", { name: label("previewSheetNoteText") })).toBeNull()
		} finally {
			author.stored = "Jan"
		}
	})

	it("opens a merge's note with one of the cells it covers active", { timeout: 30_000 }, async () => {
		const model = await openGrid(await workbook([{ name: "One", rows: [["Title"], ["a", "b", "c"]] }]), "xlsx")
		const sheet = model.getSnapshot().sheet
		const range = { startRow: 0, startCol: 0, endRow: 0, endCol: 2 }

		configureAuthor(model, "Jan")
		expect((await model.command({ type: "note.set", sheet, row: 0, col: 0, text: "on the title" })).ok).toBe(true)

		const probe = mount(model)

		await waitFor(() => {
			expect(model.entry(sheet, 0, 0)).not.toBeNull()
		})
		// Selected backwards, then merged.
		act(() => {
			model.select({ active: { row: 0, col: 2 }, anchor: { row: 0, col: 2 }, focus: { row: 0, col: 0 }, ranges: [range] })
		})
		await act(async () => {
			expect((await model.command({ type: "merge.cells", sheet, ranges: [range], mode: "merge" })).ok).toBe(true)
		})
		await waitFor(() => {
			expect(model.getSnapshot().active.flags & CellFlag.NOTE).not.toBe(0)
		})
		act(() => {
			expect(probe.shortcut?.("note")).toBe(true)
		})

		const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: label("previewSheetNoteText") }, { timeout: 10_000 })

		expect(field.value).toBe("on the title")
	})

	it("keeps a reply's field and text while the author name is declined", { timeout: 30_000 }, async () => {
		const model = await openGrid(await workbook([{ name: "One", rows: [["a", "b"]] }]), "xlsx")
		const sheet = model.getSnapshot().sheet

		configureAuthor(model, "Jan")
		expect((await model.command({ type: "thread.add", sheet, row: 0, col: 0, text: "first" })).ok).toBe(true)

		const probe = mount(model)

		author.stored = null
		author.answer = null

		try {
			await ready(model, 0, 0, CellFlag.THREADED_COMMENT)
			act(() => {
				expect(probe.shortcut?.("note")).toBe(true)
			})
			fireEvent.click(await screen.findByRole("button", { name: label("previewSheetCommentReplyPlaceholder") }, { timeout: 10_000 }))

			const field = screen.getByRole("textbox", { name: label("previewSheetCommentReplyPlaceholder") })

			fireEvent.change(field, { target: { value: "my reply" } })
			await act(async () => {
				fireEvent.click(screen.getByRole("button", { name: label("previewSheetCommentReply") }))
				await Promise.resolve()
			})

			expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: label("previewSheetCommentReplyPlaceholder") }).value).toBe(
				"my reply"
			)

			author.answer = "Ann"
			await waitFor(() => {
				expect(screen.getByRole<HTMLButtonElement>("button", { name: label("previewSheetCommentReply") }).disabled).toBe(false)
			})
			fireEvent.click(screen.getByRole("button", { name: label("previewSheetCommentReply") }))

			await waitFor(async () => {
				expect((await model.session.query("thread.get", { sheet, row: 0, col: 0 }))?.comments.map(comment => comment.text)).toEqual(
					["first", "my reply"]
				)
			})
			await waitFor(() => {
				expect(screen.queryByRole("textbox", { name: label("previewSheetCommentReplyPlaceholder") })).toBeNull()
			})
		} finally {
			author.stored = "Jan"
		}
	})

	it("names a comment thread without an author by the unknown author", { timeout: 30_000 }, async () => {
		const model = await openGrid(await workbook([{ name: "One", rows: [["a", "b"]] }]), "xlsx")
		const sheet = model.getSnapshot().sheet

		configureAuthor(model, "Jan")
		expect((await model.command({ type: "thread.add", sheet, row: 0, col: 0, text: "first" })).ok).toBe(true)

		// The session writes every comment under an author; a file can still hold a thread whose author is empty.
		const session = model.session as unknown as SheetSessionApi
		const query = session.query.bind(session)

		vi.spyOn(session, "query").mockImplementation((async (name: string, point: unknown) => {
			const value = await (query as (name: string, point: unknown) => Promise<unknown>)(name, point)

			return name === "thread.get" && value !== null
				? { ...(value as SheetThread), comments: (value as SheetThread).comments.map(comment => ({ ...comment, author: "" })) }
				: value
		}) as SheetSessionApi["query"])

		const probe = mount(model)

		await ready(model, 0, 0, CellFlag.THREADED_COMMENT)
		act(() => {
			expect(probe.shortcut?.("note")).toBe(true)
		})

		const card = await screen.findByRole("dialog", { name: /^Comment thread by / }, { timeout: 10_000 })

		expect(card.getAttribute("aria-label")).toBe("Comment thread by Unknown author")
	})

	it("posts a reply once when it is submitted again while the author name is still asked for", { timeout: 30_000 }, async () => {
		const model = await openGrid(await workbook([{ name: "One", rows: [["a", "b"]] }]), "xlsx")
		const sheet = model.getSnapshot().sheet

		configureAuthor(model, "Jan")
		expect((await model.command({ type: "thread.add", sheet, row: 0, col: 0, text: "first" })).ok).toBe(true)

		const probe = mount(model)
		const asked = Promise.withResolvers<string | null>()

		author.stored = null
		author.pending = asked.promise

		try {
			await ready(model, 0, 0, CellFlag.THREADED_COMMENT)
			act(() => {
				expect(probe.shortcut?.("note")).toBe(true)
			})
			fireEvent.click(await screen.findByRole("button", { name: label("previewSheetCommentReplyPlaceholder") }, { timeout: 10_000 }))

			const field = screen.getByRole("textbox", { name: label("previewSheetCommentReplyPlaceholder") })

			fireEvent.change(field, { target: { value: "my reply" } })
			fireEvent.click(screen.getByRole("button", { name: label("previewSheetCommentReply") }))
			fireEvent.click(screen.getByRole("button", { name: label("previewSheetCommentReply") }))
			fireEvent.keyDown(field, { key: "Enter", ctrlKey: true, metaKey: true })

			await act(async () => {
				asked.resolve("Ann")
				await asked.promise
			})

			await waitFor(() => {
				expect(screen.queryByRole("textbox", { name: label("previewSheetCommentReplyPlaceholder") })).toBeNull()
			})
			await waitFor(async () => {
				expect((await model.session.query("thread.get", { sheet, row: 0, col: 0 }))?.comments.length).toBeGreaterThan(1)
			})
			// Every submit was sent before the answer came, so a second one would be written by now.
			expect((await model.session.query("thread.get", { sheet, row: 0, col: 0 }))?.comments.map(comment => comment.text)).toEqual([
				"first",
				"my reply"
			])
		} finally {
			author.stored = "Jan"
			author.pending = null
		}
	})

	it("drops a link's follow to another sheet once the user went elsewhere", { timeout: 30_000 }, async () => {
		const model = await openGrid(
			await workbook([
				{ name: "One", rows: [["go", "b"]] },
				{ name: "Two", rows: [["x", "y"]] },
				{ name: "Three", rows: [["z"]] }
			]),
			"xlsx"
		)
		const [one, two, three] = model.getSnapshot().sheets.map(entry => entry.id)

		if (one === undefined || two === undefined || three === undefined) throw new Error("three sheets")

		expect(
			(
				await model.command({
					type: "link.set",
					sheet: one,
					ranges: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 }],
					target: { location: "Two!B2:C3" }
				})
			).ok
		).toBe(true)

		const listeners = new Set<() => void>()
		const goTo = vi.fn()
		const handle = {
			cellRect: () => ({ x: 40, y: 20, width: 64, height: 20 }),
			onFrame: (listener: () => void) => {
				listeners.add(listener)

				return () => {
					listeners.delete(listener)
				}
			},
			focus: () => undefined,
			goTo
		} as unknown as SheetGridHandle
		const paint = (): void => {
			act(() => {
				for (const listener of [...listeners]) listener()
			})
		}
		const probe = mount(model, handle)

		await ready(model, 0, 0, CellFlag.HYPERLINK)
		// The shown notes' own frame listener is not the follow's.
		const before = listeners.size

		act(() => {
			probe.pointer?.({
				kind: "down",
				row: 0,
				col: 0,
				clientX: 0,
				clientY: 0,
				pointerType: "mouse",
				ctrlKey: true,
				metaKey: true,
				shiftKey: false,
				altKey: false,
				editing: false
			})
		})
		await waitFor(() => {
			expect(model.getSnapshot().sheet).toBe(two)
		})
		expect(listeners.size).toBe(before + 1)

		// Elsewhere before the sheet was on show: the next frame drops the follow.
		act(() => {
			model.setSheet(three)
		})
		paint()
		expect(listeners.size).toBe(before)

		// Opened by hand later: no late jump to the link's place.
		act(() => {
			model.setSheet(two)
		})
		await waitFor(() => {
			expect(model.layout(two)).not.toBeNull()
		})
		paint()
		expect(goTo).not.toHaveBeenCalled()
		expect(model.getSnapshot().selection.active).not.toEqual({ row: 1, col: 1 })
	})
})

describe("text typed in an opened card", () => {
	const SAVE = label("previewSheetNoteSave")
	const NOTE = label("previewSheetNoteText")
	const COMMENT = label("previewSheetCommentPlaceholder")
	const REPLY = label("previewSheetCommentReplyPlaceholder")
	const POST = label("previewSheetCommentPost")

	// `chartSheet`: a sheet whose cells take no edit while it is shown, as the sheet view gives a chart sheet.
	async function start(sheets: readonly string[] = ["One"], chartSheet: string | null = null) {
		const model = await openGrid(
			await workbook(
				sheets.map(name => ({
					name,
					rows: [
						["a", "b"],
						["c", "d"]
					]
				}))
			),
			"xlsx"
		)

		configureAuthor(model, "Jan")

		const sheet = model.getSnapshot().sheet
		const probe: { extension: SheetBodyExtension | null } = { extension: null }
		const scrolledAway = { current: false }
		const gridHandle: SheetGridHandle = {
			...HANDLE,
			cellRect: point => (scrolledAway.current ? null : HANDLE.cellRect(point)),
			goTo: ({ row, col }) => {
				select(model, row, col)
			}
		}
		const pointer = (event: SheetCellPointer): unknown => probe.extension?.grid?.pointer?.(event)

		render(
			<GridHarness model={model}>
				{grid => (
					<Annotations
						grid={grid}
						handle={gridHandle}
						canEdit={grid.sheets.find(entry => entry.id === grid.sheet)?.name !== chartSheet}
						onExtension={extension => {
							probe.extension = extension
						}}
					/>
				)}
			</GridHarness>
		)

		const down = (row: number, col: number, more: { pointerType?: string; ctrl?: boolean } = {}): void => {
			act(() => {
				pointer({
					kind: "down",
					row,
					col,
					clientX: 0,
					clientY: 0,
					pointerType: more.pointerType ?? "mouse",
					ctrlKey: more.ctrl === true,
					metaKey: more.ctrl === true,
					shiftKey: false,
					altKey: false,
					editing: false
				})
			})
		}

		return {
			model,
			sheet,
			scrolledAway,
			down,
			// A press as the grid makes it: the extension hears it, then the cell is selected.
			press: (row: number, col: number, pointerType = "mouse"): void => {
				down(row, col, { pointerType })
				select(model, row, col)
			},
			hover: (row: number, col: number): void => {
				act(() => {
					pointer({ kind: "hover", row, col, clientX: 0, clientY: 0 })
				})
			},
			shortcut: (): void => {
				act(() => {
					probe.extension?.shortcut?.("note")
				})
			},
			newComment: (): void => {
				act(() => {
					probe.extension?.ribbon?.newComment?.()
				})
			},
			extension: () => probe.extension,
			removeNote: (): void => {
				act(() => {
					probe.extension?.ribbon?.note?.remove()
				})
			},
			note: async (row: number, col: number) => (await model.session.query("note.get", { sheet, row, col }))?.text ?? null,
			comments: async (row: number, col: number) =>
				(await model.session.query("thread.get", { sheet, row, col }))?.comments.map(comment => comment.text) ?? null
		}
	}

	type View = Awaited<ReturnType<typeof start>>

	async function write(field: RegExp, text: string): Promise<void> {
		fireEvent.change(await screen.findByRole("textbox", { name: field }, { timeout: 10_000 }), { target: { value: text } })
	}

	function valueOf(field: RegExp): string | undefined {
		return screen.queryByRole<HTMLTextAreaElement>("textbox", { name: field })?.value
	}

	async function threadOn(view: View, row: number, col: number): Promise<void> {
		expect((await view.model.command({ type: "thread.add", sheet: view.sheet, row, col, text: "first" })).ok).toBe(true)
		await waitFor(() => {
			expect(view.model.entry(view.sheet, row, col)).not.toBeNull()
		})
		select(view.model, row, col)
		await waitFor(() => {
			expect(view.model.getSnapshot().active.flags & CellFlag.THREADED_COMMENT).not.toBe(0)
		})
		view.shortcut()
	}

	async function protect(view: View): Promise<void> {
		expect((await view.model.command({ type: "sheet.protect", sheet: view.sheet, allows: [] })).ok).toBe(true)
	}

	// Holds each command back until `release`, as a save running in the session's queue does.
	function holdCommands(model: SheetGridModel): { release: () => void; held: () => number } {
		const gate = Promise.withResolvers<undefined>()
		const command = model.command.bind(model)
		let held = 0

		vi.spyOn(model, "command").mockImplementation(async (...args) => {
			held++
			await gate.promise

			return command(...args)
		})

		return {
			release: () => {
				gate.resolve(undefined)
			},
			held: () => held
		}
	}

	it.each([
		[
			"another cell is pressed",
			(view: View) => {
				view.press(0, 0)
			}
		],
		[
			"its own cell is pressed",
			(view: View) => {
				view.press(1, 1)
			}
		],
		[
			"the selection moves",
			(view: View) => {
				select(view.model, 5, 5)
			}
		]
	])("writes a changed note once when %s", { timeout: 30_000 }, async (_how, leave) => {
		const view = await start()

		select(view.model, 1, 1)
		view.shortcut()
		await write(NOTE, "Jan:\nlong note")

		const command = vi.spyOn(view.model, "command")

		leave(view)
		await waitFor(() => {
			expect(screen.queryByRole("dialog")).toBeNull()
		})
		expect(await view.note(1, 1)).toBe("Jan:\nlong note")
		expect(command).toHaveBeenCalledTimes(1)

		// Opened again, it starts from what was written.
		select(view.model, 1, 1)
		view.shortcut()
		await waitFor(() => {
			expect(valueOf(NOTE)).toBe("Jan:\nlong note")
		})
	})

	it("writes nothing for a note left as it was, cancelled or closed with Escape", { timeout: 30_000 }, async () => {
		const view = await start()

		select(view.model, 1, 1)
		view.shortcut()
		await screen.findByRole("textbox", { name: NOTE }, { timeout: 10_000 })

		const command = vi.spyOn(view.model, "command")

		view.press(0, 0)
		await waitFor(() => {
			expect(screen.queryByRole("dialog")).toBeNull()
		})

		for (const leave of [
			() => fireEvent.click(screen.getByRole("button", { name: label("previewSheetNoteCancel") })),
			() => fireEvent.keyDown(screen.getByRole("textbox", { name: NOTE }), { key: "Escape" })
		]) {
			select(view.model, 1, 1)
			view.shortcut()
			await write(NOTE, "typed")
			leave()
			expect(screen.queryByRole("dialog")).toBeNull()
			select(view.model, 0, 0)
		}

		expect(command).not.toHaveBeenCalled()
		expect(await view.note(1, 1)).toBeNull()
	})

	it("keeps a note's card and text when it is refused, asked once while it is left", { timeout: 30_000 }, async () => {
		const view = await start()

		await protect(view)
		select(view.model, 1, 1)
		view.shortcut()
		await write(NOTE, "long note")

		const command = vi.spyOn(view.model, "command")

		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: SAVE }))
			await Promise.resolve()
		})
		await waitFor(() => {
			expect(screen.getByRole<HTMLButtonElement>("button", { name: SAVE }).disabled).toBe(false)
		})
		expect(valueOf(NOTE)).toBe("long note")

		view.press(0, 0)
		view.press(0, 1)
		await act(() => view.note(1, 1))
		expect(valueOf(NOTE)).toBe("long note")
		expect(command).toHaveBeenCalledTimes(1)
	})

	it("keeps a left note's card and text while the author name is declined", { timeout: 30_000 }, async () => {
		const view = await start()

		expect((await view.model.command({ type: "note.set", sheet: view.sheet, row: 1, col: 1, text: "old" })).ok).toBe(true)
		await waitFor(() => {
			expect(view.model.entry(view.sheet, 1, 1)).not.toBeNull()
		})
		select(view.model, 1, 1)
		await waitFor(() => {
			expect(view.model.getSnapshot().active.flags & CellFlag.NOTE).not.toBe(0)
		})
		author.stored = null
		author.answer = null

		try {
			view.shortcut()
			await write(NOTE, "new words")
			view.press(0, 0)
			await act(() => view.note(1, 1))

			expect(valueOf(NOTE)).toBe("new words")
			expect(await view.note(1, 1)).toBe("old")
		} finally {
			author.stored = "Jan"
		}
	})

	it("keeps what is typed while a left note is being written", { timeout: 30_000 }, async () => {
		const view = await start()

		select(view.model, 1, 1)
		view.shortcut()
		await write(NOTE, "long note")

		const queue = holdCommands(view.model)

		view.press(0, 0)
		await waitFor(() => {
			expect(queue.held()).toBe(1)
		})
		await write(NOTE, "longer note")
		queue.release()
		await waitFor(async () => {
			expect(await view.note(1, 1)).toBe("long note")
		})
		expect(valueOf(NOTE)).toBe("longer note")

		view.press(0, 1)
		await waitFor(() => {
			expect(screen.queryByRole("dialog")).toBeNull()
		})
		expect(await view.note(1, 1)).toBe("longer note")
	})

	it("writes a note left again while its first text is still being written", { timeout: 30_000 }, async () => {
		const view = await start()

		select(view.model, 1, 1)
		view.shortcut()
		await write(NOTE, "long note")

		const queue = holdCommands(view.model)

		view.press(0, 0)
		await waitFor(() => {
			expect(queue.held()).toBe(1)
		})
		await write(NOTE, "longer note")
		view.press(0, 1)
		queue.release()
		await waitFor(() => {
			expect(screen.queryByRole("dialog")).toBeNull()
		})
		expect(await view.note(1, 1)).toBe("longer note")
	})

	it("keeps an unsent comment over its cell until it is posted there", { timeout: 30_000 }, async () => {
		const view = await start(["One", "Two"])

		select(view.model, 1, 1)
		view.newComment()
		await write(COMMENT, "hello")
		view.press(0, 0)
		expect(valueOf(COMMENT)).toBe("hello")

		// Retyped from nothing, still there.
		await write(COMMENT, "")
		await write(COMMENT, "hello again")
		expect(valueOf(COMMENT)).toBe("hello again")

		// Asked for one on another cell: this one is shown first.
		view.newComment()
		await waitFor(() => {
			expect(view.model.getSnapshot().selection.active).toEqual({ row: 1, col: 1 })
		})
		expect(valueOf(COMMENT)).toBe("hello again")

		// Another sheet hides it, and it comes back with its own.
		const two = view.model.getSnapshot().sheets[1]?.id

		if (two === undefined) throw new Error("two sheets")

		act(() => {
			view.model.setSheet(two)
		})
		expect(screen.queryByRole("dialog")).toBeNull()
		act(() => {
			view.model.setSheet(view.sheet)
		})
		expect(valueOf(COMMENT)).toBe("hello again")

		select(view.model, 0, 0)
		fireEvent.click(screen.getByRole("button", { name: POST }))
		await waitFor(async () => {
			expect(await view.comments(1, 1)).toEqual(["hello again"])
		})
		expect(await view.comments(0, 0)).toBeNull()
		await waitFor(() => {
			expect(valueOf(COMMENT)).toBeUndefined()
		})

		// Nothing unsent: a press closes it.
		view.press(0, 1)
		await waitFor(() => {
			expect(screen.queryByRole("dialog")).toBeNull()
		})
	})

	it("shows a cell's card on another sheet while an unsent comment waits on its own", { timeout: 30_000 }, async () => {
		const view = await start(["One", "Two"])
		const two = view.model.getSnapshot().sheets[1]?.id

		if (two === undefined) throw new Error("two sheets")

		expect((await view.model.command({ type: "note.set", sheet: two, row: 0, col: 0, text: "over here" })).ok).toBe(true)
		select(view.model, 1, 1)
		view.newComment()
		await write(COMMENT, "hello")
		act(() => {
			view.model.setSheet(two)
			view.model.need(two, [0, 0])
		})
		await waitFor(() => {
			expect(view.model.entry(two, 0, 0)).not.toBeNull()
		})
		view.hover(0, 0)
		expect((await screen.findByRole("tooltip", {}, { timeout: 3000 })).textContent).toContain("over here")
	})

	it("keeps an unsent reply and an unsent edit open, and closes on Escape", { timeout: 30_000 }, async () => {
		const view = await start()

		await threadOn(view, 0, 0)
		fireEvent.click(await screen.findByRole("button", { name: REPLY }, { timeout: 10_000 }))
		await write(REPLY, "my reply")
		view.press(1, 1)
		view.press(1, 0)
		expect(valueOf(REPLY)).toBe("my reply")
		fireEvent.keyDown(screen.getByRole("textbox", { name: REPLY }), { key: "Escape" })
		expect(valueOf(REPLY)).toBeUndefined()

		fireEvent.click(screen.getByRole("button", { name: label("previewSheetCommentActions") }))
		fireEvent.click(await screen.findByRole("menuitem", { name: label("previewSheetCommentEdit") }))
		await write(label("previewSheetCommentEdit"), "first, edited")
		view.press(1, 1)
		expect(valueOf(label("previewSheetCommentEdit"))).toBe("first, edited")
		fireEvent.click(screen.getByRole("button", { name: label("previewSheetCommentSave") }))
		await waitFor(async () => {
			expect(await view.comments(0, 0)).toEqual(["first, edited"])
		})
		await waitFor(() => {
			expect(valueOf(label("previewSheetCommentEdit"))).toBeUndefined()
		})
	})

	it("keeps a refused reply and a refused edit", { timeout: 30_000 }, async () => {
		const view = await start()

		await threadOn(view, 0, 0)
		await protect(view)
		fireEvent.click(await screen.findByRole("button", { name: REPLY }, { timeout: 10_000 }))
		await write(REPLY, "my reply")
		fireEvent.click(screen.getByRole("button", { name: label("previewSheetCommentReply") }))
		await act(() => view.comments(0, 0))
		await waitFor(() => {
			expect(screen.getByRole<HTMLButtonElement>("button", { name: label("previewSheetCommentReply") }).disabled).toBe(false)
		})
		expect(valueOf(REPLY)).toBe("my reply")

		fireEvent.click(screen.getByRole("button", { name: label("previewSheetCommentActions") }))
		fireEvent.click(await screen.findByRole("menuitem", { name: label("previewSheetCommentEdit") }))
		await write(label("previewSheetCommentEdit"), "first, edited")
		fireEvent.click(screen.getByRole("button", { name: label("previewSheetCommentSave") }))
		await act(() => view.comments(0, 0))
		expect(valueOf(label("previewSheetCommentEdit"))).toBe("first, edited")
	})

	it("posts a new comment once while its write waits, and Cancel still closes the card", { timeout: 30_000 }, async () => {
		const view = await start()

		select(view.model, 1, 1)
		view.newComment()
		await write(COMMENT, "hello")

		const queue = holdCommands(view.model)

		fireEvent.click(screen.getByRole("button", { name: POST }))
		await waitFor(() => {
			expect(queue.held()).toBe(1)
		})
		await act(async () => {
			await new Promise(resolve => setTimeout(resolve, 50))
		})
		expect(screen.getByRole<HTMLButtonElement>("button", { name: POST }).disabled).toBe(true)
		expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: COMMENT }).readOnly).toBe(true)
		fireEvent.keyDown(screen.getByRole("textbox", { name: COMMENT }), { key: "Enter", ctrlKey: true })
		fireEvent.click(screen.getByRole("button", { name: label("previewSheetNoteCancel") }))
		expect(screen.queryByRole("dialog")).toBeNull()

		// Another card opened before the answer stays.
		select(view.model, 0, 0)
		view.newComment()
		await write(COMMENT, "another")
		queue.release()
		await waitFor(async () => {
			expect(await view.comments(1, 1)).toEqual(["hello"])
		})
		await act(async () => {
			await new Promise(resolve => setTimeout(resolve, 50))
		})
		expect(queue.held()).toBe(1)
		expect(valueOf(COMMENT)).toBe("another")
	})

	it("keeps the keyboard in the field while its write waits and after a refusal", { timeout: 30_000 }, async () => {
		const view = await start()

		await protect(view)
		select(view.model, 1, 1)
		view.newComment()
		await write(COMMENT, "hello")

		const queue = holdCommands(view.model)
		const post = screen.getByRole<HTMLButtonElement>("button", { name: POST })

		post.focus()
		fireEvent.click(post)
		await waitFor(() => {
			expect(queue.held()).toBe(1)
		})
		expect(document.activeElement).toBe(screen.getByRole("textbox", { name: COMMENT }))
		queue.release()
		await waitFor(() => {
			expect(post.disabled).toBe(false)
		})
		expect(document.activeElement).toBe(screen.getByRole("textbox", { name: COMMENT }))
		expect(valueOf(COMMENT)).toBe("hello")
	})

	it("gives a kept comment the keyboard when it is asked for again", { timeout: 30_000 }, async () => {
		const view = await start()

		select(view.model, 1, 1)
		view.newComment()
		await write(COMMENT, "hello")

		const field = screen.getByRole("textbox", { name: COMMENT })

		// Over its own cell, then from another one.
		for (const col of [1, 0]) {
			view.press(1, 0)
			field.blur()
			select(view.model, 1, col)
			view.newComment()
			await waitFor(() => {
				expect(document.activeElement).toBe(field)
			})
			expect(valueOf(COMMENT)).toBe("hello")
		}
	})

	it("writes a changed note and keeps an unsent comment when a sheet without cells is shown", { timeout: 30_000 }, async () => {
		const view = await start(["One", "Chart"], "Chart")
		const chart = view.model.getSnapshot().sheets[1]?.id

		if (chart === undefined) throw new Error("two sheets")

		select(view.model, 1, 1)
		view.shortcut()
		await write(NOTE, "long note")
		act(() => {
			view.model.setSheet(chart)
		})
		await waitFor(async () => {
			expect(await view.note(1, 1)).toBe("long note")
		})
		act(() => {
			view.model.setSheet(view.sheet)
		})
		await waitFor(() => {
			expect(screen.queryByRole("dialog")).toBeNull()
		})

		select(view.model, 0, 0)
		view.newComment()
		await write(COMMENT, "hello")
		act(() => {
			view.model.setSheet(chart)
		})
		expect(screen.queryByRole("dialog")).toBeNull()
		act(() => {
			view.model.setSheet(view.sheet)
		})
		expect(valueOf(COMMENT)).toBe("hello")
	})

	it("closes a changed note's card when the note is deleted, and does not write it again", { timeout: 30_000 }, async () => {
		const view = await start()

		expect((await view.model.command({ type: "note.set", sheet: view.sheet, row: 1, col: 1, text: "old" })).ok).toBe(true)
		await waitFor(() => {
			expect(view.model.entry(view.sheet, 1, 1)).not.toBeNull()
		})
		select(view.model, 1, 1)
		await waitFor(() => {
			expect(view.model.getSnapshot().active.flags & CellFlag.NOTE).not.toBe(0)
		})
		view.shortcut()
		await write(NOTE, "changed")
		view.removeNote()
		await waitFor(() => {
			expect(screen.queryByRole("dialog")).toBeNull()
		})
		view.press(0, 0)
		await act(() => view.note(1, 1))
		expect(await view.note(1, 1)).toBeNull()
	})

	it.each([
		[
			"cells below shift up",
			(sheet: number): SheetCommand => ({
				type: "cells.shift",
				sheet,
				range: { startRow: 0, startCol: 0, endRow: 0, endCol: 0 },
				edit: "delete",
				axis: "rows"
			}),
			["neighbour", null]
		],
		[
			"a sort moves them",
			(sheet: number): SheetCommand => ({
				type: "sort.apply",
				sheet,
				range: { startRow: 0, startCol: 0, endRow: 1, endCol: 1 },
				orientation: "rows",
				header: false,
				caseSensitive: false,
				keys: [{ index: 0, descending: true }]
			}),
			["neighbour", "own"]
		]
	])("writes no changed note over another one when %s, and keeps its text", { timeout: 30_000 }, async (_how, command, notes) => {
		const view = await start()

		for (const [row, text] of ["own", "neighbour"].entries())
			expect((await view.model.command({ type: "note.set", sheet: view.sheet, row, col: 0, text })).ok).toBe(true)

		await waitFor(() => {
			expect(view.model.entry(view.sheet, 0, 0)).not.toBeNull()
		})
		select(view.model, 0, 0)
		await waitFor(() => {
			expect(view.model.getSnapshot().active.flags & CellFlag.NOTE).not.toBe(0)
		})
		view.shortcut()
		await write(NOTE, "own changed")
		await act(async () => {
			expect((await view.model.command(command(view.sheet))).ok).toBe(true)
		})

		view.press(5, 0)
		await act(() => view.note(0, 0))
		fireEvent.click(screen.getByRole("button", { name: SAVE }))
		await act(() => view.note(0, 0))
		expect([await view.note(0, 0), await view.note(1, 0)]).toEqual(notes)
		expect(valueOf(NOTE)).toBe("own changed")

		// With its own note back, it is saved.
		await act(() => view.model.undo())
		await waitFor(() => {
			expect(screen.getByRole<HTMLButtonElement>("button", { name: SAVE }).disabled).toBe(false)
		})
		fireEvent.click(screen.getByRole("button", { name: SAVE }))
		await waitFor(() => {
			expect(screen.queryByRole("dialog")).toBeNull()
		})
		expect([await view.note(0, 0), await view.note(1, 0)]).toEqual(["own changed", "neighbour"])
	})

	it("starts no thread with a reply whose thread moved away, nor replies with a new comment", { timeout: 30_000 }, async () => {
		const view = await start()
		const shift = {
			type: "cells.shift",
			sheet: view.sheet,
			range: { startRow: 0, startCol: 0, endRow: 0, endCol: 0 },
			edit: "insert",
			axis: "rows"
		} as const

		await threadOn(view, 0, 0)
		fireEvent.click(await screen.findByRole("button", { name: REPLY }, { timeout: 10_000 }))
		await write(REPLY, "my reply")
		await act(() => view.model.command(shift))
		await waitFor(() => {
			expect(valueOf(COMMENT)).toBe("my reply")
		})
		fireEvent.click(screen.getByRole("button", { name: POST }))
		await act(() => view.comments(0, 0))
		expect(await view.comments(0, 0)).toBeNull()
		expect(await view.comments(1, 0)).toEqual(["first"])
		expect(valueOf(COMMENT)).toBe("my reply")
		fireEvent.click(screen.getByRole("button", { name: label("previewSheetNoteCancel") }))

		// A new comment on the cell a thread is then moved to.
		select(view.model, 0, 0)
		view.newComment()
		await write(COMMENT, "hello")
		await act(() => view.model.command({ ...shift, edit: "delete" }))
		await waitFor(() => {
			expect(valueOf(REPLY)).toBe("hello")
		})
		fireEvent.click(screen.getByRole("button", { name: label("previewSheetCommentReply") }))
		await act(() => view.comments(0, 0))
		expect(await view.comments(0, 0)).toEqual(["first"])
		expect(valueOf(REPLY)).toBe("hello")
	})

	it.each([
		[
			"cells shifted",
			{
				type: "cells.shift",
				range: { startRow: 0, startCol: 0, endRow: 0, endCol: 0 },
				edit: "insert",
				axis: "rows"
			}
		],
		[
			"a sort",
			{
				type: "sort.apply",
				range: { startRow: 0, startCol: 0, endRow: 1, endCol: 0 },
				orientation: "rows",
				header: false,
				caseSensitive: false,
				keys: [{ index: 0, descending: true }]
			}
		]
	] as const)("keeps an unsent edit of a comment %s moved, and saves it there", { timeout: 30_000 }, async (_how, command) => {
		const view = await start()
		const EDIT = label("previewSheetCommentEdit")

		await threadOn(view, 0, 0)
		fireEvent.click(await screen.findByRole("button", { name: label("previewSheetCommentActions") }, { timeout: 10_000 }))
		fireEvent.click(await screen.findByRole("menuitem", { name: EDIT }))
		await write(EDIT, "first, edited at length")
		await act(async () => {
			expect((await view.model.command({ ...command, sheet: view.sheet })).ok).toBe(true)
		})
		await act(() => view.comments(0, 0))
		expect(await view.comments(0, 0)).toBeNull()
		expect(valueOf(EDIT)).toBe("first, edited at length")
		expect(view.extension()?.unsent).toBe(true)
		view.press(5, 5)
		expect(valueOf(EDIT)).toBe("first, edited at length")
		fireEvent.click(screen.getByRole("button", { name: label("previewSheetCommentSave") }))
		await waitFor(async () => {
			expect(await view.comments(1, 0)).toEqual(["first, edited at length"])
		})
		await waitFor(() => {
			expect(valueOf(EDIT)).toBeUndefined()
		})
		expect(view.extension()?.unsent).toBe(false)
	})

	it.each([
		["its reply", 1],
		["its first comment", 0]
	])("closes the card of a moved thread deleted while %s is edited", { timeout: 30_000 }, async (_what, edited) => {
		const view = await start()
		const EDIT = label("previewSheetCommentEdit")
		const actions = (at: number): HTMLElement => {
			const button = screen.getAllByRole("button", { name: label("previewSheetCommentActions") })[at]

			if (button === undefined) throw new Error("no such comment")

			return button
		}

		await threadOn(view, 0, 0)
		fireEvent.click(await screen.findByRole("button", { name: REPLY }, { timeout: 10_000 }))
		await write(REPLY, "my reply")
		fireEvent.click(screen.getByRole("button", { name: label("previewSheetCommentReply") }))
		await waitFor(() => {
			actions(1)
		})
		fireEvent.click(actions(edited))
		fireEvent.click(await screen.findByRole("menuitem", { name: EDIT }))
		await write(EDIT, "edited")
		await act(async () => {
			expect(
				(
					await view.model.command({
						type: "cells.shift",
						sheet: view.sheet,
						range: { startRow: 0, startCol: 0, endRow: 0, endCol: 0 },
						edit: "insert",
						axis: "rows"
					})
				).ok
			).toBe(true)
		})
		await act(() => view.comments(0, 0))
		expect(await view.comments(1, 0)).toEqual(["first", "my reply"])
		expect(valueOf(EDIT)).toBe("edited")

		fireEvent.click(actions(0))
		fireEvent.click(await screen.findByRole("menuitem", { name: label("previewSheetCommentDeleteThread") }))
		await waitFor(async () => {
			expect(await view.comments(1, 0)).toBeNull()
		})
		await waitFor(() => {
			expect(screen.queryByRole("dialog")).toBeNull()
		})
		expect(view.extension()?.unsent).toBe(false)
	})

	it("drops an unsent edit with the reply it is of once that is deleted", { timeout: 30_000 }, async () => {
		const view = await start()
		const EDIT = label("previewSheetCommentEdit")

		await threadOn(view, 0, 0)
		fireEvent.click(await screen.findByRole("button", { name: REPLY }, { timeout: 10_000 }))
		await write(REPLY, "my reply")
		fireEvent.click(screen.getByRole("button", { name: label("previewSheetCommentReply") }))

		const actions = await waitFor(() => {
			const reply = screen.getAllByRole("button", { name: label("previewSheetCommentActions") })[1]

			if (reply === undefined) throw new Error("no reply")

			return reply
		})

		fireEvent.click(actions)
		fireEvent.click(await screen.findByRole("menuitem", { name: EDIT }))
		await write(EDIT, "my reply, edited")
		fireEvent.click(actions)
		fireEvent.click(await screen.findByRole("menuitem", { name: label("previewSheetCommentDelete") }))
		await waitFor(async () => {
			expect(await view.comments(0, 0)).toEqual(["first"])
		})
		await waitFor(() => {
			expect(screen.queryByText("my reply")).toBeNull()
		})
		expect(valueOf(EDIT)).toBeUndefined()
		expect(view.extension()?.unsent).toBe(false)
	})

	it("tells of unsent text, and writes a changed note for a save", { timeout: 30_000 }, async () => {
		const view = await start()

		select(view.model, 1, 1)
		view.shortcut()
		await screen.findByRole("textbox", { name: NOTE }, { timeout: 10_000 })
		expect(view.extension()?.unsent).toBe(false)
		await write(NOTE, "long note")
		expect(view.extension()?.unsent).toBe(true)
		await act(async () => {
			expect(await view.extension()?.settle?.()).toBe(false)
		})
		expect(await view.note(1, 1)).toBe("long note")
		// The card stays with its field, whose text now starts from what was written.
		expect(valueOf(NOTE)).toBe("long note")
		expect(view.extension()?.unsent).toBe(false)
		await write(NOTE, "longer note")
		expect(view.extension()?.unsent).toBe(true)
		await write(NOTE, "long note")
		expect(view.extension()?.unsent).toBe(false)
		await write(NOTE, "")
		expect(view.extension()?.unsent).toBe(true)
		await write(NOTE, "longer note")
		view.press(0, 0)
		await waitFor(() => {
			expect(screen.queryByRole("dialog")).toBeNull()
		})
		expect(await view.note(1, 1)).toBe("longer note")

		select(view.model, 0, 0)
		view.newComment()
		await write(COMMENT, "hello")
		await act(async () => {
			expect(await view.extension()?.settle?.()).toBe(true)
		})
		expect(await view.comments(0, 0)).toBeNull()
		expect(valueOf(COMMENT)).toBe("hello")
		expect(view.extension()?.unsent).toBe(true)
		fireEvent.keyDown(screen.getByRole("textbox", { name: COMMENT }), { key: "Escape" })
		expect(view.extension()?.unsent).toBe(false)
	})

	it("closes a card left while a save writes its note", { timeout: 30_000 }, async () => {
		const view = await start()

		select(view.model, 1, 1)
		view.shortcut()
		await write(NOTE, "long note")

		const queue = holdCommands(view.model)

		await act(async () => {
			const settling = view.extension()?.settle?.()

			await Promise.resolve()
			view.press(1, 1)
			queue.release()
			expect(await settling).toBe(false)
		})
		expect(screen.queryByRole("dialog")).toBeNull()
		expect(await view.note(1, 1)).toBe("long note")
	})

	it(
		"brings unsent text on another sheet or off screen back into view, and leaves a card in view alone",
		{ timeout: 30_000 },
		async () => {
			const view = await start(["One", "Two"])
			const other = view.model.getSnapshot().sheets[1]?.id

			if (other === undefined) throw new Error("two sheets")

			select(view.model, 1, 1)
			view.newComment()
			await write(COMMENT, "hello")

			const field = screen.getByRole("textbox", { name: COMMENT })
			const ask = (): void => {
				act(() => {
					view.extension()?.showUnsent?.()
				})
			}

			select(view.model, 0, 0)
			ask()
			expect(view.model.getSnapshot().selection.active).toMatchObject({ row: 0, col: 0 })

			view.scrolledAway.current = true
			field.blur()
			ask()
			expect(view.model.getSnapshot().selection.active).toMatchObject({ row: 1, col: 1 })
			await waitFor(() => {
				expect(document.activeElement).toBe(field)
			})

			view.scrolledAway.current = false
			act(() => {
				view.model.setSheet(other)
			})
			expect(screen.queryByRole("dialog")).toBeNull()
			ask()
			expect(view.model.getSnapshot().sheet).toBe(view.sheet)
			expect(valueOf(COMMENT)).toBe("hello")
		}
	)

	it("settles for a save only once the last note left is written", { timeout: 30_000 }, async () => {
		const view = await start()

		select(view.model, 1, 1)
		view.shortcut()
		await write(NOTE, "long note")

		const queue = holdCommands(view.model)

		view.press(0, 0)
		await write(NOTE, "longer note")
		view.press(0, 1)

		let settled: string | null | undefined

		await act(async () => {
			const settling = view.extension()?.settle?.()

			queue.release()
			await settling
			settled = await view.note(1, 1)
		})
		expect(settled).toBe("longer note")
	})

	it(
		"writes no changed note over another one once its own row was deleted, and writes it after an undo",
		{ timeout: 30_000 },
		async () => {
			const view = await start()

			expect((await view.model.command({ type: "note.set", sheet: view.sheet, row: 2, col: 1, text: "neighbour" })).ok).toBe(true)
			select(view.model, 1, 1)
			view.shortcut()
			await write(NOTE, "draft")
			await act(() => view.model.command({ type: "axis.delete", sheet: view.sheet, axis: "rows", at: 1, count: 1 }))
			view.press(0, 0)
			await act(() => view.note(1, 1))
			expect(await view.note(1, 1)).toBe("neighbour")
			expect(valueOf(NOTE)).toBe("draft")

			await act(() => view.model.undo())
			view.press(5, 0)
			await waitFor(() => {
				expect(screen.queryByRole("dialog")).toBeNull()
			})
			expect(await view.note(1, 1)).toBe("draft")
			expect(await view.note(2, 1)).toBe("neighbour")
		}
	)

	it("keeps an unsent comment and an unsent reply with their cell as rows and columns move", { timeout: 30_000 }, async () => {
		const view = await start()
		const insert = { type: "axis.insert", sheet: view.sheet, at: 0, count: 1 } as const

		select(view.model, 1, 1)
		view.newComment()
		await write(COMMENT, "hello")
		await act(() => view.model.command({ ...insert, axis: "rows" }))
		await act(() => view.model.command({ ...insert, axis: "cols" }))
		await act(() => view.model.undo())
		expect(valueOf(COMMENT)).toBe("hello")
		fireEvent.click(screen.getByRole("button", { name: POST }))
		await waitFor(async () => {
			expect(await view.comments(2, 1)).toEqual(["hello"])
		})
		expect(await view.comments(1, 1)).toBeNull()

		fireEvent.click(await screen.findByRole("button", { name: REPLY }, { timeout: 10_000 }))
		await write(REPLY, "my reply")
		await act(() => view.model.command({ ...insert, axis: "rows" }))
		await act(() => view.comments(3, 1))
		expect(valueOf(REPLY)).toBe("my reply")
		fireEvent.click(screen.getByRole("button", { name: label("previewSheetCommentReply") }))
		await waitFor(async () => {
			expect(await view.comments(3, 1)).toEqual(["hello", "my reply"])
		})
		expect(await view.comments(2, 1)).toBeNull()
	})

	it("closes a tapped cell's card when a cell without one is tapped", { timeout: 30_000 }, async () => {
		const view = await start()

		expect((await view.model.command({ type: "note.set", sheet: view.sheet, row: 1, col: 1, text: "tapped" })).ok).toBe(true)
		view.model.need(view.sheet, [0, 0])
		await waitFor(() => {
			expect(view.model.entry(view.sheet, 1, 1)).not.toBeNull()
		})
		view.press(1, 1, "touch")
		expect((await screen.findByRole("tooltip")).textContent).toContain("tapped")
		view.press(0, 0, "touch")
		expect(screen.queryByRole("tooltip")).toBeNull()
	})

	it.each([true, false])("follows a noted cell's web link the first time (hovered first: %s)", { timeout: 30_000 }, async hovered => {
		const view = await start()

		expect((await view.model.command({ type: "note.set", sheet: view.sheet, row: 1, col: 1, text: "see" })).ok).toBe(true)
		expect(
			(
				await view.model.command({
					type: "link.set",
					sheet: view.sheet,
					ranges: [{ startRow: 1, startCol: 1, endRow: 1, endCol: 1 }],
					target: { url: "https://filen.io/noted" }
				})
			).ok
		).toBe(true)
		view.model.need(view.sheet, [0, 0])
		await waitFor(() => {
			expect(
				(view.model.entry(view.sheet, 1, 1)?.tile.flags[view.model.entry(view.sheet, 1, 1)?.entry ?? 0] ?? 0) & CellFlag.HYPERLINK
			).not.toBe(0)
		})
		intercept.mockClear()

		if (hovered) {
			view.hover(1, 1)
			await act(() => view.model.session.query("link.get", { sheet: view.sheet, row: 1, col: 1 }))
			view.down(1, 1, { ctrl: true })
		} else {
			view.down(1, 1, { ctrl: true })
			fireEvent.click(await screen.findByRole("button", { name: label("previewSheetLinkOpen") }, { timeout: 5000 }))
		}

		expect(intercept).toHaveBeenCalledWith("https://filen.io/noted")
	})
})

describe("notes shown all the time", () => {
	// A grid showing rows `top` to `top + 4`, and the frame listeners it would call after a paint.
	function fakeGrid() {
		const state = { top: 0, listeners: new Set<() => void>() }
		const handle = {
			cellRect: ({ row }: { row: number; col: number }) =>
				row >= state.top && row < state.top + 5 ? { x: 40, y: 20 * (row - state.top), width: 64, height: 20 } : null,
			onFrame: (listener: () => void) => {
				state.listeners.add(listener)

				return () => {
					state.listeners.delete(listener)
				}
			}
		} as unknown as SheetGridHandle

		const paint = (): void => {
			act(() => {
				for (const listener of [...state.listeners]) listener()
			})
		}

		return { state, handle, paint }
	}

	it("mounts and reads only the notes on screen, and reads them again after a change", async () => {
		const grid = fakeGrid()
		const texts = new Map<number, string>()
		const query = vi.fn((_name: string, point: { row: number }) =>
			Promise.resolve({ text: texts.get(point.row) ?? `note ${String(point.row)}`, author: "" })
		)
		const session = { query } as unknown as SheetSessionApi
		const cells = Uint32Array.from({ length: 1000 }, (_, index) => (index % 2 === 0 ? index / 2 : 0))
		const view = (version: number) => (
			<div style={{ position: "relative" }}>
				<ShownNotes
					gridRef={{ current: grid.handle }}
					session={session}
					sheet={1}
					cells={cells}
					version={version}
					rightToLeft={false}
				/>
			</div>
		)
		const { rerender } = render(view(1))

		await waitFor(() => {
			expect(screen.getAllByRole("note").map(note => note.textContent)).toEqual([0, 1, 2, 3, 4].map(row => `note ${String(row)}`))
		})
		expect(query).toHaveBeenCalledTimes(5)
		// A note without an author is still named.
		expect(screen.getAllByRole("note", { name: "Note by Unknown author" })).toHaveLength(5)

		// A change reads the mounted cards again, and only them.
		texts.set(2, "edited")
		rerender(view(2))
		await waitFor(() => {
			expect(screen.getByText("edited")).toBeTruthy()
		})
		expect(query).toHaveBeenCalledTimes(10)

		// Scrolling a row into view mounts its card and reads it; the others are not read again.
		grid.state.top = 1
		grid.paint()
		await waitFor(() => {
			expect(screen.getByText("note 5")).toBeTruthy()
		})
		expect(screen.queryByText("note 0")).toBeNull()
		expect(screen.getAllByRole("note")).toHaveLength(5)
		expect(query).toHaveBeenCalledTimes(11)
		expect(grid.state.listeners.size).toBe(1)
	})
})
