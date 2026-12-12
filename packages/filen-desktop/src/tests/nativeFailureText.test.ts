import { describe, expect, it } from "vitest"
import type { SyncFailure } from "@filen/sdk-rs"
import { actionFailureText, failureText } from "../native/errors.ts"
import { fakeSdk, readErrorValue } from "./nativeFakes.ts"

// The texts the pair showed before failures were typed (sdk-rs 0.5.47's passError, ActionFailed, PassFailed and the
// watch's lastError strings), from the same errors as 0.5.51 hands them over, isWorded set as it sets it.
const STEP = fakeSdk.SyncFailureStep

const plain = readErrorValue("Error of kind Reqwest: context: uploading chunk 3, error: connection reset", "connection reset")
const halted = readErrorValue("Error of kind Reqwest: error: the remote could not be reached", "the remote could not be reached")
const unrecorded = readErrorValue(
	"Error of kind Database: error: a record of work already done could not be written",
	"a record of work already done could not be written"
)

// `isWorded` as the SDK sets it: the engine words the error itself.
function failure(step: number, error: SyncFailure["error"], relPath = "", isWorded = false): SyncFailure {
	return { relPath, step, cause: 0, error, isWorded } as unknown as SyncFailure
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
		expect(failureText(fakeSdk, failure(STEP.Upload, halted, "a/b.txt", true))).toBe("the remote could not be reached")
		expect(failureText(fakeSdk, failure(STEP.RecordOutcome, unrecorded, "", true))).toBe(
			"a record of work already done could not be written"
		)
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
		expect(actionFailureText(failure(STEP.LocalScan, halted, "a", true))).toBe("the remote could not be reached")
	})
})

// Every error the engine words itself (isWorded): its Display wraps the words, its inner message is them.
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
	it.each(WORDED_KINDS)("reads %s as its words alone, at any step and path", (_kind, line) => {
		const error = readErrorValue(`Error of kind Io: error: ${line}`, line)

		expect(failureText(fakeSdk, failure(STEP.Pass, error, "", true))).toBe(line)
		expect(failureText(fakeSdk, failure(STEP.DriveLock, error, "", true))).toBe(line)
		expect(failureText(fakeSdk, failure(STEP.LocalScan, error, "a", true))).toBe(line)
		expect(actionFailureText(failure(STEP.Upload, error, "a", true))).toBe(line)
	})

	it("reads the same error as its Display when the SDK does not mark it worded (one held inside another)", () => {
		const error = readErrorValue("Error of kind Io: error: the local disk is full", "the local disk is full")

		expect(failureText(fakeSdk, failure(STEP.DriveLock, error))).toBe(
			"failed to acquire the drive lock: Error of kind Io: error: the local disk is full"
		)
		expect(failureText(fakeSdk, failure(STEP.Upload, error, "a"))).toBe("a: Error of kind Io: error: the local disk is full")
		expect(actionFailureText(failure(STEP.Upload, error, "a"))).toBe("Error of kind Io: error: the local disk is full")
	})
})
