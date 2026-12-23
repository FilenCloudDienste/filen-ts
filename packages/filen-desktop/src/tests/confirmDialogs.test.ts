import { describe, expect, it } from "vitest"
import {
	BUSY_CONFIRM_CANCEL,
	BUSY_CONFIRM_PROCEED,
	busyConfirmOptions,
	FINDER_OFF_ANYWAY,
	finderOffOptions,
	lastRoleOffOptions,
	openCopiesSignOutOptions,
	PARKED_SIGN_OUT,
	parkedSignOutOptions,
	SIGN_OUT_ANYWAY,
	TURN_OFF_ANYWAY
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

	it("the drive's confirms are [Wait, go on], Wait the default", () => {
		const off = lastRoleOffOptions(42)
		const parked = parkedSignOutOptions(1)

		expect(off.buttons).toEqual(["Wait", "Turn off anyway"])
		expect(off.buttons[TURN_OFF_ANYWAY]).toBe("Turn off anyway")
		expect(off.detail).toContain("42 files are not uploaded yet")
		expect(parked.buttons).toEqual(["Wait", "Sign out"])
		expect(parked.buttons[PARKED_SIGN_OUT]).toBe("Sign out")
		expect(parked.detail).toContain("1 file is not uploaded yet")

		for (const options of [off, parked]) {
			expect(options.defaultId).toBe(0)
			expect(options.cancelId).toBe(0)
		}
	})

	it("Finder's confirms are [Wait, go on], Wait the default", () => {
		for (const [action, label] of [
			["turnOff", "Turn off anyway"],
			["signOut", "Sign out"],
			["setPin", "Set PIN anyway"]
		] as const) {
			const options = finderOffOptions(action, 2)

			expect(options.buttons).toEqual(["Wait", label])
			expect(options.buttons[FINDER_OFF_ANYWAY]).toBe(label)
			expect(options.defaultId).toBe(0)
			expect(options.cancelId).toBe(0)
			expect(options.detail).toContain("2 items in Finder haven't finished syncing")
			expect(finderOffOptions(action, null).detail).toContain("may not be uploaded yet")
			expect(finderOffOptions(action, null).message).toContain("may still have files to upload")
		}

		expect(finderOffOptions("setPin", 1).message).toContain("PIN")
		expect(finderOffOptions("signOut", 1).message).not.toContain("PIN")
	})
})
