# runlight/runlight

Runlight is privacy friendly web analytics that runs inside your own PHP app. It counts visitors without cookies and without storing anyone’s IP address. The numbers stay in your database, and the dashboard is served from your domain at `/runlight`.

This package is the PHP version of [Runlight](https://runlight.sh). It works in Laravel, Symfony, or plain PHP on PHP 8.2 or later, and it can also run on its own domain on ordinary PHP hosting. It answers every request the way the TypeScript library does and uses the same tables, so either one can read the other’s database.

## Get started

Install it with Composer.

```bash
composer require runlight/runlight
```

Create one instance for your app.

```php
use Runlight\Runlight;
use Runlight\Store\Stores;

$rl = new Runlight([
    'store' => Stores::sqlite(__DIR__ . '/data/runlight.db'),
    'site' => ['name' => 'example.com', 'hostnames' => ['example.com'], 'timezone' => 'Europe/London'],
]);
```

By default Runlight believes forwarding headers (`X-Forwarded-For`, `X-Real-IP`, `CF-Connecting-IP`, and `X-Forwarded-Host`) only on a connection from this computer or a private network, where proxies and load balancers connect from, so a visitor who reaches your server straight from the internet cannot pick their own address. Behind a CDN that connects from public addresses, such as Cloudflare in front of your server, set `'trustProxy'` to the header it sets (`'cf-connecting-ip'`) or to `true`; Runlight logs a warning once when a public address sends forwarding headers the default did not believe. `'trustProxy' => false` never reads them.

Send requests under `/runlight` and `/go` to it. In plain PHP that is a few lines at the top of your `index.php`.

```php
use Runlight\Server\FrontController;

$path = parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);
if ($path === '/runlight' || str_starts_with($path, '/runlight/') || str_starts_with($path, '/go/')) {
    FrontController::serve($rl, $rl->routes());
    return;
}
```

Add the script to every page, just before `</head>`.

```html
<script defer src="/runlight/s.js"></script>
```

Set `RUNLIGHT_TOKEN` to a long random string, then open `/runlight/?token=` followed by that string to sign in.

The [PHP guide](https://runlight.sh/docs/php/) has the code for Laravel and Symfony, the MySQL, MariaDB, and Postgres stores, the scheduled check, and the drop-in that runs Runlight on a domain of its own with sign-in accounts.

## Keep the drop-in's data private

The drop-in keeps its SQLite database, its secret, and its setup code in `runlight-data` in the project folder, or wherever `DATA_DIR` points. Best of all, point `DATA_DIR` at a folder outside the web root. On Apache, the `.htaccess` files the drop-in ships turn requests for it away, and for files and folders whose names start with a dot, such as `.git` and `.env`, apart from `.well-known`. Other web servers do not read them, so when the data folder sits inside the web root the drop-in refuses to start until the server denies it too. Deny the project's code, settings, and dotfiles as well, then set `DATA_DIR_DENIED=true`.

For nginx, inside the `server` block:

```nginx
location ~ ^/(runlight-data|vendor|config\.php|composer\.(json|lock))(/|$) {
    return 403;
}
location ~ /\.(?!well-known(/|$)) {
    return 403;
}
location / {
    try_files $uri /index.php$is_args$args;
}
```

For Caddy, in the site block:

```caddy
@private path /runlight-data /runlight-data/* /vendor /vendor/* /config.php /composer.json /composer.lock
respond @private 403
@dotfiles {
    path_regexp /\.
    not path /.well-known/*
}
respond @dotfiles 403
php_fastcgi unix//run/php/php-fpm.sock
```

## License

Runlight is MIT licensed.
