<?php

declare(strict_types=1);

namespace Drupal\runlight;

use Drupal\Component\Datetime\TimeInterface;
use Drupal\Core\Cache\CacheBackendInterface;
use Drupal\Core\Config\ConfigFactoryInterface;
use Drupal\Core\DestructableInterface;
use Drupal\Core\Language\LanguageManagerInterface;
use Drupal\Core\Mail\MailManagerInterface;
use Drupal\Core\Session\AccountInterface;
use Drupal\Core\State\StateInterface;
use Drupal\Core\StringTranslation\StringTranslationTrait;
use Drupal\Core\Url;
use GuzzleHttp\ClientInterface;
use Psr\Log\LoggerInterface;
use Runlight\Bridge\HttpFoundation;
use Runlight\Http\Request;
use Runlight\Log;
use Runlight\Routes;
use Runlight\Runlight;
use Runlight\Server\DbIp;
use Symfony\Component\HttpFoundation\Request as SymfonyRequest;
use Symfony\Component\HttpFoundation\RequestStack;

/**
 * Runlight running in this Drupal.
 *
 * Its dashboard and endpoints are at /runlight on this site, its numbers in
 * this site's database, the people who may administer Runlight are its
 * owners, those who may view it its readers, and Drupal's cron runs its
 * hourly upkeep.
 */
final class Local implements DestructableInterface {

  use StringTranslationTrait;

  /**
   * The state entry holding the secret Runlight signs with, made once.
   */
  public const SECRET = 'runlight.secret';

  /**
   * Where the dashboard's page starts the element its settings are read from.
   */
  private const PAGE_APP = '<div id="app" ';

  /**
   * The state entry holding the host the site was last visited at.
   */
  public const HOST = 'runlight.host';

  /**
   * The state entry holding when the upkeep last finished, or was first due.
   */
  public const CHECKED = 'runlight.checked';

  /**
   * What the token for changes in Runlight's dashboard is made for.
   */
  private const CSRF = 'runlight';

  /**
   * This site's id in Runlight, which counts this one site.
   */
  public const SITE = 'default';

  /**
   * Cloudflare's addresses, from cloudflare.com/ips-v4 and cloudflare.com/ips-v6.
   *
   * As of October 2026. Cloudflare rarely changes them. A site behind other
   * proxies sets them in reverse_proxy_addresses instead.
   */
  private const CLOUDFLARE = [
    '173.245.48.0/20',
    '103.21.244.0/22',
    '103.22.200.0/22',
    '103.31.4.0/22',
    '141.101.64.0/18',
    '108.162.192.0/18',
    '190.93.240.0/20',
    '188.114.96.0/20',
    '197.234.240.0/22',
    '198.41.128.0/17',
    '162.158.0.0/15',
    '104.16.0.0/13',
    '104.24.0.0/14',
    '172.64.0.0/13',
    '131.0.72.0/22',
    '2400:cb00::/32',
    '2606:4700::/32',
    '2803:f800::/32',
    '2405:b500::/32',
    '2405:8100::/32',
    '2a06:98c0::/29',
    '2c0f:f248::/32',
  ];

  /**
   * Runlight, once made in this request.
   */
  private ?Runlight $runlight = NULL;

  /**
   * Runlight's routes, once made in this request.
   */
  private ?Routes $routes = NULL;

  /**
   * The request last seen.
   */
  private ?SymfonyRequest $seen = NULL;

  public function __construct(
    private readonly ConfigFactoryInterface $configFactory,
    private readonly StateInterface $state,
    private readonly Setup $setup,
    private readonly Storage $storage,
    private readonly AccountInterface $currentUser,
    private readonly RequestStack $requestStack,
    private readonly ClientInterface $httpClient,
    private readonly LoggerInterface $logger,
    private readonly CacheBackendInterface $cacheBackend,
    private readonly TimeInterface $time,
    private readonly MailManagerInterface $mailManager,
    private readonly LanguageManagerInterface $languageManager,
  ) {}

