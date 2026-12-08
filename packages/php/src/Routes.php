<?php

declare(strict_types=1);

namespace Runlight;

use Runlight\Accounts\Web;
use Runlight\Db\TablesBusy;
use Runlight\Http\FetchError;
use Runlight\Http\Headers;
use Runlight\Http\Request;
use Runlight\Http\Response;
use Runlight\Http\SearchParams;
use Runlight\Http\Url;
use Runlight\Importers\Http as ImportHttp;
use Runlight\Importers\ImportError;
use Runlight\Importers\Index as Importers;
use Runlight\Importers\Visits;
use Runlight\Mail\MailError;
use Runlight\Mail\Transports;
use Runlight\Store\SqlStore;

/**
 * The dashboard, its API, the tracker, the MCP server, and OAuth, under one base path, as routes.ts serves them.
 *
 * Options (the TypeScript names, read with array_key_exists where absence means something):
 * - basePath: where the routes are mounted. Default "/runlight".
 * - token: required to read stats. Send it as `Authorization: Bearer <token>`, or open the dashboard once with
 *   `?token=<token>` and a cookie is set. Absent means RUNLIGHT_TOKEN. Without one, the dashboard and API are
 *   open only when NODE_ENV is "development", and answer 503 everywhere else. Pass null to leave them open
 *   everywhere, for example behind your own auth middleware.
 * - authorize: callable(Request): bool|'member'|'read', your own check instead of a token. True is full access,
 *   "member" changes everything but the install-wide controls (the mail service, the assistant's settings, and
 *   deleting a site), "read" reads every site's stats and changes nothing (as an API token can).
 * - cronSecret: also accepted as a bearer token on POST /api/check. Defaults to CRON_SECRET.
 * - observeKey: lets another site report AI agent fetches to POST /api/observe. Defaults to RUNLIGHT_OBSERVE_KEY.
 * - signOut, signIn: links the dashboard shows. The standalone server sets them.
 * - accounts: true for sign-in accounts, or a Runlight\Accounts\Web of your own.
 * - geoCredit: credits DB-IP in the dashboard's footer.
 * - cms: the CMS that adds the script to every page, such as "WordPress", when Runlight runs inside one. The
 *   dashboard then says so in place of the steps to add the script, and pages of the same origin, the CMS's own
 *   admin, may show the whole dashboard in a frame. The WordPress, Drupal, and Craft plugins set it.
 * - csrf: callable(): string, a token the dashboard sends back with every change it makes, in an x-runlight-csrf
 *   header, and the OAuth consent form in a csrf field, for an authorize that checks where a change comes from, as
 *   a CMS checks its own forms. Asked for each time the dashboard or the form is shown. The WordPress plugin gives
 *   a nonce.
 * - origin: the address people open the app at, such as https://example.com.
 * - ownHosts: callable(): iterable<string>, more names the dashboard is reached at.
 * - accountOf: callable(Request): ?string, the account a request comes from (internal, for the standalone server).
 * - tokenMade: callable(array $token, string $by): bool, notes who made a token (internal).
 * - tokensOf: callable(string $by): array<string, true>, the ids of the tokens an account made, so a member sees and
 *   revokes only their own (internal).
 */
final class Routes
{
    public const COOKIE = 'runlight_token';
    public const IMPLEMENTATION = ['library' => 'runlight/runlight', 'language' => 'php'];

    /** API tokens start with this, so they are told apart from the main token. */
    public const TOKEN_PREFIX = 'rl_';
    /** The header a shared dashboard sends its share id in. */
    public const SHARE_HEADER = 'x-runlight-share';
    /** The header an embedded dashboard sends its session in. */
    public const EMBED_HEADER = 'x-runlight-embed';
    /** What a share, or the dashboard inside a CMS, can read: one site's reports, nothing that changes anything. */
    public const SHARED_PATHS = ['/api/sites', '/api/icon', '/api/realtime', '/api/stats', '/api/series', '/api/rhythm', '/api/breakdown', '/api/goals', '/api/event-props', '/api/export', '/api/funnels', '/api/journeys', '/api/vitals'];
    /** Where the tracker's click rules go; the script ships with this string in their place. */
    private const RULES_PLACEHOLDER = '"__RUNLIGHT_RULES__"';
    /** Where the picker's one allowed receiver goes, the dashboard origin its ticket names. */
    private const PICK_TARGET_PLACEHOLDER = '"__RUNLIGHT_PICK_TARGET__"';
    /** Where the hostnames of the site its ticket names go, as JSON inside a string. */
    private const PICK_HOSTS_PLACEHOLDER = '"__RUNLIGHT_PICK_HOSTS__"';
    /** Where the relay page the picker sends its choice to goes, the return address its ticket names. */
    private const PICK_RETURN_PLACEHOLDER = '"__RUNLIGHT_PICK_RETURN__"';
    /** Where the nonce the dashboard made for this pick goes, which the relay page hands back to it. */
    private const PICK_NONCE_PLACEHOLDER = '"__RUNLIGHT_PICK_NONCE__"';
    /** What the dashboard names one pick by, so its relay page answers only the tab that started it. */
    private const PICK_NONCE = '/^[a-f0-9]{32}\z/';
    /** How long a picker ticket works: long enough to find the element, not to be kept. */
    public const PICK_TICKET_MS = 30 * 60_000;
    /** Questions one person may put to the assistant in an hour, and at once. */
    public const ASK_PER_HOUR = 30;
    public const ASK_AT_ONCE = 2;
    /** Questions each viewer may ask a day, until an owner sets another number. */
    public const VIEWER_DAILY = 50;
    private const SHARE_ID = '/^[a-f0-9]{32}\z/';
    /** How long an embed ticket works: long enough for the admin page to load its frame, never to be kept. */
    public const EMBED_TICKET_MS = 5 * 60_000;
    /** How long an embedded dashboard reads before the admin page has to be loaded again for a new ticket. */
    public const EMBED_SESSION_MS = 60 * 60_000;
    private const PATH_DIMENSIONS = ['page', 'entry', 'exit', 'ai_page'];
    /** runlight.ts's LINK_DOMAIN_CHECK: the path on every link domain that answers when the domain reaches this Runlight. */
    private const LINK_DOMAIN_CHECK = '/.well-known/runlight-link-domain';
    /** runlight.ts's RETENTION_MONTHS: the choices for how long a site keeps its visits. */
    private const RETENTION_MONTHS = [6, 12, 24, 36, 60];

    public const DASHBOARD_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

    /** The longest domain name there can be. Anything longer is refused before a pattern reads it. */
    private const MAX_DOMAIN = 253;

    /** A domain name, such as go.example.com. */
    public const DOMAIN_NAME = '/^(?=.{1,253}\z)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}\z/';

    /** @var array<string, string> the files in assets/, read once per process */
    private static array $assets = [];

    /** @var \Runlight\Runlight */
    private readonly object $rl;
    private readonly string $base;
    private readonly ?string $token;
    private readonly ?string $cronSecret;
    private readonly ?string $observeKey;
    private readonly ?string $origin;
    /** @var array<string, mixed> */
    private readonly array $options;
    private bool $warned = false;
    private readonly ?Web $web;
    private readonly ?string $signIn;
    private readonly ?string $signOut;
    /** @var (\Closure(Request): ?string)|null */
    private readonly ?\Closure $accountOf;
    /** @var (\Closure(array<string, mixed>, string): bool)|null */
    private readonly ?\Closure $tokenMade;
    /** @var (\Closure(string): array<string, true>)|null */
    private readonly ?\Closure $tokensOf;
    /** @var array<string, mixed> */
    private readonly array $oauth;

    /** Requests from a manage token, already checked against its one site, act as the owner's. */
    private \WeakMap $managed;
    /** Requests from a member: full access apart from the install-wide controls. */
    private \WeakMap $members;
    /** @var array<string, array{body: string, etag: string, at: int}> the tracker per site, rebuilt when goals change */
    private array $trackers = [];

    /**
     * @param \Runlight\Runlight $runlight
     * @param array<string, mixed> $options
     */
    public function __construct(object $runlight, array $options = [])
    {
        $this->rl = $runlight;
        $this->options = $options;
        $this->managed = new \WeakMap();
        $this->members = new \WeakMap();
        $this->base = self::normaliseBase(array_key_exists('basePath', $options) && $options['basePath'] !== null ? (string) $options['basePath'] : '/runlight');
        // Null leaves the routes open on purpose; an unset RUNLIGHT_TOKEN is no token (""), never open.
        $this->token = array_key_exists('token', $options) ? ($options['token'] === null ? null : (string) $options['token']) : (Env::get('RUNLIGHT_TOKEN') ?? '');
        if ($runlight instanceof Runlight) {
            $runlight->warnIfShort('token', $this->token);
        }
        $this->cronSecret = isset($options['cronSecret']) ? (string) $options['cronSecret'] : Env::get('CRON_SECRET');
        $this->observeKey = isset($options['observeKey']) ? (string) $options['observeKey'] : Env::get('RUNLIGHT_OBSERVE_KEY');
        $this->origin = Js::truthy($options['origin'] ?? null) ? (new Url((string) $options['origin']))->origin() : null;
        // A link domain leaves these paths to the app, so the dashboard stays reachable on every name.
        $mount = $this->base !== '' ? $this->base : '/';
        if (!in_array($mount, $runlight->routeBases, true)) {
            $runlight->routeBases[] = $mount;
        }

        // Accounts: the standalone server passes its own, and an app turns them on with true. Sessions need a secret
        // that outlives the request; in development without one, a made-up one kept in the database does.
        // An app left open on purpose (token: null) is treated like development here.
        $token = $this->token;
        $openSetup = $token === null || (($token === '') && self::isDevelopment());
        $accountSecret = $runlight->secret ?? ($openSetup && ($options['accounts'] ?? null) === true ? self::madeUpSecret($runlight) : null);
        $accounts = $options['accounts'] ?? null;
        if ($accounts instanceof Web) {
            $this->web = $accounts;
        } elseif ($accounts === true && $accountSecret !== null && $accountSecret !== '') {
            $web = [
                'runlight' => $runlight,
                'secret' => $accountSecret,
                'base' => $this->base,
                'now' => fn (): int => $runlight->now(),
                // The app's token proves who may make the first account; in development without one, anyone may.
                'firstAccount' => $token !== null && $token !== '' ? ['token' => $token] : ($openSetup ? 'open' : 'locked'),
                'forgot' => 'https://runlight.sh/docs/configuration/#accounts',
            ];
            if (Js::truthy($options['origin'] ?? null)) {
                $home = (new Url((string) $options['origin']))->origin();
                $web['home'] = fn (): ?string => $home;
            }
            $this->web = new Web($web);
        } else {
            $this->web = null;
        }

        $web = $this->web;
        $this->signIn = isset($options['signIn']) ? (string) $options['signIn'] : ($web ? "{$this->base}/login" : null);
        $this->signOut = isset($options['signOut']) ? (string) $options['signOut'] : ($web ? "{$this->base}/logout" : null);
        $this->accountOf = isset($options['accountOf']) ? \Closure::fromCallable($options['accountOf']) : ($web ? fn (Request $r): ?string => $web->accountOf($r) : null);
        $this->tokenMade = isset($options['tokenMade']) ? \Closure::fromCallable($options['tokenMade']) : ($web ? fn (array $row, string $by): bool => $web->tokenMade($row, $by) : null);
        $this->tokensOf = isset($options['tokensOf']) ? \Closure::fromCallable($options['tokensOf']) : ($web ? fn (string $by): array => $web->tokensOf($by) : null);
        $authorize = $options['authorize'] ?? null;
        $oauth = [
            'runlight' => $runlight,
            'base' => $this->base,
            'isOwner' => fn (Request $r): bool => $this->canRead($r) === true,
            // An account kept to one site connects no apps either, so it is told so rather than sent to sign in again.
            'isReader' => fn (Request $r): bool => isset($this->sessionScope($r)['site']) || ($authorize !== null ? $authorize($r) === 'read' : ($web ? $web->access($r) === 'read' : false)),
            'isSiteOnly' => fn (Request $r): bool => isset($this->sessionScope($r)['site']),
            // Whether Runlight's own accounts are on, so an app's sign-in acts as the person who allowed it.
            'personal' => $web !== null,
        ];
        if ($this->signIn !== null && $this->signIn !== '') {
            $oauth['signIn'] = $this->signIn;
        }
        if ($this->accountOf !== null) {
            $oauth['accountOf'] = $this->accountOf;
        }
        if ($this->tokenMade !== null) {
            $oauth['tokenMade'] = $this->tokenMade;
        }
        if (isset($options['csrf'])) {
            $oauth['csrf'] = \Closure::fromCallable($options['csrf']);
        }
        $this->oauth = $oauth;
    }

    // Helpers that need nothing of an instance.

    /**
     * The secret sessions are signed with where none was given and the app runs open. TypeScript makes one up
     * for the life of its process; a PHP process serves one request, so one made up there would sign everyone
     * out on the next. It is kept in the database instead, where every request finds the same one.
     */
    private static function madeUpSecret(object $runlight): string
    {
        try {
            $runlight->store->migrate();
            return $runlight->store->settingOrAdd('accounts-secret', static fn (): string => Hash::randomId(32));
        } catch (\Throwable) {
            // A database that cannot be reached answers for itself on the request; until then nobody is signed in.
            return Hash::randomId(32);
        }
    }

    private static function escapeHtml(string $value): string
    {
        return strtr($value, ['&' => '&amp;', '<' => '&lt;', '>' => '&gt;', '"' => '&quot;', "'" => '&#39;']);
    }

    /** The discovery documents OAuth clients read: two of OAuth's own, and OpenID's, which some clients try first. */
    private static function isOauthDocument(string $path): bool
    {
        return str_starts_with($path, '/.well-known/oauth-') || str_starts_with($path, '/.well-known/openid-configuration');
    }

    private static function isDevelopment(): bool
    {
        return Env::get('NODE_ENV') === 'development';
    }

    /**
     * An error the dashboard can show in its own language: `code` names it and
     * `params` fill its placeholders, while `error` stays the English message.
     *
     * @param array<string, string>|null $params
     * @param array<string, string> $headers
     */
    public static function coded(string $error, string $code, int $status, ?array $params = null, array $headers = []): Response
    {
        $body = ['error' => $error, 'code' => $code];
        if ($params !== null) {
            $body['params'] = (object) $params;
        }
        return self::json($body, $status, $headers);
    }

    /**
     * A refusal from a check elsewhere: its own code and params when the error
     * carries them, or else `fallback` with its English words as `detail`.
     */
    private static function refused(\Throwable $error, string $fallback, int $status = 400): Response
    {
        // Only public properties are seen from here, as only an error with its own code has one.
        $own = get_object_vars($error);
        if (is_string($own['code'] ?? null)) {
            return self::coded($error->getMessage(), $own['code'], $status, is_array($own['params'] ?? null) ? $own['params'] : null);
        }
        return self::coded($error->getMessage(), $fallback, $status, ['detail' => $error->getMessage()]);
    }

    /** @param array<string, string> $headers */
    public static function json(mixed $body, int $status = 200, array $headers = []): Response
    {
        return new Response(Json::encode($body), $status, array_merge(['content-type' => 'application/json; charset=utf-8', 'cache-control' => 'no-store', 'x-content-type-options' => 'nosniff'], $headers));
    }

    /**
     * Whether a request's body is JSON by its media type. A cross-site form or a
     * no-cors fetch can only send text/plain, urlencoded, or multipart, so a JSON
     * media type proves the request came from a page allowed to send it. A
     * substring test would accept "text/plain; application/json", which can.
     */
    public static function isJson(Request $request): bool
    {
        return Js::lower(Js::trim(explode(';', $request->headers->get('content-type') ?? '')[0])) === 'application/json';
    }

    /** A Host or X-Forwarded-Host value as a bare name: lowercase, with no port, no final dot, and no www. */
    public static function hostName(string $value): string
    {
        $first = Js::lower(Js::trim(explode(',', $value)[0]));
        if (str_starts_with($first, '[')) {
            $close = strpos($first, ']');
            $name = $close === false ? '' : substr($first, 0, $close + 1);
        } else {
            $name = (string) preg_replace('/:\d*\z/', '', $first);
        }
        return (string) preg_replace('/^www\./', '', rtrim($name, '.'));
    }

    /**
     * Whether a domain name is one kept for private networks or tests, or has
     * an IPv4 address inside it (as nip.io answers). The link-domain check
     * fetches from it, so a name inside the install's own network must never
     * get that far; names that only resolve there are refused when fetched.
     */
    private static function privateName(string $domain): bool
    {
        if (preg_match('/(^|\.)\d{1,3}(\.\d{1,3}){3}(\.|\z)/', $domain)) {
            return true;
        }
        return (bool) preg_match('/\.(internal|intranet|private|local|localhost|localdomain|lan|home|corp|home\.arpa|arpa|test|invalid|example)\z/', $domain);
    }

    /** What passes for an email address: something@somewhere.tld, with no spaces, quotes, or angle brackets. */
    private static function isEmail(string $value): bool
    {
        return Runlight::isEmail($value);
    }

    /**
     * Answers a read for a site counted by another install by asking that install,
     * with its token and its own id for the site, and handing back what it says.
     *
     * @param array<string, mixed> $remote
     */
    private function passThrough(array $remote, string $path, Url $url, ?Request $request = null, ?int $maxBytes = null): Response
    {
        $target = new Url($remote['url'] . $path);
        $query = $target->searchParams();
        foreach ($url->searchParams() as $key => $value) {
            $query->append((string) $key, $value);
        }
        $query->set('site', (string) $remote['site']);
        $target->setSearchParams($query);
        // A change made from the hub goes on to the install with its JSON body; reads carry none.
        $write = $request !== null && $request->method !== 'GET' && $request->method !== 'HEAD';
        $headers = ['authorization' => "Bearer {$remote['token']}"];
        if ($write && Js::truthy($request->headers->get('content-type'))) {
            $headers['content-type'] = (string) $request->headers->get('content-type');
        }
        $host = (new Url((string) $remote['url']))->host();
        try {
            $init = [
                'method' => $write ? $request->method : 'GET',
                'headers' => $headers,
                // A long report or an export is worked out in full before the install sends a byte, so reads get
                // two minutes.
                'timeoutMs' => $write ? 30_000 : 120_000,
            ];
            if ($write) {
                $init['body'] = $request->text();
            }
            // An install that answers with a redirect gets no fetch of somewhere else on its behalf.
            if ($maxBytes !== null) {
                $init['maxBytes'] = $maxBytes;
            }
            $answer = Safefetch::installFetch($target->href(), [...$init, 'local' => $this->rl->localInstalls], $this->rl->fetcher);
        } catch (\Throwable $error) {
            if ($error instanceof FetchError && $error->timedOut) {
                return self::coded("$host took too long to answer. Try a shorter range.", 'remote_slow', 504, ['host' => $host]);
            }
            return self::coded("Could not reach $host", 'unreachable', 502, ['host' => $host]);
        }
        // What comes back is shown from this server's origin, so it is never taken as a page:
        // JSON, or a download for exports, with sniffing off and nothing allowed to run.
        $download = $path === '/api/export' || ($path === '/api/breakdown' && $url->searchParams()->get('format') === 'csv');
        $back = [
            'cache-control' => 'private, no-store',
            'x-content-type-options' => 'nosniff',
            'content-security-policy' => "default-src 'none'; frame-ancestors 'none'",
            'content-type' => $download ? (str_starts_with($answer->headers->get('content-type') ?? '', 'text/csv') ? 'text/csv; charset=utf-8' : 'application/zip') : 'application/json; charset=utf-8',
        ];
        if ($download) {
            $name = preg_match('/filename="([A-Za-z0-9._-]+)"/', $answer->headers->get('content-disposition') ?? '', $m) ? $m[1] : 'runlight-export';
            $back['content-disposition'] = "attachment; filename=\"$name\"";
        }
        if ($answer->status >= 300 && $answer->status < 400) {
            return self::coded("$host answered with a redirect", 'redirected', 502, ['host' => $host]);
        }
        // The install's own errors say what went wrong there; a refused token is this server's problem to report.
        if ($answer->status === 401) {
            return self::coded("$host refused the token. Connect it again from the site's settings.", 'token_refused', 502, ['host' => $host]);
        }
        // An install's own error is shown here, so it says where it came from, keeps only short text, and
        // carries its code and params for the dashboard to put in its own words.
        if ($answer->status >= 400 && !$download) {
            try {
                // No further than an error could need.
                $text = Body::readTextCapped($answer, 65_536);
            } catch (\Throwable) {
                $text = '';
            }
            $body = null;
            if ($text !== '') {
                [$parsed, $value] = Js::parseJson($text);
                $body = $parsed && Js::isObject($value) ? $value : null;
            }
            $read = fn (string $key): mixed => $body === null ? null : Js::get($body, $key);
            $params = [];
            $given = $read('params');
            if (Js::truthy($given) && Js::isObject($given)) {
                foreach ((array) $given as $k => $v) {
                    if (is_string($v)) {
                        $params[] = [Js::slice((string) $k, 0, 40), Js::slice($v, 0, 200)];
                    }
                }
                $params = array_slice($params, 0, 10);
            }
            $error = $read('error');
            $out = ['error' => "$host: " . (is_string($error) ? Js::slice($error, 0, 300) : "answered {$answer->status}")];
            $code = $read('code');
            if (is_string($code) && preg_match('/^[a-z_]{1,40}\z/', $code)) {
                $out['code'] = $code;
                $fields = [];
                foreach ($params as [$k, $v]) {
                    $fields[$k] = $v;
                }
                $out['params'] = (object) $fields;
            }
            return self::json($out, $answer->status, $back);
        }
        return new Response($answer->text(), $answer->status, $back);
    }

