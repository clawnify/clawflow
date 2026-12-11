// An `ai` node's `schema` is a loose description: each key maps to a type hint
//   "string" | "number" | "integer" | "boolean"   a scalar
//   "string[]" | "number[]" | ...                 an array of that scalar
//   "a | b | c"                                   one of these literal values
//   "string | null"                               nullable (null may join any hint)
// Any other hint (free prose such as "one short sentence") is documentation only:
// the key must still be present, but its value is not constrained.

type Scalar = "string" | "number" | "integer" | "boolean";
const SCALARS = new Set<string>(["string", "number", "integer", "boolean"]);

type Rule =
  | { kind: "scalar"; type: Scalar; nullable: boolean }
  | { kind: "array"; type: Scalar; nullable: boolean }
  | { kind: "enum"; values: Array<string | number | boolean>; nullable: boolean }
  | { kind: "free" };

function parseHint(hint: string): Rule {
  const parts = hint.split("|").map((p) => p.trim());
  const nullable = parts.includes("null");
  const rest = parts.filter((p) => p !== "null");
  if (rest.length === 1) {
    const one = rest[0];
    if (SCALARS.has(one)) return { kind: "scalar", type: one as Scalar, nullable };
    const m = /^(\w+)\[\]$/.exec(one);
    if (m && SCALARS.has(m[1])) return { kind: "array", type: m[1] as Scalar, nullable };
  }
  // Enum: two or more bare literal tokens, none of them a type name.
  const isLiteral = (p: string) => /^[\w.\-]+$/.test(p) && !SCALARS.has(p);
  // true / false and bare numbers are values of those types, not strings.
  const typed = (p: string): string | number | boolean =>
    p === "true" ? true : p === "false" ? false : /^-?\d+(\.\d+)?$/.test(p) ? Number(p) : p;
  if (rest.length >= 2 && rest.every(isLiteral)) return { kind: "enum", values: rest.map(typed), nullable };
  return { kind: "free" };
}

function scalarOk(type: Scalar, v: unknown): boolean {
  if (type === "integer") return Number.isInteger(v);
  if (type === "number") return typeof v === "number" && Number.isFinite(v);
  return typeof v === type;
}

/** Check a parsed model reply against a loose schema. Returns the violations (empty = valid). */
export function validateAiOutput(schema: Record<string, string>, value: unknown): string[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return ["the reply is not a JSON object"];
  }
  const obj = value as Record<string, unknown>;
  const errors: string[] = [];
  for (const [key, hint] of Object.entries(schema)) {
    if (!Object.hasOwn(obj, key)) {
      errors.push(`missing "${key}"`);
      continue;
    }
    const rule = parseHint(String(hint));
    const v = obj[key];
    if (rule.kind === "free") continue;
    if (v === null && rule.nullable) continue;
    if (rule.kind === "scalar" && !scalarOk(rule.type, v)) {
      errors.push(`"${key}" must be ${rule.type}`);
    } else if (rule.kind === "array") {
      if (!Array.isArray(v) || !v.every((x) => scalarOk(rule.type, x))) errors.push(`"${key}" must be ${rule.type}[]`);
    } else if (rule.kind === "enum" && !rule.values.includes(v as string | number | boolean)) {
      errors.push(`"${key}" must be one of ${rule.values.join(" | ")}`);
    }
  }
  const extra = Object.keys(obj).filter((k) => !Object.hasOwn(schema, k));
  if (extra.length) errors.push(`unexpected ${extra.map((k) => `"${k}"`).join(", ")}`);
  return errors;
}

/**
 * The JSON Schema form of a loose schema, for a provider's `response_format`.
 * `strict` is true only when every key is understood, since strict mode needs
 * a type on every property.
 */
export function toJsonSchema(schema: Record<string, string>): { schema: Record<string, unknown>; strict: boolean } {
  let strict = true;
  const properties: Record<string, unknown> = {};
  for (const [key, hint] of Object.entries(schema)) {
    const rule = parseHint(String(hint));
    const wrap = (s: Record<string, unknown>) => {
      if (rule.kind !== "free" && rule.nullable) {
        const t = s.type;
        s.type = Array.isArray(t) ? [...t, "null"] : [t, "null"];
        if (s.enum) s.enum = [...(s.enum as unknown[]), null];
      }
      return s;
    };
    if (rule.kind === "scalar") properties[key] = wrap({ type: rule.type });
    else if (rule.kind === "array") properties[key] = wrap({ type: "array", items: { type: rule.type } });
    else if (rule.kind === "enum") properties[key] = wrap({ type: [...new Set(rule.values.map((x) => typeof x))].length === 1 ? typeof rule.values[0] : [...new Set(rule.values.map((x) => typeof x))], enum: rule.values });
    else {
      properties[key] = {};
      strict = false;
    }
  }
  return {
    schema: { type: "object", properties, required: Object.keys(schema), additionalProperties: false },
    strict,
  };
}
