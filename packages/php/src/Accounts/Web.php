<?php

declare(strict_types=1);

namespace Runlight\Accounts;

use Runlight\Body;
use Runlight\Brand;
use Runlight\Hash;
use Runlight\Http\BodyTooLong;
use Runlight\Http\Headers;
use Runlight\Http\Request;
use Runlight\Http\Response;
use Runlight\Http\SearchParams;
use Runlight\Http\Url;
use Runlight\Js;
use Runlight\Json;
use Runlight\Log;
use Runlight\Messages;
use Runlight\Store\SqlStore;
use Runlight\Undefined;

/**
 * Accounts on the web: sign-in, the code step, invites, first-run setup, and the Account and People APIs, under
 * the base path the routes answer at. The standalone server and an app with routes(['accounts' => true]) share it.
 *
 * Who may create the first account (`firstAccount`): the server's printed one-time code (['code' => ...]), the
 * app's token (['token' => ...]), anyone ("open", for development), or nobody yet ("locked").
 *
 * @phpstan-import-type User from Accounts
 * @phpstan-import-type Invite from Accounts
 */
final class Web
{
    private const HTML = [
        'content-type' => 'text/html; charset=utf-8',
        'cache-control' => 'no-store',
        'content-security-policy' => "default-src 'none'; script-src 'self'; style-src 'self'; img-src data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
        'x-frame-options' => 'DENY',
        'referrer-policy' => 'same-origin',
    ];

    private const DEVICE_COOKIE = 'runlight_device';
    /** Who made each token, kept beside it as a setting, so removing someone or making them a viewer deletes them. */
    private const MADE_BY = 'token-by:';
    /** An app sign-in's mark, signed as a session is (Accounts::appMark()), kept beside its token. */
    private const APP_MARK = 'token-mark:';
    /** The prefix every API token starts with. */
    private const TOKEN_PREFIX = 'rl_';
    /** When each account was last sent a sign-in link, at most one a minute; a setting, since PHP forgets between requests. */
    private const LINK_SENT = 'login-link-sent:';
    /** What a password check that found no free place answers, at sign-in (503) and in the Account API. */
    /** The most a sign-in form or an account change may weigh: a few fields, far smaller than this. */
    private const MAX_BODY_BYTES = 64 * 1024;
    private const BUSY = 'Runlight is busy checking other sign-ins. Try again in a moment.';

    public readonly Accounts $accounts;

    /** @var \Runlight\Runlight */
    private object $rl;
    private SqlStore $store;
    private string $base;
    /** @var callable(): int */
    private $now;
    /** @var 'open'|'locked'|array{code: string}|array{token: string} */
    private string|array $first;
    /** @var (callable(): ?string)|null */
    private $home;
    private string $forgot;
    /** Whether the setup link is in the file setup.txt, which the standalone server writes, rather than in a log. */
    private bool $setupFile;
    private string $cookiePath;
    private string $homePath;
    private bool $asksForToken;
    private bool $existing = false;
    /**
     * Each request is looked up once, since its rights are asked about several times.
     *
     * @var \WeakMap<Request, array{user: User|null}>
     */
    private \WeakMap $seen;

    // Wrong passwords are counted three times. Per account and address, ten tries;
    // per account from anywhere, fifty, so a caller who invents a new address
    // for every try still cannot guess on and on. Addresses come from
    // forwarding headers a client can write, so they never stand alone. And per
    // address across every account, thirty, so one caller trying made-up emails
    // cannot keep the server hashing; a request with no known address skips that one,
    // since it would hold up everyone at once.
    // Each try counts before the password is checked, and a right one is taken back.
    private Throttle $perAddress;
    private Throttle $perAccount;
    private Throttle $perIp;
    // Six-digit codes: five wrong tries an account, then a lock of fifteen minutes that doubles each time the
    // tries run out again, up to a day, so guessing on and on gets about five tries a day. A browser that
    // signed in to the account before counts on its own, so its owner is never held up by others' guesses.
    // Five tries to confirm the first code. Password re-checks in Account: ten.
    private Lockout $codeTries;
    private Throttle $confirmTries;
    private Throttle $rechecks;
    // PHP's scrypt takes most of a second of CPU, so only a few password checks run at once on a machine.
    private Slots $checks;

    /**
     * @param array{runlight: object, secret: string, base: string, now: callable(): int, firstAccount: 'open'|'locked'|array{code: string}|array{token: string}, home?: callable(): ?string, forgot: string, setupWhere?: string|bool} $options
     *     setupWhere, when set, says the setup link with the one-time code is in the file setup.txt, not in a log
     */
    public function __construct(array $options)
    {
        $this->rl = $options['runlight'];
        $this->store = $this->rl->store;
        $this->base = $options['base'];
        $this->now = $options['now'];
        $this->first = $options['firstAccount'];
        $this->home = $options['home'] ?? null;
        $this->forgot = $options['forgot'];
        $this->setupFile = !empty($options['setupWhere']);
        $this->accounts = new Accounts($this->store, $options['secret']);
        $this->cookiePath = $this->base !== '' ? $this->base : '/';
        $this->homePath = "$this->base/";
        $this->asksForToken = is_array($this->first) && array_key_exists('token', $this->first);
        $clock = fn (): int => $this->now();
        $this->perAddress = new Throttle($this->store, 'address', 10, clock: $clock);
        $this->perAccount = new Throttle($this->store, 'account', 50, clock: $clock);
        $this->perIp = new Throttle($this->store, 'ip', 30, clock: $clock);
        $this->codeTries = new Lockout($this->store, 'code', 5);
        $this->confirmTries = new Throttle($this->store, 'confirm', 5, clock: $clock);
        $this->rechecks = new Throttle($this->store, 'recheck', 10, clock: $clock);
        $this->checks = new Slots($this->rl->dataDir ?? null);
        $this->seen = new \WeakMap();
    }

