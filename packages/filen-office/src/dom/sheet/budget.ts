import { workbookCellBudget } from "../../core/sheet/cellBudget"

// The cells a file opens with here, from navigator.deviceMemory (Chromium pages and workers: GiB, rounded and
// capped by the browser); the default where it is not exposed (Firefox, Safari, Hermes).
export function platformCellBudget(): number {
	const navigator: unknown = Reflect.get(globalThis, "navigator")
	const memory: unknown = typeof navigator === "object" && navigator !== null ? Reflect.get(navigator, "deviceMemory") : undefined

	return workbookCellBudget(typeof memory === "number" ? memory : undefined)
}
