// A picture an edit added, before a save gives it a part: the writer names it by a placeholder relationship
// id ("filenMediaN", N its handle in the editor's media store) and the layout of edits resolves that id to a
// part "media/filen-media-N" next to the part naming it, read from the media store.

export const PENDING_MEDIA = "filenMedia"

// Every placeholder relationship id in a written part.
export const PENDING_MEDIA_IDS = /filenMedia\d+/g

const PENDING_PART = /\/media\/filen-media-(\d+)$/

// The placeholder relationship id of media `handle`.
export function pendingMediaRelationship(handle: number): string {
	return `${PENDING_MEDIA}${String(handle)}`
}

// The target, relative to the naming part's folder, a placeholder relationship id resolves to.
export function pendingMediaTarget(relationshipId: string): string {
	return `media/filen-media-${relationshipId.slice(PENDING_MEDIA.length)}`
}

// The media handle of a pending picture's part name, if it names one.
export function pendingMediaHandle(partName: string): number | undefined {
	const handle = PENDING_PART.exec(partName)?.[1]

	return handle === undefined ? undefined : Number(handle)
}
