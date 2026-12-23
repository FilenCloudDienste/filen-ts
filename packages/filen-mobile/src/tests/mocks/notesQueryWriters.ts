import { type Mock } from "vitest"
import { type Note } from "@/types"

// notesQueryPatch calls notesQueryUpdate inside its own module, so a test that mocks that module
// routes it through its notesQueryUpdate spy with this.
export function notesQueryWriters(update: Mock) {
	return {
		notesQueryPatch: (uuid: string, patch: (live: Note) => Partial<Note>) => {
			update({
				updater: (prev: Note[]) =>
					prev.map(n =>
						n.uuid === uuid
							? {
									...n,
									...patch(n)
								}
							: n
					)
			})
		}
	}
}
