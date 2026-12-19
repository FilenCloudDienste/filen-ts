// The syntax tree of one VBA or StarBasic module. The parser (parser.ts) builds it; the resolver binds names and
// applies the static refusals, so constructs that are refused or not
// supported (Declare, Implements, WithEvents, GoSub, file I/O) are still represented here instead of failing the
// parse. Every name is attacker text: `name` keeps the spelling for display and `key` is its lower-case form for
// lookups, which go through Maps and never use a name as a JS property key.
//
// Positions are 1-based; `col` counts UTF-16 code units from the start of the physical line.

export interface Position {
	readonly line: number
	readonly col: number
}

// The type characters of VBA: % Integer, & Long, ^ LongLong, ! Single, # Double, @ Currency, $ String.
export type TypeSuffix = "%" | "&" | "^" | "!" | "#" | "@" | "$"

export type NumberType = "integer" | "long" | "longlong" | "single" | "double" | "currency"

// A type name after `As`, `New` or `TypeOf … Is`, possibly qualified (`Scripting.Dictionary`, `Excel.Range`).
export interface TypeRef extends Position {
	readonly name: string
	// Lower-case, parts joined by ".".
	readonly key: string
	// `As String * n`.
	readonly stringLength: Expr | undefined
	// `As Long()` on a function or property return.
	readonly array: boolean
}

// ---------------------------------------------------------------------------------------------------------------
// Expressions

export interface NumberLiteral extends Position {
	readonly type: "number"
	readonly value: number
	readonly numberType: NumberType
}

export interface StringLiteral extends Position {
	readonly type: "string"
	readonly value: string
}

// `#…#`, as an OLE date serial.
export interface DateLiteral extends Position {
	readonly type: "date"
	readonly value: number
}

export interface ConstantLiteral extends Position {
	readonly type: "constant"
	readonly value: "true" | "false" | "nothing" | "empty" | "null"
}

export interface MeExpr extends Position {
	readonly type: "me"
}

export interface Identifier extends Position {
	readonly type: "ident"
	readonly name: string
	readonly key: string
	readonly suffix: TypeSuffix | undefined
	// `[Name]`: in Excel a bracketed name that resolves to nothing is an Evaluate shortcut (`[A1]`).
	readonly bracketed: boolean
}

// `object.name`; object is undefined inside `With` (`.name`).
export interface MemberExpr extends Position {
	readonly type: "member"
	readonly object: Expr | undefined
	readonly name: string
	readonly key: string
	readonly suffix: TypeSuffix | undefined
}

// `object!name`: the default member called with the name as a string. object is undefined inside `With`.
export interface BangExpr extends Position {
	readonly type: "bang"
	readonly object: Expr | undefined
	readonly name: string
}

// `target(args)`: a call or an array index; which one is decided by the resolver.
export interface IndexExpr extends Position {
	readonly type: "index"
	readonly target: Expr
	readonly args: readonly Argument[]
}

// `(expr)`: kept because a parenthesized argument is passed by value.
export interface ParenExpr extends Position {
	readonly type: "paren"
	readonly expr: Expr
}

export type UnaryOperator = "-" | "+" | "not"

export interface UnaryExpr extends Position {
	readonly type: "unary"
	readonly op: UnaryOperator
	readonly operand: Expr
}

export type ComparisonOperator = "=" | "<>" | "<" | ">" | "<=" | ">="

export type BinaryOperator =
	| "^"
	| "*"
	| "/"
	| "\\"
	| "mod"
	| "+"
	| "-"
	| "&"
	| ComparisonOperator
	| "like"
	| "is"
	| "and"
	| "or"
	| "xor"
	| "eqv"
	| "imp"

export interface BinaryExpr extends Position {
	readonly type: "binary"
	readonly op: BinaryOperator
	readonly left: Expr
	readonly right: Expr
}

export interface TypeOfExpr extends Position {
	readonly type: "typeOf"
	readonly expr: Expr
	readonly typeName: TypeRef
}

export interface NewExpr extends Position {
	readonly type: "new"
	readonly typeName: TypeRef
}

// Refused by the resolver (it only serves Declare callbacks).
export interface AddressOfExpr extends Position {
	readonly type: "addressOf"
	readonly name: TypeRef
}

