// Whether a page column can scroll further up (back) or down (forward). Where it cannot, stepping a page that way
// moves nothing: the viewers turn their page steps that way off.
export interface ScrollRoom {
	readonly back: boolean
	readonly forward: boolean
}

// Before the column is measured: nothing is held back.
export const SCROLL_ROOM_ANY: ScrollRoom = { back: true, forward: true }

// A scroll position a fraction of a pixel short of an end (a zoomed or high-DPI layout) is at that end.
const END_SLACK_PX = 1

export function scrollRoom(scrollTop: number, clientHeight: number, scrollHeight: number): ScrollRoom {
	return { back: scrollTop > END_SLACK_PX, forward: scrollTop + clientHeight < scrollHeight - END_SLACK_PX }
}

export function sameScrollRoom(a: ScrollRoom, b: ScrollRoom): boolean {
	return a.back === b.back && a.forward === b.forward
}
