<?php

declare(strict_types=1);

namespace Runlight;

/** Why imported daily totals were refused, as a code the dashboard says in its own words. */
final class ImportRowsError extends \RuntimeException
{
    /** @var string */
    public $code;

    /** @param array<string, string> $params */
    public function __construct(string $message, string $code, public readonly array $params = [])
    {
        parent::__construct($message);
        $this->code = $code;
    }
}
