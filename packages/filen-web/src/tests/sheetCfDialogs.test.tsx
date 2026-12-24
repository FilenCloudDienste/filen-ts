// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import {
	CF_NO_FORMAT,
	type SheetCfFormat,
	type SheetCfRuleChange,
	type SheetCfRuleEntry,
	type SheetCfRuleSpec,
	type SheetRange,
	type SheetRefusal
} from "@filen/office/core/sheet"
import { i18n } from "@/lib/i18n"
import { preview } from "@/locales/en/preview"
import { CfManageDialog, CfQuickDialog, CfRuleDialog, FormatSample, type CfManageDialogProps } from "@/features/spreadsheet/data/cfDialogs"
import {
	CF_STYLES,
	cfEditorTypes,
	describeRule,
	iconPreset,
	moveRow,
	quickDraft,
	quickRule,
	quickStart,
	ruleComplete,
	scalePreset
} from "@/features/spreadsheet/data/cf.logic"
import { ribbonShape } from "@/features/spreadsheet/toolbar/ribbonRelay"

// The conditional formatting dialogs: the rules a quick item makes, the presets, the rule editor's checks, the rules
// manager's order, ranges and deletions as sent to the session, a refusal shown in the dialog, and a closing dialog
// that keeps its form but acts no more.

const LIST_HEIGHT = 400
const ROW_HEIGHT = 50

// The DOM here lays nothing out: the rules manager's list and rows get a size, or its window holds no row.
function heightOf(element: Element): number {
	const role = element.getAttribute("role")

	return role === "listbox" ? LIST_HEIGHT : role === "option" ? ROW_HEIGHT : 0
}

beforeEach(() => {
	for (const property of ["offsetHeight", "clientHeight"] as const)
		vi.spyOn(HTMLElement.prototype, property, "get").mockImplementation(function (this: HTMLElement) {
			return heightOf(this)
		})
})

afterEach(() => {
	cleanup()
})

// An exit animation that never ends holds a closing dialog on screen until the test finishes.
function holdExitAnimations(): void {
	const never = new Promise<never>(() => undefined)

	Object.defineProperty(Element.prototype, "getAnimations", {
		configurable: true,
		value: () => [{ finished: never, pending: false, playState: "running" }]
	})
	onTestFinished(() => {
		Reflect.deleteProperty(Element.prototype, "getAnimations")
	})
}

async function clickOk(dialog: HTMLElement): Promise<void> {
	await act(async () => {
		fireEvent.click(within(dialog).getByRole("button", { name: preview.previewSheetCfOk }))
		await Promise.resolve()
	})
}

async function pickCustom(): Promise<void> {
	await act(async () => {
		fireEvent.click(screen.getByRole("combobox", { name: preview.previewSheetCfWith }))
		await Promise.resolve()
	})

	const option = await screen.findByRole("option", { name: preview.previewSheetCfStyleCustom })

	await act(async () => {
		fireEvent.pointerDown(option)
		fireEvent.click(option)
		await Promise.resolve()
	})
}

const RED = CF_STYLES[0]?.format ?? CF_NO_FORMAT

