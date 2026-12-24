// The server takes a message as at most this many bytes of ciphertext: a prefix of up to 27 characters, then the
// base64 of the JSON `{"message":"…"}` and its 16-byte tag.
const MAX_ENCRYPTED_CHAT_MESSAGE_BYTES = 65_535
const MAX_CHAT_MESSAGE_JSON_BYTES = Math.floor((MAX_ENCRYPTED_CHAT_MESSAGE_BYTES - 27) / 4) * 3 - 16

// The most plain ASCII characters a message can have; other characters, and those JSON escapes, count for more.
export const MAX_CHAT_MESSAGE_LENGTH = MAX_CHAT_MESSAGE_JSON_BYTES - '{"message":""}'.length

// UTF-8 bytes of a code unit in a JSON string: 2 for `"`, `\` and \b \t \n \f \r, 6 for \uXXXX escapes (other control
// characters and lone surrogates).
function jsonBytes(code: number): number {
	if (code < 0x20) {
		return code >= 0x08 && code <= 0x0d && code !== 0x0b ? 2 : 6
	}

	if (code < 0x80) {
		return code === 0x22 || code === 0x5c ? 2 : 1
	}

	if (code < 0x800) {
		return 2
	}

	return code >= 0xd800 && code <= 0xdfff ? 6 : 3
}

// How many plain characters still fit after the text, or, negative, how many characters at its end do not fit. Measures
// the trimmed text, which is what is sent. Stops at the limit and allocates nothing, so it can run on every keystroke.
export function chatMessageRoom(text: string): number {
	const message = text.trim()
	let room = MAX_CHAT_MESSAGE_LENGTH

	for (let i = 0; i < message.length; i++) {
		const code = message.charCodeAt(i)
		const pair = code >= 0xd800 && code <= 0xdbff && (message.charCodeAt(i + 1) & 0xfc00) === 0xdc00
		const bytes = pair ? 4 : jsonBytes(code)

		if (bytes > room) {
			return i - message.length
		}

		room -= bytes

		if (pair) {
			i++
		}
	}

	return room
}

// Whether the server would refuse this message. A UTF-16 unit is at most 6 bytes of JSON, so its length alone decides
// for all but long text.
export function exceedsChatMessageLimit(text: string): boolean {
	return text.length * 6 > MAX_CHAT_MESSAGE_LENGTH && chatMessageRoom(text) < 0
}
