// @vitest-environment jsdom

import { webcrypto } from "node:crypto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { shortcutOf } from "@filen/office/react/sheet/keys"
import type { SheetGridHandle, SheetGridModel } from "@filen/office/react/sheet"
import { previewSheetSpelling } from "@/locales/en/previewSheet/spelling"
import { spellingExcerpt } from "@/features/spreadsheet/spelling/spelling.logic"
import { ribbonShape } from "@/features/spreadsheet/toolbar/ribbonRelay"
import { openGrid, sessionOf, workbook } from "@/tests/sheetMenusFixtures"
import { GridHarness } from "@/tests/sheetMenusHarness"

// Review ▸ Spelling (F7): the sheet's text checked from the active cell on with the documents' spellchecker, the
// dialog's Ignore, Change and Change all typing into the cells.

const { toasts, settings, added, gate } = vi.hoisted(() => ({
	toasts: [] as string[],
	added: [] as string[],
	// What the next dictionary check waits for (held), or fails with (failing).
	gate: { held: null as Promise<void> | null, failing: false },
	settings: {
		settled: true,
		spellCheck: true,
		proofingLanguage: null as string | null,
		ignoreUppercase: true,
		ignoreWordsWithNumbers: true,
		ignoreAddresses: true,
		flagRepeatedWords: true
	}
}))