    /**
     * The account for an email and password, checked in one of the few places password checks share, or false
     * when none came free in time.
     *
     * @return User|null|false
     */
    private function checkPassword(string $email, string $password): array|null|false
    {
        [$ran, $user] = $this->checks->run(fn (): ?array => $this->accounts->signIn($email, $password));
        return $ran ? $user : false;
    }

    /** A random one-time code, such as the one a server prints to unlock its first account. */
    public static function setupCode(): string
    {
        return Crypto::base64url(Crypto::randomBytes(9));
    }

    private function now(): int
    {
        return ($this->now)();
    }

    private function homeOrigin(): ?string
    {
        return $this->home === null ? null : ($this->home)();
    }

    public function hasAccount(): bool
    {
        return $this->existing = $this->existing || $this->accounts->count() > 0;
    }

    private static function readCookie(Request $request, string $name): string
    {
        foreach (explode(';', $request->headers->get('cookie') ?? '') as $part) {
            $pieces = explode('=', Js::trim($part));
            $key = array_shift($pieces);
            if ($key === $name) {
                return implode('=', $pieces);
            }
        }
        return '';
    }

    private static function isSecure(Request $request): bool
    {
        return (new Url($request->url))->protocol === 'https:' || $request->headers->get('x-forwarded-proto') === 'https';
    }

    /**
     * An error the dashboard words in its own language, as the routes send them.
     *
     * @param array<string, string>|null $params
     */
    private static function coded(string $error, string $code, int $status, ?array $params = null): Response
    {
        $body = ['error' => $error, 'code' => $code];
        if ($params !== null) {
            $body['params'] = Json::object($params);
        }
        return new Response(Json::encode($body), $status, ['content-type' => 'application/json; charset=utf-8', 'cache-control' => 'no-store', 'x-content-type-options' => 'nosniff']);
    }

    private static function esc(string $s): string
    {
        return str_replace(['&', '<', '>', '"', "'"], ['&amp;', '&lt;', '&gt;', '&quot;', '&#39;'], $s);
    }

    /**
     * Only a path on this install, so a sign-in can never send someone elsewhere.
     * Browsers drop tabs and newlines from a URL and read a backslash as a slash,
     * so "/\t/evil.example" would leave; anything with those is refused outright,
     * and what is left must resolve to this origin. A path that resolves to one
     * starting "//", as "/..//evil.example" does, would leave from the Location
     * header, so that goes home too.
     */
    public function safeNext(?string $value): string
    {
        if ($value === null || $value === '' || !str_starts_with($value, '/') || preg_match('/[\x00-\x1f\x7f\\\\]/', $value)) {
            return $this->homePath;
        }
        $url = Url::parse($value, 'http://runlight.invalid');
        if ($url === null || $url->origin() !== 'http://runlight.invalid') {
            return $this->homePath;
        }
        $path = $url->pathname . $url->search . $url->hash;
        return !str_starts_with($path, '//') && !str_starts_with($path, '/\\') ? $path : $this->homePath;
    }

    /** @return User|null */
    public function signedIn(Request $request): ?array
    {
        if (!isset($this->seen[$request])) {
            $this->seen[$request] = ['user' => $this->whoIsSignedIn($request)];
        }
        return $this->seen[$request]['user'];
    }

    /** @return User|null */
    private function whoIsSignedIn(Request $request): ?array
    {
        $value = self::readCookie($request, Accounts::SESSION_COOKIE);
        if ($value === '') {
            return $this->appSignedIn($request);
        }
        // A cookie that is not valid percent-encoding is nobody's session, never an error.
        $decoded = Js::decodeURIComponent($value);
        if ($decoded === null) {
            return null;
        }
        return $this->accounts->fromSession($decoded, $this->now());
    }

    /**
     * Someone signed in through an app: a token of the account scope, sent as a bearer, acts as the account
     * that allowed it, for as long as that account's sessions would last.
     *
     * @return User|null
     */
    private function appSignedIn(Request $request): ?array
    {
        $header = $request->headers->get('authorization') ?? '';
        $given = strtolower(substr($header, 0, 7)) === 'bearer ' ? Js::trim(substr($header, 7)) : '';
        if (!str_starts_with($given, self::TOKEN_PREFIX)) {
            return null;
        }
        $row = $this->store->tokenByHash(Hash::sha256($given));
        if ($row === null || $row['scope'] !== 'account') {
            return null;
        }
        $by = $this->store->setting(self::MADE_BY . $row['id']);
        $mark = $this->store->setting(self::APP_MARK . $row['id']);
        if ($by === null || $by === '' || $mark === null || $mark === '') {
            return null;
        }
        $user = $this->accounts->fromAppMark($by, $row['id'], $mark);
        // At most once a minute, so an app checking every few seconds does not write each time.
        $now = $this->now();
        if ($user !== null && ($row['lastUsedAt'] === null || $now - $row['lastUsedAt'] > 60_000)) {
            $this->store->touchToken($row['id'], $now);
        }
        return $user;
    }

    /** Deletes the tokens an account made, and with keepAppSignIns, keeps its apps' sign-ins, which act as the person. */
    private function dropTokensOf(string $id, bool $keepAppSignIns = false): void
    {
        foreach ($this->store->settingsStartingWith(self::MADE_BY) as ['key' => $key, 'value' => $value]) {
            if ($value !== $id) {
                continue;
            }
            $token = substr($key, strlen(self::MADE_BY));
            if ($keepAppSignIns && ($this->store->setting(self::APP_MARK . $token) ?? '') !== '') {
                continue;
            }
            $this->store->deleteToken($token);
            $this->store->setSetting($key, null);
            $this->store->setSetting(self::APP_MARK . $token, null);
        }
    }

    private function sessionCookie(Request $request, string $value, int $maxAge): string
    {
        return Accounts::SESSION_COOKIE . '=' . Js::encodeURIComponent($value) . "; Path=$this->cookiePath; HttpOnly; SameSite=Lax; Max-Age=$maxAge" . (self::isSecure($request) ? '; Secure' : '');
    }

