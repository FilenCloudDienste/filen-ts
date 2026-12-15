import { type, type Type } from "arktype"
import type {
	DesktopMountsError,
	DesktopMountsResult,
	DesktopOfflineResult,
	DesktopSyncError,
	DesktopSyncResult,
	DesktopTransferError,
	DesktopTransferResult
} from "@filen/shared/desktop"
import {
	type FromNative,
	type MountsOp,
	type NativeCall,
	type NativeOp,
	type NativeOpArgs,
	type NativeOpResult,
	type OfflineOp,
	opError,
	opResult,
	type SyncOp,
	type TransfersOp
} from "../../shared/nativeProtocol.ts"

export const CALL_TIMEOUT_MS = 120_000

// transfersListTree lists every dragged or downloaded directory recursively, which takes long for a big tree.
export const LIST_TREE_TIMEOUT_MS = 600_000

// preparePair and addPair walk the whole local directory, for as long as it takes: the user cancels, not the clock, and a
// call that timed out would go on in the host.
export const PREPARE_TIMEOUT_MS = 86_400_000

export type NativeReply = Extract<FromNative, { t: "reply" }>

export type NativeResult<K extends SyncOp> = DesktopSyncResult<NativeOpResult<K>>

export type NativeMountsResult<K extends MountsOp> = DesktopMountsResult<NativeOpResult<K>>

export type NativeTransfersResult<K extends TransfersOp> = DesktopTransferResult<NativeOpResult<K>>

export type NativeOfflineResult<K extends OfflineOp> = DesktopOfflineResult<NativeOpResult<K>>

// Any family's result, before it is narrowed to the op's own.
type AnyResult = { ok: true; value: unknown } | { ok: false; error: DesktopSyncError | DesktopMountsError | DesktopTransferError }

export interface NativeRpc {
	call<K extends SyncOp>(op: K, args: NativeOpArgs<K>, timeoutMs?: number): Promise<NativeResult<K>>
	callMounts<K extends MountsOp>(op: K, args: NativeOpArgs<K>, timeoutMs?: number): Promise<NativeMountsResult<K>>
	// `timeoutMs` null: no timeout (a page upload's file turn waits in line for as long as the transfers before it take;
	// the page's release or the host's exit ends the wait).
	callTransfers<K extends TransfersOp>(op: K, args: NativeOpArgs<K>, timeoutMs?: number | null): Promise<NativeTransfersResult<K>>
	callOffline<K extends OfflineOp>(op: K, args: NativeOpArgs<K>, timeoutMs?: number): Promise<NativeOfflineResult<K>>
	// false: the value is not what the call returns, so the host is broken. A reply nothing waits for (its call timed
	// out) is dropped.
	settle(reply: NativeReply): boolean
	// Answers every waiting call with `hostUnavailable`: the host is gone.
	failAll(): void
}

interface Waiting {
	op: NativeOp
	resolve: (result: AnyResult) => void
	timer: NodeJS.Timeout | undefined
}

// Calls to one host process, matched to replies by id. A call never rejects: a lost host or a timeout is an error
// result like any other.
export function createRpc(send: (call: NativeCall) => void): NativeRpc {
	let nextId = 0
	const waiting = new Map<number, Waiting>()

	// settle checks the reply against the op, so its result is the op's own.
	function request(op: NativeOp, args: unknown, timeoutMs: number | null): Promise<AnyResult> {
		const id = nextId++

		return new Promise(resolve => {
			const timer =
				timeoutMs === null
					? undefined
					: setTimeout(() => {
							waiting.delete(id)
							resolve({ ok: false, error: { code: "timeout" } })
						}, timeoutMs)

			waiting.set(id, { op, resolve, timer })

			try {
				send({ t: "call", id, op, args } as NativeCall)
			} catch {
				clearTimeout(timer)
				waiting.delete(id)
				resolve({ ok: false, error: { code: "hostUnavailable" } })
			}
		})
	}

	return {
		call: <K extends SyncOp>(op: K, args: NativeOpArgs<K>, timeoutMs = CALL_TIMEOUT_MS) =>
			request(op, args, timeoutMs) as Promise<NativeResult<K>>,
		callMounts: <K extends MountsOp>(op: K, args: NativeOpArgs<K>, timeoutMs = CALL_TIMEOUT_MS) =>
			request(op, args, timeoutMs) as Promise<NativeMountsResult<K>>,
		callTransfers: <K extends TransfersOp>(op: K, args: NativeOpArgs<K>, timeoutMs: number | null = CALL_TIMEOUT_MS) =>
			request(op, args, timeoutMs) as Promise<NativeTransfersResult<K>>,
		callOffline: <K extends OfflineOp>(op: K, args: NativeOpArgs<K>, timeoutMs = CALL_TIMEOUT_MS) =>
			request(op, args, timeoutMs) as Promise<NativeOfflineResult<K>>,
		settle: reply => {
			const entry = waiting.get(reply.id)

			if (entry === undefined) {
				return true
			}

			waiting.delete(reply.id)
			clearTimeout(entry.timer)

			if (!reply.ok) {
				const error: Type<unknown> = opError(entry.op)

				// An error the op cannot report (a sync code for a mounts call) is a broken host like a wrong value.
				if (error(reply.error) instanceof type.errors) {
					entry.resolve({ ok: false, error: { code: "hostUnavailable" } })

					return false
				}

				entry.resolve({ ok: false, error: reply.error })

				return true
			}

			const result: Type<unknown> = opResult(entry.op)
			const value = result(reply.value)

			if (value instanceof type.errors) {
				entry.resolve({ ok: false, error: { code: "hostUnavailable" } })

				return false
			}

			entry.resolve({ ok: true, value })

			return true
		},
		failAll: () => {
			for (const entry of waiting.values()) {
				clearTimeout(entry.timer)
				entry.resolve({ ok: false, error: { code: "hostUnavailable" } })
			}

			waiting.clear()
		}
	}
}