  /**
   * Whether Runlight runs in this Drupal.
   *
   * @return bool
   *   Chosen in the settings, and possible on this server.
   */
  public function active(): bool {
    return $this->setup->mode() === 'local' && $this->missing() === '';
  }

  /**
   * What stops Runlight running in this Drupal.
   *
   * @return string
   *   A sentence for the settings page, or an empty string when nothing does.
   */
  public function missing(): string {
    // Composer brings the library with the module; a copy put in place by
    // hand has none.
    if (!class_exists(Runlight::class)) {
      return (string) $this->t('Running Runlight in this Drupal needs the Runlight library, which Composer installs with the module. Install the module with <code>composer require drupal/runlight</code>.');
    }
    foreach (['pdo', 'mbstring', 'openssl'] as $extension) {
      if (!extension_loaded($extension)) {
        return (string) $this->t('Running Runlight in this Drupal needs PHP’s @extension extension, which this server does not have.', ['@extension' => $extension]);
      }
    }
    if ($this->storage->kind() === '' && $this->storage->clash()) {
      return (string) $this->t('Drupal’s database already has tables starting @prefix that are not this site’s Runlight’s, so Runlight leaves them alone. Running it in this Drupal then needs a private files folder, set with <code>@setting</code> in settings.php, and PHP’s pdo_sqlite extension for a SQLite file there.', [
        '@prefix' => $this->storage->prefix(),
        '@setting' => "\$settings['file_private_path']",
      ]);
    }
    if ($this->storage->kind() === '') {
      return (string) $this->t('Running Runlight in this Drupal needs Drupal’s database on Postgres, MySQL 8.0.20, or MariaDB 11.4 or later, or else a private files folder, set with <code>@setting</code> in settings.php, and PHP’s pdo_sqlite extension for a SQLite file there.', ['@setting' => "\$settings['file_private_path']"]);
    }
    return '';
  }

  /**
   * The request being served.
   *
   * Once the answer is out, Drupal has taken it off the stack, and a page
   * from the page cache never put it there, so the one last seen stands in.
   *
   * @param \Symfony\Component\HttpFoundation\Request|null $seen
   *   A request the caller has, which then stands in.
   *
   * @return \Symfony\Component\HttpFoundation\Request|null
   *   The request, if there is one.
   */
  public function request(?SymfonyRequest $seen = NULL): ?SymfonyRequest {
    $this->seen = $seen ?? $this->requestStack->getCurrentRequest() ?? $this->seen;
    return $this->seen;
  }

  /**
   * The request as Runlight reads it.
   *
   * The URL is the one the browser asked for, escapes and all, and the
   * visitor's address is the one visitorAddress() works out, since Runlight
   * believes no header itself here. A hosting platform's location headers,
   * such as Cloudflare's cf-ipcountry, are believed only when the connection
   * is from one of Cloudflare's own addresses, or from a reverse proxy Drupal
   * is set to trust.
   *
   * @param \Symfony\Component\HttpFoundation\Request $request
   *   The request Drupal is serving.
   * @param string|null $path
   *   The path Runlight is to read, when it is not the request's own: the one
   *   without the language prefix the request came with.
   *
   * @return \Runlight\Http\Request
   *   Runlight's request.
   *
   * @throws \Runlight\Http\BodyTooLarge
   *   When the body is past Runlight's limit.
   */
  public static function visitorRequest(SymfonyRequest $request, ?string $path = NULL): Request {
    $read = HttpFoundation::request($request);
    $url = $read->url;
    if ($path !== NULL && $path !== $request->getPathInfo()) {
      $query = strstr($request->getRequestUri(), '?');
      $url = $request->getSchemeAndHttpHost() . $request->getBasePath() . $path . ($query === FALSE ? '' : $query);
    }
    $remote = (string) $request->server->get('REMOTE_ADDR', '');
    $platform = self::fromCloudflare($remote) || self::fromCloudflare((string) $request->getClientIp()) || $request->isFromTrustedProxy();
    return (new Request($url, $read->method, $read->headers, $read->text(), self::visitorAddress($request)))->with(platformHeaders: $platform);
  }