describe("conditional formatting presets and quick rules", () => {
	it("makes Excel's rules from the menu's items", () => {
		expect(quickRule("greaterThan", { ...quickStart("greaterThan"), value1: "5" }, RED)).toEqual({
			kind: "cellIs",
			operator: "greaterThan",
			value1: "5",
			value2: "",
			format: RED
		})
		expect(quickRule("between", { ...quickStart("between"), value1: "1" }, RED)).toBeNull()
		expect(quickRule("topPercent", quickStart("topPercent"), RED)).toMatchObject({
			kind: "top10",
			percent: true,
			bottom: false,
			rank: 10
		})
		expect(quickRule("below", quickStart("below"), RED)).toMatchObject({ kind: "average", above: false })
		expect(scalePreset([0x63be7b, 0xffeb84, 0xf8696b])).toEqual({
			kind: "colorScale",
			points: [
				{ threshold: { kind: "min", value: "", gte: true }, color: 0xf8696b },
				{ threshold: { kind: "percentile", value: "50", gte: true }, color: 0xffeb84 },
				{ threshold: { kind: "max", value: "", gte: true }, color: 0x63be7b }
			]
		})
		expect(iconPreset("4Rating")).toMatchObject({ thresholds: [{ value: "25" }, { value: "50" }, { value: "75" }] })
		expect(ruleComplete({ kind: "expression", formula: " ", format: RED })).toBe(false)
		expect(moveRow([1, 2, 3], 2, -1)).toEqual([1, 3, 2])
		// Past a hidden row, which keeps its place.
		expect(moveRow([1, 2, 3, 4], 0, 1, row => row !== 2)).toEqual([3, 2, 1, 4])
		expect(moveRow([1, 2, 3], 0, 1, row => row === 1)).toEqual([1, 2, 3])
		expect(describeRule({ type: "dataBar", rule: null }).key).toBe("previewSheetCfTypeDataBar")
		expect(describeRule({ type: null, rule: null }).key).toBe("previewSheetCfDescOther")
	})

	it("drafts the chosen item's rule with what is typed so far, which a rule waits for", () => {
		expect(quickDraft("text", quickStart("text"), RED)).toEqual({ kind: "text", operator: "containsText", text: "", format: RED })
		expect(quickDraft("greaterThan", quickStart("greaterThan"), RED)).toMatchObject({ kind: "cellIs", operator: "greaterThan" })
		expect(quickDraft("between", { ...quickStart("between"), value1: "1" }, RED)).toMatchObject({
			operator: "between",
			value1: "1",
			value2: ""
		})

		for (const rank of ["", "0", "1.5", "ten"]) {
			expect(quickDraft("bottom", { ...quickStart("bottom"), rank }, RED)).toMatchObject({ kind: "top10", bottom: true, rank: 10 })
			expect(quickRule("bottom", { ...quickStart("bottom"), rank }, RED)).toBeNull()
		}

		expect(quickRule("greaterThan", { ...quickStart("greaterThan"), value1: " " }, RED)).toBeNull()
		expect(quickRule("text", quickStart("text"), RED)).toBeNull()
	})

	it("describes an average rule with its deviations and whether it takes the average in", () => {
		const text = (above: boolean, equal: boolean, stdDev: number): string => {
			const { key, values } = describeRule({ type: null, rule: { kind: "average", above, equal, stdDev, format: RED } })

			return i18n.t(key, { ns: "preview", ...values })
		}

		expect(text(true, false, 0)).toBe("Above average")
		expect(text(false, false, 0)).toBe("Below average")
		expect(text(true, true, 0)).toBe("Equal to or above average")
		expect(text(false, true, 0)).toBe("Equal to or below average")
		expect(text(true, false, 2)).toBe("Above average, standard deviations: 2")
		expect(text(false, false, 1)).toBe("Below average, standard deviations: 1")
		expect(text(true, true, 3)).toBe("Equal to or above average, standard deviations: 3")
		expect(text(false, true, 1)).toBe("Equal to or below average, standard deviations: 1")
	})

	it("draws a format's sample as the grid draws a cell without a font colour", () => {
		const style = (format: Partial<SheetCfFormat>): CSSStyleDeclaration => {
			const { container, unmount } = render(<FormatSample format={{ ...CF_NO_FORMAT, ...format }} />)
			const { style: drawn } = container.firstElementChild as HTMLElement

			unmount()

			return drawn
		}

		expect(style({ fill: 0xffc7ce }).color).toBe("#000000")
		expect(style({ fill: 0 }).color).toBe("#000000")
		expect(style({ fill: 0xffc7ce, color: 0x9c0006 }).color).toBe("#9c0006")
		expect(style({ color: 0 }).color).toBe("")
		expect(style({ color: 0x9c0006 }).color).toBe("#9c0006")
		expect(style({ border: 0 }).borderColor).toBe("var(--foreground)")
		expect(style({ border: 0, fill: 0xffc7ce }).borderColor).toBe("#000000")
		expect(style({ border: 0xc00000 }).borderColor).toBe("#c00000")
		expect(style({}).borderColor).toBe("transparent")
	})

	it("offers the menu on the ribbon only while it can run", () => {
		expect(ribbonShape({})).not.toBe(ribbonShape({ conditionalFormat: () => undefined }))
	})

	it("sends a quick rule, and shows why the session refused it", async () => {
		const onApply = vi
			.fn<(rule: SheetCfRuleSpec) => Promise<SheetRefusal | null>>()
			.mockResolvedValueOnce({ reason: "formula" })
			.mockResolvedValueOnce(null)
		const onClose = vi.fn()

		render(
			<CfQuickDialog
				quick="greaterThan"
				kind="xlsx"
				onClose={onClose}
				onApply={onApply}
				onCustom={() => undefined}
			/>
		)

		fireEvent.change(screen.getByLabelText(preview.previewSheetCfValue), { target: { value: "=SUM(" } })
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: preview.previewSheetCfOk }))
			await Promise.resolve()
		})

		expect(screen.getByText(preview.previewSheetCfInvalidValue)).toBeTruthy()
		expect(onClose).not.toHaveBeenCalled()

		fireEvent.change(screen.getByLabelText(preview.previewSheetCfValue), { target: { value: "7" } })
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: preview.previewSheetCfOk }))
			await Promise.resolve()
		})

		expect(onApply).toHaveBeenLastCalledWith({ kind: "cellIs", operator: "greaterThan", value1: "7", value2: "", format: RED })
		expect(onClose).toHaveBeenCalled()
	})

	it("opens the rule editor from the item's own rule when Custom format is picked before a value", async () => {
		const onCustom = vi.fn<(rule: SheetCfRuleSpec) => void>()
		const onClose = vi.fn()
		const dialog = (quick: "text" | null) => (
			<CfQuickDialog
				quick={quick}
				kind="xlsx"
				onClose={onClose}
				onApply={() => Promise.resolve(null)}
				onCustom={onCustom}
			/>
		)

		holdExitAnimations()

		const { rerender } = render(dialog("text"))

		await pickCustom()

		expect(onCustom).toHaveBeenCalledExactlyOnceWith({ kind: "text", operator: "containsText", text: "", format: RED })
		expect(onClose).toHaveBeenCalledOnce()

		// Picked again while the dialog closes: nothing more.
		rerender(dialog(null))
		await pickCustom()

		expect(onCustom).toHaveBeenCalledOnce()
	})

	it("names every threshold list of a rule", () => {
		render(
			<CfRuleDialog
				editing={{ rule: iconPreset("3Arrows"), isNew: true }}
				kind="xlsx"
				theme={[]}
				onClose={() => undefined}
				onApply={() => Promise.resolve(null)}
			/>
		)

		expect(screen.getAllByRole("combobox", { name: preview.previewSheetCfOperator })).toHaveLength(2)
		expect(screen.getAllByRole("combobox", { name: preview.previewSheetCfValueType })).toHaveLength(2)
		// A name for assistive technology only: the row's legend is what is seen.
		expect(screen.queryByText(preview.previewSheetCfValueType)).toBeNull()
	})

	it("edits a formula rule and its format in the rule editor", async () => {
		const onApply = vi.fn<(rule: SheetCfRuleSpec) => Promise<SheetRefusal | null>>().mockResolvedValue(null)

		render(
			<CfRuleDialog
				editing={{ rule: { kind: "expression", formula: "", format: CF_NO_FORMAT }, isNew: true }}
				kind="xlsx"
				theme={[]}
				onClose={() => undefined}
				onApply={onApply}
			/>
		)

		const ok = screen.getByRole("button", { name: preview.previewSheetCfOk })

		expect((ok as HTMLButtonElement).disabled).toBe(true)
		fireEvent.change(screen.getByLabelText(preview.previewSheetCfFormula), { target: { value: "=A1>2" } })
		fireEvent.click(screen.getByRole("switch", { name: preview.previewSheetCfBold }))
		await act(async () => {
			fireEvent.click(ok)
			await Promise.resolve()
		})

		expect(onApply).toHaveBeenCalledWith({ kind: "expression", formula: "=A1>2", format: { ...CF_NO_FORMAT, bold: true } })
	})
})

