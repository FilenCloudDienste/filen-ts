// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { RefObject } from "react"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { formatBytes } from "@filen/shared"
import type { SheetGridHandle } from "@filen/office/react/sheet"
import "@/lib/i18n"
import {
	SqliteDamaged,
	type SqliteCellValue,
	type SqliteCheck,
	type SqliteSchema,
	type SqliteTile
} from "@/features/preview/lib/sqliteBrowser"
import type { SqliteDatabase, SqliteOpenOutcome } from "@/features/preview/lib/sqliteDatabase"
import { SQLITE_WINDOW_ROWS, type SqliteTableReads } from "@/features/preview/lib/sqliteSource"
import { linkedFileItem } from "@/tests/fixtures/sdk"
import { SQLITE_COUNT_CHUNK, SQLITE_FIRST_COUNT_CHUNK, SQLITE_TILE_ROWS } from "@/features/preview/lib/sqliteBrowse.logic"

// The database viewer's states: a file that is no database, the table list with views and virtual tables (listed,
// never browsed), the WAL notice, and the integrity check: by itself up to 256 MiB, on demand above, damage replacing
// the grid with the card.

const { outcome, checks, worker, grid, fullText } = vi.hoisted(() => ({
	grid: {
		reportsActive: false,
		renders: 0,
		report: null as ((row: number, col: number) => void) | null,
		reads: null as SqliteTableReads | null,
		wentTo: [] as { row: number; col: number }[]
	},
	fullText: { calls: 0 },
	worker: { status: "ready", owned: {}, generation: 1 },
	outcome: { next: null as SqliteOpenOutcome | null },
	checks: { results: [] as Promise<SqliteCheck>[], runs: 0, cancels: 0 }
}))

vi.mock("@/lib/workers/ownedWorker", async importOriginal => ({
	...(await importOriginal<typeof import("@/lib/workers/ownedWorker")>()),
	useOwnedWorker: () => worker
}))
vi.mock("@/lib/sdk/client", () => ({ sdkApi: { cancelPreviewDownload: () => Promise.resolve() } }))
vi.mock("@/features/preview/lib/sqliteDatabase", () => ({
	SQLITE_COUNT_IDLE_MS: 500,
	createSqliteWorker: () => undefined,
	openSqliteDatabase: () => Promise.resolve(outcome.next),
	runSqliteCheck: () => {
		checks.runs++

		return {
			result: checks.results.shift() ?? Promise.resolve("ok"),
			cancel: () => {
				checks.cancels++
			}
		}
	}
}))
vi.mock("@/features/preview/lib/sqliteBrowse.logic", async importOriginal => {
	const actual = await importOriginal<typeof import("@/features/preview/lib/sqliteBrowse.logic")>()

	return {
		...actual,
		fullValueText: (value: Parameters<typeof actual.fullValueText>[0]) => {
			fullText.calls++

			return actual.fullValueText(value)
		}
	}
})
vi.mock("@/features/preview/components/sqliteTableGrid", async () => {
	const { useEffect, useImperativeHandle, useRef } = await import("react")

	// A grid that reports its active cell whenever its callback changes, as an uncompiled parent hands it a new one each
	// render.
	function SqliteTableGrid({
		name,
		rows,
		base,
		reads,
		gridRef,
		onActive
	}: {
		name: string
		rows: number
		base: number
		reads: SqliteTableReads
		gridRef: RefObject<Pick<SheetGridHandle, "focus" | "goTo"> | null>
		onActive: (row: number, col: number) => void
	}) {
		const scroller = useRef<HTMLParagraphElement | null>(null)

		grid.renders++
		grid.report = onActive
		grid.reads = reads
		useImperativeHandle(gridRef, () => ({
			focus: () => scroller.current?.focus(),
			goTo: point => {
				grid.wentTo.push(point)
			}
		}))
		useEffect(() => {
			if (grid.reportsActive) onActive(1, 0)
		}, [onActive])

		return (
			<p
				ref={scroller}
				tabIndex={0}
				data-base={base}
			>
				grid of {name}: {rows}
			</p>
		)
	}

	return { SqliteTableGrid }
})

