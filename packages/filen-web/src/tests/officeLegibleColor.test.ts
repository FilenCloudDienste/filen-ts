import { describe, expect, it } from "vitest"
import { legibleColor } from "@/features/office/lib/legibleColor"

const FOREGROUND = "var(--foreground)"

describe("legibleColor", () => {
	it("gives a colour too dark for the dark theme's surfaces the text's own there", () => {
		for (const color of ["#000000", "#0F4761", "#272727", "#404040", "#595959", "#C00000"]) {
			expect(legibleColor(color)).toBe(`light-dark(${color}, ${FOREGROUND})`)
		}
	})

	it("gives a colour too pale for the light theme's surfaces the text's own there", () => {
		for (const color of ["#FFFFFF", "#FFFF00"]) {
			expect(legibleColor(color)).toBe(`light-dark(${FOREGROUND}, ${color})`)
		}
	})

	it("keeps a colour both themes' surfaces carry", () => {
		expect(legibleColor("#467886")).toBe("#467886")
		expect(legibleColor("#FF0000")).toBe("#FF0000")
	})
})
