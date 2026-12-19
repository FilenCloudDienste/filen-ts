// Camera presets (ST_PresetCameraType, §20.1.10.47) as the rotations Office shows for them, in 60000ths of a degree
// (x, y, z, applied z first, then y, then x), with the oblique ones' depth slant: the side the depth recedes to
// (fractions of the box from its centre) and the share of the depth it shows (percent). Perspective presets carry
// `perspective`.
export interface CameraPreset {
	readonly x: number
	readonly y: number
	readonly z: number
	readonly slant?: readonly [number, number, number]
	readonly perspective?: true
}

const ISO = (x: number, y: number, z: number = 0): CameraPreset => ({ x, y, z })
const PERSPECTIVE = (x: number, y: number, z: number = 0): CameraPreset => ({ x, y, z, perspective: true })
const OBLIQUE = (ox: number, oy: number, share: number, perspective: boolean = false): CameraPreset => ({
	x: 0,
	y: 0,
	z: 0,
	slant: [ox, oy, share],
	...(perspective ? { perspective: true as const } : {})
})

export const CAMERAS: ReadonlyMap<string, CameraPreset> = new Map([
	["isometricBottomDown", ISO(2124000, 18882000, 17988000)],
	["isometricBottomUp", ISO(2124000, 2718000, 3612000)],
	["isometricLeftDown", ISO(2100000, 2700000)],
	["isometricLeftUp", ISO(19500000, 2700000)],
	["isometricOffAxis1Left", ISO(1080000, 3840000)],
	["isometricOffAxis1Right", ISO(1080000, 20040000)],
	["isometricOffAxis1Top", ISO(18078000, 18390000, 3456000)],
	["isometricOffAxis2Left", ISO(1080000, 1560000)],
	["isometricOffAxis2Right", ISO(1080000, 17760000)],
	["isometricOffAxis2Top", ISO(18078000, 3210000, 18144000)],
	["isometricOffAxis3Bottom", ISO(3522000, 18390000, 18144000)],
	["isometricOffAxis3Left", ISO(20520000, 3840000)],
	["isometricOffAxis3Right", ISO(20520000, 20040000)],
	["isometricOffAxis4Bottom", ISO(3522000, 3210000, 3456000)],
	["isometricOffAxis4Left", ISO(20520000, 1560000)],
	["isometricOffAxis4Right", ISO(20520000, 17760000)],
	["isometricRightDown", ISO(19500000, 18900000)],
	["isometricRightUp", ISO(2100000, 18900000)],
	["isometricTopDown", ISO(19476000, 2718000, 17988000)],
	["isometricTopUp", ISO(19476000, 18882000, 3612000)],
	["legacyObliqueBottom", OBLIQUE(0, 0.5, 50)],
	["legacyObliqueBottomLeft", OBLIQUE(-0.5, 0.5, 50)],
	["legacyObliqueBottomRight", OBLIQUE(0.5, 0.5, 50)],
	["legacyObliqueFront", ISO(0, 0)],
	["legacyObliqueLeft", OBLIQUE(-0.5, 0, 50)],
	["legacyObliqueRight", OBLIQUE(0.5, 0, 50)],
	["legacyObliqueTop", OBLIQUE(0, -0.5, 50)],
	["legacyObliqueTopLeft", OBLIQUE(-0.5, -0.5, 50)],
	["legacyObliqueTopRight", OBLIQUE(0.5, -0.5, 50)],
	["legacyPerspectiveBottom", OBLIQUE(0, 0.5, 50, true)],
	["legacyPerspectiveBottomLeft", OBLIQUE(-0.5, 0.5, 50, true)],
	["legacyPerspectiveBottomRight", OBLIQUE(0.5, 0.5, 50, true)],
	["legacyPerspectiveFront", PERSPECTIVE(0, 0)],
	["legacyPerspectiveLeft", OBLIQUE(-0.5, 0, 50, true)],
	["legacyPerspectiveRight", OBLIQUE(0.5, 0, 50, true)],
	["legacyPerspectiveTop", OBLIQUE(0, -0.5, 50, true)],
	["legacyPerspectiveTopLeft", OBLIQUE(-0.5, -0.5, 50, true)],
	["legacyPerspectiveTopRight", OBLIQUE(0.5, -0.5, 50, true)],
	["obliqueBottom", OBLIQUE(0, 0.5, 30)],
	["obliqueBottomLeft", OBLIQUE(-0.5, 0.5, 30)],
	["obliqueBottomRight", OBLIQUE(0.5, 0.5, 30)],
	["obliqueLeft", OBLIQUE(-0.5, 0, 30)],
	["obliqueRight", OBLIQUE(0.5, 0, 30)],
	["obliqueTop", OBLIQUE(0, -0.5, 30)],
	["obliqueTopLeft", OBLIQUE(-0.5, -0.5, 30)],
	["obliqueTopRight", OBLIQUE(0.5, -0.5, 30)],
	["orthographicFront", ISO(0, 0)],
	["perspectiveAbove", PERSPECTIVE(20400000, 0)],
	["perspectiveAboveLeftFacing", PERSPECTIVE(2358000, 858000, 20466000)],
	["perspectiveAboveRightFacing", PERSPECTIVE(2358000, 20742000, 1134000)],
	["perspectiveBelow", PERSPECTIVE(1200000, 0)],
	["perspectiveContrastingLeftFacing", PERSPECTIVE(624000, 2634000, 21384000)],
	["perspectiveContrastingRightFacing", PERSPECTIVE(624000, 18966000, 216000)],
	["perspectiveFront", PERSPECTIVE(0, 0)],
	["perspectiveHeroicExtremeLeftFacing", PERSPECTIVE(486000, 2070000, 21426000)],
	["perspectiveHeroicExtremeRightFacing", PERSPECTIVE(486000, 19530000, 174000)],
	["perspectiveHeroicLeftFacing", PERSPECTIVE(20940000, 858000, 156000)],
	["perspectiveHeroicRightFacing", PERSPECTIVE(20940000, 20742000, 21444000)],
	["perspectiveLeft", PERSPECTIVE(0, 1200000)],
	["perspectiveRelaxed", PERSPECTIVE(18576000, 0)],
	["perspectiveRelaxedModerately", PERSPECTIVE(19488000, 0)],
	["perspectiveRight", PERSPECTIVE(0, 20400000)]
])

// Whether a camera preset turns the plane (any rotation); the front ones and the oblique ones (which only slant the
// depth) show it face on.
export function presetTurns(preset: CameraPreset): boolean {
	return preset.x % 21600000 !== 0 || preset.y % 21600000 !== 0 || preset.z % 21600000 !== 0
}

// a:bevelT's and a:bevelB's defaults (§20.1.5.2, §20.1.5.1): 6 pt wide and high.
export const BEVEL_DEFAULT = 76200
// The shortest extrusion depth drawn, px.
export const MIN_DEPTH = 0.25