    /**
     * The redirect after signing in: a session, and the mark that this browser has signed in to the account.
     *
     * @param User $user
     */
    private function signedInTo(Request $request, array $user, string $next): Response
    {
        $headers = new Headers(['location' => $next, 'cache-control' => 'no-store']);
        $headers->append('set-cookie', $this->sessionCookie($request, $this->accounts->sessionFor($user, $this->now()), intdiv(Accounts::SESSION_MS, 1000)));
        $headers->append('set-cookie', self::DEVICE_COOKIE . '=' . Js::encodeURIComponent($this->accounts->deviceFor($user)) . "; Path=$this->cookiePath; HttpOnly; SameSite=Lax; Max-Age=" . (365 * 86_400) . (self::isSecure($request) ? '; Secure' : ''));
        return new Response('', 303, $headers);
    }

    /** @param array<string, string> $extra */
    private static function html(string $body, int $status = 200, array $extra = []): Response
    {
        return new Response($body, $status, array_merge(self::HTML, $extra));
    }

    /** @param array<string, string> $extra */
    private static function redirect(string $location, array $extra = []): Response
    {
        return new Response('', 303, array_merge(['location' => $location, 'cache-control' => 'no-store'], $extra));
    }

    /** @param array<string, string> $extra */
    private static function reply(mixed $body, int $status = 200, array $extra = []): Response
    {
        return new Response(Json::encode($body), $status, array_merge(['content-type' => 'application/json; charset=utf-8', 'cache-control' => 'no-store'], $extra));
    }

    /** @param User $u */
    private static function person(array $u): array
    {
        return [...(isset($u['site']) ? ['site' => $u['site']] : []), 'id' => $u['id'], 'email' => $u['email'], 'role' => $u['role'], 'createdAt' => $u['createdAt'], 'twoFactor' => $u['twoFactor'], 'recoveryLeft' => $u['recoveryLeft']];
    }

    /** @param Invite $i */
    private static function inviteView(array $i): array
    {
        return [...(isset($i['site']) ? ['site' => $i['site']] : []), 'id' => $i['id'], 'email' => $i['email'], 'role' => $i['role'], 'invitedBy' => $i['invitedBy'], 'createdAt' => $i['createdAt'], 'expiresAt' => $i['expiresAt']];
    }

    /** The media type of a request's body, as a cross-site form cannot send application/json. */
    private static function mediaType(Request $request): string
    {
        return strtolower(Js::trim(explode(';', $request->headers->get('content-type') ?? '')[0]));
    }

    /** A JSON body by its media type, which a cross-site form cannot send. */
    private static function body(Request $request): ?\stdClass
    {
        if (self::mediaType($request) !== 'application/json') {
            return null;
        }
        if (Body::over($request, self::MAX_BODY_BYTES)) {
            throw new BodyTooLong('Body over ' . self::MAX_BODY_BYTES . ' bytes');
        }
        [$parsed, $value] = Js::parseJson($request->text());
        return $parsed && $value instanceof \stdClass ? $value : null;
    }

    /**
     * A posted form. One past the cap is refused, since not every host caps a request body before it reaches the app.
     *
     * @throws BodyTooLong
     */
    private static function form(Request $request): SearchParams
    {
        if (Body::over($request, self::MAX_BODY_BYTES)) {
            throw new BodyTooLong('Body over ' . self::MAX_BODY_BYTES . ' bytes');
        }
        return new SearchParams($request->text());
    }

    /** `String(input[field] ?? "")`. */
    private static function field(\stdClass $input, string $field): string
    {
        $value = Js::get($input, $field);
        return $value === null || $value instanceof Undefined ? '' : Js::string($value);
    }

    /** The first account's gate: what the setup form must carry. */
    private function setupOk(string $given): bool
    {
        if ($this->first === 'open') {
            return true;
        }
        if ($this->first === 'locked') {
            return false;
        }
        return Crypto::sameText($given, (string) ($this->first['code'] ?? $this->first['token']));
    }

    /** Why there is no setup form. */
    private function setupLocked(string $lang): Response
    {
        return self::html($this->first === 'locked' ? Pages::setupNeedsTokenPage($this->base, $lang) : Pages::setupLockedPage($this->base, $this->setupFile, $lang), 403);
    }

    /**
     * An account's problem in the visitor's language, where the dashboard has words for it; English as it was thrown.
     */
    private static function reason(\RangeException $error, string $lang): string
    {
        $t = Messages::translator($lang)['t'];
        $key = 'error.' . ($error instanceof AccountError ? $error->code : '');
        return $lang === 'en' || $t($key) === $key ? $error->getMessage() : $t($key, $error instanceof AccountError ? $error->params : []);
    }

    /**
     * Emails an invite through the mail service when there is one. The link
     * always comes back too, for the inviter to pass on another way.
     *
     * @param Invite $invite
     * @return array<string, mixed>
     */
    private function sendInvite(Request $request, array $invite, string $code): array
    {
        $origin = $this->homeOrigin() ?? (new Url($request->url))->origin();
        $link = "$origin$this->base/invite?code=$code";
        $host = (new Url($origin))->host();
        $what = Pages::roleText($invite['role'], $invite['site'] ?? null);
        if (!$this->rl->mailSettings()) {
            return ['link' => $link, 'emailed' => false];
        }
        try {
            $this->rl->sendMail([
                'to' => $invite['email'],
                'subject' => "{$invite['invitedBy']} invited you to Runlight",
                'text' => "{$invite['invitedBy']} invited you to the Runlight at $host as $what.\n\nChoose a password to join:\n$link\n\nThe link works for seven days.\n",
                'html' => "<div style=\"font:15px/1.6 -apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#111827;max-width:480px\">" . Brand::emailLogo("$origin$this->base") . "<p>" . self::esc($invite['invitedBy']) . ' invited you to the Runlight at ' . self::esc($host) . " as " . self::esc($what) . ".</p><p><a href=\"" . self::esc($link) . '" style="display:inline-block;padding:10px 18px;border-radius:8px;background:#111827;color:#ffffff;text-decoration:none;font-weight:600">Choose a password and join</a></p><p style="color:#6b7280;font-size:13px">The link works for seven days. If you were not expecting this, you can ignore it.</p></div>',
            ]);
            return ['link' => $link, 'emailed' => true];
        } catch (\Throwable $error) {
            // The mail service's code and its details too, so the dashboard can say what went wrong in its own language.
            // Only a public string `code` counts, as TypeScript reads `typeof failed.code === "string"`.
            $public = get_object_vars($error);
            $out = ['link' => $link, 'emailed' => false, 'mailError' => $error->getMessage()];
            if (is_string($public['code'] ?? null)) {
                $out['mailCode'] = $public['code'];
                $out['mailParams'] = Json::object(is_array($public['params'] ?? null) ? $public['params'] : []);
            }
            return $out;
        }
    }

