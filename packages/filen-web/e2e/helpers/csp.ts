import type { Page } from "@playwright/test"

// Each engine's wording. Unanchored: Playwright's Firefox wraps the text as [JavaScript Error: "Content-Security-Policy: ..."].
const CSP_VIOLATION_PATTERN = /content[- ]security[- ]policy|refused to/i

// Firefox logs an eval the CSP blocks even when the page catches it, as a library's feature test for eval does; Chromium and
// WebKit log nothing. The build already removes arktype's test from the page (arkTypeJitless in vite.config.ts), so this only
// excuses another library's. An eval nothing catches throws in every engine.
const BLOCKED_EVAL_PATTERN = /content-security-policy: .*blocked a javascript eval/i

export function isBlockedEvalLog(text: string): boolean {
	return BLOCKED_EVAL_PATTERN.test(text)
}

export function isCspViolation(text: string): boolean {
	return CSP_VIOLATION_PATTERN.test(text) && !isBlockedEvalLog(text)
}

// Registers a console listener and returns the (initially empty, mutated in place) array of matched
// CSP-violation messages — callers assert `expect(cspViolations).toEqual([])` once the flow under
// test has finished.
export function trackCspViolations(page: Page): string[] {
	const cspViolations: string[] = []

	page.on("console", msg => {
		if (msg.type() === "error" && isCspViolation(msg.text())) {
			cspViolations.push(msg.text())
		}
	})

	return cspViolations
}

// Every console error from here on except a blocked eval's log, collected the same way.
export function trackConsoleErrors(page: Page): string[] {
	const consoleErrors: string[] = []

	page.on("console", msg => {
		if (msg.type() === "error" && !isBlockedEvalLog(msg.text())) {
			consoleErrors.push(msg.text())
		}
	})

	return consoleErrors
}
