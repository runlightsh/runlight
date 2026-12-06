<?php
/**
 * Runlight running in this WordPress: its dashboard and endpoints at
 * /runlight on this site, its numbers in this site's database, the people
 * who can manage options as its owners, and WordPress's cron for its hourly
 * upkeep.
 *
 * @package Runlight
 */

namespace Runlight\WordPress;

use Runlight\Http\Request;
use Runlight\Routes;
use Runlight\Runlight;

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

final class Local {
	/** The hourly upkeep: salts, reports, retention, daily totals, and location data. */
	public const CRON = 'runlight_check';

	/** The option holding the secret Runlight signs with, made once. */
	public const SECRET = 'runlight_secret';

	/** The option holding when the upkeep last finished, or was first due. */
	public const CHECKED = 'runlight_checked';

	/** The action the nonce for changes in Runlight's dashboard is made for. */
	private const NONCE = 'runlight_api';

	private static ?Runlight $runlight = null;
	private static ?Routes $routes     = null;

	public static function boot(): void {
		add_action( 'init', array( self::class, 'serve' ), 1 );
		add_action( self::CRON, array( self::class, 'check' ) );
		add_action( 'init', array( self::class, 'schedule' ) );
	}

	/** Whether Runlight runs in this WordPress: chosen in the settings, and possible on this server. */
	public static function active(): bool {
		return 'local' === Settings::get()['mode'] && Library::available();
	}

	/**
	 * Whether the site's addresses go through index.php, as with plain
	 * permalinks: then no rewrite sends /runlight to WordPress on Apache or
	 * LiteSpeed, but /index.php/runlight reaches it on every server.
	 */
	public static function plain_permalinks(): bool {
		return '' === (string) get_option( 'permalink_structure' );
	}

	/** The site's own path and, with plain permalinks, index.php after it, which Runlight's paths start with. */
	private static function home_path(): string {
		return rtrim( (string) wp_parse_url( home_url( '/' ), PHP_URL_PATH ), '/' ) . ( self::plain_permalinks() ? '/index.php' : '' );
	}

	/** The path Runlight answers under, after the folder WordPress lives in, if any. */
	public static function base(): string {
		return self::home_path() . '/runlight';
	}

	/** Runlight's full address on this site. */
	public static function address(): string {
		return home_url( ( self::plain_permalinks() ? '/index.php' : '' ) . '/runlight' );
	}

	/**
	 * The transient holding the address whose script last loaded from this
	 * site, so the check runs once a day while it works, or that address after
	 * "unknown " when the site could not reach itself, so a request that hangs
	 * slows the admin down once an hour at most. A failure is never kept, so
	 * the warning goes as soon as the server is fixed.
	 */
	public const REACHABLE = 'runlight_reachable';

	/**
	 * Whether the web server hands Runlight's addresses to WordPress, found by
	 * asking this site for the script. Some nginx setups, WordPress's own
	 * example among them, serve every address ending in .js or .css from disk,
	 * so the script and the dashboard's files answer 404 and nothing is
	 * counted. True when JavaScript comes back, false when anything else
	 * does, and null when the site cannot reach itself, which says nothing
	 * either way (WordPress's own loopback test in Site Health covers that).
	 */
	public static function reachable(): ?bool {
		$address = self::address();
		$known   = get_transient( self::REACHABLE );
		if ( $known === $address ) {
			return true;
		}
		if ( 'unknown ' . $address === $known ) {
			return null;
		}
		$response = wp_remote_get(
			$address . '/s.js',
			array(
				'timeout'             => 5,
				'limit_response_size' => 65536,
				// As WordPress's own loopback requests do, so a site on a certificate of its own can check itself.
				'sslverify'           => apply_filters( 'https_local_ssl_verify', false ),
			)
		);
		if ( is_wp_error( $response ) ) {
			set_transient( self::REACHABLE, 'unknown ' . $address, HOUR_IN_SECONDS );
			return null;
		}
		$type = strtolower( (string) wp_remote_retrieve_header( $response, 'content-type' ) );
		if ( 200 !== (int) wp_remote_retrieve_response_code( $response ) || ! str_contains( $type, 'javascript' ) ) {
			return false;
		}
		set_transient( self::REACHABLE, $address, DAY_IN_SECONDS );
		return true;
	}

	/**
	 * The nginx rule that hands every address under Runlight's path to
	 * WordPress. Its ^~ wins over the regular expressions that serve .js and
	 * .css from disk, and a file that really is there is still served as one.
	 */
	public static function nginx_rule(): string {
		$index = rtrim( (string) wp_parse_url( home_url( '/' ), PHP_URL_PATH ), '/' ) . '/index.php';
		return 'location ^~ ' . self::base() . "/ {\n    try_files \$uri " . $index . "?\$args;\n}";
	}

