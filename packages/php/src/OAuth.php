<?php

declare(strict_types=1);

namespace Runlight;

use Runlight\Accounts\Throttle;
use Runlight\Http\Request;
use Runlight\Http\Response;
use Runlight\Http\SearchParams;
use Runlight\Http\Url;
use Runlight\Mail\Secret;

/**
 * OAuth for the MCP server, so apps that connect only through OAuth (the
 * Claude and ChatGPT web connectors) can reach it. Runlight is both the
 * resource and the authorization server:
 *
 * - /.well-known/oauth-protected-resource names the MCP endpoint and this server.
 * - /.well-known/oauth-authorization-server lists the endpoints below.
 * - POST /oauth/register lets a client register itself (public clients, no secret).
 * - /oauth/authorize asks the signed-in owner to allow the client, every site or one.
 * - POST /oauth/token swaps the one-time code, checked with PKCE, for a token.
 *
 * The token is an ordinary API token, so it appears in Settings, API and AI,
 * beside the others, and deleting it there disconnects the app. It reads
 * stats, or with the "manage" scope (asked for by a Runlight hub) it also
 * changes one site's settings. With the "account" scope (asked for by the
 * Runlight apps for iPhone and Mac, as Sign in with Runlight) it acts as the
 * account that allowed it: whatever that person can read and change. With the "cms" scope (asked for by the
 * WordPress, Drupal, and Craft plugins) it is the site's dashboard key, which
 * only opens its read-only dashboard in the CMS, and the answer also carries
 * the site's agents key, so connecting fills in the plugin's settings.
 *
 * The context the routes pass is an array: runlight, base, isOwner (callable(Request): bool), and optionally
 * signIn (string), isReader (callable(Request): bool), accountOf (callable(Request): ?string), tokenMade
 * (callable(array $token, string $by): bool), and csrf (callable(): string, the token the consent form sends back
 * in its csrf field).
 */
final class OAuth
{
    public const CODE_MS = 5 * 60_000;
    /** An app stored before client ids were signed, which never finished connecting within a day, is removed. */
    public const UNUSED_CLIENT_MS = 86_400_000;
    /** Registrations one address may make a minute. */
    public const REGISTRATIONS_PER_MINUTE = 10;
    /** The longest client id, which carries the app's name and redirect addresses. */
    public const MAX_CLIENT_ID = 2048;

    /**
     * Where the per-address count of registrations was kept before it moved to a Throttle, under a key that
     * never changed. Runlight::tidy() deletes it.
     */
    public const OLD_REGISTRATIONS = 'oauth-registrations';

    private const SCOPES = ['read', 'manage', 'cms', 'account'];
    /** The scope the MCP endpoint offers. An MCP client asks for every scope it is offered, so it is offered only read: manage and cms are for a hub and the CMS plugins, which ask for them by name. */
    public const MCP_SCOPE = 'read';

    private const CORS = [
        'access-control-allow-origin' => '*',
        'access-control-allow-headers' => 'authorization, content-type, mcp-protocol-version',
        'access-control-allow-methods' => 'GET, POST, OPTIONS',
    ];

    /**
     * The key a CMS plugin reports AI agents reading a site's pages with: made on first ask, or a new one that
     * replaces it. It is kept sealed with the server's secret, as the mail service's keys are, so a copied
     * database alone cannot report for the site; one kept before as plain text is sealed the next time it is read.
     */
    public static function agentsKey(Runlight $runlight, string $site, bool $replace = false): string
    {
        $name = "observe-key:$site";
        if (!$replace) {
            $made = Secret::seal('rlo_' . Hash::randomId(20), $runlight->secret);
            $stored = $runlight->store->settingOrAdd($name, static fn (): string => $made);
            $key = self::openAgentsKey($runlight, $stored);
            if ($key !== null && str_starts_with($stored, 'rlo_')) {
                $runlight->store->setSetting($name, Secret::seal($key, $runlight->secret));
            }
            // One sealed under a secret the server no longer has cannot be shown or checked, so it is replaced.
            if ($key !== null) {
                return $key;
            }
        }
        $key = 'rlo_' . Hash::randomId(20);
        $runlight->store->setSetting($name, Secret::seal($key, $runlight->secret));
        return $key;
    }

    /** A site's agents key as kept in its setting: sealed, or plain text from before keys were sealed. Null when it cannot be opened. */
    public static function openAgentsKey(Runlight $runlight, string $stored): ?string
    {
        return str_starts_with($stored, 'rlo_') ? $stored : Secret::unseal($stored, $runlight->secret);
    }

