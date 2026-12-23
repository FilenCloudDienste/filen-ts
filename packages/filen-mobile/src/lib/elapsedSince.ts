// Time since a Date.now() timestamp, for security windows ("came back within N ms"). Whoever holds the unlocked phone
// can set its clock back, so a timestamp in the future counts as an endless wait and never as a short one.
export function elapsedSince(timestamp: number, now: number): number {
	return now < timestamp ? Number.POSITIVE_INFINITY : now - timestamp
}
