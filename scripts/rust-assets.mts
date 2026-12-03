// Copies the built dashboard and tracker into packages/rust/runlight/assets, so
// the Rust port serves the very same files as the TypeScript SDK (the crate
// reads them with include_str!, since a published crate cannot reach outside
// its own directory). Run after building the dashboard or tracker; with
// --check it only says whether the copies are current.
import { AGENT_RANGES } from "../packages/sdk/src/data/agent-ranges.ts";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { ACTION_TOOL } from "../packages/sdk/src/assistant-action.ts";
import * as dashboard from "../packages/sdk/src/generated/dashboard.ts";
import * as tracker from "../packages/sdk/src/generated/tracker.ts";
import { LOGO_PNG, RUNLIGHT_ICON } from "../packages/sdk/src/brand.ts";
import { API_VERSION, VERSION } from "../packages/sdk/src/version.ts";

const dir = new URL("../packages/rust/runlight/assets/", import.meta.url);
const files: Record<string, string> = {
  "assistant-action.json": `${JSON.stringify(ACTION_TOOL)}\n`,
  "dashboard.js": dashboard.DASHBOARD_JS,
  "dashboard.css": dashboard.DASHBOARD_CSS,
  "world.json": dashboard.WORLD_JSON,
  "places.json": dashboard.PLACES_JSON,
  "tracker.js": tracker.TRACKER,
  "tracker-vitals.js": tracker.TRACKER_VITALS,
  "picker.js": tracker.PICKER,
  "pick-return.js": tracker.PICK_RELAY,
  "agent-ranges.json": `${JSON.stringify(AGENT_RANGES, null, 1)}\n`,
  "locales.json": `${JSON.stringify({ en: dashboard.ENGLISH, ...dashboard.LOCALES }, null, 1)}\n`,
  "build.json": `${JSON.stringify(
    {
      note: "Written by scripts/rust-assets.mts from the TypeScript SDK's generated files. Do not edit.",
      version: VERSION,
      apiVersion: API_VERSION,
      dashboardHash: dashboard.DASHBOARD_HASH,
      worldHash: dashboard.WORLD_HASH,
      placesHash: dashboard.PLACES_HASH,
      localesHash: dashboard.LOCALES_HASH,
      trackerHash: tracker.TRACKER_HASH,
      trackerVitalsHash: tracker.TRACKER_VITALS_HASH,
      trackerBytes: tracker.TRACKER_BYTES,
      trackerVitalsBytes: tracker.TRACKER_VITALS_BYTES,
      icon: RUNLIGHT_ICON,
      logoPng: LOGO_PNG,
    },
    null,
    2,
  )}\n`,
};

const check = process.argv.includes("--check");
const stale: string[] = [];
mkdirSync(dir, { recursive: true });
for (const [name, text] of Object.entries(files)) {
  const file = new URL(name, dir);
  let current: string | null = null;
  try {
    current = readFileSync(file, "utf8");
  } catch {}
  if (current === text) continue;
  if (check) stale.push(name);
  else writeFileSync(file, text);
}
if (stale.length) {
  console.error(`rust-assets: ${stale.join(", ")} stale in packages/rust/runlight/assets. Run node --import tsx scripts/rust-assets.mts`);
  process.exit(1);
}
console.log(check ? "rust-assets: up to date" : "rust-assets: written");
