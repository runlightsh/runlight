<?php

declare(strict_types=1);

namespace Runlight\Tests\Accounts;

use PHPUnit\Framework\TestCase;
use Runlight\Http\Request;
use Runlight\Http\Response;
use Runlight\Http\SearchParams;
use Runlight\Http\Url;
use Runlight\Json;
use Runlight\OAuth;
use Runlight\Runlight;
use Runlight\Store\Stores;
use Runlight\Tests\Conformance\Player;
use Runlight\Tests\Store\Databases;

/**
 * app-access.test.ts, ported: Sign in with Runlight for the apps, which act as whoever allowed them, and manage
 * tokens for every site, which only the owner or an admin makes.
 */
final class AppAccessTest extends TestCase
{
    private const ORIGIN = 'https://example.com';
    private const APP = 'sh.runlight.mac:/oauth';

    /** @var array<string, mixed> */
    private array $env = [];

    protected function setUp(): void
    {
        $this->env = Player::clearEnv();
    }

    protected function tearDown(): void
    {
        Player::restoreEnv($this->env);
        Databases::cleanup();
    }

    /** @param array<string, string> $headers */
    private static function req(string $path, string $method = 'GET', array $headers = [], string $body = ''): Request
    {
        return new Request(self::ORIGIN . $path, $method, $headers, $body);
    }

    /** @param array<string, string> $fields */
    private static function form(string $path, array $fields): Request
    {
        return self::req($path, 'POST', ['content-type' => 'application/x-www-form-urlencoded'], (new SearchParams($fields))->toString());
    }

    private static function cookieOf(Response $response): string
    {
        return explode(';', $response->headers->get('set-cookie') ?? '')[0];
    }

    private static function b64url(string $bytes): string
    {
        return rtrim(strtr(base64_encode($bytes), '+/', '-_'), '=');
    }

    /** @return array<string, mixed> */
    private static function body(Response $response): array
    {
        return Json::decode($response->text(), true);
    }

    /**
     * Signs an app in with Sign in with Runlight, as the iPhone app does, by whoever `auth` (a cookie or a bearer) is.
     *
     * @param callable(Request): Response $handler
     * @param array<string, string> $auth
     * @return array{token: string, consent: string, scope: string}
     */
    private function signInApp(callable $handler, array $auth): array
    {
        $registered = $handler(self::req('/runlight/oauth/register', 'POST', ['content-type' => 'application/json'], Json::encode(['client_name' => 'Runlight for iPhone', 'redirect_uris' => [self::APP]])));
        $this->assertSame(201, $registered->status, "a native app's own scheme can be registered");
        $clientId = self::body($registered)['client_id'];
        $verifier = self::b64url(random_bytes(32));
        $params = (new SearchParams([
            'response_type' => 'code', 'client_id' => $clientId, 'redirect_uri' => self::APP, 'scope' => 'account', 'state' => 's',
            'code_challenge' => OAuth::s256($verifier), 'code_challenge_method' => 'S256',
        ]))->toString();
        $page = $handler(self::req("/runlight/oauth/authorize?$params", 'GET', $auth));
        $this->assertSame(200, $page->status);
        $consent = $page->text();
        $csrf = preg_match('/name="csrf" value="([^"]+)"/', $consent, $m) ? $m[1] : null;
        $allow = $handler(self::req('/runlight/oauth/authorize', 'POST', $auth + ['origin' => self::ORIGIN, 'content-type' => 'application/x-www-form-urlencoded'], "$params&decision=allow" . ($csrf !== null ? '&csrf=' . rawurlencode(html_entity_decode($csrf)) : '')));
        $back = $allow->headers->get('location') ?? '';
        $this->assertStringStartsWith(self::APP . '?', $back, "sent back to the app, not $back");
        $code = (string) (new Url($back))->searchParams()->get('code');
        $swapped = $handler(self::form('/runlight/oauth/token', ['grant_type' => 'authorization_code', 'code' => $code, 'client_id' => $clientId, 'redirect_uri' => self::APP, 'code_verifier' => $verifier]));
        $body = self::body($swapped);
        return ['token' => (string) ($body['access_token'] ?? ''), 'consent' => $consent, 'scope' => (string) ($body['scope'] ?? '')];
    }

