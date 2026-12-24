// Bytes `start` to `end` of a file whose first bytes are `head`: from the head as far as it reaches (a view of it), the
// rest read from its end on, so no block of the file is fetched twice.
export async function headedRange(
	head: Uint8Array,
	start: number,
	end: number,
	read: (start: number, end: number) => Promise<Uint8Array>
): Promise<Uint8Array> {
	if (end <= head.length) {
		return head.subarray(start, end)
	}

	if (start >= head.length) {
		return await read(start, end)
	}

	const held = head.subarray(start)
	const rest = await read(head.length, end)
	const bytes = new Uint8Array(held.length + rest.length)

	bytes.set(held)
	bytes.set(rest, held.length)

	return bytes
}