    /**
     * Emails a sign-in link to an account held up by others' failed tries, at
     * most once a minute. Only to the install's own address, never the Host of
     * the request, so without one known there is no link.
     *
     * @param User $user
     */
    private function sendLink(array $user, string $next): bool
    {
        $origin = $this->homeOrigin();
        if ($origin === null || $origin === '') {
            return false;
        }
        // The minute is taken in one step, so of sign-ins at once only one sends a link.
        if ($this->store->claimSetting(self::LINK_SENT . $user['id'], $this->now(), 60_000) === null) {
            return true;
        }
        $link = "$origin$this->base/login/link?" . (new SearchParams(['ticket' => $this->accounts->linkFor($user, $this->now()), 'next' => $next]))->toString();
        $host = (new Url($origin))->host();
        $this->rl->sendMail([
            'to' => $user['email'],
            'subject' => 'Sign in to Runlight',
            'text' => "Someone, most likely you, signed in to Runlight at $host with your password while your account was held up by too many failed tries.\n\nSign in with this link within fifteen minutes:\n$link\n\nIf this was not you, change your password, since someone knows it.\n",
            'html' => "<div style=\"font:15px/1.6 -apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#111827;max-width:480px\">" . Brand::emailLogo("$origin$this->base") . "<p>Someone, most likely you, signed in to Runlight at " . self::esc($host) . ' with your password while your account was held up by too many failed tries.</p><p><a href="' . self::esc($link) . '" style="display:inline-block;padding:10px 18px;border-radius:8px;background:#111827;color:#ffffff;text-decoration:none;font-weight:600">Sign in</a></p><p style="color:#6b7280;font-size:13px">The link works for fifteen minutes. If this was not you, change your password, since someone knows it.</p></div>',
        ]);
        return true;
    }

