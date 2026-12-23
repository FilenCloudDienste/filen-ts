// @vitest-environment happy-dom

import { vi, describe, it, expect, afterEach } from "vitest"
import { cleanup, render } from "@testing-library/react"
import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { type ReactNode } from "react"
import ts from "typescript"

vi.mock("@filen/shared", () => ({ cn: (...classes: unknown[]) => classes.filter(Boolean).join(" ") }))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("react-native", () => ({
	Platform: { OS: "ios", select: (options: { ios?: unknown; default?: unknown }) => options.ios ?? options.default },
	ActivityIndicator: () => null
}))
vi.mock("expo-router", () => ({ Stack: { Screen: () => null } }))
vi.mock("@/hooks/useResolveClassNames", () => ({ useResolveClassNames: () => ({ color: "#000" }) }))
vi.mock("@/components/ui/view", () => ({ View: ({ children }: { children?: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/ui/text", () => ({ default: () => null }))
vi.mock("@/components/ui/menu", () => ({ default: ({ children }: { children?: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/ui/pressables", () => ({
	PressableScale: ({ accessibilityLabel }: { accessibilityLabel?: string }) => <button aria-label={accessibilityLabel} />
}))
vi.mock("@expo/vector-icons/Ionicons", () => ({ default: () => null }))

import { HeaderLeftRightWrapper, type HeaderItem } from "@/components/ui/header"

const SRC = join(import.meta.dirname, "..")

type IconItem = {
	site: string
	type: "button" | "menu"
	icon: string
	labelled: boolean
}

function propertyOf(object: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
	return object.properties.find(
		(property): property is ts.PropertyAssignment =>
			ts.isPropertyAssignment(property) && ts.isIdentifier(property.name) && property.name.text === name
	)?.initializer
}

function objectOf(object: ts.ObjectLiteralExpression, name: string): ts.ObjectLiteralExpression | undefined {
	const value = propertyOf(object, name)

	return value && ts.isObjectLiteralExpression(value) ? value : undefined
}

// Every string the expression can evaluate to: `history ? "close" : "chevron-back-outline"` holds two icons.
function iconNames(expression: ts.Expression | undefined): string[] {
	if (!expression) {
		return []
	}

	if (ts.isStringLiteral(expression)) {
		return [expression.text]
	}

	if (ts.isConditionalExpression(expression)) {
		return [...iconNames(expression.whenTrue), ...iconNames(expression.whenFalse)]
	}

	return ts.isBinaryExpression(expression) ? iconNames(expression.right) : []
}

function iconItemsIn(file: string): IconItem[] {
	const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
	const items: IconItem[] = []

	const visit = (node: ts.Node): void => {
		if (ts.isObjectLiteralExpression(node)) {
			const type = propertyOf(node, "type")
			const icon = objectOf(node, "icon")

			if (type && ts.isStringLiteral(type) && (type.text === "button" || type.text === "menu") && icon) {
				const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1
				// A menu's `props` configure the menu; its trigger takes `triggerProps`.
				const trigger = objectOf(node, type.text === "menu" ? "triggerProps" : "props")

				for (const name of iconNames(propertyOf(icon, "name"))) {
					items.push({
						site: `${relative(SRC, file)}:${line}`,
						type: type.text,
						icon: name,
						labelled: trigger !== undefined && propertyOf(trigger, "accessibilityLabel") !== undefined
					})
				}
			}
		}

		ts.forEachChild(node, visit)
	}

	visit(source)

	return items
}

const items = readdirSync(SRC, { recursive: true, encoding: "utf8" })
	.filter(file => file.endsWith(".tsx") && !file.startsWith("tests"))
	.flatMap(file => iconItemsIn(join(SRC, file)))

afterEach(() => {
	cleanup()
})

describe("icon-only header items", () => {
	it("finds the items the screens declare", () => {
		expect(items.some(item => item.type === "button")).toBe(true)
		expect(items.some(item => item.type === "menu")).toBe(true)
	})

	it.each(items)("$site ($icon) has an accessible name", ({ type, icon, labelled }) => {
		const label = labelled ? { accessibilityLabel: "label" } : undefined
		const item = (type === "menu" ? { type, icon: { name: icon }, triggerProps: label } : { type, icon: { name: icon }, props: label }) as HeaderItem

		const { getByRole } = render(
			<HeaderLeftRightWrapper
				items={[item]}
				iconColor="#000"
			/>
		)

		expect(getByRole("button").getAttribute("aria-label")).toBeTruthy()
	})
})
