# frozen_string_literal: true

require "test_helper"
require "zlib"

# The standalone server's gzip, as packages/server/test/compress.test.ts checks the Node one's.
class ServerCompressTest < Minitest::Test
  Request = Runlight::Http::Request
  Response = Runlight::Http::Response
  Compress = Runlight::Server::Compress

  ORIGIN = "https://stats.example.com"
  GZ = { "accept-encoding" => "gzip, deflate, br" }.freeze

  def setup
    @now = 1_791_374_400_000 # 2026-10-07 12:00 UTC
  end

  def make
    Runlight::Server::Standalone.new({ "store" => Databases.fresh("sqlite"), "secret" => "s" * 64, "now" => -> { @now } })
  end

  def req(path, method = "GET", headers = {}, body = "")
    Request.new("#{ORIGIN}#{path}", method: method, headers: headers, body: body)
  end

  def gunzip(bytes)
    Zlib.gunzip(bytes).force_encoding(Encoding::UTF_8)
  end

  def test_the_tracker_is_gzipped_for_a_browser_that_takes_it_and_the_same_script_once_unpacked
    server = make
    plain = server.handle(req("/s.js"))
    assert_nil plain.headers.get("content-encoding")
    assert_equal "Accept-Encoding", plain.headers.get("vary"), "a cache keeps the two apart"
    script = plain.text

    packed = server.handle(req("/s.js", "GET", GZ))
    assert_equal 200, packed.status
    assert_equal "gzip", packed.headers.get("content-encoding")
    assert_equal "Accept-Encoding", packed.headers.get("vary")
    assert_equal plain.headers.get("etag"), packed.headers.get("etag")
    assert_equal plain.headers.get("cache-control"), packed.headers.get("cache-control")
    body = packed.text
    assert_equal body.bytesize, Integer(packed.headers.get("content-length"))
    assert_operator body.bytesize, :<, script.bytesize / 1.4, "#{body.bytesize} bytes from #{script.bytesize}"
    assert_equal script, gunzip(body)

    again = server.handle(req("/s.js", "GET", GZ)).text
    assert_equal body, again, "compressed once and kept"

    fresh = server.handle(req("/s.js", "GET", { "accept-encoding" => "gzip", "if-none-match" => plain.headers.get("etag") }))
    assert_equal 304, fresh.status, "the etag still answers a recheck"
    assert_nil fresh.headers.get("content-encoding")
    assert_equal "Accept-Encoding", fresh.headers.get("vary")

    head = server.handle(req("/s.js", "HEAD", GZ))
    assert_nil head.headers.get("content-encoding")
    assert_equal "", head.text
  end

  def test_the_dashboards_script_and_styles_are_gzipped_too
    server = make
    server.accounts.set_password("jon@example.com", "a long password", @now)
    signed_in = server.handle(req("/login", "POST", { "content-type" => "application/x-www-form-urlencoded" },
                                  "email=jon%40example.com&password=a+long+password"))
    cookie = (signed_in.headers.get("set-cookie") || "").split(";")[0].to_s
    page = server.handle(req("/", "GET", { "cookie" => cookie, "accept-encoding" => "gzip" }))
    assert_equal 200, page.status
    assert_nil page.headers.get("content-encoding"), "a signed-in page is never compressed"
    html = page.text
    assets = html.scan(%r{/assets/app\.[a-f0-9]+\.(?:js|css)})
    assets.each do |asset|
      plain = server.handle(req(asset)).text
      packed = server.handle(req(asset, "GET", GZ))
      assert_equal "gzip", packed.headers.get("content-encoding"), asset
      assert_equal plain, gunzip(packed.text), asset
    end
    assert_equal 2, assets.length
  end

  def test_nothing_private_is_compressed_nor_a_body_too_small_to_gain_nor_for_a_browser_that_declines
    server = make
    server.accounts.set_password("jon@example.com", "a long password", @now)
    ["/login", "/api/sites", "/healthz"].each do |path|
      response = server.handle(req(path, "GET", GZ))
      assert_nil response.headers.get("content-encoding"), path
      refute_includes response.headers.get("vary").to_s, "Accept-Encoding", path
    end
    # This server has no web manifest, so the logo stands in for a public answer that is not compressed: an image
    # that is already packed.
    logo = server.handle(req("/logo.png", "GET", GZ))
    assert_nil logo.headers.get("content-encoding"), "a PNG stays as it is"
    assert_equal "Accept-Encoding", logo.headers.get("vary")
    ["gzip;q=0", "identity", "br", "deflate, *;q=0"].each do |encoding|
      response = server.handle(req("/s.js", "GET", { "accept-encoding" => encoding }))
      assert_nil response.headers.get("content-encoding"), encoding
    end
  end

  def test_a_public_body_under_a_kilobyte_stays_as_it_is
    compress = Compress.new
    small = Response.new("body { color: red }", headers: { "content-type" => "text/css", "cache-control" => "public, max-age=60" })
    response = compress.call(req("/small.css", "GET", GZ), small)
    assert_nil response.headers.get("content-encoding"), "under a kilobyte stays as it is"
    assert_equal "Accept-Encoding", response.headers.get("vary")
    assert_equal "body { color: red }", response.text

    named = Response.new("x" * 2000, headers: { "content-type" => "text/css", "cache-control" => "public", "vary" => "accept-encoding" })
    assert_equal "accept-encoding", compress.call(req("/named.css", "GET", GZ), named).headers.get("vary"), "Vary is not named twice"
    kept = Response.new("x" * 2000, headers: { "content-type" => "text/css", "cache-control" => "public, no-transform" })
    response = compress.call(req("/kept.css", "GET", GZ), kept)
    assert_nil response.headers.get("content-encoding"), "no-transform is left alone"
    assert_nil response.headers.get("vary")
  end

  def test_accept_encoding_is_read_with_its_weights
    takes = ->(value) { Compress.accepts_gzip?(Request.new(ORIGIN, headers: value.nil? ? {} : { "accept-encoding" => value })) }
    refute takes.call(nil)
    refute takes.call("")
    assert takes.call("gzip")
    assert takes.call("GZIP")
    assert takes.call("x-gzip")
    assert takes.call("br, gzip;q=0.5")
    refute takes.call("gzip; q=0")
    refute takes.call("gzip;q=0.000")
    assert takes.call("*")
    refute takes.call("*;q=0")
    refute takes.call("gzip;q=0, *"), "gzip refused by name stays refused"
    refute takes.call("deflate, br")
    refute takes.call("gzip;q=abc")
  end
end