    /** @param array{ip?: string} $context */
    private function pages(Request $request, string $path, array $context): ?Response
    {
        $url = new Url($request->url);
        $query = $url->searchParams();
        $method = $request->method;
        $base = $this->base;
        $lang = Messages::acceptedLanguage($request);
        $t = Messages::translator($lang)['t'];
        if ($path === '/auth.css') {
            return new Response(Pages::AUTH_CSS, 200, ['content-type' => 'text/css; charset=utf-8', 'cache-control' => 'public, max-age=3600']);
        }
        if ($path === '/auth.js') {
            return new Response(Pages::authJs($query->get('lang') ?? 'en'), 200, ['content-type' => 'application/javascript; charset=utf-8', 'cache-control' => 'public, max-age=3600']);
        }
        // A form posted from another site, or a sibling one, could sign someone in to an account that is not theirs or
        // plant a session, so these pages take forms only from their own. The browser says where a request came from.
        $crossSite = in_array($request->headers->get('sec-fetch-site') ?? '', ['cross-site', 'same-site'], true);
        if ($crossSite && ($method === 'POST' || $path === '/logout') && in_array($path, ['/setup', '/login', '/login/code', '/invite', '/logout'], true)) {
            return self::html(Pages::loginPage($base, ['error' => $t('oauth.anotherSiteTitle'), 'next' => $this->homePath, 'forgot' => $this->forgot], $lang), 403);
        }

        if ($path === '/setup') {
            if ($this->hasAccount()) {
                return self::redirect("$base/login");
            }
            if ($method === 'GET') {
                $code = $query->get('code') ?? '';
                if ($this->first === 'locked') {
                    return $this->setupLocked($lang);
                }
                // The app's token is typed in; the server's code comes in the link it printed.
                if ($this->asksForToken || $this->first === 'open') {
                    return self::html(Pages::setupPage($base, ['code' => '', 'askCode' => $this->asksForToken], $lang));
                }
                return $this->setupOk($code) ? self::html(Pages::setupPage($base, ['code' => $code], $lang)) : $this->setupLocked($lang);
            }
            if ($method === 'POST') {
                $form = self::form($request);
                $code = $form->get('code') ?? '';
                if (!$this->setupOk($code)) {
                    if ($this->asksForToken) {
                        return self::html(Pages::setupPage($base, ['code' => '', 'askCode' => true, 'error' => $t('auth.tokenWrong'), 'email' => $form->get('email') ?? ''], $lang), 403);
                    }
                    return $this->setupLocked($lang);
                }
                $again = fn (string $error): array => ['code' => $this->asksForToken ? '' : $code, 'askCode' => $this->asksForToken, 'error' => $error, 'email' => $form->get('email') ?? ''];
                // Asked twice, since a typo here would lock the first owner out.
                if (($form->get('password') ?? '') !== ($form->get('again') ?? '')) {
                    return self::html(Pages::setupPage($base, $again($t('auth.mismatch')), $lang), 400);
                }
                try {
                    $user = $this->accounts->setUp($form->get('email') ?? '', $form->get('password') ?? '', $this->now());
                    $this->existing = true;
                    // Another setup made the first account a moment before, so this one signs in like anyone else.
                    if ($user === null) {
                        return self::redirect("$base/login");
                    }
                    return self::redirect($this->homePath, ['set-cookie' => $this->sessionCookie($request, $this->accounts->sessionFor($user, $this->now()), intdiv(Accounts::SESSION_MS, 1000))]);
                } catch (\RangeException $error) {
                    return self::html(Pages::setupPage($base, $again(self::reason($error, $lang)), $lang), 400);
                }
            }
        }

        if ($path === '/login') {
            if (!$this->hasAccount()) {
                if ($this->first === 'locked') {
                    return $this->setupLocked($lang);
                }
                return $this->first === 'open' || $this->asksForToken ? self::redirect("$base/setup") : $this->setupLocked($lang);
            }
            if ($method === 'GET') {
                return self::html(Pages::loginPage($base, ['next' => $this->safeNext($query->get('next')), 'forgot' => $this->forgot], $lang));
            }
            if ($method === 'POST') {
                return $this->login($request, $context);
            }
        }

        // The link a locked account's owner is emailed: the code step with two-factor on, else straight in.
        if ($path === '/login/link' && $method === 'GET') {
            $next = $this->safeNext($query->get('next'));
            $user = $this->accounts->fromLink($query->get('ticket') ?? '', $this->now());
            if ($user === null) {
                return self::html(Pages::loginPage($base, ['error' => $t('auth.linkExpired'), 'next' => $next, 'forgot' => $this->forgot], $lang), 410);
            }
            if ($user['twoFactor']) {
                return self::html(Pages::codePage($base, ['pending' => $this->accounts->pendingFor($user, $this->now()), 'next' => $next], $lang));
            }
            return $this->signedInTo($request, $user, $next);
        }

        if ($path === '/login/code' && $method === 'POST') {
            $form = self::form($request);
            $next = $this->safeNext($form->get('next'));
            $user = $this->accounts->fromPending($form->get('pending') ?? '', $this->now());
            if ($user === null) {
                return self::redirect("$base/login?next=" . Js::encodeURIComponent($next));
            }
            // Counted before the check, so a burst cannot get past five. A browser the account signed in from
            // before has its own count, which only someone holding that browser's mark can use up.
            $tries = $this->accounts->trustsDevice(self::readCookie($request, self::DEVICE_COOKIE), $user) ? "{$user['id']}\ndevice" : $user['id'];
            if (!$this->codeTries->take($tries, $this->now())) {
                return self::html(Pages::codePage($base, ['pending' => $form->get('pending') ?? '', 'next' => $next, 'error' => $t('error.too_many_tries')], $lang), 429);
            }
            if (!$this->accounts->checkSecondFactor($user['id'], $form->get('code') ?? '', $this->now())) {
                return self::html(Pages::codePage($base, ['pending' => $form->get('pending') ?? '', 'next' => $next, 'error' => $t('auth.codeWrong')], $lang), 401);
            }
            $this->codeTries->clear($tries);
            return $this->signedInTo($request, $user, $next);
        }

        // Signing out ends this browser's session; the account page can end them everywhere.
        if ($path === '/logout') {
            return self::redirect("$base/login", ['set-cookie' => $this->sessionCookie($request, '', 0)]);
        }

        if ($path === '/invite') {
            if ($method === 'GET') {
                $code = $query->get('code') ?? '';
                $invite = $this->accounts->inviteByCode($code, $this->now());
                return $invite !== null
                    ? self::html(Pages::invitePage($base, ['code' => $code, 'email' => $invite['email'], 'role' => $invite['role'], 'site' => $invite['site'] ?? null, 'host' => $url->host()], $lang))
                    : self::html(Pages::inviteGonePage($base, $lang), 410);
            }
            if ($method === 'POST') {
                $form = self::form($request);
                $code = $form->get('code') ?? '';
                $invite = $this->accounts->inviteByCode($code, $this->now());
                if ($invite === null) {
                    return self::html(Pages::inviteGonePage($base, $lang), 410);
                }
                $again = static fn (string $error): Response => self::html(Pages::invitePage($base, ['code' => $code, 'email' => $invite['email'], 'role' => $invite['role'], 'site' => $invite['site'] ?? null, 'host' => $url->host(), 'error' => $error], $lang), 400);
                if (($form->get('password') ?? '') !== ($form->get('again') ?? '')) {
                    return $again($t('auth.mismatch'));
                }
                try {
                    $user = $this->accounts->acceptInvite($code, $form->get('password') ?? '', $this->now());
                    $this->existing = true;
                    return self::redirect($this->homePath, ['set-cookie' => $this->sessionCookie($request, $this->accounts->sessionFor($user, $this->now()), intdiv(Accounts::SESSION_MS, 1000))]);
                } catch (\RangeException $error) {
                    if ($error instanceof AccountError && $error->code === 'invite_gone') {
                        return self::html(Pages::inviteGonePage($base, $lang), 410);
                    }
                    return $again(self::reason($error, $lang));
                }
            }
        }
        return null;
    }

    /** Takes back a sign-in's tries by account and address, and by address alone, for a password never checked. */
    private function forgiveTry(string $pair, string $ip): void
    {
        $this->perAddress->forgive($pair);
        if ($ip !== '') {
            $this->perIp->forgive($ip);
        }
    }