const SCHEMA: SqliteSchema = {
	wal: false,
	tables: [
		{
			name: "users",
			kind: "table",
			sql: "CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT)",
			columns: [
				{ name: "id", type: "INTEGER", pk: 1 },
				{ name: "email", type: "TEXT", pk: 0 }
			]
		},
		{ name: "notes", kind: "virtual", sql: "CREATE VIRTUAL TABLE notes USING fts5(body)", columns: [] },
		{
			name: "notes_content",
			kind: "table",
			sql: "CREATE TABLE notes_content (id INTEGER PRIMARY KEY, c0)",
			columns: [{ name: "id", type: "INTEGER", pk: 1 }]
		},
		{ name: "emails", kind: "view", sql: "CREATE VIEW emails AS SELECT email FROM users", columns: [] }
	]
}

function database(overrides: Partial<SqliteDatabase> = {}): SqliteDatabase {
	return {
		schema: SCHEMA,
		size: 4096,
		ranged: true,
		autoCheck: true,
		lastRead: () => 0,
		reads: () => ({
			tiles: () => Promise.resolve([]),
			cell: () => Promise.resolve({ type: "null", bytes: 0, value: null })
		}),
		count: () => Promise.resolve({ rows: 2, exact: true }),
		counted: () => null,
		stopCount: () => undefined,
		reach: () => 0,
		onReach: () => () => undefined,
		onUnreadable: () => () => undefined,
		close: () => undefined,
		...overrides
	}
}

beforeEach(() => {
	grid.reportsActive = false
	grid.renders = 0
	grid.report = null
	grid.reads = null
	grid.wentTo = []
	fullText.calls = 0
	checks.results = []
	checks.runs = 0
	checks.cancels = 0
})

afterEach(() => {
	cleanup()
})

async function renderViewer(): Promise<void> {
	const { SqliteViewer } = await import("@/features/preview/components/sqliteViewer")

	render(<SqliteViewer item={linkedFileItem("app.sqlite")} />)
}

