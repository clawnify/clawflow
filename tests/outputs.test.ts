import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";

import plugin from "../src/plugin/index.js";
import { FlowRunner, readRunValue, runView, validateFlow } from "../src/index.js";
import type { FlowDefinition, PluginConfig, RunSummary } from "../src/index.js";

// Declared outputs: a flow names the values that are its result. They come back
// on the completed run as `outputs`, ahead of `state`, are kept on the run's
// record, and survive a summary, so a caller that gets only a summary (or the
// start of a result) still sees them.

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocf-outputs-"));
const cfg: PluginConfig = { stateDir: path.join(tmpDir, "state"), memoryDir: path.join(tmpDir, "memory") };

after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

const extract = { name: "extract", do: "code" as const, output: "order",
  run: "({ reference: 'PO-1042', items: [{ material: 'steel 316', qty: 4 }, { material: 'steel 304', qty: 2 }] })" };

describe("declared outputs: a completed run", () => {
  it("resolves bare paths and templates, keeping each value's type", async () => {
    const flow: FlowDefinition = {
      flow: "outputs-resolve",
      outputs: {
        reference: "order.reference",
        materials: "{{ order.items[*].material }}",
        first_qty: "order.items[0].qty",
        order: "{{ order }}",
        customer: "inputs.customer",
      },
      nodes: [extract],
    };
    const result = await new FlowRunner(cfg).run(flow, { customer: "Example Ltd" });
    assert.equal(result.status, "completed");
    assert.deepEqual(result.outputs, {
      reference: "PO-1042",
      materials: ["steel 316", "steel 304"],
      first_qty: 4,
      order: { reference: "PO-1042", items: [{ material: "steel 316", qty: 4 }, { material: "steel 304", qty: 2 }] },
      customer: "Example Ltd",
    });
  });

  it("gives null for a path that resolves to nothing", async () => {
    const flow: FlowDefinition = {
      flow: "outputs-missing",
      outputs: { reference: "order.reference", invoice: "order.invoice_number", note: "{{ order.note }}" },
      nodes: [extract],
    };
    const result = await new FlowRunner(cfg).run(flow, {});
    assert.deepEqual(result.outputs, { reference: "PO-1042", invoice: null, note: null });
  });

  it("puts outputs ahead of state in the serialized result", async () => {
    const flow: FlowDefinition = { flow: "outputs-order", outputs: { reference: "order.reference" }, nodes: [extract] };
    const text = JSON.stringify(await new FlowRunner(cfg).run(flow, {}));
    assert.ok(text.indexOf('"outputs"') > 0);
    assert.ok(text.indexOf('"outputs"') < text.indexOf('"state"'));
  });

  it("keeps them on the run's record, readable by path", async () => {
    const runner = new FlowRunner(cfg);
    const flow: FlowDefinition = { flow: "outputs-record", outputs: { reference: "order.reference" }, nodes: [extract] };
    const result = await runner.run(flow, {});
    const record = runner.getStore().get(result.instanceId)!;
    assert.deepEqual(record.outputs, { reference: "PO-1042" });
    assert.equal(readRunValue(record, "outputs.reference").text, "PO-1042");
  });

  it("resolves them when a run paused at an approval completes on resume", async () => {
    const runner = new FlowRunner(cfg);
    const flow: FlowDefinition = {
      flow: "outputs-resume",
      outputs: { reference: "order.reference" },
      nodes: [extract, { name: "gate", do: "wait" as const, for: "approval", prompt: "Send it?", output: "approval" }],
    };
    const paused = await runner.run(flow, {});
    assert.equal(paused.status, "paused");
    assert.equal(paused.outputs, undefined);
    const resumed = await runner.resume(paused.resumeToken!, flow, true);
    assert.equal(resumed.status, "completed");
    assert.deepEqual(resumed.outputs, { reference: "PO-1042" });
  });

  it("keeps what a failed run produced before the failure, null for the rest", async () => {
    const runner = new FlowRunner(cfg);
    const failing: FlowDefinition = {
      flow: "outputs-failed",
      outputs: { reference: "order.reference", sent: "send.id" },
      nodes: [extract, { name: "boom", do: "code" as const, run: "throw new Error('no')" }, { name: "after", do: "code" as const, run: "'x'", output: "send" }],
    };
    const failed = await runner.run(failing, {});
    assert.equal(failed.status, "failed");
    assert.deepEqual(failed.outputs, { reference: "PO-1042", sent: null });
    assert.deepEqual(runner.getStore().get(failed.instanceId)!.outputs, { reference: "PO-1042", sent: null });
  });

  it("are not set on a flow that declares none", async () => {
    const plain = await new FlowRunner(cfg).run({ flow: "outputs-none", nodes: [extract] }, {});
    assert.equal("outputs" in plain, false);
  });
});

