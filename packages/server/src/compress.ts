import { promisify } from "node:util";
import { gzip as gzipCallback, constants } from "node:zlib";

const gzip = promisify(gzipCallback);

/** Smaller bodies gain too little to be worth the work, and can come out larger. */
export const MIN_COMPRESSED = 1024;
/** Compressed bodies kept, each under its validator, so the tracker and dashboard are compressed once. */
const KEPT = 64;

const COMPRESSIBLE = /^(text\/|application\/(javascript|json|manifest\+json)|image\/svg\+xml)/;

/** Whether the request takes gzip: named, or by `*`, with a weight above zero. */
export function acceptsGzip(request: Request): boolean {
  const header = request.headers.get("accept-encoding");
  if (!header) return false;
  let star: boolean | null = null;
  for (const part of header.split(",")) {
    const [name, ...params] = part.trim().toLowerCase().split(";");
    const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    const weight = q === undefined ? 1 : Number(q.slice(2));
    const wanted = Number.isFinite(weight) && weight > 0;
    if (name === "gzip" || name === "x-gzip") return wanted;
    if (name === "*") star = wanted;
  }
  return star === true;
}

/**
 * Gzips what the standalone server sends to anyone, for a server with no proxy in front to do it. Only
 * public responses: the tracker, the dashboard's scripts, styles, and data, and the icons. A page or an
 * answer with anything private in it is never compressed, so no secret is ever compressed beside text a
 * visitor chose, which is what BREACH reads secrets from. Each public response says it varies by
 * Accept-Encoding, compressed or not, so a cache in between keeps the two apart.
 */
export function compressor() {
  const kept = new Map<string, Uint8Array<ArrayBuffer>>();

  return async function compress(request: Request, response: Response): Promise<Response> {
    const cacheControl = response.headers.get("cache-control") ?? "";
    if (!/\bpublic\b/.test(cacheControl) || /\bno-transform\b/.test(cacheControl)) return response;
    const headers = new Headers(response.headers);
    if (!/\baccept-encoding\b/i.test(headers.get("vary") ?? "")) headers.append("vary", "Accept-Encoding");
    const type = headers.get("content-type") ?? "";
    if (response.status !== 200 || request.method !== "GET" || !response.body || headers.has("content-encoding") || !COMPRESSIBLE.test(type) || !acceptsGzip(request)) {
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    }
    const body = new Uint8Array(await response.arrayBuffer());
    if (body.byteLength < MIN_COMPRESSED) return new Response(body, { status: response.status, headers });
    // An immutable asset is named by its content, and anything else public carries an etag that changes with it.
    const etag = headers.get("etag");
    const path = new URL(request.url).pathname;
    const key = etag ? `${path} ${etag}` : /\bimmutable\b/.test(cacheControl) ? path : null;
    let packed = key === null ? undefined : kept.get(key);
    if (!packed) {
      // Kept bodies are compressed once, so they take the smallest; the rest the usual level, at less cost.
      packed = new Uint8Array(await gzip(body, { level: key === null ? constants.Z_DEFAULT_COMPRESSION : constants.Z_BEST_COMPRESSION }));
      if (key !== null) {
        if (kept.size >= KEPT) kept.delete(kept.keys().next().value!);
        kept.set(key, packed);
      }
    }
    headers.set("content-encoding", "gzip");
    headers.set("content-length", String(packed.byteLength));
    return new Response(packed, { status: response.status, headers });
  };
}
