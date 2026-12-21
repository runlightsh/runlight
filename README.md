# Runlight

Free, open-source, and privacy-friendly web analytics that you run yourself inside the app or CMS you already run.

Runlight counts visitors without cookies and without storing anyone’s IP address, so there is no consent banner to show. Your numbers stay in your own database, and the dashboard is served from your own domain. The tracking script is under 2 KB gzipped, or 2.7 KB with Core Web Vitals turned on.

[Website](https://runlight.sh) · [Documentation](https://runlight.sh/docs/) · [Changelog](CHANGELOG.md)

## What you get

- Visitors, pages, sources, countries, devices, and campaigns, over any period you choose.
- Goals and the revenue they bring, funnels, and the paths visits take through your site.
- AI agents such as ChatGPT and Claude counted when they read your pages, and checked against the addresses their companies publish.
- Short links on your own domains, with their clicks counted.
- Weekly or monthly email reports, and a read-only dashboard you can share by link.
- An assistant that answers questions about your numbers and prepares goals, funnels, email reports, share links, and member invitations for you to review and confirm in chat. The MCP server for AI apps remains read-only.
- Imports of your history from Plausible, Umami, or a CSV file, and of short links from Umami, Bitly, Dub, Rebrandly, Short.io, or a CSV file.

## Get started

### Inside an app you already have

Install the library, mount its routes, and add one script tag. Your stats are at `/runlight`.

```bash
npm install @runlight/sdk better-sqlite3
```

It works with Next.js, Nuxt, SvelteKit, Astro, Remix, Express, NestJS, Fastify, Koa, Hono, and anything else that handles a web `Request`, on Node 22 or later, Bun, Deno, or Cloudflare Workers. It stores its data in SQLite, Postgres, MySQL, MariaDB, Turso, or Cloudflare D1. The [install guide](https://runlight.sh/docs/install/) has a section for each framework.

### As a server of its own

The standalone server suits sites that are not Node apps, and gives any number of sites one dashboard, with sign-in for the people you invite.

```bash
npx @runlight/server
```

Or with Docker:

```bash
docker run -d --name runlight -p 3000:3000 -v runlight:/data ghcr.io/runlightsh/runlight
```

See [the standalone server docs](https://runlight.sh/docs/server/) for running it behind a proxy, on a domain, and with Postgres or MySQL. For a very busy site, it can keep the visits and events in [ClickHouse](https://runlight.sh/docs/clickhouse/).

## Other languages and platforms

Runlight is also available for eight more languages and three CMSs. Each language serves the same dashboard and uses the same tables, so you can switch between them without losing your data.

| Platform | Install | Docs |
| --- | --- | --- |
| PHP | `composer require runlight/runlight` (PHP 8.2 or later) | [PHP](https://runlight.sh/docs/php/) |
| WordPress | From [WordPress.org](https://wordpress.org/plugins/runlight/): `wp plugin install runlight --activate`, or search for Runlight under Plugins, Add New | [WordPress](https://runlight.sh/docs/wordpress/) |
| Drupal | From [drupal.org](https://www.drupal.org/project/runlight): `composer require drupal/runlight`, then `drush pm:install runlight` (Drupal 10.3, 11, or 12) | [Drupal](https://runlight.sh/docs/drupal/) |
| Craft CMS | From the [Plugin Store](https://plugins.craftcms.com/runlight), or `composer require runlight/craft`, then `php craft plugin/install runlight` (Craft 5.3 or later) | [Craft CMS](https://runlight.sh/docs/craft/) |
| Python | `pip install runlight` (Python 3.11 or later), with the `postgres` or `mysql` extra for those databases | [Python](https://runlight.sh/docs/python/) |
| Rails | `bundle add runlight`, then `bin/rails generate runlight:install` and `bin/rails db:migrate` (Rails 8.0 or 8.1) | [Rails](https://runlight.sh/docs/rails/) |
| Ruby | `bundle add runlight sqlite3` (Ruby 3.2 or later), or `pg`, `trilogy`, or `mysql2` in place of `sqlite3` | [Ruby](https://runlight.sh/docs/ruby/) |
| Go | `go get runlight.sh/go` (Go 1.25 or later), with `runlight.sh/go/chi` or `runlight.sh/go/echo` for those routers | [Go](https://runlight.sh/docs/go/) |
| Java | `sh.runlight:runlight` from Maven Central (Java 21 or later), with `runlight-servlet` or `runlight-spring-boot-starter` | [Java](https://runlight.sh/docs/java/) |
| .NET | `dotnet add package Runlight.AspNetCore` (.NET 10 or later), or `dotnet tool install --global Runlight.Server` for the standalone server | [.NET](https://runlight.sh/docs/dotnet/) |
| Elixir | `{:runlight, "~> 0.10"}` in `mix.exs` (Elixir 1.18 or later) | [Elixir](https://runlight.sh/docs/elixir/) |
| Rust | `cargo add runlight --features axum` and `cargo add runlight-sqlx --features sqlite` (Rust 1.88 or later, and 1.94 or later for `runlight-sqlx`) | [Rust](https://runlight.sh/docs/rust/) |

The WordPress, Drupal, and Craft plugins add the script to your site and report AI agents that read its pages. They send to your own Runlight, wherever you run it.

## Runlight for Mac

[Runlight for Mac](https://runlight.sh/mac/) is a free menu bar app for macOS 14 or later. It shows today’s visitors for every site, with the change against the same time yesterday, and sends an alert when a site suddenly gets busy. It connects to your own Runlight with a read-only token and only reads: a site’s goals, links, and settings open in your dashboard, where you change them. Download it from [the Mac page](https://runlight.sh/mac/), or install it with Homebrew:

```bash
brew install --cask runlightsh/tap/runlight
```

Its code is [on GitHub](https://github.com/runlightsh/runlight-mac) under the MIT license, and [the Mac app docs](https://runlight.sh/docs/mac/) explain how to connect it.

## Privacy

Runlight never sets a cookie on your visitors and never stores an IP address or a full user agent. Visitors are counted with a hash whose random salt changes every day and is deleted after its day is over and the last visit that began that day has ended, at the next visit or hourly check, so it cannot be reversed. A visitor lasts one day, or until a visit that runs past midnight ends. The hash stays with each visit, but once its salt is gone it cannot be recomputed or matched to anyone's later visits. Page paths, titles, and event properties are kept as your site sends them, so keep personal details out of them. Read [how Runlight counts](https://runlight.sh/docs/privacy/) for the details.

## Contributing

Bug reports and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) explains how the repository is laid out and how to run the tests.

## License

MIT