  /**
   * The visitor's address for a request.
   *
   * It is the one Drupal works out, which follows its reverse_proxy settings.
   * When that is one of Cloudflare's own addresses, the request came through
   * Cloudflare, which names the visitor in CF-Connecting-IP, so that is the
   * visitor's. The header counts for nothing from any other address, so a
   * visitor cannot write one of their own.
   *
   * @param \Symfony\Component\HttpFoundation\Request $request
   *   The request Drupal is serving.
   *
   * @return string
   *   The address, or an empty string when there is none to tell.
   */
  public static function visitorAddress(SymfonyRequest $request): string {
    $address = (string) $request->getClientIp();
    if ($address === '' || !self::fromCloudflare($address)) {
      return $address;
    }
    $visitor = trim((string) $request->headers->get('CF-Connecting-IP', ''));
    return filter_var($visitor, FILTER_VALIDATE_IP) !== FALSE ? $visitor : $address;
  }

  /**
   * Whether a proxy Drupal has not been told about sits in front of the site.
   *
   * The connection is from this machine or a private network and carries
   * X-Forwarded-For, yet reverse_proxy_addresses does not name it. Every
   * visitor then counts as coming from the proxy's address, so they share one
   * rate limit and are told apart only by their browsers.
   *
   * @param \Symfony\Component\HttpFoundation\Request $request
   *   The request Drupal is serving.
   *
   * @return bool
   *   TRUE when visitors' addresses are hidden behind such a proxy.
   */
  public static function proxyUnnamed(SymfonyRequest $request): bool {
    $remote = (string) $request->server->get('REMOTE_ADDR', '');
    if ($remote === '' || $request->isFromTrustedProxy() || (string) $request->headers->get('X-Forwarded-For', '') === '') {
      return FALSE;
    }
    if (filter_var($remote, FILTER_VALIDATE_IP) === FALSE) {
      return FALSE;
    }
    // 100.64.0.0/10, the shared range some hosts' own proxies use, counts too.
    return filter_var($remote, FILTER_VALIDATE_IP, FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE) === FALSE
      || (preg_match('/^100\.(\d+)\./', $remote, $shared) && (int) $shared[1] >= 64 && (int) $shared[1] <= 127);
  }

  /**
   * Whether an address is one of Cloudflare's.
   *
   * @param string $address
   *   The address the connection came from.
   *
   * @return bool
   *   TRUE when it is in one of Cloudflare's ranges.
   */
  public static function fromCloudflare(string $address): bool {
    // An IPv4 address written as IPv6, as some servers give it, is the IPv4
    // address.
    if (preg_match('/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/iD', $address, $mapped)) {
      $address = $mapped[1];
    }
    $bytes = @inet_pton($address);
    if ($bytes === FALSE) {
      return FALSE;
    }
    foreach (self::CLOUDFLARE as $range) {
      [$base, $bits] = explode('/', $range);
      $network = inet_pton($base);
      if ($network === FALSE || strlen($network) !== strlen($bytes)) {
        continue;
      }
      $bits = (int) $bits;
      $whole = intdiv($bits, 8);
      if (substr($bytes, 0, $whole) !== substr($network, 0, $whole)) {
        continue;
      }
      $rest = $bits % 8;
      if ($rest === 0 || ((ord($bytes[$whole]) ^ ord($network[$whole])) & (0xff << (8 - $rest)) & 0xff) === 0) {
        return TRUE;
      }
    }
    return FALSE;
  }

