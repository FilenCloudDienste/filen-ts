import { SimpleRangeValue, type HyperFormula } from "hyperformula"

// Arrays read more than once. The engine's operators write their results into an operand that is an array without cells
// of its own instead of a new one, taking it for a result nothing else reads. An array a defined name gives ({1,2,3},
// SEQUENCE(3)) is handed as the same object to every formula reading the name, and one a LET name or LAMBDA parameter
// holds to every use of it: =Weights*2 would double Weights itself. Such an array is marked, and an operator is given a
// copy of it, made only there: everything else reads the array as it is.

const held = new WeakSet<SimpleRangeValue>()

// `value`, never written into from now on when it is an array.
export function holdArray<T>(value: T): T {
	if (value instanceof SimpleRangeValue && value.isAdHoc()) held.add(value)

	return value
}

function operand(value: unknown): unknown {
	return value instanceof SimpleRangeValue && held.has(value) ? SimpleRangeValue.onlyValues(value.data.map(row => [...row])) : value
}

type Operate = (this: unknown, operation: unknown, left: unknown, right: unknown, state: { readonly arraysFlag: boolean }) => unknown

// Wraps the operators of `engine`'s interpreter class (HyperFormula is pinned exactly), once.
export function installHeldArrays(engine: HyperFormula): void {
	const { interpreter } = engine.evaluator as unknown as { readonly interpreter: object }
	const prototype = Object.getPrototypeOf(interpreter) as { binaryRangeWrapper?: Operate }
	const operate = prototype.binaryRangeWrapper

	if (typeof operate !== "function") throw new Error("spreadsheet: no engine operators")

	prototype.binaryRangeWrapper = function (operation, left, right, state) {
		return state.arraysFlag
			? operate.call(this, operation, operand(left), operand(right), state)
			: operate.call(this, operation, left, right, state)
	}
}
