import { type, type ArkErrors, type Type } from "arktype"

type Equal<X, Y> = (<V>() => V extends X ? 1 : 2) extends <V>() => V extends Y ? 1 : 2 ? true : false

// Ties a schema to the bridge type it validates, both ways: a field or literal added to only one of them fails to
// compile.
export function pinned<T>() {
	return <S extends Type<T>>(schema: S & (Equal<S["infer"], T> extends true ? unknown : never)): S => schema
}

type Tagged<M extends { t: string }> = { [K in M["t"]]: Type<Extract<M, { t: K }>> }

// A message union checked by its `t`: one schema per message, pinned to the union like `pinned`. Only the message's
// own schema runs, and no union of them all is built (arktype would keep its own copy of every message's checks).
export function tagged<M extends { t: string }>() {
	return <S extends Tagged<M>>(
		schemas: S & (Equal<{ [K in keyof S]: S[K]["infer"] }[keyof S], M> extends true ? unknown : never)
	): ((value: unknown) => M | ArkErrors) => {
		const byTag = new Map<string, Type<unknown>>()

		for (const t of Object.keys(schemas) as M["t"][]) {
			byTag.set(t, schemas[t])
		}

		const tagSchema = type({ t: type.enumerated(...byTag.keys()) })

		return value => {
			const tag = tagSchema(value)

			if (tag instanceof type.errors) {
				return tag
			}

			const schema = byTag.get(tag.t)

			if (schema === undefined) {
				throw new Error(`no schema for ${tag.t}`)
			}

			return schema(value) as M | ArkErrors
		}
	}
}
