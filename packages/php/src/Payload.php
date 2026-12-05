<?php

declare(strict_types=1);

namespace Runlight;

use Runlight\Http\Url;

/**
 * What the tracker sends, after validation. Anything malformed is dropped.
 *
 * A payload is an array{kind: 'pageview'|'event'|'engagement'|'vitals', site: string, url: Url, referrer: string,
 * title: string, screenWidth: ?int, screenHeight: ?int, language: string, name: string,
 * props: array<string, string>|null, pageviewId: string, engagedMs: int, scroll: ?int, vitals: ?array}, where
 * null stands for TypeScript's undefined (or, for vitals, its null).
 *
 * `vitals` is a page's Core Web Vitals as they are stored, array{lcp: ?int, inp: ?int, cls: ?int, fcp: ?int,
 * ttfb: ?int}: times in milliseconds and layout shift in thousandths, each rounded (see roundVital), or null
 * when the browser could not measure it. INP is null on a page nobody interacted with.
 *
 * `props` keeps JavaScript's key order (keys that are array indexes first, in number order, then the rest
 * as sent). PHP turns a key like "0" into an integer, so write props out with Json::encode(Json::object($props)),
 * never as a bare array, or {"0":"a"} would come out as ["a"].
 */
final class Payload
{
    public const MAX_BODY = 8 * 1024;
    /** One engagement ping covers at most the 30 minutes a session can idle. */
    private const MAX_ENGAGED_MS = 30 * 60 * 1000;
    private const MAX_PROPS = 30;

    /** A string as it came, cut to `$max` UTF-16 units: for a URL, which the parser then encodes. */
    private static function str(mixed $value, int $max): string
    {
        return is_string($value) ? Js::slice($value, 0, $max) : '';
    }

    /**
     * Text as every database can keep it: without U+0000, which Postgres refuses. Half a surrogate pair, which
     * is no character, cannot be in PHP's text: one written as an escape in JSON is U+FFFD once parsed here,
     * and bytes that are not UTF-8 are too.
     */
    public static function tidy(string $text): string
    {
        return str_replace("\0", '', Js::scrub($text));
    }

    /** Tidied text cut to `$max` characters (code points), so a character such as an emoji is never cut in half. */
    public static function cleanText(string $text, int $max): string
    {
        $clean = self::tidy($text);
        return Js::length($clean) <= $max ? $clean : mb_substr($clean, 0, $max, 'UTF-8');
    }

    /** A string the tracker sent, as it is stored. */
    private static function stored(mixed $value, int $max): string
    {
        return is_string($value) ? self::cleanText($value, $max) : '';
    }

    private static function int(mixed $value, int $min, int $max): ?int
    {
        if (!is_int($value) && !is_float($value)) {
            return null;
        }
        $value = (float) $value;
        if (is_nan($value) || is_infinite($value)) {
            return null;
        }
        return (int) min($max, max($min, Js::round($value)));
    }

    /** No page takes a minute to paint; anything longer is a clock that jumped, and is dropped. */
    private const MAX_VITAL_MS = 60_000;

    /**
     * A time as it is kept: rounded up to 10 ms, or 100 ms past ten seconds. Up, so a value never grades better
     * than it was: Google's lines all fall on a step, and 2501 ms is kept as 2510, over the 2500 line, where
     * rounding to the nearest would keep it as 2500, good. The steps keep the values a report sorts through few.
     */
    public static function roundVital(int|float $ms): int
    {
        $step = $ms <= 10_000 ? 10 : 100;
        return (int) (ceil($ms / $step) * $step);
    }

    /**
     * Layout shift in thousandths, rounded up for the same reason: to one thousandth up to 1, then to ten, up
     * to 10. Google's lines (0.1 and 0.25) fall on a step.
     */
    public static function roundShift(int|float $score): int
    {
        // In whole ten-thousandths first, as the tracker sends it, so 0.07 is 700 and not 70.00000000000001 thousandths.
        $tenThousandths = Js::round(min(10, $score) * 10_000);
        return (int) ($tenThousandths <= 10_000 ? ceil($tenThousandths / 10) : ceil($tenThousandths / 100) * 10);
    }