vi.mock("sonner", () => ({
	toast: {
		info: (message: string) => toasts.push(message),
		error: (message: string) => toasts.push(message),
		success: (message: string) => toasts.push(message)
	}
}))
vi.mock("@/features/office/lib/officeSettings", () => ({ useOfficeSettings: () => settings }))
vi.mock("@/features/spellcheck/lib/spellcheck", () => {
	const words = new Set(["the", "cat", "sat", "on", "mat", "dog"])
	const verdicts = new Map<string, boolean>()

	return {
		defaultSpellingLanguage: () => "en-US",
		documentSpellingChecker: {
			dictionaryFor: (language: string) => (language.startsWith("en") ? "en" : undefined),
			known: (_dictionary: string, word: string) => verdicts.get(word),
			check: async (_dictionary: string, list: Iterable<string>) => {
				const held = gate.held

				gate.held = null

				if (held !== null) await held
				if (gate.failing) throw new Error("dictionary did not load")

				for (const word of list) verdicts.set(word, words.has(word.toLowerCase()))
			},
			suggest: (_dictionary: string, word: string) => Promise.resolve(word === "teh" ? ["the", "ten"] : []),
			addToDictionary: (word: string) => {
				added.push(word)
				words.add(word.toLowerCase())
				verdicts.set(word, true)

				return Promise.resolve()
			},
			subscribe: () => () => undefined
		}
	}
})
vi.mock("@/lib/log", () => ({ log: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

const { useSheetSpelling } = await import("@/features/spreadsheet/spelling/useSheetSpelling")

type SpellingKey = keyof typeof previewSheetSpelling

function label(key: SpellingKey): RegExp {
	const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

	return new RegExp(`^(${escape(previewSheetSpelling[key])}|${escape(key)})$`)
}

function show(model: SheetGridModel, goTo: (cell: { row: number; col: number }) => void = () => undefined) {
	const held: { start: (() => void) | undefined; shortcut: ((shortcut: "spelling") => boolean) | undefined } = {
		start: undefined,
		shortcut: undefined
	}
	const gridRef = { current: { goTo, focus: () => undefined, reveal: () => undefined } as unknown as SheetGridHandle }

	function Spelling({ grid }: { grid: Parameters<typeof useSheetSpelling>[0]["grid"] }) {
		const extension = useSheetSpelling({ grid, gridRef, canEdit: true })

		held.start = extension.ribbon?.spelling
		held.shortcut = extension.shortcut

		return <>{extension.dialogs}</>
	}

	render(<GridHarness model={model}>{grid => <Spelling grid={grid} />}</GridHarness>)

	return held
}

async function cellText(model: SheetGridModel, row: number, col: number): Promise<string | undefined> {
	const found = await sessionOf(model).query("spelling.cells", { sheet: 0, from: { row, col }, start: "at", limit: 1 })

	return found.cells[0] === row && found.cells[1] === col ? found.texts[0] : undefined
}

describe("the sheet's spelling check", () => {
	beforeEach(() => {
		toasts.length = 0
		added.length = 0
		gate.held = null
		gate.failing = false
		settings.spellCheck = true
		vi.stubGlobal("crypto", webcrypto)
	})

	it("is F7, as in Excel", () => {
		expect(shortcutOf({ code: "F7", key: "F7", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false }, false)).toBe(
			"spelling"
		)
	})

	it("is offered on the ribbon", async () => {
		const model = await openGrid(await workbook([{ name: "One", rows: [["cat"]] }]), "xlsx")
		const held = show(model)

		expect(held.start).toBeDefined()
		expect(ribbonShape({ spelling: () => undefined })).not.toBe(ribbonShape({}))
	})

	it("walks the misspelled words, changes one with a suggestion and ends with a notice", async () => {
		const model = await openGrid(await workbook([{ name: "One", rows: [["teh cat"], ["dgo"], ["the mat"]] }]), "xlsx")
		const visited: string[] = []
		const held = show(model, cell => visited.push(`${String(cell.row)},${String(cell.col)}`))

		act(() => {
			held.shortcut?.("spelling")
		})

		const field = await screen.findByLabelText(label("previewSheetSpellingChangeTo"))

		await waitFor(() => {
			expect((field as HTMLInputElement).value).toBe("the")
		})
		expect(screen.getByText("teh").tagName).toBe("MARK")
		expect(visited).toEqual(["0,0"])

		fireEvent.click(screen.getByRole("button", { name: label("previewSheetSpellingChange") }))
		await waitFor(() => {
			expect(screen.getByText("dgo").tagName).toBe("MARK")
		})
		expect(await cellText(model, 0, 0)).toBe("the cat")

		fireEvent.click(screen.getByRole("button", { name: label("previewSheetSpellingIgnoreOnce") }))
		await waitFor(() => {
			expect(toasts).toEqual([expect.stringMatching(/^(The spelling check is complete\.|previewSheetSpellingDone)$/)])
		})
		expect(screen.queryByLabelText(label("previewSheetSpellingChangeTo"))).toBeNull()
		expect(await cellText(model, 1, 0)).toBe("dgo")
	})

	it("changes every later occurrence with Change all, and remembers Add to dictionary", async () => {
		const model = await openGrid(await workbook([{ name: "One", rows: [["teh"], ["Zorp"], ["teh"]] }]), "xlsx")
		const held = show(model)

		act(() => {
			held.start?.()
		})

		const field = await screen.findByLabelText(label("previewSheetSpellingChangeTo"))

		// The step is ready once its suggestions have filled the field; Change all is ignored while it loads.
		await waitFor(
			() => {
				expect((field as HTMLInputElement).value).toBe("the")
			},
			{ timeout: 5000 }
		)
		fireEvent.change(field, { target: { value: "ten" } })
		fireEvent.click(screen.getByRole("button", { name: label("previewSheetSpellingChangeAll") }))
		// Change all rewrites the cells and re-runs the check; under a full-suite load this overruns the 1 s default.
		await waitFor(
			() => {
				expect(screen.getByText("Zorp").tagName).toBe("MARK")
			},
			{ timeout: 5000 }
		)
		fireEvent.click(screen.getByRole("button", { name: label("previewSheetSpellingAdd") }))
		await waitFor(
			() => {
				expect(toasts).toHaveLength(1)
			},
			{ timeout: 5000 }
		)
		expect(added).toEqual(["Zorp"])
		expect(await cellText(model, 0, 0)).toBe("ten")
		expect(await cellText(model, 2, 0)).toBe("ten")
	}, 20_000)

	it("deletes a repeated word", async () => {
		const model = await openGrid(await workbook([{ name: "One", rows: [["the cat sat sat"]] }]), "xlsx")
		const held = show(model)

		act(() => {
			held.start?.()
		})
		fireEvent.click(await screen.findByRole("button", { name: label("previewSheetSpellingDelete") }))
		await waitFor(() => {
			expect(toasts).toHaveLength(1)
		})
		expect(await cellText(model, 0, 0)).toBe("the cat sat")
	})

	it("deletes nothing on Enter in an empty Change to field", async () => {
		const model = await openGrid(await workbook([{ name: "One", rows: [["teh cat"]] }]), "xlsx")
		const held = show(model)

		act(() => {
			held.start?.()
		})

		const field = await screen.findByLabelText(label("previewSheetSpellingChangeTo"))

		await waitFor(() => {
			expect((field as HTMLInputElement).value).toBe("the")
		})
		fireEvent.change(field, { target: { value: "" } })
		fireEvent.keyDown(field, { key: "Enter" })
		await new Promise(resolve => setTimeout(resolve, 20))
		expect(screen.getByText("teh").tagName).toBe("MARK")
		expect(await cellText(model, 0, 0)).toBe("teh cat")
	})

	it("ends a step under way when closed: no selection move, no notice, and a new check is left alone", async () => {
		const model = await openGrid(await workbook([{ name: "One", rows: [["blorft"]] }]), "xlsx")
		const visited: string[] = []
		const held = show(model, cell => visited.push(`${String(cell.row)},${String(cell.col)}`))
		let release = (): void => undefined

		gate.held = new Promise(resolve => {
			release = resolve
		})
		act(() => {
			held.start?.()
		})
		fireEvent.click(await screen.findByRole("button", { name: label("previewSheetSpellingClose") }))
		await waitFor(() => {
			expect(screen.queryByRole("dialog")).toBeNull()
		})
		// The new check's dictionary waits; the old check's step resolves meanwhile.
		gate.held = new Promise(() => undefined)
		act(() => {
			held.start?.()
		})
		await screen.findByRole("dialog")
		act(() => {
			release()
		})
		await new Promise(resolve => setTimeout(resolve, 20))
		expect(toasts).toEqual([])
		expect(visited).toEqual([])
		expect(screen.getByRole("dialog")).toBeDefined()
	})

	it("says the check failed when the dictionary does not load", async () => {
		gate.failing = true

		const model = await openGrid(await workbook([{ name: "One", rows: [["zyzzq"]] }]), "xlsx")
		const held = show(model)

		act(() => {
			held.start?.()
		})
		await waitFor(() => {
			expect(toasts).toEqual([expect.stringMatching(/^(The spelling check stopped\..*|previewSheetSpellingFailed)$/)])
		})
		expect(screen.queryByRole("dialog")).toBeNull()
	})

	it("says so when spelling is turned off, and opens nothing", async () => {
		settings.spellCheck = false

		const model = await openGrid(await workbook([{ name: "One", rows: [["teh"]] }]), "xlsx")
		const held = show(model)

		act(() => {
			held.start?.()
		})
		await waitFor(() => {
			expect(toasts).toEqual([expect.stringMatching(/^(Spelling is turned off\..*|previewSheetSpellingOff)$/)])
		})
		expect(screen.queryByRole("dialog")).toBeNull()
	})
})

describe("the spelling excerpt", () => {
	it("shows the whole of a short text", () => {
		expect(spellingExcerpt("the teh cat", 4, 7)).toEqual({ before: "the ", word: "teh", after: " cat" })
	})

	it("cuts a long text at spaces around the word", () => {
		const text = `${"word ".repeat(30)}teh${" more".repeat(30)}`
		const from = text.indexOf("teh")
		const excerpt = spellingExcerpt(text, from, from + 3, 20)

		expect(excerpt.word).toBe("teh")
		expect(excerpt.before.startsWith("…word")).toBe(true)
		expect(excerpt.after.endsWith("more…")).toBe(true)
		expect(excerpt.before.length).toBeLessThanOrEqual(21)
	})
})