describe("an OpenDocument spreadsheet's dialogs", () => {
	it("offer no standard deviation, reversed icons or icon threshold above its value", () => {
		const { unmount } = render(
			<CfRuleDialog
				editing={{ rule: { kind: "average", above: true, equal: false, stdDev: 0, format: RED }, isNew: true }}
				kind="ods"
				theme={[]}
				onClose={() => undefined}
				onApply={() => Promise.resolve(null)}
			/>
		)

		expect(screen.queryByText(preview.previewSheetCfStdDev)).toBeNull()
		unmount()

		render(
			<CfRuleDialog
				editing={{ rule: iconPreset("3Arrows"), isNew: true }}
				kind="ods"
				theme={[]}
				onClose={() => undefined}
				onApply={() => Promise.resolve(null)}
			/>
		)

		expect(screen.queryByRole("switch", { name: preview.previewSheetCfReverse })).toBeNull()
		expect(screen.queryAllByText(preview.previewSheetCfAtLeast)).toHaveLength(0)
		expect(screen.getByRole("switch", { name: preview.previewSheetCfShowOnly })).toBeTruthy()
	})

	it("offer no Stop If True in the rules manager", () => {
		render(
			<CfManageDialog
				rules={[
					{
						id: 0,
						ranges: [{ startRow: 0, startCol: 0, endRow: 4, endCol: 0 }],
						stopIfTrue: false,
						rule: { kind: "cellIs", operator: "greaterThan", value1: "5", value2: "", format: RED },
						type: "cellIs",
						format: RED
					}
				]}
				selection={[{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 }]}
				kind="ods"
				theme={[]}
				onClose={() => undefined}
				onApply={() => Promise.resolve(null)}
			/>
		)

		expect(screen.getAllByLabelText(preview.previewSheetCfColumnAppliesTo)).toHaveLength(1)
		expect(screen.queryByRole("switch", { name: preview.previewSheetCfColumnStop })).toBeNull()
	})

	it("offer no blanks rule", () => {
		expect(cfEditorTypes("ods").some(entry => entry.value === "blanks")).toBe(false)
		expect(cfEditorTypes("xlsx").some(entry => entry.value === "blanks")).toBe(true)
	})
})

