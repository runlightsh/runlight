<?php

declare(strict_types=1);

namespace Runlight\Server;

use Runlight\Http\Request;
use Runlight\Http\Response;

/**
 * Gzips what the standalone server sends to anyone, for a server with no proxy in front to do it. Only public
 * responses: the tracker, the dashboard's scripts, styles, and data, and the sign-in page's own. A page or an
 * answer with anything private in it is never compressed, so no secret is ever compressed beside text a visitor
 * chose, which is what BREACH reads secrets from. Each public response says it varies by Accept-Encoding,
 * compressed or not, so a cache in between keeps the two apart. This is the port of packages/server/src/compress.ts.
 *
 * PHP keeps nothing between requests, so each body is compressed for the request that asks it, at zlib's usual
 * level rather than its smallest, since the work is done again every time.
 */
final class Compress
{
    /** Smaller bodies gain too little to be worth the work, and can come out larger. */
    public const MIN_COMPRESSED = 1024;

    private const COMPRESSIBLE = '#^(text/|application/(javascript|json|manifest\+json)|image/svg\+xml)#';

    /** Whether the request takes gzip: named, or by `*`, with a weight above zero. */
    public static function acceptsGzip(Request $request): bool
    {
        $header = $request->headers->get('accept-encoding');
        if ($header === null || $header === '') {
            return false;
        }
        $star = null;
        foreach (explode(',', $header) as $part) {
            $params = explode(';', strtolower(trim($part)));
            $name = array_shift($params);
            $q = null;
            foreach ($params as $param) {
                if (str_starts_with(trim($param), 'q=')) {
                    $q = substr(trim($param), 2);
                    break;
                }
            }
            // A weight that is not a number refuses, as it does in TS, where Number() gives NaN.
            $wanted = $q === null || (is_numeric($q) && (float) $q > 0);
            if ($name === 'gzip' || $name === 'x-gzip') {
                return $wanted;
            }
            if ($name === '*') {
                $star = $wanted;
            }
        }
        return $star === true;
    }

    /**
     * Whether PHP compresses what it sends by itself. With zlib.output_compression on, it gzips the output for a
     * browser that takes it, whatever Content-Encoding says, and a body gzipped here would arrive gzipped twice.
     * PHP reads the setting as on, off, or a buffer size, and any size but zero turns it on. ob_gzhandler, started
     * by a prepended file, compresses in the same way.
     */
    public static function phpCompresses(): bool
    {
        $setting = strtolower(trim((string) ini_get('zlib.output_compression')));
        return $setting === 'on' || (int) $setting !== 0 || in_array('ob_gzhandler', ob_list_handlers(), true);
    }

    /**
     * The response to send for the request: gzipped when it is public, compressible, large enough, and the
     * browser takes it. A public response gains its Vary header in place, compressed or not.
     *
     * @param bool|null $phpCompresses whether PHP compresses its output by itself; read from its settings when null
     */
    public static function response(Request $request, Response $response, ?bool $phpCompresses = null): Response
    {
        $cacheControl = $response->headers->get('cache-control') ?? '';
        if (!preg_match('/\bpublic\b/', $cacheControl) || preg_match('/\bno-transform\b/', $cacheControl)) {
            return $response;
        }
        if (!preg_match('/\baccept-encoding\b/i', $response->headers->get('vary') ?? '')) {
            $response->headers->append('vary', 'Accept-Encoding');
        }
        // A streamed body is one too long to hold at once, so it goes as it is. Without zlib there is nothing to
        // compress with, and when PHP compresses by itself it does the work here.
        if (
            $response->status !== 200
            || $request->method !== 'GET'
            || $response->streamed()
            || $response->headers->has('content-encoding')
            || !preg_match(self::COMPRESSIBLE, $response->headers->get('content-type') ?? '')
            || !self::acceptsGzip($request)
            || !function_exists('gzencode')
            || ($phpCompresses ?? self::phpCompresses())
        ) {
            return $response;
        }
        $body = $response->text();
        if (strlen($body) < self::MIN_COMPRESSED) {
            return $response;
        }
        $packed = gzencode($body);
        if ($packed === false) {
            return $response;
        }
        $compressed = new Response($packed, $response->status, $response->headers);
        $compressed->headers->set('content-encoding', 'gzip');
        $compressed->headers->set('content-length', (string) strlen($packed));
        return $compressed;
    }
}
