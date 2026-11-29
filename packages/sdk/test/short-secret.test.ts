import assert from "node:assert/strict";
import { test } from "node:test";
import { runlight } from "../src/index.js";
import { sqlite } from "../src/stores/sqlite.js";

// In a file of its own, since each warning is said once a process.
test("a secret or token short enough to guess is warned about once each, and Runlight still runs", async () => {
  const warn = console.warn;
  const said: string[] = [];
  console.warn = (message: string) => void said.push(message);
  try {
    const long = runlight({ store: sqlite({ path: ":memory:" }), site: { hostnames: ["example.com"] }, secret: "s".repeat(32) });
    long.routes({ token: "t".repeat(32) });
    assert.equal(said.length, 0, "32 characters is long enough");

    const short = runlight({ store: sqlite({ path: ":memory:" }), site: { hostnames: ["example.com"] }, secret: "s".repeat(31) });
    const { handler } = short.routes({ token: "short" });
    runlight({ store: sqlite({ path: ":memory:" }), site: { hostnames: ["example.com"] }, secret: "tiny" }).routes({ token: "tiny" });
    assert.equal(said.length, 2, "once for the secret and once for the token, however many are made");
    assert.match(said[0]!, /the secret is only 31 characters long/);
    assert.match(said[1]!, /the token is only 5 characters long/);
    assert.ok(said.every((line) => line.includes("openssl rand -hex 32")));
    assert.ok(!said.some((line) => line.includes("short") || line.includes("s".repeat(31))), "never the value itself");
    assert.equal((await handler(new Request("https://example.com/runlight/api/sites", { headers: { authorization: "Bearer short" } }))).status, 200);
  } finally {
    console.warn = warn;
  }
});