    /** A plain page in a visitor's language, for unsubscribing and for a share link that is gone. */
    private static function smallPage(string $lang, string $body, int $status = 200, string $script = ''): Response
    {
        return new Response(
            "<!doctype html><html lang=\"$lang\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"robots\" content=\"noindex\"><title>Runlight</title>\n"
            . '<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f4f4f5;font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;color:#111827}main{max-width:420px;margin:24px;padding:32px;background:#fff;border:1px solid #e5e7eb;border-radius:14px}h1{font-size:20px;margin:0 0 12px}p{margin:0 0 20px;color:#4b5563}button{height:40px;padding:0 18px;border:0;border-radius:8px;background:#111827;color:#fff;font:inherit;font-weight:600;cursor:pointer}</style></head><body><main>'
            . "$body</main>" . ($script !== '' ? '<script src="' . self::escapeHtml($script) . '"></script>' : '') . '</body></html>',
            $status,
            [
                'content-type' => 'text/html; charset=utf-8',
                'cache-control' => 'no-store',
                'content-security-policy' => $script !== ''
                    ? "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
                    : "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
                'referrer-policy' => 'no-referrer',
            ],
        );
    }

    /**
     * Rows of objects as CSV, with a column for every key the first row has, in the units a spreadsheet reads.
     *
     * @param list<array<string, mixed>> $rows
     * @param array{timezone: string, interval?: string, dimension?: string} $sheet
     */
    private static function rowsCsv(array $rows, array $sheet): string
    {
        $readable = array_map(fn (array $r) => self::sheetRow($r, $sheet), $rows);
        $header = $readable ? array_map('strval', array_keys($readable[0])) : ['value'];
        return Zip::csv($header, array_map(fn (array $r) => array_map(fn (string $k) => array_key_exists($k, $r) ? $r[$k] : null, $header), $readable));
    }

    /**
     * One row for a spreadsheet: a bucket's start as the site's local date (and hour), rates as percents,
     * durations in seconds, and paths as people write them.
     *
     * @param array<string, mixed> $row
     * @param array{timezone: string, interval?: string, dimension?: string} $sheet
     * @return array<string, mixed>
     */
    private static function sheetRow(array $row, array $sheet): array
    {
        $out = [];
        foreach ($row as $key => $value) {
            $key = (string) $key;
            $number = is_int($value) || is_float($value);
            if ($key === 'start' && $number) {
                $hour = ($sheet['interval'] ?? null) === 'hour' ? ' ' . str_pad((string) Time::localWeekdayHour((int) $value, $sheet['timezone'])[1], 2, '0', STR_PAD_LEFT) . ':00' : '';
                $out['date'] = Time::localDate((int) $value, $sheet['timezone']) . $hour;
            } elseif ($key === 'bounceRate' && $number) {
                $out['bounceRatePercent'] = Js::round($value * 1000) / 10;
            } elseif (($key === 'visitDuration' || $key === 'timeOnPage') && $number) {
                $out["{$key}Seconds"] = Js::round($value / 1000);
            } elseif ($key === 'value' && is_string($value) && in_array($sheet['dimension'] ?? '', self::PATH_DIMENSIONS, true)) {
                $out['value'] = Sources::readablePath($value);
            } else {
                $out[$key] = $value;
            }
        }
        return $out;
    }

    /** A file to save, never shown in the browser or kept in a shared cache. */
    private static function download(string $name, string $body, string $type): Response
    {
        return new Response($body, 200, [
            'content-type' => $type,
            'content-disposition' => 'attachment; filename="' . preg_replace('/[^A-Za-z0-9._-]/u', '-', $name) . '"',
            'cache-control' => 'private, no-store',
        ]);
    }

    private static function constantTimeEqual(string $a, string $b): bool
    {
        return strlen($a) === strlen($b) && hash_equals($a, $b);
    }

    public static function cookieValue(string $token): string
    {
        return Hash::sha256("runlight-cookie:$token");
    }

    public static function readCookie(Request $request, string $name): string
    {
        foreach (explode(';', $request->headers->get('cookie') ?? '') as $part) {
            $pieces = explode('=', Js::trim($part));
            if (array_shift($pieces) === $name) {
                return implode('=', $pieces);
            }
        }
        return '';
    }

    public static function bearer(Request $request): string
    {
        $header = $request->headers->get('authorization') ?? '';
        return strtolower(substr($header, 0, 7)) === 'bearer ' ? Js::trim(substr($header, 7)) : '';
    }

    public static function normaliseBase(string $path): string
    {
        $trimmed = '/' . preg_replace('#^/+|/+\z#', '', $path);
        return $trimmed === '/' ? '' : $trimmed;
    }

    private static function escapeAttr(string $value): string
    {
        return strtr($value, ['&' => '&#38;', '"' => '&#34;', '<' => '&#60;', '>' => '&#62;']);
    }

    /** A file from assets/, which scripts/php-assets.mts copies from the TypeScript SDK's generated files. */
    private static function asset(string $name): string
    {
        if (!isset(self::$assets[$name])) {
            $text = @file_get_contents(__DIR__ . "/../assets/$name");
            if ($text === false) {
                throw new \RuntimeException("Runlight: assets/$name is missing; run npm run php-assets.");
            }
            self::$assets[$name] = $text;
        }
        return self::$assets[$name];
    }

    /** @return array<string, string> each language but English, as the dashboard fetches them */
    private static function locales(): array
    {
        static $locales = null;
        if ($locales === null) {
            $all = Json::decode(self::asset('locales.json'), true);
            unset($all['en']);
            $locales = $all;
        }
        return $locales;
    }

    private static function hash(string $name): string
    {
        return (string) Version::build()[$name];
    }

    private static function localeUrls(string $base): string
    {
        $urls = [];
        foreach (array_keys(self::locales()) as $code) {
            $urls[$code] = "$base/assets/locale.$code." . self::hash('localesHash') . '.json';
        }
        return Json::encode((object) $urls);
    }

    /**
     * The dashboard's page, which holds no data: the API it calls checks access. `$embed` is the dashboard inside a
     * CMS's admin pages: its session (empty once its ticket was used or ran out) and the admin origin that frames it.
     *
     * @param array{session: string, origin: string}|null $embed
     */
    public static function dashboard(string $base, string $share = '', string $signOut = '', bool $geoCredit = false, bool $accounts = false, string $signIn = '', ?array $embed = null, string $cms = '', string $csrf = ''): string
    {
        $b = self::escapeAttr($base);
        $hash = self::hash('dashboardHash');
        $attributes = ($share !== '' ? ' data-share="' . self::escapeAttr($share) . '"' : '')
            . ($signOut !== '' ? ' data-sign-out="' . self::escapeAttr($signOut) . '"' : '')
            . ($signIn !== '' ? ' data-sign-in="' . self::escapeAttr($signIn) . '"' : '')
            . ($geoCredit ? ' data-geo-credit=""' : '')
            . ($accounts ? ' data-accounts=""' : '')
            . ($cms !== '' ? ' data-cms="' . self::escapeAttr($cms) . '"' : '')
            . ($csrf !== '' ? ' data-csrf="' . self::escapeAttr($csrf) . '"' : '')
            . ($embed !== null ? ' data-embed="' . self::escapeAttr($embed['session']) . '" data-embed-origin="' . self::escapeAttr($embed['origin']) . '"' : '');
        return "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<meta name=\"robots\" content=\"noindex\">\n<title>Runlight</title>\n"
            . '<link rel="icon" href="' . Brand::runlightIcon() . "\">\n"
            . "<link rel=\"stylesheet\" href=\"$b/assets/app.$hash.css\">\n</head>\n<body>\n"
            . "<div id=\"app\" data-base=\"$b\"$attributes data-world=\"$b/assets/world." . self::hash('worldHash') . ".json\" data-places=\"$b/assets/places." . self::hash('placesHash') . '.json" data-locales="' . self::escapeAttr(self::localeUrls($base)) . "\"></div>\n"
            . "<script type=\"module\" src=\"$b/assets/app.$hash.js\"></script>\n</body>\n</html>\n";
    }

    private static function sharedPath(string $path): bool
    {
        return in_array($path, self::SHARED_PATHS, true) || (bool) preg_match('#^/api/goals/[a-f0-9]{24}\z#', $path);
    }

    /**
     * A goal's conversions one at a time, and the way each visit got there. Each is one person's day on the
     * site, so a share link or a dashboard embedded in a CMS never reads them, as neither reads the live feed;
     * everyone who may read the site's reports otherwise can.
     */
    private static function conversionsPath(string $path): bool
    {
        return (bool) preg_match('#^/api/goals/[a-f0-9]{24}/conversions(/[A-Za-z0-9_-]{1,100})?\z#', $path);
    }

    /** What a signed-in reader kept to one site, or an API token, may read. */
    private static function readPath(string $path): bool
    {
        return self::sharedPath($path) || self::conversionsPath($path);
    }

    /**
     * What a manage token, held by a Runlight hub, may read and change: one
     * site's goals, funnels, short links, link domains, email reports, and share
     * links, along with its name, timezone, and retention, and tickets for the
     * element picker. It may read which mail service sends reports, through GET
     * /api/mail, which hides the service's keys. Never people, tokens, changes to
     * the mail service, imports, or other sites.
     */
    public static function managePath(string $method, string $path): bool
    {
        if (preg_match('#^/api/links/import#', $path)) {
            return false;
        }
        if (preg_match('#^/api/(links|link-domains|reports|goals|funnels|shares)(/|\z)#', $path)) {
            return true;
        }
        if ($path === '/api/pick') {
            return $method === 'POST';
        }
        if ($path === '/api/mail') {
            return $method === 'GET';
        }
        if (preg_match('#^/api/sites/[^/]+\z#', $path)) {
            return $method === 'PATCH';
        }
        return false;
    }

    /** A dashboard's origin, which a picker ticket names. */
    private static function isOrigin(string $value): bool
    {
        return (bool) preg_match('#^https?://[^/?\#' . Js::SPACE . ']+\z#u', Js::scrub($value));
    }

    /** The relay page on a dashboard's origin: the dashboard's address with /pick-return on the end. */
    private static function isPickReturn(string $value): bool
    {
        return (bool) preg_match('#^https?://[^/?\#' . Js::SPACE . ']+(/[^?\#' . Js::SPACE . ']*)?/pick-return\z#u', Js::scrub($value));
    }

    /**
     * One part of a URL path with its percent escapes decoded, or null when they are broken (such as %E0 or
     * %zz). A route answers null as it does a name it does not know, never with an error.
     */
    private static function decodePart(string $part): ?string
    {
        return Js::decodeURIComponent($part);
    }

    /** `String(body[key] ?? fallback)`. */
    private static function text(\stdClass $body, string $key, string $fallback = ''): string
    {
        $value = Js::get($body, $key);
        return $value === null || $value instanceof Undefined ? $fallback : Js::string($value);
    }

    private static function defined(\stdClass $body, string $key): bool
    {
        return !(Js::get($body, $key) instanceof Undefined);
    }

    /** A JSON value as plain PHP arrays, the shape the core's methods take; undefined becomes null. */
    private static function plain(mixed $value): mixed
    {
        if ($value instanceof Undefined) {
            return null;
        }
        return Json::decode(Json::encode($value), true);
    }

    /** `Object.fromEntries(Object.entries(value).map(([k, v]) => [k, String(v)]))` for an object, else nothing. */
    private static function credentials(mixed $value): array
    {
        $out = [];
        if (Js::truthy($value) && Js::isObject($value)) {
            foreach ((array) $value as $k => $v) {
                $out[(string) $k] = Js::string($v);
            }
        }
        return $out;
    }

    /** A whole number from a query, within 1 and `$max`, or `$fallback` for anything else: a fraction, a huge number, or text. */
    private static function whole(?string $value, int $fallback, int $max): int
    {
        $n = Js::number($value);
        if (is_float($n) && ($n !== floor($n) || abs($n) > 9007199254740991.0)) {
            return $fallback;
        }
        if (!is_int($n) && !is_float($n)) {
            return $fallback;
        }
        $n = (int) $n;
        return $n >= 1 ? min($n, $max) : $fallback;
    }

    // The routes.

    private function sites(): array
    {
        return $this->rl->sites();
    }

    private function store(): SqlStore
    {
        return $this->rl->store;
    }

    /**
     * A hub's manage token and an account kept to one site reach one site's settings and nothing of the install's,
     * so neither is taken at its word about where this app lives: the Host of a request is the caller's to choose.
     */
    private function restricted(Request $request): bool
    {
        return isset($this->managed[$request]) || isset($this->sessionScope($request)['site']);
    }

    /** Whether this request acts as the owner. "read" is someone signed in who may only read, such as a viewer. */
    private function sessionScope(Request $request): ?array
    {
        return $this->web !== null ? $this->web->signedIn($request) : null;
    }

    private function canRead(Request $request): bool|string
    {
        if (isset($this->managed[$request])) {
            return true;
        }
        // An app signed in where there are no accounts was allowed by the owner, so it acts as the owner.
        if ($this->web === null) {
            $app = $this->appToken($request);
            if ($app !== null) {
                $now = $this->rl->now();
                if ($app['lastUsedAt'] === null || $now - $app['lastUsedAt'] > 60_000) {
                    $this->store()->touchToken($app['id'], $now);
                }
                return true;
            }
        }
        $authorize = $this->options['authorize'] ?? null;
        if ($authorize !== null || $this->web !== null) {
            // A script's bearer token still has full access beside the sign-ins.
            $given = self::bearer($request);
            if ($authorize === null && $this->token !== null && $this->token !== '' && $given !== '' && self::constantTimeEqual($given, $this->token)) {
                return true;
            }
            $scoped = $this->sessionScope($request);
            if (isset($scoped['site']) && str_starts_with(substr((new Url($request->url))->pathname, strlen($this->base)), '/oauth/')) return false;
            $answer = $authorize !== null ? $authorize($request) : $this->web->access($request);
            // A member changes things like an owner, apart from the few controls adminOnly() names.
            if ($answer === 'member') {
                $this->members[$request] = true;
            }
            return $answer === 'read' ? 'read' : ($answer === true || $answer === 'member');
        }
        if ($this->token === null) {
            return true;
        }
        if ($this->token === '') {
            // Fails closed: only a process that says it is in development runs open.
            if (!self::isDevelopment()) {
                return 'unconfigured';
            }
            if (!$this->warned) {
                $this->warned = true;
                Log::write('Runlight: no RUNLIGHT_TOKEN set, so the dashboard is open because NODE_ENV is development. Anywhere else it answers 503 until a token is set.');
            }
            return true;
        }
        $given = self::bearer($request);
        if ($given !== '' && self::constantTimeEqual($given, $this->token)) {
            return true;
        }
        $cookie = self::readCookie($request, self::COOKIE);
        return $cookie !== '' && self::constantTimeEqual($cookie, self::cookieValue($this->token));
    }

    /** The controls a member cannot change: the mail service and its keys, the assistant's settings, a site's agents key, and deleting a site. */
    private static function adminOnly(string $path, string $method): bool
    {
        return ($path === '/api/mail' && ($method === 'PUT' || $method === 'DELETE'))
            || ($path === '/api/assistant' && ($method === 'PUT' || $method === 'DELETE'))
            || ($path === '/api/assistant/limits' && $method === 'PUT')
            || ($path === '/api/assistant/models' && $method === 'POST')
            || ($path === '/api/observe-key/new' && $method === 'POST')
            || (preg_match('#^/api/sites/[^/]+\z#', $path) && $method === 'DELETE');
    }

    /**
     * An API token from the bearer header: read-only, and maybe limited to one site. An app's sign-in
     * (the account scope) is not one: it acts as a person, so it is answered as a sign-in (appToken()).
     *
     * @return array<string, mixed>|null
     */
    private function apiToken(Request $request): ?array
    {
        $given = self::bearer($request);
        if (!str_starts_with($given, self::TOKEN_PREFIX)) {
            return null;
        }
        $this->rl->init();
        $row = $this->store()->tokenByHash(Hash::sha256($given));
        if ($row === null || $row['scope'] === 'account') {
            return null;
        }
        $now = $this->rl->now();
        // At most once a minute, so a busy assistant does not write on every call.
        if ($row['lastUsedAt'] === null || $now - $row['lastUsedAt'] > 60_000) {
            $this->store()->touchToken($row['id'], $now);
        }
        return $row;
    }

    /**
     * An app's sign-in from the bearer header: a token Sign in with Runlight made, which acts as the account
     * that allowed it. Where there are accounts, the account side answers who that is; where there are none,
     * only the owner could allow it, so it acts as the owner.
     *
     * @return array<string, mixed>|null
     */
    private function appToken(Request $request): ?array
    {
        $given = self::bearer($request);
        if (!str_starts_with($given, self::TOKEN_PREFIX)) {
            return null;
        }
        $this->rl->init();
        $row = $this->store()->tokenByHash(Hash::sha256($given));
        return $row !== null && $row['scope'] === 'account' ? $row : null;
    }

    /**
     * Who may read stats: the owner (true), an API token or a read-only sign-in, or nobody.
     *
     * @return true|array<string, mixed>|false|'unconfigured'
     */
    private function reader(Request $request): bool|array|string
    {
        $token = $this->apiToken($request);
        if ($token !== null) {
            // A key for the dashboard inside a CMS gets tickets and reads nothing itself.
            return $token['scope'] === 'embed' ? false : $token;
        }
        if (($this->options['authorize'] ?? null) !== null || $this->web !== null) {
            $access = $this->canRead($request);
            // A read-only sign-in reads like an API token for every site.
            return $access === 'read' ? ['id' => '', 'name' => '', 'site' => '', 'scope' => 'read', 'hash' => '', 'hint' => '', 'createdAt' => 0, 'lastUsedAt' => null] : $access === true;
        }
        $access = $this->canRead($request);
        return $access === 'read' ? false : $access;
    }

    /** The most test emails and samples a site sends in an hour, and test emails the install sends, whoever asks. */
    private const MAIL_PER_HOUR = 20;
    private const HOUR_MS = 3_600_000;

    /**
     * Takes one of the mails a site may send in an hour (`site:<id>`), or the install's test emails (`test`), which
     * belong to no site. False when they are used up. A member can add a site's reports and send each a sample, so
     * the minute between samples alone would still let them send without end. PHP forgets memory between requests,
     * so when each went out is kept in the install's settings, and of callers at once each counts.
     */
    private function takeMail(string $bucket, int $at): bool
    {
        $full = false;
        $taken = $this->store()->editSetting("mail-hour:$bucket", static function (array $sent) use ($at, &$full): ?array {
            $kept = array_values(array_filter($sent, static fn ($t): bool => is_int($t) && $at - $t < self::HOUR_MS));
            $full = count($kept) >= self::MAIL_PER_HOUR;
            return $full ? null : [...$kept, $at];
        });
        return $taken && !$full;
    }

    /** Gives back a mail takeMail() took at `$at`, when it did not go out. */
    private function releaseMail(string $bucket, int $at): void
    {
        $this->store()->editSetting("mail-hour:$bucket", static function (array $sent) use ($at): ?array {
            $index = array_search($at, $sent, true);
            if ($index === false) {
                return null;
            }
            array_splice($sent, (int) $index, 1);
            return array_values($sent);
        });
    }

    private static function mailHourly(): Response
    {
        return self::coded(self::MAIL_PER_HOUR . ' test emails and samples went out in the last hour. Try again later.', 'mail_hourly', 429, ['count' => (string) self::MAIL_PER_HOUR]);
    }

