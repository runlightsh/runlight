using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Runlight.Http;

namespace Runlight.Server;

/// <summary>
/// Gzips what the standalone server sends to anyone, for a server with no proxy in front to do it. Only public
/// responses: the tracker, the dashboard's scripts, styles, and data, and the logo. A page or an answer with
/// anything private in it is never compressed, so no secret is ever compressed beside text a visitor chose, which
/// is what BREACH reads secrets from. Each public response says it varies by Accept-Encoding, compressed or not,
/// so a cache in between keeps the two apart. The port of packages/server/src/compress.ts.
/// </summary>
internal sealed partial class Compressor
{
    /// <summary>Smaller bodies gain too little to be worth the work, and can come out larger.</summary>
    public const int MinCompressed = 1024;

    /// <summary>Compressed bodies kept, each under its validator, so the tracker and dashboard are compressed once.</summary>
    private const int Kept = 64;

    private readonly OrderedDictionary<string, byte[]> _kept = new(StringComparer.Ordinal);
    private readonly Lock _lock = new();

    [GeneratedRegex("^(text/|application/(javascript|json|manifest\\+json)|image/svg\\+xml)", RegexOptions.CultureInvariant)]
    private static partial Regex Compressible();

    [GeneratedRegex("\\bpublic\\b", RegexOptions.CultureInvariant)]
    private static partial Regex Public();

    [GeneratedRegex("\\bno-transform\\b", RegexOptions.CultureInvariant)]
    private static partial Regex NoTransform();

    [GeneratedRegex("\\bimmutable\\b", RegexOptions.CultureInvariant)]
    private static partial Regex Immutable();

    [GeneratedRegex("\\baccept-encoding\\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex AcceptEncoding();

    /// <summary>Whether the request takes gzip: named, or by <c>*</c>, with a weight above zero.</summary>
    public static bool AcceptsGzip(Request request)
    {
        string? header = request.Headers.Get("accept-encoding");
        if (string.IsNullOrEmpty(header))
        {
            return false;
        }
        bool? star = null;
        foreach (string part in header.Split(','))
        {
            string[] pieces = Js.Lower(Js.Trim(part)).Split(';');
            string name = pieces[0];
            string? q = null;
            for (int i = 1; i < pieces.Length && q == null; i++)
            {
                string param = Js.Trim(pieces[i]);
                if (param.StartsWith("q=", StringComparison.Ordinal))
                {
                    q = param;
                }
            }
            double weight = q == null ? 1 : Js.Number(q[2..]);
            bool wanted = double.IsFinite(weight) && weight > 0;
            if (name is "gzip" or "x-gzip")
            {
                return wanted;
            }
            if (name == "*")
            {
                star = wanted;
            }
        }
        return star == true;
    }

    /// <summary>The response as sent to this request: untouched unless public, and gzipped when it gains.</summary>
    public async Task<Response> CompressAsync(Request request, Response response, CancellationToken cancellationToken = default)
    {
        string cacheControl = response.Headers.Get("cache-control") ?? "";
        if (!Public().IsMatch(cacheControl) || NoTransform().IsMatch(cacheControl))
        {
            return response;
        }
        var headers = new Headers(response.Headers);
        if (!AcceptEncoding().IsMatch(headers.Get("vary") ?? ""))
        {
            headers.Append("vary", "Accept-Encoding");
        }
        string type = headers.Get("content-type") ?? "";
        if (response.Status != 200 || request.Method != "GET" || headers.Has("content-encoding") || !Compressible().IsMatch(type) || !AcceptsGzip(request))
        {
            return response.Streamed
                ? new Response((output, ct) => response.WriteToAsync(output, ct), response.Status, headers)
                : new Response(response.Bytes(), response.Status, headers);
        }
        byte[] body = await response.BytesAsync(cancellationToken).ConfigureAwait(false);
        if (body.Length < MinCompressed)
        {
            return new Response(body, response.Status, headers);
        }
        // An immutable asset is named by its content, and anything else public carries an etag that changes with it.
        string? etag = headers.Get("etag");
        string path = new Url(request.Url).Pathname;
        string? key = etag != null ? path + " " + etag : Immutable().IsMatch(cacheControl) ? path : null;
        byte[]? packed = null;
        if (key != null)
        {
            lock (_lock)
            {
                _kept.TryGetValue(key, out packed);
            }
        }
        if (packed == null)
        {
            // Kept bodies are compressed once, so they take the smallest; the rest the usual level, at less cost.
            packed = Gzip(body, key == null ? CompressionLevel.Optimal : CompressionLevel.SmallestSize);
            if (key != null)
            {
                lock (_lock)
                {
                    if (!_kept.ContainsKey(key))
                    {
                        if (_kept.Count >= Kept)
                        {
                            _kept.RemoveAt(0);
                        }
                        _kept.Add(key, packed);
                    }
                }
            }
        }
        headers.Set("content-encoding", "gzip");
        headers.Set("content-length", Js.Str(packed.Length));
        return new Response(packed, response.Status, headers);
    }

    private static byte[] Gzip(byte[] body, CompressionLevel level)
    {
        using var buffer = new MemoryStream();
        using (var gzip = new GZipStream(buffer, level, leaveOpen: true))
        {
            gzip.Write(body);
        }
        return buffer.ToArray();
    }
}
