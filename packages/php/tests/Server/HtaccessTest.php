<?php

declare(strict_types=1);

namespace Runlight\Tests\Server;

use PHPUnit\Framework\TestCase;

/**
 * The drop-in's .htaccess turns away files and folders whose names start with a dot, apart from .well-known. Apache
 * reads these patterns with PCRE, as preg_match does, so each rule is read from the file and tried on paths here.
 */
final class HtaccessTest extends TestCase
{
    private const REFUSED = ['.env', '.git/config', '.git/', '.git', 'sub/.env', 'a/b/.htpasswd', '.well-knownx', '.well-known.bak/x'];
    private const SERVED = ['', 'index.php', 's.js', 'api/sites', 'a.b/c', 'go/x.y', '.well-known', '.well-known/', '.well-known/oauth-authorization-server', '.well-known/runlight-link-domain'];

    private static function file(): string
    {
        $text = file_get_contents(__DIR__ . '/../../standalone/.htaccess');
        self::assertIsString($text);
        return $text;
    }

    /** The one rule in the file whose line starts with `$directive` and refuses dot names, as a PCRE pattern. */
    private static function pattern(string $directive): string
    {
        preg_match_all('/^\s*' . preg_quote($directive, '/') . '\s+(?:403\s+)?(\S+)/m', self::file(), $found);
        $dots = array_values(array_filter($found[1], static fn (string $p): bool => str_contains($p, '\.(?!well-known')));
        self::assertCount(1, $dots, "one $directive for dot names");
        return '~' . $dots[0] . '~';
    }

    public function testTheRewriteRuleRefusesDotNamesApartFromWellKnown(): void
    {
        // In a per-directory .htaccess, mod_rewrite matches the path without its leading slash.
        $rule = self::pattern('RewriteRule');
        foreach (self::REFUSED as $path) {
            self::assertSame(1, preg_match($rule, $path), "refused: $path");
        }
        foreach (self::SERVED as $path) {
            self::assertSame(0, preg_match($rule, $path), "served: $path");
        }
        self::assertStringContainsString("RewriteRule (^|/)\\.(?!well-known(/|$)) - [F,L]\n    RewriteCond %{REQUEST_FILENAME} !-f\n    RewriteRule ^ index.php [L]", self::file(), 'before everything is sent to index.php');
    }

    public function testWithoutModRewriteRedirectMatchRefusesTheSame(): void
    {
        // RedirectMatch matches the whole path, leading slash included.
        $rule = self::pattern('RedirectMatch');
        foreach (self::REFUSED as $path) {
            self::assertSame(1, preg_match($rule, "/$path"), "refused: /$path");
        }
        foreach (self::SERVED as $path) {
            self::assertSame(0, preg_match($rule, "/$path"), "served: /$path");
        }
        self::assertMatchesRegularExpression('/<IfModule !mod_rewrite\.c>\s*<IfModule mod_alias\.c>\s*#[^\n]*\n\s*RedirectMatch 403 /', self::file());
    }

    public function testDotfilesAreDeniedByNameEvenWithoutModRewrite(): void
    {
        self::assertMatchesRegularExpression('/<IfModule mod_authz_core\.c>.*<FilesMatch "\^\\\\\.">\s*Require all denied\s*<\/FilesMatch>.*<\/IfModule>/s', self::file());
    }
}
