// List counter semantics informed by SuperDoc 1.46.3 (packages/word-layout/src/numbering-manager.ts), copyright
// Harbour and the SuperDoc contributors, licensed under the GNU Affero General Public License v3.0. Rewritten
// for @filen/office as a single forward pass.

import { formatNumber } from "./formats"
import { MAX_LEVEL, type Numbering, type NumberingLevel, type PictureBullet } from "./numbering"

const LEVELS = MAX_LEVEL + 1

export interface ListMarker {
	readonly numId: number
	readonly ilvl: number
	readonly level: NumberingLevel
	// The counter value at this level.
	readonly value: number
	// The marker text from w:lvlText (empty when the level has none).
	readonly text: string
	readonly bullet: boolean
	readonly suffix: "tab" | "space" | "nothing"
	readonly alignment: string
	readonly pictureBullet: PictureBullet | undefined
}

// One counter set per abstract definition: every w:num referencing it continues the same sequence.
interface CounterSet {
	// Float64: incrementing past int32 must not wrap.
	readonly values: Float64Array
	// Whether each level has counted since it last (re)started.
	readonly active: Uint8Array
}

// Snapshots taken one after another share what did not change: one holds the sets counted since the snapshot
// before it (its parent; undefined: a set no longer counted) and refers to that one for the rest. A snapshot
// holds every set again once the chain behind it has held as many as there are, or is CHAIN_DEPTH long, so a
// chain costs memory in proportion to what changed and restoring walks a bounded number of snapshots. The sets
// it holds are never written again (the counters copy one before counting on with it).
const CHAIN_DEPTH = 64

export class CounterSnapshot {
	private readonly parent: CounterSnapshot | undefined
	private readonly changed: ReadonlyMap<number, CounterSet | undefined>
	readonly overridesApplied: ReadonlyMap<number, number>
	// Snapshots behind this one up to the one holding every set, and the sets they hold together.
	readonly depth: number
	readonly chained: number

	constructor(
		parent: CounterSnapshot | undefined,
		changed: ReadonlyMap<number, CounterSet | undefined>,
		overridesApplied: ReadonlyMap<number, number>
	) {
		this.parent = parent
		this.changed = changed
		this.overridesApplied = overridesApplied
		this.depth = parent === undefined ? 0 : parent.depth + 1
		this.chained = parent === undefined ? 0 : parent.chained + changed.size
	}

	// Every counter set, by abstract id.
	sets(): Map<number, CounterSet> {
		const seen = new Map(this.changed)

		for (let at = this.parent; at !== undefined; at = at.parent)
			for (const [id, set] of at.changed) if (!seen.has(id)) seen.set(id, set)

		const out = new Map<number, CounterSet>()

		for (const [id, set] of seen) if (set !== undefined) out.set(id, set)

		return out
	}
}

// Whether two snapshots count on alike.
export function sameCounts(a: CounterSnapshot | undefined, b: CounterSnapshot | undefined): boolean {
	if (a === b) return true
	if (a === undefined || b === undefined || a.overridesApplied.size !== b.overridesApplied.size) return false

	for (const [id, applied] of a.overridesApplied) if (b.overridesApplied.get(id) !== applied) return false

	const left = a.sets()
	const right = b.sets()

	if (left.size !== right.size) return false

	for (const [id, set] of left) {
		const other = right.get(id)

		if (other === undefined) return false
		if (other === set) continue

		for (let k = 0; k < LEVELS; k++) if (set.values[k] !== other.values[k] || set.active[k] !== other.active[k]) return false
	}

	return true
}

// What one `next(numId, …)` may change: its abstract definition's counter set and the num's applied start overrides
// (undefined: none yet).
export interface CounterSetSnapshot {
	readonly abstractId: number
	readonly numId: number
	readonly set: CounterSet | undefined
	readonly overridesApplied: number | undefined
}

// Counts list items in document order. Call `next` once for every numbered paragraph of a story, in
// order; use one instance per story that numbers on its own (the body, each text box...).
export class NumberingCounters {
	private numbering: Numbering
	private readonly sets = new Map<number, CounterSet>()
	// Per numId, a bit per level whose w:startOverride has been applied.
	private readonly overridesApplied = new Map<number, number>()
	// The last snapshot taken or restored (undefined: the next one holds every set), the sets counted since (the
	// counters' own copies: the others are the snapshot's) and whether start overrides were applied since.
	private last: CounterSnapshot | undefined
	private readonly dirty = new Set<number>()
	private overridesDirty = false

	constructor(numbering: Numbering) {
		this.numbering = numbering
	}

	// Counts with other definitions from now on (the counts so far stay).
	use(numbering: Numbering): void {
		this.numbering = numbering
	}

	reset(): void {
		this.sets.clear()
		this.overridesApplied.clear()
		this.last = undefined
		this.dirty.clear()
		this.overridesDirty = false
	}

	// The counting state, to continue from later (layout restarting at a page). What did not change since the
	// last snapshot is shared with it.
	snapshot(): CounterSnapshot {
		const last = this.last

		if (last !== undefined && this.dirty.size === 0 && !this.overridesDirty) return last

		const overrides = last !== undefined && !this.overridesDirty ? last.overridesApplied : new Map(this.overridesApplied)
		let snapshot: CounterSnapshot

		if (last === undefined || last.depth + 1 >= CHAIN_DEPTH || last.chained + this.dirty.size > this.sets.size)
			snapshot = new CounterSnapshot(undefined, new Map(this.sets), overrides)
		else {
			const changed = new Map<number, CounterSet | undefined>()

			for (const id of this.dirty) changed.set(id, this.sets.get(id))

			snapshot = new CounterSnapshot(last, changed, overrides)
		}

		this.last = snapshot
		this.dirty.clear()
		this.overridesDirty = false

		return snapshot
	}

