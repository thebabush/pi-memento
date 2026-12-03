import { Type, type TUnsafe } from 'typebox';

/**
 * A `{ type: "string", enum: [...] }` schema typed for TypeBox. pi-ai's `StringEnum`
 * returns a pi-schema `Schema`, which TypeBox cannot infer inside `Type.Object`.
 */
export function StringEnum<const T extends readonly string[]>(values: T): TUnsafe<T[number]> {
  return Type.Unsafe<T[number]>({ type: 'string', enum: [...values] });
}