describe("declared outputs: a run too big to return whole", () => {
  const bulky = { name: "fetch", do: "code" as const, output: "pages", run: "Array.from({ length: 40 }, (_, i) => 'page ' + i + ' ' + 'x'.repeat(1000))" };

  it("keeps the outputs whole in the summary, ahead of the state outline", async () => {
    const flow: FlowDefinition = { flow: "outputs-summary", outputs: { reference: "order.reference", first_page: "pages[0]" }, nodes: [bulky, extract] };
    const result = await new FlowRunner(cfg).run(flow, {});
    const view = runView(result) as RunSummary;
    assert.equal(view.summary, true);
    assert.equal(view.outputs?.reference, "PO-1042");
    assert.ok(String(view.outputs?.first_page).startsWith("page 0 xxx"));
    const text = JSON.stringify(view);
    assert.ok(text.indexOf('"outputs"') < text.indexOf('"state"'));
  });

  it("outlines outputs too big for the summary, with paths that read them", async () => {
    const runner = new FlowRunner(cfg);
    const flow: FlowDefinition = { flow: "outputs-outline", outputs: { reference: "order.reference", pages: "pages" }, nodes: [bulky, extract] };
    const result = await runner.run(flow, {});
    const view = runView(result) as RunSummary;
    const outputs = view.outputs as { withheld?: boolean; outline?: Array<{ path: string; type: string; value?: unknown; length?: number }> };
    assert.equal(outputs.withheld, true);
    assert.deepEqual(outputs.outline?.find((e) => e.path === "outputs.reference"), { path: "outputs.reference", type: "string", value: "PO-1042" });
    assert.equal(outputs.outline?.find((e) => e.path === "outputs.pages")?.length, 40);
    const page = readRunValue(runner.getStore().get(result.instanceId)!, "outputs.pages", { limit: 2 });
    assert.equal(page.total, 40);
  });
});

describe("declared outputs: validation", () => {
  const nodes = [extract, { name: "each", do: "loop" as const, over: "order.items", as: "item", nodes: [{ name: "label", do: "code" as const, run: "item.material", output: "label" }] }];

  it("accepts paths rooted at inputs, env, or any node's output key", () => {
    const result = validateFlow({ flow: "ok", outputs: { a: "order.reference", b: "{{ inputs.x }}", c: "env.REGION", d: "label" }, nodes });
    assert.deepEqual(result.errors, []);
  });

  it("accepts an output key with a hyphen", () => {
    const flow: FlowDefinition = { flow: "ok", outputs: { a: "order-data.reference" }, nodes: [{ ...extract, output: "order-data" }] };
    assert.deepEqual(validateFlow(flow).errors, []);
  });

  it("gives null for a path that is not a string when a resumed run completes", async () => {
    const runner = new FlowRunner(cfg);
    const flow: FlowDefinition = {
      flow: "outputs-resume-bad",
      outputs: { reference: "order.reference" },
      nodes: [extract, { name: "gate", do: "wait" as const, for: "approval", prompt: "Send it?" }],
    };
    const paused = await runner.run(flow, {});
    const edited = { ...flow, outputs: { reference: "order.reference", bad: 3 as unknown as string } };
    const resumed = await runner.resume(paused.resumeToken!, edited, true);
    assert.equal(resumed.status, "completed");
    assert.deepEqual(resumed.outputs, { reference: "PO-1042", bad: null });
  });

  it("rejects outputs that are not an object of path strings", () => {
    assert.match(validateFlow({ flow: "bad", outputs: ["order"] as unknown as Record<string, string>, nodes }).errors[0].message, /"outputs" must be an object/);
    const notString = validateFlow({ flow: "bad", outputs: { a: 3 } as unknown as Record<string, string>, nodes });
    assert.equal(notString.errors[0].field, "outputs.a");
  });

  it("rejects an output name that a path could not address", () => {
    for (const name of ["order.ref", "", "1st", "has space"]) {
      const result = validateFlow({ flow: "bad", outputs: { [name]: "order.reference" }, nodes });
      assert.equal(result.ok, false, `"${name}" should be rejected`);
      assert.match(result.errors[0].message, /output name/);
    }
  });

  it("refuses __proto__ as an output name, saying it is reserved", () => {
    // A computed key makes "__proto__" an own property, as JSON.parse does.
    const result = validateFlow({ flow: "bad", outputs: { ["__proto__"]: "order.reference" }, nodes });
    assert.equal(result.ok, false);
    assert.match(result.errors[0].message, /"__proto__" is reserved/);
  });

  it("rejects a path whose root no node produces, naming what is available", () => {
    const result = validateFlow({ flow: "bad", outputs: { total: "invoice.total" }, nodes });
    assert.equal(result.ok, false);
    assert.equal(result.errors[0].field, "outputs.total");
    assert.match(result.errors[0].message, /"invoice".*Available: env, inputs, label, order/);
  });

  it("fails a run before any step when its outputs are invalid", async () => {
    const result = await new FlowRunner(cfg).run({ flow: "bad-run", outputs: { total: "invoice.total" }, nodes: [extract] }, {});
    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /Validation failed/);
    assert.deepEqual(result.trace, []);
  });
});

