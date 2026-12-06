<?php

declare(strict_types=1);

namespace Runlight;

final class Brand
{
    /**
     * The Runlight mark as inline SVG, for the sign-in pages and the page where someone allows an app. It lives here
     * because every build carries this file, the WordPress plugin's included.
     */
    public const MARK = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" class="mark" aria-hidden="true"><defs><clipPath id="rlm-b"><rect x="100" y="100" width="824" height="824" rx="185"/></clipPath><linearGradient id="rlm-t" x1="0" y1="100" x2="0" y2="924" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#2e2e33"/><stop offset="1" stop-color="#111113"/></linearGradient><radialGradient id="rlm-s" cx="709.6" cy="322.4" r="439.4" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#22c55e" stop-opacity=".38"/><stop offset="1" stop-color="#22c55e" stop-opacity="0"/></radialGradient><linearGradient id="rlm-rim" x1="0" y1="100" x2="0" y2="924" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#fff" stop-opacity=".28"/><stop offset=".5" stop-color="#fff" stop-opacity=".02"/></linearGradient><linearGradient id="rlm-r" x1="0" y1="5.6" x2="0" y2="26" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#d4d4d8"/></linearGradient><radialGradient id="rlm-l" cx="23.6" cy="8.4" r="2.6" fx="22.69" fy="7.36" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#86efac"/><stop offset=".55" stop-color="#22c55e"/><stop offset="1" stop-color="#16a34a"/></radialGradient><filter id="rlm-d" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0" dy=".23" stdDeviation=".27" flood-color="#000" flood-opacity=".45"/></filter><filter id="rlm-g" x="-200%" y="-200%" width="500%" height="500%"><feGaussianBlur stdDeviation="1.15"/></filter><mask id="rlm-n" maskUnits="userSpaceOnUse" x="0" y="0" width="1024" height="1024"><rect width="1024" height="1024" fill="#fff"/><circle cx="23.6" cy="8.4" r="3.432" fill="#000" transform="translate(96 104) scale(26)"/></mask></defs><g clip-path="url(#rlm-b)"><rect x="100" y="100" width="824" height="824" fill="url(#rlm-t)"/><rect x="100" y="100" width="824" height="824" fill="url(#rlm-s)"/><rect x="101.5" y="101.5" width="821" height="821" rx="184" fill="none" stroke="url(#rlm-rim)" stroke-width="3"/></g><g mask="url(#rlm-n)"><g transform="translate(96 104) scale(26)" filter="url(#rlm-d)"><path d="M11 23V9h6.2a4.3 4.3 0 0 1 0 8.6H11M17 17.6l5 5.4" fill="none" stroke="url(#rlm-r)" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/></g></g><g transform="translate(96 104) scale(26)"><circle cx="23.6" cy="8.4" r="2.6" fill="#4ade80" fill-opacity=".9" filter="url(#rlm-g)"/><circle cx="23.6" cy="8.4" r="2.6" fill="url(#rlm-l)"/></g></svg>';

    private static ?string $logo = null;

    /** The Runlight mark for the dashboard's tab: an R in a rounded lamp housing, one corner lit. A data: URL. */
    public static function runlightIcon(): string
    {
        return (string) Version::build()['icon'];
    }

    /**
     * The mark as a 96 pixel PNG, base64, the same drawing as the website's header and the Mac app's icon. Each
     * install serves it at <base>/logo.png, without signing in, for its emails.
     */
    public static function logoPng(): string
    {
        return (string) Version::build()['logoPng'];
    }

    /** The email logo's bytes, decoded from base64 the first time they are asked for. */
    public static function logoBytes(): string
    {
        return self::$logo ??= (string) base64_decode(self::logoPng(), true);
    }

    /**
     * The mark for emails: the PNG at the sending install's own /logo.png, shown at 48 pixels. Opening an email
     * fetches it from that install and from nowhere else; a client that blocks images shows the word Runlight.
     * $home is the install's address with its base path, such as https://example.com/runlight.
     */
    public static function emailLogo(string $home): string
    {
        $src = str_replace(['&', '"', '<', '>'], ['&amp;', '&quot;', '&lt;', '&gt;'], rtrim($home, '/') . '/logo.png');
        return '<img src="' . $src . '" width="48" height="48" alt="Runlight" style="display:block;width:48px;height:48px;margin:0 0 24px;border:0;outline:none;text-decoration:none;font:700 16px/48px -apple-system,BlinkMacSystemFont,Helvetica,Arial,sans-serif;color:#6b7280">';
    }
}
