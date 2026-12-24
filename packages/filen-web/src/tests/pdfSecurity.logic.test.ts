import { describe, expect, it } from "vitest"
import { PDF_PERMISSIONS_ALL, type PdfAllowed, type PdfSecuritySummary } from "@filen/office/core/pdfedit/security"
import {
	changesSomething,
	currentMode,
	initialForm,
	isLocked,
	protectChoice,
	protectHint,
	type ProtectForm
} from "@/features/pdf/security/security.logic"

const ALL: PdfAllowed = { print: true, copy: true, change: true }

function description(overrides: Partial<PdfSecuritySummary>): PdfSecuritySummary {
	return {
		method: "none",
		rc4: false,
		openPassword: false,
		permissions: PDF_PERMISSIONS_ALL,
		restricted: false,
		allowed: ALL,
		ownerAccess: true,
		upgrade: "notRc4",
		...overrides
	}
}

const plain = description({})
const opened = description({ method: "aes-256", openPassword: true })
const restricted = description({ method: "aes-256", restricted: true, allowed: { print: true, copy: false, change: false } })

function form(current: PdfSecuritySummary, overrides: Partial<ProtectForm>): ProtectForm {
	return { ...initialForm(current), ...overrides }
}

describe("Protect document rules", () => {
	it("starts from the document's protection", () => {
		expect(currentMode(plain)).toBe("none")
		expect(currentMode(opened)).toBe("open")
		expect(currentMode(restricted)).toBe("restrict")
		expect(initialForm(restricted).allowed).toEqual(restricted.allowed)
	})

	it("sets a password to open typed twice", () => {
		expect(protectChoice(plain, form(plain, { mode: "open", password: "pässwörd", confirm: "pässwörd" })).choice).toEqual({
			kind: "open",
			password: "pässwörd"
		})
		expect(protectChoice(plain, form(plain, { mode: "open", password: "a", confirm: "b" }))).toMatchObject({
			choice: null,
			errors: { password: "mismatch" }
		})
		expect(protectChoice(plain, form(plain, { mode: "open" })).choice).toBeNull()
	})

	it("flags passwords SASLprep refuses", () => {
		expect(protectChoice(plain, form(plain, { mode: "open", password: "a\u0007", confirm: "a\u0007" }))).toMatchObject({
			choice: null,
			errors: { password: "refused" }
		})
	})

	it("restricts with an owner password, an optional open password that differs, and the allowed actions", () => {
		const allowed = { print: false, copy: true, change: false }

		expect(protectChoice(plain, form(plain, { mode: "restrict", ownerPassword: "o", ownerConfirm: "o", allowed })).choice).toEqual({
			kind: "restrict",
			ownerPassword: "o",
			openPassword: null,
			allowed
		})
		expect(
			protectChoice(
				plain,
				form(plain, { mode: "restrict", ownerPassword: "ﬁ", ownerConfirm: "ﬁ", openPassword: "fi", openConfirm: "fi" })
			)
		).toMatchObject({ choice: null, errors: { same: true } })

		// Readers compare the first 127 bytes only: these differ past them.
		const owner = `${"я".repeat(64)}a`
		const open = `${"я".repeat(64)}b`

		expect(
			protectChoice(
				plain,
				form(plain, { mode: "restrict", ownerPassword: owner, ownerConfirm: owner, openPassword: open, openConfirm: open })
			)
		).toMatchObject({ choice: null, errors: { same: true } })
		expect(
			protectChoice(plain, form(plain, { mode: "restrict", ownerPassword: "o", ownerConfirm: "o", openConfirm: "x" })).choice
		).toBeNull()
	})

	it("keeps the current passwords when left blank, so nothing is applied", () => {
		const keep = protectChoice(opened, initialForm(opened)).choice

		expect(keep).toEqual({ kind: "keep" })
		expect(changesSomething(keep)).toBe(false)
		expect(protectChoice(restricted, initialForm(restricted)).choice).toEqual({ kind: "keep" })
		expect(protectChoice(restricted, form(restricted, { allowed: ALL })).choice).toBeNull()
	})

	it("removes encryption with owner access only", () => {
		expect(protectChoice(opened, form(opened, { mode: "none" })).choice).toEqual({ kind: "remove" })

		const locked = description({ method: "aes-256", restricted: true, ownerAccess: false })

		expect(isLocked(locked)).toBe(true)
		expect(protectChoice(locked, form(locked, { mode: "none" })).choice).toEqual({ kind: "keep" })
	})

	it("offers the RC4 upgrade when it is possible, and applies it when nothing else changes", () => {
		const rc4 = description({ method: "rc4-128", rc4: true, openPassword: true, upgrade: null })
		const stuck = description({ method: "rc4-128", rc4: true, restricted: true, ownerAccess: false, upgrade: "ownerRequired" })

		expect(initialForm(rc4).upgrade).toBe(true)
		expect(protectChoice(rc4, initialForm(rc4)).choice).toEqual({ kind: "upgrade" })
		expect(protectChoice(rc4, form(rc4, { upgrade: false })).choice).toEqual({ kind: "keep" })
		expect(initialForm(stuck).upgrade).toBe(false)
		expect(protectChoice(stuck, form(stuck, { upgrade: true })).choice).toEqual({ kind: "keep" })
	})

	it("cancels a protection waiting for the save with an unchanged form", () => {
		const locked = description({ method: "aes-256", restricted: true, ownerAccess: false })

		for (const current of [plain, opened, restricted, locked]) {
			const keep = protectChoice(current, initialForm(current, "open")).choice

			expect(keep).toEqual({ kind: "keep" })
			expect(changesSomething(keep, "open")).toBe(true)
			expect(changesSomething(keep, null)).toBe(false)
		}

		expect(changesSomething(null, "open")).toBe(false)
	})

	it("starts the RC4 upgrade from the protection waiting for the save", () => {
		const rc4 = description({ method: "rc4-128", rc4: true, openPassword: true, upgrade: null })

		expect(initialForm(rc4, "upgrade").upgrade).toBe(true)
		expect(initialForm(rc4, "open").upgrade).toBe(false)
		expect(initialForm(rc4, "remove").upgrade).toBe(false)
		expect(protectChoice(rc4, initialForm(rc4, "restrict")).choice).toEqual({ kind: "keep" })
	})
})