// ---- Authoring tools ----------------------------------------------------------------

type ToolResult = { content: Array<{ type: string; text: string }> };
type Tool = { name: string; execute: (id: string, params: Record<string, unknown>) => Promise<ToolResult> };
type Def = Tool | ((ctx?: { sessionKey?: string }) => Tool);

function tools() {
  const workspace = path.join(tmpDir, "ws");
  fs.mkdirSync(workspace, { recursive: true });
  const defs = new Map<string, Def>();
  plugin.register({
    registerTool: (def: Def, opts?: { name?: string }) => defs.set((typeof def === "function" ? opts?.name : def.name)!, def),
    registerHook: () => {},
    config: { workspace, plugins: { entries: { clawflow: { config: { stateDir: path.join(workspace, "state"), memoryDir: path.join(workspace, "memory") } } } } },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  } as never);
  const tool = (name: string): Tool => {
    const def = defs.get(name)!;
    return typeof def === "function" ? def() : def;
  };
  return { tool, file: (name: string) => path.join(workspace, "flows", `${name}.json`) };
}

describe("declared outputs: authoring tools", () => {
  it("flow_create saves the outputs it is given", async () => {
    const { tool, file } = tools();
    await tool("flow_create").execute("1", { file: "created", flow: "created", outputs: { reference: "order.reference" }, nodes: [extract] });
    assert.deepEqual(JSON.parse(fs.readFileSync(file("created"), "utf8")).outputs, { reference: "order.reference" });
  });

  it("flow_create refuses outputs that point at nothing", async () => {
    const { tool, file } = tools();
    const res = await tool("flow_create").execute("1", { file: "refused", flow: "refused", outputs: { total: "invoice.total" }, nodes: [extract] });
    assert.match(res.content[0].text, /Validation failed/);
    assert.equal(fs.existsSync(file("refused")), false);
  });

  it("flow_edit sets and removes outputs", async () => {
    const { tool, file } = tools();
    await tool("flow_create").execute("1", { file: "edited", flow: "edited", nodes: [extract] });
    await tool("flow_edit").execute("2", { file: "edited", action: "set", fields: { outputs: { reference: "order.reference" } } });
    assert.deepEqual(JSON.parse(fs.readFileSync(file("edited"), "utf8")).outputs, { reference: "order.reference" });
    await tool("flow_edit").execute("3", { file: "edited", action: "set", fields: { outputs: null } });
    assert.equal("outputs" in JSON.parse(fs.readFileSync(file("edited"), "utf8")), false);
  });
});

describe("declared outputs: names on a definition that skipped validation", () => {
  it("keeps a resumed run's __proto__ output as an own key, never as the result's prototype", async () => {
    const runner = new FlowRunner(cfg);
    const flow: FlowDefinition = {
      flow: "outputs-proto",
      outputs: { reference: "order.reference" },
      nodes: [extract, { name: "gate", do: "wait" as const, for: "approval", prompt: "Send it?" }],
    };
    const paused = await runner.run(flow, {});
    const edited = { ...flow, outputs: JSON.parse('{"reference":"order.reference","__proto__":"order"}') };
    const resumed = await runner.resume(paused.resumeToken!, edited, true);
    assert.equal(Object.getPrototypeOf(resumed.outputs), Object.prototype);
    assert.ok(Object.prototype.hasOwnProperty.call(resumed.outputs, "__proto__"));
    assert.match(JSON.stringify(resumed.outputs), /"__proto__":\{"reference":"PO-1042"/);
  });
});
