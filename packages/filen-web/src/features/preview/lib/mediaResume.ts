// Where a media element that replaces another goes on from.
export interface MediaResume {
	time: number
	play: boolean
}

export const FROM_START: MediaResume = { time: 0, play: false }

export function mediaResumeOf(element: HTMLMediaElement): MediaResume {
	return { time: element.currentTime, play: !element.paused }
}

// Applied once per element, before its metadata is there: the element then starts loading at that time.
export function resumeMedia(element: HTMLMediaElement, resume: MediaResume): void {
	if (resume.time > 0) {
		element.currentTime = resume.time
	}

	if (resume.play) {
		void element.play().catch(() => undefined)
	}
}