    /** The refusal for a hub that asks for something only safe once this app knows its own address. */
    private static function originNeeded(): Response
    {
        return self::coded("Set this Runlight's own address first (RUNLIGHT_URL on the server, or origin in routes()), so a connected hub can add link domains and email reports.", 'origin_needed', 400);
    }

    private static function denied(bool|string $result): Response
    {
        if ($result === 'read') {
            return self::coded('Only an owner can change this', 'owner_only', 403);
        }
        return $result === 'unconfigured'
            ? self::coded('Set RUNLIGHT_TOKEN, or pass token or authorize to routes(). Without one, Runlight only runs open when NODE_ENV is development.', 'token_unset', 503)
            : self::coded('Unauthorized', 'unauthorized', 401);
    }

    /** @return array<string, mixed>|Response */
    private function querySite(Url $url): array|Response
    {
        return $this->rl->site($url->searchParams()->get('site')) ?? self::coded('Unknown site', 'unknown_site', 404);
    }

    /**
     * `$clicks` is for the short link reports, whose "all" reaches back to the oldest click as well as the oldest visit.
     *
     * @param array<string, mixed> $site
     * @return array{query: array<string, mixed>, range: array<string, mixed>, compared: ?array<string, mixed>}|Response
     */
    private function readQuery(Url $url, array $site, bool $clicks = false): array|Response
    {
        $params = $url->searchParams();
        $filters = [];
        if (count($params->getAll('filter')) > Query::MAX_FILTERS) {
            return self::coded('Use at most ' . Query::MAX_FILTERS . ' filters at once.', 'filters_max', 400, ['max' => (string) Query::MAX_FILTERS]);
        }
        foreach ($params->getAll('filter') as $raw) {
            $filter = Query::parseFilter($raw);
            if ($filter === null) {
                return self::coded("Bad filter \"$raw\". Use dimension:is|not|contains:value.", 'filter_bad', 400, ['filter' => $raw]);
            }
            $filters[] = $filter;
        }
        $now = $this->rl->now();
        $firstDate = null;
        if ($params->get('period') === 'all') {
            $seen = $this->store()->firstSeen($site['id']);
            // Clicks imported as daily counts belong to no visit, and may be older than any.
            $clicked = $clicks ? $this->store()->firstClick($site['id']) : null;
            $first = $seen === null ? $clicked : ($clicked === null ? $seen : min($seen, $clicked));
            if ($first !== null) {
                $firstDate = Time::localDate((int) $first, $site['timezone']);
            }
        }
        $range = Time::resolveRange(['period' => $params->get('period'), 'from' => $params->get('from'), 'to' => $params->get('to'), 'interval' => $params->get('interval')], $site['timezone'], $now, $firstDate);
        if ($range === null) {
            return self::coded('Bad date range. Use period, or from and to as YYYY-MM-DD.', 'range_bad', 400);
        }
        $query = ['site' => $site['id'], 'from' => $range['from'], 'to' => $range['to'], 'filters' => $filters];
        // compare=false is the older spelling of off.
        $raw = $params->get('compare') ?? 'previous';
        $mode = $raw === 'false' ? 'off' : $raw;
        if (!in_array($mode, ['previous', 'year', 'custom', 'off'], true)) {
            return self::coded("Bad compare \"$raw\". Use previous, year, custom, or off.", 'compare_bad', 400, ['compare' => $raw]);
        }
        $compared = Time::compareRange($range, $mode, $site['timezone'], ['from' => $params->get('compare_from'), 'to' => $params->get('compare_to')]);
        if ($mode === 'custom' && $compared === null) {
            return self::coded('Bad comparison range. Use compare_from and compare_to as YYYY-MM-DD.', 'compare_range_bad', 400);
        }
        return ['query' => $query, 'range' => $range, 'compared' => $compared];
    }

    private static function readJson(Request $request): \stdClass|Response
    {
        // A form posted from another site cannot carry this content type without CORS.
        if (!self::isJson($request)) {
            return self::coded('Send JSON', 'send_json', 415);
        }
        [$parsed, $body] = Js::parseJson($request->text());
        return $parsed && $body instanceof \stdClass ? $body : self::coded('Send a JSON object', 'send_object', 400);
    }

    /**
     * The checks a link domain passes before a site gets it, from Settings or from an import: the name as it
     * is kept, or the refusal to send.
     */
    private function checkLinkDomain(Request $request, Url $url, string $site, string $value): string|Response
    {
        $given = Js::lower(Js::trim($value));
        if (Js::length($given) > self::MAX_DOMAIN) {
            return self::coded('That is not a domain name', 'domain_invalid', 400);
        }
        $domain = (string) preg_replace('#^https?://#', '', $given);
        $domain = rtrim((string) preg_replace('#/.*\z#s', '', $domain), '.');
        $domain = (string) preg_replace('/^www\./', '', $domain);
        if (!preg_match(self::DOMAIN_NAME, $domain)) {
            return self::coded('That is not a domain name', 'domain_invalid', 400);
        }
        if (self::privateName($domain) || Safefetch::resolvesPrivately($domain)) {
            return self::coded("$domain is not a public domain name. Use one that browsers anywhere can reach.", 'domain_not_public', 400, ['domain' => $domain]);
        }
        // A link domain answers every path on it, so it must never be where the dashboard or a counted site lives.
        // The request's own Host is the caller's to choose, so the configured address and the names people
        // signed in from count too. A hub cannot know every name this app answers on, so it adds none until
        // the app knows its own address, and neither does an account kept to one site, which has a hub's reach.
        if ($this->restricted($request) && $this->origin === null) {
            return self::originNeeded();
        }
        $here = array_filter([$request->headers->get('host'), $request->headers->get('x-forwarded-host'), $url->host()], fn ($h) => Js::truthy($h));
        $own = [...($this->origin !== null ? [(new Url($this->origin))->host()] : []), ...$here];
        if (isset($this->options['ownHosts'])) {
            foreach (($this->options['ownHosts'])() as $host) {
                $own[] = (string) $host;
            }
        }
        $taken = array_map(self::hostName(...), $own);
        foreach ($this->sites() as $s) {
            array_push($taken, ...$s['hostnames']);
            array_push($taken, ...($this->rl->remote($s['id'])['hostnames'] ?? []));
        }
        if (in_array($domain, $taken, true)) {
            return self::coded("$domain is where this dashboard or one of your sites lives. Use a separate domain or subdomain for short links, such as go.$domain.", 'domain_in_use', 400, ['domain' => $domain]);
        }
        // A name under another site's, such as t.a.com for a.com or www.a.com, would serve redirects on that site's
        // name, so only someone who can reach every site adds one: a member of one site on a shared install, or a hub,
        // cannot. Their own site's names are theirs to use, as go.example.com is for example.com.
        if ($this->restricted($request)) {
            foreach ($this->sites() as $s) {
                if ($s['id'] === $site) {
                    continue;
                }
                foreach ([...$s['hostnames'], ...($this->rl->remote($s['id'])['hostnames'] ?? [])] as $name) {
                    $host = self::hostName($name);
                    if (str_ends_with($domain, ".$host")) {
                        return self::coded("$domain is under $host, which belongs to another site. Only someone with access to that site can add it.", 'domain_other_site', 403, ['domain' => $domain, 'host' => $host]);
                    }
                }
            }
        }
        foreach ($this->store()->linkDomains() as $d) {
            if ($d['domain'] === $domain) {
                if ($d['site'] !== $site) {
                    return self::coded("$domain already belongs to another site", 'domain_taken', 409, ['domain' => $domain]);
                }
                break;
            }
        }
        return $domain;
    }

    private function linksApi(Request $request, string $path, Url $url): Response
    {
        $this->rl->init();
        $site = $this->querySite($url);
        if ($site instanceof Response) {
            return $site;
        }
        $store = $this->store();
        $ownDomains = fn (): array => array_values(array_map(fn (array $d) => $d['domain'], array_filter($store->linkDomains(), fn (array $d) => $d['site'] === $site['id'])));
        try {
            if ($path === '/api/link-domains') {
                if ($request->method === 'GET') {
                    return self::json(['domains' => $ownDomains()]);
                }
                if ($request->method === 'POST') {
                    $body = self::readJson($request);
                    if ($body instanceof Response) {
                        return $body;
                    }
                    $domain = $this->checkLinkDomain($request, $url, $site['id'], self::text($body, 'domain'));
                    if ($domain instanceof Response) {
                        return $domain;
                    }
                    $store->addLinkDomain($domain, $site['id'], $this->rl->now());
                    $this->rl->forgetLinkDomains();
                    return self::json(['domain' => $domain], 201);
                }
            }
            if (preg_match('#^/api/link-domains/([^/]+)/check\z#', $path, $checkMatch) && $request->method === 'GET') {
                $domain = self::decodePart($checkMatch[1]);
                if ($domain === null || !in_array($domain, $ownDomains(), true)) {
                    return self::coded('Unknown domain', 'unknown_domain', 404);
                }
                // One added before names inside private networks were refused is never fetched.
                // What the check found, as a code the dashboard says in its own words, beside the English reason.
                // Where the domain should point, for the setup steps: this server's name, and its public addresses
                // for a bare domain, which takes an A record. A server reached by its address has no name to give.
                $ownHost = $this->origin !== null ? (new Url($this->origin))->hostname : $url->hostname;
                $target = ['host' => $ownHost, 'addresses' => Safefetch::publicAddresses($ownHost)];
                $result = function (string $code, string $reason, ?array $params = null) use ($domain, $target): Response {
                    $out = ['domain' => $domain, 'working' => $code === '', 'reason' => $reason, 'target' => $target];
                    if ($code !== '') {
                        $out['code'] = $code;
                        if ($params !== null) {
                            $out['params'] = (object) $params;
                        }
                    }
                    return self::json($out);
                };
                if (!preg_match(self::DOMAIN_NAME, $domain) || self::privateName($domain)) {
                    return $result('check_not_public', 'is not a public domain name');
                }
                try {
                    // Only a public address is fetched, whatever the name resolves to now, so the check cannot be pointed
                    // into a private network.
                    $answer = Safefetch::publicFetch("https://$domain" . self::LINK_DOMAIN_CHECK, ['timeoutMs' => 5000, 'maxBytes' => 16_384, 'truncate' => true], $this->rl->fetcher);
                    try {
                        [$parsed, $body] = Js::parseJson($answer->text());
                    } catch (\Throwable) {
                        $parsed = false;
                        $body = null;
                    }
                    $body = $parsed && Js::isObject($body) ? $body : null;
                    if ($answer->ok() && $body !== null && Js::get($body, 'runlight') === true && Js::get($body, 'domain') === $domain) {
                        return $result('', '');
                    }
                    return $answer->ok() ? $result('check_not_runlight', 'answered, but not from Runlight') : $result('check_status', "answered {$answer->status}", ['status' => (string) $answer->status]);
                } catch (\Throwable $error) {
                    // A refused private address answers as a closed port does, so the check tells nothing about a private network.
                    return $error instanceof FetchError && $error->timedOut ? $result('check_timeout', 'timed out') : $result('check_https', 'could not connect over HTTPS');
                }
            }

            if (preg_match('#^/api/link-domains/([^/]+)\z#', $path, $domainMatch) && $request->method === 'DELETE') {
                $domain = self::decodePart($domainMatch[1]);
                if ($domain === null || !in_array($domain, $ownDomains(), true)) {
                    return self::coded('Unknown domain', 'unknown_domain', 404);
                }
                $store->removeLinkDomain($domain);
                $this->rl->forgetLinkDomains();
                return self::json(['ok' => true]);
            }

            if ($path === '/api/links') {
                if ($request->method === 'GET') {
                    $read = $this->readQuery($url, $site, true);
                    if ($read instanceof Response) {
                        return $read;
                    }
                    $links = $store->links($site['id'], $read['range']['from'], $read['range']['to']);
                    // Links on a removed domain are served from the app's own path until it is added back.
                    return self::json(['prefix' => $url->origin() . $this->rl->linkPath, 'domains' => $ownDomains(), 'links' => $links]);
                }
                if ($request->method === 'POST') {
                    $body = self::readJson($request);
                    if ($body instanceof Response) {
                        return $body;
                    }
                    $input = ['url' => self::text($body, 'url')];
                    foreach (['name', 'slug', 'domain'] as $key) {
                        if (self::defined($body, $key)) {
                            $input[$key] = Js::string(Js::get($body, $key));
                        }
                    }
                    $link = $this->rl->links->create($site['id'], $input);
                    return self::json(['link' => $link], 201);
                }
            }

            // One step of an import from another shortener; the page calls again with the cursor.
            if (preg_match('#^/api/links/import/([a-z]+)\z#', $path, $importMatch) && $request->method === 'POST') {
                $body = self::readJson($request);
                if ($body instanceof Response) {
                    return $body;
                }
                $cursor = Js::get($body, 'cursor');
                $done = Js::number(Js::get($body, 'done') instanceof Undefined ? NAN : Js::get($body, 'done'));
                try {
                    $step = Importers::importStep(
                        $this->rl,
                        $site['id'],
                        $importMatch[1],
                        self::credentials(Js::get($body, 'credentials')),
                        is_string($cursor) ? $cursor : null,
                        is_float($done) && is_nan($done) ? 0 : $done,
                        // An imported link's domain passes the same checks as one added in Settings, or the link comes over without it.
                        function (string $domain) use ($request, $url, $site): ?string {
                            $checked = $this->checkLinkDomain($request, $url, $site['id'], $domain);
                            return $checked instanceof Response ? null : $checked;
                        },
                    );
                    return self::json($step);
                } catch (ImportError $error) {
                    return self::refused($error, 'import_failed');
                }
            }

            if ($path === '/api/links/import' && $request->method === 'POST') {
                $body = self::readJson($request);
                if ($body instanceof Response) {
                    return $body;
                }
                // Rows that are not objects (null, a number) are dropped rather than failing the import.
                $given = Js::get($body, 'rows');
                if (!is_array($given)) {
                    return self::coded('Send rows as a list', 'rows_needed', 400);
                }
                $rows = array_slice(array_values(array_filter($given, fn ($row) => $row instanceof \stdClass)), 0, 5000);
                return self::json($this->rl->links->import($site['id'], array_map(self::plain(...), $rows)));
            }

            if (preg_match('#^/api/links/([a-f0-9]+)\z#', $path, $linkMatch)) {
                $id = $linkMatch[1];
                if ($request->method === 'GET') {
                    $link = $store->linkById($id);
                    if ($link === null || $link['site'] !== $site['id']) {
                        return self::coded('Unknown link', 'unknown_link', 404);
                    }
                    $read = $this->readQuery($url, $site, true);
                    if ($read instanceof Response) {
                        return $read;
                    }
                    $range = $read['range'];
                    $by = fn (string $dimension): array => Query::isSessionDimension($dimension) ? $store->linkBreakdown($site['id'], $id, $range['from'], $range['to'], $dimension, 10) : [];
                    $series = $store->linkSeries($site['id'], $id, Time::buckets($range, $site['timezone']));
                    $clicks = 0;
                    foreach ($series as $p) {
                        $clicks += $p['clicks'];
                    }
                    return self::json([
                        'link' => $link,
                        'range' => ['from' => $range['fromDate'], 'to' => $range['toDate'], 'interval' => $range['interval'], 'timezone' => $site['timezone']],
                        'clicks' => $clicks,
                        'series' => $series,
                        'sources' => $by('source'),
                        'referrers' => $by('referrer'),
                        'countries' => $by('country'),
                        'devices' => $by('device'),
                        'browsers' => $by('browser'),
                    ]);
                }
                $owned = $store->linkById($id);
                if ($owned === null || $owned['site'] !== $site['id']) {
                    return self::coded('Unknown link', 'unknown_link', 404);
                }
                if ($request->method === 'PATCH') {
                    $body = self::readJson($request);
                    if ($body instanceof Response) {
                        return $body;
                    }
                    $patch = [];
                    foreach (['url', 'name', 'slug', 'domain'] as $key) {
                        if (self::defined($body, $key)) {
                            $patch[$key] = Js::string(Js::get($body, $key));
                        }
                    }
                    return self::json(['link' => $this->rl->links->update($id, $patch)]);
                }
                if ($request->method === 'DELETE') {
                    $this->rl->links->remove($id);
                    return self::json(['ok' => true]);
                }
            }
        } catch (LinkError $error) {
            return self::coded($error->getMessage(), $error->code, 400, $error->params);
        } catch (\RangeException $error) {
            return self::coded($error->getMessage(), 'unknown_link', 404);
        }
        return self::coded('Not found', 'not_found', 404);
    }

    /** The key picker tickets are signed with, made on first use and kept in the database for every process. */
    private function pickKey(): string
    {
        $this->rl->init();
        // Written only if no other request wrote one first, so nothing signed with a key that lost goes stale.
        return $this->store()->settingOrAdd('pick-key', static fn (): string => Hash::randomId(32));
    }

    /**
     * A ticket that lets the picker, on `site`'s pages, send its choice to `origin`, the dashboard that asked, for half
     * an hour. With a return address and a nonce it sends it there, to the relay page, which hands it to the dashboard
     * tab that made the nonce; without them, as an older dashboard asks, to the tab that opened the site.
     *
     * @param array{url: string, nonce: string}|null $back
     */
    private function pickTicket(string $origin, string $site, ?array $back = null): string
    {
        $payload = ($this->rl->now() + self::PICK_TICKET_MS) . '.' . bin2hex($site) . '.' . bin2hex($origin) . ($back !== null ? '.' . bin2hex($back['url']) . '.' . $back['nonce'] : '');
        return "$payload." . Hash::hmac($this->pickKey(), $payload);
    }

    /**
     * What a picker ticket names, or null when it is not one this install signed or has run out.
     *
     * @return array{origin: string, site: string, back?: array{url: string, nonce: string}}|null
     */
    private function pickTarget(string $ticket): ?array
    {
        if (!preg_match('/^(\d+)\.([a-f0-9]{2,512})\.([a-f0-9]{2,512})(?:\.([a-f0-9]{2,2048})\.([a-f0-9]{32}))?\.([a-f0-9]{64})\z/', $ticket, $parts) || Js::number($parts[1]) < $this->rl->now()) {
            return null;
        }
        if (!self::constantTimeEqual($parts[6], Hash::hmac($this->pickKey(), substr($ticket, 0, (int) strrpos($ticket, '.'))))) {
            return null;
        }
        $unhex = fn (string $text): string => Js::scrub((string) hex2bin(substr($text, 0, strlen($text) - strlen($text) % 2)));
        $origin = $unhex($parts[3]);
        if (!self::isOrigin($origin)) {
            return null;
        }
        if ($parts[4] === '') {
            return ['origin' => $origin, 'site' => $unhex($parts[2])];
        }
        $back = $unhex($parts[4]);
        return self::isPickReturn($back) && str_starts_with($back, "$origin/") ? ['origin' => $origin, 'site' => $unhex($parts[2]), 'back' => ['url' => $back, 'nonce' => $parts[5]]] : null;
    }

    /** The key embed tickets and sessions are signed with, made on first use and kept in the database for every process. */
    private function embedKey(): string
    {
        $this->rl->init();
        // Written only if no other request wrote one first, so nothing signed with a key that lost goes stale.
        return $this->store()->settingOrAdd('embed-key', static fn (): string => Hash::randomId(32));
    }

    /**
     * An embed token that still exists, for a site that still does.
     *
     * @return array<string, mixed>|null
     */
    private function embedToken(string $id): ?array
    {
        foreach ($this->store()->tokens() as $token) {
            if ($token['id'] === $id) {
                return $token['scope'] === 'embed' && $this->rl->site($token['site']) !== null ? $token : null;
            }
        }
        return null;
    }

    /**
     * A ticket for one load of the embedded dashboard, signed with when it runs out, a nonce, and the admin origin
     * that may frame it. The nonce is kept, with the token it was made for, until the ticket is used.
     *
     * @return array{ticket: string, expiresAt: int|float}
     */
    private function embedTicket(string $origin, string $token): array
    {
        $now = $this->rl->now();
        // Tickets nobody used are cleared as new ones are made.
        foreach ($this->store()->settingsStartingWith('embed-ticket:') as $row) {
            if (Js::number(explode('.', $row['value'])[0]) < $now) {
                $this->store()->setSetting($row['key'], null);
            }
        }
        $expiresAt = $now + self::EMBED_TICKET_MS;
        $nonce = Hash::randomId(16);
        $this->store()->setSetting("embed-ticket:$nonce", "$expiresAt.$token");
        $payload = "$expiresAt.$nonce." . bin2hex($origin);
        return ['ticket' => "$payload." . Hash::hmac($this->embedKey(), "ticket.$payload"), 'expiresAt' => $expiresAt];
    }

