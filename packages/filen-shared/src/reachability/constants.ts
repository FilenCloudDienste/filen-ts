// "Online" means Filen answers, not that some internet exists: captive portals and gateway outages
// read as offline. The probe is one SDK request; real traffic is evidence first, so it is only sent
// when nothing else has proven the answer.
//
//  - timeoutMs bounds one probe, and a timeout COUNTS AS UNREACHABLE. The gateway is in Germany and
//    users are global: a working-but-slow route (congested 3G/4G, intercontinental latency) can
//    legitimately need many seconds, so this stays GENEROUS or slow connections flap offline.
//  - unreachableIntervalMs is the retry delay while offline or unverified, and since probes chain
//    (the next is scheduled only after the previous settles) it governs how fast a false flip heals.
//  - reachableIntervalMs is the idle re-check while online in the foreground with no socket. While
//    the socket is connected, or the app is in the background, there is no periodic probe at all.
//  - minGapMs spaces probes asked for by evidence (failed requests, a socket drop, a network change).
export const REACHABILITY_PROBE = {
	timeoutMs: 30_000,
	unreachableIntervalMs: 15_000,
	reachableIntervalMs: 60_000,
	minGapMs: 5_000
} as const
