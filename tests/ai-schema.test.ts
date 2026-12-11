import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import * as http from "http";

import { FlowRunner } from "../src/index.js";
import type { FlowDefinition, PluginConfig } from "../src/index.js";
import { toJsonSchema, validateAiOutput } from "../src/core/ai-schema.js";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocf-ai-schema-"));
after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
const base: PluginConfig = { stateDir: path.join(tmpDir, "state"), memoryDir: path.join(tmpDir, "memory") };

const schema = { result: "created | exists | failed", n: "integer", tags: "string[]", note: "string | null", why: "one short sentence" };
const good = { result: "created", n: 2, tags: ["a"], note: null, why: "x" };

describe("ai schema: validation", () => {
  it("accepts a conforming reply", () => assert.deepEqual(validateAiOutput(schema, good), []));
  it("reports missing, wrong-typed, out-of-enum and extra fields", () => {
    const errs = validateAiOutput(schema, { result: "maybe", n: 1.5, tags: [1], note: 3, extra: 1 });
    assert.deepEqual(errs.sort(), [
      '"n" must be integer',
      '"note" must be string',
      '"result" must be one of created | exists | failed',
      '"tags" must be string[]',
      'missing "why"',
      'unexpected "extra"',
    ]);
    assert.equal(errs.length, 6);
  });
  it("types true/false and numeric enum values", () => {
    assert.deepEqual(validateAiOutput({ a: "true | false", b: "1 | 2" }, { a: true, b: 2 }), []);
    assert.equal(validateAiOutput({ b: "1 | 2" }, { b: "2" }).length, 1);
  });
  it("does not mistake inherited members for keys", () =>
    assert.deepEqual(validateAiOutput({ constructor: "string" }, {}), ['missing "constructor"']));
  it("rejects a non-object reply", () => assert.equal(validateAiOutput(schema, [1]).length, 1));
  it("builds a JSON Schema, non-strict when a hint is free prose", () => {
    const out = toJsonSchema(schema);
    assert.equal(out.strict, false);
    assert.deepEqual((out.schema.properties as any).result, { type: "string", enum: ["created", "exists", "failed"] });
    assert.deepEqual((out.schema.properties as any).note, { type: ["string", "null"] });
    assert.equal(toJsonSchema({ a: "string" }).strict, true);
  });
});

function flow(): FlowDefinition {
  return { flow: "ai-schema", nodes: [{ name: "x", do: "ai", prompt: "p", schema, output: "r" }] } as FlowDefinition;
}

describe("ai schema: JSON Schema form and nested hints", () => {
  const js = { type: "object", required: ["a"], properties: { a: { type: "string" }, b: { type: ["number", "null"] }, c: { enum: ["x", "y"] }, d: { type: "array", items: { type: "string" } } } };
  it("validates a JSON Schema against a flat reply", () => {
    assert.deepEqual(validateAiOutput(js, { a: "t", b: null, c: "x", d: ["q"], more: 1 }), []);
    assert.deepEqual(validateAiOutput(js, { b: 1 }), ['missing "a"']);
    assert.deepEqual(validateAiOutput(js, { a: 1, c: "z", d: [1] }).length, 3);
  });
  it("enforces required keys without a property, additionalProperties:false and enum nullability", () => {
    assert.deepEqual(validateAiOutput({ type: "object", properties: {}, required: ["z"] }, {}), ['missing "z"']);
    assert.deepEqual(validateAiOutput({ type: "object", properties: { a: { type: "string" } }, additionalProperties: false }, { a: "x", q: 1 }), ['unexpected "q"']);
    assert.equal(validateAiOutput({ type: "object", properties: { c: { type: ["string", "null"], enum: ["a"] } } }, { c: null }).length, 1);
  });
  it("sends a JSON Schema unchanged and non-strict", () => {
    const out = toJsonSchema(js);
    assert.equal(out.schema, js);
    assert.equal(out.strict, false);
  });
  it("only checks presence for array and object hints", () => {
    const nested = { items: ["string"], meta: { k: "string" } } as any;
    assert.deepEqual(validateAiOutput(nested, { items: [1, 2], meta: { k: 1 } }), []);
    assert.deepEqual(validateAiOutput(nested, {}), ['missing "items"', 'missing "meta"']);
  });
});

describe("ai schema: the step", () => {
  it("fails the step when the reply parses but does not match", async () => {
    const cfg = { ...base, inferenceFn: async () => ({ text: JSON.stringify({ ...good, result: "maybe" }) }) };
    const r = await new FlowRunner(cfg).run(flow(), {});
    assert.equal(r.status, "failed");
    assert.match(JSON.stringify(r), /does not match its schema/);
  });
  it("passes a conforming reply through", async () => {
    const cfg = { ...base, inferenceFn: async () => ({ text: "```json\n" + JSON.stringify(good) + "\n```" }) };
    const r = await new FlowRunner(cfg).run(flow(), {});
    assert.equal(r.status, "completed");
  });
});

describe("ai schema: response_format on the wire", () => {
  it("sends json_schema, and retries without it when the backend answers 400", async () => {
    const bodies: any[] = [];
    const server = http.createServer((req, res) => {
      let b = "";
      req.on("data", (c) => (b += c));
      req.on("end", () => {
        const body = JSON.parse(b);
        bodies.push(body);
        if (body.response_format) { res.statusCode = 400; res.end("response_format unsupported"); return; }
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(good) } }] }));
      });
    });
    await new Promise<void>((r) => server.listen(0, r));
    const port = (server.address() as any).port;
    const saved = { o: process.env.OPENROUTER_API_KEY, a: process.env.ANTHROPIC_API_KEY, p: process.env.OPENAI_API_KEY };
    delete process.env.OPENROUTER_API_KEY; delete process.env.ANTHROPIC_API_KEY;
    process.env.OPENAI_API_KEY = "k";
    try {
      const r = await new FlowRunner({ ...base, baseUrl: `http://127.0.0.1:${port}` }).run(flow(), {});
      assert.equal(r.status, "completed");
      assert.equal(bodies.length, 2);
      assert.equal(bodies[0].response_format.type, "json_schema");
      assert.equal(bodies[0].response_format.json_schema.schema.additionalProperties, false);
      assert.equal(bodies[1].response_format, undefined);
    } finally {
      server.close();
      for (const [k, v] of [["OPENROUTER_API_KEY", saved.o], ["ANTHROPIC_API_KEY", saved.a], ["OPENAI_API_KEY", saved.p]] as const)
        v === undefined ? delete process.env[k] : (process.env[k] = v);
    }
  });
});