    /**
     * What a ticket this install signed names: always its origin, and its token only the first time it is used
     * before it runs out. Null for anything else.
     *
     * @return array{origin: string, token: ?array<string, mixed>}|null
     */
    private function redeemEmbed(string $ticket): ?array
    {
        if (!preg_match('/^(\d{1,15})\.([a-f0-9]{32})\.([a-f0-9]{2,512})\.([a-f0-9]{64})\z/', $ticket, $parts)) {
            return null;
        }
        if (!self::constantTimeEqual($parts[4], Hash::hmac($this->embedKey(), "ticket.{$parts[1]}.{$parts[2]}.{$parts[3]}"))) {
            return null;
        }
        $origin = Js::scrub((string) hex2bin(substr($parts[3], 0, strlen($parts[3]) - strlen($parts[3]) % 2)));
        if (!self::isOrigin($origin)) {
            return null;
        }
        // A ticket works once: it is gone before anything else is checked.
        $kept = $this->store()->takeSetting("embed-ticket:{$parts[2]}");
        $token = $kept !== null && $kept !== '' && Js::number($parts[1]) >= $this->rl->now() ? $this->embedToken(explode('.', $kept)[1] ?? '') : null;
        return ['origin' => $origin, 'token' => $token];
    }

    /** A session for an embedded dashboard, which its page sends with every read, signed with when it runs out and its token. */
    private function embedSession(string $token): string
    {
        $payload = ($this->rl->now() + self::EMBED_SESSION_MS) . ".$token";
        return "$payload." . Hash::hmac($this->embedKey(), "session.$payload");
    }

    /**
     * The embed token a session this install signed was made for, while it lasts and the token still exists.
     *
     * @return array<string, mixed>|null
     */
    private function embedReader(string $session): ?array
    {
        if (!preg_match('/^(\d{1,15})\.([a-f0-9]{24})\.([a-f0-9]{64})\z/', $session, $parts) || Js::number($parts[1]) < $this->rl->now()) {
            return null;
        }
        if (!self::constantTimeEqual($parts[3], Hash::hmac($this->embedKey(), "session.{$parts[1]}.{$parts[2]}"))) {
            return null;
        }
        return $this->embedToken($parts[2]);
    }

    /**
     * The tracker with click rules inside, rebuilt when goals change. With ?site= it carries only that site's rules,
     * so one site's visitors never see another site's domains or goals. The standalone server's snippet always names
     * the site; without a name it serves no rules, and an app's own install, whose sites all belong to one owner,
     * serves every site's.
     *
     * @return array{body: string, etag: string, at: int}
     */
    private function trackerScript(?string $siteId): array
    {
        $key = $siteId ?? '';
        $cached = $this->trackers[$key] ?? null;
        if ($cached !== null && $this->rl->now() - $cached['at'] < 60_000) {
            return $cached;
        }
        $this->rl->init();
        $sites = $siteId !== null ? array_values(array_filter($this->sites(), fn (array $s) => $s['id'] === $siteId)) : ($this->rl->managedSites ? [] : $this->sites());
        $rules = Json::encode((object) Goals::clickRules($sites, $this->store()->goals()));
        // With Core Web Vitals on, the build that measures them. A script for every site of an app's own install
        // has them when any of its sites does, and the others' vitals are let go when they come in.
        $vitals = false;
        foreach ($sites as $site) {
            if ($this->rl->vitals($site['id'])) {
                $vitals = true;
                break;
            }
        }
        $tracker = self::asset($vitals ? 'tracker-vitals.js' : 'tracker.js');
        $at = strpos($tracker, self::RULES_PLACEHOLDER);
        $body = $at === false ? $tracker : substr_replace($tracker, $rules, $at, strlen(self::RULES_PLACEHOLDER));
        $script = ['body' => $body, 'etag' => '"' . self::hash($vitals ? 'trackerVitalsHash' : 'trackerHash') . '-' . substr(Hash::sha256($rules), 0, 8) . '"', 'at' => $this->rl->now()];
        // One entry per site at most; a query naming no real site gets the empty script without filling the map.
        if ($siteId === null || $sites) {
            $this->trackers[$key] = $script;
        }
        return $script;
    }

    private function goalWrites(Request $request, string $path, Url $url): Response
    {
        $this->rl->init();
        $site = $this->querySite($url);
        if ($site instanceof Response) {
            return $site;
        }
        $existing = $this->store()->goals($site['id']);
        $id = $path === '/api/goals' ? null : self::decodePart(substr($path, strlen('/api/goals/')));
        // A goal id with broken escapes is one no goal has.
        if ($path !== '/api/goals' && $id === null) {
            return self::coded('Unknown goal', 'unknown_goal', 404);
        }
        $before = null;
        foreach ($existing as $g) {
            if ($g['id'] === $id) {
                $before = $g;
            }
        }
        if ($id !== null && $before === null) {
            return self::coded('Unknown goal', 'unknown_goal', 404);
        }
        $this->trackers = [];
        if ($request->method === 'DELETE') {
            $this->store()->deleteGoal($id);
            return self::json(['ok' => true]);
        }
        $body = self::readJson($request);
        if ($body instanceof Response) {
            return $body;
        }
        try {
            $goal = Goals::goalFrom($body, $site['id'], $existing, $this->rl->now(), $id);
            $this->store()->saveGoal($goal, $before);
            return self::json(['goal' => $goal], $id !== null && $id !== '' ? 200 : 201);
        } catch (GoalError $error) {
            return self::refused($error, 'goal_invalid');
        }
    }

    /** @param array<string, mixed> $r */
    private static function reportView(array $r): array
    {
        return ['id' => $r['id'], 'site' => $r['site'], 'email' => $r['email'], 'frequency' => $r['frequency'], 'lang' => $r['lang'], 'lastSentAt' => $r['lastSentAt'], 'createdAt' => $r['createdAt']];
    }

    private function mailApi(Request $request, string $path, Url $url): Response
    {
        $this->rl->init();
        try {
            if ($path === '/api/mail') {
                if ($request->method === 'GET') {
                    $settings = $this->rl->mailSettings();
                    $isApp = ($settings['source'] ?? null) === 'app';
                    $service = null;
                    foreach ($isApp ? [] : Transports::SERVICES as $s) {
                        if ($s['id'] === ($settings['service'] ?? null)) {
                            $service = $s;
                            break;
                        }
                    }
                    // Secret fields come back only as "saved", never as their value.
                    $fields = [];
                    $saved = [];
                    foreach ($service['fields'] ?? [] as $f) {
                        if (!empty($f['secret'])) {
                            if (Js::truthy($settings[$f['name']] ?? null)) {
                                $saved[] = $f['name'];
                            }
                        } else {
                            $value = $settings[$f['name']] ?? null;
                            $fields[$f['name']] = $value === null ? '' : Js::string($value);
                        }
                    }
                    // A hub with a manage token, or an account kept to one site, learns which service sends the reports and
                    // from where, nothing more: a webhook's address is often its own credential.
                    $viaManage = isset($this->managed[$request]) || isset($this->sessionScope($request)['site']);
                    // The app's own mailer, named only when there is one, so the answer without it stays as it was.
                    $app = $this->rl->appMailer;
                    return self::json([
                        'source' => $settings['source'] ?? null,
                        'service' => $isApp ? '' : ($settings['service'] ?? ''),
                        'from' => $settings['from'] ?? '',
                        'fromName' => $settings['fromName'] ?? '',
                        'fields' => $viaManage ? Json::object() : (object) $fields,
                        'saved' => $viaManage ? [] : $saved,
                        'encrypted' => $this->rl->secret !== null,
                        'services' => $this->rl->mailServices,
                        ...($app !== null ? ['app' => ['via' => $app['via'], 'from' => $app['from'], 'fromName' => $app['fromName'] ?? '', 'replaced' => !$isApp]] : []),
                    ]);
                }
                if ($request->method === 'PUT') {
                    $body = self::readJson($request);
                    if ($body instanceof Response) {
                        return $body;
                    }
                    $this->rl->saveMailSettings(self::plain($body));
                    return self::json(['ok' => true]);
                }
                if ($request->method === 'DELETE') {
                    $this->rl->saveMailSettings(null);
                    return self::json(['ok' => true]);
                }
                return self::coded('Method not allowed', 'method_not_allowed', 405);
            }

            if ($path === '/api/mail/test' && $request->method === 'POST') {
                $body = self::readJson($request);
                if ($body instanceof Response) {
                    return $body;
                }
                $to = Js::trim(self::text($body, 'to'));
                if (!self::isEmail($to)) {
                    return self::coded('Enter an email address to send the test to', 'test_email', 400);
                }
                $settings = $this->rl->mailSettings();
                if ($settings === null) {
                    return self::coded('Set up a mail service first', 'mail_unset', 400);
                }
                // One test a minute through each mail service, as samples are held, so the button cannot flood an inbox
                // or use up a service's quota; one just set up can be tried at once. PHP forgets memory between
                // requests, so when the last went out is kept in the install's settings.
                // The minute is taken before the test goes out, in one step, so of tests asked for at once only one is sent.
                $tested = 'test-sent:' . ($settings['source'] ?? '') . ':' . ($settings['service'] ?? '');
                $asked = $this->rl->now();
                $before = $this->store()->claimSetting($tested, $asked, 60_000);
                if ($before === null) {
                    return self::coded('A test went out a moment ago. Wait a minute and try again.', 'test_soon', 429);
                }
                // Tests belong to no site, so the install's own hour counts them.
                $giveBack = fn () => $this->store()->swapSetting($tested, (string) $asked, $before !== '' ? $before : '0');
                if (!$this->takeMail('test', $asked)) {
                    $giveBack();
                    return self::mailHourly();
                }
                $t = Messages::translator(self::text($body, 'lang', 'en'))['t'];
                $name = $settings['source'] === 'app' ? $settings['via'] : '';
                foreach ($settings['source'] === 'app' ? [] : Transports::SERVICES as $s) {
                    if ($s['id'] === $settings['service']) {
                        $name = $s['name'];
                        break;
                    }
                }
                try {
                    $this->rl->sendMail([
                        'to' => $to,
                        'subject' => $t('email.test.subject'),
                        'text' => $t('email.test.body', ['service' => $name]),
                        'html' => Brand::emailLogo(($this->origin ?? $url->origin()) . $this->base) . '<p style="font-family:sans-serif;font-size:15px">' . self::escapeHtml($t('email.test.body', ['service' => $name])) . '</p>',
                    ]);
                } catch (\Throwable $error) {
                    // Only a test that went out counts, so one that failed can be tried again as soon as the setting is fixed.
                    $giveBack();
                    $this->releaseMail('test', $asked);
                    throw $error;
                }
                return self::json(['ok' => true]);
            }

            $site = $this->querySite($url);
            if ($site instanceof Response) {
                return $site;
            }

            if ($path === '/api/reports') {
                if ($request->method === 'GET') {
                    return self::json(['reports' => array_map(self::reportView(...), $this->store()->reports($site['id'])), 'languages' => Messages::languages()]);
                }
                if ($request->method === 'POST') {
                    $body = self::readJson($request);
                    if ($body instanceof Response) {
                        return $body;
                    }
                    $email = Js::lower(Js::trim(self::text($body, 'email')));
                    if (!self::isEmail($email)) {
                        return self::coded('Enter an email address', 'email_invalid', 400);
                    }
                    $frequency = Js::get($body, 'frequency') === 'monthly' ? 'monthly' : 'weekly';
                    $existing = $this->store()->reports($site['id']);
                    foreach ($existing as $r) {
                        if ($r['email'] === $email && $r['frequency'] === $frequency) {
                            return self::coded("$email already gets the $frequency report", 'report_exists', 400, ['email' => $email]);
                        }
                    }
                    if (count($existing) >= 50) {
                        return self::coded('A site can send to at most 50 addresses', 'report_limit', 400);
                    }
                    // Links in the email point back to the configured address, or else to this dashboard at the address
                    // the request came to. An address in the body is never used, so whoever adds a report cannot point
                    // its links somewhere else. A report made from a hub needs the configured address, where its
                    // unsubscribe link answers, since the Host its request names is the hub's to choose. So does one
                    // made by an account kept to one site.
                    if ($this->restricted($request) && $this->origin === null) {
                        return self::originNeeded();
                    }
                    $home = ($this->origin ?? $url->origin()) . $this->base;
                    // A period already due counts as sent, so a report added mid-week first goes out on the next Monday, as the form says.
                    $now = $this->rl->now();
                    $due = Reports::lastPeriod($frequency, $now, $site['timezone']);
                    $lang = Js::string(Js::get($body, 'lang'));
                    $report = [
                        'id' => Hash::randomId(),
                        'site' => $site['id'],
                        'email' => $email,
                        'frequency' => $frequency,
                        'lang' => in_array($lang, Messages::languages(), true) ? $lang : 'en',
                        'token' => Hash::randomId(16),
                        'origin' => $home,
                        'lastPeriod' => $now >= $due['dueAt'] ? $due['key'] : '',
                        'lastSentAt' => null,
                        'createdAt' => $now,
                    ];
                    $this->store()->insertReport($report);
                    return self::json(['report' => self::reportView($report)], 201);
                }
                return self::coded('Method not allowed', 'method_not_allowed', 405);
            }

            $match = preg_match('#^/api/reports/([a-f0-9]{24})(/send)?\z#', $path, $m) ? $m : null;
            $report = $match !== null ? $this->store()->reportBy('id', $match[1]) : null;
            if ($report === null || $report['site'] !== $site['id']) {
                return self::coded('Unknown report', 'unknown_report', 404);
            }
            $send = ($match[2] ?? '') !== '';
            if ($send && $request->method === 'POST') {
                // A sample at most once a minute per site, so the send button cannot be used to flood an inbox, and adding
                // reports again, or deleting one and adding it back, does not start a new count. A hub sends one every ten
                // minutes for the whole site. PHP forgets memory between requests, so when each went out is kept in the
                // install's settings.
                $viaHub = isset($this->managed[$request]);
                $key = 'sample-sent:' . ($viaHub ? "site:{$site['id']}" : "sample:{$site['id']}");
                $wait = $viaHub ? 600_000 : 60_000;
                $at = $this->rl->now();
                // The wait is taken in one step, so of samples asked for at once only one goes out.
                $before = $this->store()->claimSetting($key, $at, $wait);
                if ($before === null) {
                    return $viaHub
                        ? self::coded('A connected hub can send one sample every ten minutes. Wait a few minutes and try again.', 'sample_soon_hub', 429)
                        : self::coded('A sample went out a moment ago. Wait a minute and try again.', 'sample_soon', 429);
                }
                if (!$this->takeMail("site:{$site['id']}", $at)) {
                    // The minute was never used, so it goes back.
                    $this->store()->swapSetting($key, (string) $at, $before !== '' ? $before : '0');
                    return self::mailHourly();
                }
                $this->rl->deliverReport($report, $site);
                return self::json(['ok' => true]);
            }
            if (!$send && $request->method === 'DELETE') {
                $this->store()->deleteReport($report['id']);
                return self::json(['ok' => true]);
            }
            return self::coded('Method not allowed', 'method_not_allowed', 405);
        } catch (MailError $error) {
            return self::coded($error->getMessage(), $error->code, 400, $error->params);
        }
    }

    /** A plain page for unsubscribing: a button, so a link scanner opening the URL changes nothing. */
    private function unsubscribePage(Request $request, string $token): Response
    {
        $this->rl->init();
        $report = preg_match('/^[a-f0-9]{32}\z/', $token) ? $this->store()->reportBy('token', $token) : null;
        $site = $report !== null ? $this->rl->site($report['site']) : null;
        ['t' => $t, 'lang' => $lang] = Messages::translator($report['lang'] ?? 'en');
        $page = fn (string $body, int $status = 200): Response => self::smallPage($lang, $body, $status);
        if ($report === null || $site === null) {
            return $page('<h1>' . self::escapeHtml($t('email.unsub.goneTitle')) . '</h1><p>' . self::escapeHtml($t('email.unsub.gone')) . '</p>', 404);
        }
        if ($request->method === 'POST') {
            $this->store()->deleteReport($report['id']);
            return $page('<h1>' . self::escapeHtml($t('email.unsub.doneTitle')) . '</h1><p>' . self::escapeHtml($t('email.unsub.done', ['site' => $site['name'], 'email' => $report['email']])) . '</p>');
        }
        return $page(
            '<h1>' . self::escapeHtml($t('email.unsub.title', ['site' => $site['name']])) . '</h1><p>' . self::escapeHtml($t('email.unsub.body', ['email' => $report['email']])) . '</p><form method="post"><button type="submit">' . self::escapeHtml($t('email.unsubscribe')) . '</button></form>',
        );
    }

    private function sharesApi(Request $request, string $path, Url $url): Response
    {
        $this->rl->init();
        $site = $this->querySite($url);
        if ($site instanceof Response) {
            return $site;
        }
        $view = fn (array $share): array => array_merge($share, ['path' => "{$this->base}/share/{$share['id']}"]);

        if ($path === '/api/shares') {
            if ($request->method === 'GET') {
                return self::json(['shares' => array_map($view, $this->store()->shares($site['id']))]);
            }
            if ($request->method === 'POST') {
                $body = self::readJson($request);
                if ($body instanceof Response) {
                    return $body;
                }
                $share = ['id' => Hash::randomId(16), 'site' => $site['id'], 'name' => Js::slice(Js::trim(self::text($body, 'name')), 0, 100), 'createdAt' => $this->rl->now()];
                $this->store()->insertShare($share);
                return self::json(['share' => $view($share)], 201);
            }
            return self::coded('Method not allowed', 'method_not_allowed', 405);
        }

        $id = self::decodePart(substr($path, strlen('/api/shares/')));
        $share = $id !== null && preg_match(self::SHARE_ID, $id) ? $this->store()->shareById($id) : null;
        if ($share === null || $share['site'] !== $site['id']) {
            return self::coded('Unknown share', 'unknown_share', 404);
        }
        if ($request->method === 'PATCH') {
            $body = self::readJson($request);
            if ($body instanceof Response) {
                return $body;
            }
            $name = Js::slice(Js::trim(self::text($body, 'name')), 0, 100);
            $this->store()->renameShare($share['id'], $name);
            $share['name'] = $name;
            return self::json(['share' => $view($share)]);
        }
        if ($request->method === 'DELETE') {
            $this->store()->deleteShare($share['id']);
            return self::json(['ok' => true]);
        }
        return self::coded('Method not allowed', 'method_not_allowed', 405);
    }

    /** How many questions each viewer may ask the assistant a day, as an owner set it. */
    private function viewerDaily(): int|float
    {
        $saved = $this->store()->setting('assistant-viewer-daily');
        return $saved === null ? self::VIEWER_DAILY : Js::number($saved);
    }

    /**
     * Counts a question to the assistant, which spends the owner's AI credit, or refuses it: past thirty an
     * hour or two at once for anyone, and past the owner's daily number for a viewer. Returns how to finish.
     *
     * Both counts are kept in the install's settings, since PHP forgets memory between requests and each
     * request is a process of its own.
     */
    private function askTurn(string $who, bool $owner): Response|\Closure
    {
        $now = $this->rl->now();
        $store = $this->store();
        $soon = static fn (): Response => self::coded('You have asked a lot in a short time. Wait a little and ask again.', 'assistant_soon', 429);
        // Each list is rewritten only from the one that was read, so of questions sent at once, to one process
        // or to many, each is counted. A question still being answered holds its place under a name of its own
        // until it is done, or for as long as an answer may take, should its process end before it says so.
        $openKey = "assistant-open:$who";
        $place = 'p' . Hash::randomId(8);
        $took = $store->editSetting($openKey, static function (array $open) use ($now, $place): ?array {
            $open = array_filter($open, static fn ($at): bool => (is_int($at) || is_float($at)) && $now - $at < Assistant::DEADLINE_MS);
            return count($open) >= self::ASK_AT_ONCE ? null : [...$open, $place => $now];
        });
        if (!$took) {
            return $soon();
        }
        $done = static function () use ($store, $openKey, $place): void {
            $store->editSetting($openKey, static function (array $open) use ($place): array {
                unset($open[$place]);
                return $open;
            });
        };
        $hourKey = "assistant-hour:$who";
        $counted = $store->editSetting($hourKey, static function (array $at) use ($now): ?array {
            $at = array_values(array_filter($at, static fn ($t): bool => (is_int($t) || is_float($t)) && $now - $t < 3_600_000));
            return count($at) >= self::ASK_PER_HOUR ? null : [...$at, $now];
        });
        if (!$counted) {
            $done();
            return $soon();
        }
        if (!$owner) {
            $asked = $this->countAsk($who, $now);
            if ($asked !== true) {
                // A question the day's number refused was never asked, so it does not count in the hour either.
                $store->editSetting($hourKey, static function (array $at) use ($now): array {
                    $last = array_search($now, $at, true);
                    if ($last !== false) {
                        unset($at[$last]);
                    }
                    return array_values($at);
                });
                $done();
                return $asked === null
                    ? $soon()
                    : self::coded('Viewers can ask ' . Js::string($asked) . ' questions a day. Ask again tomorrow.', 'assistant_daily', 429, ['limit' => Js::string($asked)]);
            }
        }
        return $done;
    }