  /**
   * Tells the dashboard's page which language Drupal is showing.
   *
   * The dashboard then starts in it, or in English when it does not have it,
   * where on its own it would start in the browser's. A language picked in
   * the dashboard's footer still holds. Any other page is left as it is.
   *
   * @param string $page
   *   A page of Runlight's.
   * @param string $langcode
   *   Drupal's code for the language, such as "fr" or "pt-br".
   *
   * @return string
   *   The page, with the language named where the dashboard reads it.
   */
  public static function inLanguage(string $page, string $langcode): string {
    $at = strpos($page, self::PAGE_APP);
    if ($at === FALSE || !preg_match('/^[A-Za-z0-9_-]{1,32}$/D', $langcode)) {
      return $page;
    }
    return substr_replace($page, self::PAGE_APP . 'data-lang="' . $langcode . '" ', $at, strlen(self::PAGE_APP));
  }

  /**
   * The path Runlight answers under, after the folder Drupal lives in, if any.
   */
  public function base(): string {
    return rtrim((string) $this->request()?->getBasePath(), '/') . '/runlight';
  }

  /**
   * Runlight's full address on this site.
   */
  public function address(): string {
    $request = $this->request();
    return ($request !== NULL ? $request->getSchemeAndHttpHost() : '') . $this->base();
  }

  /**
   * The dashboard with its settings open, in the language this page is in.
   */
  public function settingsUrl(): Url {
    $lang = $this->languageManager->getCurrentLanguage()->getId();
    return Url::fromUri($this->address() . '/', ['query' => ['open' => 'settings:general', 'lang' => $lang]]);
  }

  /**
   * This site's domains, as Runlight counts them.
   *
   * Drupal knows its domain only from requests, so the last one someone who
   * may administer Runlight came to is kept for cron, which runs with none.
   * A visitor's request never sets it, since a visitor can send any Host. An
   * address such as 127.0.0.1 is no domain, so then any host counts.
   *
   * @return list<string>
   *   The domain, or none.
   */
  private function hostnames(): array {
    $request = $this->request();
    $host = PHP_SAPI === 'cli' || $request === NULL ? '' : strtolower($request->getHost());
    if ($host !== '' && !filter_var(trim($host, '[]'), FILTER_VALIDATE_IP) && $this->currentUser->hasPermission('administer runlight') && $host !== $this->state->get(self::HOST)) {
      $this->state->set(self::HOST, $host);
    }
    if ($host === '') {
      $host = (string) $this->state->get(self::HOST, '');
    }
    return $host === '' || filter_var(trim($host, '[]'), FILTER_VALIDATE_IP) ? [] : [$host];
  }

  /**
   * Drupal's default timezone, when Runlight knows it.
   */
  private function timezone(): string {
    $zone = (string) $this->configFactory->get('system.date')->get('timezone.default');
    return in_array($zone, \DateTimeZone::listIdentifiers(), TRUE) ? $zone : 'UTC';
  }

  /**
   * The secret Runlight signs sessions and tickets with, made the first time.
   */
  private function secret(): string {
    $secret = (string) $this->state->get(self::SECRET, '');
    if ($secret === '') {
      $secret = bin2hex(random_bytes(32));
      $this->state->set(self::SECRET, $secret);
    }
    return $secret;
  }

  /**
   * Whether visitors' countries are looked up.
   */
  private function locations(): bool {
    return (bool) $this->configFactory->get('runlight.settings')->get('locations');
  }

  /**
   * DB-IP's free country data, kept in Runlight's folder.
   */
  private function dbIp(): DbIp {
    return new DbIp(
      $this->storage->geoFolder(),
      'country',
      [new Fetcher($this->httpClient, $this->logger), 'download'],
      // That a release is ready is news; anything else is a download refused
      // or one that could not be checked, which an admin should see.
      fn (string $line) => str_ends_with($line, 'is ready.') ? $this->logger->info('@line', ['@line' => $line]) : $this->logger->warning('@line', ['@line' => $line]),
      NULL,
      // DB-IP's page of checksums is read through Drupal's HTTP client too.
      new Fetcher($this->httpClient, $this->logger),
    );
  }

