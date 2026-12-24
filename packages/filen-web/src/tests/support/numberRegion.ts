import { vi } from "vitest"

const { NumberFormat } = Intl

// The browser's region as Intl.NumberFormat resolves it for an undefined locale; an explicit locale stays itself. Undone
// before the next test (restoreMocks). A formatter built as its module loads needs this called before the import.
export function setNumberRegion(region: string): void {
	vi.spyOn(Intl, "NumberFormat").mockImplementation(function (locales, options) {
		return new NumberFormat(locales ?? region, options)
	})
}