	/** This site's id in Runlight, which counts this one site; a site in a network has a file of its own. */
	private static function site(): string {
		return 'default';
	}

	/** This site's domain, as Runlight counts it; an address such as 127.0.0.1 is no domain, so then any host counts. */
	private static function hostnames(): array {
		$host = strtolower( (string) wp_parse_url( home_url(), PHP_URL_HOST ) );
		return '' === $host || filter_var( $host, FILTER_VALIDATE_IP ) ? array() : array( $host );
	}

	/** WordPress's timezone as a name Runlight knows: a city, or for a plain offset of whole hours, Etc/GMT. */
	private static function timezone(): string {
		$zone = wp_timezone_string();
		if ( preg_match( '/^([+-])(\d{2}):00$/D', $zone, $offset ) ) {
			$hours = (int) $offset[2];
			// Etc/GMT names count the other way: UTC+2 is Etc/GMT-2.
			return 0 === $hours ? 'UTC' : 'Etc/GMT' . ( '+' === $offset[1] ? '-' : '+' ) . $hours;
		}
		return str_contains( $zone, '/' ) || 'UTC' === $zone ? $zone : 'UTC';
	}

	/** The secret Runlight signs sessions and tickets with, made the first time. */
	private static function secret(): string {
		$secret = (string) get_option( self::SECRET, '' );
		if ( '' === $secret ) {
			$made = bin2hex( random_bytes( 32 ) );
			// add_option writes only if no other request has, so a request that loses reads the winner's secret.
			if ( add_option( self::SECRET, $made, '', false ) ) {
				return $made;
			}
			wp_cache_delete( self::SECRET, 'options' );
			wp_cache_delete( 'notoptions', 'options' );
			wp_cache_delete( 'alloptions', 'options' );
			$secret = (string) get_option( self::SECRET, '' );
			if ( '' === $secret ) {
				throw new \RuntimeException( 'Runlight could not make or read its secret.' );
			}
		}
		return $secret;
	}

	/** The package, and the plugin's classes that build on it, loaded once. */
	private static function load(): void {
		Library::load();
		require_once __DIR__ . '/Fetcher.php';
		require_once __DIR__ . '/WpdbDb.php';
		require_once __DIR__ . '/Sqlite3Db.php';
		require_once __DIR__ . '/Cache.php';
		require_once __DIR__ . '/Locations.php';
		require_once __DIR__ . '/Mailer.php';
		require_once __DIR__ . '/Visitor.php';
	}

	/**
	 * DB-IP's free country data, kept beside a SQLite file, or in the same
	 * uploads folder, downloaded and kept through WordPress.
	 */
	private static function locations(): \Runlight\Server\DbIp {
		self::load();
		Storage::protect();
		return new \Runlight\Server\DbIp(
			Storage::folder() . '/geo',
			'country',
			array( Fetcher::class, 'download' ),
			null,
			new Locations(),
			// DB-IP's page of checksums is read through WordPress's HTTP API too.
			new Fetcher()
		);
	}

	/** Runlight, made on first use in a request. */
	public static function runlight(): Runlight {
		if ( null !== self::$runlight ) {
			return self::$runlight;
		}
		self::load();
		$name    = wp_strip_all_tags( get_bloginfo( 'name' ) );
		$options = array(
			'store'        => Storage::store(),
			'site'         => array(
				'id'        => self::site(),
				'name'      => '' !== $name ? $name : (string) wp_parse_url( home_url(), PHP_URL_HOST ),
				'hostnames' => self::hostnames(),
				'timezone'  => self::timezone(),
			),
			'secret'       => self::secret(),
			// The plugin works out the visitor's address itself (Visitor) and hands it over with each request, so no header is believed here.
			'trustProxy'   => false,
			'fetcher'      => new Fetcher(),
			// Rate counts and the site's icon go in WordPress's cache, never in files of Runlight's own.
			'cache'        => new Cache(),
			// No SMTP, whose client opens connections of its own: WordPress's mailer and the mail services cover it.
			'mailServices' => array_values( array_diff( array_column( \Runlight\Mail\Transports::SERVICES, 'id' ), array( 'smtp' ) ) ),
			'linkPath'     => self::runlight_link_path(),
		);
		if ( Settings::get()['locations'] ) {
			$lookup = self::locations()->lookup();
			if ( null !== $lookup ) {
				$options['geo'] = $lookup;
			}
		}
		// With an SMTP or mail plugin set up, reports go through WordPress, until the dashboard names another service.
		$mailer = Mailer::option();
		if ( null !== $mailer ) {
			$options['mail'] = $mailer;
		}
		self::$runlight = new Runlight( $options );
		return self::$runlight;
	}