// The first test loads the whole viewer, which takes seconds on a busy machine.
describe("SqliteViewer", { timeout: 30_000 }, () => {
	it("says a file that is no database is none, with the card", async () => {
		outcome.next = { ok: false, reason: "notSqlite" }
		await renderViewer()

		expect(await screen.findByText("Not a SQLite database (or encrypted).")).toBeTruthy()
	})

	it("says a database the engine cannot read has no preview, not that it is damaged", async () => {
		outcome.next = { ok: false, reason: "unsupported" }
		await renderViewer()

		expect(await screen.findByText("Preview isn't available for this file type yet.")).toBeTruthy()
	})

	it("lists tables, views and virtual tables, shows the first table's rows, and never browses a virtual table", async () => {
		outcome.next = { ok: true, database: database() }
		await renderViewer()

		expect(await screen.findByText("grid of users: 2")).toBeTruthy()
		expect(screen.getByText("Tables (2)")).toBeTruthy()
		expect(screen.getByText("Views (1)")).toBeTruthy()
		expect(screen.getByText("Virtual (1)")).toBeTruthy()
		expect(screen.getByText(/2 rows/)).toBeTruthy()

		fireEvent.click(screen.getByRole("button", { name: "notes" }))

		expect(await screen.findByText("Virtual table — not browsed.")).toBeTruthy()
		expect(screen.getByText("CREATE VIRTUAL TABLE notes USING fts5(body)")).toBeTruthy()

		fireEvent.click(screen.getByRole("button", { name: "emails" }))

		expect(await screen.findByText("View — its SQL is shown, it is not run.")).toBeTruthy()
	})

	it("says changes in a WAL file are not shown", async () => {
		outcome.next = { ok: true, database: database({ schema: { ...SCHEMA, wal: true } }) }
		await renderViewer()

		expect(await screen.findByText("Changes still in the WAL file are not shown.")).toBeTruthy()
	})

	it("checks a small database by itself and shows it checked", async () => {
		outcome.next = { ok: true, database: database() }
		await renderViewer()

		expect(await screen.findByText("Checked")).toBeTruthy()
		expect(checks.runs).toBe(1)
	})

	it("replaces the grid with the card when the check finds damage", async () => {
		checks.results.push(Promise.resolve("damaged"))
		outcome.next = { ok: true, database: database() }
		await renderViewer()

		expect(await screen.findByText("The database is damaged.")).toBeTruthy()
		expect(screen.queryByText(/grid of/)).toBeNull()
	})

	it("opens a large database unchecked, checks it when asked, and leaves it unchecked on Cancel", async () => {
		const pending = Promise.withResolvers<SqliteCheck>()

		checks.results.push(pending.promise)
		outcome.next = { ok: true, database: database({ autoCheck: false, size: 300 * 1024 * 1024 }) }
		await renderViewer()

		// Its own element, so a full-text lookup (an e2e locator) finds it apart from the button beside it.
		expect((await screen.findByText("Not checked")).textContent).toBe("Not checked")
		expect(checks.runs).toBe(0)

		fireEvent.click(screen.getByRole("button", { name: "Check integrity" }))

		expect(await screen.findByText("Checking…")).toBeTruthy()

		fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
		pending.resolve("cancelled")

		await waitFor(() => {
			expect(screen.getByText("Not checked")).toBeTruthy()
		})
		expect(checks.cancels).toBe(1)
	})

	it("counts a database read in ranges only as far as the grid reads, and every row only on Count, which Cancel stops", async () => {
		const chunks: number[] = []
		const stops = vi.fn()
		let rows = 0
		const total = 100_000
		const pending: ((value: { rows: number; exact: boolean } | null) => void)[] = []

		outcome.next = {
			ok: true,
			database: database({
				count: (_table, chunk) => {
					chunks.push(chunk)

					// The Count steps wait until the test lets them through.
					if (chunk === SQLITE_COUNT_CHUNK) return new Promise(resolve => pending.push(resolve))

					rows = Math.min(total, rows === 0 ? SQLITE_FIRST_COUNT_CHUNK : rows + chunk)

					return Promise.resolve({ rows, exact: rows === total })
				},
				stopCount: stops
			})
		}
		await renderViewer()

		// The first tile's rows, and no more while the grid reads no further; the grid shows one tile past them.
		expect(await screen.findByText(/≥ 63 rows/)).toBeTruthy()
		await new Promise(resolve => setTimeout(resolve, 50))
		expect(screen.getByText(/≥ 63 rows/)).toBeTruthy()
		expect(screen.getByText(`grid of users: ${String(63 + SQLITE_TILE_ROWS)}`)).toBeTruthy()
		expect(chunks).toHaveLength(1)

		fireEvent.click(screen.getByRole("button", { name: "Count" }))

		expect(await screen.findByText("Counting…")).toBeTruthy()

		fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
		pending.shift()?.(null)

		expect(await screen.findByRole("button", { name: "Count" })).toBeTruthy()
		expect(stops).toHaveBeenCalledOnce()

		fireEvent.click(screen.getByRole("button", { name: "Count" }))
		await waitFor(() => {
			expect(pending).toHaveLength(1)
		})
		pending.shift()?.({ rows: total, exact: true })

		expect(await screen.findByText(/100,000 rows/)).toBeTruthy()
		expect(screen.queryByText(/≥/)).toBeNull()
		expect(screen.queryByRole("button", { name: "Count" })).toBeNull()
	})

	it("counts on as the grid scrolls past what is counted", async () => {
		let rows = 0
		let reach: ((table: number, row: number) => void) | null = null

		outcome.next = {
			ok: true,
			database: database({
				count: (_table, chunk) => {
					rows = rows === 0 ? SQLITE_FIRST_COUNT_CHUNK : rows + chunk

					return Promise.resolve({ rows, exact: false })
				},
				onReach: listener => {
					reach = listener

					return () => undefined
				}
			})
		}
		await renderViewer()

		expect(await screen.findByText(/≥ 63 rows/)).toBeTruthy()

		// The grid asked for rows as far as 1,000: counting follows it there.
		act(() => {
			reach?.(0, 1000)
		})

		expect(await screen.findByText(/≥ 1,000 rows/)).toBeTruthy()
	})

	it("counts a database read whole to the end by itself, with no Count", async () => {
		const chunks: number[] = []
		let rows = 0

		outcome.next = {
			ok: true,
			database: database({
				ranged: false,
				count: (_table, chunk) => {
					chunks.push(chunk)
					rows += rows === 0 ? SQLITE_FIRST_COUNT_CHUNK : chunk

					return Promise.resolve({ rows: Math.min(rows, 120_000), exact: rows >= 120_000 })
				}
			})
		}
		await renderViewer()

		expect(await screen.findByText(/120,000 rows/, undefined, { timeout: 3000 })).toBeTruthy()
		expect(chunks.slice(1).every(chunk => chunk === SQLITE_COUNT_CHUNK)).toBe(true)
		expect(screen.queryByRole("button", { name: "Count" })).toBeNull()
	})

	it("shows the unreadable card with Retry when a read fails after opening", async () => {
		const listeners: (() => void)[] = []

		outcome.next = {
			ok: true,
			database: database({
				onUnreadable: listener => {
					listeners.push(listener)

					return () => undefined
				}
			})
		}
		await renderViewer()
		await screen.findByText("grid of users: 2")

		act(() => {
			for (const listener of listeners) listener()
		})

		expect(screen.getByText("Couldn't read the database.")).toBeTruthy()
		expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy()
	})

	it("says a table is damaged above the rows it still reads, the other tables browsable", async () => {
		outcome.next = {
			ok: true,
			database: database({
				autoCheck: false,
				count: table => (table === 0 ? Promise.reject(new SqliteDamaged("malformed")) : Promise.resolve({ rows: 5, exact: true }))
			})
		}
		await renderViewer()

		expect(await screen.findByText("The database is damaged.")).toBeTruthy()
		// Rows of the first count step before the damage: its grid reads them, though none is counted.
		expect(screen.getByText(`grid of users: ${String(SQLITE_TILE_ROWS)}`)).toBeTruthy()
		expect(screen.queryByText(/≥/)).toBeNull()

		fireEvent.click(screen.getByRole("button", { name: "notes_content" }))

		expect(await screen.findByText("grid of notes_content: 5")).toBeTruthy()
		expect(screen.queryByText("The database is damaged.")).toBeNull()
	})

	it("says a table could not be read when the engine refused it for another reason", async () => {
		outcome.next = {
			ok: true,
			database: database({ autoCheck: false, count: () => Promise.reject(new Error("no such collation sequence: X")) })
		}
		await renderViewer()

		expect(await screen.findByText("Couldn't read the database.")).toBeTruthy()
		expect(screen.queryByText("The database is damaged.")).toBeNull()
		expect(screen.getByRole("button", { name: "notes_content" })).toBeTruthy()
	})

	it("counts the rows before the damage a count meets, then ends", async () => {
		const readable = 40_000
		const chunks: number[] = []
		let rows = 0

		outcome.next = {
			ok: true,
			database: database({
				autoCheck: false,
				count: (_table, chunk) => {
					const next = rows === 0 ? SQLITE_FIRST_COUNT_CHUNK : rows + chunk

					chunks.push(chunk)

					if (next > readable) return Promise.reject(new SqliteDamaged("malformed"))

					rows = next

					return Promise.resolve({ rows, exact: false })
				}
			})
		}
		await renderViewer()
		fireEvent.click(await screen.findByRole("button", { name: "Count" }))

		expect(await screen.findByText("The database is damaged.")).toBeTruthy()
		expect(screen.queryByText("Counting…")).toBeNull()
		expect(screen.queryByRole("button", { name: "Count" })).toBeNull()
		// Within a tile of the damage, in steps halved on the way.
		expect(rows).toBeGreaterThan(readable - SQLITE_TILE_ROWS)
		expect(screen.getByText(`grid of users: ${String(rows + SQLITE_TILE_ROWS)}`)).toBeTruthy()
		expect(chunks.length).toBeLessThan(25)
	})

	it("says so above the rows when a tile cannot be read, and not when only a cell cannot", async () => {
		grid.reportsActive = true
		outcome.next = {
			ok: true,
			database: database({
				autoCheck: false,
				reads: () => ({
					tiles: () => Promise.reject(new SqliteDamaged("malformed")),
					cell: () => Promise.reject(new Error("string or blob too big"))
				})
			})
		}
		await renderViewer()

		expect(await screen.findByText("users.id, row 1")).toBeTruthy()
		await new Promise(resolve => setTimeout(resolve, 20))
		expect(screen.queryByText("Couldn't read the database.")).toBeNull()

		await act(async () => {
			await grid.reads?.tiles(0, Uint32Array.of(0, 0)).catch(() => undefined)
		})

		expect(screen.getByText("The database is damaged.")).toBeTruthy()
		expect(screen.getByText("grid of users: 2")).toBeTruthy()
	})

	it("says so above the rows when only a tile's own rows are damaged", async () => {
		const tile: SqliteTile = {
			sheet: 0,
			tileRow: 1,
			tileCol: 0,
			version: 0,
			count: 0,
			positions: new Uint16Array(0),
			texts: new Int32Array(0),
			inputs: new Int32Array(0),
			styles: new Uint32Array(0),
			flags: new Uint32Array(0),
			strings: []
		}
		const answers: SqliteTile[][] = [[tile], [tile, { ...tile, tileRow: 2, damaged: true }]]

		outcome.next = {
			ok: true,
			database: database({
				autoCheck: false,
				reads: () => ({
					tiles: () => Promise.resolve(answers.shift() ?? []),
					cell: () => Promise.reject(new Error("not asked"))
				})
			})
		}
		await renderViewer()
		await screen.findByText("grid of users: 2")

		await act(async () => {
			expect(await grid.reads?.tiles(0, Uint32Array.of(1, 0))).toHaveLength(1)
		})
		expect(screen.queryByText("The database is damaged.")).toBeNull()

		await act(async () => {
			expect(await grid.reads?.tiles(0, Uint32Array.of(1, 0, 2, 0))).toHaveLength(2)
		})
		expect(screen.getByText("The database is damaged.")).toBeTruthy()
		expect(screen.getByText("grid of users: 2")).toBeTruthy()
	})

	it("shows a table again at once, without counting past what the grid read", async () => {
		const count = vi.fn(() => Promise.resolve({ rows: 5, exact: true }))

		outcome.next = {
			ok: true,
			database: database({
				count,
				counted: table => (table === 0 ? { rows: 20_031, exact: false } : null),
				reach: table => (table === 0 ? 20_031 : 0)
			})
		}
		await renderViewer()

		expect(await screen.findByText(`grid of users: ${String(20_031 + SQLITE_TILE_ROWS)}`)).toBeTruthy()

		fireEvent.click(screen.getByRole("button", { name: "notes_content" }))
		await screen.findByText("grid of notes_content: 5")
		fireEvent.click(screen.getByRole("button", { name: "users" }))

		expect(screen.getByText(`grid of users: ${String(20_031 + SQLITE_TILE_ROWS)}`)).toBeTruthy()
		expect(count.mock.calls).toEqual([[2, expect.any(Number)]])
	})

	it("settles when the grid reports the same active cell again", async () => {
		grid.reportsActive = true
		outcome.next = { ok: true, database: database() }
		await renderViewer()

		expect(await screen.findByText("users.id, row 1")).toBeTruthy()
		await new Promise(resolve => setTimeout(resolve, 50))
		// Rendered a few times, never in a loop.
		expect(grid.renders).toBeLessThan(10)
	})

	it("shows a newly selected cell without the previous cell's value until its own read resolves", async () => {
		const second = Promise.withResolvers<SqliteCellValue>()

		grid.reportsActive = true
		outcome.next = {
			ok: true,
			database: database({
				reads: () => ({
					tiles: () => Promise.resolve([]),
					cell: (_base, row) => (row === 1 ? Promise.resolve({ type: "text", bytes: 5, value: "alice" }) : second.promise)
				})
			})
		}
		await renderViewer()

		expect(await screen.findByText("alice")).toBeTruthy()

		fireEvent.click(screen.getByRole("button", { name: "Full value" }))

		expect((await screen.findAllByText("alice")).length).toBe(2)

		// The grid reports the next cell only now (it would report the first again on each new callback).
		grid.reportsActive = false
		act(() => {
			grid.report?.(2, 1)
		})

		expect((await screen.findAllByText("users.email, row 2")).length).toBe(2)
		expect(screen.queryByText("alice")).toBeNull()
		expect(screen.getByRole("dialog").querySelector("pre")?.textContent).toBe("")

		second.resolve({ type: "text", bytes: 3, value: "bob" })

		expect((await screen.findAllByText("bob")).length).toBe(2)
	})

	it("builds a cell's full value only once Full value is opened", async () => {
		grid.reportsActive = true
		outcome.next = {
			ok: true,
			database: database({
				reads: () => ({
					tiles: () => Promise.resolve([]),
					cell: () => Promise.resolve({ type: "blob", bytes: 4096, value: new Uint8Array(4096) })
				})
			})
		}
		await renderViewer()

		expect(await screen.findByRole("button", { name: "Full value" })).toBeTruthy()
		expect(fullText.calls).toBe(0)

		fireEvent.click(screen.getByRole("button", { name: "Full value" }))

		expect(await screen.findByRole("dialog")).toBeTruthy()
		expect(fullText.calls).toBeGreaterThan(0)
	})

	it("shows the type and size of a selected value too large to load or empty, with no Full value", async () => {
		const values = new Map<number, SqliteCellValue>([
			[1, { type: "blob", bytes: 70 * 1024 * 1024, value: null }],
			[2, { type: "text", bytes: 2 * 1024 * 1024, value: null }],
			[3, { type: "blob", bytes: 0, value: null }],
			[4, { type: "null", bytes: 0, value: null }]
		])

		outcome.next = {
			ok: true,
			database: database({
				reads: () => ({
					tiles: () => Promise.resolve([]),
					cell: (_base, row) => Promise.resolve(values.get(row) ?? { type: "text", bytes: 0, value: "" })
				})
			})
		}
		await renderViewer()
		await screen.findByText("grid of users: 2")

		for (const [row, text] of [
			[1, `BLOB, ${formatBytes(70 * 1024 * 1024)}`],
			[2, `Text, ${formatBytes(2 * 1024 * 1024)}`],
			[3, `BLOB, ${formatBytes(0)}`],
			[4, "NULL"]
		] as const) {
			act(() => {
				grid.report?.(row, 1)
			})

			expect(await screen.findByText(text)).toBeTruthy()
			expect(screen.queryByRole("button", { name: "Full value" })).toBeNull()
		}
	})

	it("keeps the grid and says the check could not finish when it fails", async () => {
		const pending = Promise.withResolvers<SqliteCheck>()

		checks.results.push(pending.promise)
		outcome.next = { ok: true, database: database() }
		await renderViewer()
		await screen.findByText("Checking…")
		pending.reject(new Error("no such collation sequence: LOCALIZED"))

		expect(await screen.findByText("The check couldn't finish.")).toBeTruthy()
		expect(screen.getByText("grid of users: 2")).toBeTruthy()
	})

	it("cancels Go to row with Escape, back on its button, and marks a row number that is none invalid", async () => {
		outcome.next = { ok: true, database: database() }
		await renderViewer()

		fireEvent.click(await screen.findByRole("button", { name: "Go to row" }))

		const field = screen.getByRole("textbox", { name: "Row number" })

		fireEvent.change(field, { target: { value: "abc" } })
		fireEvent.click(screen.getByRole("button", { name: "Go" }))

		expect(field.getAttribute("aria-invalid")).toBe("true")
		expect(screen.getByRole("textbox", { name: "Row number" })).toBe(field)

		// fireEvent returns false when the event was default-prevented.
		expect(fireEvent.keyDown(field, { key: "Escape" })).toBe(false)
		expect(screen.queryByRole("textbox", { name: "Row number" })).toBeNull()
		expect(document.activeElement).toBe(screen.getByRole("button", { name: "Go to row" }))
	})

	it("gives the grid the keyboard after Go to row, within its window and in a new one", async () => {
		outcome.next = { ok: true, database: database({ count: () => Promise.resolve({ rows: 3_000_000, exact: true }) }) }
		await renderViewer()
		await screen.findByText(/grid of users/)

		const go = (row: number): void => {
			fireEvent.click(screen.getByRole("button", { name: "Go to row" }))
			fireEvent.change(screen.getByRole("textbox", { name: "Row number" }), { target: { value: String(row) } })
			fireEvent.click(screen.getByRole("button", { name: "Go" }))
		}

		go(500)

		expect(grid.wentTo).toEqual([{ row: 500, col: 0 }])
		expect(screen.queryByRole("textbox", { name: "Row number" })).toBeNull()
		expect(document.activeElement).toBe(screen.getByText(/grid of users/))

		go(SQLITE_WINDOW_ROWS + 500)

		const moved = screen.getByText(/grid of users/)

		expect(moved.dataset["base"]).toBe(String(SQLITE_WINDOW_ROWS + 499))
		expect(document.activeElement).toBe(moved)
	})

	it("returns to the Go to row button when no grid is shown yet", async () => {
		outcome.next = { ok: true, database: database({ count: () => new Promise(() => undefined) }) }
		await renderViewer()

		fireEvent.click(await screen.findByRole("button", { name: "Go to row" }))
		fireEvent.change(screen.getByRole("textbox", { name: "Row number" }), { target: { value: "5" } })
		fireEvent.click(screen.getByRole("button", { name: "Go" }))

		expect(document.activeElement).toBe(screen.getByRole("button", { name: "Go to row" }))
	})
})