    /** A redirect address's host as a site's domains are kept: lowercase, with no port and no www. */
    private static function siteHost(string $redirect): string
    {
        return (string) preg_replace('/^www\./', '', (string) preg_replace('/\.+$/D', '', strtolower((new Url($redirect))->hostname)));
    }

    private static function base64url(string $text): string
    {
        return rtrim(strtr(base64_encode($text), '+/', '-_'), '=');
    }

    private static function fromBase64url(string $text): string
    {
        return (string) base64_decode(strtr($text, '-_', '+/'), true);
    }

    /** The key client ids are signed with, made on first use and kept in the database for every process. */
    private static function clientKey(object $runlight): string
    {
        // Written only if no other request wrote one first, so every process signs with the same key.
        return $runlight->store->settingOrAdd('oauth-key', static fn (): string => Hash::randomId(32));
    }

    /**
     * The app a client id names, and where to note that it connected. A new id
     * carries the app's name and addresses, signed, so registering stores
     * nothing and a flood of registrations fills nothing. Ids from before that
     * were stored.
     *
     * @return array{client: array<string, mixed>, usedKey: string}|null
     */
    private static function clientFor(object $runlight, string $id): ?array
    {
        if (preg_match('/^[a-f0-9]{32}\z/', $id)) {
            $stored = $runlight->store->setting("oauth-client:$id");
            return $stored !== null && $stored !== '' ? ['client' => Json::decode($stored, true), 'usedKey' => "oauth-client:$id"] : null;
        }
        if (!preg_match('/^([A-Za-z0-9_-]{1,2000})\.([a-f0-9]{64})\z/', $id, $parts) || strlen($id) > self::MAX_CLIENT_ID) {
            return null;
        }
        if (!self::constantTimeEqual($parts[2], Hash::hmac(self::clientKey($runlight), $parts[1]))) {
            return null;
        }
        $meta = Json::decode(self::fromBase64url($parts[1]), true);
        $usedKey = 'oauth-used:' . Hash::sha256($id);
        $used = $runlight->store->setting($usedKey);
        $client = ['name' => $meta['n'], 'redirects' => $meta['r'], 'createdAt' => $meta['t']];
        if ($used !== null && $used !== '') {
            $client['usedAt'] = Js::number($used);
        }
        return ['client' => $client, 'usedKey' => $usedKey];
    }

    private static function constantTimeEqual(string $a, string $b): bool
    {
        return strlen($a) === strlen($b) && hash_equals($a, $b);
    }

    private static function esc(string $value): string
    {
        return strtr($value, ['&' => '&amp;', '<' => '&lt;', '>' => '&gt;', '"' => '&quot;', "'" => '&#39;']);
    }

    private static function json(mixed $body, int $status = 200): Response
    {
        return new Response(Json::encode($body), $status, ['content-type' => 'application/json; charset=utf-8', 'cache-control' => 'no-store', 'x-content-type-options' => 'nosniff'] + self::CORS);
    }

    private static function oauthError(string $error, string $description, int $status = 400): Response
    {
        return self::json(['error' => $error, 'error_description' => $description], $status);
    }

    /** base64url of SHA-256, as PKCE's S256 method compares. */
    public static function s256(string $verifier): string
    {
        return self::base64url(hash('sha256', $verifier, true));
    }

    /**
     * Where an app may be sent back to: an https address, one on this computer, or a native app's own address as
     * RFC 8252 describes, a scheme named for a domain it owns such as sh.runlight.mac:/oauth. Another app could claim
     * the same scheme on a phone, so the code is only good with the PKCE verifier the real app kept. And one that
     * parses as an address at all.
     */
    private static function allowedRedirect(string $value): bool
    {
        return ((bool) preg_match('#^https://[^/]+#', $value)
            || (bool) preg_match('#^http://(localhost|127\.0\.0\.1|\[::1\])(:\d+)?/#', $value)
            || (bool) preg_match('#^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+:/[^/]#', $value)) && Url::canParse($value);
    }

    /** What the consent page names as where the answer goes: the site's host, or a native app's scheme. */
    private static function destination(string $redirect): string
    {
        $to = new Url($redirect);
        return $to->protocol === 'https:' || $to->protocol === 'http:' ? $to->host() : substr($to->protocol, 0, -1);
    }

    /** The most an OAuth request's body may be: a registration, a consent form, or a code swap is far smaller. */
    private const MAX_BODY_BYTES = 64 * 1024;

    /** The URL that a 401 from the MCP endpoint points clients at, to start OAuth. */
    public static function resourceMetadataUrl(string $origin, string $base): string
    {
        return "$origin$base/.well-known/oauth-protected-resource";
    }