    public function testAnAppSignedInWhereThereAreNoAccountsActsAsTheOwnerAndSignsItselfOut(): void
    {
        $rl = new Runlight(['store' => Stores::sqlite(':memory:'), 'managedSites' => true]);
        $routes = $rl->routes(['token' => 'secret']);
        $handler = static fn (Request $r): Response => $routes->handle($r);
        $site = $rl->addSite(['name' => 'Blog', 'hostnames' => ['blog.example']]);
        ['token' => $token, 'consent' => $consent, 'scope' => $scope] = $this->signInApp($handler, ['authorization' => 'Bearer secret']);
        $this->assertSame('account', $scope);
        $this->assertMatchesRegularExpression('/Runlight for iPhone<\/strong> wants to sign in to this Runlight as its owner/', $consent);
        $this->assertMatchesRegularExpression('/sends you back to <strong>sh\.runlight\.mac<\/strong>/', $consent, 'the page names the app it goes back to');

        $as = static fn (string $method, string $path, mixed $body = null): Response => $handler(self::req("/runlight$path", $method, ['authorization' => "Bearer $token", 'content-type' => 'application/json'], $body === null ? '' : Json::encode($body)));
        $this->assertSame(['scope' => 'account', 'site' => '', 'role' => 'owner'], self::body($as('GET', '/api/token')));
        $this->assertSame(200, $as('PATCH', "/api/sites/{$site['id']}", ['name' => 'The blog'])->status, 'it changes what the owner can');
        $this->assertSame(201, $as('POST', '/api/tokens', ['name' => 'A script', 'site' => ''])->status, 'including making tokens');
        $this->assertSame('The blog', $rl->site($site['id'])['name']);
        $listed = self::body($handler(self::req('/runlight/api/tokens', 'GET', ['authorization' => 'Bearer secret'])))['tokens'];
        $this->assertNotEmpty(array_filter($listed, static fn (array $t): bool => $t['scope'] === 'account' && $t['name'] === 'Runlight for iPhone (OAuth)'), 'it shows in Settings, MCP & API');

        $this->assertSame(200, $as('DELETE', '/api/token')->status);
        $this->assertSame(401, $as('GET', '/api/token')->status, 'signed out');
        $this->assertSame(401, $as('PATCH', "/api/sites/{$site['id']}", ['name' => 'Again'])->status);
    }

