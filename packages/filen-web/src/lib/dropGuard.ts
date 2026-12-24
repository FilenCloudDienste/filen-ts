// A drop no handler takes makes the browser open what was dropped — a file or a link replaces the app.
// Cancelled page-wide, after every drop zone has had its turn, except where the browser or an editor takes it.
const FILE_INPUT = "input[type='file']"
const TEXT_FIELD = "input, textarea"

// A part that is not editable, inside an editor (a code editor's line numbers) or not (a read-only one), takes nothing.
function inEditor(target: Element): boolean {
	const host = target.closest("[contenteditable]")

	return host !== null && host.getAttribute("contenteditable") !== "false"
}

function isNativeDrop(event: DragEvent): boolean {
	if (!(event.target instanceof Element)) {
		return false
	}

	const inField = event.target.closest(TEXT_FIELD) !== null

	// Dropping text or a link into a field or an editor is the native behaviour.
	if (event.dataTransfer?.types.includes("Files") !== true) {
		return inField || inEditor(event.target)
	}

	if (event.target.closest(FILE_INPUT) !== null) {
		return true
	}

	// A text field takes no files. An editor may, in its own drop handler, which a cancelled dragover would keep from
	// running; a drop it did not take is cancelled like any other.
	return event.type === "dragover" && !inField && inEditor(event.target)
}

function cancelStrayDrop(event: DragEvent): void {
	if (event.defaultPrevented || isNativeDrop(event)) {
		return
	}

	event.preventDefault()

	// Shows the no-drop cursor where nothing takes the drop.
	if (event.type === "dragover" && event.dataTransfer !== null) {
		event.dataTransfer.dropEffect = "none"
	}
}

export function guardStrayDrops(): () => void {
	window.addEventListener("dragover", cancelStrayDrop)
	window.addEventListener("drop", cancelStrayDrop)

	return () => {
		window.removeEventListener("dragover", cancelStrayDrop)
		window.removeEventListener("drop", cancelStrayDrop)
	}
}
