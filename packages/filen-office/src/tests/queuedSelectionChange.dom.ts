// happy-dom fires `selectionchange` synchronously inside every Selection call, but the Selection API queues it as a
// task. ProseMirror (1.43+) syncs the state selection to the DOM and reads the DOM selection back on that event, so a
// synchronous one re-enters its own write: it reads a half-written range (a backward selection comes back forward)
// or recurses until the stack runs out. This queues the event as browsers do, one per task however many changes it
// covers, until the returned function puts the synchronous dispatch back and drops a pending event.
export function queueSelectionChange(): () => void {
	const own = Object.getOwnPropertyDescriptor(document, "dispatchEvent")
	const dispatch = Reflect.get(document, "dispatchEvent") as Document["dispatchEvent"]
	let pending: ReturnType<typeof setTimeout> | undefined

	Reflect.set(document, "dispatchEvent", (event: Event): boolean => {
		if (event.type !== "selectionchange") return dispatch.call(document, event)

		pending ??= setTimeout(() => {
			pending = undefined
			dispatch.call(document, event)
		}, 0)

		return true
	})

	return () => {
		clearTimeout(pending)
		pending = undefined
		if (own === undefined) Reflect.deleteProperty(document, "dispatchEvent")
		else Object.defineProperty(document, "dispatchEvent", own)
	}
}