    public function testAnAppSignedInToAnAccountDoesWhatThatPersonCanAndGoesWhenTheirSessionsEnd(): void
    {
        $rl = new Runlight(['store' => Databases::fresh('sqlite'), 'managedSites' => true, 'secret' => str_repeat('k', 64)]);
        $routes = $rl->routes(['token' => 'app-token', 'accounts' => true]);
        $handler = static fn (Request $r): Response => $routes->handle($r);
        $alpha = $rl->addSite(['name' => 'Alpha', 'hostnames' => ['alpha.example']])['id'];
        $beta = $rl->addSite(['name' => 'Beta', 'hostnames' => ['beta.example']])['id'];
        $password = 'a long password';
        $json = static fn (array $auth, string $method, string $path, mixed $body = null): Response => $handler(self::req("/runlight$path", $method, $auth + ['content-type' => 'application/json'], $body === null ? '' : Json::encode($body)));
        $owner = ['cookie' => self::cookieOf($handler(self::form('/runlight/setup', ['code' => 'app-token', 'email' => 'owner@example.com', 'password' => $password, 'again' => $password])))];
        $join = static function (string $email, string $role, ?string $site = null) use ($json, $owner, $handler, $password): array {
            $link = new Url(self::body($json($owner, 'POST', '/api/people', ($site !== null ? ['site' => $site] : ['allSites' => true]) + ['email' => $email, 'role' => $role]))['link']);
            return ['cookie' => self::cookieOf($handler(self::form('/runlight/invite', ['code' => (string) $link->searchParams()->get('code'), 'password' => $password, 'again' => $password])))];
        };
        $viewer = $join('vi@example.com', 'viewer');
        $member = $join('mo@example.com', 'member');
        $kept = $join('al@example.com', 'member', $alpha);
        $bearer = static fn (string $token): array => ['authorization' => "Bearer $token"];

        $ownerApp = $bearer($this->signInApp($handler, $owner)['token']);
        $viewerApp = $bearer($this->signInApp($handler, $viewer)['token']);
        $memberApp = $bearer($this->signInApp($handler, $member)['token']);
        $keptApp = $bearer($this->signInApp($handler, $kept)['token']);

        $this->assertSame(['scope' => 'account', 'site' => '', 'role' => 'owner', 'email' => 'owner@example.com'], self::body($json($ownerApp, 'GET', '/api/token')));
        $this->assertSame(['scope' => 'account', 'site' => $alpha, 'role' => 'member', 'email' => 'al@example.com'], self::body($json($keptApp, 'GET', '/api/token')));

        // The owner's app does what the owner does, install-wide settings too.
        $this->assertSame(200, $json($ownerApp, 'GET', '/api/people')->status);
        $this->assertSame(200, $json($ownerApp, 'PATCH', "/api/sites/$beta", ['name' => 'Beta two'])->status);
        // A viewer's app reads every site and changes nothing.
        $this->assertSame(200, $json($viewerApp, 'GET', "/api/stats?site=$beta&period=today")->status);
        $this->assertSame(403, $json($viewerApp, 'PATCH', "/api/sites/$beta", ['name' => 'Nope'])->status);
        // A member's app changes sites but not the install-wide controls.
        $this->assertSame(201, $json($memberApp, 'POST', "/api/goals?site=$beta", ['name' => 'Signup', 'kind' => 'event', 'match' => 'Signup'])->status);
        $this->assertSame(403, $json($memberApp, 'GET', '/api/people')->status);
        // An account kept to one site keeps its app to that site.
        $this->assertSame(200, $json($keptApp, 'GET', "/api/stats?site=$alpha&period=today")->status);
        $this->assertSame(404, $json($keptApp, 'GET', "/api/stats?site=$beta&period=today")->status);

        // Made a viewer: the app stays signed in, and now only reads.
        $memberId = self::body($json($member, 'GET', '/api/account'))['account']['id'];
        $this->assertSame(200, $json($owner, 'PATCH', "/api/people/$memberId", ['role' => 'viewer'])->status);
        $this->assertSame(200, $json($memberApp, 'GET', '/api/token')->status);
        $this->assertSame(403, $json($memberApp, 'POST', "/api/goals?site=$beta", ['name' => 'Again', 'kind' => 'event', 'match' => 'x'])->status);

        // A new password ends every sign-in, the app's too, as it does every other browser's.
        $changed = $json($viewer, 'POST', '/api/account/password', ['current' => $password, 'next' => 'another long password']);
        $this->assertSame(200, $changed->status);
        $this->assertSame(401, $json($viewerApp, 'GET', '/api/token')->status);
        $this->assertSame(401, $json($viewerApp, 'GET', "/api/stats?site=$beta&period=today")->status);

        // Removed: gone.
        $this->assertSame(200, $json($owner, 'DELETE', "/api/people/$memberId")->status);
        $this->assertSame(401, $json($memberApp, 'GET', '/api/token')->status);
        // The owner's app is untouched by all of that.
        $this->assertSame(200, $json($ownerApp, 'GET', '/api/token')->status);

        // No pasted token can be an app's sign-in.
        $made = $json($owner, 'POST', '/api/tokens', ['name' => 'Sneaky', 'site' => '', 'scope' => 'account']);
        $this->assertSame('read', self::body($made)['token']['scope']);
    }

