import { create } from "zustand"
import type { ChatParticipant } from "@filen/sdk-rs"
import { pruneSelection, toggleInArray } from "@filen/shared"

export type ChatParticipantsStore = {
	selectedChatParticipants: ChatParticipant[]
	toggleSelectedChatParticipant: (participant: ChatParticipant) => void
	// Drops the selected participants that fail `keep` (participants that left).
	pruneSelectedChatParticipants: (keep: (participant: ChatParticipant) => boolean) => void
	clearSelectedChatParticipants: () => void
	selectAllChatParticipants: (participants: ChatParticipant[]) => void
}

const participantId = (p: ChatParticipant) => p.userId.toString()

export const useChatParticipantsStore = create<ChatParticipantsStore>(set => ({
	selectedChatParticipants: [],
	toggleSelectedChatParticipant(participant) {
		set(state => ({
			selectedChatParticipants: toggleInArray(state.selectedChatParticipants, participant, participantId)
		}))
	},
	pruneSelectedChatParticipants(keep) {
		set(state => {
			const selectedChatParticipants = pruneSelection(state.selectedChatParticipants, keep)

			return selectedChatParticipants === state.selectedChatParticipants ? state : { selectedChatParticipants }
		})
	},
	clearSelectedChatParticipants() {
		set({ selectedChatParticipants: [] })
	},
	selectAllChatParticipants(participants) {
		set({ selectedChatParticipants: participants })
	}
}))

export default useChatParticipantsStore