    /**
     * Answers the OAuth paths, or returns null for anything else. `path` is
     * relative to the routes' base; the two well-known documents are also answered
     * at the site's root (`/.well-known/...`) for clients that look there.
     *
     * @param array<string, mixed> $ctx
     * @param array{ip?: string} $context
     */
    public static function oauthResponse(array $ctx, Request $request, string $path, Url $url, array $context = []): ?Response
    {
        $runlight = $ctx['runlight'];
        $base = (string) $ctx['base'];
        $issuer = $url->origin() . $base;
        $known = $path;
        // Capped here, since not every host caps a request body before it reaches the app.
        if ($request->method === 'POST' && in_array($path, ['/oauth/register', '/oauth/authorize', '/oauth/token'], true) && Body::over($request, self::MAX_BODY_BYTES)) {
            return self::oauthError('invalid_request', 'Send a smaller body', 413);
        }
        if ($request->method === 'OPTIONS' && (str_starts_with($known, '/.well-known/oauth-') || str_starts_with($known, '/.well-known/openid-configuration') || str_starts_with($path, '/oauth/'))) {
            return new Response('', 204, self::CORS);
        }

        if (str_starts_with($known, '/.well-known/oauth-protected-resource')) {
            return self::json(['resource' => "$issuer/mcp", 'authorization_servers' => [$issuer], 'scopes_supported' => [self::MCP_SCOPE], 'bearer_methods_supported' => ['header']]);
        }
        if (str_starts_with($known, '/.well-known/oauth-authorization-server') || str_starts_with($known, '/.well-known/openid-configuration')) {
            return self::json([
                'issuer' => $issuer,
                'authorization_endpoint' => "$issuer/oauth/authorize",
                'token_endpoint' => "$issuer/oauth/token",
                'registration_endpoint' => "$issuer/oauth/register",
                'response_types_supported' => ['code'],
                'grant_types_supported' => ['authorization_code'],
                'code_challenge_methods_supported' => ['S256'],
                'token_endpoint_auth_methods_supported' => ['none'],
                'scopes_supported' => self::SCOPES,
            ]);
        }

        if ($path === '/oauth/register' && $request->method === 'POST') {
            $runlight->init();
            if (!self::allowRegistration($runlight, $runlight->clientIp($request, $context))) {
                return self::oauthError('invalid_client_metadata', 'Too many registrations from this address. Wait a minute and try again.', 429);
            }
            [$parsed, $body] = Js::parseJson($request->text());
            if (!$parsed) {
                $body = null;
            }
            $uris = $body !== null && Js::isObject($body) ? Js::get($body, 'redirect_uris') : null;
            $redirects = [];
            if (is_array($uris) && array_is_list($uris)) {
                $redirects = array_slice(array_values(array_filter(array_map(Js::string(...), $uris), self::allowedRedirect(...))), 0, 10);
            }
            if (!$redirects) {
                return self::oauthError('invalid_redirect_uri', "Register at least one https redirect address, or a native app's own scheme such as com.example.app:/callback");
            }
            $name = $body !== null && Js::isObject($body) ? Js::get($body, 'client_name') : null;
            return self::register($runlight, Js::string($name === null || $name instanceof Undefined ? 'An app' : $name), $redirects);
        }

        if ($path === '/oauth/authorize' && ($request->method === 'GET' || $request->method === 'POST')) {
            $runlight->init();
            ['html' => $h, 'lang' => $lang] = Messages::translator(Messages::acceptedLanguage($request));
            $form = $request->method === 'POST' ? new SearchParams($request->text()) : $url->searchParams();
            $clientId = $form->get('client_id') ?? '';
            $client = self::clientFor($runlight, $clientId)['client'] ?? null;
            $redirect = $form->get('redirect_uri') ?? '';
            // Without a known client and one of its own addresses there is nowhere safe to send an answer.
            // An address that does not parse, from an app registered before those were refused, is no address of its own.
            if ($client === null || !in_array($redirect, $client['redirects'], true) || !Url::canParse($redirect)) {
                return self::page($lang, $h('oauth.unregisteredTitle'), '<p>' . $h('oauth.startAgain') . '</p>', 400);
            }
            $back = static function (array $params) use ($redirect, $form): Response {
                $to = new Url($redirect);
                $query = $to->searchParams();
                foreach ($params as $k => $v) {
                    $query->set($k, $v);
                }
                $state = $form->get('state');
                if ($state !== null && $state !== '') {
                    $query->set('state', $state);
                }
                $to->setSearchParams($query);
                return new Response('', 303, ['location' => $to->href(), 'cache-control' => 'no-store']);
            };
            // Anyone can register an app with any address, so until an owner has allowed it once, a request
            // it got wrong ends on a page here rather than sending a visitor who is not signed in on to it.
            $refuse = static fn (array $params): Response => isset($client['usedAt']) && Js::truthy($client['usedAt'])
                ? $back($params)
                : self::page($lang, $h('oauth.unsupportedTitle'), '<p>' . $h('oauth.unsupported', ['app' => self::esc((string) $client['name']), 'error' => self::esc($params['error_description'] ?? $params['error'])]) . '</p>', 400);
            if ($form->get('response_type') !== 'code') {
                return $refuse(['error' => 'unsupported_response_type']);
            }
            $challenge = $form->get('code_challenge') ?? '';
            if ($form->get('code_challenge_method') !== 'S256' || !preg_match('/^[A-Za-z0-9_-]{43,128}\z/', $challenge)) {
                return $refuse(['error' => 'invalid_request', 'error_description' => 'PKCE with S256 is required']);
            }
            // A hub asks for manage and a CMS plugin for cms, each on its own. An app asking for more than one
            // is a generic client asking for everything it was offered, and gets read, the least of them.
            $scopes = array_values(array_unique(array_intersect(preg_split('/[' . Js::SPACE . ']+/u', $form->get('scope') ?? '') ?: [], self::SCOPES)));
            $cms = $scopes === ['cms'];
            $manage = $scopes === ['manage'];
            // An app signing in as the person, such as Runlight for iPhone, which can do what they can.
            $account = $scopes === ['account'];
            // A CMS plugin is for the site it runs on: one of the sites counting its admin's domain, or a new one for it.
            $host = self::siteHost($redirect);
            // As the tracker counts: a site that lists the domain, or the only site here when it lists none, which counts any.
            $local = array_values(array_filter($runlight->sites(), static fn (array $s): bool => $runlight->remote($s['id']) === null));
            $counting = count($local) === 1 && $local[0]['hostnames'] === [] ? $local : array_values(array_filter($local, static fn (array $s): bool => in_array($host, $s['hostnames'], true)));
            $name = (string) $client['name'];

            // Signing an app in as the person suits anyone signed in, a viewer too, since it can only do what they can.
            // Where there are no accounts an app's sign-in acts as the owner, so there only the owner may allow it.
            $allowed = ($ctx['isOwner'])($request) || ($account && !empty($ctx['personal']) && isset($ctx['isReader']) && ($ctx['isReader'])($request));
            if (!$allowed) {
                // Someone signed in who may only read would be sent to sign in again and again.
                if (isset($ctx['isReader']) && ($ctx['isReader'])($request)) {
                    $siteOnly = isset($ctx['isSiteOnly']) && ($ctx['isSiteOnly'])($request);
                    return self::page($lang, $h('oauth.viewerTitle'), '<p>' . $h($siteOnly ? 'oauth.siteAccount' : 'oauth.viewer', ['app' => self::esc($name)]) . '</p>', 403);
                }
                // The site stays, since on the way in it only says which one to offer first.
                $kept = new SearchParams();
                foreach (self::pairs($form) as [$k, $v]) {
                    if ($k !== 'decision') {
                        $kept->append($k, $v);
                    }
                }
                $here = $url->pathname . '?' . $kept->toString();
                if (isset($ctx['signIn'])) {
                    return new Response('', 303, ['location' => $ctx['signIn'] . '?next=' . Js::encodeURIComponent($here), 'cache-control' => 'no-store']);
                }
                $home = $base !== '' ? $base : '/';
                return self::page($lang, $h('oauth.signInTitle'), '<p>' . $h('oauth.signIn', ['link' => '<a href="' . self::esc($home) . '">' . self::esc($url->host() . $home) . '</a>', 'app' => self::esc($name)]) . '</p>', 401);
            }

            if ($request->method === 'GET') {
                $hidden = '';
                foreach (['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource'] as $k) {
                    if ($form->get($k) !== null) {
                        $hidden .= '<input type="hidden" name="' . $k . '" value="' . self::esc($form->get($k)) . '">';
                    }
                }
                if (isset($ctx['csrf'])) {
                    $hidden .= '<input type="hidden" name="csrf" value="' . self::esc((string) ($ctx['csrf'])()) . '">';
                }
                // The app names itself, so the page also shows where the answer goes, which it cannot fake.
                $sendsTo = '<p class="note">' . $h('oauth.sendsTo', ['host' => '<strong>' . self::esc(self::destination($redirect)) . '</strong>']) . '</p>';
                $buttons = '<div class="buttons"><button type="submit" name="decision" value="deny" class="ghost">' . $h('oauth.deny') . '</button><button type="submit" name="decision" value="allow">' . $h('oauth.allow') . '</button></div></form>';
                $sites = $runlight->sites();
                if ($cms) {
                    if ($counting === [] && !$runlight->managedSites) {
                        return self::page($lang, $h('oauth.addSiteTitle'), '<p>' . $h('oauth.addSite', ['host' => '<strong>' . self::esc($host) . '</strong>', 'app' => self::esc($name)]) . '</p>', 400);
                    }
                    $choices = '';
                    foreach ($counting as $s) {
                        $choices .= '<option value="' . self::esc($s['id']) . '">' . self::esc($s['name']) . '</option>';
                    }
                    if ($runlight->managedSites && $counting === []) {
                        $choices .= '<option value="new">' . $h('oauth.newSite', ['host' => self::esc($host)]) . '</option>';
                    }
                    return self::page(
                        $lang,
                        $h('oauth.connectTitle', ['app' => self::esc($name)]),
                        '<p>' . $h('oauth.cmsIntro', ['app' => '<strong>' . self::esc($name) . '</strong>', 'host' => '<strong>' . self::esc($host) . '</strong>']) . "</p>\n"
                        . '<p>' . $h('oauth.cmsDetail') . "</p>\n"
                        . "$sendsTo\n"
                        . '<form method="post" action="' . self::esc($base) . "/oauth/authorize\">$hidden\n"
                        . '<label>' . $h('app.site') . "<select name=\"site\">$choices</select></label>\n"
                        . '<p class="note">' . $h('oauth.cmsNote', ['app' => self::esc($name)]) . "</p>\n"
                        . $buttons,
                    );
                }
                if ($account) {
                    return self::page(
                        $lang,
                        $h('oauth.connectTitle', ['app' => self::esc($name)]),
                        '<p>' . $h(empty($ctx['personal']) ? 'oauth.ownerIntro' : 'oauth.accountIntro', ['app' => '<strong>' . self::esc($name) . '</strong>']) . "</p>\n"
                        . '<p>' . $h(empty($ctx['personal']) ? 'oauth.ownerDetail' : 'oauth.accountDetail') . "</p>\n"
                        . "$sendsTo\n"
                        . '<form method="post" action="' . self::esc($base) . "/oauth/authorize\">$hidden\n"
                        . '<p class="note">' . $h('oauth.accountNote', ['app' => self::esc($name)]) . "</p>\n"
                        . $buttons,
                    );
                }
                if ($manage) {
                    // Changing settings is for one site at a time, so there is no "every site" here.
                    $wanted = $form->get('site') ?? '';
                    $choices = '';
                    foreach ($sites as $s) {
                        if ($runlight->remote($s['id']) === null) {
                            $choices .= '<option value="' . self::esc($s['id']) . '"' . ($s['id'] === $wanted ? ' selected' : '') . '>' . self::esc($s['name']) . '</option>';
                        }
                    }
                    return self::page(
                        $lang,
                        $h('oauth.connectTitle', ['app' => self::esc($name)]),
                        '<p>' . $h('oauth.manageIntro', ['app' => '<strong>' . self::esc($name) . '</strong>']) . "</p>\n"
                        . '<p>' . $h('oauth.manageDetail') . "</p>\n"
                        . "$sendsTo\n"
                        . '<form method="post" action="' . self::esc($base) . "/oauth/authorize\">$hidden\n"
                        . '<label>' . $h('app.site') . "<select name=\"site\">$choices</select></label>\n"
                        . '<p class="note">' . $h('oauth.manageNote', ['app' => self::esc($name)]) . "</p>\n"
                        . $buttons,
                    );
                }
                $options = '';
                foreach ($sites as $s) {
                    $options .= '<option value="' . self::esc($s['id']) . '">' . $h('oauth.siteOnly', ['site' => self::esc($s['name'])]) . '</option>';
                }
                return self::page(
                    $lang,
                    $h('oauth.connectTitle', ['app' => self::esc($name)]),
                    '<p>' . $h('oauth.readIntro', ['app' => '<strong>' . self::esc($name) . '</strong>']) . "</p>\n"
                    . "$sendsTo\n"
                    . '<form method="post" action="' . self::esc($base) . "/oauth/authorize\">$hidden\n"
                    . '<label>' . $h('oauth.readSites') . '<select name="site"><option value="">' . $h('tokens.allSites') . '</option>' . (count($sites) > 1 ? $options : '') . "</select></label>\n"
                    . '<p class="note">' . $h('oauth.readNote') . "</p>\n"
                    . $buttons,
                );
            }
            // The consent form posts here from this page only; a form from another site is refused.
            $origin = $request->headers->get('origin');
            if ($origin !== null && $origin !== '' && $origin !== $url->origin()) {
                return self::page($lang, $h('oauth.anotherSiteTitle'), '<p>' . $h('oauth.startAgain') . '</p>', 403);
            }
            if ($form->get('decision') !== 'allow') {
                return $back(['error' => 'access_denied']);
            }
            $site = $form->get('site') ?? '';
            if ($cms) {
                if ($site === 'new') {
                    try {
                        $site = $counting[0]['id'] ?? ($runlight->managedSites ? $runlight->addSite(['hostnames' => [$host]])['id'] : '');
                    } catch (\RangeException $error) {
                        // Such as an address, which a site cannot count by: there is no new site to make.
                        return $back(['error' => 'invalid_request', 'error_description' => $error->getMessage()]);
                    }
                } elseif (!in_array($site, array_column($counting, 'id'), true)) {
                    $site = '';
                }
                if ($site === '') {
                    return $back(['error' => 'invalid_request', 'error_description' => "Pick a site that counts $host"]);
                }
            }
            if ($site !== '' && $runlight->site($site) === null) {
                return $back(['error' => 'invalid_request', 'error_description' => 'Unknown site']);
            }
            if ($manage && ($site === '' || $runlight->remote($site) !== null)) {
                return $back(['error' => 'invalid_request', 'error_description' => 'Pick the site to manage']);
            }
            // The person's own sign-in reaches the sites their account does, so it names none.
            if ($account) {
                $site = '';
            }
            $code = Hash::randomId(32);
            $by = isset($ctx['accountOf']) ? ($ctx['accountOf'])($request) : null;
            $grant = ['client' => $clientId, 'redirect' => $redirect, 'challenge' => $challenge, 'site' => $site, 'scope' => $cms ? 'cms' : ($manage ? 'manage' : ($account ? 'account' : 'read')), 'expires' => $runlight->now() + self::CODE_MS];
            if ($by !== null && $by !== '') {
                $grant['by'] = $by;
            }
            $runlight->store->setSetting('oauth-code:' . Hash::sha256($code), Json::encode($grant));
            return $back(['code' => $code]);
        }

        if ($path === '/oauth/token' && $request->method === 'POST') {
            $runlight->init();
            $type = trim(explode(';', $request->headers->get('content-type') ?? '')[0]);
            $form = $type === 'application/json' ? self::jsonForm($request->text()) : new SearchParams($request->text());
            if ($form->get('grant_type') !== 'authorization_code') {
                return self::oauthError('unsupported_grant_type', 'Only authorization_code is supported');
            }
            $key = 'oauth-code:' . Hash::sha256($form->get('code') ?? '');
            // A code works once: it is gone before anything else is checked, and of two swaps at once only one gets it.
            $stored = $runlight->store->takeSetting($key);
            $grant = $stored !== null && $stored !== '' ? Json::decode($stored, true) : null;
            if ($grant === null || $grant['expires'] < $runlight->now()) {
                return self::oauthError('invalid_grant', 'The code has expired or was already used');
            }
            if ($grant['client'] !== $form->get('client_id') || $grant['redirect'] !== $form->get('redirect_uri')) {
                return self::oauthError('invalid_grant', 'The code was issued to another app');
            }
            if (self::s256($form->get('code_verifier') ?? '') !== $grant['challenge']) {
                return self::oauthError('invalid_grant', 'The code verifier does not match');
            }
            // The first row an app gets here: it has connected, so a request it gets wrong may go back to it.
            $found = self::clientFor($runlight, (string) $grant['client']);
            $client = $found['client'] ?? [];
            if ($found !== null && !Js::truthy($found['client']['usedAt'] ?? null)) {
                $storedClient = str_starts_with($found['usedKey'], 'oauth-client:');
                $used = $found['client'];
                $used['usedAt'] = $runlight->now();
                $runlight->store->setSetting($found['usedKey'], $storedClient ? Json::encode($used) : (string) $runlight->now());
            }
            $secret = 'rl_' . Hash::randomId(20);
            $scope = match ($grant['scope'] ?? '') {
                'cms' => 'cms',
                'manage' => 'manage',
                'account' => 'account',
                default => 'read',
            };
            // Where there are accounts, an app's sign-in is a person's, so one allowed by nobody in particular cannot be made.
            if ($scope === 'account' && isset($ctx['accountOf']) && (!isset($grant['by']) || $grant['by'] === '')) {
                return self::oauthError('invalid_grant', 'Sign in to Runlight to allow this app');
            }
            // A CMS plugin's token is the site's dashboard key, which only opens its read-only dashboard there.
            $row = [
                'id' => Hash::randomId(),
                'name' => Js::slice(Js::string($client['name'] ?? 'An app') . ' (OAuth)', 0, 100),
                'site' => (string) $grant['site'],
                'scope' => $scope === 'cms' ? 'embed' : $scope,
                'hash' => Hash::sha256($secret),
                'hint' => substr($secret, -4),
                'createdAt' => $runlight->now(),
                'lastUsedAt' => null,
            ];
            $runlight->store->insertToken($row);
            // Someone removed, or no longer an owner, between allowing the app and its swapping the code gets nothing.
            if (isset($grant['by']) && $grant['by'] !== '' && isset($ctx['tokenMade']) && !($ctx['tokenMade'])($row, (string) $grant['by'])) {
                $runlight->store->deleteToken($row['id']);
                return self::oauthError('invalid_grant', 'Whoever allowed this app can no longer connect it');
            }
            // A hub's own address, from where it asked to be sent back, so the picker only ever sends choices there.
            if ($scope === 'manage') {
                $runlight->store->setSetting('token-origin:' . $row['id'], (new Url((string) $grant['redirect']))->origin());
            }
            // A CMS plugin gets the site's agents key too, so connecting fills in every key its settings ask for.
            if ($scope === 'cms') {
                return self::json(['access_token' => $secret, 'token_type' => 'Bearer', 'scope' => $scope, 'site' => $grant['site'], 'agents_key' => self::agentsKey($runlight, (string) $grant['site'])]);
            }
            // site is not part of OAuth, but a hub needs to know which site it was given.
            $answer = ['access_token' => $secret, 'token_type' => 'Bearer', 'scope' => $scope];
            if ($grant['site'] !== '') {
                $answer['site'] = $grant['site'];
            }
            return self::json($answer);
        }

        return null;
    }