    /** @return array{lcp: ?int, inp: ?int, cls: ?int, fcp: ?int, ttfb: ?int}|null */
    private static function vitals(mixed $value): ?array
    {
        if (!$value instanceof \stdClass) {
            return null;
        }
        $get = static fn (string $key): mixed => property_exists($value, $key) ? $value->{$key} : null;
        $sane = static fn (mixed $x): bool => (is_int($x) || is_float($x)) && is_finite((float) $x) && $x >= 0;
        $time = static fn (mixed $x): ?int => $sane($x) && $x <= self::MAX_VITAL_MS ? self::roundVital($x) : null;
        $shift = $get('c');
        $out = ['lcp' => $time($get('l')), 'inp' => $time($get('i')), 'cls' => $sane($shift) ? self::roundShift($shift) : null, 'fcp' => $time($get('f')), 'ttfb' => $time($get('t'))];
        return array_filter($out, static fn (?int $x): bool => $x !== null) ? $out : null;
    }

    /** The events the tracker sends on its own for a link that was followed, each with the link as `url`. */
    private const LINK_EVENTS = ['Outbound link', 'File download'];

    /**
     * An automatic link event's `url` without its query string or fragment, as page paths are kept, since tokens and
     * email addresses ride in them. Done here rather than in the tracker, which has no bytes to spare, and so a
     * tracker cached from before is held to it too.
     *
     * @param array<string, string>|null $given
     * @return array<string, string>|null
     */
    private static function linkProps(string $name, ?array $given): ?array
    {
        if ($given === null || !in_array($name, self::LINK_EVENTS, true) || !array_key_exists('url', $given)) {
            return $given;
        }
        $given['url'] = preg_replace('/[?#].*\z/s', '', $given['url']) ?? $given['url'];
        return $given;
    }

    /** @return array<string, string>|null */
    private static function props(mixed $value): ?array
    {
        if (!$value instanceof \stdClass) {
            return null;
        }
        $out = [];
        $count = 0;
        foreach (self::entries($value) as [$key, $raw]) {
            if ($count >= self::MAX_PROPS) {
                break;
            }
            if (str_starts_with($key, "\u{FFFF}\0")) {
                $key = substr($key, 3);
            }
            $k = self::cleanText(Js::trim(self::tidy($key)), 60);
            if ($k === '') {
                continue;
            }
            if (is_string($raw)) {
                $text = self::cleanText($raw, 500);
            } elseif ((is_int($raw) || is_float($raw)) && is_finite((float) $raw)) {
                // JSON.parse reads every number as a double, so a long integer is rounded as it is there.
                $text = Js::string((float) $raw);
            } elseif (is_bool($raw)) {
                $text = $raw ? 'true' : 'false';
            } else {
                continue;
            }
            // TypeScript reads props into an object with no prototype, so a prop named __proto__ is kept like any other.
            $out[$k] = $text;
            $count++;
        }
        if ($count === 0) {
            return null;
        }
        $ordered = [];
        foreach (self::entries((object) $out) as [$key, $text]) {
            $ordered[$key] = $text;
        }
        return $ordered;
    }

    /**
     * An object's entries in JavaScript's order: keys that are array indexes first, ascending, then the
     * rest in the order they were added.
     *
     * @return list<array{string, mixed}>
     */
    private static function entries(\stdClass $object): array
    {
        $indexes = [];
        $names = [];
        foreach (get_object_vars($object) as $key => $item) {
            $key = (string) $key;
            if (preg_match('/^(0|[1-9][0-9]{0,9})$/D', $key) && (int) $key <= 4294967294) {
                $indexes[(int) $key] = [$key, $item];
            } else {
                $names[] = [$key, $item];
            }
        }
        ksort($indexes, SORT_NUMERIC);
        return [...array_values($indexes), ...$names];
    }