describe("the rules manager", () => {
	const rules: SheetCfRuleEntry[] = [
		{
			id: 0,
			ranges: [{ startRow: 0, startCol: 0, endRow: 4, endCol: 0 }],
			stopIfTrue: false,
			rule: { kind: "cellIs", operator: "greaterThan", value1: "5", value2: "", format: RED },
			type: "cellIs",
			format: RED
		},
		{
			id: 3,
			ranges: [{ startRow: 0, startCol: 2, endRow: 0, endCol: 2 }],
			stopIfTrue: false,
			rule: null,
			type: "dataBar",
			format: null
		}
	]

	it("sends the rules in their new order, with their ranges as typed and deleted ones left out", async () => {
		const onApply = vi.fn<(changes: readonly SheetCfRuleChange[]) => Promise<SheetRefusal | null>>().mockResolvedValue(null)
		const onClose = vi.fn()

		render(
			<CfManageDialog
				rules={rules}
				selection={[{ startRow: 0, startCol: 0, endRow: 0, endCol: 2 }]}
				kind="xlsx"
				theme={[]}
				onClose={onClose}
				onApply={onApply}
			/>
		)

		const [first] = screen.getAllByLabelText<HTMLInputElement>(preview.previewSheetCfColumnAppliesTo)

		if (first === undefined) throw new Error("row")

		expect(first.value).toBe("=$A$1:$A$5")
		fireEvent.change(first, { target: { value: "A1:A10" } })
		fireEvent.click(screen.getByLabelText(preview.previewSheetCfMoveDown))
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: preview.previewSheetCfOk }))
			await Promise.resolve()
		})

		expect(onApply).toHaveBeenCalledWith([
			{ id: 3, ranges: [{ startRow: 0, startCol: 2, endRow: 0, endCol: 2 }], stopIfTrue: false, rule: null },
			{ id: 0, ranges: [{ startRow: 0, startCol: 0, endRow: 9, endCol: 0 }], stopIfTrue: false, rule: null }
		])
		expect(onClose).toHaveBeenCalled()
	})

	it("leaves a rule as written when Edit Rule is confirmed without a change, and sends one changed there", async () => {
		const onApply = vi.fn<(changes: readonly SheetCfRuleChange[]) => Promise<SheetRefusal | null>>().mockResolvedValue(null)

		render(
			<CfManageDialog
				rules={rules}
				selection={[{ startRow: 0, startCol: 0, endRow: 0, endCol: 2 }]}
				kind="xlsx"
				theme={[]}
				onClose={() => undefined}
				onApply={onApply}
			/>
		)

		const confirm = async (): Promise<void> => {
			const button = screen.getAllByRole("button", { name: preview.previewSheetCfOk }).at(-1)

			if (button === undefined) throw new Error("no OK button")

			await act(async () => {
				fireEvent.click(button)
				await Promise.resolve()
			})
		}

		fireEvent.click(screen.getByRole("button", { name: preview.previewSheetCfEditRule }))
		await confirm()
		await confirm()

		expect(onApply).toHaveBeenLastCalledWith([
			{ id: 0, ranges: [{ startRow: 0, startCol: 0, endRow: 4, endCol: 0 }], stopIfTrue: false, rule: null },
			{ id: 3, ranges: [{ startRow: 0, startCol: 2, endRow: 0, endCol: 2 }], stopIfTrue: false, rule: null }
		])

		fireEvent.click(screen.getByRole("button", { name: preview.previewSheetCfEditRule }))
		fireEvent.change(screen.getByLabelText(preview.previewSheetCfValue), { target: { value: "6" } })
		await confirm()
		await confirm()

		expect(onApply.mock.lastCall?.[0][0]?.rule).toEqual({
			kind: "cellIs",
			operator: "greaterThan",
			value1: "6",
			value2: "",
			format: RED
		})
	})

	it("deletes the chosen rule and refuses ranges that do not read", async () => {
		const onApply = vi.fn<(changes: readonly SheetCfRuleChange[]) => Promise<SheetRefusal | null>>().mockResolvedValue(null)

		render(
			<CfManageDialog
				rules={rules}
				selection={[{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 }]}
				kind="xlsx"
				theme={[]}
				onClose={() => undefined}
				onApply={onApply}
			/>
		)

		fireEvent.change(screen.getByLabelText(preview.previewSheetCfColumnAppliesTo), { target: { value: "nowhere!" } })
		expect(screen.getByText(preview.previewSheetCfInvalidRange)).toBeTruthy()
		expect(screen.getByRole<HTMLButtonElement>("button", { name: preview.previewSheetCfOk }).disabled).toBe(true)

		fireEvent.click(screen.getByRole("button", { name: preview.previewSheetCfDeleteRule }))
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: preview.previewSheetCfOk }))
			await Promise.resolve()
		})

		expect(onApply).toHaveBeenCalledWith([
			{ id: 3, ranges: [{ startRow: 0, startCol: 2, endRow: 0, endCol: 2 }], stopIfTrue: false, rule: null }
		])
	})

	it("acts only on the rules the current selection shows", async () => {
		const onApply = vi.fn<(changes: readonly SheetCfRuleChange[]) => Promise<SheetRefusal | null>>().mockResolvedValue(null)

		render(
			<CfManageDialog
				rules={rules}
				selection={[{ startRow: 0, startCol: 2, endRow: 0, endCol: 2 }]}
				kind="xlsx"
				theme={[]}
				onClose={() => undefined}
				onApply={onApply}
			/>
		)

		// Only the rule over C1 is listed: it is the chosen one, and it cannot move past the hidden rule.
		expect(screen.getAllByLabelText(preview.previewSheetCfColumnAppliesTo)).toHaveLength(1)
		expect(screen.getByRole("option").getAttribute("aria-selected")).toBe("true")
		expect(screen.getByLabelText<HTMLButtonElement>(preview.previewSheetCfMoveUp).disabled).toBe(true)
		expect(screen.getByLabelText<HTMLButtonElement>(preview.previewSheetCfMoveDown).disabled).toBe(true)

		fireEvent.click(screen.getByRole("button", { name: preview.previewSheetCfDeleteRule }))
		expect(screen.getByRole<HTMLButtonElement>("button", { name: preview.previewSheetCfDeleteRule }).disabled).toBe(true)
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: preview.previewSheetCfOk }))
			await Promise.resolve()
		})

		expect(onApply).toHaveBeenCalledWith([
			{ id: 0, ranges: [{ startRow: 0, startCol: 0, endRow: 4, endCol: 0 }], stopIfTrue: false, rule: null }
		])
	})

	const at = (cell: number): SheetRange => ({ startRow: cell, startCol: 0, endRow: cell, endCol: 0 })
	const cellRule = (id: number, range: SheetRange): SheetCfRuleEntry => ({
		id,
		ranges: [range],
		stopIfTrue: false,
		rule: { kind: "cellIs", operator: "greaterThan", value1: String(id), value2: "", format: RED },
		type: "cellIs",
		format: RED
	})
	const inputs = (): HTMLInputElement[] => screen.getAllByLabelText<HTMLInputElement>(preview.previewSheetCfColumnAppliesTo)

	function manage(props: Partial<CfManageDialogProps>) {
		return (
			<CfManageDialog
				rules={rules}
				selection={[at(4)]}
				kind="xlsx"
				theme={[]}
				onClose={() => undefined}
				onApply={() => Promise.resolve(null)}
				{...props}
			/>
		)
	}

	async function showFor(choice: string): Promise<void> {
		await act(async () => {
			fireEvent.click(screen.getByRole("combobox", { name: preview.previewSheetCfShowFor }))
			await Promise.resolve()
		})

		const option = await screen.findByRole("option", { name: choice })

		await act(async () => {
			fireEvent.pointerDown(option)
			fireEvent.click(option)
			await Promise.resolve()
		})
	}

	it("keeps a rule listed while its ranges are typed past cells outside the selection", async () => {
		const onApply = vi.fn<(changes: readonly SheetCfRuleChange[]) => Promise<SheetRefusal | null>>().mockResolvedValue(null)

		render(manage({ rules: [cellRule(0, { startRow: 0, startCol: 0, endRow: 9, endCol: 0 })], onApply }))

		const [input] = inputs()

		if (input === undefined) throw new Error("row")

		input.focus()
		fireEvent.change(input, { target: { value: "=$A$1:$A$1" } })
		expect(input.isConnected).toBe(true)
		expect(document.activeElement).toBe(input)
		fireEvent.change(input, { target: { value: "=$A$1:$A$20" } })
		await clickOk(screen.getByRole("dialog"))

		expect(onApply).toHaveBeenCalledWith([
			{ id: 0, ranges: [{ startRow: 0, startCol: 0, endRow: 19, endCol: 0 }], stopIfTrue: false, rule: null }
		])
	})

	it("lists rules by the ranges they had when the scope was chosen, one that does not read among them", async () => {
		render(manage({ rules: [cellRule(0, at(0)), cellRule(1, at(4)), cellRule(2, at(8))] }))
		expect(inputs().map(input => input.value)).toEqual(["=$A$5"])

		await showFor(preview.previewSheetCfShowSheet)

		const [first, , third] = inputs()

		if (first === undefined || third === undefined) throw new Error("rows")

		fireEvent.change(first, { target: { value: "nowhere!" } })
		fireEvent.change(third, { target: { value: "A5:A9" } })
		await showFor(preview.previewSheetCfShowSelection)
		expect(inputs().map(input => input.value)).toEqual(["nowhere!", "=$A$5", "A5:A9"])

		// Corrected step by step, it stays though the selection misses it.
		const [unread] = inputs()

		if (unread === undefined) throw new Error("row")

		fireEvent.change(unread, { target: { value: "A1" } })
		expect(unread.isConnected).toBe(true)
	})

	it("mounts only the rules in view, keeps the one being typed in, and sends them all", async () => {
		const count = 2000
		const onApply = vi.fn<(changes: readonly SheetCfRuleChange[]) => Promise<SheetRefusal | null>>().mockResolvedValue(null)

		render(
			manage({
				rules: Array.from({ length: count }, (_, id) => cellRule(id, at(id))),
				selection: [{ startRow: 0, startCol: 0, endRow: count, endCol: 0 }],
				onApply
			})
		)

		const list = screen.getByRole("listbox")
		const mounted = (): number[] => screen.getAllByRole("option").map(row => Number(row.getAttribute("aria-posinset")))
		const scrollTo = (top: number): void => {
			act(() => {
				list.scrollTop = top
				fireEvent.scroll(list)
			})
		}

		expect(mounted().length).toBeLessThan(40)
		expect(screen.getAllByRole("option")[0]?.getAttribute("aria-setsize")).toBe(String(count))

		const [input] = inputs()

		if (input === undefined) throw new Error("row")

		act(() => {
			input.focus()
		})
		fireEvent.change(input, { target: { value: "nowhere!" } })
		scrollTo(1000 * ROW_HEIGHT)

		expect(document.activeElement).toBe(input)
		expect(mounted()[0]).toBe(1)
		expect(mounted()[1]).toBeGreaterThan(900)
		expect(mounted().length).toBeLessThan(40)

		// The range that does not read is out of view: its message leads back to it.
		fireEvent.click(screen.getByRole("button", { name: preview.previewSheetCfInvalidRange }))
		await waitFor(() => {
			expect(list.scrollTop).toBe(0)
		})
		fireEvent.change(input, { target: { value: "B1" } })
		await clickOk(screen.getByRole("dialog"))

		const sent = onApply.mock.lastCall?.[0]

		expect(sent?.map(change => change.id)).toEqual(Array.from({ length: count }, (_, id) => id))
		expect(sent?.[0]?.ranges).toEqual([{ startRow: 0, startCol: 1, endRow: 0, endCol: 1 }])
	})

	it("scrolls the chosen rule into view after it moved, was added or took a deleted one's place", async () => {
		render(
			manage({
				rules: Array.from({ length: 100 }, (_, id) => cellRule(id, at(id))),
				selection: [{ startRow: 0, startCol: 0, endRow: 100, endCol: 0 }]
			})
		)

		const list = screen.getByRole("listbox")
		const away = (): void => {
			act(() => {
				list.scrollTop = 50 * ROW_HEIGHT
				fireEvent.scroll(list)
			})
		}
		const backAtTop = async (): Promise<void> => {
			await waitFor(() => {
				expect(list.scrollTop).toBeLessThan(2 * ROW_HEIGHT)
			})
		}

		away()
		fireEvent.click(screen.getByLabelText(preview.previewSheetCfMoveDown))
		await backAtTop()

		away()
		fireEvent.click(screen.getByRole("button", { name: preview.previewSheetCfDeleteRule }))
		await backAtTop()

		away()
		fireEvent.click(screen.getByRole("button", { name: preview.previewSheetCfNewRule }))

		const editor = await screen.findByRole("dialog", { name: preview.previewSheetCfNewRuleTitle })

		fireEvent.change(within(editor).getByLabelText(preview.previewSheetCfMinimum), { target: { value: "1" } })
		fireEvent.change(within(editor).getByLabelText(preview.previewSheetCfMaximum), { target: { value: "2" } })
		await clickOk(editor)
		await backAtTop()
	})

	it("starts at its first rule, the chosen one, when the scope changes", async () => {
		render(
			manage({
				rules: Array.from({ length: 100 }, (_, id) => cellRule(id, at(id))),
				selection: [{ startRow: 0, startCol: 0, endRow: 59, endCol: 0 }]
			})
		)
		await showFor(preview.previewSheetCfShowSheet)

		const list = screen.getByRole("listbox")

		act(() => {
			list.scrollTop = 50 * ROW_HEIGHT
			fireEvent.scroll(list)
		})
		expect(screen.queryByRole("option", { selected: true })).toBeNull()

		await showFor(preview.previewSheetCfShowSelection)
		expect(screen.getByRole("listbox").scrollTop).toBe(0)
		expect(screen.getByRole("option", { selected: true }).getAttribute("aria-posinset")).toBe("1")
	})

	it("keeps the chosen rule when the scope in use is picked again", async () => {
		render(manage({ rules: [cellRule(0, at(0)), cellRule(1, at(4))], selection: [{ startRow: 0, startCol: 0, endRow: 9, endCol: 0 }] }))

		const [, second] = screen.getAllByRole("option")

		if (second === undefined) throw new Error("row")

		fireEvent.click(second)
		await showFor(preview.previewSheetCfShowSelection)
		expect(screen.getByRole("option", { selected: true }).getAttribute("aria-posinset")).toBe("2")
	})

	it("picks a rule by key without scrolling the list, and leaves the keys of the row's controls to them", () => {
		render(manage({ rules: [cellRule(0, at(0)), cellRule(1, at(4))], selection: [{ startRow: 0, startCol: 0, endRow: 9, endCol: 0 }] }))

		const selected = (): string | null => screen.getByRole("option", { selected: true }).getAttribute("aria-posinset")
		const [first, second] = screen.getAllByRole("option")

		if (first === undefined || second === undefined) throw new Error("rows")

		// fireEvent returns false when the default action is prevented.
		expect(fireEvent.keyDown(second, { key: " " })).toBe(false)
		expect(selected()).toBe("2")
		expect(fireEvent.keyDown(first, { key: "Enter" })).toBe(false)
		expect(selected()).toBe("1")
		expect(fireEvent.keyDown(first, { key: "PageDown" })).toBe(true)
		expect(fireEvent.keyDown(within(second).getByRole("textbox"), { key: " " })).toBe(true)

		const stop = within(second).getByRole("switch")

		fireEvent.keyDown(stop, { key: "Enter" })
		expect(stop.getAttribute("aria-checked")).toBe("true")
	})
})

