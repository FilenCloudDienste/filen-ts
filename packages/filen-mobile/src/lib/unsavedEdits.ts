let holders = 0

// Whether a mounted screen holds edits it would ask about before closing.
export function hasUnsavedEdits(): boolean {
	return holders > 0
}

// Counts one screen in until the returned release runs, once.
export function holdUnsavedEdits(): () => void {
	holders++

	return () => {
		holders--
	}
}