  /**
   * Runlight's shared values, in Drupal's cache.
   */
  public function cache(): Cache {
    return new Cache($this->cacheBackend, $this->time);
  }

  /**
   * Runlight, made on first use in a request.
   */
  public function runlight(): Runlight {
    if ($this->runlight !== NULL) {
      return $this->runlight;
    }
    // Runlight's notes, such as a report it could not send, go to Drupal's log.
    Log::to(fn (string $line) => $this->logger->warning('@line', ['@line' => $line]));
    $name = trim(strip_tags((string) $this->configFactory->get('system.site')->get('name')));
    $hostnames = $this->hostnames();
    $options = [
      'store' => $this->storage->store(),
      'site' => [
        'id' => self::SITE,
        'name' => $name !== '' ? $name : ($hostnames[0] ?? 'My site'),
        'hostnames' => $hostnames,
        'timezone' => $this->timezone(),
      ],
      'secret' => $this->secret(),
      // The visitor's address comes with each request, as Drupal works it out
      // from its reverse_proxy settings, so no header is believed here.
      'trustProxy' => FALSE,
      'fetcher' => new Fetcher($this->httpClient, $this->logger),
      // Rate counts and the site's icon go in Drupal's cache, never in files.
      'cache' => $this->cache(),
      'linkPath' => rtrim((string) $this->request()?->getBasePath(), '/') . '/go',
    ];
    if ($this->locations()) {
      $lookup = $this->dbIp()->lookup();
      if ($lookup !== NULL) {
        $options['geo'] = $lookup;
      }
    }
    // With a mailer such as SMTP set up, reports go through Drupal, until the
    // dashboard names another service.
    $mailer = Mailer::option($this->configFactory, $this->mailManager, $this->languageManager->getDefaultLanguage()->getId());
    if ($mailer !== NULL) {
      $options['mail'] = $mailer;
    }
    return $this->runlight = new Runlight($options);
  }

  /**
   * Runlight's routes, signed in through Drupal.
   */
  public function routes(): Routes {
    if ($this->routes !== NULL) {
      return $this->routes;
    }
    $request = $this->request();
    return $this->routes = $this->runlight()->routes([
      'basePath' => $this->base(),
      'token' => NULL,
      // Given here, so Runlight never reads them from the environment: Drupal's
      // cron runs the upkeep, and no other site reports AI agents to this one.
      'cronSecret' => '',
      'observeKey' => '',
      'authorize' => fn (Request $request): bool|string => $this->access($request),
      // Only for someone signed in: a token needs a session, and a visitor
      // gets no cookie from Runlight. Drupal's token service is asked for
      // when it is needed, so this service is built as it was before an
      // update, whether or not the container has been rebuilt since.
      'csrf' => fn (): string => $this->currentUser->isAuthenticated() ? \Drupal::csrfToken()->get(self::CSRF) : '',
      'signIn' => $this->base() . '/login',
      'origin' => $request !== NULL ? $request->getSchemeAndHttpHost() : NULL,
      'geoCredit' => $this->locations(),
      'cms' => 'Drupal',
    ]);
  }

  /**
   * What the signed-in user may do in Runlight.
   *
   * @param \Runlight\Http\Request $request
   *   The request, whose changes must come from this site's own pages, with
   *   the token Runlight's dashboard was given.
   *
   * @return bool|string
   *   TRUE for an owner, "read" for a reader, FALSE for neither.
   */
  public function access(Request $request): bool|string {
    if (!self::sameSite($request) || !$this->tokened($request)) {
      return FALSE;
    }
    if ($this->currentUser->hasPermission('administer runlight')) {
      return TRUE;
    }
    return $this->currentUser->hasPermission('view runlight') ? 'read' : FALSE;
  }

