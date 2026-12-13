package sh.runlight.server;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.io.UncheckedIOException;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.regex.Pattern;
import java.util.zip.Deflater;
import java.util.zip.GZIPOutputStream;
import sh.runlight.Js;
import sh.runlight.http.Headers;
import sh.runlight.http.Request;
import sh.runlight.http.Response;
import sh.runlight.http.Url;

/**
 * Gzips what the standalone server sends to anyone, for a server with no proxy in front to do it,
 * as packages/server/src/compress.ts does. Only public responses: the tracker, the dashboard's
 * scripts, styles, and data, and the sign-in pages' script and styles. A page or an answer with
 * anything private in it is never compressed, so no secret is ever compressed beside text a visitor
 * chose, which is what BREACH reads secrets from. Each public response says it varies by
 * Accept-Encoding, compressed or not, so a cache in between keeps the two apart.
 */
public final class Compress {
  /** Smaller bodies gain too little to be worth the work, and can come out larger. */
  public static final int MIN_COMPRESSED = 1024;

  /**
   * Compressed bodies kept, each under its validator, so the tracker and dashboard are compressed
   * once.
   */
  private static final int KEPT = 64;

  private static final Pattern COMPRESSIBLE =
      Pattern.compile("^(text/|application/(javascript|json|manifest\\+json)|image/svg\\+xml)");

  private static final Pattern PUBLIC = Pattern.compile("\\bpublic\\b");
  private static final Pattern NO_TRANSFORM = Pattern.compile("\\bno-transform\\b");
  private static final Pattern IMMUTABLE = Pattern.compile("\\bimmutable\\b");
  private static final Pattern ACCEPT_ENCODING =
      Pattern.compile("\\baccept-encoding\\b", Pattern.CASE_INSENSITIVE);

  /** Oldest first, taken under its own lock, since requests are answered on many threads. */
  private final Map<String, byte[]> kept = new LinkedHashMap<>();

  /** Whether the request takes gzip: named, or by {@code *}, with a weight above zero. */
  public static boolean acceptsGzip(Request request) {
    String header = request.headers().get("accept-encoding");
    if (header == null || header.isEmpty()) {
      return false;
    }
    Boolean star = null;
    for (String part : header.split(",", -1)) {
      String[] params = Js.lower(Js.trim(part)).split(";", -1);
      String name = params[0];
      String q = null;
      for (int i = 1; i < params.length && q == null; i++) {
        String param = Js.trim(params[i]);
        if (param.startsWith("q=")) {
          q = param;
        }
      }
      double weight = q == null ? 1 : Js.toNumber(q.substring(2));
      boolean wanted = !Double.isNaN(weight) && !Double.isInfinite(weight) && weight > 0;
      if (name.equals("gzip") || name.equals("x-gzip")) {
        return wanted;
      }
      if (name.equals("*")) {
        star = wanted;
      }
    }
    return Boolean.TRUE.equals(star);
  }

  /** The response, gzipped when it is public and the request takes it, and as it is otherwise. */
  public Response apply(Request request, Response response) {
    String cacheControl = response.headers().get("cache-control");
    cacheControl = cacheControl == null ? "" : cacheControl;
    if (!PUBLIC.matcher(cacheControl).find() || NO_TRANSFORM.matcher(cacheControl).find()) {
      return response;
    }
    Headers headers = new Headers(response.headers());
    String vary = headers.get("vary");
    if (!ACCEPT_ENCODING.matcher(vary == null ? "" : vary).find()) {
      headers.append("vary", "Accept-Encoding");
    }
    String type = headers.get("content-type");
    int status = response.status();
    if (status != 200
        || !request.method().equals("GET")
        || headers.has("content-encoding")
        || !COMPRESSIBLE.matcher(type == null ? "" : type).find()
        || !acceptsGzip(request)) {
      return response.streamed()
          ? new Response(response::writeTo, status, headers)
          : new Response(response.bytes(), status, headers);
    }
    // An empty body is under the least worth compressing too, so it is sent as it is here.
    byte[] body = response.bytes();
    if (body.length < MIN_COMPRESSED) {
      return new Response(body, status, headers);
    }
    // An immutable asset is named by its content, and anything else public carries an etag that
    // changes with it.
    String etag = headers.get("etag");
    String path = new Url(request.url()).pathname;
    String key =
        etag != null ? path + " " + etag : IMMUTABLE.matcher(cacheControl).find() ? path : null;
    byte[] packed = null;
    if (key != null) {
      synchronized (kept) {
        packed = kept.get(key);
      }
    }
    if (packed == null) {
      // Kept bodies are compressed once, so they take the smallest; the rest the usual level, at
      // less cost.
      packed = gzip(body, key == null ? Deflater.DEFAULT_COMPRESSION : Deflater.BEST_COMPRESSION);
      if (key != null) {
        synchronized (kept) {
          if (!kept.containsKey(key) && kept.size() >= KEPT) {
            kept.remove(kept.keySet().iterator().next());
          }
          kept.put(key, packed);
        }
      }
    }
    headers.set("content-encoding", "gzip");
    headers.set("content-length", String.valueOf(packed.length));
    return new Response(packed, status, headers);
  }

  private static byte[] gzip(byte[] body, int level) {
    ByteArrayOutputStream out = new ByteArrayOutputStream(body.length / 2 + 64);
    try (Leveled zip = new Leveled(out, level)) {
      zip.write(body);
    } catch (IOException error) {
      throw new UncheckedIOException(error);
    }
    return out.toByteArray();
  }

  /** A gzip stream at a level of the caller's choosing, which GZIPOutputStream does not take. */
  private static final class Leveled extends GZIPOutputStream {
    Leveled(OutputStream out, int level) throws IOException {
      super(out);
      def.setLevel(level);
    }
  }
}