	/** Runlight's routes, signed in through WordPress: those who can manage options own it. */
	private static function routes(): Routes {
		if ( null !== self::$routes ) {
			return self::$routes;
		}
		self::$routes = self::runlight()->routes(
			array(
				'basePath'   => self::base(),
				'token'      => null,
				// Given here, so Runlight never reads them from the environment: WordPress's cron runs the upkeep, and no
				// other site reports AI agents to this one.
				'cronSecret' => '',
				'observeKey' => '',
				// Only an admin, and a change only with this site's nonce, from this site's own pages.
				'authorize'  => static fn ( Request $request ): bool => current_user_can( 'manage_options' ) && self::nonced( $request ) && self::same_site( $request ),
				'csrf'       => static fn (): string => wp_create_nonce( self::NONCE ),
				'signIn'     => self::base() . '/login',
				'origin'     => home_url(),
				'geoCredit'  => Settings::get()['locations'],
				'cms'        => 'WordPress',
			)
		);
		return self::$routes;
	}

	/**
	 * Only the server fields Runlight uses, unslashed and sanitized before
	 * they enter the library. URLs keep percent escapes; text does not carry
	 * markup, and addresses, methods, hosts, and lengths are validated.
	 *
	 * @return array<string,string>
	 */
	private static function server(): array {
		$server = array();
		foreach ( array(
			'REQUEST_METHOD', 'HTTPS', 'HTTP_HOST', 'SERVER_NAME', 'REMOTE_ADDR',
			'CONTENT_TYPE', 'CONTENT_LENGTH', 'REDIRECT_HTTP_AUTHORIZATION',
			'HTTP_AUTHORIZATION', 'HTTP_COOKIE', 'HTTP_USER_AGENT', 'HTTP_ACCEPT_LANGUAGE',
			'HTTP_IF_NONE_MATCH', 'HTTP_SEC_CH_UA', 'HTTP_SEC_CH_UA_MOBILE', 'HTTP_SEC_CH_UA_PLATFORM',
			'HTTP_X_FORWARDED_FOR', 'HTTP_X_FORWARDED_PROTO', 'HTTP_CF_CONNECTING_IP', 'HTTP_CF_IPCOUNTRY',
			'HTTP_CF_REGION_CODE', 'HTTP_X_RUNLIGHT_SHARE', 'HTTP_X_RUNLIGHT_EMBED', 'HTTP_X_RUNLIGHT_CSRF',
			'HTTP_SEC_FETCH_SITE', 'HTTP_SEC_FETCH_MODE',
		) as $key ) {
			if ( isset( $_SERVER[ $key ] ) && is_string( $_SERVER[ $key ] ) ) {
				$server[ $key ] = sanitize_text_field( wp_unslash( $_SERVER[ $key ] ) );
			}
		}
		foreach ( array( 'REQUEST_URI', 'HTTP_ORIGIN', 'HTTP_REFERER' ) as $key ) {
			if ( isset( $_SERVER[ $key ] ) && is_string( $_SERVER[ $key ] ) ) {
				$server[ $key ] = esc_url_raw( wp_unslash( $_SERVER[ $key ] ), array( 'http', 'https' ) );
			}
		}
		// Cloudflare encodes city names, so sanitize the text without losing spaces or accented letters.
		if ( isset( $_SERVER['HTTP_CF_IPCITY'] ) && is_string( $_SERVER['HTTP_CF_IPCITY'] ) ) {
			$server['HTTP_CF_IPCITY'] = rawurlencode( sanitize_text_field( rawurldecode( wp_strip_all_tags( wp_unslash( $_SERVER['HTTP_CF_IPCITY'] ) ) ) ) );
		}
		$uri                   = $server['REQUEST_URI'] ?? '/';
		$server['REQUEST_URI'] = str_starts_with( $uri, '/' ) && ! str_starts_with( $uri, '//' ) ? $uri : '/';
		foreach ( array( 'HTTP_HOST', 'SERVER_NAME' ) as $key ) {
			if ( isset( $server[ $key ] ) && ! preg_match( '/^(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::[0-9]{1,5})?$/iD', $server[ $key ] ) ) {
				unset( $server[ $key ] );
			}
		}
		if ( ! preg_match( '/^[A-Z]+$/D', $server['REQUEST_METHOD'] ?? '' ) ) {
			$server['REQUEST_METHOD'] = 'GET';
		}
		if ( isset( $server['CONTENT_LENGTH'] ) && ! ctype_digit( $server['CONTENT_LENGTH'] ) ) {
			unset( $server['CONTENT_LENGTH'] );
		}
		if ( ! filter_var( $server['REMOTE_ADDR'] ?? '', FILTER_VALIDATE_IP ) ) {
			$server['REMOTE_ADDR'] = '';
		}
		return $server;
	}

