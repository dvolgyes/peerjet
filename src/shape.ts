/** Runtime checks for values parsed from stored JSON. */
export type Check = (v: unknown) => boolean;

export const isNum: Check = (v) => typeof v === "number" && Number.isFinite(v);
export const isStr: Check = (v) => typeof v === "string";
export const isBool: Check = (v) => typeof v === "boolean";

export function optional(c: Check): Check {
  return (v) => v === undefined || c(v);
}

export function listOf(c: Check): Check {
  return (v) => Array.isArray(v) && v.every((x) => c(x));
}

export function oneOf(values: readonly unknown[]): Check {
  return (v) => values.includes(v);
}

/** True when `v` is an object and each field named in `spec` passes its check; a missing field is `undefined`. */
export function shaped(v: unknown, spec: Record<string, Check>): v is object {
  return (
    typeof v === "object" &&
    v !== null &&
    Object.entries(spec).every(([k, c]) => c(Reflect.get(v, k)))
  );
}
