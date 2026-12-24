import { useEffect, useRef, useState } from "react"
import { type } from "arktype"
import {
	EMPTY_LAYER,
	followShift,
	loadLayer,
	saveLayer,
	updateLayer,
	type AxisEdit,
	type LayerKey,
	type SizeAxis,
	type SizeEntry,
	type SizeLayer,
	type SizeLayerStorage,
	type StashedSizes
} from "@filen/office/core/sheet"
import { kvDelete, kvGetJson, kvSetJson } from "@/lib/storage/adapter"
import { log } from "@/lib/log"

export interface SizeLayerHandle {
	layer: SizeLayer
	update: (sheet: number, axis: SizeAxis, entries: readonly SizeEntry[]) => void
	// A CSV's rows or columns moved: its sizes move with them (an undone delete gets its sizes back).
	follow: (sheet: number, shift: AxisEdit & { revert: boolean }) => void
	// A save has just written the content as it stands: the call that keeps the sizes belonging to it, once it is stored.
	capture: () => () => void
}

// The layers live in the app's key-value store; the layer module checks what it reads back.
const anyJson = type("unknown")
const storage: SizeLayerStorage = {
	get: key => kvGetJson(key, anyJson),
	set: kvSetJson,
	delete: kvDelete
}

function persist(key: LayerKey, layer: SizeLayer): void {
	saveLayer(storage, key, layer).catch((e: unknown) => {
		log.error("spreadsheet", "keeping column and row sizes failed", e)
	})
}

type SizeShift = AxisEdit & { readonly sheet: number; readonly revert: boolean }

// The sizes as one version of the content has them, and the shifts made to it since.
interface VersionSizes {
	readonly layer: SizeLayer
	readonly shifts: readonly SizeShift[]
}

interface SizeState {
	// As shown, with the stash an undone delete takes its sizes back from.
	readonly layer: SizeLayer
	readonly stash: StashedSizes[]
	// The stored content's, which alone are kept: a shift that is never saved leaves them as they were.
	readonly stored: VersionSizes
	// The content's a save wrote last, until it is stored.
	readonly captured: VersionSizes | null
}

type SizeChange = (state: SizeState) => SizeState

function openedState(layer: SizeLayer): SizeState {
	return { layer, stash: [], stored: { layer, shifts: [] }, captured: null }
}

// Sizes given for the shown content, where it had them before `shifts`; those in runs inserted since are dropped.
function mappedBack(sheet: number, axis: SizeAxis, entries: readonly SizeEntry[], shifts: readonly SizeShift[]): SizeEntry[] {
	// Moved as a layer of their positions in `entries`: a layer holds no null size.
	const positions = updateLayer(
		EMPTY_LAYER,
		sheet,
		axis,
		entries.map(([index], position): SizeEntry => [index, position])
	)
	const moved = shifts.reduceRight(
		(layer, shift) => followShift(layer, shift.sheet, { ...shift, revert: !shift.revert }, []).layer,
		positions
	)

	return [...(moved.get(sheet)?.[axis] ?? [])].map(([index, position]): SizeEntry => [index, entries[position]?.[1] ?? null])
}

function resized(state: SizeState, sheet: number, axis: SizeAxis, entries: readonly SizeEntry[]): SizeState {
	const layer = updateLayer(state.layer, sheet, axis, entries)
	const resize = (version: VersionSizes): VersionSizes => {
		if (version.layer === state.layer && version.shifts.length === 0) {
			return { layer, shifts: version.shifts }
		}

		const mapped = mappedBack(sheet, axis, entries, version.shifts)

		return mapped.length === 0 ? version : { layer: updateLayer(version.layer, sheet, axis, mapped), shifts: version.shifts }
	}

	return { ...state, layer, stored: resize(state.stored), captured: state.captured === null ? null : resize(state.captured) }
}

// An undo or redo of the last shift takes it back.
function withShift(version: VersionSizes, shift: SizeShift): VersionSizes {
	const last = version.shifts.at(-1)
	const takesBack =
		last !== undefined &&
		last.revert !== shift.revert &&
		last.sheet === shift.sheet &&
		last.type === shift.type &&
		last.axis === shift.axis &&
		last.at === shift.at &&
		last.count === shift.count

	return { layer: version.layer, shifts: takesBack ? version.shifts.slice(0, -1) : [...version.shifts, shift] }
}

function shifted(state: SizeState, shift: SizeShift): SizeState {
	const { layer, stash } = followShift(state.layer, shift.sheet, shift, state.stash)
	const stored = withShift(state.stored, shift)
	const captured = state.captured === null ? null : withShift(state.captured, shift)
	// Undone or redone back to the stored content, or to the one a save wrote last.
	const same = [stored, captured].find(version => version?.shifts.length === 0)

	return { layer: same?.layer ?? layer, stash, stored, captured }
}

// The local size layer of the file on show: loaded once per key, saved with each resize, and a shift with the content
// it belongs to. The state of record is held in a ref, so two changes before a re-render both land; changes made before
// the stored sizes have loaded are replayed onto them, and nothing is saved until then (a save would replace them).
export function useSizeLayer(key: LayerKey): SizeLayerHandle {
	const { kind, id } = key
	const keyId = `${kind}:${id}`
	const [shown, setShown] = useState<{ keyId: string; layer: SizeLayer }>({ keyId, layer: EMPTY_LAYER })
	const current = useRef<SizeState>(openedState(EMPTY_LAYER))
	// Changes made before the stored sizes loaded; null once they have.
	const pending = useRef<SizeChange[] | null>([])

	// Another file starts from nothing (its refs are reset by the effect below, before its load).
	if (shown.keyId !== keyId) {
		setShown({ keyId, layer: EMPTY_LAYER })
	}

	useEffect(() => {
		let live = true

		current.current = openedState(EMPTY_LAYER)
		pending.current = []

		loadLayer(storage, { kind, id }).then(
			loaded => {
				if (!live) {
					return
				}

				const replayed = (pending.current ?? []).reduce((state, change) => change(state), openedState(loaded))

				pending.current = null
				current.current = replayed
				setShown({ keyId: `${kind}:${id}`, layer: replayed.layer })

				if (replayed.stored.layer !== loaded) {
					persist({ kind, id }, replayed.stored.layer)
				}
			},
			(e: unknown) => {
				log.error("spreadsheet", "reading kept column and row sizes failed", e)
			}
		)

		return () => {
			live = false
		}
	}, [kind, id])

	function change(apply: SizeChange): void {
		const before = current.current
		const after = apply(before)

		current.current = after
		pending.current?.push(apply)

		if (after.layer !== before.layer) {
			setShown({ keyId, layer: after.layer })
		}

		if (pending.current === null && after.stored.layer !== before.stored.layer) {
			persist({ kind, id }, after.stored.layer)
		}
	}

	return {
		layer: shown.keyId === keyId ? shown.layer : EMPTY_LAYER,
		update: (sheet, axis, entries) => {
			change(state => resized(state, sheet, axis, entries))
		},
		follow: (sheet, shift) => {
			change(state => shifted(state, { ...shift, sheet }))
		},
		capture: () => {
			change(state => ({ ...state, captured: { layer: state.layer, shifts: [] } }))

			return () => {
				change(state => (state.captured === null ? state : { ...state, stored: state.captured, captured: null }))
			}
		}
	}
}