// `#n` in a file function's arguments (`Input(1, #f)`); file I/O is refused at run time (error 70).
export interface FileNumberExpr extends Position {
	readonly type: "fileNumber"
	readonly expr: Expr
}

export type Expr =
	| NumberLiteral
	| StringLiteral
	| DateLiteral
	| ConstantLiteral
	| MeExpr
	| Identifier
	| MemberExpr
	| BangExpr
	| IndexExpr
	| ParenExpr
	| UnaryExpr
	| BinaryExpr
	| TypeOfExpr
	| NewExpr
	| AddressOfExpr
	| FileNumberExpr

// One argument of a call or index. value is undefined for an omitted argument (`f(a, , c)`).
export interface Argument extends Position {
	readonly name: string | undefined
	readonly key: string | undefined
	readonly value: Expr | undefined
	readonly byVal: boolean
}

// ---------------------------------------------------------------------------------------------------------------
// Declarations shared by modules and procedures

export interface ArrayBound {
	readonly lower: Expr | undefined
	readonly upper: Expr
}

export interface VariableDeclarator extends Position {
	readonly name: string
	readonly key: string
	readonly suffix: TypeSuffix | undefined
	// undefined: a scalar; empty: a dynamic array `x()`.
	readonly bounds: readonly ArrayBound[] | undefined
	readonly asType: TypeRef | undefined
	// `As New Class`.
	readonly isNew: boolean
	// Refused by the resolver for host objects.
	readonly withEvents: boolean
}

export type DeclarationScope = "dim" | "static" | "public" | "private" | "global" | "friend"

export interface VariableDeclaration extends Position {
	readonly type: "variables"
	readonly scope: DeclarationScope
	readonly variables: readonly VariableDeclarator[]
}

export interface ConstantDeclarator extends Position {
	readonly name: string
	readonly key: string
	readonly suffix: TypeSuffix | undefined
	readonly asType: TypeRef | undefined
	readonly value: Expr
}

export interface ConstantDeclaration extends Position {
	readonly type: "constants"
	// "dim" for a plain `Const`.
	readonly scope: DeclarationScope
	readonly constants: readonly ConstantDeclarator[]
}

// `#If … #ElseIf … #Else … #End If`. Every branch is kept, active or not, so the resolver can refuse a Declare in
// an inactive branch. cond is undefined for `#Else`.
export interface ConditionalBranch<T> extends Position {
	readonly cond: Expr | undefined
	readonly body: readonly T[]
}

export interface ConditionalBlock<T> extends Position {
	readonly type: "conditional"
	readonly branches: readonly ConditionalBranch<T>[]
}

export interface ConditionalConstant extends Position {
	readonly type: "conditionalConstant"
	readonly name: string
	readonly key: string
	readonly value: Expr
}

// ---------------------------------------------------------------------------------------------------------------
// Statements

export interface AssignStatement extends Position {
	readonly type: "assign"
	// `Set` (an object reference) rather than `Let` (a value).
	readonly set: boolean
	readonly target: Expr
	readonly value: Expr
}

// `Mid(s, start[, length]) = value` and its `$`/`B` forms.
export interface MidAssignStatement extends Position {
	readonly type: "midAssign"
	readonly bytes: boolean
	readonly target: Expr
	readonly start: Expr
	readonly length: Expr | undefined
	readonly value: Expr
}

export interface LSetStatement extends Position {
	readonly type: "lset" | "rset"
	readonly target: Expr
	readonly value: Expr
}

// A call: `Foo a, b`, `Call Foo(a, b)`, `obj.Method`, `Foo (a)` (one argument, passed by value as a ParenExpr).
export interface CallStatement extends Position {
	readonly type: "call"
	readonly callee: Expr
	readonly args: readonly Argument[]
	readonly explicit: boolean
}

export interface PrintItem {
	readonly expr: Expr | undefined
	readonly separator: ";" | "," | undefined
}

export interface DebugPrintStatement extends Position {
	readonly type: "debugPrint"
	readonly items: readonly PrintItem[]
}

