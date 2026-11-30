import { describe, expect, it } from "vitest"
import {
	BUSY_CONFIRM_CANCEL,
	BUSY_CONFIRM_PROCEED,
	busyConfirmOptions,
	openCopiesSignOutOptions,
	SIGN_OUT_ANYWAY
} from "../main/confirmDialogs.ts"

// The desktop e2e presses these buttons on Windows by Electron's id (100 + index, or a common button's id): a reorder
// must fail here first.
describe("main's confirm dialogs keep their button order", () => {
	it("the quit confirm is [Quit, Cancel], Quit at index 0 and Cancel the default", () => {
		const options = busyConfirmOptions("Quit", "detail")

		expect(options.buttons).toEqual(["Quit", "Cancel"])
		expect(BUSY_CONFIRM_PROCEED).toBe(0)
		expect(options.buttons[BUSY_CONFIRM_PROCEED]).toBe("Quit")
		expect(BUSY_CONFIRM_CANCEL).toBe(1)
		expect(options.buttons[BUSY_CONFIRM_CANCEL]).toBe("Cancel")
		expect(options.defaultId).toBe(1)
		expect(options.cancelId).toBe(1)
	})

	it("the open copies' sign-out confirm is [Wait, Sign out anyway], Wait the default", () => {
		const options = openCopiesSignOutOptions("detail")

		expect(options.buttons).toEqual(["Wait", "Sign out anyway"])
		expect(SIGN_OUT_ANYWAY).toBe(1)
		expect(options.buttons[SIGN_OUT_ANYWAY]).toBe("Sign out anyway")
		expect(options.defaultId).toBe(0)
		expect(options.cancelId).toBe(0)
	})
})
