# Release Notes for Runlight

## 0.10.2 - 2026-12-31

### Changed
- Nothing changes in the Craft plugin. This release has fixes for other versions of Runlight, and the plugin keeps the same version number as the rest.

## 0.10.1 - 2026-12-23

### Added
- A Settings button in the dashboard's footer, beside Export, which opens the same settings as the gear by the site's name. People who may only view do not see it.

### Fixed
- The table of daily totals now has a primary key on MySQL and MariaDB, which some database clusters ask of every table. An existing table is given it the first time this version runs, with its rows kept.

## 0.10.0 - 2026-12-21

### Added
- Dutch. The dashboard, email reports, and the sign-in and account pages speak Dutch, with Dutch numbers, dates, currencies, and plurals. Pick it in the dashboard's footer, or a control panel or browser set to Dutch opens in it. Thanks to huizebruin for the translation.

### Fixed
- Journeys: a column that one visit left now has its own wording for one in every language, where it read as a plural, such as "1 gingen nicht weiter".

## 0.9.0 - 2026-12-13

### Added
- Paths to a conversion. A goal's sheet lists its newest conversions, and clicking one shows the way that visit got there: the same person's earlier visits that day, where each came from, and the pages and events of each, down to the conversion.

### Changed
- A goal's totals sit in one panel, each with a line that puts it in proportion, and a rate under 10% shows a decimal, so 0.9% no longer reads as 1%.
- A chart that runs to today no longer looks like a sudden drop. Its line is solid to the last whole day or hour, and the step into the one under way is dotted, with "so far" beside its date in the tooltip.

## 0.8.0 - 2026-12-06

### Added
- Sign in with Runlight. The Runlight apps for iPhone and Mac can sign in to the Runlight in Craft through your control panel login, with no token to copy. Only an admin can allow an app. It signs in as Runlight's owner and stays signed in until you delete it under Settings, MCP & API.
- A manage token can now cover every site, for a script that looks after them all.

### Changed
- The page where you allow an app fits a phone, with Allow on top, and fields keep to 16px text on touch screens so a phone no longer zooms in.

## 0.7.0 - 2026-12-06

### Added
- Core Web Vitals. Turn on **Measure Core Web Vitals** under Settings, Core Web Vitals, and the tracker measures LCP, INP, CLS, FCP, and TTFB in visitors' browsers, the way Google's web-vitals library does, and keeps one set of numbers per page load. A **Core Web Vitals** box on the dashboard shows the share of page loads good on LCP, INP, and CLS at once, Google's verdict for the site, and a tile for each vital that opens it in full, with its slowest pages and countries. While it is on, the tracker grows from 2.0 kB to 2.7 kB gzipped, and the snippet stays the same. It is off by default.
- The live view (**here now**) has a map with a dot for each place people are in now, a Devices tab, and the browser and device on each line of the feed.
- The dashboard has a refreshed design, in light and dark, and the Settings sidebar links to the docs in the dashboard's language.

### Fixed
- Visits with no source read Direct in Sources, Referrers, and a goal's sources, as the Channels tab already called them. They read "(none)" before.
- Export says it is exporting until a busy site's ZIP starts to download, and a failure shows beside the button instead of at the top of the page.
- A HEAD request for the tracker script gets the same answer as a GET, so uptime monitors and link checkers no longer report it missing. Visitors were never affected.

## 0.6.2 - 2026-11-29

### Security
- The AI Assistant drafts an email report only to an address you typed in the chat. Page titles, referrers, and event properties are written by your visitors and reach the assistant as data, so an address that came from them is never used.
- Test emails and report samples can no longer be used to send mail without end. A site sends at most 20 of them in an hour, and a sample waits a minute for the whole site, not for each report.
- Revenue from an event property counts only amounts from 0 up to a billion, so a visitor cannot send a negative or huge amount to change a goal's revenue. This covers amounts stored before too.

## 0.6.1 - 2026-11-28

### Changed
- Updated the Runlight library to 0.6.1, a maintenance release for the Java library. Nothing changes in how the Craft plugin works.

## 0.6.0 - 2026-11-28

### Added
- Import your visit history from Plausible. In the Runlight dashboard, under Settings, Import, Visits, choose the ZIP from Plausible's Export data. It is read in your browser, and nothing shows in your reports until you have reviewed it and kept it. A kept import can be rolled back with one click, and only days before your site's first visit in Runlight are taken, so nothing is counted twice.
- A new setting under Settings, Data honours Global Privacy Control and Do Not Track, dropping every visit from a browser that sends either. It is off unless you turn it on, since Runlight keeps nothing that identifies anyone.
- Campaigns has a button that builds a campaign link with its UTM source, medium, and campaign, ready to copy. The ones your site has seen are offered as you type, so each keeps one spelling.

### Changed
- The dashboard's Portuguese is now Portugal's, with Portugal's number and date formats.

### Fixed
- Email reports read better after a period with no visitors, and a monthly report compares with "in August" where it said "August".
- Who is on the site now lists each visitor once, on the page they are reading, so the pages, sources, and countries add up to the count above them.