    /**
     * Counts a viewer's question in their own row for the day, or answers the daily limit when it is reached.
     * The row only ever moves from the count read to the next one, so of questions sent at once, by one viewer
     * or by every process on the database, each count is taken once. Null when the row kept changing underneath.
     */
    private function countAsk(string $who, int|float $now): true|int|float|null
    {
        $limit = $this->viewerDaily();
        if ($limit < 1) {
            return $limit;
        }
        $day = 'assistant-asked:' . gmdate('Y-m-d', intdiv((int) $now, 1000)) . ':';
        $key = $day . $who;
        $store = $this->store();
        for ($tries = 0; $tries < 20; $tries++) {
            $seen = $store->setting($key);
            if ($seen === null) {
                if (!$store->addSetting($key, '1')) {
                    continue;
                }
                // A viewer's first question of the day clears the days before.
                foreach ($store->settingsStartingWith('assistant-asked:') as $entry) {
                    if (!str_starts_with($entry['key'], $day)) {
                        $store->setSetting($entry['key'], null);
                    }
                }
                return true;
            }
            if (Js::number($seen) >= $limit) {
                return $limit;
            }
            if ($store->swapSetting($key, $seen, Js::string(Js::number($seen) + 1))) {
                return true;
            }
        }
        return null;
    }

    /**
     * The tokens the account behind a request made: none when nothing notes who made what.
     *
     * @return array<string, true>
     */
    private function ownTokens(Request $request): array
    {
        $by = $this->accountOf !== null ? ($this->accountOf)($request) : null;
        return $by !== null && $by !== '' && $this->tokensOf !== null ? ($this->tokensOf)($by) : [];
    }

    private function tokensApi(Request $request, string $path): Response
    {
        $this->rl->init();
        $view = fn (array $t): array => ['id' => $t['id'], 'name' => $t['name'], 'site' => $t['site'], 'scope' => $t['scope'], 'hint' => $t['hint'], 'createdAt' => $t['createdAt'], 'lastUsedAt' => $t['lastUsedAt']];
        // A member makes tokens like anyone who manages sites, but sees and revokes only the ones they made.
        $mine = isset($this->members[$request]) ? $this->ownTokens($request) : null;
        if ($path === '/api/tokens' && $request->method === 'GET') {
            $tokens = array_values(array_filter($this->store()->tokens(), static fn (array $t): bool => $mine === null || isset($mine[$t['id']])));
            return self::json(['tokens' => array_map($view, $tokens)]);
        }
        if ($path === '/api/tokens' && $request->method === 'POST') {
            $body = self::readJson($request);
            if ($body instanceof Response) {
                return $body;
            }
            $name = Js::slice(Js::trim(self::text($body, 'name')), 0, 100);
            if ($name === '') {
                return self::coded('Name the token', 'token_name', 400);
            }
            $site = self::text($body, 'site');
            if ($site !== '' && !in_array($site, array_column($this->sites(), 'id'), true)) {
                return self::coded('Unknown site', 'unknown_site', 404);
            }
            $scope = match (Js::get($body, 'scope')) {
                'manage' => 'manage',
                'embed' => 'embed',
                default => 'read',
            };
            // A token that changes every site is as strong as an admin over them, so only the owner or an admin makes one.
            if ($scope === 'manage' && $site === '' && (isset($this->members[$request]) || $this->restricted($request))) {
                return self::coded('Only the owner or an admin can make a token that changes every site', 'token_all_sites', 403);
            }
            if ($scope === 'embed' && $site === '') {
                return self::coded('A dashboard key is for one site. Pick the site.', 'embed_site', 400);
            }
            $secret = self::TOKEN_PREFIX . Hash::randomId(20);
            $row = ['id' => Hash::randomId(), 'name' => $name, 'site' => $site, 'scope' => $scope, 'hash' => Hash::sha256($secret), 'hint' => substr($secret, -4), 'createdAt' => $this->rl->now(), 'lastUsedAt' => null];
            $this->store()->insertToken($row);
            $by = $this->accountOf !== null ? ($this->accountOf)($request) : null;
            if ($by !== null && $by !== '' && $this->tokenMade !== null && !($this->tokenMade)($row, $by)) {
                $this->store()->deleteToken($row['id']);
                return self::denied('read');
            }
            // The only time the token is ever shown.
            return self::json(['token' => $view($row), 'secret' => $secret], 201);
        }
        if (preg_match('#^/api/tokens/([a-f0-9]{24})\z#', $path, $match) && $request->method === 'DELETE') {
            if ($mine !== null && !isset($mine[$match[1]])) {
                return self::coded('Unknown token', 'unknown_token', 404);
            }
            return $this->store()->deleteToken($match[1]) ? self::json(['ok' => true]) : self::coded('Unknown token', 'unknown_token', 404);
        }
        return self::coded('Not found', 'not_found', 404);
    }

    /** A request for one API path, with the asker's own headers, as the MCP server and the assistant read it. */
    private function readApi(Request $request, Url $url, ?string $defaultSite = null): \Closure
    {
        $headers = new Headers($request->headers);
        foreach (['content-type', 'content-length', self::SHARE_HEADER, self::EMBED_HEADER] as $name) {
            $headers->delete($name);
        }
        $from = $request->remoteAddress;
        return function (string $apiPath, array $params) use ($headers, $url, $defaultSite, $from): Response {
            $target = new Url("{$this->base}$apiPath", $url->origin());
            $query = $target->searchParams();
            foreach ($params as [$key, $value]) {
                $query->append((string) $key, (string) $value);
            }
            // A tool that names no site reads the one on screen, not the install's first.
            if ($defaultSite !== null && $apiPath !== '/api/sites' && !$query->has('site')) {
                $query->set('site', $defaultSite);
            }
            $target->setSearchParams($query);
            return $this->api(new Request($target->href(), 'GET', $headers, '', $from), $apiPath, $target);
        };
    }

