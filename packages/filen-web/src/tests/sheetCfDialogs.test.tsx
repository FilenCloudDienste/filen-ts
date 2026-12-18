// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import {
	CF_NO_FORMAT,
	type SheetCfRuleChange,
	type SheetCfRuleEntry,
	type SheetCfRuleSpec,
	type SheetRefusal
} from "@filen/office/core/sheet"
import "@/lib/i18n"
import { preview } from "@/locales/en/preview"
import { CfManageDialog, CfQuickDialog, CfRuleDialog } from "@/features/spreadsheet/data/cfDialogs"
import {
	CF_STYLES,
	cfEditorTypes,
	describeRule,
	iconPreset,
	moveRow,
	quickRule,
	quickStart,
	ruleComplete,
	scalePreset
} from "@/features/spreadsheet/data/cf.logic"
import { ribbonShape } from "@/features/spreadsheet/toolbar/ribbonRelay"

// The conditional formatting dialogs: the rules a quick item makes, the presets, the rule editor's checks, the rules
// manager's order, ranges and deletions as sent to the session, and a refusal shown in the dialog.

afterEach(() => {
	cleanup()
})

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
})