    /** @return list<array{0: string, 1: string}> */
    private static function pairs(SearchParams $params): array
    {
        $out = [];
        foreach ($params as $k => $v) {
            $out[] = [(string) $k, $v];
        }
        return $out;
    }

    /** `new URLSearchParams(Object.entries(await request.json() ?? {}))`, each value as String() writes it. */
    private static function jsonForm(string $text): SearchParams
    {
        [$parsed, $body] = Js::parseJson($text);
        $form = new SearchParams();
        if (!$parsed || $body === null) {
            return $form;
        }
        if ($body instanceof \stdClass) {
            foreach (get_object_vars($body) as $k => $v) {
                $form->append((string) $k, Js::string($v));
            }
        } elseif (is_array($body)) {
            foreach ($body as $i => $v) {
                $form->append((string) $i, Js::string($v));
            }
        } elseif (is_string($body)) {
            foreach (mb_str_split($body) as $i => $c) {
                $form->append((string) $i, $c);
            }
        }
        return $form;
    }

    /**
     * Counts a registration from an address and says whether it is under the limit for this minute. TypeScript
     * keeps the count in memory; PHP forgets memory between requests, so it is a Throttle's, in the install's
     * settings: counted one at a time under the database's lock, under a key made for the day, and gone once
     * its minute is over (see Runlight::tidy()), so nothing made from an address is kept.
     */
    private static function allowRegistration(object $runlight, string $ip): bool
    {
        // No address cannot be told apart, so it is not limited.
        if ($ip === '') {
            return true;
        }
        $throttle = new Throttle($runlight->store, 'oauth-register', self::REGISTRATIONS_PER_MINUTE, 60_000, static fn (): int => $runlight->now());
        return $throttle->take($ip, $runlight->now());
    }

