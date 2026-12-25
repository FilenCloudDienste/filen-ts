// Value axis scaling: explicit c:scaling bounds where given, otherwise an automatic "nice" range close to
// what Office picks (zero-based when the data allows, steps of 1, 2 or 5 times a power of ten, headroom
// when the data touches the top).

export interface Scale {
	readonly min: number
	readonly max: number
	readonly major: number
	// Logarithm base, or 0 for a linear axis.
	readonly logBase: number
}

export interface ScaleRequest {
	readonly dataMin: number
	readonly dataMax: number
	readonly min: number | undefined
	readonly max: number | undefined
	readonly major: number | undefined
	readonly logBase: number
	// The most major intervals that fit the axis length.
	readonly maxIntervals: number
	// Percent-stacked data: the range is 0..1 (or -1..1) unless given.
	readonly percent: boolean
	// The smallest value above 0 (Infinity without one): a logarithmic axis whose data reaches 0 or below starts at 1,
	// or at this value when it is smaller.
	readonly dataPositiveMin?: number
}

function niceStep(span: number, intervals: number): number {
	if (!(span > 0) || !Number.isFinite(span)) return 1

	const raw = span / Math.max(1, intervals)
	const power = 10 ** Math.floor(Math.log10(raw))

	for (const factor of [1, 2, 5, 10]) {
		if (factor * power >= raw - 1e-12 * raw) return factor * power
	}

	return 10 * power
}

function roundTo(value: number, step: number): number {
	// Snaps away float noise (0.30000000000000004) relative to the step.
	const digits = Math.max(0, -Math.floor(Math.log10(step)) + 2)

	// toFixed takes at most 100 digits; smaller steps keep the noise.
	return digits > 100 ? value : Number(value.toFixed(digits))
}

export function computeScale(request: ScaleRequest): Scale {
	if (request.logBase > 1) return logScale(request)

	let low = request.dataMin
	let high = request.dataMax

	if (!Number.isFinite(low) || !Number.isFinite(high)) {
		low = 0
		high = 1
	}

	if (request.percent) {
		low = low < 0 ? -1 : 0
		high = high > 0 ? 1 : 0
	} else {
		// Zero-based unless the data sits in a narrow band far from zero.
		if (low >= 0 && (high === 0 || low < (high * 5) / 6)) low = 0
		if (high <= 0 && (low === 0 || high > (low * 5) / 6)) high = 0
	}

	if (request.min !== undefined) low = request.min
	if (request.max !== undefined) high = request.max
	if (high === low) {
		if (high === 0) high = 1
		else if (high > 0) low = request.min ?? 0
		else high = request.max ?? 0
	}

	if (high < low) [low, high] = [high, low]

	const major = request.major !== undefined && request.major > 0 ? request.major : niceStep(high - low, request.maxIntervals)
	let min = request.min ?? Math.floor(low / major + 1e-9) * major
	let max = request.max ?? Math.ceil(high / major - 1e-9) * major

	// Office leaves a step of headroom when the data comes within 5% of a step of the top (or bottom).
	if (request.max === undefined && !request.percent && request.dataMax > 0 && max - request.dataMax < major * 0.05) max += major
	if (request.min === undefined && !request.percent && request.dataMin < 0 && request.dataMin - min < major * 0.05) min -= major
	if (max <= min) max = min + major

	return { min: roundTo(min, major), max: roundTo(max, major), major, logBase: 0 }
}

function logScale(request: ScaleRequest): Scale {
	const base = request.logBase
	const positiveMin = request.dataMin > 0 ? request.dataMin : Math.min(1, request.dataPositiveMin ?? 1)
	const positiveMax = request.dataMax > 0 ? request.dataMax : base
	const min =
		request.min !== undefined && request.min > 0 ? request.min : base ** Math.floor(Math.log(positiveMin) / Math.log(base) + 1e-9)
	let max = request.max !== undefined && request.max > 0 ? request.max : base ** Math.ceil(Math.log(positiveMax) / Math.log(base) - 1e-9)

	if (max <= min) max = min * base

	return { min, max, major: request.major !== undefined && request.major > 1 ? request.major : base, logBase: base }
}

// Position of `value` along the scale as a fraction 0..1 (unclamped).
export function scaleFraction(scale: Scale, value: number): number {
	if (scale.logBase > 1) {
		if (!(value > 0)) return 0

		const low = Math.log(scale.min)

		return (Math.log(value) - low) / (Math.log(scale.max) - low)
	}

	return (value - scale.min) / (scale.max - scale.min)
}

// How far, in steps, a whole number of steps may fall short: computeScale rounds each bound to a hundredth of a step.
const STEP_TOLERANCE = 0.011

// Major tick values from min to max.
export function scaleTicks(scale: Scale): number[] {
	const out: number[] = []

	if (scale.logBase > 1) {
		for (let value = scale.min; value <= scale.max * (1 + 1e-9) && out.length < 200; value *= scale.major) out.push(value)

		return out
	}

	const count = Math.min(1000, Math.floor((scale.max - scale.min) / scale.major + STEP_TOLERANCE))

	for (let k = 0; k <= count; k++) out.push(roundTo(scale.min + k * scale.major, scale.major))

	return out
}

// Edges of the value bands between major ticks: the ticks, and the next one where the last is below max, so that the
// bands cover the whole axis.
export function scaleBandEdges(scale: Scale): number[] {
	const edges = scaleTicks(scale)
	const last = edges.at(-1) ?? scale.min

	if (scale.logBase > 1) {
		if (last < scale.max * (1 - 1e-9)) edges.push(last * scale.major)
	} else if (scale.max - last > scale.major * STEP_TOLERANCE) {
		edges.push(roundTo(last + scale.major, scale.major))
	}

	return edges
}

// Minor ticks one axis draws at most: beyond this they would merge into a band anyway.
const MAX_MINOR_TICKS = 2000

// Whether `value` sits on a major tick.
function onMajor(scale: Scale, value: number): boolean {
	const steps = scale.logBase > 1 ? Math.log(value / scale.min) / Math.log(scale.major) : (value - scale.min) / scale.major

	return Math.abs(steps - Math.round(steps)) < 1e-6
}

// Minor tick values between the major ones. A linear axis steps by `minor` (c:minorUnit; automatic is a fifth of the
// major unit, as Office picks it); a logarithmic one marks the multiples 2 to base - 1 of each power (every power
// when the base is above 10), as Office and LibreOffice draw them.
export function scaleMinorTicks(scale: Scale, minor: number | undefined): number[] {
	const out: number[] = []

	if (scale.logBase > 1) {
		const base = scale.logBase
		const multiples = base <= 10 ? Math.floor(base) - 1 : 1

		for (let power = scale.min; power < scale.max && out.length < MAX_MINOR_TICKS; power *= base) {
			for (let k = 1; k <= multiples; k++) {
				const value = power * k

				if (value > scale.min && value < scale.max * (1 - 1e-9) && !onMajor(scale, value)) out.push(value)
			}
		}

		return out
	}

	const step = minor !== undefined && minor > 0 ? minor : scale.major / 5

	if (!(step > 0) || step >= scale.major || (scale.max - scale.min) / step > MAX_MINOR_TICKS) return out

	const count = Math.floor((scale.max - scale.min) / step + 1e-9)

	for (let k = 1; k <= count; k++) {
		const value = roundTo(scale.min + k * step, step)

		if (value < scale.max && !onMajor(scale, value)) out.push(value)
	}

	return out
}