## 0.5.6 - 2026-11-27

### Changed
- Released with Runlight 0.5.6.

## 0.5.5 - 2026-11-26

### Changed
- Released with Runlight 0.5.5.

## 0.5.4 - 2026-11-26

### Changed
- Released with Runlight 0.5.4.

## 0.5.3 - 2026-11-25

### Added
- Once Runlight is set up, a short thank you above the dashboard, and at the foot of the settings page, links to a review in the Craft Plugin Store and to a star on GitHub. Its X closes it for you on both pages. Closed within 14 days of first showing, it comes back once from then, and closed after that it never shows again. Uninstalling removes those times with everything else.

### Fixed
- Connecting Claude (or another MCP client) to Runlight through OAuth now asks only to read your stats. It used to show the page for connecting a CMS plugin, offering to make a new site for the app.

## 0.5.2 - 2026-11-22

### Changed
- Updated the Runlight library to 0.5.2, a maintenance release with a new install option for the standalone server. Nothing changes in how the Craft plugin works.

## 0.5.1 - 2026-11-21

### Fixed
- In the dashboard, a funnel step with a long page path wraps onto a second line instead of running past the edge of the Conversions card.
- For a viewer, the Conversions box sits beside the Links box again instead of taking the whole row.
- Picking a language in a dashboard left open across an upgrade no longer says "Could not load" the language.

## 0.5.0 - 2026-11-15

### Security
- Changes in the dashboard need the signed-in person's CSRF token and a request that says it comes from the site.
- A key typed into the settings is no longer shown in the page. Leave the field blank to keep it.
- Includes the Runlight library's fixes from its review: a request address starting with two slashes can no longer name another host, sign-in and OAuth requests are capped in size, and short link clicks and AI agent fetches are rate limited.

### Fixed
- A site template under /go still shows when no short link has that name.
- An AI agent is recorded only for a page that was served, not for a missing page, a redirect, or an error.
- The site keeps answering its own pages while Runlight's database is down.
- Pages a browser loads ahead of time are counted only once they are shown, and a page that keeps its filters in the query string no longer counts a pageview for each change.

## 0.4.3 - 2026-11-10

### Changed
- Updated the Runlight library to 0.4.3, a maintenance release with a fix for Express apps. Nothing changes in how the Craft plugin works.

## 0.4.2 - 2026-11-10

### Fixed
- Visits are counted on hosts that run ModSecurity with the OWASP Core Rule Set, as many shared hosts do. The script sent each visit in a form that rule set refuses, so those sites recorded nothing; it now sends visits to your own site as JSON, which it accepts.

## 0.4.1 - 2026-11-09

### Changed
- Updated the Runlight library to 0.4.1, a maintenance release with a fix for the Drupal module. Nothing changes in how the Craft plugin works.

## 0.4.0 - 2026-11-09

### Added
- AI agents are checked against the addresses their companies publish (OpenAI, Anthropic, Perplexity, Mistral, DuckDuckGo, and Common Crawl). A fetch from a listed address shows under the agent's name, and any other shows as claimed, such as "GPTBot (claimed)". The plugin now sends the agent's address with each fetch it reports; Runlight compares it, then drops it, keeping only whether it matched.
- With filters applied, the dashboard keeps them in a bar along the top once you scroll past the numbers, so you can change or clear them without scrolling back up.

### Changed
- The AI agents panel explains each group in a small "?" tip: a live fetch is an assistant reading the page to answer someone, and a crawl is collected for training or a search index.

## 0.3.3 - 2026-11-06

### Changed
- Released with Runlight 0.3.3.

## 0.3.2 - 2026-10-26

### Changed
- Updated the Runlight library to 0.3.2, a maintenance release with updated dependencies. Nothing changes in how the plugin works.

## 0.3.1 - 2026-10-26

### Changed
- Updated the Runlight library to 0.3.1. Email reports draw the Runlight logo in HTML instead of loading an image from runlight.sh.

## 0.3.0 - 2026-10-24

### Changed
- Updated the Runlight library to 0.3.0. Outbound link and File download events keep the link without its query string or fragment, and a funnel over more than 100,000 visits counts the newest 100,000.

### Fixed
- A hit tried again after the database was busy no longer counts twice in its visit.

### Security
- Fetches that must reach the public internet refuse more IPv6 forms of private addresses.

## 0.2.0 - 2026-10-18

### Changed
- Released with Runlight 0.2.0, whose new ClickHouse support is for the standalone server. Nothing in the plugin changed.

## 0.1.8 - 2026-10-16

### Changed
- Updated the Runlight library to 0.1.8, with shorter-lived daily salts, stronger password hashing, faster reports on big sites, and dashboard accessibility fixes.

### Fixed
- Each MySQL connection drops `NO_BACKSLASH_ESCAPES`, so values are written correctly on a server set to that mode.

## 0.1.7 - 2026-10-15

### Changed
- Released with Runlight 0.1.7.

## 0.1.6 - 2026-10-14