    private function api(Request $request, string $path, Url $url): Response
    {
        $rl = $this->rl;
        $method = $request->method;
        $scoped = $this->sessionScope($request);
        if (isset($scoped['site'])) {
            $rl->init();
            $site = $scoped['site'];
            if ($rl->site($site) === null) return self::coded('Unknown site', 'unknown_site', 404);
            $asked = $url->searchParams()->get('site');
            $sitePath = preg_match('~^/api/sites/([^/]+)$~D', $path, $match) ? $match : null;
            if (($asked !== null && $asked !== $site) || ($sitePath && self::decodePart($sitePath[1]) !== $site)) return self::coded('Unknown site', 'unknown_site', 404);
            $read = $method === 'GET' && self::readPath($path);
            $assistant = ($path === '/api/assistant' && $method === 'GET') || ($path === '/api/assistant/chat' && $method === 'POST');
            $manage = $scoped['role'] === 'member' && self::managePath($method, $path);
            // An app signed in as the account asks who it is, and signs itself out, which says nothing of other sites.
            $own = $path === '/api/token' && ($method === 'GET' || $method === 'DELETE');
            if (!$read && !$assistant && !$manage && !$own) return self::coded('Your account only has access to its assigned site', 'site_access', 403);
            // Each body is read here as the route itself reads it (a byte order mark skipped, bytes that are not
            // UTF-8 repaired), so nothing this check cannot read is read differently further on.
            if ($path === '/api/assistant/chat') {
                [$parsed, $body] = Js::parseJson($request->text());
                if (!$parsed || !$body instanceof \stdClass || Js::get($body, 'site') !== $site) return self::coded('Unknown site', 'unknown_site', 404);
            }
            if ($sitePath && self::isJson($request)) {
                // Where a site lives stays with whoever runs the install: an account kept to the site may rename it, as
                // a hub may, never move it.
                [$parsed, $body] = Js::parseJson($request->text());
                if ($parsed && Js::truthy($body) && Js::isObject($body) && !(Js::get($body, 'hostnames') instanceof Undefined)) return self::coded("Your account cannot change a site's domains", 'site_domains', 403);
            }
            $url = new Url($url->href());
            $query = $url->searchParams();
            $query->set('site', $site);
            $url->setSearchParams($query);
        }
        // An embedded dashboard reads what a share link shows and nothing else, whoever else the request comes from.
        if ($request->headers->get(self::EMBED_HEADER) !== null && !($method === 'GET' && self::sharedPath($path))) {
            return self::coded('Not available on a shared dashboard', 'share_not_available', 403);
        }
        // A write must be JSON, which a form on another page cannot send, even the writes that carry no body.
        // That holds without a cookie too, since a browser also sends Basic credentials or comes from an
        // allowed address on its own. A bearer token is never sent by the browser on its own, so it needs no check.
        if (!in_array($method, ['GET', 'HEAD', 'OPTIONS', 'DELETE'], true) && self::bearer($request) === '' && !self::isJson($request)) {
            return self::coded('Send JSON', 'send_json', 415);
        }
        if ($path === '/api' && $method === 'GET') {
            return self::json(['name' => 'runlight', 'version' => Version::version(), 'api' => Version::apiVersion()] + self::IMPLEMENTATION);
        }

        // A hub asks what its token may do before offering to change anything, and an app who it is signed in as.
        if ($path === '/api/token' && $method === 'GET') {
            $token = $this->apiToken($request);
            if ($token !== null) {
                return self::json(['scope' => $token['scope'], 'site' => $token['site']]);
            }
            if ($this->appToken($request) === null) {
                return self::denied(false);
            }
            // Where there are accounts, the person it acts as; where there are none, the owner.
            $user = $this->web !== null ? $this->web->signedIn($request) : null;
            if ($this->web !== null && $user === null) {
                return self::denied(false);
            }
            $answer = ['scope' => 'account', 'site' => $user['site'] ?? '', 'role' => $user['role'] ?? 'owner'];
            if ($user !== null) {
                $answer['email'] = $user['email'];
            }
            return self::json($answer);
        }
        // A token can delete itself, which a hub does when it disconnects a site or gets a new token, and an
        // app does when someone signs out of it.
        if ($path === '/api/token' && $method === 'DELETE') {
            $token = $this->apiToken($request) ?? $this->appToken($request);
            if ($token === null) {
                return self::denied(false);
            }
            $this->store()->deleteToken($token['id']);
            return self::json(['ok' => true]);
        }

        // Connecting another Runlight through its consent page, so nobody copies a token.
        if ($path === '/api/sites/connect' && $method === 'POST') {
            $access = $this->canRead($request);
            if ($access !== true) {
                return self::denied($access);
            }
            $rl->init();
            if (!$rl->managedSites) {
                return self::coded('Sites are set in code', 'sites_in_code', 400);
            }
            $body = self::readJson($request);
            if ($body instanceof Response) {
                return $body;
            }
            $site = Js::get($body, 'site');
            $given = Js::get($body, 'url');
            try {
                return self::json(['authorize' => Connect::startConnect($rl, $given instanceof Undefined ? null : $given, $url->origin() . "{$this->base}/api/sites/connect/done", is_string($site) ? $site : '')]);
            } catch (ConnectError $error) {
                return self::coded($error->getMessage(), $error->code === 'unreachable' ? 'unreachable' : "connect_{$error->code}", 400, $error->params);
            } catch (\RangeException $error) {
                return self::refused($error, 'connect_failed');
            }
        }
        if ($path === '/api/sites/connect/done' && $method === 'GET') {
            $home = $this->base !== '' ? $this->base : '/';
            $access = $this->canRead($request);
            if ($access !== true) {
                return new Response('', 303, ['location' => $home, 'cache-control' => 'no-store']);
            }
            $rl->init();
            try {
                $id = Connect::finishConnect($rl, $url->searchParams());
                // The site's settings open with a word that the connection worked, which a reconnection otherwise lacks.
                $to = "$home?site=" . Js::encodeURIComponent($id) . '&settings=general&connected=1';
            } catch (\RangeException $error) {
                // A code, never the message: the dashboard shows its own words for it, so a link cannot put text there.
                $to = "$home?connect_error=" . ($error instanceof ConnectError ? $error->code : 'failed');
            }
            return new Response('', 303, ['location' => $to, 'cache-control' => 'no-store']);
        }

        // A ticket for one load of the dashboard inside a CMS's admin pages. The plugin's server asks with its embed
        // token on each page view and names the admin's origin, which must be one of the site's domains and alone
        // may frame the page the ticket opens.
        if ($path === '/api/embed' && $method === 'POST') {
            $token = $this->apiToken($request);
            if ($token === null) {
                return self::denied(false);
            }
            if ($token['scope'] !== 'embed') {
                return self::coded("Use the site's dashboard key, made in Settings, Install", 'embed_token', 403);
            }
            $site = $rl->site($token['site']);
            if ($site === null) {
                return self::coded('Unknown site', 'unknown_site', 404);
            }
            $body = self::readJson($request);
            if ($body instanceof Response) {
                return $body;
            }
            $origin = self::text($body, 'origin');
            $parsed = self::isOrigin($origin) && Js::length($origin) <= 200 ? Url::parse($origin) : null;
            if ($parsed === null || $parsed->origin() !== $origin) {
                return self::coded("Send the admin page's origin, such as https://example.com", 'embed_origin', 400);
            }
            // Only https and the default port, so a plain http page or another service on the same name cannot frame
            // the dashboard; a page on this computer, for development, may use http and any port. The name must be
            // one of the site's own, which are kept without www, so www. is the only difference allowed.
            $local = $parsed->hostname === 'localhost' || $parsed->hostname === '127.0.0.1' || $parsed->hostname === '[::1]';
            if (!$local && ($parsed->protocol !== 'https:' || $parsed->port !== '')) {
                return self::coded("Send the admin page's origin, such as https://example.com", 'embed_origin', 400);
            }
            $host = (string) preg_replace('/^www\./', '', $parsed->hostname);
            $domains = array_map(self::hostName(...), $rl->remote($site['id'])['hostnames'] ?? $site['hostnames']);
            if (!in_array($host, $domains, true)) {
                return self::coded("$host is not one of this site's domains. Add it to the site's domains in Runlight's settings.", 'embed_host', 400, ['host' => $host]);
            }
            ['ticket' => $ticket, 'expiresAt' => $expiresAt] = $this->embedTicket($origin, $token['id']);
            return self::json(['ticket' => $ticket, 'site' => $site['id'], 'expiresAt' => $expiresAt, 'path' => "{$this->base}/embed?ticket=$ticket"], 201);
        }

        $token = str_starts_with(self::bearer($request), self::TOKEN_PREFIX) ? $this->apiToken($request) : null;
        // An embed token gets tickets and reads nothing itself.
        if ($token !== null && $token['scope'] === 'embed') {
            return self::coded('This key only opens the dashboard inside a CMS', 'token_embed_only', 403);
        }
        if ($token !== null && $token['scope'] === 'manage' && self::managePath($method, $path)) {
            $asked = $url->searchParams()->get('site');
            $siteMatch = preg_match('#^/api/sites/([^/]+)\z#', $path, $sm) ? $sm : null;
            $target = $siteMatch !== null ? self::decodePart($siteMatch[1]) : $asked;
            if ($token['site'] === '') {
                // A token for every site changes one site at a time, and only the sites that live here.
                if ($target !== null && $target !== '' && ($rl->site($target) === null || $rl->remote($target) !== null)) {
                    return self::coded('Unknown site', 'unknown_site', 404);
                }
            } elseif (($asked !== null && $asked !== '' && $asked !== $token['site']) || ($siteMatch !== null && self::decodePart($siteMatch[1]) !== $token['site'])) {
                return self::coded('Unknown site', 'unknown_site', 404);
            }
            if ($siteMatch !== null && self::isJson($request)) {
                // Where a site lives stays with its owner: a hub may rename it, never move it.
                [$parsed, $body] = Js::parseJson($request->text());
                if ($parsed && Js::truthy($body) && Js::isObject($body) && !(Js::get($body, 'hostnames') instanceof Undefined)) {
                    return self::coded("A connected hub cannot change a site's domains", 'hub_domains', 403);
                }
            }
            if ($token['site'] !== '') {
                $url = new Url($url->href());
                $query = $url->searchParams();
                $query->set('site', (string) $token['site']);
                $url->setSearchParams($query);
            }
            $this->managed[$request] = $token;
        }
        // A token this install made that tries a change it may not make is known, just not allowed, as for a viewer.
        if ($token !== null && !isset($this->managed[$request]) && !in_array($method, ['GET', 'HEAD', 'OPTIONS'], true)) {
            return $token['scope'] === 'manage'
                ? self::coded('A manage token changes only its own site\'s settings', 'token_manage_only', 403)
                : self::coded('API tokens can only read', 'token_read_only', 403);
        }

        // A page another site served to an AI agent, reported by a CMS plugin.
        if ($path === '/api/observe' && $method === 'POST') {
            return $this->observeApi($request);
        }

        // GET too: Vercel Cron calls with GET and the cron secret as a bearer token.
        if ($path === '/api/check' && ($method === 'POST' || $method === 'GET')) {
            $given = self::bearer($request);
            $allowed = ($this->cronSecret !== null && $this->cronSecret !== '' && $given !== '' && self::constantTimeEqual($given, $this->cronSecret)) || $this->canRead($request) === true;
            if (!$allowed) {
                return self::coded('Unauthorized', 'unauthorized', 401);
            }
            return self::json($rl->check());
        }

        // A site counted by another install is read there. Its settings change there too,
        // through this server when the install gave a manage token, and only by an owner here.
        $asked = $url->searchParams()->get('site');
        $connected = $asked !== null && $asked !== '' ? $rl->remote($asked) : null;
        if ($connected !== null && ($connected['scope'] ?? null) === 'manage' && self::managePath($method, $path) && !($method === 'GET' && self::sharedPath($path))) {
            $access = $this->canRead($request);
            if ($access !== true) {
                return self::denied($access);
            }
            if ($method !== 'GET') {
                $rl->forgetRemoteInfo($asked);
            }
            return $this->passThrough($connected, $path, $url, $request);
        }
        if ($connected !== null && !($method === 'GET' && (self::readPath($path) || $path === '/api/links'))) {
            return self::coded('This site is counted by its own Runlight. Connect it again from its settings to change it from here.', 'site_remote', 400);
        }

        // Visit history from Umami: list the account's websites, then import one a step at a time.
        if (($path === '/api/import/umami/websites' || $path === '/api/import/umami/visits') && $method === 'POST') {
            $access = $this->canRead($request);
            if ($access !== true) {
                return self::denied($access);
            }
            $body = self::readJson($request);
            if ($body instanceof Response) {
                return $body;
            }
            $credentials = self::credentials(Js::get($body, 'credentials'));
            try {
                if ($path === '/api/import/umami/websites') {
                    return self::json(['websites' => Visits::umamiWebsites($credentials, $rl->fetcher)]);
                }
                $rl->init();
                $site = $this->querySite($url);
                if ($site instanceof Response) {
                    return $site;
                }
                $cursor = Js::get($body, 'cursor');
                return self::json(Visits::importUmamiVisits($rl, $site['id'], $credentials, self::text($body, 'website'), is_string($cursor) ? $cursor : null));
            } catch (ImportError $error) {
                return self::refused($error, 'import_failed');
            }
        }

        // Visit history from a CSV file, a batch at a time.
        if ($path === '/api/import/csv/visits' && $method === 'POST') {
            $access = $this->canRead($request);
            if ($access !== true) {
                return self::denied($access);
            }
            $body = self::readJson($request);
            if ($body instanceof Response) {
                return $body;
            }
            $rl->init();
            $site = $this->querySite($url);
            if ($site instanceof Response) {
                return $site;
            }
            try {
                return self::json(Visits::importCsvVisits($rl, $site['id'], self::plain(Js::get($body, 'rows')), Js::get($body, 'secret')));
            } catch (ImportError $error) {
                return self::refused($error, 'import_failed');
            }
        }

        // Daily totals from another service: started, sent a few days at a time, reviewed, then kept or thrown
        // away. A kept import can be taken back. Every store here keeps daily totals to import into.
        if (preg_match('#^/api/imports(?:/([a-f0-9]{24})(?:/(rows|keep))?)?\z#', $path, $importMatch)) {
            $id = $importMatch[1] ?? '';
            $action = $importMatch[2] ?? '';
            $allowed = $id === '' ? ['GET', 'POST'] : ($action !== '' ? ['POST'] : ['GET', 'DELETE']);
            if (!in_array($method, $allowed, true)) {
                return self::coded('Method not allowed', 'method_not_allowed', 405);
            }
            $access = $this->canRead($request);
            if ($access !== true) {
                return self::denied($access);
            }
            $rl->init();
            $site = $this->querySite($url);
            if ($site instanceof Response) {
                return $site;
            }
            try {
                if ($id === '') {
                    if ($method === 'GET') {
                        return self::json(['imports' => array_map(static fn (array $row): array => Imports::summary($rl, $row), $this->store()->imports($site['id']))]);
                    }
                    $body = self::readJson($request);
                    if ($body instanceof Response) {
                        return $body;
                    }
                    return self::json(['import' => Imports::summary($rl, Imports::start($rl, $site['id'], Js::get($body, 'source')))], 201);
                }
                $row = $this->store()->importById($site['id'], $id);
                if ($row === null) {
                    return self::coded('Unknown import', 'unknown_import', 404);
                }
                if ($action === 'rows') {
                    $body = self::readJson($request);
                    if ($body instanceof Response) {
                        return $body;
                    }
                    return self::json(Imports::addRows($rl, $site['id'], $row, Js::get($body, 'rows')));
                }
                if ($action === 'keep') {
                    if ($row['state'] === 'review') {
                        $this->store()->keepImport($site['id'], $row['id'], $rl->now());
                    }
                    return self::json(['import' => Imports::summary($rl, (array) $this->store()->importById($site['id'], $id))]);
                }
                if ($method === 'DELETE') {
                    $this->store()->deleteImport($site['id'], $row['id']);
                    return self::json(['ok' => true]);
                }
                $totals = $this->store()->importTotals($site['id'], $row['id']);
                $months = $totals['months'];
                unset($totals['months']);
                return self::json(['import' => ['id' => $row['id'], 'source' => $row['source'], 'state' => $row['state'], 'createdAt' => $row['createdAt'], 'keptAt' => $row['keptAt'], ...$totals], 'months' => $months]);
            } catch (ImportRowsError $error) {
                return self::coded($error->getMessage(), $error->code, $error->code === 'import_kept' ? 409 : 400, $error->params);
            }
        }

        // Each site's agents key, for CMS plugins reporting AI agent fetches: made on first ask, replaced on request.
        if (($path === '/api/observe-key' && $method === 'GET') || ($path === '/api/observe-key/new' && $method === 'POST')) {
            $access = $this->canRead($request);
            if ($access !== true) {
                return self::denied($access);
            }
            $rl->init();
            $site = $this->querySite($url);
            if ($site instanceof Response) {
                return $site;
            }
            return self::json(['key' => OAuth::agentsKey($rl, $site['id'], str_ends_with($path, '/new'))]);
        }

        // Making, changing, and deleting funnels; reading them is with the other reports.
        if (($path === '/api/funnels' && $method === 'POST') || (preg_match('#^/api/funnels/[a-f0-9]{24}\z#', $path) && ($method === 'PATCH' || $method === 'DELETE'))) {
            $access = $this->canRead($request);
            if ($access !== true) {
                return self::denied($access);
            }
            $rl->init();
            $site = $this->querySite($url);
            if ($site instanceof Response) {
                return $site;
            }
            $existing = $this->store()->funnels($site['id']);
            $id = $path === '/api/funnels' ? null : substr($path, strlen('/api/funnels/'));
            if ($id !== null && !in_array($id, array_column($existing, 'id'), true)) {
                return self::coded('Unknown funnel', 'unknown_funnel', 404);
            }
            if ($method === 'DELETE') {
                $this->store()->deleteFunnel($id);
                return self::json(['ok' => true]);
            }
            $body = self::readJson($request);
            if ($body instanceof Response) {
                return $body;
            }
            try {
                $funnel = Funnels::funnelFrom($body, $site['id'], $existing, $rl->now(), $id);
                $this->store()->saveFunnel($funnel);
                return self::json(['funnel' => $funnel], $id !== null ? 200 : 201);
            } catch (FunnelError $error) {
                return self::refused($error, 'funnel_invalid');
            }
        }

        // The assistant: an owner sets it up; anyone signed in to the dashboard can ask it.
        if ($path === '/api/assistant') {
            $self = $this->canRead($request);
            // A member uses the assistant like anyone else, but its settings are for owners and admins.
            $owner = $self === true && !isset($this->members[$request]);
            if ($method === 'GET') {
                $access = $this->reader($request);
                if ($access === false || $access === 'unconfigured') {
                    return self::denied($access);
                }
                // Only people at the dashboard, never an API token or a share, so nobody spends the owner's AI credit from outside.
                if (is_array($access) && $access['id'] !== '') {
                    return self::coded('Only the dashboard can use the assistant', 'assistant_dashboard', 403);
                }
                $rl->init();
                $settings = $rl->assistantSettings();
                if (!$owner) {
                    return self::json(['configured' => $settings !== null]);
                }
                return self::json([
                    'configured' => $settings !== null,
                    'viewerDaily' => $this->viewerDaily(),
                    'provider' => $settings['provider'] ?? '',
                    'model' => $settings['model'] ?? '',
                    'baseUrl' => $settings['baseUrl'] ?? '',
                    'keySaved' => Js::truthy($settings['key'] ?? null),
                    'encrypted' => $rl->secret !== null,
                    'providers' => Assistant::PROVIDERS,
                ]);
            }
            if (!$owner) {
                return $self === true ? self::coded('Only an owner or admin can change this', 'admin_only', 403) : self::denied($self);
            }
            $rl->init();
            if ($method === 'DELETE') {
                $rl->saveAssistantSettings(null);
                return self::json(['ok' => true]);
            }
            if ($method === 'PUT') {
                $body = self::readJson($request);
                if ($body instanceof Response) {
                    return $body;
                }
                try {
                    $rl->saveAssistantSettings(self::plain($body));
                    return self::json(['ok' => true]);
                } catch (\RangeException $error) {
                    return self::refused($error, 'assistant_invalid');
                }
            }
            return self::coded('Method not allowed', 'method_not_allowed', 405);
        }
        // How many questions each viewer may ask a day; 0 keeps the assistant for owners.
        if ($path === '/api/assistant/limits' && $method === 'PUT') {
            $access = $this->canRead($request);
            if ($access !== true) {
                return self::denied($access);
            }
            $rl->init();
            $body = self::readJson($request);
            if ($body instanceof Response) {
                return $body;
            }
            $daily = Js::number(Js::get($body, 'viewerDaily') instanceof Undefined ? NAN : Js::get($body, 'viewerDaily'));
            if (!is_int($daily) || $daily < 0 || $daily > 1000) {
                return self::coded('Use a whole number from 0 to 1,000', 'assistant_limit', 400);
            }
            $this->store()->setSetting('assistant-viewer-daily', (string) $daily);
            return self::json(['viewerDaily' => $daily]);
        }
        // The models a service offers, for the setup form's dropdown. The key can be the one already saved.
        if ($path === '/api/assistant/models' && $method === 'POST') {
            $access = $this->canRead($request);
            if ($access !== true) {
                return self::denied($access);
            }
            $rl->init();
            $body = self::readJson($request);
            if ($body instanceof Response) {
                return $body;
            }
            $provider = self::text($body, 'provider');
            $saved = $rl->assistantSettings();
            $baseUrl = (string) preg_replace('#/+\z#', '', Js::trim(self::text($body, 'baseUrl')));
            // The saved key only for the address it was saved with.
            $sameAddress = $saved !== null && $saved['provider'] === $provider && (Js::truthy($saved['baseUrl'] ?? null) ? $saved['baseUrl'] : '') === $baseUrl;
            $key = Js::trim(self::text($body, 'key'));
            if ($key === '') {
                $key = $sameAddress ? (string) $saved['key'] : '';
            }
            try {
                return self::json(['models' => Assistant::listModels(['provider' => $provider, 'baseUrl' => Js::trim(self::text($body, 'baseUrl')), 'key' => $key], $rl->fetcher)]);
            } catch (AssistantError $error) {
                return self::refused($error, 'assistant_failed');
            }
        }
        if ($path === '/api/assistant/chat' && $method === 'POST') {
            return $this->chat($request, $url);
        }

        // Only people at the dashboard manage tokens, a member only their own: an API token cannot make or revoke one.
        if ($path === '/api/tokens' || str_starts_with($path, '/api/tokens/')) {
            $access = $this->canRead($request);
            if ($access !== true) {
                return self::denied($access);
            }
            return $this->tokensApi($request, $path);
        }

        if ($connected !== null && $path === '/api/links') {
            $access = $this->reader($request);
            if ($access === false || $access === 'unconfigured') {
                return self::denied($access);
            }
            // A token limited to one site reads only that site's links, here as everywhere else.
            if (is_array($access) && $access['site'] !== '' && $access['site'] !== $asked) {
                return self::coded('Unknown site', 'unknown_site', 404);
            }
            return $this->passThrough($connected, $path, $url);
        }

        // An API token, or someone signed in to read, may list links and see each one's clicks, but not change them.
        if ($method === 'GET' && ($path === '/api/links' || preg_match('#^/api/links/[a-f0-9]+\z#', $path))) {
            $access = $this->reader($request);
            if ($access === false || $access === 'unconfigured') {
                return self::denied($access);
            }
            if (is_array($access)) {
                $rl->init();
                $site = $rl->site($url->searchParams()->get('site') ?? ($access['site'] !== '' ? $access['site'] : null));
                if ($site === null || ($access['site'] !== '' && $site['id'] !== $access['site'])) {
                    return self::coded('Unknown site', 'unknown_site', 404);
                }
                $scoped = new Url($url->href());
                $query = $scoped->searchParams();
                $query->set('site', $site['id']);
                $scoped->setSearchParams($query);
                return $this->linksApi($request, $path, $scoped);
            }
        }

        if ($path === '/api/links' || str_starts_with($path, '/api/links/') || $path === '/api/link-domains' || str_starts_with($path, '/api/link-domains/')) {
            $access = $this->canRead($request);
            if ($access !== true) {
                return self::denied($access);
            }
            return $this->linksApi($request, $path, $url);
        }

        if ($path === '/api/mail' || $path === '/api/mail/test' || $path === '/api/reports' || str_starts_with($path, '/api/reports/')) {
            $access = $this->canRead($request);
            if ($access !== true) {
                return self::denied($access);
            }
            return $this->mailApi($request, $path, $url);
        }

        // A ticket for the element picker, naming the dashboard it may send its choice to. A hub asks the install
        // that serves the site's script, with its own origin, since that install signs what the script will trust.
        if ($path === '/api/pick' && $method === 'POST') {
            $access = $this->canRead($request);
            if ($access !== true) {
                return self::denied($access);
            }
            $rl->init();
            $site = $this->querySite($url);
            if ($site instanceof Response) {
                return $site;
            }
            $body = self::readJson($request);
            if ($body instanceof Response) {
                return $body;
            }
            $origin = self::text($body, 'origin');
            if (!self::isOrigin($origin)) {
                return self::coded("Send the dashboard's origin, such as https://stats.example.com", 'pick_origin', 400);
            }
            // Where the picker sends its choice: the relay page on the same origin, and the nonce the dashboard tab
            // listens for. An older dashboard sends neither and gets a ticket for the tab that opened the site.
            $back = null;
            if (self::defined($body, 'return') || self::defined($body, 'nonce')) {
                $address = Js::scrub(self::text($body, 'return'));
                $nonce = self::text($body, 'nonce');
                if (strlen($address) > 1024 || !self::isPickReturn($address) || !str_starts_with($address, "$origin/") || !preg_match(self::PICK_NONCE, $nonce)) {
                    return self::coded("Send the dashboard's address with /pick-return on the end, on its origin, and a nonce of 32 hex digits", 'pick_return', 400);
                }
                $back = ['url' => $address, 'nonce' => $nonce];
            }
            // A hub's ticket only ever sends to the hub it connected from, never to an origin it names now.
            $hub = $this->managed[$request] ?? null;
            if ($hub !== null && $this->store()->setting("token-origin:{$hub['id']}") !== $origin) {
                return self::coded("This hub's address is not the one it connected from. Connect the site again from here.", 'pick_hub', 403);
            }
            // An account kept to one site gets a ticket only for this dashboard: the configured address, or without
            // one the address its request came to.
            if ($hub === null && isset($this->sessionScope($request)['site']) && $origin !== ($this->origin ?? $url->origin())) {
                return self::coded("Your account can only pick from this dashboard's own address", 'pick_own', 403);
            }
            return self::json(['ticket' => $this->pickTicket($origin, $site['id'], $back)]);
        }

        if (($path === '/api/goals' && $method === 'POST') || (preg_match('#^/api/goals/[^/]+\z#', $path) && ($method === 'PATCH' || $method === 'DELETE'))) {
            $access = $this->canRead($request);
            if ($access !== true) {
                return self::denied($access);
            }
            return $this->goalWrites($request, $path, $url);
        }

        if ($path === '/api/shares' || str_starts_with($path, '/api/shares/')) {
            $access = $this->canRead($request);
            if ($access !== true) {
                return self::denied($access);
            }
            return $this->sharesApi($request, $path, $url);
        }

        // Adding and deleting sites, when they are managed in the dashboard.
        if ($path === '/api/sites' && $method === 'POST') {
            $access = $this->canRead($request);
            if ($access !== true) {
                return self::denied($access);
            }
            $body = self::readJson($request);
            if ($body instanceof Response) {
                return $body;
            }
            try {
                return self::json(['site' => $rl->addSite(self::plain($body))], 201);
            } catch (\RangeException $error) {
                return self::refused($error, 'site_invalid');
            }
        }

        if (preg_match('#^/api/sites/([^/]+)\z#', $path, $siteMatch) && $method === 'DELETE') {
            $access = $this->canRead($request);
            if ($access !== true) {
                return self::denied($access);
            }
            $id = self::decodePart($siteMatch[1]);
            if ($id === null) {
                return self::coded('Unknown site', 'unknown_site', 404);
            }
            if ($this->web !== null && $this->sessionScope($request) !== null) {
                $refused = $this->web->confirmPassword($request);
                if ($refused !== null) return $refused;
            }
            try {
                $rl->deleteSite($id);
                // Those kept to the site go with it, so a site made later with the same id is not theirs.
                $this->web?->accounts->forgetSite($id);
                return self::json(['ok' => true]);
            } catch (\RangeException $error) {
                return $error->getMessage() === 'Unknown site' ? self::coded($error->getMessage(), 'unknown_site', 404) : self::refused($error, 'site_invalid');
            }
        }
        if ($siteMatch && $method === 'PATCH') {
            return $this->patchSite($request, $siteMatch[1], $url);
        }

        if ($method !== 'GET') {
            return self::coded('Method not allowed', 'method_not_allowed', 405);
        }
        return $this->reports($request, $path, $url);
    }

    private function observeApi(Request $request): Response
    {
        $rl = $this->rl;
        $given = self::bearer($request);
        // The install-wide key and the owner's access can report for any site.
        $anySite = ($this->observeKey !== null && $this->observeKey !== '' && $given !== '' && self::constantTimeEqual($given, $this->observeKey)) || $this->canRead($request) === true;
        if (!$anySite && $given === '') {
            return self::coded('Unauthorized', 'unauthorized', 401);
        }
        // A site's own key is found before the body is read, so a stranger costs one lookup at most.
        $keySite = null;
        if (!$anySite) {
            if (!str_starts_with($given, 'rlo_')) {
                return self::coded('Unauthorized', 'unauthorized', 401);
            }
            $rl->init();
            foreach ($this->store()->settingsStartingWith('observe-key:') as ['key' => $key, 'value' => $value]) {
                $id = substr($key, strlen('observe-key:'));
                $opened = OAuth::openAgentsKey($rl, (string) $value);
                if ($id !== '' && $opened !== null && self::constantTimeEqual($given, $opened) && $rl->site($id) !== null) {
                    $keySite = $id;
                }
            }
            if ($keySite === null) {
                return self::coded('Unauthorized', 'unauthorized', 401);
            }
        }
        $body = self::readJson($request);
        if ($body instanceof Response) {
            return $body;
        }
        // One fetch as { url, userAgent, at?, ip? }, or up to 500 as { fetches: [...] } from a log reader. ip is
        // the address the agent's request came from, checked against its company's list and then dropped.
        $fetches = Js::get($body, 'fetches');
        $batch = is_array($fetches);
        $list = $batch ? $fetches : [$body];
        if (count($list) > 500) {
            return self::coded('Send at most 500 fetches at a time', 'observe_many', 413);
        }
        $pages = [];
        foreach ($list as $item) {
            $read = fn (string $key): mixed => $item instanceof \stdClass ? Js::get($item, $key) : Undefined::value();
            $raw = $read('url');
            $page = Url::parse($raw === null || $raw instanceof Undefined ? '' : Js::string($raw));
            if ($page === null || ($page->protocol !== 'https:' && $page->protocol !== 'http:')) {
                return self::coded("Send the page's url", 'observe_url', 400);
            }
            $at = $read('at');
            $when = is_int($at) || is_float($at) ? $at : (is_string($at) ? ImportHttp::parseDate($at) : null);
            $agent = $read('userAgent');
            $ip = $read('ip');
            $pages[] = [
                'page' => $page,
                'userAgent' => Js::slice($agent === null || $agent instanceof Undefined ? '' : Js::string($agent), 0, 500),
                'at' => $when !== null && is_finite((float) $when) ? $when : null,
                'ip' => is_string($ip) ? Js::slice($ip, 0, 100) : '',
            ];
        }
        $rl->init();
        $keep = $pages;
        if (!$anySite) {
            // A site's own key reports only pages on that site's domains. Pages elsewhere in a batch (another
            // host in the same log, say) are skipped, not a reason to refuse the rest.
            $keep = array_values(array_filter($pages, fn (array $p) => ($rl->siteFor($p['page']->hostname)['id'] ?? null) === $keySite));
            // A single report for another site's page is a misconfigured plugin, which should hear about it.
            if (!$batch && $keep === []) {
                return self::coded('Unauthorized', 'unauthorized', 401);
            }
        }
        $recorded = 0;
        // A fetch reported without its address cannot be checked; it is never checked against the reporter's own.
        foreach ($keep as $p) {
            if ($rl->observe(new Request($p['page']->href(), 'GET'), $p['at'], ['agentIp' => $p['ip'], 'userAgent' => $p['userAgent']])) {
                $recorded++;
            }
        }
        // A single report, as the CMS plugins send, needs no answer; a batch learns what was kept.
        if (!$batch) {
            return new Response('', 204);
        }
        return self::json(['recorded' => $recorded, 'skipped' => count($pages) - $recorded]);
    }

