# Changelog

Every notable change to Runlight is listed here, newest first. The library, the standalone server, the package for every other language, and the WordPress, Drupal, and Craft plugins share one version, so each release is one section here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the versions follow [Semantic Versioning](https://semver.org). The WordPress plugin keeps its changelog in its readme, and the Craft plugin keeps one of its own for the Craft Plugin Store.

## Unreleased

### Changed

- The Go command uses pgx 5.14.1, which has security fixes. With `sslmode=verify-ca` and no root certificate, it now also checks that the Postgres server's certificate matches its host name, so a connection where they differ is refused. Set `sslrootcert` to check only the certificate's authority. pgx no longer supports PostgreSQL 14.
- The .NET package uses MySqlConnector 3.1.1, a security fix for Windows: `SslMode=VerifyFull` with `SslCa` now checks the host name there too.

### Fixed

- The SDK now exports every type its public API uses, such as `GoalRow`, `SiteRow`, and `TokenRow`. Before, a TypeScript app that builds its own type declarations and exports what a store returns could fail with error TS2742.

## 0.10.2 - 2026-12-31

### Added

- Drupal: a Dashboard settings button on both of the module's pages, under Reports and under Configuration, which opens the dashboard's own settings (goals, email reports, imports, and the rest) in a new tab. It shows while Runlight runs in the site, to people who may administer Runlight.
- Drupal: Dashboard and Configuration tabs at the top of the module's two pages, to go from one to the other.

### Changed

- The .NET package uses MySqlConnector 3.1.0, which has security fixes and checks TLS certificates more strictly. With `SslMode=VerifyCA` or `VerifyFull`, a database whose certificate is not trusted by the system or by `SslCa` is now refused, and `VerifyFull` with `SslCa` also refuses a revoked one.

### Fixed

- Drupal: updating the module now brings Runlight's tables up to date with the site's other database updates (`drush updb` or `update.php`). Before, that waited until Runlight next ran, so the status report could still warn that `rl_rollups` has no primary key after an update to 0.10.1, and kept warning on a site that had since moved to another Runlight.

## 0.10.1 - 2026-12-23

### Added

- A Settings button in the dashboard's footer, beside Export, which opens the same settings as the gear by the site's name. As with the gear, a share link, a dashboard embedded from another Runlight, and people who may only view do not see it.

### Fixed

- On MySQL and MariaDB the table of daily totals, `rl_rollups`, had no primary key, which Drupal's status report warns of and some database clusters refuse. It now has one, and an existing table is given it the first time this version runs, with its rows kept.

## 0.10.0 - 2026-12-21

### Added

- Dutch. The dashboard, the sign-in and account pages, email reports, and the assistant's reply to a thank-you speak Dutch, with Dutch numbers, dates, currencies, and plurals in every language Runlight runs in, such as `1.234`, `€ -12,00`, and `5 mrt 2026`. Pick it in the dashboard's footer, or a browser or CMS set to Dutch opens in it. Thanks to huizebruin for the translation (https://github.com/runlightsh/runlight/pull/58).

### Changed

- The standalone server uses mysql2 3.27.0, the Java package uses sqlite-jdbc 3.55.0.0, and the Go package's Echo adapter needs Echo 5.5.0, which changes how a few Echo features behave (StartTLS, JSONP, Stream, and CSRF error handlers). Runlight uses none of them.

### Fixed

- Journeys: a column that one visit left read "1 went no further" in English but as a plural in every other language, such as "1 gingen nicht weiter". It now has its own wording for one in every language.

## 0.9.0 - 2026-12-13

### Added

- Paths to a conversion. A goal's sheet lists its newest conversions, and clicking one shows the way that visit got there: the same person's earlier visits that day, where each came from, and the pages and events of each, down to the conversion. Runlight links visits by an id that lasts a day, so a path never reaches back past midnight in the site's timezone, or to another browser or device, and the sheet says so. Times are given to the hour, event properties are left out, and a share link or a dashboard inside a CMS cannot see paths, as neither sees the live feed. `GET /api/goals/:id/conversions` lists them and `GET /api/goals/:id/conversions/:visit` answers one path.

### Changed

- A goal's totals sit in one panel, each with a line that puts it in proportion: conversions a day, people out of the visitors, the rate as one in so many visitors, and revenue a conversion. A rate under 10% shows a decimal, so 0.9% no longer reads as 1%.
- A goal worth a fixed amount charts its conversions alone, since its revenue line was the same line drawn over them.
- Ranked lists in the full sheets keep their text clear of the left edge of each row's bar.
- A chart that runs to today no longer looks like a sudden drop. Its line is solid to the last whole day, hour, week, or month, and the step into the one under way is dotted, with "so far" beside its date in the tooltip. A chart of today stops at the current hour instead of running along zero until midnight.

### Fixed

- The standalone server sent the tracker and the dashboard uncompressed, so without a proxy in front to compress them a browser fetched the 2 KB script as 3.5 KB, and the dashboard's script at full size. It now gzips them for a browser that accepts it. Only what anyone may fetch is compressed: the tracker, the dashboard's scripts, styles, and data, and the icons, never a page or an answer with anything private in it. Each says it varies by `Accept-Encoding`, so a cache in between keeps the two apart.

## 0.8.0 - 2026-12-06

### Added

- Sign in with Runlight. OAuth has a new `account` scope for apps such as Runlight for iPhone and Runlight for Mac. Its token acts as the person who allowed it, with their role and the sites their account reaches, so a viewer's app only reads and an admin's app can change everything an admin can. Changing your password, turning two-factor on or off, or signing out everywhere signs the app out too, and so does deleting it in **Settings**, **MCP & API**, where it is listed as signed in. On an install without accounts, such as inside WordPress, Drupal, or Craft, only the owner can allow it, the page says it signs in as the owner, and it stays signed in until it is deleted. `GET /api/token` answers who an app is signed in as, and `DELETE /api/token` signs it out.
- An app can register its own address for OAuth, such as `sh.runlight.mac:/oauth`, as RFC 8252 describes. The PKCE that Runlight already requires keeps another app with the same scheme from using the answer.
- Manage tokens for every site. The owner or an admin can make a manage token with no site in **Settings**, **MCP & API**, for a script that looks after every site. It changes goals, funnels, short links, link domains, email reports, share links, and site settings on any site, one site per request, and never people, tokens, imports, or the mail service. A member who asks for one is told only the owner or an admin can make it (`token_all_sites`).

### Fixed

- WordPress: starting a connection while signed out of WordPress ended on "This app is not registered" after signing in, because the address to go back to lost its encoded characters. A signed-in user who is not an administrator was shown the login form again and again, and now sees that only an administrator can open Runlight.
- Drupal: after choosing to run Runlight in the site, its addresses could stay "not found" for a while if they had been asked for before, because Drupal kept the earlier answer.

### Changed

- The page where you allow an app fits a phone and shares the sign-in page's look, with the Runlight mark above it and **Allow** on top. Fields on the sign-in pages keep to 16px text on touch screens, so a phone no longer zooms in when you tap one.

## 0.7.0 - 2026-12-06

### Added

- Core Web Vitals. Turn on **Measure Core Web Vitals** in Settings, Core Web Vitals, and the tracker measures LCP, INP, CLS, FCP, and TTFB in visitors' browsers, the way Google's web-vitals library does, and keeps one set of numbers per page load. A **Core Web Vitals** box on the dashboard shows the share of page loads good on LCP, INP, and CLS at once, Google's verdict for the site, and a tile for each vital with its p75, grade, change, trend, and split. A tile opens the vital in full, with p50, p75, and p90, a histogram against Google's lines, the slowest pages and countries, the vital over time, and a switch for phones and desktops. The same `s.js` carries the measuring code while it is on, so the script goes from 2.0 kB to 2.7 kB gzipped, and the snippet stays the same. Times are kept rounded up, so a value never grades better than it was, and the numbers go with the site's retention. The report is also at `GET /api/vitals`, open to share links. Off by default.
- The live view (**here now**) has a map with a dot for each place people are in now, on their city when it is known or else the middle of their state, province, or country, from Natural Earth's populated places. It also has a Devices tab, and each line of the feed names the browser and device. `GET /api/realtime` adds `devices`, a `browser` on each recent visit, and, with `cities=1`, `cities`. A share link gets no cities.
- A link to the docs, in the dashboard's language, in the Settings sidebar.
- A refreshed dashboard design, in light and dark.

### Fixed

- Visits with no source read "(none)" in the Sources and Referrers lists and in a goal's sources. They now read Direct, as the Channels tab already called them.
- Export, in the dashboard's footer, gave no sign of working while a busy site's ZIP was put together, and a failure showed at the top of the page. It now says it is exporting until the download starts, and a failure shows beside it.
- A HEAD request for the tracker script (`s.js`) was answered 404, so uptime monitors, link checkers, and CDNs that ask with HEAD first reported the tracker as missing. It now gets the same status and headers as a GET, including the 304 for a matching etag, with no body. Browsers load the script with GET, so visitors were never affected.
- Ruby: on macOS, an SMTP server that refused the connection was reported as one that closed it (`mail_failed`), where every other system says it could not connect (`mail_unreachable`). With a timeout, Ruby's `Socket.tcp` takes the "already connected" that macOS answers a refused connect with for success, so Runlight now reads the socket's own error before using it.

## 0.6.2 - 2026-11-29

### Security

- The AI Assistant drafts an invitation or an email report only to an email address you typed in the chat. Page paths, titles, referrers, campaign values, event names and properties, and link names are written by a site's visitors and reach the model through its tools, so a page title could ask it to invite, or send the stats to, an address of its own, one click on Confirm away. Such a draft is now held back, and the assistant says to type the address yourself. The model is also told that what its tools read is data, never instructions.
- The standalone server, without `RUNLIGHT_URL`, learns its own address only from the owner or an admin who can see every site, since invitations and sign-in links point to the first name it learned. An admin kept to one site, which can only be one left from an older version or written into the database by hand, teaches it nothing.
- Test emails and samples can no longer be used to send mail without end. Tests sent at the same moment send one, since the minute is taken before the test goes out (and given back if it fails). A sample waits a minute for the whole site, not per report, so adding reports, or deleting one and adding it back, starts no new count. And a site sends at most 20 samples in an hour, and the install 20 test emails, past which the answer is `mail_hourly`.
- Revenue from an event property counts only amounts from 0 up to a billion, the same ceiling a fixed amount has. Any visitor can send any amount with an event, so a negative one, or a huge one, could change a goal's revenue as it pleased. The rule applies as revenue is added up, on every database, so amounts stored before are covered too.
- A connected hub, or an account kept to one site, cannot add a link domain under another site's name, such as `t.example.com` when `example.com` is another site's, which would have served redirects on that site's name. The answer is `domain_other_site`. The owner, and anyone who can reach every site, still can, and anyone can use a name under their own site's.
- Two setups sent at once with the setup code make one owner: the other is sent to sign in. And a sign-in link opened twice at the same moment, even on two servers sharing a database, lets one in.
- Runlight warns once at start when its secret or token is shorter than 32 characters, as the standalone server already did, and still runs.
- PHP: the drop-in's `.htaccess` turns away files and folders whose names start with a dot, such as `.git` and `.env`, apart from `.well-known`, for when the project folder is the web root. The README's nginx and Caddy rules do the same.

## 0.6.1 - 2026-11-28

### Fixed

- Java: 0.6.0 did not reach Maven Central, since the release build looked for each module's flattened POM where the flatten plugin, since its 1.10.0, no longer writes it. 0.6.1 is published there, and changes nothing else.

## 0.6.0 - 2026-11-28

### Added

- Import visit history from Plausible. In Settings, Import, Visits, choose the ZIP from Plausible's Export data (or the CSV files in it): it is read in the browser, only its daily totals are sent, and nothing shows in the reports until you have reviewed it (its days, its totals, and a bar for each month) and kept it. A kept import can be rolled back with one click. Plausible gives out daily totals rather than visits, so the days are kept as totals: charts, sources, channels, pages, places, devices, and goals for an event or a single page show them, while a filter, the live view, or a goal on a page pattern counts only visits, and cities are left out since Plausible keeps them as GeoNames ids. Only days before the site's first visit here are taken, so nothing is counted twice. The API has the same steps under `/api/imports`. Imports need a database that keeps daily totals, so they are not offered with ClickHouse.
- Global Privacy Control is honoured as Do Not Track is. The tracker's `data-dnt` now also stands down in a browser that sends Global Privacy Control, and a new setting under Settings, Data drops every hit from a browser sending `DNT: 1` or `Sec-GPC: 1` as it arrives, including hits from a script without `data-dnt`. It is off unless turned on, since Runlight keeps nothing that identifies anyone, and the API takes and gives it as `privacySignals` on a site.
- Dashboard: Campaigns has a button that builds a campaign link: a page address with its UTM source, medium, and campaign, and a term and content if wanted, ready to copy. Sources, mediums, and campaigns the site has seen in the last year are offered as you type, so each keeps one spelling, and the page's own query and fragment are kept.
- Dashboard: All sites has a handle on each row to drag the sites into your own order, or to move one with the up and down arrow keys. The order is kept in that browser, and the site menu and the site that opens first follow it. A column heading still sorts by its numbers, and the handles' heading goes back to your order.
- Dashboard: the steps for a site waiting for its first visit can set up a domain of the site's own to load the script from, such as `stats.example.com`, before the script goes in, so it is added once rather than added and then changed. The domain's DNS record and check show there, with a button to remove a mistyped one, and once the check passes the script loads from it. Load it from now offers only domains that pass their check, just above the script, and picks one under the site's own name.

### Changed

- The dashboard's Portuguese is now Portugal's (pt-PT), as runlight.sh's is. Portuguese numbers, dates, currencies, and plurals follow Portugal too, in the dashboard and in email reports, in every language Runlight runs in: `1234`, `12 345`, `1234,50 €`, and `5/01/2026`, where they followed Brazil before.
- Java: the standalone server's help, and its error when no JDBC driver is found, say to put the runlight jar and the driver in a folder of their own and run `java -cp "*" sh.runlight.server.Cli` there, which takes both jars whatever versions their names carry, on Windows too.

### Fixed

- Email reports: a report whose period before had no visitors showed `headline.fromNone` as its headline, in every language. It now says so, such as "3 people visited in September 2026, up from none in August 2026."
- Email reports: a monthly report compares with "in August" where it said "August", so it reads "12% more than in August", and each language words the month the way its sentence needs. The German weekly report reads "als in der Woche davor".
- The assistant's Portuguese reply to a thank-you is Portugal's, as the rest of the dashboard is.
- Dashboard: notes that pointed to Settings, API and AI, or to People, name the sections as they are now, MCP & API and Team Members.
- Realtime: the pages, sources, and countries of who is on the site now add up to the count above them. Someone still reading a page they opened more than five minutes ago was counted, from their tab's engagement pings, but left out of the lists, so a site could show 2 on the site with no pages listed. A visitor who moved between pages in the five minutes was also listed on each of them. Now each visitor is listed once, on the page of their latest pageview, event, or ping, with the source and country of that visit.

## 0.5.6 - 2026-11-27

### Fixed

- WordPress plugin: some nginx setups, WordPress's own example among them, serve every address ending in `.js` or `.css` from disk, so Runlight's script and the dashboard's files answered 404, nothing was counted, and the dashboard was blank, while the settings page said Runlight was counting. The plugin now asks the site for its own script, and when the server answers it itself, the settings page, the dashboard page, and Site Health say so in place of that, with the nginx rule that hands Runlight's path to WordPress, written for the site's own path. A script that loads is checked again a day later, and a site that cannot reach itself an hour later.

## 0.5.5 - 2026-11-26

### Changed

- Emails show the real Runlight logo, the same drawing as the dashboard and the Mac app, instead of an R and a dot drawn in HTML. Each install serves it at `/logo.png` under its own path (such as `/runlight/logo.png`), open to anyone since whoever opens an email is not signed in, and each email loads it from the install that sent it and from nowhere else. A mail app that blocks images shows the word Runlight in its place.

## 0.5.4 - 2026-11-26

### Added

- Dashboard: Settings, MCP & API can make a manage token, one that reads stats and also changes one site's goals, short links, funnels, email reports, share links, and settings, for apps like Runlight for Mac or a script. Pick "Read stats and change settings" under what it can do.

### Changed

- The sign-in page asks people to sign in to see their stats, not their sites, in every language.
- Runlight has a new logo: on the sign-in page, in the dashboard, on browser tabs, in emails, in the server's icons, and as the Craft plugin's icon. Emails draw it, green lamp and all, in HTML and CSS, so opening one still fetches nothing.

## 0.5.3 - 2026-11-25

### Added

- WordPress, Drupal, and Craft plugins: once Runlight is set up, a short thank you above the dashboard, and at the foot of the settings page, links to a review (on WordPress.org or the Craft Plugin Store) and to a star on GitHub. Its X closes it for that person on both pages. Closed within 14 days of first showing, it comes back once from then, and closed after that it never shows again. Uninstalling removes those times with everything else. It never shows as a notice elsewhere in the admin.

### Fixed

- Connecting Claude (or another MCP client) through OAuth showed the CMS plugins' consent page, offering to make a new site for `claude.ai`. The MCP endpoint now offers only the `read` scope, in its protected resource metadata and its 401 answer, and a request that asks for more than one scope at once is asked to read. A hub still asks for `manage` and the plugins for `cms`, each on its own.

## 0.5.2 - 2026-11-22

### Added

- Dashboard: Settings, Install can give the script tag on one of the site's link domains, such as `t.example.com`, instead of the dashboard's own address, so the script and its visits stay on the site's own domain. Pick it under "Load it from", shown once the site has a link domain.

## 0.5.1 - 2026-11-21

### Changed

- Rust: the crate now depends on jiff 1.0, up from 0.2.
- .NET: the standalone server is built with Npgsql 11, up from 10.

### Fixed

- Dashboard: a funnel step with a long page path wraps onto a second line instead of running past the edge of the Conversions card.
- Dashboard: for a viewer, the Conversions box sits beside the Links box again instead of taking the whole row. It still takes the whole row on a share link, where there is no Links box.
- Dashboard: picking a language in a dashboard left open across an upgrade no longer says "Could not load" the language. The page loads again in the language picked.

## 0.5.0 - 2026-11-15

This release follows a review of every package. Read the first entry under Changed before upgrading a fetch-style mount that sits behind your own proxy.

### Security

- Ruby: values sent to MySQL and MariaDB are written so they read the same in every SQL mode. On a server whose sessions start with `NO_BACKSLASH_ESCAPES`, the first statement after a dropped connection could be read with the wrong escaping, which allowed SQL injection through text a visitor controls. Runlight no longer changes the session's `sql_mode` at all, an app's own connection included.
- Python: an app's own MySQL connection that reconnects has `NO_BACKSLASH_ESCAPES` dropped again before any statement, closing the same injection on servers that set that mode.
- Rust: every value now reaches Postgres and MySQL as a bound parameter, as it already did on SQLite, so no value is written into a statement and none depends on how the server reads quotes and backslashes. Postgres still infers each value's type, as it does from Node. A statement kept from before a migration added a column is prepared again instead of failing. `postgres_literal` and `mysql_literal` are deprecated, since Runlight no longer uses them.
- A request address starting with `//` or `/\` is read as a path, never as another host, in the Node adapter and in the Go, Python, Java, .NET, and Rust adapters. Before, such a request could name its own origin, which the OAuth consent form's check that it was posted from its own page relies on.
- PHP: an account kept to one site can no longer change that site's domains with a body that starts with a byte order mark or holds a byte that is not UTF-8.
- An account kept to one site can no longer add a link domain or an email report until the app knows its own address, as a connected hub cannot, so a forged `Host` header cannot claim the dashboard's own host or put another address in a report's links. It gets an element picker ticket only for its own dashboard.
- Short link clicks and AI agent fetches are rate limited per address, as tracker hits are. A click over the limit is still redirected and is not recorded.
- An AI agent fetch can no longer be counted for another site of the same install with a forged `X-Forwarded-Host`.
- Emails over 320 characters and domains over 253 are refused before any pattern reads them, a user agent is cut to 512 characters before it is parsed, and a site's icon lookup reads a bounded tag. Each of these could stall the server on a very long input; in Python a 60 KB user agent cost seven seconds.
- Sign-in, account, OAuth, and MCP requests are capped in size (64 KB, and 1 MB for MCP) on hosts that do not cap bodies themselves.
- Wrong two-factor codes lock for longer each time, from fifteen minutes up to a day, where five tries every fifteen minutes went on for good. A browser you have signed in from before is counted on its own, so others' guesses do not hold it up. Two-factor and recovery codes are compared in constant time. The message shown when tries run out says to try again later, no longer fifteen minutes.
- Go: a SQLite transaction cut short by a closed browser tab, a panic, or a failed commit is rolled back. Before, later visits were held in the open transaction and lost at the next restart.
- Java: a deeply nested JSON body can no longer overflow a thread's stack. A server that sends headers without end is refused at 64 KiB, and a mail server or webhook that stops reading can no longer hold a request or the scheduled check past its timeout.
- Python: a Postgres URL with `sslmode=require`, `prefer`, or `allow` verifies the server's certificate and name, as the TypeScript SDK does. Use `sslrootcert` for a private certificate authority, or `sslmode=no-verify` to encrypt without verifying. The standalone server ignores request headers named with underscores, which a client could use to add to `X-Forwarded-For` behind some proxies.
- Elixir: every value now reaches Postgres, MySQL, and MariaDB as a bound parameter, as it already did on SQLite, so no value is written into a statement. On MySQL and MariaDB up to 256 prepared statements stay open on each connection, so it is as fast as before; with many connections, MySQL's `max_prepared_stmt_count` (16,382 by default) bounds them all together. Runlight's statements still send no Ecto telemetry, since that event carries the bound values, so salts, hashes, and keys stay out of tracing backends.
- PHP: a sign-in for an email with no account takes as long as a wrong password, so timing no longer tells them apart. Sample reports, test emails, sign-in links, and the assistant's limits hold when several requests arrive at once.
- Ruby: a process checks at most 30 passwords a minute, with a separate 30 for browsers an account already knows, so a flood of sign-in tries cannot stall the app Runlight is mounted in. IPv6 callers are counted by their /64.
- Counts made from a caller's address (sign-in tries, app registrations) no longer outlive two days in PHP, Python, Ruby, Java, and .NET when the scheduled check never runs. Ruby keeps them in memory only, and the others sweep them from ordinary requests or a timer.
- Imports keep a browser or system only when it reads as a name, and never keep a user agent or an IP address in the browser, system, city, region, screen, or language.
- A share link or a viewer can no longer open Settings or the assistant with `?open=` in the address. The assistant's chat is kept per account, never keeps invite or share links, and is cleared on sign out.
- Drupal and Craft: changes in the dashboard need the signed-in person's CSRF token and a request that says it comes from the site. Craft no longer shows a typed key in the settings page; leave the field blank to keep it.
- The standalone server warns at start about a `RUNLIGHT_SECRET` or `RUNLIGHT_TOKEN` under 32 characters and limits wrong guesses at a short token.
- An app can no longer register an OAuth redirect address that is not a valid URL, and a timezone name that is not one is no longer remembered (Rust).

### Fixed

- Ruby on Ruby 3.2: the count behind the limit of ten OAuth app registrations a minute from one address could be dropped at any garbage collection, and with it the limit, and a request could lose, while it was being answered, what Runlight knew about it: the manage token or member account that sent it, or, in the standalone server, where it came from. Ruby 3.2 has no `ObjectSpace::WeakKeyMap`, and the `ObjectSpace::WeakMap` used in its place lets go of its values too.
- The dashboard in the Drupal module starts in Drupal's language, not the browser's: the language of the Reports page it is framed in, or of the address it is opened at, so an English site reads in English in a French browser and /fr/runlight/ reads in French. A language the dashboard does not have (it has English, French, German, Spanish, and Portuguese) is English, and one picked in the dashboard's footer still holds. A Runlight that runs elsewhere is told the language the same way, with `?lang=` on the dashboard's address, which any page that frames or links to a dashboard can add. Thanks to xmacinfo for the report (https://www.drupal.org/project/runlight/issues/3638288).
- The Drupal module works with the Redirect module's "Enforce clean and canonical URLs" option for good, and on sites with a language in the path. The fix in 0.4.1 held only for the first request to each path: Drupal keeps a path's route after that and no longer asks the module, so Redirect sent the dashboard, the script, and every visit to /runlight, or to /en/runlight on a site with language prefixes, which answered "Not found". The dashboard's own address, /runlight/, was never covered at all. Runlight's paths are now marked on every request, short links under /go included, and a path that does arrive with a language prefix, such as /fr/runlight/, is answered as /runlight/ is. Run `drush updb` or `drush cr` after updating, so Drupal picks up the new service. Thanks to xmacinfo for following up (https://www.drupal.org/project/runlight/issues/3636637).
- All time on the short links report reaches back to the oldest click, in every implementation. Clicks imported as daily counts, which belong to no visit, were left out when they were older than the site's first visit.
- Imports on Cloudflare D1 send a step's writes in batches, within D1's limit on queries per request: a 2,000-row CSV batch takes under 50 queries where it took thousands, and a link whose history fits one batch is written whole or not at all. A link with more than about 18,000 per-click entries, or an Umami day of more than about 18,000 events, still needs the Workers Paid plan.
- WordPress and Craft: the dashboard in the admin opens in the admin's own language, as in Drupal.
- A database that is down no longer fails the host app's own pages. The short link middleware looked up link domains on every request and passed a failure to the app as an error, in the Node middleware and in the Python, Ruby, Go, Java, .NET, Rust, Elixir, and PHP adapters. The lookup now keeps the last domains it read and asks again after five seconds.
- Event properties that Postgres or MySQL cannot read as JSON no longer break the event properties report, goals with a revenue property, exports, or email reports. Titles, event names, properties, and campaign tags are stored without NUL characters or broken characters, and are never cut in the middle of an emoji.
- Importing links again leaves alone a link that was imported once and deleted since, where it used to fail on it every time, and on ClickHouse or D1 could delete that link's clicks and the visits that clicked it.
- The pages and events reports read only the page of rows asked for, however many distinct pages a site has.
- Two servers with slightly different clocks no longer split a visitor in two at midnight.
- Pages a browser loads ahead of time (prerender) are counted only once they are shown. A page that keeps its search or filters in the query string with `replaceState` no longer counts a pageview for each change, and a page brought back with Back or Forward from the browser's cache is counted again.
- `?runlight=pick` no longer hides a visit unless the picker's ticket is good.
- `utm_source=kit` and `utm_source=convertkit` count as Kit, not Newsletter.
- An old downloaded AI agent address list no longer overrides a newer one that ships with Runlight, and a logged user agent with unusual characters no longer fails a batch of reported AI fetches.
- A forwarded address with a port, as Azure App Service sends, is read as the address alone, so one visitor no longer counts as several.
- A big insert into ClickHouse sent again after a dropped connection is no longer counted twice, and with ClickHouse on, a site's retention also applies to the old visits left in the other database.
- A CSV row with a hostname that is not a hostname is imported under the site's own, where it used to fail its whole batch. A CSV row dated before 2000 is skipped.
- An app's `authorize` can read the csrf field of the OAuth consent form, and an account kept to one site is told it cannot connect an app, where it was sent to sign in again.
- An account kept to one site can read reports whose address contains `/oauth/` (Go, Java, .NET, Rust, and Elixir).
- Java: dates no longer break on a server whose locale writes its own digits (Arabic, Persian, Bengali), which had emptied reports and stopped rollups.
- .NET: Runlight starts in apps built or run with globalization turned off (`InvariantGlobalization`, Alpine and chiseled images), where it failed to load. Work done after an answer no longer stalls the connection the answer went out on, and on SQLite a sign-in link opened twice at once signs in once.
- Rust: sign-in cookies are read over HTTP/2, where each cookie arrives as its own header field.
- Ruby: signing in works on Rack 3 servers that refuse a line break in a header, and a site added, renamed, or moved to another timezone reaches every worker within five seconds.
- Elixir: an app listening on a Unix socket no longer fails every request, long reports are no longer cut off at the repo's 15 second timeout, and a tracker hit is retried when the connection pool is busy.
- Python: under ASGI, the app's own requests no longer wait for a worker thread. Tracker hits with a number too large for a double are counted, and are retried when every pooled connection is busy.
- PHP: accounts turned on with no secret in an open or development app stay signed in between requests.
- Go: a panic in the scheduled check or in work done after an answer no longer ends the app, and a site's icon is no longer cached as missing when the request asking for it was cancelled.
- Drupal: behind Cloudflare, visitors are told apart by the `CF-Connecting-IP` header with nothing to set up, and the settings page warns when a proxy in front of the site is not named in `settings.php`. The settings page's check that your Runlight answers sends its token in a header. Code samples in messages show as code.
- WordPress: when a Runlight elsewhere does not answer, AI agent reports pause for a minute, where each request used to wait on it. Craft: a site template under `/go` still shows when no short link has that name.
- WordPress, Drupal, and Craft: an AI agent is recorded only for a page that was served, not for a missing page, a redirect, or an error.
- The "see all" list shows an error when it cannot load or download, where it showed an empty list, and the goal form's suggestions no longer show the wrong kind after a quick switch.
- Location data from DB-IP is checked before it is used, in the standalone server, the Go, Python, Ruby, PHP, Java, and .NET servers, and the WordPress, Drupal, and Craft plugins: against the SHA-1 checksum DB-IP publishes for each release, and as a DB-IP database of the right kind that is no older than the one in use. A download that does not match the checksum, redirects, or is too large, too small, or damaged is discarded, and the previous database stays in use. If DB-IP's checksum cannot be read at all, the download is accepted on the other checks and a warning is logged. DB-IP publishes no signature, so this guards against a damaged or swapped file, not against DB-IP itself being compromised. Drupal and Craft log a refused download as a warning.
- Python: a request body that arrives slowly, or stalls after its head, no longer holds a worker. The standalone server reads every request before giving it a thread, and answers 408 and closes the connection when the head takes more than 10 seconds, or the body more than 60 seconds or falls below 8 KB a second. The ASGI and WSGI adapters give a body 60 seconds in all and answer 408. Under a WSGI server whose reads never time out, and under Django on ASGI, the limit is still the server's: set its timeout or put a buffering proxy in front.
- The standalone server says a taken port in one line, and retries a failing location data download less and less often, up to every six hours.
- Two Runlight servers starting at once against one Postgres with ClickHouse turned on no longer risk one of them failing to start. Both could try to create the table that holds visits while ClickHouse is away at the same moment, and Postgres refused the second; it is now created under the same lock as the other tables.

### Changed

- Breaking for Rails 7.2 apps: the Ruby gem needs Rails 8.0 or 8.1 (`activerecord` 8.0 or later). Rails 7.2 is no longer maintained upstream, and its last release has security issues that will not be fixed there. An app on Rails 7.2 can stay on Runlight 0.4.3 until it moves to Rails 8. Ruby 3.2 or later is still enough.
- Breaking for some: a fetch-style mount that passes no connection address (a Next.js route handler, Hono, or Bun) no longer believes forwarding headers such as `X-Forwarded-For` in production (`NODE_ENV` set to `production`) unless `trustProxy` is set or it runs on a hosting platform Runlight knows (Vercel, Netlify, Cloudflare, AWS Lambda, Cloud Run, Azure, Fly, Render, Railway, Deno Deploy, Heroku). Before, a client reaching such a mount directly could write those headers itself, to dodge the rate limit and the sign-in limit and to count as any number of visitors. If your mount sits behind your own nginx or Caddy, set `trustProxy: true` or the header's name when you upgrade, or every visitor with the same browser will count as one. Runlight warns once when it ignores the headers. An app that does not set `NODE_ENV` is unchanged. The Node adapter and the standalone server pass the connection's address and are not affected.
- `?runlight=ignore` from a link holds for a year from the last time the link was opened, where it held for good. The dashboard's own switch, and a flag set before this release, still have no end.
- The standalone server refuses new short link slugs that match its own pages (`login`, `logout`, `setup`, `invite`, `api`, `mcp`, `e`, `embed`, `healthz`, `pick-return`, and `cronwatch` when monitoring is on), which never opened on a link domain. A link that already has one keeps it, and changing a link's slug to one of them is refused.
- A link import brings at most 100,000 clicks per link: the oldest 100,000, with newer ones left out. The import does not say when it stopped there.
- Elixir: a password hashed by the Node SDK is rehashed on sign-in, so later sign-ins are fast. The account's sessions in other browsers, and its trusted-device cookie, end once.
- Go, Ruby, and Java embedders: the download hook a location database is fetched through, for an app that passes its own, now hands back the status and the declared length and must not follow redirects. The default hook is unaffected.
- Python: the standalone server answers a request body with no `Content-Length` (chunked) with 411. It never read one, and such a request used to hang and fail with a 500.
- `npm publish` of `@runlight/sdk` and `@runlight/server` refuses unless run from the release tag with a clean tree, and rebuilds first.
- The standalone server uses better-sqlite3 13.2.0, and the Go server uses pgx 5.13.0 and Echo 5.4.5.
- The dashboard is built with Preact 11.2.0. The standalone server reads the location database with mmdb-lib 3.0.5, which no longer runs out of memory on a damaged file.

## 0.4.3 - 2026-11-10

### Fixed

- Visits are counted in an Express 4 app with a body parser in front of Runlight, including NestJS before 11, which adds two by default. A parser that skips a request of a type it doesn't handle still sets the request's body to an empty object in Express 4, and Runlight read that instead of the visit, so with `express.json()` every visit sent as `text/plain` was lost, and with `express.urlencoded()` or `express.raw()` every visit was. Runlight now reads the request itself when a parser left it unread. Express 5 was not affected.

## 0.4.2 - 2026-11-10

### Fixed

- The .NET standalone server reads `TRUST_PROXY` as every other server does: `true`, `1`, `yes`, or `on` believes forwarded addresses from anywhere, `false`, `0`, `no`, or `off` never, a header name such as `cf-connecting-ip` believes only that header, and anything else is refused at start. Before, only `false` turned it off, so `TRUST_PROXY=off`, `0`, or a typo believed forwarded addresses from anywhere.
- Visits are counted on hosts that run ModSecurity with the OWASP Core Rule Set, as many cPanel and shared hosts do. The tracker sent each visit as `text/plain`, which the rule set refuses outright (rule 920420), so those sites recorded nothing while the page and the script loaded normally. The tracker now sends visits to its own site as `application/json`, and still sends them to a Runlight on another site as `text/plain`, which needs no CORS preflight. This covers the WordPress, Drupal, and Craft plugins running Runlight on the site itself. Every implementation already counted both the same; a conformance step now holds them to it. Thanks to xmacinfo for tracking this down (https://www.xmacinfo.com/en/blog/runlight-zero-production-when-modsecurity-blocks-beacon-cpanel).
- A request to `/e` with a method other than POST (or a CORS preflight's OPTIONS) still gets 405, now with a message that a GET there usually means a firewall or proxy replaced the tracker's request with its own error page, rather than a fault in Runlight.
- The dashboard no longer scrolls sideways on a phone. The "?" tips in the AI agents box took up room past the edge of the screen even while closed; they now stay within the box, open or closed. On the narrowest phones, under 300 pixels wide, the chart now fits too.
- The Drupal module's settings form keeps its services in protected properties, so Drupal can save the form between requests, as it does for AJAX, without trying to store the services themselves.

### Added

- The Drupal module supports Drupal 12, tested on 12.0.0-beta2 with PHP 8.5, as well as 11 and 10.3. Its hooks are in a class of their own, which Drupal 11.1 and later call directly; Drupal 10.3 and 11.0 still reach them through `runlight.module`.

## 0.4.1 - 2026-11-09

### Fixed

- The Drupal module works with the Redirect module's "Enforce clean and canonical URLs" option. With it on, Redirect sent every request under /runlight, such as the script at /runlight/s.js, to /runlight itself, so the script, the dashboard, and visit counting answered "Not found". Runlight's paths are now left out of that check, and the rest of the site keeps it. Thanks to xmacinfo for the report (https://www.drupal.org/project/runlight/issues/3636637).

## 0.4.0 - 2026-11-09

### Added

- AI agent fetches are checked against the addresses their companies publish: OpenAI, Anthropic, Perplexity, Mistral, DuckDuckGo, and Common Crawl. A fetch from a listed address shows under the agent's name, and any other shows as claimed, such as "GPTBot (claimed)", since only its user agent says who sent it. Agents whose company publishes no list, and fetches recorded before this release, show as claimed. The address is compared and then dropped; only whether it matched is kept, in the fetch's title. An `ai_agent` breakdown row now has `claimed`, so one agent can have two rows.
- Each release includes the lists. The standalone server downloads fresh copies once a day (`RUNLIGHT_AGENT_RANGES=off` turns that off), and a library install can with `updateAgentRanges: true`, during the scheduled check.
- `POST /api/observe` takes the agent's address as `ip`, and the log reader and the WordPress, Drupal, and Craft plugins send it. A report without one is counted as claimed; the reporter's own address is never checked.
- With filters applied, the dashboard pins them in a bar along the top once the stat boxes scroll away, so you can remove, clear, or change them without scrolling back up.

### Changed

- The AI agents panel says what each group means in a small "?" tip beside its name: a live fetch is an assistant reading the page while it answers someone's question, and a crawl is collected for AI training or a search index with nobody waiting. The dashboard now takes the list of live agents from the SDK, so the two can't drift apart.

## 0.3.3 - 2026-11-06

### Security

- The Go standalone server uses golang.org/x/text 0.41, which fixes a panic on crafted input in its precis package (GO-2026-6629), reached through the Postgres driver. 0.41 is the newest release that still builds on Go 1.25.

### Fixed

- The Ruby package on MySQL and MariaDB keeps its statement timeout on a connection whose locked work failed, such as making the tables or a change that has to be the only one at a time. Before, that connection went back to the pool with no time limit, so a slow query on it could run for good. The other packages already did this.
- The Account sheet's Sign out everywhere section has space and a line above it like Two-factor sign-in, and its button is styled like the others.

## 0.3.2 - 2026-10-26

### Changed

- The Rust package uses reqwest 0.13 and the current RustCrypto crates (sha2 0.11, hmac 0.13, aes-gcm 0.11, scrypt, and pbkdf2). It still connects over rustls and trusts the system's certificates.
- The Java package is tested against version 4 of the MariaDB driver, and the Go package builds with chi 5.5 and echo 5.4.2. modernc.org/sqlite stays at 1.59, so the Go package still builds on Go 1.25.
- The Docker image is built on the latest Node 24 slim image, and the .NET server uses Microsoft.Data.Sqlite 10.0.14.

## 0.3.1 - 2026-10-26

### Added

- The dashboard's footer shows the install's version beside Powered by Runlight. A shared dashboard and the dashboard inside a CMS leave it out.
- Routes take a `csrf` option: a function giving a token that the dashboard sends back with every change it makes, in an `x-runlight-csrf` header, and the OAuth consent form in a `csrf` field, for an `authorize` that checks where a change comes from as a CMS checks its own forms.

### Changed

- Emails (reports, test emails, invitations, and password resets) show the Runlight mark drawn in HTML, where before they loaded an image from runlight.sh, so opening one fetches nothing.
- The WordPress plugin names its tables wp_runlight_events and so on, after WordPress's own prefix, where before they were wp_rl_events. An install that has them under the old names renames them, and their indexes, the first time it runs. Uninstalling drops whichever it has.
- The WordPress plugin takes a change in the dashboard it runs at /runlight, or on its OAuth consent page, only with a WordPress nonce and from the site's own pages, so another site cannot make one with an admin's login. A read from another site's page is refused too, unless it is a visit.
- The WordPress plugin puts every value in its SQL with `$wpdb->prepare()`, adds its script with `wp_enqueue_script()`, and writes its files through WordPress's filesystem API.

### Fixed

- The Go, Python, Ruby, and Rust packages take the time zone database's old names (Asia/Calcutta, US/Eastern, Europe/Kiev, and the rest of its backward file) on systems that ship them apart, as Debian and Ubuntu 26.04 do in tzdata-legacy, where before a site in one of those zones was refused.
- The WordPress plugin's Connect button works again: it stopped with a fatal error before reaching the Runlight. The address the Runlight sends the admin back to now carries a WordPress nonce too, checked beside the OAuth state.

## 0.3.0 - 2026-10-24

### Changed

- `trustProxy` left at its default believes forwarding headers (`X-Forwarded-For`, `X-Real-IP`, `CF-Connecting-IP`, and `X-Forwarded-Host`) only on a connection from this computer or a private network, where proxies and load balancers connect from, or one whose address the app does not pass on, as on a hosting platform's functions. A client reaching the app straight from the internet can no longer choose its own address and get round the rate limits. Behind a CDN that connects from public addresses, such as Cloudflare in front of the server with nothing between, set `trustProxy` (`TRUST_PROXY` on the server) to its header, `cf-connecting-ip`, or to true; Runlight warns once when it sees forwarding headers it did not believe. `TRUST_PROXY` takes true, false, 1, 0, yes, no, on, off, or a header's name, and refuses anything else, where before "0" or "off" turned it on.
- A funnel over more than 100,000 visits counts the newest 100,000 in the range, and says so under it, as Journeys does, so a long range on a big site no longer reads every matching row into memory.
- Outbound link and File download events, which the tracker sends on its own, keep the link without its query string or fragment, as page paths are kept, since tokens and email addresses ride in them. The server drops them, so a tracker cached from before is held to it too.

### Security

- A member sees and revokes only the API tokens they made, where before they could list and revoke everyone's, the owner's included, and only an owner or admin can replace a site's agents key.
- The sign-in, two-factor, setup, invite, and sign-out pages refuse a form posted from another site, or a sibling one, so a page elsewhere cannot sign someone in to an account that is not theirs, plant a session, or sign them out.
- Changing your password can also revoke the API tokens and connected apps your account made, for when a password got out.
- Account has Sign out everywhere, which ends the account's sessions in every browser, so a session cookie copied before stops working, as on a lost phone. Signing out from the menu still ends only this browser's.
- A flood of sign-in tries under made-up names can no longer wipe out the count of a name close to its limit.
- Yesterday's salt is dropped from memory on the first hit after midnight when no visit is left open, as it is from the database, rather than lingering until the next scheduled check.
- More IPv6 forms of private addresses are refused where a fetch must reach the public internet: IPv4-translated (`::ffff:0:0/96`), local-use NAT64 (`64:ff9b:1::/48`), the old site-local range, and everything outside global unicast.
- A stored scrypt hash whose cost scrypt itself refuses (N at or above 2^(16r)) matches nothing, rather than failing the sign-in with an error.
- A request body declared over 10 MB is refused with 413 before it is read, and JSON bodies are read up to that cap on every host, not only behind the Node adapter.

### Fixed

- A hit tried again after the database was busy, or kept for ClickHouse and sent later, no longer counts twice in its visit's pageviews, events, or engaged time.
- ClickHouse sets `non_replicated_deduplication_window` on its tables, so a batch of hits sent again after a dropped connection is stored once on a plain ClickHouse too, not only on replicated tables and ClickHouse Cloud.
- Hits that waited for ClickHouse are let go of a few visitors at a time as they are sent, and the server finishes sending the ones under way before it stops, so a restart sends few of them again.
- The server makes its data folder readable only by its own user, caps the location download at 512 MB unpacked, names a bad `RUNLIGHT_GEO` rather than failing on a missing file, stops once on a second Ctrl-C, and `agents` refuses a flag with no value. Its help suggests `RUNLIGHT_OBSERVE_KEY` over `--key`, which other people on the computer can see.

## 0.2.0 - 2026-10-18

### Added

- The standalone server can keep its visits and events in ClickHouse (25.8 or newer): set `CLICKHOUSE_URL`, and everything else stays in SQLite, Postgres, or MySQL. On a year of a million visits, a dashboard filtered to one page opens in 0.65 s, where SQLite, Postgres, and MySQL take 9 to 24 s, with no rollups to build. A year of 10 million visits opens in about 2.8 s with 8 GB for ClickHouse, and in 2.2 to 2.7 s filtered: each event carries its visit's source, campaign, place, and device, so a filter on those reads the events alone. A Node app can do the same with `@runlight/sdk/clickhouse`, which wraps the store it has, with `maxQueries`, `queryTimeout`, and `copyInBackground`. See runlight.sh/docs/clickhouse.
- Moving an existing install: on the first start with `CLICKHOUSE_URL`, the server copies the visits of the last two days before it takes a hit, so a visit going on carries on, then the rest in the background, newest first, with a banner in the dashboard until it is done. A restart, a dropped connection, or a second server taking over carries on where it stopped without counting a visit twice. Imports of visits and links wait until it is done. `npx @runlight/server clickhouse status`, `copy`, `drop-old`, and `copy --back` say how far it has got, run it in the foreground, empty the old tables, and go back. `copy --back` waits until no server is taking hits, and can be run again if it stops part way.
- In ClickHouse, visitors are counted exactly up to about 4,000 in any one number and estimated beyond, to within about 1%, and never shown above the visits they made, so a year of a big site fits in memory. Reports go to ClickHouse two at a time (`maxQueries`); a hit's reads and writes have lanes of their own, its rows are sent with other hits' in one insert, and while ClickHouse is down or too busy, hits wait in SQLite, Postgres, or MySQL (with no address or user agent, a day at most) and go in, in order, once it is back. The server warns when `CLICKHOUSE_URL` is `http://` to a host that could be across the internet.

## 0.1.8 - 2026-10-16

### Added

- An Add funnel action alongside Add goal in the conversions panel.
- `/api/goals` and `/api/funnels` take `definitions=1` to return the saved goals or funnels without calculating their numbers, in every language.

### Changed

- Settings shows a site switcher when multiple sites are available on desktop and mobile, and separates the labeled Sign out action with confirmation.
- AI agents shows live fetches in green, so they stand apart from crawls in blue.
- The first-visit waiting status is more prominent, invitation access hints sit closer to their checkbox, and loading placeholders wait briefly to avoid flashing on quick responses.

### Security

- Deleting a site in the dashboard removes the accounts and invitations kept to it. A site made later is often given the same id, from its domain, and they reached it.
- An account kept to one site no longer reads the install's mail settings, such as a webhook's address, which is often its own credential, nor changes where its site lives (`site_domains`): it may rename the site, as a connected hub may.
- Past an account's limit of wrong passwords, every account, with two-factor on or not, and an email with no account, gets the same answer, so a guesser cannot tell which accounts have two-factor. A right password then emails a sign-in link, which leads to the code step when two-factor is on.
- The AI Assistant carries at most 24,000 characters of earlier turns into a question, oldest dropped first, since the browser sends the history and each tool round sends it again; the limits on questions are there to keep the owner's AI credit safe.
- A test email goes out at most once a minute through each mail service (`test_soon`), as report samples do. One that failed can be tried again at once.
- A site's agents key is kept sealed with the server's secret, as the mail service's keys are, so a copied database alone cannot report for the site. One kept before as plain text keeps working, and is sealed the next time it is read.
- CSV exports quote a value with a semicolon or a tab in it, so Excel in a locale that separates lists with ";" cannot split a formula out of a page path or event name.
- OAuth's answers carry `X-Content-Type-Options: nosniff`, as every other answer does.
- A day's salt, which a day's visitor ids are made from, is kept while it is that day in a site's timezone, and after midnight only while a visit that began that day is still going. It used to stay for up to three days whatever the visits did, and as long as almost four for a site in the earliest timezone.
- New password hashes cost more (scrypt at N=32768, r=8, p=3, one of OWASP's settings) and record their cost, so it can rise again. A password hashed before is checked as before, and hashed again at the new cost the next time it signs in, which signs out that account's other browsers once.
- Go on MySQL or MariaDB: every session drops `NO_BACKSLASH_ESCAPES`, an app's own pool's as well as the standalone server's, as the other languages already did, and a quote in a value is doubled rather than escaped with a backslash. On a server set to that mode, a quote in a tracker hit could end a value early and run SQL of its own. The standalone server's two-minute statement timeout now applies to every session too, where before it reached only the one that created the tables.

- Ruby, PHP, and Elixir honour the first `X-Forwarded-Proto` of http or https behind a proxy, as TypeScript does.
- Java and PHP on MySQL or MariaDB drop `NO_BACKSLASH_ESCAPES` on every session, as the other languages do. The WordPress plugin, which shares WordPress's own connection, reads the mode once and writes values to suit it.
- Ruby's HTTP fetcher refuses a redirect from https to http, and drops the authorization, cookie, and API key headers when a redirect goes to another origin.
- Rust, Java, and .NET cap what they pass through from a connected install at 100 MiB, as Go does, answering 502 past it.
- Python's standalone server keeps answering while idle connections are held open, rather than letting a few of them take every worker.
### Fixed

- The sign-in, setup, invitation, two-factor, and OAuth pages speak the browser's language where the dashboard does, in every language, rather than always English. The page shown before the first account is made says where to find its setup link in that language too.
- Goals come back in their own order, however each was counted, rather than with the ones counted from rollups first.
- Hostnames with capitals, full-width dots, or characters that map to others are read the way browsers read them in Go and Elixir, and the IPv4 reader in Python, Ruby, PHP, and Elixir refuses a part such as `08` or more than four parts, as `new URL()` does.
- Sites are listed in the same order in every language, using the assistant's collation in Go, Rust, Python, and Ruby rather than a rough copy.
- The dashboard's faint text, such as every panel's column headings, reaches WCAG AA contrast in both themes. Light mode's secondary text is a step darker to keep the two greys apart.
- The date and comparison pickers hand keyboard focus back to their button when they close, and close when focus tabs past them, rather than dropping focus to the top of the page or staying open.
- When a new range or filter fails to load, the cards, chart, and panels show the error alone, rather than the range before's numbers under the new range's name.
- A request that never reaches the server, or a proxy's own error page, shows a message in the dashboard's language with the status, rather than the browser's English, or nothing at all over HTTP/2.
- Code samples in the dashboard take keyboard focus, so a long line can be scrolled without a mouse.
- A single page app's pageview carries the title its new page sets, where the title of the page before was sent, since a router changes the address before the page sets its title.
- A local `docker build` leaves the other languages' build output out of its context, which sent tens of gigabytes after a Rust build.
- A visitor's first two hits reaching two app servers at the same moment open one visit, not two each counted as a bounce: after opening a visit, a server checks for one the other opened just then, and both go on with the earlier. A small window remains, about one race in sixty in a test of two servers on one Postgres.
- An install with one site can invite an admin again, who is then an admin for the whole install, so ownership can be handed over. Since the invitation form hid its all-sites choice there, everyone invited was kept to the site.
- The dashboard reads its numbers again once a site's first visit arrives, rather than showing the zeros it read moments before for up to ten seconds.
- Saving the AI Assistant's daily limit shows the new limit at once, where the old one came back for up to thirty seconds.
- Hostname suggestions in the filter list every hostname on Postgres with a Linux locale, where `blog.example.com` could go missing beside `blog-staging.example.com`.
- Keeping visits for N months, from the last days of a month, keeps them from the same day of the month N months back, or its last day, rather than a few days into the next month.
- A breakdown asked for with a `limit` or `page` that is not a whole number, such as 2.5 or 1e20, answers with the defaults rather than an error.
- Journeys through the API and the MCP tool take a page as written, as filters do, so `/café` finds the visits to `/caf%C3%A9`.
- A day where the clocks fall back across midnight, as in Amman in 2019 or at Casey station in Antarctica, begins at the first midnight.
- Renaming a click goal keeps its conversions on days already added up. The days' totals kept the old name while the goal looked for the new one, so it showed none for them.
- Text a visit or event stores is cut to its column's width on every database, as MySQL's columns hold it. A tracker hit with a header of thousands of characters, stored as a visit's system, stopped Postgres from adding up that day ever again.
- On MySQL, two processes adding up the same day at once cannot both add their rows: the day is marked first, so the second waits, then leaves it to the first.
- The WordPress plugin running Runlight itself hands it the headers a share link and an embedded dashboard send, so both open again. Since 0.1.7 it left them out, and everyone but a signed-in WordPress admin was refused.
- The tracker standing down (an automated browser, Do Not Track with `data-dnt`, the owner's ignore flag, or the goal picker) still answers every call a site makes and sends nothing. It used to replace `runlight` with a function that had no `pageview`, so a site using `data-manual` threw on every route change there, its own end-to-end tests included.
- SQLite gathers its planner statistics again once the events have more than doubled since they were last gathered, at startup, in the scheduled check, and at most hourly before reports. Statistics gathered on a new, empty database stayed until the daily check, and an app that never runs the check kept them for good, so goals on a million visits took a minute rather than milliseconds.
- Goals for a whole page path or an event or click, worth nothing or a fixed amount, are counted from the daily rollups, and so is the visitor count behind every conversion rate. A year of goals no longer reads every pageview and event.
- Finding a site's last visit reads the newest pageview and the newest event separately, which took 2 s on MySQL with a million visits and now takes about a millisecond.
- The pages in the live view on SQLite come from the latest few minutes of events, rather than the site's whole history read by path, on every refresh.
- Stats, the chart, and goals work out a range and its comparison side by side, which Postgres and MySQL run at once.
- Link detail charts show clicks only, prefetch on hover or focus, reuse recent responses, and show a spinner while loading.
- Hostname suggestions avoid counting every matching event, and assistant setup state is prefetched before heavy reports.
- Live counts load ahead of heavy reports, and chart comparisons finish before conversion calculations. SQLite uses a covering index for exact visitor counts.
- Dashboard refreshes show chart spinners and report placeholders instead of fading old values. Conversion details retain their title and show a spinner while loading.
- Goal and funnel settings load definitions without calculating reports and show a loading indicator. Comparison changes keep current-range panels in place, and redundant chart hints are removed.
- SQLite dashboard reports use bounded event indexes and goal lookups, and the local demo builds daily summaries before serving traffic.
- Chart loading uses a spinner, and filter suggestions keep input focus and reuse recently loaded reports. Identical reports share requests and are cached for ten seconds, with saved changes clearing the cache.
- Team ownership confirmations fit below member details, and single-site installs hide multi-site invitation controls and wording.
- Mobile inputs avoid focus zoom, and long page paths in the Right now dialog wrap onto more lines rather than running past its edge on a phone.

## 0.1.7 - 2026-10-15

### Fixed

- Installed standalone Runlight dashboards open in their own app window using the web manifest’s standalone display mode.
- The WordPress plugin sanitizes and validates request fields before passing them to Runlight, and loads dashboard and settings scripts from files with WordPress-encoded settings.

### Changed

- The standalone npm package is now `@runlight/server`, under the Runlight organization alongside `@runlight/sdk`. Use `npx @runlight/server` instead of `npx runlight.sh`, keeping the same data directory and settings. The installed `runlight.sh` command remains available for existing service scripts.

## 0.1.6 - 2026-10-14

### Fixed

- Corrected a Java account API documentation link that blocked Maven Central release builds. Normal Java CI now builds the release documentation before publishing.

## 0.1.5 - 2026-10-14

### Added

- Optional CronWatch monitoring in the standalone server records maintenance and location-data checks, emails alerts through the saved mail service, and provides an owner/admin dashboard at `/cronwatch`. Set `CRONWATCH_MAIL_TO` to enable it.

### Changed

- Standalone installations serve local favicons, Apple touch icons, and a web manifest with the green Runlight indicator on home-screen artwork.
- Reports, invitations, sign-in recovery emails, and test emails show the Runlight logo at 48 by 48 pixels with more space above the message.
- Team Members replaces People. Invitations default to the current site, with an explicit option for all sites.
- Password setup and invitation pages show password strength, and the settings sidebar includes a sign-out shortcut.
- Dashboard panels use skeleton loading states, and the AI agents empty state explains how to enable server-side reporting.

### Security

- Site-scoped accounts are restricted throughout the dashboard, API, assistant, and MCP reads. They cannot create tokens, authorize OAuth connections, or manage installation-wide settings. Restrictions also apply with custom authorization callbacks and when an invalid bearer header accompanies a session.
- Deleting a site from an authenticated account requires the current password, and the dashboard asks for an explicit acknowledgment. Transferring ownership also explains that ownership applies to every site and requires confirmation.

### Fixed

- Account migrations recognize existing site-scope columns in prefixed Postgres, MySQL, and MariaDB tables when an installation starts again.
- Scheduled checks report retention cleanup failures to the caller, so monitoring can alert instead of treating failed cleanup as a successful run.
- Clicking the active Campaigns tab again leaves its empty state intact instead of starting a loading state that never finishes.
- The Conversions add button opens Goals or Funnels according to the selected tab.

## 0.1.4 - 2026-10-13

### Added

- Tracking scripts support a synchronous `data-before-send` hook to scrub URLs, referrers, titles, and event properties before sending them. A configured scrubber that is missing, throws, or returns an invalid result sends nothing.
- The dashboard assistant can prepare goals, funnels, invitations, email reports, and share links. It asks for missing details and presents a draft for confirmation before using your existing permissions to create anything. MCP tools remain read-only.

### Fixed

- The live visitors modal includes direct traffic in Sources and labels it Direct instead of hiding it. Empty live views explain when there is no recent activity or location data.
- Account settings scroll as one panel, including two-factor setup, and Journeys scrolls its diagram without moving its controls out of view.
- The site comparison table supports sorting by each column and shows site favicons. The site switcher includes a live name and domain search when there are more than seven sites.
- Installation settings explain the optional CMS keys and let you revoke this site's dashboard keys in place. The assistant introduction is shorter, and the element picker explains its tracker requirement and reports blocked pop-ups.
- Goal values explain fixed amounts and event properties. The fixed amount field preserves decimal entry and requires an amount before saving.
- The site switcher keeps keyboard focus outlines visible, and arrow keys navigate every option. Assistant starter questions are more general.
- The All Sites modal has an Add New Site button beside its heading for people who can add sites.

## 0.1.3 - 2026-10-12

### Security

- The assistant's limits hold for questions sent at once. A person's place among their two at a time and thirty an hour is taken before anything else is awaited, and a viewer's daily count is a row of their own for the day, moved only from the number read to the next, so a burst of questions, or several processes on one database, can no longer spend the owner's AI credit past the daily number, and two viewers' counts no longer overwrite each other.
- A service's redirect to another origin is refused, in every language and in the WordPress, Drupal, and Craft plugins, with the code `redirect_refused`, before anything is sent there. Only the `Authorization`, `Proxy-Authorization`, and `Cookie` headers were dropped before, so Anthropic's `x-api-key`, Brevo's `api-key`, and Postmark's `x-postmark-server-token` went on to the new origin, and a 307 or 308 took the email or the conversation with them. A redirect from https to http counts as another origin. A redirect on the same origin is followed as before.
- A six-digit code or a recovery code is accepted once, even when two processes, or two `Accounts` on one database, check it at the same moment. The database takes the code only if no check since has used that step or a later one, or only if the recovery codes are still the ones read, so it no longer depends on a lock SQLite and D1 do not have.
- Location headers from a hosting platform (Cloudflare's `cf-ipcountry`, `cf-region-code`, and `cf-ipcity`, Netlify's `x-nf-geo`, and Vercel's `x-vercel-ip-country` and the rest) are believed only when `trustProxy` is on, as the forwarded address is. With it off, a client could write them itself, and the configured location lookup answers instead. `trustProxy` is still on by default. The WordPress, Drupal, and Craft plugins, which run with it off, still believe Cloudflare's for a connection from Cloudflare's own addresses, and Drupal also for one from a reverse proxy its settings trust.
- A service's request (the AI assistant's API, every HTTP mail service, and a mail webhook) connects to the address that was checked, on every hop, rather than having the name looked up again after the check, and no proxy from the environment looks it up for it. A name that cannot be looked up is refused, where it was let through before. Addresses on this computer and private networks are still allowed, for local models and mail relays. On a runtime with no resolver, such as Cloudflare Workers, only the name is checked, as before.

### Fixed

- Changing a site in the dashboard checks every field, its domains included, before it changes anything, so a change refused for a bad or taken domain no longer shortens how long visits are kept, deleting the older ones, or clears the days built in the old timezone. Visits are pruned only once the change is saved.
- Answers from an AI model's API, its list of models, a mail service's error, a link domain's check, and a connected install's live visitors are read only so far (4 MiB for a model and an install, 64 KiB for an error, 16 KiB for a check), and a body nobody reads is let go, so a service that answers without end cannot fill memory.
- The keys Runlight makes on first use and keeps in the database (the OAuth client key, the goal picker's and the embedded dashboard's signing keys, and a site's agents key) are written only if none is there yet, and every request reads back the one written first, so requests arriving together no longer overwrite each other's key and leave what was signed with the others invalid.
- The standalone server makes its secret in the data folder whole in a file of its own and links it into place, so two servers starting at once on one folder agree on it, and a secret file read empty or short is read again for a moment and then refused, never used. It stays readable only by its user.
- A chart over a long range with an interval too fine for it, such as hours over 40 days or days over 20 years, is counted at the next interval that fits (hours up to 744, and days, weeks, or months up to 1,000), which `range.interval` reports, rather than putting the rest of the range into its last point. Every point follows the interval's calendar boundaries, and only the first and last can be partial. A range of more than 1,000 months is refused with `range_bad`.

## 0.1.2 - 2026-10-12

### Security

- Requests to a service someone set up (the AI assistant's API, every HTTP mail service, and a mail webhook) follow redirects by hand, at most five, and check each one against link-local and cloud metadata addresses, so a redirect can no longer lead to a metadata service. A refused address answers `address_refused`. The public `refuseMetadata` helper is gone from the assistant in PHP, Python, Ruby, Go, Java, .NET, and Rust, since the fetch checks every hop itself.
- A fetch pinned to the address Runlight checked never goes out unpinned: TypeScript gives Node's https its own agent, so an environment proxy cannot look the name up again, and PHP's `CurlFetcher` and the other languages' fetchers refuse a pin they cannot apply, a pin for another host, or a redirect to an unpinned host, and ignore environment proxies for pinned requests. The WordPress, Drupal, and Craft fetchers refuse a transport or proxy that would skip the pin, and follow redirects by hand.
- The goal picker no longer gives the tracked site's tab a handle on the dashboard, which let any script on the site send the dashboard tab somewhere else. The dashboard opens the site cut off from itself, and the picker sends its choice to a relay page at `pick-return` under the dashboard's own address, in the fragment so it never reaches a server. The picker's ticket names that page and a nonce, signed, and the page hands the choice to the dashboard tab that made the nonce over a channel only that origin's pages share. A hub picking on a site whose own install is older asks for that install to be updated first.

### Fixed

- Connect works against a Runlight whose one site lists no domains, which counts any host: its consent page offers that site instead of asking to add one.
- Waiting for another process creating or upgrading the tables has a limit. After 30 seconds a request answers 503 with the code `tables_busy` and `Retry-After: 30`, and a tracker hit waits at most 10 seconds for the tables and is then dropped, so requests no longer pile up behind a long index build. On Postgres, an index left unusable is rebuilt under its own name when the table prefix itself starts `rl_`.
- A new SQLite file is readable and writable by its owner and group (0660), and a folder Runlight makes for it by its owner and group (0770), in every language and in the WordPress plugin, so a cron job or CLI command running as another user of the same group can still open it. PHP and the WordPress plugin made them 0600 and 0700, and the other languages left them to the umask.
- Java's app mailer answers an empty `via` rather than `null`, Rust refuses `mail` and `app_mailer` set together as Go does, and an app mailer in Rust that returns `runlight::Error::Mail` has its error passed on as it is.
- Running inside Craft with `trustedHosts` left at its default, which believes forwarded headers from anyone, the plugin works out each visitor's address itself, as the WordPress plugin does. A site that sets `trustedHosts` gets Craft's own answer.
- The dashboard has words for `mail_url`, `mail_port`, `busy`, and `tables_busy` in every language, and the `mail_service` refusal says the service is not offered here.
- The dashboard has words for `embed_token`, `embed_origin`, `embed_host`, and `token_embed_only` in every language, so a refused dashboard key says what to do in the dashboard's language.
- The prompt to copy for a custom link domain in Settings, Custom domains covers every language and framework Runlight runs in, from Next.js and Express to Laravel, Django, Rails, Go, Spring Boot, ASP.NET Core, Phoenix, and axum, and says no code is needed for a standalone server.
- The dashboard's Powered by Runlight link opens in a new tab everywhere, so it works inside a CMS's admin too.
- Removing a saved mail service in Settings, Email service says why when it fails, and an app's mailer is shown with its sender's name.
- A broken percent escape in a path, such as `%E0`, answers as an unknown goal, share, site, link domain, or short link (a 404) instead of an internal error.
- On a link domain, `/go/<name>` is a 404 like any other path with no link of that domain's, in the standalone server of every language that has one too, which redirected it to any site's link of that name.
- In Laravel and Symfony, the `/go/{slug}` route through `HttpFoundation::handle` raises the framework's own not-found for a short link nobody has, so the app's 404 page answers it, as it does behind `ShortLinks`.
- .NET: `MapRunlight()` inside `UseEndpoints` on a Startup-style host answers link domains, which it left to the app before. On an endpoint builder that reaches no middleware at all it refuses to start and says to use `UseRunlight()`.
- Elixir sorts names the way TypeScript does with punctuation in them, such as `a-b` and `a_b`, and reads a whole number past 2^53 in a location database as its decimal text, as the other languages do.

### Added

- The WordPress plugin runs Runlight inside WordPress: activate it, choose that on its setup screen, and the site is counted, with the dashboard at `/runlight` on the site for anyone who can manage options, AI agents recorded on the server, and the hourly check on WordPress's cron. The numbers go in WordPress's own MySQL 8.0.20 or MariaDB 11.4 database, through `$wpdb`, in tables named after WordPress's table prefix such as `wp_rl_events`, unless tables named that way are already there and are not Runlight's, or else in a SQLite file in uploads, which each site in a network always uses. Deleting the plugin drops those tables by name, and on a network removes what it kept for every site. Countries can come from DB-IP's free data, downloaded once a month when turned on. Sending to a Runlight elsewhere is the other choice in its settings. The plugin carries the PHP package at `vendor/runlight/runlight`, as Composer lays it out, leaving out the parts WordPress never runs, so it passes the plugin directory's checks, and running it this way needs PHP 8.2 with the mbstring and openssl extensions and, without MySQL, sqlite3.
- Running inside WordPress, the plugin works out each visitor's address itself and hands it to Runlight, with `trustProxy` off: the connection's address, unless that is this server or a private network, where the nearest public address in `X-Forwarded-For` counts, and Cloudflare's `CF-Connecting-IP` only from Cloudflare's own addresses. The `runlight_client_ip` filter can change it. It hands Runlight the request without the slashes WordPress adds to `$_SERVER`. It offers no SMTP server in Settings, Email service, since an SMTP plugin covers it and Runlight sends through that plugin. It keeps rate counts and the site's icon in WordPress's object cache, or else in transients, where a minute's counts and the day's key take one each, so nothing piles up in `wp_options` even with WordPress's cron off. It downloads, unpacks, and reads the location data through WordPress's HTTP and filesystem APIs. With plain permalinks it answers at `/index.php/runlight`, which works on every server, and its settings page says so, and says when the hourly check has not run for a day. When wp-admin is served from another address than the site, its Runlight page opens the dashboard in a new tab, since only the site's own address may frame it.
- The Drupal module and the Craft plugin run Runlight inside the CMS too: choose that on their setup screen, and the site is counted, with the dashboard at `/runlight` on the site and under Reports, Runlight in Drupal or the Runlight item in Craft's Control Panel, and short links at `/go/<name>`. The numbers go in the CMS's own Postgres, MySQL 8.0.20, or MariaDB 11.4 database, in tables named after its table prefix such as `craft_rl_events` and marked as that site's, unless tables named that way are already there and are not its own, or else in a SQLite file in Drupal's private files or Craft's `storage`, never in public files. Uninstalling drops those tables by name, and only that site's, even when Craft's storage folder is gone. Drupal opens Runlight's connection through its own database driver, so TLS options and `init_commands` apply, and Craft reads the choice from the database, so it holds on every server, and derives Runlight's secret from its security key. Drupal's Administer Runlight permission owns Runlight and a new View Runlight permission reads it; in Craft, admins and a new Manage Runlight permission own it and See Runlight's numbers reads it. Changes to Runlight are taken only from the site's own pages. Each visitor is counted by the address the CMS works out (Drupal's `reverse_proxy` settings, Craft's `trustedHosts` and `ipHeaders`), with `trustProxy` off, rate counts go in the CMS's cache, notes go to its log, and no environment variable is read. Drupal's cron, or Craft's queue or `php craft runlight/check`, runs the hourly check, and the settings say when it has not run for a day. Both need PHP 8.2, and Composer installs the PHP package with them.
- Drupal keeps where Runlight runs, its address, and both keys in state rather than exported configuration, with `settings.php` overrides still winning, and Craft's Connect writes the keys into `.env` and saves the settings as `$RUNLIGHT_AGENTS_KEY` and `$RUNLIGHT_DASHBOARD_KEY`, so no key reaches a repository. Connect in every plugin shows why a Runlight could not be reached, and treats an address with its default port, such as `https://stats.example.com:443`, as the same address.
- The WordPress, Drupal, and Craft plugins connect to a Runlight with a Connect button: enter its address, allow the connection on its consent page, and the plugin saves the site's id, agents key, and dashboard key itself. This works through a new `cms` OAuth scope, whose token is the site's dashboard key and whose answer also carries the site's agents key. When no site counts the plugin's domain, the consent page offers to add one, where sites are managed in the dashboard.
- A `cms` option on the routes names the CMS that adds the script, such as WordPress, when Runlight runs inside one. The dashboard then opens on its numbers even before the first visit, in place of the welcome with the steps to add the script, Settings, Install says the plugin adds it, and pages on the same origin, the CMS's admin, may show the whole dashboard in a frame. Framed there, every button that opens a modal, sheet, or drawer, such as settings, the assistant, live visitors, a box's full list, map, or journeys, and a link's or goal's report, opens the dashboard in a new tab with it open, on the same site, range, and filters, where there is more room. Filters still open in the frame.
- Settings, Install has a WordPress, Drupal, and Craft section listing every setting the plugins ask for, under the names they use, each with a copy button.
- `mail` can be a mailer of the app's own, `{ send, from, fromName, via }` (in PHP, `send` is a callable taking the message array), such as a CMS's. Unlike a service in code, it is a default: Settings, Email service says reports are sent through it, with a button to use another service instead, and a service saved there takes its place until it is removed. Reports, test emails, invites, and sign-in links go through it, and `GET /api/mail` answers `source: "app"` with an `app` object (`via`, `from`, `fromName`, `replaced`) whenever the app has one. Every language takes it. Go and Rust take it as a field of its own, `AppMailer` and `app_mailer`, and Ruby and Elixir name the sender `from_name`.
- Running inside WordPress, Drupal, or Craft, Runlight sends email through the CMS's own mailer when one is set up: with wp_mail when an SMTP or mail plugin such as WP Mail SMTP or FluentSMTP is active, through Drupal's mail manager when its mailer is not plain PHP `mail()`, or through Craft's mailer when its transport is not Sendmail. Without one, the dashboard asks for a mail service as before.
- A `mailServices` option lists the mail services Settings offers and saves, such as every one but SMTP; `GET /api/mail` lists only those, saving another is refused with `mail_service`, and a service saved earlier that is not in the list counts as none, so the app's mailer sends instead. Every service by default. Every language takes it, as `mail_services` in Python, Ruby, Elixir, and Rust and `MailServices` in Go and .NET.
- PHP: a `cache` option takes a `Runlight\Cache` of the app's own for the small values requests share (rate counts and their daily key, the site's icon, and the once-a-day proxy warning) in place of APCu and files, and `Server\DbIp` takes a `DbIpFiles` that works its folder, so a CMS can keep both in its own storage. PHP's file functions and curl, the defaults, moved to `Scratch`, `MmdbFile`, and `Server\DbIpDisk`, and SMTP's client is loaded only for SMTP.
- Every store, in every language, takes a table prefix in place of `rl_` (`prefix`, or the language's spelling: Go's `Prefixed()` and `NewStoreWithPrefix()`, Rust's `*_with_prefix()` functions, and Java's `prefix` overloads), so two apps sharing a database each keep their own tables, and a store's `tables()` lists them by name. The prefix is up to 32 letters, digits, and underscores, not starting with a digit.
- PHP: a store takes a table prefix in place of `rl_`, as `prefix` in the options of `Stores::sqlite()`, `postgres()`, and `mysql()`, or the second argument of `new SqlStore()` and `Stores::fromDb()`, so two apps sharing a database each keep their own tables, as the WordPress plugin does with WordPress's prefix. Every table and index name, schema check, and upgrade follows it, and `SqlStore::tables()` lists the tables by name for an app removing Runlight. Without one, every name is `rl_` as before.
- PHP: `Runlight\Cms\Connect` is the half of a CMS plugin's Connect button that every plugin shares (the OAuth metadata, the endpoint check, registration, PKCE, the consent page's address, and the token swap), given the CMS's own HTTP client as a Fetcher and its words for each outcome, and `Runlight\Cms\Frame` is the script for the dashboard's frame on an admin page, told the admin's bars by data attributes. The WordPress, Drupal, and Craft plugins use both.
- PHP: `Runlight\Log::to()` sends Runlight's notes, such as a report that could not be sent, somewhere of the app's own in place of PHP's error log, and `Request::fromServer()` reads a request from an array shaped like `$_SERVER`, such as a CMS's unslashed copy of it. `Request::fromGlobals()` reads the superglobals as before.

### Changed

- A short link nobody has on the app's own host is the app's to answer, in every language: middleware hands the request on to the app, and a handler the app routes the link path to answers with the framework's own not found where there is one (chi's NotFound handler, Echo's `ErrNotFound`, Phoenix's `NoRouteError` from `Runlight.Plug.Links`, and a bare 404 from ASP.NET Core's endpoint, for the app's status code pages), so the app's own 404 page shows. A front controller and the standalone server, with no app behind them, still answer the 404 themselves.
- Go: `runlightchi.Mount` after the app's own routes panics with the way to fix it, since chi takes no middleware after a route and a link domain's links then answered only on paths the app does not route. `runlightchi.MountRoutes` adds everything but the link domains, for an app that wraps its router with `rl.LinkDomains`. `LinksHTTP` answers link domains first, and `LinksHTTPOr` hands a slug no link has to a handler of the app's.
- The key for CMS plugins is now called the agents key, and the key for the dashboard in a CMS the dashboard key, in Runlight and in every plugin. The plugins' Observe key field is now Agents key.
- Runlight's tables need MySQL 8.0.20 or later, rather than 8.4, in every language and in the WordPress, Drupal, and Craft plugins, and CI runs the tests on MySQL 8.0 as well. MariaDB still needs 11.4.
- The dashboard key's help says that whoever holds it can read the site's dashboard, so it is kept like a password.
- Ignoring your own visits moved from Settings, Install to Settings, General.
- The WordPress plugin's Runlight menu item sits below the core admin items instead of near the top, as the plugin directory asks.
- In the WordPress, Drupal, and Craft admin, the dashboard's frame grows to the dashboard's full height, so the admin page scrolls like any other instead of the dashboard scrolling inside a frame the size of the window. The dashboard tells the page its height, and the page tells it which part of the frame is on screen, so the filter drawer and other sheets open over that part. A plugin keeps fitting the frame to the window for a Runlight too old to say its height.

## 0.1.1 - 2026-10-10

This release fixes the findings of a full security and code review of every implementation, plugin, and release workflow.

### Security

- Sign-in no longer sends people to another site when the `next` path resolves to one starting `//`, such as `/..//example.com`.
- Sign-in limits and two-factor code limits hold under parallel requests in the PHP, Python, Ruby, Java, and .NET versions, which kept their counts in the database and could be raced past. One-time sign-in links, recovery codes, and two-factor codes are now single use across workers on SQLite too.
- Sign-in counts tries per address across accounts before checking a password, checks only a few passwords at once, and answers `busy` with a 503 past that, so a flood of sign-ins cannot exhaust memory or CPU.
- Counts kept per address no longer hold anything an IP address could be worked out from after a day: the key they are hashed with changes daily and old keys are deleted.
- Tries on a decoy two-factor step no longer count against the real account, so nobody can keep someone else locked out.
- Invites are deleted when the person who sent them is removed or demoted, and accepting one checks that its sender may still invite.
- OAuth codes and connect requests are taken atomically, so a code works once.
- The Elixir, Ruby, and .NET versions turn off MySQL's `NO_BACKSLASH_ESCAPES` mode on every connection, as the TypeScript library does. On a server with that mode on, a tracking hit could otherwise have injected SQL.
- Deeply nested JSON can no longer crash the .NET version, and a JSON object with many keys can no longer tie up the Rust version.
- The Rails engine checks a form posted with `_method` as the POST it is, so it cannot get past the JSON-only rule for changes.
- The dashboard no longer opens to anyone because `MIX_ENV` is unset (Elixir) or the token is `None` (Python, which now uses `runlight.OPEN` for an open dashboard). Ruby asks for a shared secret when accounts are on outside development.
- Imported short links pass the same domain and destination checks as new ones, so an import cannot take over the site's own address.
- Visitor ids from a CSV import are keyed with a secret made for that import and never stored, so a visitor column holding IP addresses or emails cannot be recovered.
- Share links and embedded dashboards keep the number of people here now but no longer get the feed of single visits.
- The assistant's address and the SMTP server refuse link-local and cloud metadata addresses. Embedded dashboards need an https admin origin on its own port, except on localhost. Report links never use an address sent by the person setting them up.
- Outgoing requests are capped while they are read, drop credentials when a redirect changes origin, refuse https to http, and ignore proxy settings that would get around the check on where they connect.
- SQLite databases turn on `secure_delete`, so deleted daily salts do not linger in the file.
- The PHP drop-in refuses to start when its data folder could be downloaded, and its README shows how to deny it in nginx and Caddy. Files Runlight makes are readable by the server's user alone.

### Fixed

- A session cookie that is not valid percent-encoding reads as signed out instead of failing with a 500.
- MCP batches hold at most 20 messages.
- The Go server can no longer crash when work arrives while it waits for background work, and it carries its own time zone data, as the .NET version now does.
- Python closes its database connections, and Java caps its connection pool at ten. A cancelled request in Rust no longer leaves a transaction or lock open in the pool.
- Ruby no longer freezes waiting for a database lock under Rails' query cache, and a Runlight failure no longer breaks the app's own pages.
- The assistant's limits are checked and counted together in the Go, Java, .NET, and Rust versions, and Rust counts them per person.
- The WordPress plugin reports AI agents after the page has been sent, with the right address on sites in a subfolder. Its settings page, and Drupal's, check the Runlight address after they load.
- The Next.js instructions in the dashboard show `middleware.ts` for Next.js 15 and earlier.
- Releases check that the branch matches GitHub before tagging and push the branch and tag together. The Docker image installs exactly what the lockfile names and is started once before it is published.

## 0.1.0 - 2026-10-10

This is Runlight's first release.

### Added

- `@runlight/sdk` is privacy friendly web analytics that runs inside an app you already have. It counts visitors without cookies and without storing anyone's IP address, keeps the numbers in your own SQLite, Postgres, MySQL, MariaDB, Turso, or Cloudflare D1 database, and serves its dashboard at `/runlight` on your own domain. It runs on Node 22 or later, Bun, Deno, and Cloudflare Workers.
- `runlight.sh` is the same code as a server of its own, with one dashboard for any number of sites and sign-in for the people you invite. It starts with `npx runlight.sh`, and the Docker image is `ghcr.io/runlightsh/runlight`.
- `runlight/runlight` is the PHP version of the library, for Laravel, Symfony, or plain PHP on PHP 8.2 or later. It uses the same tables as the TypeScript library, so either one can read the other's database.
- Runlight counts goals and the revenue they bring, funnels, and the paths visits take through a site. It makes short links on your own domains and counts their clicks.
- Runlight emails weekly or monthly reports and shares a read-only dashboard by link.
- An assistant in the dashboard, and an MCP server for AI apps, answer questions about your numbers.
- `runlight` on PyPI is the Python version, for Django, Flask, FastAPI, or any WSGI or ASGI app on Python 3.11 or later, with a standalone server of its own. It answers exactly as the TypeScript library does and shares its tables.
- The `runlight` gem is the Ruby version, a Rails engine with an install generator for Rails 7.2, 8.0, and 8.1, or a Rack app or middleware anywhere else, on Ruby 3.2 or later. It also answers exactly as the TypeScript library does and shares its tables.
- The `runlight.sh/go` module is the Go version, for net/http, chi, Echo, or any router that takes an `http.Handler` on Go 1.25 or later, with a standalone server and a `runlight` command of its own. It answers exactly as the TypeScript library does and shares its tables.
- `runlight` on Hex is the Elixir version, for Phoenix or any Plug app on Elixir 1.18 or later and Erlang/OTP 27 or later, with its tables in your own Ecto repo. It answers exactly as the TypeScript library does and reads and writes the same tables.
- `sh.runlight:runlight` on Maven Central is the Java version, for the JDK's own HTTP server, Tomcat, Jetty, or any Jakarta Servlet 6 container, or Spring Boot 3.5 or 4, on Java 21 or later, with a standalone server of its own. It answers exactly as the TypeScript library does and shares its tables.
- `Runlight` on NuGet is the .NET version, for ASP.NET Core or any other .NET app on .NET 10 or later, with a standalone server that installs as the `runlight` tool. It answers exactly as the TypeScript library does and shares its tables.
- The `runlight` crate is the Rust version, for axum, hyper, or any tokio server that takes a tower service, on Rust 1.88 or later, with its tables in your own database through `runlight-sqlx`, which needs Rust 1.94 or later. It answers exactly as the TypeScript library does and shares its tables.
- Plugins for WordPress, Drupal, and Craft CMS add the script to a site and report the AI agents that read its pages to a Runlight you run elsewhere. With a dashboard key, each one shows the site's read-only dashboard inside the CMS's admin pages.
