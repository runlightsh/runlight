using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using Runlight.Http;
using Runlight.Server;
using Xunit;

namespace Runlight.Tests.Server;

/// <summary>The standalone server's gzip, as packages/server/test/compress.test.ts checks the Node one's.</summary>
public sealed class CompressTests : ServerTestCase
{
    private const string Origin = "https://stats.example.com";
    private const long Now = 1_791_374_400_000; // 2026-10-07 12:00 UTC

    private static readonly Dictionary<string, string> Gz = new() { ["accept-encoding"] = "gzip, deflate, br" };

    private static Request Req(string path, string method = "GET", Dictionary<string, string>? headers = null, string body = "") =>
        new(Origin + path, method, new Headers(headers ?? []), body);

    private static async Task<Standalone> MakeAsync() => new(new StandaloneOptions
    {
        Store = await Databases.FreshAsync("sqlite"),
        Secret = new string('s', 64),
        Now = () => Now,
    });

    private static byte[] Gunzip(byte[] packed)
    {
        using var gzip = new GZipStream(new MemoryStream(packed), CompressionMode.Decompress);
        using var output = new MemoryStream();
        gzip.CopyTo(output);
        return output.ToArray();
    }

    private static string Unpacked(byte[] packed) => Js.Decode(Gunzip(packed));

    [Fact]
    public async Task The_tracker_is_gzipped_for_a_browser_that_takes_it_and_the_same_script_once_unpacked()
    {
        var server = await MakeAsync();
        var plain = await server.HandleAsync(Req("/s.js"));
        Assert.Null(plain.Headers.Get("content-encoding"));
        Assert.Equal("Accept-Encoding", plain.Headers.Get("vary")); // a cache keeps the two apart
        string script = await plain.TextAsync();

        var packed = await server.HandleAsync(Req("/s.js", headers: Gz));
        Assert.Equal(200, packed.Status);
        Assert.Equal("gzip", packed.Headers.Get("content-encoding"));
        Assert.Equal("Accept-Encoding", packed.Headers.Get("vary"));
        Assert.Equal(plain.Headers.Get("etag"), packed.Headers.Get("etag"));
        Assert.Equal(plain.Headers.Get("cache-control"), packed.Headers.Get("cache-control"));
        byte[] body = await packed.BytesAsync();
        Assert.Equal(Js.Str(body.Length), packed.Headers.Get("content-length"));
        Assert.True(body.Length < script.Length / 1.4, body.Length + " bytes from " + script.Length);
        Assert.Equal(script, Unpacked(body));

        byte[] again = await (await server.HandleAsync(Req("/s.js", headers: Gz))).BytesAsync();
        Assert.Equal(body, again); // compressed once and kept

        var fresh = await server.HandleAsync(Req("/s.js", headers: new() { ["accept-encoding"] = "gzip", ["if-none-match"] = plain.Headers.Get("etag")! }));
        Assert.Equal(304, fresh.Status); // the etag still answers a recheck
        Assert.Null(fresh.Headers.Get("content-encoding"));
        Assert.Equal("Accept-Encoding", fresh.Headers.Get("vary"));

        var head = await server.HandleAsync(Req("/s.js", "HEAD", Gz));
        Assert.Null(head.Headers.Get("content-encoding"));
        Assert.Empty(await head.BytesAsync());
    }

    [Fact]
    public async Task The_dashboards_script_and_styles_are_gzipped_too()
    {
        var server = await MakeAsync();
        await server.Accounts.SetPasswordAsync("jon@example.com", "a long password", Now);
        var signedIn = await server.HandleAsync(Req("/login", "POST", new() { ["content-type"] = "application/x-www-form-urlencoded" }, "email=jon%40example.com&password=a+long+password"));
        string cookie = (signedIn.Headers.Get("set-cookie") ?? "").Split(';')[0];
        var page = await server.HandleAsync(Req("/", headers: new() { ["cookie"] = cookie, ["accept-encoding"] = "gzip" }));
        Assert.Null(page.Headers.Get("content-encoding")); // a signed-in page is never compressed
        string html = await page.TextAsync();
        var assets = Regex.Matches(html, "/assets/app\\.[a-f0-9]+\\.(js|css)", RegexOptions.CultureInvariant).Select(m => m.Value).ToList();
        foreach (string asset in assets)
        {
            string plain = await (await server.HandleAsync(Req(asset))).TextAsync();
            var packed = await server.HandleAsync(Req(asset, headers: Gz));
            Assert.Equal("gzip", packed.Headers.Get("content-encoding"));
            Assert.Equal(plain, Unpacked(await packed.BytesAsync()));
        }
        Assert.Equal(2, assets.Count);
    }

