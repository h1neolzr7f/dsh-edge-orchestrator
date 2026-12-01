#!/usr/bin/env node
/**
 * Validates protocol.schema.json structural integrity and cross-checks
 * Cordis plugin tool definitions against protocol contracts.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { toolDefinitions, validatePlan } from "../integrations/dsh-cordis-plugin/src/index.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const schemaPath = path.join(root, "schemas", "protocol.schema.json");
const schema = JSON.parse(readFileSync(schemaPath, "utf8"));

assert.ok(schema.$defs || schema.definitions, "protocol.schema.json must define types");
const defs = schema.$defs || schema.definitions;
const defNames = Object.keys(defs);
assert.ok(defNames.length >= 10, `expected >= 10 schema definitions, got ${defNames.length}`);

// Ensure every $ref resolves internally
const refs = [];
function walk(node) {
  if (!node || typeof node !== "object") return;
  if (typeof node.$ref === "string") refs.push(node.$ref);
  for (const v of Object.values(node)) walk(v);
}
walk(schema);
for (const ref of refs) {
  const m = ref.match(/^#\/(\$defs|definitions)\/(.+)$/);
  assert.ok(m, `unexpected external/malformed $ref: ${ref}`);
  assert.ok(Object.hasOwn(defs, m[2]), `dangling $ref target: ${ref}`);
}

// Cross-check Cordis plugin exports all 8 documented tools
const expectedTools = [
  "fleet.list_devices",
  "fleet.inspect_device",
  "fleet.list_capabilities",
  "fleet.plan_tasks",
  "fleet.dispatch_task",
  "fleet.get_task",
  "fleet.cancel_task",
  "fleet.get_artifacts",
];
const actualTools = toolDefinitions.map((d) => d.name);
assert.deepEqual(actualTools, expectedTools, "Cordis tool list drifted from contract");

// Smoke-validate a multi-stage DAG
const plan = validatePlan({
  goal: "contract smoke",
  tasks: [
    { task_id: "stage_1", capability: { id: "device.inspect", version: "^1.0.0" }, input: {}, depends_on: [] },
    { task_id: "stage_2", capability: { id: "shell.exec", version: "^1.0.0" }, input: {}, depends_on: ["stage_1"] },
  ],
});
assert.equal(plan.tasks.length, 2);

console.log(JSON.stringify({
  ok: true,
  schema_definitions: defNames.length,
  resolved_refs: refs.length,
  cordis_tools: actualTools.length,
}, null, 2));