export interface IfBranch extends Position {
	readonly cond: Expr
	readonly body: readonly Statement[]
}

export interface IfStatement extends Position {
	readonly type: "if"
	readonly branches: readonly IfBranch[]
	readonly elseBody: readonly Statement[] | undefined
	readonly singleLine: boolean
}

export type CaseTest =
	| { readonly kind: "value"; readonly value: Expr }
	| { readonly kind: "range"; readonly from: Expr; readonly to: Expr }
	| { readonly kind: "is"; readonly op: ComparisonOperator; readonly value: Expr }

export interface CaseClause extends Position {
	readonly tests: readonly CaseTest[]
	readonly body: readonly Statement[]
}

export interface SelectStatement extends Position {
	readonly type: "select"
	readonly subject: Expr
	readonly cases: readonly CaseClause[]
	readonly elseBody: readonly Statement[] | undefined
}

export interface ForStatement extends Position {
	readonly type: "for"
	readonly counter: Expr
	readonly from: Expr
	readonly to: Expr
	readonly step: Expr | undefined
	readonly body: readonly Statement[]
	// The variable after `Next`, when written.
	readonly next: Expr | undefined
}

export interface ForEachStatement extends Position {
	readonly type: "forEach"
	readonly element: Expr
	readonly collection: Expr
	readonly body: readonly Statement[]
	readonly next: Expr | undefined
}

export type LoopCondition = { readonly kind: "while" | "until"; readonly position: "pre" | "post"; readonly expr: Expr }

export interface DoStatement extends Position {
	readonly type: "do"
	readonly condition: LoopCondition | undefined
	readonly body: readonly Statement[]
}

export interface WhileStatement extends Position {
	readonly type: "while"
	readonly cond: Expr
	readonly body: readonly Statement[]
}

export interface WithStatement extends Position {
	readonly type: "with"
	readonly object: Expr
	readonly body: readonly Statement[]
}

export interface ExitStatement extends Position {
	readonly type: "exit"
	readonly what: "do" | "for" | "sub" | "function" | "property"
}

// A label: `name:` or a line number at the start of a line. key is the lower-case name or the number's digits.
export interface LabelStatement extends Position {
	readonly type: "label"
	readonly name: string
	readonly key: string
}

export interface GoToStatement extends Position {
	readonly type: "goto"
	readonly label: string
}

export type OnErrorAction =
	| { readonly kind: "goto"; readonly label: string }
	| { readonly kind: "resumeNext" }
	// `On Error GoTo 0`
	| { readonly kind: "disable" }
	// `On Error GoTo -1`
	| { readonly kind: "reset" }

export interface OnErrorStatement extends Position {
	readonly type: "onError"
	readonly action: OnErrorAction
}

export type ResumeTarget = { readonly kind: "same" } | { readonly kind: "next" } | { readonly kind: "label"; readonly label: string }

export interface ResumeStatement extends Position {
	readonly type: "resume"
	readonly target: ResumeTarget
}

export interface ReDimTarget extends Position {
	readonly target: Expr
	readonly bounds: readonly ArrayBound[]
	readonly asType: TypeRef | undefined
}

export interface ReDimStatement extends Position {
	readonly type: "redim"
	readonly preserve: boolean
	readonly targets: readonly ReDimTarget[]
}

export interface EraseStatement extends Position {
	readonly type: "erase"
	readonly targets: readonly Expr[]
}

// `Stop` ends the run; `End` ends it and resets the project state.
export interface StopStatement extends Position {
	readonly type: "stop" | "end"
}

// File I/O statements (`Open`, `Close`, `Print #`, `Line Input #`, `Name … As`, …): refused at run time with
// error 70. Their operands are never parsed or evaluated.
export interface RefusedStatement extends Position {
	readonly type: "refused"
	readonly statement: string
}

// Parsed but outside the supported language: `GoSub`, `Return`, `On … GoTo`, `On … GoSub`, `RaiseEvent`.
// Running one raises "Not supported in Filen".
export interface UnsupportedStatement extends Position {
	readonly type: "unsupported"
	readonly statement: string
}

