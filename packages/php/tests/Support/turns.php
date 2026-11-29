<?php

declare(strict_types=1);

// One of several processes racing on one database: php turns.php <what> <start> <kind> <url or path> [schema]
// "count" adds one to a setting 20 times under the lock; "throttle" makes 10 tries against a limit of 5; "setup"
// sends the setup page's form once and prints where it was sent; "link" opens the owner's sign-in link once.

require __DIR__ . '/../../vendor/autoload.php';

use Runlight\Accounts\Accounts;
use Runlight\Accounts\Throttle;
use Runlight\Accounts\Web;
use Runlight\Http\Request;
use Runlight\Http\SearchParams;
use Runlight\Runlight;
use Runlight\Store\Stores;

[, $what, $start, $kind, $where] = $argv;
$store = match ($kind) {
    'sqlite' => Stores::sqlite($where),
    'postgres' => Stores::postgres($where, ['schema' => $argv[5]]),
    default => Stores::mysql($where),
};
$store->migrate();
// Every process starts at the same moment, so their turns overlap.
while (microtime(true) < (float) $start) {
    usleep(1000);
}
if ($what === 'count') {
    for ($i = 0; $i < 20; $i++) {
        $store->db->exclusive(static function () use ($store): void {
            $n = (int) ($store->setting('turns') ?? 0);
            usleep(500);
            $store->setSetting('turns', (string) ($n + 1));
        });
    }
    echo "ok\n";
} elseif ($what === 'setup') {
    $now = 1_791_288_000_000;
    $web = new Web(['runlight' => new Runlight(['store' => $store, 'secret' => str_repeat('k', 64)]), 'secret' => str_repeat('k', 64), 'base' => '/runlight', 'now' => static fn (): int => $now, 'firstAccount' => ['token' => 'app-token'], 'forgot' => 'https://example.com/forgot']);
    $form = (new SearchParams(['code' => 'app-token', 'email' => 'p' . getmypid() . '@example.com', 'password' => 'a long password', 'again' => 'a long password']))->toString();
    $answer = $web->handle(new Request('https://example.com/runlight/setup', 'POST', ['content-type' => 'application/x-www-form-urlencoded'], $form), '/setup');
    echo ($answer?->headers->get('location') ?? 'none') . "\n";
} elseif ($what === 'link') {
    // The same link in every process: a link is signed, so each makes the one the owner was sent.
    $now = 1_791_288_000_000;
    $accounts = new Accounts($store, 'a server secret long enough');
    $owner = $accounts->byEmail('owner@example.com');
    echo ($accounts->fromLink($accounts->linkFor($owner, $now + (int) $argv[count($argv) - 1]), $now) !== null ? 'in' : 'out') . "\n";
} else {
    $throttle = new Throttle($store, 'race', 5);
    $taken = 0;
    for ($i = 0; $i < 10; $i++) {
        $taken += $throttle->take('jon@example.com', 1_791_288_000_000) ? 1 : 0;
    }
    echo "$taken\n";
}
$store->close();
