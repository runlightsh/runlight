import assert from "node:assert/strict";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { sqlite } from "@runlight/sdk/sqlite";
import { acceptsGzip } from "../src/compress.js";
import { createServer } from "../src/server.js";

const origin = "https://stats.example.com";
const req = (path: string, init: RequestInit = {}) => new Request(`${origin}${path}`, init);
const gz = { headers: { "accept-encoding": "gzip, deflate, br" } };

function make() {
  const server = createServer({ store: sqlite({ path: ":memory:" }), secret: "s".repeat(64), now: () => Date.UTC(2026, 9, 7, 12) });
  return { server, handle: server.handler };
}

const bytes = async (response: Response) => new Uint8Array(await response.arrayBuffer());

test("the tracker is gzipped for a browser that takes it, and the same script once unpacked", async () => {
  const { handle } = make();
  const plain = await handle(req("/s.js"));
  assert.equal(plain.headers.get("content-encoding"), null);
  assert.equal(plain.headers.get("vary"), "Accept-Encoding", "a cache keeps the two apart");
  const script = await plain.text();

  const packed = await handle(req("/s.js", gz));
  assert.equal(packed.status, 200);
  assert.equal(packed.headers.get("content-encoding"), "gzip");
  assert.equal(packed.headers.get("vary"), "Accept-Encoding");
  assert.equal(packed.headers.get("etag"), plain.headers.get("etag"));
  assert.equal(packed.headers.get("cache-control"), plain.headers.get("cache-control"));
  const body = await bytes(packed);
  assert.equal(Number(packed.headers.get("content-length")), body.byteLength);
  assert.ok(body.byteLength < script.length / 1.4, `${body.byteLength} bytes from ${script.length}`);
  assert.equal(gunzipSync(body).toString("utf8"), script);

  const again = await bytes(await handle(req("/s.js", gz)));
  assert.deepEqual(again, body, "compressed once and kept");

  const fresh = await handle(req("/s.js", { headers: { "accept-encoding": "gzip", "if-none-match": plain.headers.get("etag")! } }));
  assert.equal(fresh.status, 304, "the etag still answers a recheck");
  assert.equal(fresh.headers.get("content-encoding"), null);
  assert.equal(fresh.headers.get("vary"), "Accept-Encoding");

  const head = await handle(req("/s.js", { method: "HEAD", ...gz }));
  assert.equal(head.headers.get("content-encoding"), null);
  assert.equal(head.body, null);
});

test("the dashboard's script and styles are gzipped too", async () => {
  const { server, handle } = make();
  await server.accounts.setPassword("jon@example.com", "a long password", Date.now());
  const signedIn = await handle(req("/login", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "email=jon%40example.com&password=a+long+password" }));
  const cookie = (signedIn.headers.get("set-cookie") ?? "").split(";")[0]!;
  const page = await handle(req("/", { headers: { cookie, "accept-encoding": "gzip" } }));
  assert.equal(page.headers.get("content-encoding"), null, "a signed-in page is never compressed");
  const html = await page.text();
  for (const asset of html.match(/\/assets\/app\.[a-f0-9]+\.(js|css)/g) ?? []) {
    const plain = await (await handle(req(asset))).text();
    const packed = await handle(req(asset, gz));
    assert.equal(packed.headers.get("content-encoding"), "gzip", asset);
    assert.equal(gunzipSync(await bytes(packed)).toString("utf8"), plain, asset);
  }
  assert.equal((html.match(/\/assets\/app\.[a-f0-9]+\.(js|css)/g) ?? []).length, 2);
});

test("nothing private is compressed, nor a body too small to gain, nor for a browser that declines", async () => {
  const { server, handle } = make();
  await server.accounts.setPassword("jon@example.com", "a long password", Date.now());
  for (const path of ["/login", "/api/sites", "/healthz"]) {
    const response = await handle(req(path, gz));
    assert.equal(response.headers.get("content-encoding"), null, path);
    assert.equal(response.headers.get("vary")?.includes("Accept-Encoding") ?? false, false, path);
  }
  const icon = await handle(req("/manifest.webmanifest", gz));
  assert.equal(icon.headers.get("content-encoding"), null, "under a kilobyte stays as it is");
  assert.equal(icon.headers.get("vary"), "Accept-Encoding");
  for (const encoding of ["gzip;q=0", "identity", "br", "deflate, *;q=0"]) {
    const response = await handle(req("/s.js", { headers: { "accept-encoding": encoding } }));
    assert.equal(response.headers.get("content-encoding"), null, encoding);
  }
});

test("Accept-Encoding is read with its weights", () => {
  const takes = (value: string | null) => acceptsGzip(new Request(origin, value === null ? {} : { headers: { "accept-encoding": value } }));
  assert.equal(takes(null), false);
  assert.equal(takes(""), false);
  assert.equal(takes("gzip"), true);
  assert.equal(takes("GZIP"), true);
  assert.equal(takes("x-gzip"), true);
  assert.equal(takes("br, gzip;q=0.5"), true);
  assert.equal(takes("gzip; q=0"), false);
  assert.equal(takes("gzip;q=0.000"), false);
  assert.equal(takes("*"), true);
  assert.equal(takes("*;q=0"), false);
  assert.equal(takes("gzip;q=0, *"), false, "gzip refused by name stays refused");
  assert.equal(takes("deflate, br"), false);
  assert.equal(takes("gzip;q=abc"), false);
});