    [Fact]
    public async Task Nothing_private_is_compressed_nor_a_body_too_small_to_gain_nor_for_a_browser_that_declines()
    {
        var server = await MakeAsync();
        await server.Accounts.SetPasswordAsync("jon@example.com", "a long password", Now);
        foreach (string path in new[] { "/login", "/api/sites", "/healthz" })
        {
            var response = await server.HandleAsync(Req(path, headers: Gz));
            Assert.Null(response.Headers.Get("content-encoding"));
            Assert.False((response.Headers.Get("vary") ?? "").Contains("Accept-Encoding", StringComparison.Ordinal), path);
        }
        var logo = await server.HandleAsync(Req("/logo.png", headers: Gz));
        Assert.Null(logo.Headers.Get("content-encoding")); // an image is compressed already
        Assert.Equal("Accept-Encoding", logo.Headers.Get("vary"));
        foreach (string encoding in new[] { "gzip;q=0", "identity", "br", "deflate, *;q=0" })
        {
            var response = await server.HandleAsync(Req("/s.js", headers: new() { ["accept-encoding"] = encoding }));
            Assert.Null(response.Headers.Get("content-encoding"));
        }
    }

    [Fact]
    public async Task A_public_body_under_a_kilobyte_stays_as_it_is_and_a_private_one_is_passed_on_untouched()
    {
        var compressor = new Compressor();
        var request = Req("/small.css", headers: Gz);
        var small = new Response(new string('a', Compressor.MinCompressed - 1), 200, new Headers { ["content-type"] = "text/css", ["cache-control"] = "public, max-age=60" });
        var kept = await compressor.CompressAsync(request, small);
        Assert.Null(kept.Headers.Get("content-encoding")); // under a kilobyte stays as it is
        Assert.Equal("Accept-Encoding", kept.Headers.Get("vary"));
        Assert.Equal(Compressor.MinCompressed - 1, (await kept.BytesAsync()).Length);

        var large = new Response(new string('a', Compressor.MinCompressed), 200, new Headers { ["content-type"] = "text/css", ["cache-control"] = "public, max-age=60", ["vary"] = "accept-encoding" });
        var packed = await compressor.CompressAsync(request, large);
        Assert.Equal("gzip", packed.Headers.Get("content-encoding"));
        Assert.Equal("accept-encoding", packed.Headers.Get("vary")); // named already, so not named twice

        var streamed = new Response((output, ct) => output.WriteAsync(new byte[4096], ct).AsTask(), 200, new Headers { ["content-type"] = "text/csv", ["cache-control"] = "no-store" });
        Assert.Same(streamed, await compressor.CompressAsync(request, streamed));
        var untransformed = new Response(new string('a', 4096), 200, new Headers { ["content-type"] = "text/css", ["cache-control"] = "public, no-transform" });
        Assert.Same(untransformed, await compressor.CompressAsync(request, untransformed));
    }

    [Fact]
    public void Accept_Encoding_is_read_with_its_weights()
    {
        static bool Takes(string? value) => Compressor.AcceptsGzip(new Request(Origin, "GET", value == null ? new Headers() : new Headers { ["accept-encoding"] = value }));
        Assert.False(Takes(null));
        Assert.False(Takes(""));
        Assert.True(Takes("gzip"));
        Assert.True(Takes("GZIP"));
        Assert.True(Takes("x-gzip"));
        Assert.True(Takes("br, gzip;q=0.5"));
        Assert.False(Takes("gzip; q=0"));
        Assert.False(Takes("gzip;q=0.000"));
        Assert.True(Takes("*"));
        Assert.False(Takes("*;q=0"));
        Assert.False(Takes("gzip;q=0, *")); // gzip refused by name stays refused
        Assert.False(Takes("deflate, br"));
        Assert.False(Takes("gzip;q=abc"));
    }
}
