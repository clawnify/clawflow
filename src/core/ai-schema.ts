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

function parseHint(hint: unknown): Rule {
  // Only a string is a hint; an array or object (nested shape) is not checked.
  if (typeof hint !== "string") return { kind: "free" };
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

type Props = Record<string, unknown>;
const isObj = (v: unknown): v is Props => v !== null && typeof v === "object" && !Array.isArray(v);

/** A schema written as JSON Schema: {"type":"object","properties":{...},"required":[...]}. */
function isJsonSchema(schema: Props): boolean {
  return schema.type === "object" && isObj(schema.properties);
}

function ruleFromProperty(prop: unknown): Rule {
  if (!isObj(prop)) return { kind: "free" };
  const types = ([] as unknown[]).concat(prop.type ?? []);
  const nullable = types.includes("null");
  if (Array.isArray(prop.enum)) {
    const values = prop.enum.filter((x) => x !== null);
    if (values.length && values.every((x) => ["string", "number", "boolean"].includes(typeof x)))
      return { kind: "enum", values: values as Array<string | number | boolean>, nullable: prop.enum.includes(null) };
    return { kind: "free" };
  }
  const real = types.filter((t) => t !== "null");
  if (real.length !== 1) return { kind: "free" };
  const t = real[0];
  if (typeof t === "string" && SCALARS.has(t)) return { kind: "scalar", type: t as Scalar, nullable };
  if (t === "array" && isObj(prop.items) && typeof prop.items.type === "string" && SCALARS.has(prop.items.type))
    return { kind: "array", type: prop.items.type as Scalar, nullable };
  return { kind: "free" };
}

/** Each key's rule, which keys the reply must have, and whether other keys are allowed. */
function rulesOf(schema: Props): { rules: Array<[string, Rule]>; required: Set<string>; closed: boolean } {
  if (isJsonSchema(schema)) {
    const props = schema.properties as Props;
    const required = new Set(Array.isArray(schema.required) ? schema.required.filter((k): k is string => typeof k === "string") : []);
    return {
      rules: Object.entries(props).map(([k, v]) => [k, ruleFromProperty(v)]),
      required,
      closed: schema.additionalProperties === false,
    };
  }
  return { rules: Object.entries(schema).map(([k, h]) => [k, parseHint(h)]), required: new Set(Object.keys(schema)), closed: true };
}

function scalarOk(type: Scalar, v: unknown): boolean {
  if (type === "integer") return Number.isInteger(v);
  if (type === "number") return typeof v === "number" && Number.isFinite(v);
  return typeof v === type;
}

/** Check a parsed model reply against a loose schema. Returns the violations (empty = valid). */
export function validateAiOutput(schema: Props, value: unknown): string[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return ["the reply is not a JSON object"];
  }
  const obj = value as Record<string, unknown>;
  const errors: string[] = [];
  const { rules, required, closed } = rulesOf(schema);
  for (const [key, rule] of rules) {
    if (!Object.hasOwn(obj, key)) {
      if (required.has(key)) errors.push(`missing "${key}"`);
      continue;
    }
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
  const known = new Set(rules.map(([k]) => k));
  for (const k of required) if (!known.has(k) && !Object.hasOwn(obj, k)) errors.push(`missing "${k}"`);
  const extra = closed ? Object.keys(obj).filter((k) => !known.has(k)) : [];
  if (extra.length) errors.push(`unexpected ${extra.map((k) => `"${k}"`).join(", ")}`);
  return errors;
}

/**
 * The JSON Schema form of a loose schema, for a provider's `response_format`.
 * `strict` is true only when every key is understood, since strict mode needs
 * a type on every property.
 */
export function toJsonSchema(schema: Props): { schema: Record<string, unknown>; strict: boolean } {
  // Already JSON Schema: send it as written, not as strict (strict needs every property required).
  if (isJsonSchema(schema)) return { schema, strict: false };
  let strict = true;
  const properties: Record<string, unknown> = {};
  for (const [key, hint] of Object.entries(schema)) {
    const rule = parseHint(hint);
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