	/**
	 * The sanitized request, with its body read up to the library's limit.
	 *
	 * @throws \Runlight\Http\BodyTooLarge When the body is past its limit.
	 */
	public static function request(): Request {
		Library::load();
		return Request::fromServer( self::server() );
	}

	/** The path of the request being served, without its query. */
	private static function path(): string {
		return (string) wp_parse_url( self::server()['REQUEST_URI'], PHP_URL_PATH );
	}

	/**
	 * Answers requests for Runlight: the dashboard and its API under
	 * /runlight, and short links under /go, which WordPress answers itself
	 * when no link has the name. Everything else is WordPress's.
	 */
	public static function serve(): void {
		if ( ! self::active() ) {
			return;
		}
		$path = self::path();
		$base = self::base();
		$link = str_starts_with( $path, self::runlight_link_path() . '/' );
		if ( $path !== $base && ! str_starts_with( $path, $base . '/' ) && ! $link ) {
			return;
		}
		// A short link's page is left to page caches until Runlight knows the link, since another plugin may answer there.
		if ( ! $link ) {
			self::uncached();
		}
		if ( $base . '/login' === $path ) {
			self::sign_in();
		}
		try {
			$request = self::request();
		} catch ( \Runlight\Http\BodyTooLarge $too_large ) {
			Request::tooLarge()->emit( true );
			exit;
		}
		self::load();
		$server  = self::server();
		$context = array( 'ip' => Visitor::address( $server ) );
		// Cloudflare's location headers are believed only for a connection from Cloudflare, as its CF-Connecting-IP is.
		if ( Visitor::from_cloudflare( $server ) ) {
			$request = $request->with( platformHeaders: true );
		}
		try {
			if ( $link ) {
				$response = ( self::runlight()->linkHandler() )( $request, $context );
				// No link by that name: the page is WordPress's to answer.
				if ( 404 === $response->status ) {
					return;
				}
				self::uncached();
			} else {
				$response = self::routes()->handle( $request, $context );
			}
		} catch ( \Throwable $error ) {
			\Runlight\Log::write( 'Runlight: ' . $error->getMessage() );
			// A short link Runlight could not look up is left to WordPress, which may have a page there.
			if ( $link ) {
				return;
			}
			$response = new \Runlight\Http\Response( '{"error":"Internal error","code":"internal"}', 500, array( 'content-type' => 'application/json; charset=utf-8', 'cache-control' => 'no-store', 'x-content-type-options' => 'nosniff' ) );
		}
		$response->emit( 'HEAD' !== $request->method );
		// The visitor has the answer; whatever is left runs without keeping them waiting.
		if ( function_exists( 'fastcgi_finish_request' ) ) {
			fastcgi_finish_request();
		} elseif ( function_exists( 'litespeed_finish_request' ) ) {
			litespeed_finish_request();
		}
		self::runlight()->idle();
		exit;
	}

	/**
	 * Whether a request reads, or else carries this site's nonce for Runlight: the dashboard sends the one it was
	 * given in an x-runlight-csrf header with every change, and the OAuth consent form in its csrf field.
	 *
	 * @param Request $request The request.
	 */
	private static function nonced( Request $request ): bool {
		if ( in_array( $request->method, array( 'GET', 'HEAD', 'OPTIONS' ), true ) ) {
			return true;
		}
		$nonce = (string) $request->headers->get( 'x-runlight-csrf' );
		if ( '' === $nonce && str_starts_with( strtolower( (string) $request->headers->get( 'content-type' ) ), 'application/x-www-form-urlencoded' ) ) {
			parse_str( $request->text(), $form );
			$nonce = is_string( $form['csrf'] ?? null ) ? $form['csrf'] : '';
		}
		return '' !== $nonce && false !== wp_verify_nonce( sanitize_key( $nonce ), self::NONCE );
	}

