import { create } from "zustand"

export type IncomingShareStore = {
	process: boolean
	// The share screen exists, focused or under its directory picker: it takes every new share itself.
	screenMounted: boolean
	setProcess: (value: boolean) => void
	setScreenMounted: (value: boolean) => void
}

export const useIncomingShareStore = create<IncomingShareStore>(set => ({
	process: false,
	screenMounted: false,
	setProcess(value) {
		set({
			process: value
		})
	},
	setScreenMounted(value) {
		set({
			screenMounted: value
		})
	}
}))

export default useIncomingShareStore
