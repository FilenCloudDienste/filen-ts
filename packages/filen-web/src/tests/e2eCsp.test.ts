import { describe, expect, it } from "vitest"

const { isBlockedEvalLog, isCspViolation } = await import("../../e2e/helpers/csp")

// The e2e suite's zero-CSP-violations assertion reads console text, which each engine words its own way. The messages
// are what Playwright's Firefox, Chromium and WebKit report.
const VIOLATIONS: Record<string, string> = {
	"a Firefox image":
		'[JavaScript Error: "Content-Security-Policy: The page’s settings blocked the loading of a resource (img-src) at http://127.0.0.1:9/x.png because it violates the following directive: “img-src \'self\'”" {file: "http://127.0.0.1:63623/" line: 2}]',
	"a Firefox inline script":
		"[JavaScript Error: \"Content-Security-Policy: The page’s settings blocked an inline script (script-src-elem) from being executed because it violates the following directive: “script-src 'self' 'wasm-unsafe-eval'”. Consider using a hash ('sha256-a4ayc/80/OGda4BO/1o/V0etpOqiLx1JwB5S3beHW0s=') or a nonce.\" {file: \"http://127.0.0.1:63623/\" line: 3}]",
	"a Chromium image":
		"Loading the image 'http://127.0.0.1:9/x.png' violates the following Content Security Policy directive: \"img-src 'self'\". The action has been blocked.",
	"a Chromium inline script":
		"Executing inline script violates the following Content Security Policy directive 'script-src 'self' 'wasm-unsafe-eval''. Either the 'unsafe-inline' keyword, a hash ('sha256-a4ayc/80/OGda4BO/1o/V0etpOqiLx1JwB5S3beHW0s='), or a nonce ('nonce-...') is required to enable inline execution. The action has been blocked.",
	"a WebKit image":
		"Refused to load http://127.0.0.1:9/x.png because it does not appear in the img-src directive of the Content Security Policy."
}

const FIREFOX_EVAL =
	"[JavaScript Error: \"Content-Security-Policy: The page’s settings blocked a JavaScript eval (script-src) from being executed because it violates the following directive: “script-src 'self' 'wasm-unsafe-eval'” (Missing 'unsafe-eval')\" {file: \"http://127.0.0.1:63623/\" line: 4}]"

describe("e2e CSP console matching", () => {
	it.each(Object.entries(VIOLATIONS))("counts %s", (_name, text) => {
		expect(isCspViolation(text)).toBe(true)
		expect(isBlockedEvalLog(text)).toBe(false)
	})

	it("excuses only the eval Firefox logs even when the page catches it", () => {
		expect(isBlockedEvalLog(FIREFOX_EVAL)).toBe(true)
		expect(isCspViolation(FIREFOX_EVAL)).toBe(false)
	})

	it("ignores an unrelated console error", () => {
		expect(isCspViolation("Failed to load resource: the server responded with a status of 404 ()")).toBe(false)
	})
})
