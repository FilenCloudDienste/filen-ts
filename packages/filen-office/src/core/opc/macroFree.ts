import type { ContentTypes } from "./contentTypes"
import { partKey, relationshipsPartName } from "./partNames"
import type { Relationship, Relationships } from "./relationships"

// Content types of a VBA project and the parts it relates ([MS-OFFMACRO2]): vbaProject, vbaProjectSignature*,
// vbaData.
const VBA_CONTENT_TYPE = /vbaProject|vbaData/iu

// Whether a relationship relates a VBA project: its type's last segment, under any namespace, so a project is
// found however its relationship type is spelled. An external one counts too: a macro-free copy drops it.
export function isVbaProjectRelationship(relationship: Relationship): boolean {
	return relationship.type.slice(relationship.type.lastIndexOf("/") + 1) === "vbaProject"
}

export interface MacroFreeInput {
	// Part key (partKey) of the part that relates the projects: the package's main part.
	readonly main: string
	// Internal relationships by the key of the part that holds them ("" the package's). When the main part relates
	// a project, every part's relationships must be here: what else relates a part decides whether it stays.
	readonly related: ReadonlyMap<string, Relationships>
	// The key of every part in the package.
	readonly partKeys: Iterable<string>
	readonly types: ContentTypes
	// Parts whose content type the caller writes as an Override of their own: they rely on no Default.
	readonly overridden?: ReadonlySet<string>
}

export type MacroFreePlan =
	| {
			readonly ok: true
			// The main part's relationships to its projects: the caller drops them from the main part's .rels.
			readonly projects: readonly Relationship[]
			// Keys of the parts to leave out: what only the projects reach, and their .rels parts.
			readonly removed: ReadonlySet<string>
			// Content-type edits (see editContentTypes): the Overrides of removed parts, and the Defaults typing VBA
			// parts that no part left relies on (one without an Override).
			readonly removeOverrideKeys: readonly string[]
			readonly removeDefaultKeys: readonly string[]
	  }
	// A project reaches the main part, the content types or a .rels part: no macro-free copy can be made.
	| { readonly ok: false; readonly part: string }

const CONTENT_TYPES_KEY = "[content_types].xml"

// What a copy of an OPC package without its VBA projects leaves out. The projects are the main part's vbaProject
// relationships; the parts they reach (signatures, vbaData, keymaps), transitively, go with them unless a part
// outside them relates the same part too. Pure: the caller has read the relationships and content types.
export function macroFreePlan(input: MacroFreeInput): MacroFreePlan {
	const { main, related, types } = input
	const projects = (related.get(main)?.all ?? []).filter(isVbaProjectRelationship)
	const targets = (relationships: Relationships | undefined): string[] =>
		(relationships?.all ?? []).flatMap(item => (item.external || item.partName === undefined ? [] : [partKey(item.partName)]))
	const reached = new Set<string>()

	for (const project of projects) {
		if (project.external || project.partName === undefined) continue

		const stack = [partKey(project.partName)]

		for (let name = stack.pop(); name !== undefined; name = stack.pop()) {
			if (reached.has(name)) continue
			if (name === main || name === CONTENT_TYPES_KEY || name.endsWith(".rels")) return { ok: false, part: name }

			reached.add(name)

			for (const target of targets(related.get(name))) stack.push(target)
		}
	}

	// Kept: what a part outside the projects relates, the main part's project relationships aside, and transitively
	// what a kept part relates, so no part left keeps a relationship to a removed one.
	const kept = new Set<string>()
	const pending: string[] = []

	for (const [owner, relationships] of related) {
		if (reached.has(owner)) continue

		for (const item of relationships.all)
			if (!item.external && item.partName !== undefined && !(owner === main && isVbaProjectRelationship(item)))
				pending.push(partKey(item.partName))
	}

	for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
		if (kept.has(name)) continue

		kept.add(name)

		// A part outside the projects already queued its targets above.
		if (reached.has(name)) for (const target of targets(related.get(name))) pending.push(target)
	}

	const removed = new Set<string>()

	for (const name of reached)
		if (!kept.has(name)) {
			removed.add(name)
			removed.add(relationshipsPartName(name))
		}

	// Extensions parts left rely on: a part with no Override of its own is typed by its extension's Default.
	const relied = new Set<string>()

	for (const key of input.partKeys) {
		if (removed.has(key) || types.overrides.has(key) || input.overridden?.has(key) === true) continue

		const dot = key.lastIndexOf(".")

		if (dot > key.lastIndexOf("/")) relied.add(key.slice(dot + 1))
	}

	return {
		ok: true,
		projects,
		removed,
		removeOverrideKeys: [...types.overrides.keys()].filter(key => removed.has(key)),
		removeDefaultKeys: [...types.defaults].flatMap(([extension, type]) =>
			VBA_CONTENT_TYPE.test(type) && !relied.has(extension) ? [extension] : []
		)
	}
}
