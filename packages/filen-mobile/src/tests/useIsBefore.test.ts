// @vitest-environment happy-dom

import * as React from "react"
import * as compilerRuntime from "react/compiler-runtime"
import { act, cleanup, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { compileWithReactCompiler, compilerFailures, runCompiled } from "@/tests/compileWithReactCompiler"

// Run as the app runs it, compiled: a clock read while rendering works uncompiled and is cached for good compiled.
const { code, events } = compileWithReactCompiler("hooks/useIsBefore.ts")
const { useIsBefore } = runCompiled<typeof import("@/hooks/useIsBefore")>(
	code,
	{ react: React, "react/compiler-runtime": compilerRuntime },
	"useIsBefore"
)

const NOW = new Date("2026-01-01T10:00:00Z").getTime()

function open(moment: number) {
	return renderHook(({ until }) => useIsBefore(until), { initialProps: { until: moment } })
}

async function pass(ms: number): Promise<void> {
	await act(async () => {
		await vi.advanceTimersByTimeAsync(ms)
	})
}

beforeEach(() => {
	vi.useFakeTimers()
	vi.setSystemTime(NOW)
})

afterEach(() => {
	cleanup()
	vi.useRealTimers()
})

describe("useIsBefore", () => {
	it("is compiled", () => {
		expect(compilerFailures(events)).toEqual([])
		expect(events.some(event => event.kind === "CompileSuccess" && event.fnName === "useIsBefore")).toBe(true)
	})

	it("turns false once the clock reaches the moment", async () => {
		const { result } = open(NOW + 2000)

		expect(result.current).toBe(true)
		await pass(1900)
		expect(result.current).toBe(true)
		await pass(200)
		expect(result.current).toBe(false)
	})

	it("is false for a moment passed", () => {
		expect(open(0).result.current).toBe(false)
		expect(open(NOW).result.current).toBe(false)
	})

	it("starts over for a later moment", async () => {
		const { result, rerender } = open(0)

		await pass(60_000)
		rerender({ until: Date.now() + 4000 })
		expect(result.current).toBe(true)
		await pass(4100)
		expect(result.current).toBe(false)
	})

	it("waits on when the clock was set back", async () => {
		const { result } = open(NOW + 2000)

		await pass(1000)
		vi.setSystemTime(NOW - 10_000)
		await pass(1100)
		expect(result.current).toBe(true)
		await pass(12_000)
		expect(result.current).toBe(false)
	})

	it("is true for a moment ahead of a clock that was set back since the last tick", async () => {
		const { result, rerender } = open(0)

		vi.setSystemTime(NOW - 3_600_000)
		rerender({ until: Date.now() + 2000 })
		await pass(0)
		expect(result.current).toBe(true)
		await pass(2100)
		expect(result.current).toBe(false)
	})
})
