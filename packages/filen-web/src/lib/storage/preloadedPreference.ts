import { type Type } from "arktype"
import { kvPreference } from "@/lib/storage/preference"
import { log } from "@/lib/log"

export interface PreloadedPreference<T> {
	// The value held now: the stored one once boot read it (preloadDevicePreferences), the fallback before.
	get: () => T
	// For useSyncExternalStore with `get`.
	subscribe: (listener: () => void) => () => void
	// Shown at once; stored in the background (a failed write is logged and the value holds for this session).
	set: (next: T) => void
	// For a value of several fields: an edit of one of them, shown at once and stored onto the row as it stands then,
	// so what another tab stored in the other fields stays. The edit runs more than once, on values other than the
	// one held: it sets what the user chose and never flips what it is given. One that could not be stored is kept
	// and goes with the next.
	change: (edit: (value: T) => T) => void
	// A value another tab stored and announced: shown at once, never stored again.
	adopt: (next: T) => void
	// Reads the stored value once; never rejects (an unreadable one leaves the fallback).
	load: () => Promise<void>
}

const rereads: (() => Promise<void>)[] = []

// Every preference already read is read again, for a page that goes on without a reload after its rows were wiped.
export async function rereadPreloadedPreferences(): Promise<void> {
	await Promise.all(rereads.map(reread => reread()))
}

// A kv-backed preference held in memory, read during boot before anything renders (lib/sdk/boot.ts), so a first
// render reads the user's value synchronously and never a default that a later read replaces. `normalize` (a clamp,
// a snap to steps) runs on every stored read and write (kvPreference).
export function preloadedPreference<T>({
	key,
	schema,
	fallback,
	scope,
	same,
	normalize
}: {
	key: string
	schema: Type<T>
	fallback: T
	scope: string
	same: (a: T, b: T) => boolean
	normalize?: (value: T) => T
}): PreloadedPreference<T> {
	const preference = kvPreference({ key, schema, fallback, ...(normalize === undefined ? {} : { normalize }) })
	const listeners = new Set<() => void>()
	let value = fallback
	let loading: Promise<void> | null = null
	// Edits shown and not stored yet, oldest first.
	const unsaved: ((value: T) => T)[] = []
	let saving = Promise.resolve()

	function notify(): void {
		for (const listener of listeners) {
			listener()
		}
	}

	function subscribe(listener: () => void): () => void {
		listeners.add(listener)

		return () => {
			listeners.delete(listener)
		}
	}

	function get(): T {
		return value
	}

	function show(next: T): void {
		if (!same(next, value)) {
			value = next
			notify()
		}
	}

	function withUnsaved(base: T): T {
		return unsaved.reduce((edited, edit) => edit(edited), base)
	}

	// Never rejects, so the next save in the chain runs.
	async function saveEdits(): Promise<void> {
		// Stored with an earlier edit's save.
		if (unsaved.length === 0) {
			return
		}

		try {
			const stored = await preference.stored()
			const count = unsaved.length
			const next = withUnsaved(stored ?? value)

			if (stored === null || !same(next, stored)) {
				await preference.set(next)
			}

			unsaved.splice(0, count)
			show(withUnsaved(next))
		} catch (error) {
			log.warn(scope, "preference not saved", { key, error })
		}
	}

	// Never rejects: an unreadable row leaves the value held.
	function read(): Promise<void> {
		return preference.get().then(
			stored => {
				show(withUnsaved(stored))
			},
			(error: unknown) => {
				log.warn(scope, "preference not read", { key, error })
			}
		)
	}

	rereads.push(async () => {
		if (loading !== null) {
			loading = read()
			await loading
		}
	})

	return {
		get,
		subscribe,
		set: next => {
			if (same(next, value)) {
				return
			}

			value = next
			notify()
			preference.set(next).catch((error: unknown) => {
				log.warn(scope, "preference not saved", { key, error })
			})
		},
		change: edit => {
			unsaved.push(edit)
			show(edit(value))
			saving = saving.then(saveEdits)
		},
		adopt: show,
		load: () => {
			loading ??= read()

			return loading
		}
	}
}
