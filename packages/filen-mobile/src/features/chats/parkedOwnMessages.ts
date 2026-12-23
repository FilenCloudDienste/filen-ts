import type { ChatMessage } from "@filen/sdk-rs"
import { createParkedEchoes } from "@filen/shared/parkedEchoes"

// Own messages whose socket echo socketHandlers.ts holds back. Its own module, as chats.ts reaches it too.
const parkedOwnMessages = createParkedEchoes<ChatMessage>({
	uuidOf: message => message.inner.uuid,
	chatOf: message => message.chat
})

export default parkedOwnMessages
