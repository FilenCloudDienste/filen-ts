// Presets drawn from the box's top-left to its bottom-right corner (ECMA-376 Part 1 §20.1.10.56 ST_ShapeType: line
// and the connectors).
export const LINE_PRESETS: ReadonlySet<string> = new Set([
	"line",
	"straightConnector1",
	"bentConnector2",
	"bentConnector3",
	"bentConnector4",
	"bentConnector5",
	"curvedConnector2",
	"curvedConnector3",
	"curvedConnector4",
	"curvedConnector5"
])