describe("Protect document password hint", () => {
	const both = description({ ...restricted, openPassword: true })
	const owner = { ownerPassword: "new", ownerConfirm: "new" }

	it("says blank fields keep the password only while nothing else changed", () => {
		expect(protectHint(opened, initialForm(opened))).toBe("keep")
		expect(protectHint(both, initialForm(both))).toBe("keep")
		expect(protectHint(opened, form(opened, { password: "a" }))).toBeNull()
		expect(protectHint(opened, form(opened, { mode: "none" }))).toBeNull()
		expect(protectHint(plain, initialForm(plain))).toBeNull()
		expect(protectHint(plain, form(plain, { mode: "open" }))).toBeNull()

		const rc4 = description({ method: "rc4-128", rc4: true, openPassword: true, upgrade: null })

		expect(protectHint(rc4, initialForm(rc4))).toBe("keep")
	})

	it("promises no kept password while a change of the passwords waits for the save", () => {
		for (const planned of ["remove", "open", "restrict"] as const) {
			expect(protectHint(opened, initialForm(opened, planned), planned)).toBeNull()
			expect(protectHint(both, initialForm(both, planned), planned)).toBeNull()
		}

		const rc4 = description({ method: "rc4-128", rc4: true, openPassword: true, upgrade: null })

		expect(protectHint(rc4, initialForm(rc4, "upgrade"), "upgrade")).toBe("keep")
	})

	it("says when a new owner password drops the password to open", () => {
		expect(protectHint(both, form(both, owner))).toBe("opensFreely")
		expect(protectHint(both, form(both, { ownerPassword: "new" }))).toBe("opensFreely")
		expect(protectHint(opened, form(opened, { mode: "restrict", ...owner }))).toBe("opensFreely")
		expect(protectHint(both, form(both, { ...owner, openPassword: "o", openConfirm: "o" }))).toBeNull()
		expect(protectHint(restricted, form(restricted, owner))).toBeNull()
		expect(protectHint(plain, form(plain, { mode: "restrict", ...owner }))).toBeNull()
	})

	it("asks for a new owner password when only the allowed actions or the password to open changed", () => {
		expect(protectHint(restricted, form(restricted, { allowed: ALL }))).toBe("ownerNeeded")
		expect(protectHint(both, form(both, { openPassword: "o", openConfirm: "o" }))).toBe("ownerNeeded")
		expect(protectHint(plain, form(plain, { mode: "restrict", allowed: ALL }))).toBeNull()
	})

	it("says nothing about passwords without owner access", () => {
		const locked = description({ method: "aes-256", restricted: true, ownerAccess: false })

		expect(protectHint(locked, initialForm(locked))).toBeNull()
	})
})