    /** @param array{ip?: string} $context */
    private function login(Request $request, array $context): Response
    {
        $base = $this->base;
        $lang = Messages::acceptedLanguage($request);
        $t = Messages::translator($lang)['t'];
        $form = self::form($request);
        $email = $form->get('email') ?? '';
        $password = $form->get('password') ?? '';
        $next = $this->safeNext($form->get('next'));
        $account = Js::lower(Js::trim($email));
        $ip = $this->rl->clientIp($request, $context);
        $pair = "$account\n" . ($ip !== '' ? $ip : 'unknown');
        $login = fn (array $opts): string => Pages::loginPage($base, $opts + ['next' => $next, 'forgot' => $this->forgot], $lang);
        $tooMany = static fn (): Response => self::html($login(['error' => $t('error.too_many_tries'), 'email' => $email]), 429);
        $busy = static fn (): Response => self::html($login(['error' => $lang === 'en' ? self::BUSY : $t('error.busy'), 'email' => $email]), 503, ['retry-after' => '5']);
        if ($ip !== '' && !$this->perIp->take($ip, $this->now())) {
            return $tooMany();
        }
        if (!$this->perAddress->take($pair, $this->now())) {
            return $tooMany();
        }
        // A browser that signed in to the account before is never held up by others' failures.
        $known = $this->accounts->byEmail($account);
        $trusted = $known !== null && $this->accounts->trustsDevice(self::readCookie($request, self::DEVICE_COOKIE), $known);
        $over = !$trusted && !$this->perAccount->take($account, $this->now());
        // Past the account's limit, a right password and a wrong one get the same answer, and so does every
        // account, with two-factor on or not, and an email with no account, so guessing from many addresses
        // learns nothing about either. The owner still gets in: a right password emails a sign-in link, which
        // leads to the code step when two-factor is on.
        if ($over) {
            $home = $this->homeOrigin();
            if (!$this->rl->mailSettings() || $home === null || $home === '') {
                return $tooMany();
            }
            $user = $this->checkPassword($email, $password);
            if ($user === false) {
                $this->forgiveTry($pair, $ip);
                return $busy();
            }
            if ($user !== null) {
                // Sent once the answer is out, as TypeScript does, so a right password takes no longer to answer than a wrong one.
                $this->rl->later(function () use ($user, $next): void {
                    try {
                        $this->sendLink($user, $next);
                    } catch (\Throwable $error) {
                        Log::write('Runlight: could not send a sign-in link ' . $error->getMessage());
                    }
                });
            }
            return self::html($login(['error' => $t('auth.tooManyLink'), 'email' => $email]), 429);
        }
        $user = $this->checkPassword($email, $password);
        if ($user === false) {
            // Not checked, so not counted.
            $this->forgiveTry($pair, $ip);
            if (!$trusted) {
                $this->perAccount->forgive($account);
            }
            return $busy();
        }
        if ($user === null) {
            return self::html($login(['error' => $t('auth.wrongPassword'), 'email' => $email]), 401);
        }
        $this->perAddress->clear($pair);
        if ($ip !== '') {
            $this->perIp->forgive($ip);
        }
        if (!$trusted) {
            $this->perAccount->forgive($account);
        }
        // With two-factor on, the password only earns the second step.
        if ($user['twoFactor']) {
            return self::html(Pages::codePage($base, ['pending' => $this->accounts->pendingFor($user, $this->now()), 'next' => $next], $lang));
        }
        return $this->signedInTo($request, $user, $next);
    }

    /** Your own account, and for the owner and admins, everyone else's. */
    private function recheck(array $user, \stdClass $input, string $field, array $wrong): ?Response {
        $now = $this->now();
        if (!$this->rechecks->take($user['id'], $now)) {
            return self::coded('Too many tries. Wait fifteen minutes and try again.', 'too_many_tries', 429);
        }
        $checked = $this->checkPassword($user['email'], self::field($input, $field));
        if ($checked === false) {
            $this->rechecks->forgive($user['id']);
            return self::coded(self::BUSY, 'busy', 503);
        }
        if ($checked === null) {
            return self::coded($wrong[0], $wrong[1], 400);
        }
        $this->rechecks->forgive($user['id']);
        return null;
    }

    public function confirmPassword(Request $request): ?Response
    {
        $user = $this->signedIn($request);
        if ($user === null) return self::coded('Sign in first', 'sign_in', 401);
        try {
            $input = self::body($request);
        } catch (BodyTooLong) {
            return self::tooLarge();
        }
        if ($input === null) return self::coded('Send JSON', 'send_json', 415);
        return $this->recheck($user, $input, 'password', ['Your password is not right', 'password_wrong']);
    }

    /** A body past the cap is refused here, since not every host caps a request body before it reaches the app. */
    private static function tooLarge(): Response
    {
        return self::coded('Send a smaller body', 'body_too_large', 413);
    }