    /**
     * Registers a client by signing its name and addresses into its id, so
     * nothing is stored until an owner allows it and the app swaps its code.
     *
     * @param list<string> $redirects
     */
    private static function register(object $runlight, string $name, array $redirects): Response
    {
        $now = $runlight->now();
        // Apps stored before ids were signed, which never connected, and codes nobody exchanged are cleared away.
        foreach ($runlight->store->settingsStartingWith('oauth-client:') as $entry) {
            $client = Json::decode($entry['value'], true);
            if (!Js::truthy($client['usedAt'] ?? null) && $now - $client['createdAt'] >= self::UNUSED_CLIENT_MS) {
                $runlight->store->setSetting($entry['key'], null);
            }
        }
        foreach ($runlight->store->settingsStartingWith('oauth-code:') as $entry) {
            $code = Json::tryDecode($entry['value'], true);
            if (Js::number(is_array($code) ? ($code['expires'] ?? 0) : 0) < $now) {
                $runlight->store->setSetting($entry['key'], null);
            }
        }
        $trimmed = Js::slice(Js::trim($name), 0, 80);
        $clientName = $trimmed !== '' ? $trimmed : 'An app';
        $payload = self::base64url(Json::encode(['n' => $clientName, 'r' => $redirects, 't' => $now]));
        $id = "$payload." . Hash::hmac(self::clientKey($runlight), $payload);
        if (strlen($id) > self::MAX_CLIENT_ID) {
            return self::oauthError('invalid_client_metadata', 'Register fewer or shorter redirect addresses');
        }
        return self::json(['client_id' => $id, 'client_name' => $clientName, 'redirect_uris' => $redirects, 'token_endpoint_auth_method' => 'none', 'grant_types' => ['authorization_code'], 'response_types' => ['code']], 201);
    }

