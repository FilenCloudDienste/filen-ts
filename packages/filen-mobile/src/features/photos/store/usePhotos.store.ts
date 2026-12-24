import { create } from "zustand"

export type PhotosStore = {
	// Index into the grid's current photos. It can point past them until the list reports again after they shrank.
	firstVisibleIndex: number | null
	setFirstVisibleIndex: (firstVisibleIndex: number | null) => void
}

export const usePhotosStore = create<PhotosStore>(set => ({
	firstVisibleIndex: null,
	setFirstVisibleIndex(firstVisibleIndex) {
		set({
			firstVisibleIndex
		})
	}
}))

export default usePhotosStore