    public function testAManageTokenForEverySiteChangesAnySitesSettingsAndOnlyTheOwnerOrAnAdminMakesOne(): void
    {
        $rl = new Runlight(['store' => Databases::fresh('sqlite'), 'managedSites' => true, 'secret' => str_repeat('k', 64)]);
        $routes = $rl->routes(['token' => 'app-token', 'accounts' => true]);
        $handler = static fn (Request $r): Response => $routes->handle($r);
        $alpha = $rl->addSite(['name' => 'Alpha', 'hostnames' => ['alpha.example']])['id'];
        $beta = $rl->addSite(['name' => 'Beta', 'hostnames' => ['beta.example']])['id'];
        $password = 'a long password';
        $json = static fn (array $auth, string $method, string $path, mixed $body = null): Response => $handler(self::req("/runlight$path", $method, $auth + ['content-type' => 'application/json'], $body === null ? '' : Json::encode($body)));
        $owner = ['cookie' => self::cookieOf($handler(self::form('/runlight/setup', ['code' => 'app-token', 'email' => 'owner@example.com', 'password' => $password, 'again' => $password])))];
        $link = new Url(self::body($json($owner, 'POST', '/api/people', ['allSites' => true, 'email' => 'mo@example.com', 'role' => 'member']))['link']);
        $member = ['cookie' => self::cookieOf($handler(self::form('/runlight/invite', ['code' => (string) $link->searchParams()->get('code'), 'password' => $password, 'again' => $password])))];

        $refused = $json($member, 'POST', '/api/tokens', ['name' => 'Everything', 'site' => '', 'scope' => 'manage']);
        $this->assertSame(403, $refused->status);
        $this->assertSame('token_all_sites', self::body($refused)['code']);
        $this->assertSame(201, $json($member, 'POST', '/api/tokens', ['name' => 'One', 'site' => $alpha, 'scope' => 'manage'])->status, 'a member still makes one for a site');

        $made = self::body($json($owner, 'POST', '/api/tokens', ['name' => 'Everything', 'site' => '', 'scope' => 'manage']));
        $this->assertSame('manage', $made['token']['scope']);
        $this->assertSame('', $made['token']['site']);
        $every = ['authorization' => "Bearer {$made['secret']}"];
        $this->assertSame(['scope' => 'manage', 'site' => ''], self::body($json($every, 'GET', '/api/token')));
        $this->assertSame(200, $json($every, 'PATCH', "/api/sites/$alpha", ['name' => 'Alpha two'])->status);
        $this->assertSame(200, $json($every, 'PATCH', "/api/sites/$beta", ['name' => 'Beta two'])->status);
        $this->assertSame(201, $json($every, 'POST', "/api/goals?site=$beta", ['name' => 'Signup', 'kind' => 'event', 'match' => 'Signup'])->status);
        $this->assertSame(200, $json($every, 'GET', "/api/stats?site=$alpha&period=today")->status, 'it reads every site');
        $this->assertSame(404, $json($every, 'PATCH', '/api/sites/missing', ['name' => 'x'])->status);
        $this->assertSame(403, $json($every, 'PATCH', "/api/sites/$alpha", ['hostnames' => 'evil.example'])->status, 'never moves a site');
        $this->assertSame(403, $json($every, 'DELETE', "/api/sites/$alpha")->status, 'never deletes one');
        $this->assertSame(403, $json($every, 'POST', '/api/tokens', ['name' => 'More', 'site' => ''])->status, 'never makes tokens');
        $this->assertNotSame(200, $json($every, 'GET', '/api/people')->status, 'never sees people');
        $this->assertSame('Alpha two', $rl->site($alpha)['name']);
    }

    public function testInsideAHostAppWithNoAccountsOnlyTheOwnerCanSignAnAppInSinceItsSignInActsAsTheOwner(): void
    {
        // As in a CMS: the host's own check says who may read and who owns it.
        $rl = new Runlight(['store' => Stores::sqlite(':memory:'), 'managedSites' => true]);
        $routes = $rl->routes(['signIn' => '/login', 'authorize' => static fn (Request $r): bool|string => match ($r->headers->get('cookie')) {
            'owner' => true,
            'viewer' => 'read',
            default => false,
        }]);
        $handler = static fn (Request $r): Response => $routes->handle($r);
        $rl->addSite(['name' => 'Blog', 'hostnames' => ['blog.example']]);
        $registered = $handler(self::req('/runlight/oauth/register', 'POST', ['content-type' => 'application/json'], Json::encode(['client_name' => 'Runlight for iPhone', 'redirect_uris' => [self::APP]])));
        $clientId = self::body($registered)['client_id'];
        $params = (new SearchParams(['response_type' => 'code', 'client_id' => $clientId, 'redirect_uri' => self::APP, 'scope' => 'account', 'code_challenge' => str_repeat('a', 43), 'code_challenge_method' => 'S256']))->toString();

        $viewer = $handler(self::req("/runlight/oauth/authorize?$params", 'GET', ['cookie' => 'viewer']));
        $this->assertSame(403, $viewer->status, 'a viewer cannot hand an app the owner\'s rights');
        $forced = $handler(self::req('/runlight/oauth/authorize', 'POST', ['cookie' => 'viewer', 'origin' => self::ORIGIN, 'content-type' => 'application/x-www-form-urlencoded'], "$params&decision=allow"));
        $this->assertSame(403, $forced->status, 'nor by posting the consent form itself');
        $this->assertNull($forced->headers->get('location'));

        $owner = $handler(self::req("/runlight/oauth/authorize?$params", 'GET', ['cookie' => 'owner']));
        $this->assertSame(200, $owner->status);
        $page = $owner->text();
        $this->assertStringContainsString('wants to sign in to this Runlight as its owner', $page, 'the owner is told it acts as the owner');
        $this->assertStringNotContainsString('Changing your password', $page, 'and promised nothing about passwords, which the host keeps');
    }
}
