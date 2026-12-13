package sh.runlight.server;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.zip.GZIPInputStream;
import org.junit.jupiter.api.Test;
import sh.runlight.Js;
import sh.runlight.http.Headers;
import sh.runlight.http.Request;
import sh.runlight.http.Response;
import sh.runlight.store.Stores;

/** The standalone server's gzip, as packages/server/test/compress.test.ts checks the Node one's. */
class CompressTest {
  private static final String ORIGIN = "https://stats.example.com";
  private static final long NOW = 1_791_374_400_000L; // 2026-10-07 12:00 UTC
  private static final Map<String, String> GZ = Map.of("accept-encoding", "gzip, deflate, br");
  private static final Pattern APP_ASSET = Pattern.compile("/assets/app\\.[a-f0-9]+\\.(js|css)");

  private static Standalone make() {
    return new Standalone(
        new Standalone.Options()
            .store(Stores.sqlite(":memory:"))
            .secret("s".repeat(64))
            .now(() -> NOW));
  }

  private static Request req(String path) {
    return req(path, "GET", Map.of());
  }

  private static Request req(String path, Map<String, String> headers) {
    return req(path, "GET", headers);
  }

  private static Request req(String path, String method, Map<String, String> headers) {
    return new Request(ORIGIN + path, method, Headers.of(headers), "");
  }

  private static byte[] gunzip(byte[] bytes) {
    try (GZIPInputStream in = new GZIPInputStream(new ByteArrayInputStream(bytes))) {
      return in.readAllBytes();
    } catch (IOException error) {
      throw new UncheckedIOException(error);
    }
  }

  @Test
  void theTrackerIsGzippedForABrowserThatTakesItAndTheSameScriptOnceUnpacked() {
    Standalone server = make();
    Response plain = server.handle(req("/s.js"));
    assertNull(plain.headers().get("content-encoding"));
    assertEquals("Accept-Encoding", plain.headers().get("vary"), "a cache keeps the two apart");
    String script = plain.text();

    Response packed = server.handle(req("/s.js", GZ));
    assertEquals(200, packed.status());
    assertEquals("gzip", packed.headers().get("content-encoding"));
    assertEquals("Accept-Encoding", packed.headers().get("vary"));
    assertEquals(plain.headers().get("etag"), packed.headers().get("etag"));
    assertEquals(plain.headers().get("cache-control"), packed.headers().get("cache-control"));
    byte[] body = packed.bytes();
    assertEquals(
        body.length, Integer.parseInt(packed.headers().get("content-length")), "content-length");
    assertTrue(body.length < script.length() / 1.4, body.length + " bytes from " + script.length());
    assertEquals(script, Js.decodeUtf8(gunzip(body)));

    byte[] again = server.handle(req("/s.js", GZ)).bytes();
    assertArrayEquals(body, again, "compressed once and kept");

    Response fresh =
        server.handle(
            req(
                "/s.js",
                Map.of("accept-encoding", "gzip", "if-none-match", plain.headers().get("etag"))));
    assertEquals(304, fresh.status(), "the etag still answers a recheck");
    assertNull(fresh.headers().get("content-encoding"));
    assertEquals("Accept-Encoding", fresh.headers().get("vary"));

    Response head = server.handle(req("/s.js", "HEAD", GZ));
    assertNull(head.headers().get("content-encoding"));
    assertEquals(0, head.bytes().length);
  }

  @Test
  void theDashboardsScriptAndStylesAreGzippedToo() {
    Standalone server = make();
    server.accounts.setPassword("jon@example.com", "a long password", NOW);
    Response signedIn =
        server.handle(
            new Request(
                ORIGIN + "/login",
                "POST",
                Headers.of("content-type", "application/x-www-form-urlencoded"),
                "email=jon%40example.com&password=a+long+password"));
    String cookie = String.valueOf(signedIn.headers().get("set-cookie")).split(";", -1)[0];
    Response page = server.handle(req("/", Map.of("cookie", cookie, "accept-encoding", "gzip")));
    assertEquals(200, page.status());
    assertNull(page.headers().get("content-encoding"), "a signed-in page is never compressed");
    String html = page.text();
    List<String> assets = new ArrayList<>();
    for (Matcher found = APP_ASSET.matcher(html); found.find(); ) {
      assets.add(found.group());
    }
    for (String asset : assets) {
      String plain = server.handle(req(asset)).text();
      Response packed = server.handle(req(asset, GZ));
      assertEquals("gzip", packed.headers().get("content-encoding"), asset);
      assertEquals(plain, Js.decodeUtf8(gunzip(packed.bytes())), asset);
    }
    assertEquals(2, assets.size());
  }

  @Test
  void nothingPrivateIsCompressedNorABodyTooSmallToGainNorForABrowserThatDeclines() {
    Standalone server = make();
    server.accounts.setPassword("jon@example.com", "a long password", NOW);
    for (String path : List.of("/login", "/api/sites", "/healthz")) {
      Response response = server.handle(req(path, GZ));
      assertNull(response.headers().get("content-encoding"), path);
      String vary = response.headers().get("vary");
      assertFalse(vary != null && vary.contains("Accept-Encoding"), path);
    }
    // This server has no web manifest, so a small public answer is made here to stand in for the
    // Node server's.
    Response small =
        new Compress()
            .apply(
                req("/small.css", GZ),
                new Response(
                    "a {}\n".repeat(100),
                    200,
                    Headers.of("content-type", "text/css", "cache-control", "public, max-age=60")));
    assertNull(small.headers().get("content-encoding"), "under a kilobyte stays as it is");
    assertEquals("Accept-Encoding", small.headers().get("vary"));
    // The logo is public too, but a PNG is compressed already.
    Response logo = server.handle(req("/logo.png", GZ));
    assertNull(logo.headers().get("content-encoding"));
    assertEquals("Accept-Encoding", logo.headers().get("vary"));
    for (String encoding : List.of("gzip;q=0", "identity", "br", "deflate, *;q=0")) {
      Response response = server.handle(req("/s.js", Map.of("accept-encoding", encoding)));
      assertNull(response.headers().get("content-encoding"), encoding);
    }
  }

  private static boolean takes(String value) {
    return Compress.acceptsGzip(
        new Request(
            ORIGIN,
            "GET",
            value == null ? new Headers() : Headers.of("accept-encoding", value),
            ""));
  }

  @Test
  void acceptEncodingIsReadWithItsWeights() {
    assertFalse(takes(null));
    assertFalse(takes(""));
    assertTrue(takes("gzip"));
    assertTrue(takes("GZIP"));
    assertTrue(takes("x-gzip"));
    assertTrue(takes("br, gzip;q=0.5"));
    assertFalse(takes("gzip; q=0"));
    assertFalse(takes("gzip;q=0.000"));
    assertTrue(takes("*"));
    assertFalse(takes("*;q=0"));
    assertFalse(takes("gzip;q=0, *"), "gzip refused by name stays refused");
    assertFalse(takes("deflate, br"));
    assertFalse(takes("gzip;q=abc"));
  }
}