    /**
     * The consent page's look, which the sign-in pages share: the Runlight mark over a card that fits any screen. On a
     * phone, where an app opens it in a sheet, the buttons stack full width with Allow on top, and fields keep to 16px
     * text so the browser does not zoom in on them.
     */
    private const OAUTH_CSS =
        ':root{color-scheme:light dark;--page:#f4f4f5;--card:#fff;--ink:#111827;--muted:#4b5563;--line:#e5e7eb;--field:#fff}'
        . '@media (prefers-color-scheme:dark){:root{--page:#09090b;--card:#141417;--ink:#fafafa;--muted:#a1a1aa;--line:#27272a;--field:#0c0c0e}}'
        . '*{box-sizing:border-box}'
        . 'body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px 16px;background:var(--page);color:var(--ink);font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;-webkit-text-size-adjust:100%}'
        . 'main{width:min(440px,100%);padding:28px;border:1px solid var(--line);border-radius:16px;background:var(--card)}'
        . '.brand{display:flex;align-items:center;gap:9px;margin:0 0 22px;font-weight:700;font-size:16px}.mark{width:27px;height:27px;flex:none}'
        . 'h1{margin:0 0 12px;font-size:21px;line-height:1.3}p{margin:0 0 16px;color:var(--muted)}p strong{color:var(--ink)}a{color:inherit}'
        . 'label{display:block;margin:0 0 16px;font-size:13px;font-weight:600}'
        . 'select{display:block;width:100%;height:42px;margin-top:6px;padding:0 36px 0 12px;border:1px solid var(--line);border-radius:8px;background:var(--field) url("data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 16 16%27%3E%3Cpath d=%27M4 6l4 4 4-4%27 fill=%27none%27 stroke=%27%238a8a93%27 stroke-width=%271.6%27 stroke-linecap=%27round%27 stroke-linejoin=%27round%27/%3E%3C/svg%3E") right 12px center/14px no-repeat;color:var(--ink);font:inherit;font-weight:400;appearance:none;cursor:pointer}'
        . '.note{font-size:13px}.buttons{display:flex;justify-content:flex-end;gap:8px;margin-top:22px}'
        . 'button{height:42px;padding:0 20px;border:0;border-radius:8px;background:var(--ink);color:var(--card);font:inherit;font-weight:600;cursor:pointer}'
        . 'button.ghost{background:none;color:var(--ink);border:1px solid var(--line)}'
        . '@media (max-width:480px){body{place-items:start center;padding:16px 12px}main{padding:22px}.buttons{flex-direction:column-reverse}.buttons button{width:100%;height:46px}}'
        . '@media (pointer:coarse){select,input{font-size:16px}}';

    /** A page in the visitor's language, with a title already written as HTML. */
    private static function page(string $lang, string $title, string $body, int $status = 200): Response
    {
        return new Response(
            "<!doctype html><html lang=\"$lang\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"robots\" content=\"noindex\"><title>$title | Runlight</title>\n"
            . '<style>' . self::OAUTH_CSS . '</style></head><body><main><div class="brand">' . Brand::MARK . '<span>Runlight</span></div><h1>'
            . "$title</h1>$body</main></body></html>",
            $status,
            [
                'content-type' => 'text/html; charset=utf-8',
                'cache-control' => 'no-store',
                // No form-action rule: browsers apply it to the redirect back to the app after Allow.
                'content-security-policy' => "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; frame-ancestors 'none'",
                'x-frame-options' => 'DENY',
                // same-origin, not no-referrer: under no-referrer a form post carries Origin: null, which the consent check refuses.
                'referrer-policy' => 'same-origin',
            ],
        );
    }
}
