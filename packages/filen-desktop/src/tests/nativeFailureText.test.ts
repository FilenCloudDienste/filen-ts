import { describe, expect, it } from "vitest"
import type { SyncFailure } from "@filen/sdk-rs"
import { actionFailureText, failureText } from "../native/errors.ts"
import { fakeSdk, readErrorValue } from "./nativeFakes.ts"

// The texts the pair showed before failures were typed (sdk-rs 0.5.47's passError, ActionFailed, PassFailed and the
// watch's lastError strings), from the same errors as 0.5.50 hands them over.
const STEP = fakeSdk.SyncFailureStep

const plain = readErrorValue(
	"Error of kind Reqwest: context: uploading chunk 3, error: connection reset",
	'FilenSdkError { kind: Reqwest, inner: Some(reqwest::Error { kind: Request }), context: Some("uploading chunk 3") }',
	"connection reset"
)
const halted = readErrorValue(
	"Error of kind Reqwest: error: the remote could not be reached",
	"FilenSdkError { kind: Reqwest, inner: Some(Halted { reason: RemoteUnavailable, cause: Unreachable, error: None }), context: None }",
	"the remote could not be reached"
)
const unrecorded = readErrorValue(
	"Error of kind Database: error: a record of work already done could not be written",
	"FilenSdkError { kind: Database, inner: Some(RecordNotWritten { cause: Store, error: FilenSdkError }), context: None }",
	"a record of work already done could not be written"
)

function failure(step: number, error: SyncFailure["error"], relPath = ""): SyncFailure {
	return { relPath, step, cause: 0, error } as unknown as SyncFailure
}

describe("failureText", () => {
	it("prefixes a drive lock failure as its old line did, context and inner error kept", () => {
		expect(failureText(fakeSdk, failure(STEP.DriveLock, plain))).toBe(
			"failed to acquire the drive lock: Error of kind Reqwest: context: uploading chunk 3, error: connection reset"
		)
	})

	it("reads a pass that failed outright as its error's Display", () => {
		expect(failureText(fakeSdk, failure(STEP.Pass, plain))).toBe(
			"Error of kind Reqwest: context: uploading chunk 3, error: connection reset"
		)
	})

	it("reads a halt and a store failure as their own words", () => {
		expect(failureText(fakeSdk, failure(STEP.Upload, halted, "a/b.txt"))).toBe("the remote could not be reached")
		expect(failureText(fakeSdk, failure(STEP.RecordOutcome, unrecorded))).toBe("a record of work already done could not be written")
	})

	it("words the store's steps as the SDK does", () => {
		expect(failureText(fakeSdk, failure(STEP.RecordOutcome, plain))).toBe(
			"recording this pass's path outcomes: Error of kind Reqwest: context: uploading chunk 3, error: connection reset"
		)
		expect(failureText(fakeSdk, failure(STEP.UntrackIgnored, plain))).toMatch(/^untracking ignored paths: Error of kind/u)
		expect(failureText(fakeSdk, failure(STEP.Restore, plain))).toBe(
			"the held deletions were not restored, since Error of kind Reqwest: context: uploading chunk 3, error: connection reset; they stay held"
		)
	})

	it("names the path of any other step", () => {
		expect(failureText(fakeSdk, failure(STEP.Upload, plain, "a/b.txt"))).toBe(
			"a/b.txt: Error of kind Reqwest: context: uploading chunk 3, error: connection reset"
		)
	})
})

describe("actionFailureText", () => {
	it("is the error's Display, its path shown apart", () => {
		expect(actionFailureText(failure(STEP.Upload, plain, "a/b.txt"))).toBe(
			"Error of kind Reqwest: context: uploading chunk 3, error: connection reset"
		)
	})

	it("is the words of an error the engine words itself", () => {
		expect(actionFailureText(failure(STEP.LocalScan, halted, "a"))).toBe("the remote could not be reached")
	})
})

// Every error the engine words itself: its debug text names the words, its Display wraps them, its inner message is them.
const WORDED_KINDS = [
	['Scan(Io { path: "a" })', "local scan: a: permission denied"],
	["Rules(Parse { level: User })", "the user ignore patterns could not be read: line 3"],
	["NotRecorded(Write { count: 2 })", "2 path outcome(s) were not recorded: database is locked"],
	[
		"MismatchesNotForgotten { count: 3, error: FilenSdkError }",
		"forgetting the hash mismatch of 3 remote file(s) failed: database is locked"
	],
	["FailuresNotForgotten { count: 4, error: FilenSdkError }", "forgetting the failure count of 4 path(s) failed: database is locked"],
	["Halted { reason: LocalStorageFull, cause: DiskFull, error: None }", "the local disk is full"],
	["RecordNotWritten { cause: Store, error: FilenSdkError }", "a record of work already done could not be written"],
	["UnreadPlan { cause: Store, error: FilenSdkError }", "the plan this pass staged could not be read"]
] as const

describe("worded failures", () => {
	it.each(WORDED_KINDS)("reads %s as its words alone, at any step and path", (inner, line) => {
		const error = readErrorValue(
			`Error of kind Io: error: ${line}`,
			`FilenSdkError { kind: Io, inner: Some(${inner}), context: None }`,
			line
		)

		expect(failureText(fakeSdk, failure(STEP.Pass, error))).toBe(line)
		expect(failureText(fakeSdk, failure(STEP.DriveLock, error))).toBe(line)
		expect(failureText(fakeSdk, failure(STEP.LocalScan, error, "a"))).toBe(line)
		expect(actionFailureText(failure(STEP.Upload, error, "a"))).toBe(line)
	})
})
