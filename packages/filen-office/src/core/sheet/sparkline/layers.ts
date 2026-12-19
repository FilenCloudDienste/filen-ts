// What sparklines add to a tile: one small chart per entry (CellFlag.SPARKLINE marks the entries), its points already
// read from the cells it plots. A grid draws them (react/sheet/overlays/sparklines).

declare module "../protocol" {
	interface SheetTileLayerMap {
		readonly sparklines: {
			readonly entries: Uint16Array
			// SparklineKindCode per entry.
			readonly kinds: Uint8Array
			// SparklineFlag bits.
			readonly flags: Uint16Array
			// SPARKLINE_COLORS colours per entry (SparklineColor order), 0xRRGGBB, -1 for none.
			readonly colors: Int32Array
			// The line's width, points.
			readonly weights: Float32Array
			// The vertical axis's ends.
			readonly mins: Float64Array
			readonly maxs: Float64Array
			// Entry k's points are values[starts[k]] to values[starts[k + 1]], left to right; NaN for an empty cell left
			// as a gap (or spanned, SparklineFlag.SPAN).
			readonly starts: Uint32Array
			readonly values: Float64Array
			// Each point's place across the cell (0 to 1), for a group spread by dates; empty when every entry's points
			// are spread evenly.
			readonly positions: Float32Array
		}
	}
}

export const SparklineKindCode = { LINE: 0, COLUMN: 1, STACKED: 2 } as const

export const SparklineFlag = {
	MARKERS: 1 << 0,
	HIGH: 1 << 1,
	LOW: 1 << 2,
	FIRST: 1 << 3,
	LAST: 1 << 4,
	NEGATIVE: 1 << 5,
	// The horizontal axis is drawn (where zero is in the axis's range).
	AXIS: 1 << 6,
	// A line goes on over empty cells.
	SPAN: 1 << 7,
	// The entry's points are placed by `positions`.
	DATED: 1 << 8
} as const

export const SparklineColor = { SERIES: 0, NEGATIVE: 1, AXIS: 2, MARKERS: 3, FIRST: 4, LAST: 5, HIGH: 6, LOW: 7 } as const

export const SPARKLINE_COLORS = 8