    private function api(Request $request, string $path): Response
    {
        $user = $this->signedIn($request);
        if ($user === null) {
            return self::coded('Sign in first', 'sign_in', 401);
        }
        $now = $this->now();
        $method = $request->method;
        // Writes must be JSON, which a form on another page cannot send, even those with no body.
        if ($method === 'POST' && self::mediaType($request) !== 'application/json') {
            return self::coded('Send JSON', 'send_json', 415);
        }
        if ($path === '/api/account' && $method === 'GET') {
            return self::reply(['account' => self::person($user)]);
        }
        // Ends the account's sessions in every browser, this one too, so a cookie copied before stops working.
        if ($path === '/api/account/sign-out-everywhere' && $method === 'POST') {
            $this->accounts->endSessions($user['id']);
            return self::reply(['ok' => true], 200, ['set-cookie' => $this->sessionCookie($request, '', 0)]);
        }
        $fresh = fn (array $updated): array => ['set-cookie' => $this->sessionCookie($request, $this->accounts->sessionFor($updated, $now), intdiv(Accounts::SESSION_MS, 1000))];
        if ($path === '/api/account/password' && $method === 'POST') {
            $input = self::body($request);
            if ($input === null) {
                return self::coded('Send JSON', 'send_json', 415);
            }
            $refused = $this->recheck($user, $input, 'current', ['Your current password is not right', 'password_current_wrong']);
            if ($refused !== null) {
                return $refused;
            }
            try {
                $updated = $this->accounts->setPassword($user['email'], self::field($input, 'next'), $now);
                // Asked for after a password got out: the tokens and apps the account made could still read on.
                if (Js::get($input, 'revokeTokens') === true) {
                    $this->dropTokensOf($user['id']);
                }
                // The new password ends every other sign-in; this browser gets a fresh one.
                return self::reply(['ok' => true], 200, $fresh($updated));
            } catch (AccountError $error) {
                return self::coded($error->getMessage(), $error->code, 400, $error->params);
            }
        }
        // Two-factor: turning it on, confirming the first code, new recovery codes, and turning it off.
        // Each change asks for the password again, so a browser left signed in cannot quietly change it.
        if (str_starts_with($path, '/api/account/2fa') && $method === 'POST') {
            $input = self::body($request);
            if ($input === null) {
                return self::coded('Send JSON', 'send_json', 415);
            }
            $action = substr($path, strlen('/api/account/2fa'));
            // Confirming asks for no password, so it has its own few tries, after which the set-up starts again.
            if ($action === '/confirm') {
                if (!$this->confirmTries->take($user['id'], $now)) {
                    $this->accounts->cancelTwoFactorSetup($user['id']);
                    return self::coded('Too many wrong codes. Start turning on two-factor sign-in again.', 'twofactor_restart', 429);
                }
                $codes = $this->accounts->confirmTwoFactor($user['id'], (string) preg_replace('/[' . Js::SPACE . ']/u', '', self::field($input, 'code')), $now);
                if ($codes === null) {
                    return self::coded('That code is not right. Check the time on your phone and try the next one.', 'code_wrong', 400);
                }
                $this->confirmTries->clear($user['id']);
                // Turning it on signs out every other browser; this one gets a new session.
                $updated = $this->accounts->byId($user['id']);
                return self::reply(['recovery' => $codes], 200, $fresh($updated));
            }
            $refused = $this->recheck($user, $input, 'password', ['Your password is not right', 'password_wrong']);
            if ($refused !== null) {
                return $refused;
            }
            if ($action === '/start') {
                $this->confirmTries->clear($user['id']);
                $secret = $this->accounts->startTwoFactor($user['id']);
                return self::reply(['secret' => $secret, 'uri' => Crypto::otpauthUri($secret, $user['email'], (new Url($request->url))->host())]);
            }
            if ($action === '/recovery') {
                if (!$user['twoFactor']) {
                    return self::coded('Turn on two-factor sign-in first', 'twofactor_off', 400);
                }
                return self::reply(['recovery' => $this->accounts->newRecoveryCodes($user['id'])]);
            }
            if ($action === '/disable') {
                $this->accounts->disableTwoFactor($user['id']);
                // Sessions follow two-factor's state, so this browser gets a new one and stays signed in.
                $updated = $this->accounts->byId($user['id']);
                return self::reply(['ok' => true], 200, $fresh($updated));
            }
            return self::coded('Not found', 'not_found', 404);
        }
        if (isset($user['site']) || ($user['role'] !== 'owner' && $user['role'] !== 'admin')) {
            return self::coded('Only the owner or an admin can manage people', 'people_owner', 403);
        }
        // The owner or an admin can turn off someone else's two-factor, for a coworker who lost both phone and recovery
        // codes, though never the owner's. It asks for their password like every other two-factor change, and their own
        // goes through Account.
        if (preg_match('/^\/api\/people\/([a-f0-9]{24})\/2fa$/D', $path, $reset) && $method === 'DELETE') {
            if ($reset[1] === $user['id']) {
                return self::coded('Turn off your own two-factor sign-in under Account', 'twofactor_self', 400);
            }
            $input = self::body($request);
            if ($input === null) {
                return self::coded('Send JSON', 'send_json', 415);
            }
            $refused = $this->recheck($user, $input, 'password', ['Your password is not right', 'password_wrong']);
            if ($refused !== null) {
                return $refused;
            }
            $target = $this->accounts->byId($reset[1]);
            if ($target === null) {
                return self::coded('Unknown account', 'unknown_account', 404);
            }
            if ($target['role'] === 'owner') {
                return self::coded("Only the owner can change the owner's account", 'owner_protected', 403);
            }
            $this->accounts->disableTwoFactor($reset[1]);
            return self::reply(['ok' => true]);
        }
        // The owner hands ownership to an admin and becomes an admin, after typing their password again.
        if (preg_match('/^\/api\/people\/([a-f0-9]{24})\/owner$/D', $path, $handOver) && $method === 'POST') {
            if ($user['role'] !== 'owner') {
                return self::coded('Only the owner can hand over ownership', 'owner_hand_over', 403);
            }
            $input = self::body($request);
            if ($input === null) {
                return self::coded('Send JSON', 'send_json', 415);
            }
            $refused = $this->recheck($user, $input, 'password', ['Your password is not right', 'password_wrong']);
            if ($refused !== null) {
                return $refused;
            }
            try {
                $this->accounts->handOver($user['id'], $handOver[1]);
                return self::reply(['people' => array_map(self::person(...), $this->accounts->list())]);
            } catch (AccountError $error) {
                return self::coded($error->getMessage(), $error->code, $error->code === 'unknown_account' ? 404 : 400, $error->params);
            }
        }
        // Nobody is invited as, or made, the owner: there is one, and they hand it over themselves.
        $roleOf = static fn (mixed $value): ?string => $value === 'admin' || $value === 'member' || $value === 'viewer' ? $value : null;
        if ($path === '/api/people' && $method === 'GET') {
            return self::reply(['people' => array_map(self::person(...), $this->accounts->list()), 'invites' => array_map(self::inviteView(...), $this->accounts->invites($now))]);
        }
        if ($path === '/api/people' && $method === 'POST') {
            $input = self::body($request);
            if ($input === null) {
                return self::coded('Send JSON', 'send_json', 415);
            }
            $role = $roleOf(Js::get($input, 'role'));
            if ($role === null) {
                return self::coded('Pick admin, member, or viewer', 'role_needed', 400);
            }
            $email = Js::lower(Js::trim(self::field($input, 'email')));
            if ($this->accounts->byEmail($email) !== null) {
                return self::coded("$email already has an account", 'account_exists', 409, ['email' => $email]);
            }
            try {
                $site = ($input->allSites ?? null) === true ? null : ($input->site ?? null);
                if (($input->allSites ?? null) !== true && (!is_string($site) || $site === '')) return self::coded('Choose a site or explicitly invite to all sites', 'invite_site', 400);
                if ($site !== null) $this->rl->init();
                if ($site !== null && $this->rl->site($site) === null) return self::coded('Unknown site', 'unknown_site', 404);
                ['invite' => $invite, 'code' => $code] = $this->accounts->invite($email, $role, $user['email'], $now, $site);
                return self::reply(['invite' => self::inviteView($invite)] + $this->sendInvite($request, $invite, $code), 201);
            } catch (AccountError $error) {
                return self::coded($error->getMessage(), $error->code, 400, $error->params);
            }
        }
        if (preg_match('/^\/api\/invites\/([a-f0-9]{24})(\/resend)?$/D', $path, $inviteMatch)) {
            $resend = ($inviteMatch[2] ?? '') !== '';
            if ($method === 'DELETE' && !$resend) {
                return $this->accounts->cancelInvite($inviteMatch[1]) ? self::reply(['ok' => true]) : self::coded('Unknown invite', 'unknown_invite', 404);
            }
            if ($method === 'POST' && $resend) {
                $old = null;
                foreach ($this->accounts->invites($now) as $one) {
                    if ($one['id'] === $inviteMatch[1]) {
                        $old = $one;
                        break;
                    }
                }
                if ($old === null) {
                    return self::coded('Unknown invite', 'unknown_invite', 404);
                }
                // A new link replaces the old one, which stops working.
                ['invite' => $invite, 'code' => $code] = $this->accounts->invite($old['email'], $old['role'], $user['email'], $now, $old['site'] ?? null);
                return self::reply(['invite' => self::inviteView($invite)] + $this->sendInvite($request, $invite, $code));
            }
        }
        if (preg_match('/^\/api\/people\/([a-f0-9]{24})$/D', $path, $match) && ($method === 'PATCH' || $method === 'DELETE')) {
            try {
                if ($method === 'DELETE') {
                    if ($match[1] === $user['id']) {
                        return self::coded('You cannot remove yourself', 'remove_self', 400);
                    }
                    $this->accounts->remove($match[1]);
                    // The tokens they made, and the apps they connected, stop working with them.
                    $this->dropTokensOf($match[1]);
                    return self::reply(['ok' => true]);
                }
                $input = self::body($request);
                if ($input === null) {
                    return self::coded('Send JSON', 'send_json', 415);
                }
                $role = $roleOf(Js::get($input, 'role'));
                if ($role === null) {
                    return self::coded('Pick admin, member, or viewer', 'role_needed', 400);
                }
                $changed = $this->accounts->setRole($match[1], $role);
                // A viewer changes nothing, so the tokens they made before go too. Their apps' sign-ins stay, since
                // those act as the person and so now only read.
                if ($role === 'viewer') {
                    $this->dropTokensOf($match[1], true);
                }
                return self::reply(['person' => self::person($changed)]);
            } catch (AccountError $error) {
                $status = $error->code === 'unknown_account' ? 404 : ($error->code === 'owner_protected' ? 403 : 400);
                return self::coded($error->getMessage(), $error->code, $status, $error->params);
            }
        }
        return self::coded('Not found', 'not_found', 404);
    }

