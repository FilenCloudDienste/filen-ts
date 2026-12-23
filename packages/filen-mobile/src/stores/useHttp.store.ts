import { create } from "zustand"
import { subscribeWithSelector } from "zustand/middleware"
import type { AnyFile } from "@filen/sdk-rs"

export type HttpStore = {
	port: number | null
	getFileUrl: ((file: AnyFile) => string) | null
	// Audio players streaming from the provider: components/http.tsx keeps it up in the background until
	// there is none.
	activeAudioStreams: number
	setGetFileUrl: (fn: ((file: AnyFile) => string) | null) => void
	setPort: (port: number | null) => void
	// Returns the release.
	holdAudioStream: () => () => void
}

export const useHttpStore = create<HttpStore>()(
	subscribeWithSelector(set => ({
		port: null,
		getFileUrl: null,
		activeAudioStreams: 0,
		setGetFileUrl(fn) {
			set({ getFileUrl: fn })
		},
		setPort(port) {
			set({ port })
		},
		holdAudioStream() {
			set(state => ({ activeAudioStreams: state.activeAudioStreams + 1 }))

			return () => {
				set(state => ({ activeAudioStreams: state.activeAudioStreams - 1 }))
			}
		}
	}))
)

export default useHttpStore
