import type { SizeAxis } from "../sizes/sizes"

// A run of rows or columns inserted or deleted.
export interface AxisEdit {
	type: "insert" | "delete"
	axis: SizeAxis
	at: number
	count: number
}