    /**
     * Reads JSON as JSON.parse does where PHP differs: text that is not UTF-8 is repaired as a TextDecoder
     * would, a lone surrogate escape reads as U+FFFD (which is how the SDK stores it), long integers become
     * doubles, and nesting has no practical limit.
     */
    private static function parse(string $text): mixed
    {
        // Escapes are read left to right so an escaped backslash is never taken for the start of one.
        $text = preg_replace_callback(
            '/\\\\(?:(?<pair>u[dD][89abAB][0-9a-fA-F]{2}\\\\u[dD][c-fC-F][0-9a-fA-F]{2})|(?<lone>u[dD][89a-fA-F][0-9a-fA-F]{2})|.)/s',
            fn (array $m) => ($m['lone'] ?? '') !== '' ? '�' : $m[0],
            $text,
        ) ?? $text;
        // PHP cannot hold an object's key that starts with U+0000, and refuses the whole body for one. Such a key
        // gets U+FFFF in front, which props() takes off again, so it is read as any other key is.
        if (str_contains($text, '"\\u0000')) {
            $text = preg_replace_callback(
                '/"((?:[^"\\\\]|\\\\.)*+)"(\s*:)?/s',
                static fn (array $m): string => ($m[2] ?? '') !== '' && str_starts_with($m[1], '\\u0000') ? '"\\uffff' . $m[1] . '"' . $m[2] : $m[0],
                $text,
            ) ?? $text;
        }
        return json_decode($text, false, 100000, JSON_THROW_ON_ERROR);
    }

    /**
     * @return array{kind: string, site: string, url: Url, referrer: string, title: string, screenWidth: ?int,
     *   screenHeight: ?int, language: string, name: string, props: array<string, string>|null, pageviewId: string,
     *   engagedMs: int, scroll: ?int, vitals: array{lcp: ?int, inp: ?int, cls: ?int, fcp: ?int, ttfb: ?int}|null}|null
     */
    public static function parsePayload(string $text): ?array
    {
        $text = Js::scrub($text);
        if (Js::length($text) > self::MAX_BODY) {
            return null;
        }
        try {
            $body = self::parse($text);
        } catch (\JsonException) {
            return null;
        }
        if (!$body instanceof \stdClass) {
            return null;
        }
        $get = fn (string $key): mixed => property_exists($body, $key) ? $body->{$key} : null;

        $kind = $get('k');
        if ($kind !== 'pageview' && $kind !== 'event' && $kind !== 'engagement' && $kind !== 'vitals') {
            return null;
        }

        $url = Url::parse(self::str($get('u'), 2048));
        if ($url === null || ($url->protocol !== 'http:' && $url->protocol !== 'https:')) {
            return null;
        }

        $name = Js::trim(self::stored($get('n'), 120));
        if ($kind === 'event' && $name === '') {
            return null;
        }

        $pageviewId = self::str($get('i'), 32);
        if ($pageviewId !== '' && !preg_match('/^[a-z0-9]+$/iD', $pageviewId)) {
            return null;
        }
        if (($kind === 'engagement' || $kind === 'vitals') && $pageviewId === '') {
            return null;
        }
        $measured = $kind === 'vitals' ? self::vitals($get('v')) : null;
        if ($kind === 'vitals' && $measured === null) {
            return null;
        }

        return [
            'kind' => $kind,
            'site' => self::stored($get('s'), 64),
            'url' => $url,
            'referrer' => self::str($get('r'), 2048),
            'title' => self::stored($get('t'), 500),
            'screenWidth' => self::int($get('w'), 0, 20000),
            'screenHeight' => self::int($get('h'), 0, 20000),
            'language' => self::stored($get('l'), 35),
            'name' => $name,
            'props' => $kind === 'event' ? self::linkProps($name, self::props($get('p'))) : null,
            'pageviewId' => $pageviewId,
            'engagedMs' => $kind === 'engagement' ? self::int($get('e'), 0, self::MAX_ENGAGED_MS) ?? 0 : 0,
            'scroll' => self::int($get('d'), 0, 100),
            'vitals' => $measured,
        ];
    }
}
