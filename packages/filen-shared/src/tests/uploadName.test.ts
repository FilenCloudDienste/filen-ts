import { describe, expect, it, vi } from "vitest"
import { canonicalUploadName, isOsJunkName, resolveUploadName, type SdkNameRules } from "@filen/shared"

const encoder = new TextEncoder()
const FORBIDDEN_PRINTABLE = new Set(["/", "\\", ":", "*", "?", '"', "<", ">", "|"])

function isForbidden(ch: string): boolean {
	const code = ch.charCodeAt(0)

	return code < 0x20 || code === 0x7f || FORBIDDEN_PRINTABLE.has(ch)
}

const RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i

function refused(name: string): boolean {
	return (
		name.length === 0 ||
		name === "." ||
		name === ".." ||
		encoder.encode(name).length > 255 ||
		name.startsWith(" ") ||
		/[. ]$/.test(name) ||
		[...name].some(isForbidden) ||
		RESERVED.test(name)
	)
}

// The filen-sdk-rs fs/name rules for the cases below: forbidden characters to their fullwidth form (controls to
// Control Pictures), a trailing dot to "．", edge spaces to "␠", a device name's first letter to fullwidth.
const rules: SdkNameRules = {
	parse: name => (refused(name) ? null : name.normalize("NFC")),
	encode: name => {
		const encoded = RESERVED.test(name)
			? String.fromCodePoint((name.codePointAt(0) ?? 0) + 0xfee0) + name.slice(1)
			: name
					.split("")
					.map(ch =>
						!isForbidden(ch)
							? ch
							: ch.charCodeAt(0) < 0x20
								? String.fromCodePoint(0x2400 + ch.charCodeAt(0))
								: String.fromCodePoint(ch.charCodeAt(0) + 0xfee0)
					)
					.join("")
					.replace(/^ | $/g, "␠")
					.replace(/\.$/, "．")

		return refused(encoded) ? null : encoded
	}
}

describe("resolveUploadName", () => {
	it("keeps a valid name", () => {
		expect(resolveUploadName("report.pdf", rules)).toEqual({ kind: "name", name: "report.pdf" })
	})

	it("returns the NFC form the SDK stores", () => {
		expect(resolveUploadName("Ä.txt", rules)).toEqual({ kind: "name", name: "Ä.txt" })
	})

	it("skips macOS's Icon\\r without asking the SDK", () => {
		const parse = vi.fn(rules.parse)

		expect(resolveUploadName("Icon\r", { ...rules, parse })).toEqual({ kind: "skip" })
		expect(parse).not.toHaveBeenCalled()
	})

	it("encodes a forbidden character", () => {
		expect(resolveUploadName("a:b.txt", rules)).toEqual({ kind: "name", name: "a：b.txt" })
	})

	it("encodes a control character", () => {
		expect(resolveUploadName("a\tb", rules)).toEqual({ kind: "name", name: "a␉b" })
	})

	it("encodes a trailing dot and a trailing space", () => {
		expect(resolveUploadName("notes.", rules)).toEqual({ kind: "name", name: "notes．" })
		expect(resolveUploadName("notes ", rules)).toEqual({ kind: "name", name: "notes␠" })
	})

	it("encodes a Windows device name", () => {
		expect(resolveUploadName("CON", rules)).toEqual({ kind: "name", name: "ＣON" })
	})

	it("is invalid when the encoding passes 255 bytes", () => {
		expect(resolveUploadName(`${"a".repeat(254)}:`, rules)).toEqual({ kind: "invalid" })
	})

	it("takes another ignore matcher", () => {
		expect(resolveUploadName(".DS_Store", rules, name => name === ".DS_Store")).toEqual({ kind: "skip" })
		expect(resolveUploadName("Icon\r", rules, () => false)).toEqual({ kind: "name", name: "Icon␍" })
	})
})

describe("canonicalUploadName", () => {
	it("never encodes an accepted name", () => {
		const encode = vi.fn(rules.encode)

		expect(canonicalUploadName("旅行：2024", { ...rules, encode })).toBe("旅行：2024")
		expect(encode).not.toHaveBeenCalled()
	})

	it("is null without a fitting name", () => {
		expect(canonicalUploadName("", rules)).toBeNull()
	})
})

describe("isOsJunkName", () => {
	it("matches Icon\\r only", () => {
		expect(isOsJunkName("Icon\r")).toBe(true)
		expect(isOsJunkName("Icon")).toBe(false)
		expect(isOsJunkName("icon\r")).toBe(false)
	})
})

describe("resolveUploadName with a canonical function", () => {
	it("takes the caller's canonical name", () => {
		const canonical = vi.fn((name: string) => canonicalUploadName(name, rules))

		expect(resolveUploadName("a:b", canonical)).toEqual({ kind: "name", name: "a：b" })
		expect(resolveUploadName("Icon\r", canonical)).toEqual({ kind: "skip" })
		expect(canonical).toHaveBeenCalledOnce()
	})
})