    /** What a signed-in person may do: everything (owner and admin, true), "member", "read" (viewer), or nothing (false). */
    public function access(Request $request): bool|string
    {
        $user = $this->signedIn($request);
        if ($user === null) {
            return false;
        }
        // A member changes everything but the install-wide controls; a viewer reads every site and changes nothing.
        return $user['role'] === 'owner' || $user['role'] === 'admin' ? true : ($user['role'] === 'member' ? 'member' : 'read');
    }

    public function accountOf(Request $request): ?string
    {
        return $this->signedIn($request)['id'] ?? null;
    }

    /**
     * Notes who made a token. A viewer makes no tokens; someone removed or made a viewer since allowing an app
     * gets none for it, and false takes the token back. An app's sign-in is the exception: it acts as the person,
     * so anyone may sign in to an app.
     *
     * @param array{id: string, scope?: string} $token
     */
    public function tokenMade(array $token, string $by): bool
    {
        $user = $this->accounts->byId($by);
        if ($user === null) {
            return false;
        }
        if (($token['scope'] ?? null) === 'account') {
            $this->store->setSetting(self::APP_MARK . $token['id'], $this->accounts->appMark($user, $token['id']));
        } elseif (isset($user['site']) || $user['role'] === 'viewer') {
            return false;
        }
        $this->store->setSetting(self::MADE_BY . $token['id'], $by);
        return true;
    }

    /**
     * The ids of the tokens an account made.
     *
     * @return array<string, true>
     */
    public function tokensOf(string $by): array
    {
        $ids = [];
        foreach ($this->store->settingsStartingWith(self::MADE_BY) as ['key' => $key, 'value' => $value]) {
            if ($value === $by) {
                $ids[substr($key, strlen(self::MADE_BY))] = true;
            }
        }
        return $ids;
    }

    /**
     * Answers an account page or API request at a path under the base, or null for anything else.
     *
     * @param array{ip?: string} $context
     */
    public function handle(Request $request, string $path, array $context = []): ?Response
    {
        try {
            return $this->answer($request, $path, $context);
        } catch (BodyTooLong) {
            return self::tooLarge();
        }
    }

    /** @param array{ip?: string} $context */
    private function answer(Request $request, string $path, array $context): ?Response
    {
        if ($path === '/api/account' || str_starts_with($path, '/api/account/') || $path === '/api/people' || str_starts_with($path, '/api/people/') || str_starts_with($path, '/api/invites/')) {
            return $this->api($request, $path);
        }
        $page = $this->pages($request, $path, $context);
        if ($page !== null) {
            return $page;
        }
        // The dashboard itself: straight to sign-in, or to setting up the first account.
        if (($path === '/' || $path === '') && $request->method === 'GET' && $this->signedIn($request) === null) {
            if (!$this->hasAccount()) {
                return $this->first === 'open' || $this->asksForToken ? self::redirect("$this->base/setup") : $this->setupLocked(Messages::acceptedLanguage($request));
            }
            $search = (new Url($request->url))->search;
            return self::redirect("$this->base/login" . ($search !== '' ? '?next=' . Js::encodeURIComponent("$this->homePath$search") : ''));
        }
        return null;
    }
}