  /**
   * Whether a request reads, or else carries this site's token for Runlight.
   *
   * The dashboard sends the one it was given in an x-runlight-csrf header
   * with every change, and the OAuth consent form in its csrf field.
   *
   * @param \Runlight\Http\Request $request
   *   The request.
   */
  private function tokened(Request $request): bool {
    if (in_array($request->method, ['GET', 'HEAD', 'OPTIONS'], TRUE)) {
      return TRUE;
    }
    if (!$this->currentUser->isAuthenticated()) {
      return FALSE;
    }
    $token = (string) $request->headers->get('x-runlight-csrf');
    if ($token === '' && str_starts_with(strtolower((string) $request->headers->get('content-type')), 'application/x-www-form-urlencoded')) {
      parse_str($request->text(), $form);
      $token = is_string($form['csrf'] ?? NULL) ? $form['csrf'] : '';
    }
    return $token !== '' && \Drupal::csrfToken()->validate($token, self::CSRF);
  }

  /**
   * Whether a change comes from a page on the site it is sent to.
   *
   * Drupal's session cookie goes along with a request from any site, so a
   * change is taken only from this site's own pages, as the browser says
   * where a request comes from, and one that does not say is refused. Reading
   * is safe from anywhere.
   *
   * @param \Runlight\Http\Request $request
   *   The request.
   */
  public static function sameSite(Request $request): bool {
    if (in_array($request->method, ['GET', 'HEAD', 'OPTIONS'], TRUE)) {
      return TRUE;
    }
    $fetch = strtolower((string) $request->headers->get('sec-fetch-site'));
    if ($fetch !== '') {
      return $fetch === 'same-origin' || $fetch === 'none';
    }
    $origin = (string) $request->headers->get('origin');
    if ($origin === '') {
      return FALSE;
    }
    return strtolower((string) parse_url($origin, PHP_URL_HOST)) === strtolower((string) parse_url($request->url, PHP_URL_HOST));
  }

  /**
   * Runs the upkeep: salts, reports, retention, totals, and location data.
   *
   * A failure is logged rather than thrown, so the rest of cron still runs.
   */
  public function check(): void {
    if (!$this->active()) {
      return;
    }
    try {
      if ($this->locations()) {
        $this->dbIp()->refresh((int) floor(microtime(TRUE) * 1000));
      }
      $this->runlight()->check();
      $this->cache()->sweep();
      $this->state->set(self::CHECKED, $this->time->getCurrentTime());
    }
    catch (\Throwable $e) {
      $this->logger->error('Runlight’s hourly check failed: @message', ['@message' => $e->getMessage()]);
    }
  }

  /**
   * Whether the upkeep has not finished for over a day.
   *
   * @return bool
   *   TRUE when cron is not running, or the check keeps failing.
   */
  public function overdue(): bool {
    $checked = $this->state->get(self::CHECKED);
    return is_int($checked) && $this->time->getCurrentTime() - $checked > 25 * 3600 && $this->active();
  }

  /**
   * Starts running Runlight here, once the admin has chosen it.
   *
   * The store is opened, which keeps the choice and makes the tables, so the
   * first visits never race to make them, and the upkeep is due from now.
   */
  public function start(): void {
    if (!is_int($this->state->get(self::CHECKED))) {
      $this->state->set(self::CHECKED, $this->time->getCurrentTime());
    }
    if ($this->missing() === '') {
      $this->storage->store();
    }
  }

  /**
   * Records a page served to an AI agent, once the page has been sent.
   *
   * @param string $url
   *   The page's address.
   * @param string $agent
   *   The agent's user agent.
   * @param string $ip
   *   The agent's address, as Drupal works it out, checked against the list
   *   its company publishes and then dropped.
   */
  public function observe(string $url, string $agent, string $ip = ''): void {
    $this->runlight()->observe(new Request($url, 'GET', ['user-agent' => $agent]), NULL, ['ip' => $ip]);
  }

  /**
   * Finishes what Runlight left for after the answer.
   *
   * Such as a retention change's deletions, at the end of a request that made
   * it.
   */
  public function destruct(): void {
    $this->runlight?->idle();
  }

}