	restore(snapshot: CounterSnapshot): void {
		this.sets.clear()

		for (const [id, set] of snapshot.sets()) this.sets.set(id, set)

		this.overridesApplied.clear()

		for (const [id, applied] of snapshot.overridesApplied) this.overridesApplied.set(id, applied)

		this.last = snapshot
		this.dirty.clear()
		this.overridesDirty = false
	}

	// The abstract definition whose counters `next(numId, ilvl)` counts with (undefined: it counts nothing).
	abstractIdOf(numId: number, ilvl: number): number | undefined {
		return this.numbering.level(numId, ilvl)?.abstractId
	}

	// The state `next(numId, …)` counting with `abstractId` may change, to put back with restoreSet.
	snapshotSet(abstractId: number, numId: number): CounterSetSnapshot {
		const set = this.sets.get(abstractId)

		return {
			abstractId,
			numId,
			set: set === undefined ? undefined : { values: set.values.slice(), active: set.active.slice() },
			overridesApplied: this.overridesApplied.get(numId)
		}
	}

	restoreSet(snapshot: CounterSetSnapshot): void {
		const set = snapshot.set

		if (set === undefined) this.sets.delete(snapshot.abstractId)
		else this.sets.set(snapshot.abstractId, { values: set.values.slice(), active: set.active.slice() })

		this.dirty.add(snapshot.abstractId)

		if (this.overridesApplied.get(snapshot.numId) === snapshot.overridesApplied) return
		if (snapshot.overridesApplied === undefined) this.overridesApplied.delete(snapshot.numId)
		else this.overridesApplied.set(snapshot.numId, snapshot.overridesApplied)

		this.overridesDirty = true
	}

	// `language`: the marker run's (the paragraph mark's resolved w:lang under the level's w:rPr, StyleResolver.listMarker),
	// which ordinal and number-word formats follow ("the run language", ST_NumberFormat); the level's own w:lang without.
	next(numId: number, ilvl: number, language?: string): ListMarker | undefined {
		const effective = this.numbering.level(numId, ilvl)

		if (effective === undefined) return undefined

		const level = effective.ilvl
		let set = this.sets.get(effective.abstractId)

		// A set a snapshot holds is copied before it counts on.
		if (set === undefined || !this.dirty.has(effective.abstractId)) {
			set =
				set === undefined
					? { values: new Float64Array(LEVELS), active: new Uint8Array(LEVELS) }
					: { values: set.values.slice(), active: set.active.slice() }
			this.sets.set(effective.abstractId, set)
			this.dirty.add(effective.abstractId)
		}

		// A w:num's start override restarts its level the first time that num reaches the level.
		if (effective.startOverridden) {
			const applied = this.overridesApplied.get(numId) ?? 0

			if ((applied & (1 << level)) === 0) {
				this.overridesApplied.set(numId, applied | (1 << level))
				this.overridesDirty = true
				set.active[level] = 0
			}
		}

		const value = set.active[level] === 1 ? (set.values[level] ?? 0) + 1 : effective.start

		set.values[level] = value
		set.active[level] = 1

		for (let deeper = level + 1; deeper < LEVELS; deeper++) {
			if (set.active[deeper] === 0) continue

			const restart = this.numbering.level(numId, deeper)?.level.restart

			// lvlRestart n restarts after levels 1..n (1-based) are used; 0 never restarts; a value that does
			// not name a higher level is ignored (§17.9.10).
			if (restart === undefined || restart >= deeper + 1 || (restart !== 0 && level <= restart - 1)) set.active[deeper] = 0
		}

		const definition = effective.level
		const bullet = definition.format === "bullet"

		return {
			numId,
			ilvl: level,
			level: definition,
			value,
			text: bullet ? (definition.text ?? "") : this.text(numId, level, value, set, definition, language),
			bullet,
			suffix: definition.suffix,
			alignment: definition.alignment,
			pictureBullet:
				definition.pictureBulletId === undefined ? undefined : this.numbering.pictureBullets.get(definition.pictureBulletId)
		}
	}

	// Expands %1..%9 in the level text: higher levels show their current value (their start when unused),
	// deeper levels show nothing. A legal (isLgl) level shows every number in decimal.
	private text(
		numId: number,
		level: number,
		value: number,
		set: CounterSet,
		definition: NumberingLevel,
		marker: string | undefined
	): string {
		const template = definition.text

		if (template === undefined || template.length === 0) return ""

		// The marker run's language, else the level's own (w:lang); English without one.
		const language = marker ?? definition.run.lang?.latin
		let out = ""
		let from = 0

		for (let at = template.indexOf("%"); at >= 0; at = template.indexOf("%", at + 1)) {
			const digit = template.charCodeAt(at + 1) - 48

			if (digit < 1 || digit > LEVELS) continue

			out += template.slice(from, at)
			from = at + 2

			const target = digit - 1

			if (target > level) continue

			let number = value
			let format = definition.format
			let customFormat = definition.customFormat

			if (target < level) {
				const ancestor = this.numbering.level(numId, target)

				number = set.active[target] === 1 ? (set.values[target] ?? 0) : (ancestor?.start ?? 0)
				format = ancestor?.level.format ?? "decimal"
				customFormat = ancestor?.level.customFormat
			}

			if (definition.legal && format !== "none" && format !== "bullet") {
				format = "decimal"
				customFormat = undefined
			}

			out += formatNumber(number, format, customFormat, language)
			at = from - 1
		}

		return out + template.slice(from)
	}
}
