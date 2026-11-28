import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { FORMAT, play, type Scenario } from "./http-conformance.js";
import { SCENARIOS } from "./http-scenarios.js";
import { STORES, cleanup, freshStore } from "./helpers.js";

after(cleanup);

const { description, scenarios } = JSON.parse(readFileSync(new URL("../../../conformance/http.json", import.meta.url), "utf8")) as { description: string; scenarios: Scenario[] };

/** Scenarios that need a store keeping daily totals, which ClickHouse does not (imports.test.ts checks it refuses them). */
const ROLLUPS_ONLY = new Set(["daily totals imported from another service"]);

for (const kind of STORES) {
  for (const scenario of scenarios) {
    if (kind === "clickhouse" && ROLLUPS_ONLY.has(scenario.name)) continue;
    test(`conformance (${kind}): ${scenario.name}`, async () => {
      // Each scenario's database goes when it is done, so they do not add up to more connections than a server takes.
      const store = freshStore(kind);
      const answers = await play(scenario, store).finally(() => store.close());
      scenario.steps.forEach((step, i) => {
        assert.deepEqual(answers[i], step.expect, `${step.method} ${step.path} (step ${i + 1}). If this change is on purpose, run npm run conformance.`);
      });
    });
  }
}

test("conformance: the stored scenarios are the ones written in TypeScript", () => {
  const stored = scenarios.map((scenario) => ({ ...scenario, steps: scenario.steps.map(({ expect: _, ...step }) => step) }));
  assert.deepEqual(stored, JSON.parse(JSON.stringify(SCENARIOS)), "A scenario changed without the file. Run npm run conformance.");
  assert.equal(description, FORMAT, "The format's description changed without the file. Run npm run conformance.");
  for (const name of ROLLUPS_ONLY) assert.ok(scenarios.some((scenario) => scenario.name === name), `No scenario is called "${name}".`);
});
