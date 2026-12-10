import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";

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

  it("are not set on a failed run, or on a flow that declares none", async () => {
    const runner = new FlowRunner(cfg);
    const failing: FlowDefinition = {
      flow: "outputs-failed",
      outputs: { reference: "order.reference" },
      nodes: [extract, { name: "boom", do: "code" as const, run: "throw new Error('no')" }],
    };
    const failed = await runner.run(failing, {});
    assert.equal(failed.status, "failed");
    assert.equal("outputs" in failed, false);
    assert.equal(runner.getStore().get(failed.instanceId)!.outputs, undefined);

    const plain = await runner.run({ flow: "outputs-none", nodes: [extract] }, {});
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