    private function chat(Request $request, Url $url): Response
    {
        $rl = $this->rl;
        $access = $this->reader($request);
        if ($access === false || $access === 'unconfigured') {
            return self::denied($access);
        }
        if (is_array($access) && $access['id'] !== '') {
            return self::coded('Only the dashboard can use the assistant', 'assistant_dashboard', 403);
        }
        if ($request->headers->get(self::SHARE_HEADER) !== null) {
            return self::coded('Not available on a shared dashboard', 'share_not_available', 403);
        }
        $rl->init();
        $settings = $rl->assistantSettings();
        if ($settings === null) {
            return self::coded('The assistant is not set up yet. An owner can set it up in Settings, AI Assistant.', 'assistant_unset', 400);
        }
        $body = self::readJson($request);
        if ($body instanceof Response) {
            return $body;
        }
        $siteId = self::text($body, 'site');
        $site = $rl->site($siteId !== '' ? $siteId : null);
        if ($site === null) {
            return self::coded('Unknown site', 'unknown_site', 404);
        }
        $messages = [];
        $given = Js::get($body, 'messages');
        if (is_array($given)) {
            foreach ($given as $m) {
                if ($m instanceof \stdClass && (Js::get($m, 'role') === 'user' || Js::get($m, 'role') === 'assistant') && is_string(Js::get($m, 'content'))) {
                    $messages[] = ['role' => $m->role, 'content' => $m->content];
                }
            }
        }
        if (!$messages || $messages[count($messages) - 1]['role'] !== 'user') {
            return self::coded('Ask a question', 'question_needed', 400);
        }
        $owner = $access === true;
        $who = $this->accountOf !== null ? ($this->accountOf)($request) : null;
        $turn = $this->askTurn($who ?? ($owner ? 'owner' : 'viewer'), $owner);
        if ($turn instanceof Response) {
            return $turn;
        }
        $language = Js::string(Js::get($body, 'language'));
        try {
            $answer = Assistant::chat(
                $settings,
                $messages,
                [
                    'site' => ['id' => $site['id'], 'name' => $site['name'], 'timezone' => $site['timezone']],
                    'today' => Time::localDate($rl->now(), $site['timezone']),
                    'view' => Js::slice(self::text($body, 'view', 'the last 30 days'), 0, 200),
                    'language' => preg_match('/^[a-z]{2}\z/', $language) ? $language : 'en',
                ],
                // Each tool reads the HTTP API with the asker's own headers, as the MCP server does.
                $this->readApi($request, $url, $site['id']),
                $rl->fetcher,
                fn (): int => $rl->now(),
            );
            return self::json($answer);
        } catch (AssistantError $error) {
            return self::refused($error, 'assistant_failed', 502);
        } finally {
            $turn();
        }
    }

    private function patchSite(Request $request, string $rawId, Url $url): Response
    {
        $rl = $this->rl;
        $access = $this->canRead($request);
        if ($access !== true) {
            return self::denied($access);
        }
        // A form posted from another site cannot carry this content type without CORS.
        $body = self::readJson($request);
        if ($body instanceof Response) {
            return $body;
        }
        $rl->init();
        // Every field is checked before any changes, since a shorter retention deletes visits at once.
        if (self::defined($body, 'name')) {
            $name = Js::trim(Js::string(Js::get($body, 'name')));
            if (!($name !== '' && Js::length($name) <= 80)) {
                return self::coded('A site name is 1 to 80 characters', 'site_name', 400);
            }
        }
        if (self::defined($body, 'timezone') && !Time::isTimezone(Js::string(Js::get($body, 'timezone')))) {
            $timezone = Js::string(Js::get($body, 'timezone'));
            return self::coded("Unknown timezone \"$timezone\"", 'unknown_timezone', 400, ['timezone' => $timezone]);
        }
        $retention = Js::get($body, 'retentionMonths');
        if (!($retention instanceof Undefined) && $retention !== null && !in_array(Js::number($retention), self::RETENTION_MONTHS, true)) {
            $months = implode(', ', self::RETENTION_MONTHS);
            return self::coded("Keep visits for $months months, or forever", 'retention_bad', 400, ['months' => $months]);
        }
        $signals = Js::get($body, 'privacySignals');
        if (!($signals instanceof Undefined) && !is_bool($signals)) {
            return self::coded('privacySignals is true or false', 'privacy_signals_bad', 400);
        }
        $vitals = Js::get($body, 'vitals');
        if (!($vitals instanceof Undefined) && !is_bool($vitals)) {
            return self::coded('vitals is true or false', 'vitals_bad', 400);
        }
        $id = self::decodePart($rawId);
        if ($id === null) {
            return self::coded('Unknown site', 'unknown_site', 404);
        }
        try {
            $remote = $rl->remote($id);
            // How long a connected site keeps visits, and the timezone its days follow, are the install's
            // settings: this server passes them on, and changes its own row only once the install took them.
            $forward = [];
            if (!($retention instanceof Undefined)) {
                $forward['retentionMonths'] = $retention;
            }
            if (!($signals instanceof Undefined)) {
                $forward['privacySignals'] = $signals;
            }
            if (!($vitals instanceof Undefined)) {
                $forward['vitals'] = $vitals;
            }
            if (self::defined($body, 'timezone') && Js::string(Js::get($body, 'timezone')) !== ($rl->site($id)['timezone'] ?? null)) {
                $forward['timezone'] = Js::string(Js::get($body, 'timezone'));
            }
            if ($remote !== null && $forward !== []) {
                if (($remote['scope'] ?? null) !== 'manage') {
                    return self::coded('Connect this site again to change it from here', 'connect_again', 400);
                }
                $answer = $this->passThrough(
                    $remote,
                    '/api/sites/' . Js::encodeURIComponent((string) $remote['site']),
                    new Url($url->href()),
                    new Request($request->url, 'PATCH', ['content-type' => 'application/json'], Json::encode($forward)),
                );
                if (!$answer->ok()) {
                    return $answer;
                }
                $rl->forgetRemoteInfo($id);
            }
            // updateSite checks every field, hostnames too, before it changes anything.
            $patch = [];
            if ($remote === null && !($retention instanceof Undefined)) {
                $patch['retentionMonths'] = $retention === null ? null : Js::number($retention);
            }
            if ($remote === null && !($signals instanceof Undefined)) {
                $patch['privacySignals'] = $signals === true;
            }
            if ($remote === null && !($vitals instanceof Undefined)) {
                $patch['vitals'] = $vitals === true;
            }
            if (self::defined($body, 'name')) {
                $patch['name'] = Js::string(Js::get($body, 'name'));
            }
            if (self::defined($body, 'timezone')) {
                $patch['timezone'] = Js::string(Js::get($body, 'timezone'));
            }
            if (self::defined($body, 'hostnames') && $rl->managedSites) {
                $patch['hostnames'] = self::plain(Js::get($body, 'hostnames'));
            }
            $site = $rl->updateSite($id, $patch);
            // A site that turned Core Web Vitals on or off gets the other tracker from now on.
            if (!($vitals instanceof Undefined)) {
                $this->trackers = [];
            }
            // A connected site answers as the list shows it, so the dashboard keeps its install and domains.
            if ($remote !== null) {
                $site['remote'] = $remote['url'];
                $site['remoteSite'] = $remote['site'];
                $site['manage'] = ($remote['scope'] ?? null) === 'manage';
                $site['hostnames'] = $remote['hostnames'];
            }
            return self::json(['site' => $site]);
        } catch (\RangeException $error) {
            return $error->getMessage() === 'Unknown site' ? self::coded($error->getMessage(), 'unknown_site', 404) : self::refused($error, 'site_invalid');
        }
    }

    /** The reads: sites, stats, and every report, for the owner, a token, a viewer, or a share. */
    private function reports(Request $request, string $path, Url $url): Response
    {
        $rl = $this->rl;
        $store = $this->store();
        $params = $url->searchParams();
        $rl->init();
        // A shared dashboard sees exactly what its visitors see, even for someone signed in.
        $shareId = $request->headers->get(self::SHARE_HEADER);
        $shared = null;
        // The one site a share or a site's API token may read; null for every site.
        $scoped = $this->sessionScope($request);
        $only = $scoped['site'] ?? null;
        if ($shareId !== null) {
            $shared = preg_match(self::SHARE_ID, $shareId) ? $store->shareById($shareId) : null;
            if ($shared === null) {
                return self::coded('This share link no longer works', 'share_gone', 404);
            }
            if (!self::sharedPath($path)) {
                return self::coded('Not available on a shared dashboard', 'share_not_available', 403);
            }
            $only = $shared['site'];
        } elseif ($request->headers->get(self::EMBED_HEADER) !== null) {
            $token = $this->embedReader((string) $request->headers->get(self::EMBED_HEADER));
            if ($token === null) {
                return self::coded('This dashboard has expired. Reload the page to open it again.', 'embed_expired', 401);
            }
            // An embedded dashboard sees what a share link of its token's site shows.
            $shared = ['id' => '', 'site' => $token['site'], 'name' => '', 'createdAt' => 0];
            $only = $token['site'];
        } else {
            $access = $this->reader($request);
            if ($access === false || $access === 'unconfigured') {
                return self::denied($access);
            }
            if ($access !== true) {
                if (!self::readPath($path)) {
                    return self::coded('API tokens can only read', 'token_read_only', 403);
                }
                $only = $scoped['site'] ?? ($access['site'] !== '' ? $access['site'] : null);
            }
        }

        if ($path === '/api/sites') {
            $visible = $only !== null ? array_values(array_filter($this->sites(), fn (array $s) => $s['id'] === $only)) : $this->sites();
            $sites = [];
            foreach ($visible as $site) {
                $remote = $rl->remote($site['id']);
                $row = $site;
                // A connected install's address, so the dashboard can say where the site is counted.
                // Its domains as the install reported them, for the goal picker; tracker hits never match them here.
                if ($remote !== null && $shared === null) {
                    $row['remote'] = $remote['url'];
                    $row['remoteSite'] = $remote['site'];
                    $row['manage'] = ($remote['scope'] ?? null) === 'manage';
                    $row['hostnames'] = $remote['hostnames'];
                }
                // Hostnames say where the site lives; a share shows only its name.
                if ($shared !== null) {
                    $row['hostnames'] = [];
                }
                $row['lastSeen'] = $remote !== null ? $rl->remoteLastSeen($site['id']) : $store->lastSeen($site['id']);
                // Left out for a connected install that cannot be reached, so nobody reads "forever" by mistake.
                if ($shared === null) {
                    $row['retentionMonths'] = $remote !== null ? self::field($rl->remoteInfo($site['id']), 'retentionMonths') : $rl->retention($site['id']);
                    // Whether hits asking not to be tracked are dropped; left out like retention when a connected install does not say.
                    $row['privacySignals'] = $remote !== null ? self::field($rl->remoteInfo($site['id']), 'privacySignals') : $rl->privacySignals($site['id']);
                }
                // Whether the site measures Core Web Vitals. A share sees it too, so its dashboard shows the box or not.
                $row['vitals'] = $remote !== null ? self::field($rl->remoteInfo($site['id']), 'vitals') : $rl->vitals($site['id']);
                // Whether a connected install still takes this server's token, so the dashboard offers to connect it
                // again only when it no longer does.
                if ($remote !== null && $shared === null) {
                    $row['connection'] = self::field($rl->remoteInfo($site['id']), 'connection');
                }
                $sites[] = $row;
            }
            // How large the tracker is gzipped, plain and with Core Web Vitals, for the setting that says what turning them on costs.
            $tracker = ['bytes' => Version::build()['trackerBytes'], 'vitalsBytes' => Version::build()['trackerVitalsBytes']];
            // A share never learns how the install is run.
            return self::json($shared !== null ? ['sites' => $sites] : ['sites' => $sites, 'managed' => !isset($scoped['site']) && $rl->managedSites, 'tracker' => $tracker]);
        }

        $site = $shared !== null ? $rl->site($shared['site']) : ($only !== null ? $rl->site($params->get('site') ?? $only) : $this->querySite($url));
        if ($site instanceof Response) {
            return $site;
        }
        if ($site === null || ($only !== null && $site['id'] !== $only)) {
            return self::coded('Unknown site', 'unknown_site', 404);
        }
        $remote = $rl->remote($site['id']);
        // A share link or an embedded dashboard sees how many are here now and what they read, but not the feed of
        // each visit, with its time and city, since anyone with the link could watch one person's way through the site.
        // Cities go too, which with few visitors can say as much as the feed would.
        $unfeed = static function (array $live) use ($shared): array {
            if ($shared !== null) {
                $live['recent'] = [];
                unset($live['cities']);
            }
            return $live;
        };
        if ($remote !== null) {
            // A shared view parses the install's live answer here, so it is read only so far.
            $answer = $this->passThrough($remote, $path, $url, $request, $path === '/api/realtime' && $shared !== null ? 4 * 1024 * 1024 : null);
            if ($path !== '/api/realtime' || $shared === null || !$answer->ok()) {
                return $answer;
            }
            [$parsed, $live] = Js::parseJson($answer->text());
            $host = (new Url($remote['url']))->host();
            return $parsed && Js::isObject($live) ? self::json($unfeed((array) $live)) : self::coded("Could not reach $host", 'unreachable', 502, ['host' => $host]);
        }

        if ($path === '/api/icon') {
            $host = $site['hostnames'][0] ?? null;
            // Only a site's own domain, never the request's Host header, which a caller can write.
            $icon = $host !== null && $host !== '' ? Icon::fetchIcon("https://$host", $rl->now(), $rl->fetcher, $rl->dataDir, $rl->cache) : null;
            if ($icon === null) {
                return self::coded('No icon', 'icon_none', 404, null, ['cache-control' => 'private, max-age=3600']);
            }
            return new Response($icon['body'], 200, [
                'content-type' => $icon['type'],
                'cache-control' => 'private, max-age=86400',
                // An SVG served from this origin must never run script.
                'content-security-policy' => "default-src 'none'; style-src 'unsafe-inline'; sandbox",
                'x-content-type-options' => 'nosniff',
            ]);
        }

        if ($path === '/api/realtime') {
            $live = $store->realtime($site['id'], $rl->now());
            // Cities only when asked for, as the dashboard asks: a hub older than this passes a share link's request
            // through and empties only the feed, so an answer it did not ask for must not carry them.
            if ($params->get('cities') !== '1') {
                unset($live['cities']);
            }
            return self::json($unfeed($live));
        }

        // Statistics that fit the data, for an app that never runs the scheduled check (at most hourly).
        $rl->freshenStatistics();
        $read = $this->readQuery($url, $site);
        if ($read instanceof Response) {
            return $read;
        }
        ['query' => $query, 'range' => $range, 'compared' => $compared] = $read;
        $rangeOut = ['from' => $range['fromDate'], 'to' => $range['toDate'], 'interval' => $range['interval'], 'timezone' => $site['timezone']];
        $compareOut = $compared !== null ? ['from' => $compared['fromDate'], 'to' => $compared['toDate']] : Undefined::value();
        $before = $compared !== null ? ['from' => $compared['from'], 'to' => $compared['to']] + $query : null;

        if ($path === '/api/stats') {
            $stats = $store->stats($query);
            $previous = $before !== null ? $store->stats($before) : Undefined::value();
            return self::json(['site' => $site['id'], 'range' => $rangeOut, 'compare' => $compareOut, 'stats' => $stats, 'previous' => $previous]);
        }

        if ($path === '/api/goals') {
            if ($params->get('definitions') === '1') return self::json(['site' => $site['id'], 'goals' => $store->goals($site['id'])]);
            $goals = $store->goals($site['id']);
            $visitors = $store->visitors($query);
            $previousVisitors = $before !== null ? $store->visitors($before) : 0;
            // Every goal in one pass for the range, and one more for the comparison.
            $nowAll = $store->goalTotalsAll($query, $goals);
            $beforeAll = $before !== null ? $store->goalTotalsAll($before, $goals) : null;
            $rows = [];
            foreach ($goals as $goal) {
                $now = $nowAll[$goal['id']];
                $then = $beforeAll[$goal['id']] ?? null;
                $row = array_merge($goal, $now);
                $row['rate'] = $visitors ? $now['visitors'] / $visitors : 0;
                $row['previous'] = $then !== null ? array_merge($then, ['rate' => $previousVisitors ? $then['visitors'] / $previousVisitors : 0]) : Undefined::value();
                $rows[] = $row;
            }
            return self::json(['site' => $site['id'], 'range' => $rangeOut, 'compare' => $compareOut, 'visitors' => $visitors, 'goals' => $rows]);
        }

        if (preg_match('#^/api/goals/([a-f0-9]{24})\z#', $path, $goalMatch)) {
            $goal = $store->goalById($goalMatch[1]);
            if ($goal === null || $goal['site'] !== $site['id']) {
                return self::coded('Unknown goal', 'unknown_goal', 404);
            }
            $visitors = $store->visitors($query);
            $totals = $store->goalTotals($query, $goal);
            $series = $store->goalSeries($query, $goal, Time::buckets($range, $site['timezone']));
            $sources = $store->goalBreakdown($query, $goal, 'source');
            $channels = $store->goalBreakdown($query, $goal, 'channel');
            $pages = $store->goalBreakdown($query, $goal, 'path');
            $totals['rate'] = $visitors ? $totals['visitors'] / $visitors : 0;
            return self::json(['site' => $site['id'], 'range' => $rangeOut, 'goal' => $goal, 'totals' => $totals, 'series' => $series, 'sources' => $sources, 'channels' => $channels, 'pages' => $pages]);
        }

        // A goal's newest conversions, and the way to one of them. Times go out to the hour they fell in, and a
        // path's steps as time since its first visit began, so a conversion is hard to match to a payment.
        if (preg_match('#^/api/goals/([a-f0-9]{24})/conversions(?:/([A-Za-z0-9_-]{1,100}))?\z#', $path, $conversionsMatch)) {
            $goal = $store->goalById($conversionsMatch[1]);
            if ($goal === null || $goal['site'] !== $site['id']) {
                return self::coded('Unknown goal', 'unknown_goal', 404);
            }
            $timezone = $site['timezone'];
            $hour = static fn (int|float $ts): int => Time::startOf(Time::localDate((int) $ts, $timezone), $timezone, Time::localWeekdayHour((int) $ts, $timezone)[1]);
            $session = $conversionsMatch[2] ?? '';
            if ($session === '') {
                $rows = [];
                foreach ($store->goalConversions($query, $goal) as $row) {
                    $ts = $row['ts'];
                    unset($row['ts']);
                    $row['hour'] = $hour($ts);
                    $rows[] = $row;
                }
                return self::json(['site' => $site['id'], 'range' => $rangeOut, 'limit' => SqlStore::CONVERSIONS_LISTED, 'conversions' => $rows]);
            }
            $visits = $store->conversionPath($site['id'], $session, $goal);
            if ($visits === null) {
                return self::coded('No such conversion', 'unknown_conversion', 404);
            }
            $start = $visits[0]['startedAt'];
            $last = $visits[count($visits) - 1];
            $converted = null;
            foreach ($last['steps'] as $step) {
                if (isset($step['conversion'])) {
                    $converted = $step;
                }
            }
            $out = [];
            foreach ($visits as $visit) {
                $startedAt = $visit['startedAt'];
                $steps = $visit['steps'];
                unset($visit['startedAt'], $visit['steps']);
                $visit['after'] = $startedAt - $start;
                $visit['steps'] = array_map(static function (array $step) use ($start): array {
                    $ts = $step['ts'];
                    unset($step['ts']);
                    $step['after'] = $ts - $start;
                    return $step;
                }, $steps);
                $out[] = $visit;
            }
            return self::json([
                'site' => $site['id'],
                'goal' => $goal,
                // The local day the visitor id was made for: visits before it, or on another device, cannot be joined.
                'day' => Time::localDate((int) $start, $timezone),
                'hour' => $hour($converted['ts'] ?? $last['startedAt']),
                'limit' => SqlStore::PATH_VISITS,
                'visits' => $out,
            ]);
        }

        if ($path === '/api/series') {
            $points = $store->series($query, Time::buckets($range, $site['timezone']));
            // Comparison points line up with the main ones by position.
            $previous = $compared !== null ? array_slice($store->series($query, Time::buckets($compared, $site['timezone'])), 0, count($points)) : Undefined::value();
            return self::json(['site' => $site['id'], 'range' => $rangeOut, 'compare' => $compareOut, 'points' => $points, 'previous' => $previous]);
        }

        if ($path === '/api/vitals') {
            $report = Vitals::report($store, $query, Time::buckets($range, $site['timezone']), $before);
            return self::json(['site' => $site['id'], 'range' => $rangeOut, 'compare' => $compareOut, 'measuring' => $rl->vitals($site['id']), ...$report]);
        }

        if ($path === '/api/rhythm') {
            // Visits per weekday and hour, plus each cell's details for its tooltip.
            // Visitors are summed over the hours folded into a cell, so someone who
            // came on two Tuesdays at 2pm counts twice there.
            $grid = array_fill(0, 7, array_fill(0, 24, 0));
            $cells = array_fill(0, 7, array_fill(0, 24, ['visits' => 0, 'visitors' => 0, 'pageviews' => 0, 'bounced' => 0]));
            foreach ($store->hourly($query) as $row) {
                [$weekday, $h] = Time::localWeekdayHour((int) ($row['quarter'] * 900_000), $site['timezone']);
                $grid[$weekday][$h] += $row['visits'];
                $cells[$weekday][$h]['visits'] += $row['visits'];
                $cells[$weekday][$h]['visitors'] += $row['visitors'];
                $cells[$weekday][$h]['pageviews'] += $row['pageviews'];
                $cells[$weekday][$h]['bounced'] += $row['bounced'];
            }
            $details = array_map(fn (array $day) => array_map(fn (array $c) => ['visits' => $c['visits'], 'visitors' => $c['visitors'], 'pageviews' => $c['pageviews'], 'bounceRate' => $c['visits'] ? $c['bounced'] / $c['visits'] : 0], $day), $cells);
            return self::json(['site' => $site['id'], 'range' => $rangeOut, 'grid' => $grid, 'cells' => $details]);
        }

        if ($path === '/api/journeys') {
            $through = preg_match('/^(\d+):(.+)\z/', $params->get('through') ?? '', $tm) ? $tm : null;
            // Journeys reads the newest visits up to a cap; say when it was reached.
            ['rows' => $rows, 'sampled' => $sampled] = $store->journeyPages($query, Journeys::PAGES_PER_VISIT);
            $options = ['steps' => Js::number($params->get('steps') ?? 5)];
            if (Js::truthy($params->get('start'))) {
                // Pages as they are recorded, percent-encoded, as filters take them: /café is /caf%C3%A9.
                $options['start'] = Sources::recordedPath($params->get('start')) ?? $params->get('start');
            }
            if (Js::truthy($params->get('end'))) {
                $options['end'] = Sources::recordedPath($params->get('end')) ?? $params->get('end');
            }
            if ($through !== null) {
                $options['through'] = ['step' => Js::number($through[1]), 'value' => Sources::recordedPath($through[2]) ?? $through[2]];
            }
            $answer = ['site' => $site['id'], 'range' => $rangeOut] + Journeys::journeys($rows, $options);
            if ($sampled) {
                $answer['sampled'] = SqlStore::JOURNEY_VISITS;
            }
            return self::json($answer);
        }

        if ($path === '/api/funnels') {
            if ($params->get('definitions') === '1') return self::json(['site' => $site['id'], 'funnels' => $store->funnels($site['id'])]);
            // One funnel at a time, so a page of funnels never takes every database connection at once.
            $rows = [];
            foreach ($store->funnels($site['id']) as $funnel) {
                ['counts' => $counts, 'sampled' => $sampled] = $store->funnelCounts($query, $funnel);
                $funnel['steps'] = array_map(fn (array $step, int $i) => array_merge($step, ['visits' => $counts[$i]]), $funnel['steps'], array_keys($funnel['steps']));
                if ($sampled) {
                    $funnel['sampled'] = $store->funnelVisits;
                }
                $rows[] = $funnel;
            }
            return self::json(['site' => $site['id'], 'range' => $rangeOut, 'funnels' => $rows]);
        }

        if ($path === '/api/event-props') {
            $event = $params->get('event') ?? '';
            if ($event === '') {
                return self::coded('Name the event', 'event_needed', 400);
            }
            $keys = $store->eventPropKeys($query, $event);
            $asked = $params->get('key');
            // A property name goes into a JSON path on SQLite, so quotes and backslashes are refused, and without
            // one asked for, the most used name that has none is shown.
            $safe = static fn (string $name): bool => (bool) preg_match('/^[^"\\\\]{1,64}\z/u', $name);
            if ($asked !== null && !$safe($asked)) {
                return self::coded('Bad property name', 'property_bad', 400);
            }
            $key = $asked;
            if ($key === null) {
                foreach ($keys as $k) {
                    if ($safe((string) $k['key'])) {
                        $key = (string) $k['key'];
                        break;
                    }
                }
            }
            $limit = self::whole($params->get('limit'), 100, 1000);
            $rows = $key !== null && $key !== '' ? $store->eventPropValues($query, $event, $key, $limit) : [];
            return self::json(['site' => $site['id'], 'range' => $rangeOut, 'event' => $event, 'keys' => $keys, 'key' => $key, 'rows' => $rows]);
        }

        if ($path === '/api/breakdown') {
            $dimension = $params->get('dimension') ?? '';
            if (!Query::isDimension($dimension)) {
                return self::coded("Unknown dimension \"$dimension\"", 'unknown_dimension', 400, ['dimension' => $dimension]);
            }
            $limit = self::whole($params->get('limit'), 10, 1000);
            $page = self::whole($params->get('page'), 1, 100_000);
            if ($dimension === 'hostname' && $params->get('suggestions') === '1' && $params->get('format') !== 'csv') {
                return self::json(['site' => $site['id'], 'range' => $rangeOut, 'dimension' => $dimension, 'rows' => $store->hostnameSuggestions($query, min($limit, 50))]);
            }
            $rows = $store->breakdown($query, $dimension, $limit, ($page - 1) * $limit);
            if ($params->get('format') === 'csv') {
                return self::download("{$site['id']}-$dimension-{$range['fromDate']}-{$range['toDate']}.csv", self::rowsCsv($rows, ['timezone' => $site['timezone'], 'dimension' => $dimension]), 'text/csv; charset=utf-8');
            }
            return self::json(['site' => $site['id'], 'range' => $rangeOut, 'dimension' => $dimension, 'rows' => $rows]);
        }

        // Everything the dashboard shows for a view, as a ZIP of CSV files.
        if ($path === '/api/export') {
            $files = [];
            $stats = $store->stats($query);
            $previous = $before !== null ? $store->stats($before) : null;
            $now = self::sheetRow($stats, ['timezone' => $site['timezone']]);
            $then = $previous !== null ? self::sheetRow($previous, ['timezone' => $site['timezone']]) : null;
            $overview = [];
            foreach ($now as $m => $value) {
                $overview[] = $then !== null ? [(string) $m, $value, $then[$m] ?? null] : [(string) $m, $value];
            }
            $files[] = ['name' => 'overview.csv', 'text' => Zip::csv($then !== null ? ['metric', 'value', 'previous'] : ['metric', 'value'], $overview)];
            $points = $store->series($query, Time::buckets($range, $site['timezone']));
            $files[] = ['name' => 'over-time.csv', 'text' => self::rowsCsv($points, ['timezone' => $site['timezone'], 'interval' => $range['interval']])];
            foreach (Query::DIMENSIONS as $dimension) {
                $rows = $store->breakdown($query, $dimension, 1000, 0);
                if ($rows) {
                    $files[] = ['name' => "$dimension.csv", 'text' => self::rowsCsv($rows, ['timezone' => $site['timezone'], 'dimension' => $dimension])];
                }
            }
            $goals = $store->goals($site['id']);
            if ($goals) {
                $totals = $store->goalTotalsAll($query, $goals);
                $files[] = [
                    'name' => 'goals.csv',
                    'text' => Zip::csv(['goal', 'conversions', 'visitors', 'revenue', 'currency'], array_map(fn (array $g) => [$g['name'], $totals[$g['id']]['conversions'], $totals[$g['id']]['visitors'], $totals[$g['id']]['revenue'], $g['currency']], $goals)),
                ];
            }
            return self::download("{$site['id']}-{$range['fromDate']}-{$range['toDate']}.zip", Zip::zip($files, $rl->now()), 'application/zip');
        }

        return self::coded('Not found', 'not_found', 404);
    }