export type Statement =
	| AssignStatement
	| MidAssignStatement
	| LSetStatement
	| CallStatement
	| DebugPrintStatement
	| IfStatement
	| SelectStatement
	| ForStatement
	| ForEachStatement
	| DoStatement
	| WhileStatement
	| WithStatement
	| ExitStatement
	| LabelStatement
	| GoToStatement
	| OnErrorStatement
	| ResumeStatement
	| ReDimStatement
	| EraseStatement
	| StopStatement
	| RefusedStatement
	| UnsupportedStatement
	| VariableDeclaration
	| ConstantDeclaration
	| ConditionalBlock<Statement>
	| ConditionalConstant

// ---------------------------------------------------------------------------------------------------------------
// Module items

export type Visibility = "public" | "private" | "friend" | "global"

export interface Parameter extends Position {
	readonly name: string
	readonly key: string
	readonly suffix: TypeSuffix | undefined
	readonly passing: "byRef" | "byVal" | undefined
	readonly optional: boolean
	readonly paramArray: boolean
	// `x()`.
	readonly array: boolean
	readonly asType: TypeRef | undefined
	readonly defaultValue: Expr | undefined
}

export type ProcedureKind = "sub" | "function" | "propertyGet" | "propertyLet" | "propertySet"

export interface ProcedureDeclaration extends Position {
	readonly type: "procedure"
	readonly kind: ProcedureKind
	readonly visibility: Visibility | undefined
	readonly isStatic: boolean
	readonly name: string
	readonly key: string
	readonly suffix: TypeSuffix | undefined
	readonly params: readonly Parameter[]
	readonly returnType: TypeRef | undefined
	readonly body: readonly Statement[]
	// The line of `End Sub`/`End Function`/`End Property`.
	readonly endLine: number
}

export interface OptionDeclaration extends Position {
	readonly type: "option"
	// Lower-case: explicit, base, compare, private, compatible, vbasupport, classmodule, …; validated by the resolver.
	readonly option: string
	// Lower-case argument: "0"/"1", "binary"/"text"/"database", "module".
	readonly value: string | undefined
}

export interface TypeMember extends Position {
	readonly name: string
	readonly key: string
	readonly bounds: readonly ArrayBound[] | undefined
	readonly asType: TypeRef | undefined
}

export interface TypeDeclaration extends Position {
	readonly type: "typeDecl"
	readonly visibility: Visibility | undefined
	readonly name: string
	readonly key: string
	readonly members: readonly TypeMember[]
}

export interface EnumMember extends Position {
	readonly name: string
	readonly key: string
	readonly value: Expr | undefined
}

export interface EnumDeclaration extends Position {
	readonly type: "enumDecl"
	readonly visibility: Visibility | undefined
	readonly name: string
	readonly key: string
	readonly members: readonly EnumMember[]
}

// `Declare [PtrSafe] Sub|Function name Lib "…"`: always refused by the resolver; the rest of the line is
// not parsed.
export interface DeclareDeclaration extends Position {
	readonly type: "declare"
	readonly visibility: Visibility | undefined
	readonly name: string
	readonly key: string
	readonly lib: string
	readonly alias: string | undefined
}

export interface ImplementsDeclaration extends Position {
	readonly type: "implements"
	readonly typeName: TypeRef
}

export interface EventDeclaration extends Position {
	readonly type: "event"
	readonly visibility: Visibility | undefined
	readonly name: string
	readonly key: string
	readonly params: readonly Parameter[]
}

export interface LetterRange {
	readonly from: string
	readonly to: string
}

// `DefInt A-Z` and the other Def* statements; keyword is the lower-case statement name.
export interface DefTypeDeclaration extends Position {
	readonly type: "defType"
	readonly keyword: string
	readonly ranges: readonly LetterRange[]
}

export type ModuleItem =
	| OptionDeclaration
	| ProcedureDeclaration
	| VariableDeclaration
	| ConstantDeclaration
	| TypeDeclaration
	| EnumDeclaration
	| DeclareDeclaration
	| ImplementsDeclaration
	| EventDeclaration
	| DefTypeDeclaration
	| ConditionalBlock<ModuleItem>
	| ConditionalConstant

export interface ModuleAst {
	readonly name: string
	readonly items: readonly ModuleItem[]
}
