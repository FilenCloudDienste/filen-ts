import { type } from "arktype"
import { create } from "zustand"
import { kvLoadOnce, kvSetJsonQuiet } from "@/lib/storage/kvBestEffort"

// Whether the formula bar shows (Excel's View > Formula Bar, an application setting): kept in kv on this device and
// read the first time a spreadsheet opens.
const KV_KEY = "spreadsheet.formulaBar.v1"
const schema = type("boolean")

interface FormulaBarStore {
	shown: boolean
	// Whether it was toggled this session, so a late read of the stored setting does not undo it.
	changed: boolean
}

export const useFormulaBarShown = create<FormulaBarStore>(() => ({ shown: true, changed: false }))

export const loadFormulaBarShown = kvLoadOnce(
	KV_KEY,
	schema,
	shown => {
		if (!useFormulaBarShown.getState().changed) {
			useFormulaBarShown.setState({ shown })
		}
	},
	"spreadsheet",
	"formula bar"
)

export function setFormulaBarShown(shown: boolean): void {
	useFormulaBarShown.setState({ shown, changed: true })
	void kvSetJsonQuiet(KV_KEY, shown, "spreadsheet", "formula bar")
}