### Changed
- Updated the Runlight library to 0.1.6, keeping the dashboard, account-security, and database migration improvements from 0.1.5.

## 0.1.5 - 2026-10-14

### Changed
- Updated the bundled Runlight library to 0.1.5, including account security, site-scoped access, and prefixed-table migration fixes.
- Improved dashboard loading states, Campaigns tabs, Goals and Funnels shortcuts, and AI agent reporting guidance.

## 0.1.4 - 2026-10-13

### Changed
- Released with Runlight 0.1.4.

## 0.1.3 - 2026-10-12

### Security
- A mail service, mail webhook, or AI assistant that redirects to another address is refused before anything is sent there, so its key and the message never leave for a server you didn't choose.
- Those requests connect to the address Runlight checked, so a name that changes between the check and the connection can't lead them to a cloud metadata address.
- The AI assistant's limits hold when questions are sent all at once, so a viewer can't go past the daily limit.
- Behind Cloudflare, countries still come from Cloudflare's headers, now only for requests that came through Cloudflare's own addresses.

### Fixed
- Changing a site in Runlight's dashboard checks every field before it changes anything, so a change refused for a bad or taken domain no longer shortens how long visits are kept or deletes older ones.
- Answers from AI models, mail services, and link domains are read only up to a sensible size.
- A chart over a long range with an interval too fine for it moves up to the next interval that fits, instead of lumping the rest of the range into its last point.

## 0.1.2 - 2026-10-12

### Added
- Runlight can now run inside your Craft site, with its numbers in Craft's database (Postgres, MySQL 8.0.20, or MariaDB 11.4 or later) or else in a SQLite file under `storage/runlight`, its dashboard under Runlight in the Control Panel and at `/runlight/` on the site, and short links at `/go/<name>`. Its tables are named after Craft's table prefix, such as `craft_rl_events`, and marked as this install's, and tables of those names that are someone else's, such as a standalone Runlight's, are left alone. The choice is read from the database and the storage folder, so it holds on every server and through every deploy, and the secret Runlight signs with comes from Craft's security key.
- Two permissions, under Users, Permissions, Runlight: See Runlight's numbers, and Manage Runlight, which with admins owns Runlight in your site. Changes are taken only from the site's own pages.
- Running in your site, Runlight counts each visitor by the address the connection came from, believing X-Forwarded-For only from a proxy on this server or a private network and Cloudflare's header only from Cloudflare, until you set Craft's `trustedHosts`, when it takes the address Craft works out from that and `ipHeaders`. It keeps its rate counts in Craft's cache. It reads no environment variables of its own, and its notes go to Craft's log.
- A setup screen, shown once the plugin is installed, to choose where Runlight runs: in this Craft site with one press, or on a Runlight you run elsewhere. Nothing is counted until you choose.
- A Locations setting, with Runlight in your site, shows visitors' countries from DB-IP's free data, downloaded once a month.
- `php craft runlight/check` runs Runlight's hourly upkeep for a cron job; without one, a visit to the site queues it in Craft's queue once an hour, unless one is still waiting. The settings say when it has not run for a day.
- Uninstalling drops Runlight's tables, each by name and only this install's, even when its folder under `storage` is gone, and removes the folder.
- A Connect button under the Runlight address in the settings. It asks your Runlight to pick this site, then fills in the site id and both keys, so nothing needs copying. It writes the keys into `.env` as `RUNLIGHT_AGENTS_KEY` and `RUNLIGHT_DASHBOARD_KEY` and saves the settings as those variables, so project config holds no key.
- With Runlight in your site, email reports go through Craft's own mailer when its email settings use a transport other than Sendmail, such as SMTP. Runlight's dashboard can still pick another mail service, and go back to Craft's.

### Changed
- The plugin needs the runlight/runlight package, which Composer installs with it.
- The observe key is now called the agents key, as Runlight calls it, and each setting says where in Runlight it is shown.
- The dashboard in the Control Panel grows to its full height, so the page scrolls like any other, and its sheets open over the part on screen.
- While a Runlight elsewhere does not answer, reports of AI agent fetches pause for a minute, so a server that is down never ties up PHP once for every fetch.

## 0.1.1 - 2026-10-10

### Changed
- Typed keys are hidden like passwords in the settings, while keys that name an environment variable still show.
- The dashboard is framed for the Control Panel's own address, so it works behind a proxy that ends HTTPS.

## 0.1.0 - 2026-10-10

### Added
- The plugin adds Runlight's script to every front-end page and marks 404 pages.
- Control Panel users' own visits can be left out of the count, and the pages they see without the script are kept out of Blitz and other caches.
- AI agents such as ChatGPT and Claude that fetch your pages are reported to Runlight after the page has been sent, and under PHP-FPM or LiteSpeed after the connection has closed, so they never wait on it there.
- The address, site id, and keys may each name an environment variable, and saved keys are cleared when the Runlight address changes, so they are never sent to another server.
- A Runlight item in the Control Panel shows the site's dashboard, read-only, once a dashboard key is set, with a link to open it in your Runlight.