	/**
	 * Whether a request comes from a page on this site, as the browser says where a request comes from, beside
	 * the nonce. A change must say it does. A read from a page on another site is refused too, as one could
	 * run the upkeep, unless it is a visit, such as an app sending an admin to the OAuth consent page.
	 *
	 * @param Request $request The request.
	 */
	private static function same_site( Request $request ): bool {
		$fetch = strtolower( (string) $request->headers->get( 'sec-fetch-site' ) );
		if ( in_array( $request->method, array( 'GET', 'HEAD', 'OPTIONS' ), true ) ) {
			return 'cross-site' !== $fetch || 'navigate' === strtolower( (string) $request->headers->get( 'sec-fetch-mode' ) );
		}
		if ( '' !== $fetch ) {
			return 'same-origin' === $fetch || 'none' === $fetch;
		}
		$origin = (string) $request->headers->get( 'origin' );
		return '' !== $origin && strtolower( (string) wp_parse_url( $origin, PHP_URL_HOST ) ) === strtolower( (string) wp_parse_url( $request->url, PHP_URL_HOST ) );
	}

	/** Tells page caches to leave this answer alone. */
	private static function uncached(): void {
		if ( ! defined( 'DONOTCACHEPAGE' ) ) {
			define( 'DONOTCACHEPAGE', true ); // phpcs:ignore WordPress.NamingConventions.PrefixAllGlobals.NonPrefixedConstantFound -- the constant page caches look for.
		}
	}

	/** Where short links live, before Runlight is made. */
	private static function runlight_link_path(): string {
		return self::home_path() . '/go';
	}

	/**
	 * Runlight sends people who are signed out here, naming the page to come
	 * back to, which is always one of its own.
	 */
	private static function sign_in(): void {
		// Someone signed in who may not open Runlight would only be shown the login form again, round and round.
		if ( is_user_logged_in() && ! current_user_can( 'manage_options' ) ) {
			wp_die( esc_html__( 'Only an administrator of this site can open Runlight or connect an app to it.', 'runlight' ), esc_html__( 'Ask an administrator', 'runlight' ), array( 'response' => 403 ) );
		}
		// Cleaned as an address, which keeps its encoded characters, such as an app's own return address inside it.
		$next = isset( $_GET['next'] ) ? esc_url_raw( wp_unslash( $_GET['next'] ) ) : ''; // phpcs:ignore WordPress.Security.NonceVerification.Recommended -- only names a page of Runlight's to go back to.
		$back = str_starts_with( $next, self::base() . '/' ) || self::base() === $next ? $next : self::base() . '/';
		$home = wp_parse_url( home_url() );
		$to   = ( $home['scheme'] ?? 'https' ) . '://' . ( $home['host'] ?? '' ) . ( isset( $home['port'] ) ? ':' . $home['port'] : '' ) . $back;
		wp_safe_redirect( wp_login_url( $to ) );
		exit;
	}

	/** The upkeep, scheduled hourly while Runlight runs here. */
	public static function schedule(): void {
		$scheduled = wp_next_scheduled( self::CRON );
		if ( self::active() && ! $scheduled ) {
			wp_schedule_event( time(), 'hourly', self::CRON );
			// Due from now, so the settings page can tell when it has not run for a day.
			if ( false === get_option( self::CHECKED ) ) {
				update_option( self::CHECKED, time(), false );
			}
		} elseif ( ! self::active() && $scheduled ) {
			wp_clear_scheduled_hook( self::CRON );
		}
	}

	/**
	 * Runs the upkeep. A failure is logged rather than thrown, so the other
	 * events WordPress's cron runs in the same request still run.
	 */
	public static function check(): void {
		if ( ! self::active() ) {
			return;
		}
		try {
			if ( Settings::get()['locations'] ) {
				self::locations()->refresh( (int) floor( microtime( true ) * 1000 ) );
			}
			self::runlight()->check();
			Cache::sweep();
			update_option( self::CHECKED, time(), false );
		} catch ( \Throwable $error ) {
			\Runlight\Log::write( 'Runlight: the hourly check failed: ' . $error->getMessage() );
		}
	}

	/**
	 * Whether the upkeep has not finished for over a day: WordPress's cron is
	 * off, or nothing has visited the site to run it, or it keeps failing.
	 */
	public static function overdue(): bool {
		$checked = get_option( self::CHECKED );
		return self::active() && is_numeric( $checked ) && time() - (int) $checked > DAY_IN_SECONDS + HOUR_IN_SECONDS;
	}

	/**
	 * Records a page served to an AI agent, once the page has been sent.
	 *
	 * @param string $url   The page the agent fetched.
	 * @param string $agent The agent's user agent.
	 * @param string $ip    The agent's address, checked against its company's list and then dropped.
	 */
	public static function observe( string $url, string $agent, string $ip = '' ): void {
		Library::load();
		self::runlight()->observe( new Request( $url, 'GET', array( 'user-agent' => $agent ) ), null, array( 'ip' => $ip ) );
	}
}
