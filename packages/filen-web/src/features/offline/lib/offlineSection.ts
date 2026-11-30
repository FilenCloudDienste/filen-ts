// Marks the "Also available offline" section merged into a Drive listing: its keys are its own, never Drive's
// selection's or cursor's (the section keeps Drive's selection under it, so a key there must not act on it).
export const OFFLINE_SECTION_ATTRIBUTE = "data-offline-section"

export function fromOfflineSection(event: Event): boolean {
	return event.target instanceof Element && event.target.closest(`[${OFFLINE_SECTION_ATTRIBUTE}]`) !== null
}