describe("a closing dialog", () => {
	it("keeps the quick form, which applies its rule once", async () => {
		const onApply = vi.fn<(rule: SheetCfRuleSpec) => Promise<SheetRefusal | null>>().mockResolvedValue(null)
		const dialog = (quick: "duplicates" | null) => (
			<CfQuickDialog
				quick={quick}
				kind="xlsx"
				onClose={() => undefined}
				onApply={onApply}
				onCustom={() => undefined}
			/>
		)

		holdExitAnimations()

		const { rerender } = render(dialog("duplicates"))

		await clickOk(screen.getByRole("dialog"))
		rerender(dialog(null))
		expect(screen.getByText(preview.previewSheetCfPromptDuplicates)).toBeTruthy()
		await clickOk(screen.getByRole("dialog"))

		expect(onApply).toHaveBeenCalledOnce()
	})

	it("starts the rule editor afresh when it opens again before it is gone", () => {
		const editing = { rule: { kind: "expression", formula: "", format: CF_NO_FORMAT }, isNew: true } as const
		const dialog = (open: boolean) => (
			<CfRuleDialog
				editing={open ? editing : null}
				kind="xlsx"
				theme={[]}
				onClose={() => undefined}
				onApply={() => Promise.resolve(null)}
			/>
		)
		const formula = (): HTMLInputElement => screen.getByLabelText<HTMLInputElement>(preview.previewSheetCfFormula)

		holdExitAnimations()

		const { rerender } = render(dialog(true))

		fireEvent.change(formula(), { target: { value: "=A1>2" } })
		rerender(dialog(false))
		expect(formula().value).toBe("=A1>2")
		rerender(dialog(true))
		expect(formula().value).toBe("")
	})

	it("adds no second rule when an edited one is confirmed twice, and sends the rules once", async () => {
		const onApply = vi.fn<(changes: readonly SheetCfRuleChange[]) => Promise<SheetRefusal | null>>().mockResolvedValue(null)
		const rules: SheetCfRuleEntry[] = [
			{
				id: 0,
				ranges: [{ startRow: 0, startCol: 0, endRow: 4, endCol: 0 }],
				stopIfTrue: false,
				rule: { kind: "cellIs", operator: "greaterThan", value1: "5", value2: "", format: RED },
				type: "cellIs",
				format: RED
			}
		]
		const dialog = (open: boolean) => (
			<CfManageDialog
				rules={open ? rules : null}
				selection={[{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 }]}
				kind="xlsx"
				theme={[]}
				onClose={() => undefined}
				onApply={onApply}
			/>
		)

		holdExitAnimations()

		const { rerender } = render(dialog(true))
		const manager = screen.getByRole("dialog")

		fireEvent.click(screen.getByRole("button", { name: preview.previewSheetCfEditRule }))

		const editor = await screen.findByRole("dialog", { name: preview.previewSheetCfEditRuleTitle })

		await clickOk(editor)
		expect(within(editor).getByText(preview.previewSheetCfEditRuleTitle)).toBeTruthy()
		await clickOk(editor)
		expect(within(manager).getAllByRole("option", { hidden: true })).toHaveLength(1)

		const ok = within(manager).getByRole("button", { name: preview.previewSheetCfOk, hidden: true })

		await act(async () => {
			fireEvent.click(ok)
			await Promise.resolve()
		})
		rerender(dialog(false))
		expect(within(manager).getAllByRole("option", { hidden: true })).toHaveLength(1)
		await act(async () => {
			fireEvent.click(ok)
			await Promise.resolve()
		})

		expect(onApply).toHaveBeenCalledOnce()
	})
})