    /** A field of a remote's info, or undefined when there is none, which JSON leaves out. */
    private static function field(?array $info, string $key): mixed
    {
        return $info !== null && array_key_exists($key, $info) ? $info[$key] : Undefined::value();
    }

    /**
     * Answers one request under the base path: the dashboard and its assets, the tracker, the API, MCP,
     * OAuth, accounts, and the small pages, as the TypeScript handler does.
     *
     * @param array{ip?: string} $context
     */
    public function handle(Request $request, array $context = []): Response
    {
        $url = new Url($request->url);
        $base = $this->base;
        // OAuth clients look for these at the site's root; an app routes them here when it wants OAuth.
        if ($base !== '' && self::isOauthDocument($url->pathname)) {
            try {
                return OAuth::oauthResponse($this->oauth, $request, $url->pathname, $url, $context) ?? self::coded('Not found', 'not_found', 404);
            } catch (\Throwable $error) {
                return self::failed($error);
            }
        }
        if ($base !== '' && $url->pathname !== $base && !str_starts_with($url->pathname, "$base/")) {
            return self::coded('Not found', 'not_found', 404);
        }
        $path = substr($url->pathname, strlen($base));
        $path = $path === '' ? '/' : $path;

        try {
            return $this->route($request, $path, $url, $context);
        } catch (\Throwable $error) {
            return self::failed($error);
        }
    }

    /** The answer to a request that failed with an error nothing else caught. */
    private static function failed(\Throwable $error): Response
    {
        // Another process is building the tables, such as an index after an upgrade: worth asking again soon.
        if ($error instanceof TablesBusy) {
            return self::coded('Runlight is creating or upgrading its tables. Try again in a minute.', 'tables_busy', 503, null, ['retry-after' => '30']);
        }
        Log::write("Runlight: $error");
        return self::coded('Internal error', 'internal', 500);
    }

    /** @param array{ip?: string} $context */
    private function route(Request $request, string $path, Url $url, array $context): Response
    {
        $rl = $this->rl;
        $base = $this->base;
        $method = $request->method;
        // The mark for emails, open to anyone: whoever opens a report or an invite is not signed in here.
        if ($path === '/logo.png' && $method === 'GET') {
            return new Response(Brand::logoBytes(), 200, ['content-type' => 'image/png', 'cache-control' => 'public, max-age=86400']);
        }
        // Checked before any route, so a connected site's pass-through to its install is held to it too.
        if (self::adminOnly($path, $method) && $this->canRead($request) === true && isset($this->members[$request])) {
            return self::coded('Only an owner or admin can change this', 'admin_only', 403);
        }
        // Sign-in, setup, invites, and the Account and People APIs, and the dashboard sends anyone signed out to sign in.
        if ($this->web !== null) {
            $answered = $this->web->handle($request, $path, $context);
            if ($answered !== null) {
                return $answered;
            }
        }
        // HEAD is answered as GET is, with no body, for monitors and link checkers that ask before fetching.
        if ($path === '/s.js' && ($method === 'GET' || $method === 'HEAD')) {
            $script = $this->trackerScript($url->searchParams()->get('site'));
            $headers = [
                'content-type' => 'application/javascript; charset=utf-8',
                // Short, so a new click goal reaches visitors within minutes; the etag makes rechecks cheap.
                'cache-control' => 'public, max-age=300',
                'etag' => $script['etag'],
            ];
            if ($request->headers->get('if-none-match') === $script['etag']) {
                return new Response('', 304, $headers);
            }
            return new Response($method === 'HEAD' ? '' : $script['body'], 200, $headers);
        }

        if ($path === '/pick.js' && $method === 'GET') {
            // The picker sends what it picked only to the dashboard its ticket names; without a good ticket it does nothing.
            // It also runs only on the pages of the site the ticket names.
            $target = $this->pickTarget($url->searchParams()->get('runlight_ticket') ?? '');
            if ($target !== null) {
                $rl->init();
            }
            $hosts = $target !== null ? ($rl->site($target['site'])['hostnames'] ?? null) : [];
            $named = $hosts !== null ? $target : null;
            $script = self::replaceOnce(self::asset('picker.js'), self::PICK_TARGET_PLACEHOLDER, Json::encode($named['origin'] ?? ''));
            $script = self::replaceOnce($script, self::PICK_HOSTS_PLACEHOLDER, Json::encode(Json::encode($hosts ?? [])));
            $script = self::replaceOnce($script, self::PICK_RETURN_PLACEHOLDER, Json::encode($named['back']['url'] ?? ''));
            $script = self::replaceOnce($script, self::PICK_NONCE_PLACEHOLDER, Json::encode($named['back']['nonce'] ?? ''));
            return new Response($script, 200, ['content-type' => 'application/javascript; charset=utf-8', 'cache-control' => 'no-store']);
        }

        // The relay page the picker opens with its choice in the fragment, which never reaches a server. Its
        // script hands the choice to the dashboard tab on this origin that started the pick, and nothing else.
        if ($path === '/pick-return' && $method === 'GET') {
            ['t' => $t, 'lang' => $lang] = Messages::translator(Messages::acceptedLanguage($request));
            return self::smallPage(
                $lang,
                '<div id="done" hidden><h1>' . self::escapeHtml($t('pick.doneTitle')) . '</h1><p>' . self::escapeHtml($t('pick.done')) . '</p></div><div id="gone" hidden><h1>' . self::escapeHtml($t('pick.goneTitle')) . '</h1><p>' . self::escapeHtml($t('pick.gone')) . '</p></div>',
                200,
                "{$this->base}/pick-return.js",
            );
        }
        if ($path === '/pick-return.js' && $method === 'GET') {
            return new Response(self::asset('pick-return.js'), 200, ['content-type' => 'application/javascript; charset=utf-8', 'cache-control' => 'no-store']);
        }

        if ($path === '/assets/world.' . self::hash('worldHash') . '.json' && $method === 'GET') {
            return new Response(self::asset('world.json'), 200, ['content-type' => 'application/json; charset=utf-8', 'cache-control' => 'public, max-age=31536000, immutable']);
        }
        if ($path === '/assets/places.' . self::hash('placesHash') . '.json' && $method === 'GET') {
            return new Response(self::asset('places.json'), 200, ['content-type' => 'application/json; charset=utf-8', 'cache-control' => 'public, max-age=31536000, immutable']);
        }

        if (preg_match('/^\/assets\/locale\.([a-z]{2,3})\.([a-f0-9]+)\.json\z/', $path, $locale) && $locale[2] === self::hash('localesHash') && Js::truthy(self::locales()[$locale[1]] ?? null) && $method === 'GET') {
            return new Response(self::locales()[$locale[1]], 200, ['content-type' => 'application/json; charset=utf-8', 'cache-control' => 'public, max-age=31536000, immutable']);
        }

        if (str_starts_with($path, '/assets/app.') && $method === 'GET') {
            $hash = self::hash('dashboardHash');
            $asset = $path === "/assets/app.$hash.js" ? self::asset('dashboard.js') : ($path === "/assets/app.$hash.css" ? self::asset('dashboard.css') : null);
            if ($asset === null) {
                return self::coded('Not found', 'not_found', 404);
            }
            return new Response($asset, 200, [
                'content-type' => str_ends_with($path, '.js') ? 'application/javascript; charset=utf-8' : 'text/css; charset=utf-8',
                'cache-control' => 'public, max-age=31536000, immutable',
            ]);
        }

        if ($path === '/e') {
            if ($method === 'OPTIONS') {
                return new Response('', 204, ['access-control-allow-origin' => '*', 'access-control-allow-methods' => 'POST', 'access-control-max-age' => '86400']);
            }
            if ($method !== 'POST') {
                return self::coded('Method not allowed. The tracker sends visits here with POST; a GET usually means a firewall or proxy replaced the request with its own error page.', 'method_not_allowed', 405);
            }
            try {
                $rl->collect($request, $context);
            } catch (\Throwable $error) {
                Log::write("Runlight: could not record an event $error");
            }
            // The same answer whatever happened, so the endpoint reveals nothing.
            return new Response('', 202, ['access-control-allow-origin' => '*']);
        }

        if ($path === '/api' || str_starts_with($path, '/api/')) {
            return $this->api($request, $path, $url);
        }

        if (str_starts_with($path, '/oauth/') || self::isOauthDocument($path)) {
            $answer = OAuth::oauthResponse($this->oauth, $request, $path, $url, $context);
            if ($answer !== null) {
                return $answer;
            }
        }

        if ($path === '/mcp') {
            // No server-sent stream and no sessions: every message is one POST.
            if ($method !== 'POST') {
                return self::coded('Method not allowed', 'method_not_allowed', 405, null, ['allow' => 'POST']);
            }
            $access = $this->reader($request);
            if ($access === false || $access === 'unconfigured') {
                $refused = self::denied($access);
                // Points an OAuth client at the metadata that starts the sign-in.
                $refused->headers->set('www-authenticate', 'Bearer realm="runlight", resource_metadata="' . OAuth::resourceMetadataUrl($url->origin(), $base) . '", scope="' . OAuth::MCP_SCOPE . '"');
                return $refused;
            }
            // Each tool reads the HTTP API with the caller's own headers, so it sees what they may.
            return Mcp::mcpResponse($request, $this->readApi($request, $url));
        }

        if (preg_match('#^/unsubscribe/([^/]+)/?\z#', $path, $unsubscribe) && ($method === 'GET' || $method === 'POST')) {
            return $this->unsubscribePage($request, $unsubscribe[1]);
        }

        // The dashboard inside a CMS's admin pages, opened with a ticket its plugin just got. Only the admin origin
        // the ticket names may frame it. A ticket used already or run out opens it with no session, so it says it
        // has expired and offers to reload the admin page; anything else is refused and never framed.
        if ($path === '/embed' && $method === 'GET') {
            $rl->init();
            $found = $this->redeemEmbed($url->searchParams()->get('ticket') ?? '');
            if ($found === null) {
                ['t' => $t, 'lang' => $lang] = Messages::translator(Messages::acceptedLanguage($request));
                return self::smallPage($lang, '<h1>' . self::escapeHtml($t('embed.goneTitle')) . '</h1><p>' . self::escapeHtml($t('embed.gone')) . '</p>', 404);
            }
            $session = $found['token'] !== null ? $this->embedSession($found['token']['id']) : '';
            return new Response(self::dashboard($base, '', '', !empty($this->options['geoCredit']), false, '', ['session' => $session, 'origin' => $found['origin']]), $session !== '' ? 200 : 410, [
                'content-type' => 'text/html; charset=utf-8',
                'cache-control' => 'no-store',
                'content-security-policy' => str_replace("frame-ancestors 'none'", "frame-ancestors {$found['origin']}", self::DASHBOARD_CSP),
                'referrer-policy' => 'no-referrer',
                'x-robots-tag' => 'noindex',
            ]);
        }

        if (preg_match('#^/share/([^/]+)/?\z#', $path, $sharePage) && $method === 'GET') {
            $rl->init();
            $id = $sharePage[1];
            $share = preg_match(self::SHARE_ID, $id) ? $this->store()->shareById($id) : null;
            if ($share === null) {
                ['t' => $t, 'lang' => $lang] = Messages::translator(Messages::acceptedLanguage($request));
                return self::smallPage($lang, '<h1>' . self::escapeHtml($t('share.goneTitle')) . '</h1><p>' . self::escapeHtml($t('share.gone')) . '</p>', 404);
            }
            return new Response(self::dashboard($base, $share['id'], '', !empty($this->options['geoCredit'])), 200, [
                'content-type' => 'text/html; charset=utf-8',
                'cache-control' => 'no-store',
                'content-security-policy' => self::DASHBOARD_CSP,
                'x-frame-options' => 'DENY',
                // The share id is the key; never send it on to another site.
                'referrer-policy' => 'no-referrer',
                'x-robots-tag' => 'noindex',
            ]);
        }

        if (($path === '/' || $path === '') && $method === 'GET') {
            $given = $url->searchParams()->get('token');
            if ($given !== null && $given !== '' && $this->token !== null && $this->token !== '' && self::constantTimeEqual($given, $this->token)) {
                $query = $url->searchParams();
                $query->delete('token');
                $url->setSearchParams($query);
                $secure = $url->protocol === 'https:' ? '; Secure' : '';
                return new Response('', 303, [
                    'location' => $url->pathname . $url->search,
                    'set-cookie' => self::COOKIE . '=' . self::cookieValue($this->token) . '; Path=' . ($base !== '' ? $base : '/') . "; HttpOnly; SameSite=Lax; Max-Age=2592000$secure",
                ]);
            }
            // The page itself holds no data; the API it calls checks access and
            // the page explains how to sign in when it is refused.
            // Inside a CMS, its admin, on this same origin, shows the whole dashboard in a frame; nothing else may.
            $cms = (string) ($this->options['cms'] ?? '');
            return new Response(self::dashboard($base, '', $this->signOut ?? '', !empty($this->options['geoCredit']), $this->web !== null, $this->signIn ?? '', null, $cms, isset($this->options['csrf']) ? (string) ($this->options['csrf'])() : ''), 200, [
                'content-type' => 'text/html; charset=utf-8',
                'cache-control' => 'no-store',
                'content-security-policy' => $cms !== '' ? str_replace("frame-ancestors 'none'", "frame-ancestors 'self'", self::DASHBOARD_CSP) : self::DASHBOARD_CSP,
                'x-frame-options' => $cms !== '' ? 'SAMEORIGIN' : 'DENY',
                'referrer-policy' => 'same-origin',
            ]);
        }

        return self::coded('Not found', 'not_found', 404);
    }

    /** `text.replace(search, () => value)`: the first match only, with nothing in `value` read as a pattern. */
    private static function replaceOnce(string $text, string $search, string $value): string
    {
        $at = strpos($text, $search);
        return $at === false ? $text : substr_replace($text, $value, $at, strlen($search));
    }
}
