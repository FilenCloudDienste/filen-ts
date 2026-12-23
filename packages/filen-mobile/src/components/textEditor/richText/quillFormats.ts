import type { ListType, Mixed } from "@/components/textEditor/richText/dom"

export type ListKind = "ordered" | "bullet" | "checklist"

// The one kind of list a selection holds, null for none or several. Checked and unchecked items are the same kind.
export function listKind(value: Mixed<ListType> | undefined): ListKind | null {
	const [first, ...rest] = (Array.isArray(value) ? value : value ? [value] : []).map(
		(item): ListKind => (item === "checked" || item === "unchecked" ? "checklist" : item)
	)

	return first !== undefined && rest.every(kind => kind === first) ? first : null
}

// The value for Quill's format("list", …): the active kind turns off, any other replaces what is there.
export function nextListValue(current: Mixed<ListType> | undefined, requested: ListKind): ListType | false {
	if (listKind(current) === requested) {
		return false
	}

	return requested === "checklist" ? "unchecked" : requested
}
