=== Runlight ===
Contributors: joncphillips
Tags: analytics, privacy, statistics, ai, cookieless
Requires at least: 6.5
Tested up to: 7.2
Requires PHP: 8.1
Stable tag: 0.10.1
License: GPLv2 or later
License URI: https://www.gnu.org/licenses/gpl-2.0.html

Privacy friendly analytics with no cookies, kept in your own database. Counts visitors and the AI agents that read your site, right inside WordPress.

== Description ==

[Runlight](https://runlight.sh/) is open source web analytics that keeps every number in your own database. It counts visitors, pages, sources, places, devices, campaigns, and conversions without cookies and without keeping anything that could say who a visitor was. It sets no cookies and stores nothing on the visitor's device.

Activate the plugin and choose to run Runlight inside WordPress, with nothing else to set up:

* It adds Runlight's script (under 2 KB gzipped) to every page, and marks 404 pages so broken links show up.
* It leaves out administrators' own visits, if you want.
* It records AI agents such as ChatGPT, Claude, and Perplexity when they fetch your pages to answer someone's question, and crawlers such as GPTBot and ClaudeBot. They run no JavaScript, so no script can see them; the plugin records them on the server, after the page has been sent. A fetch from an address the agent's company publishes shows under the agent's name, and any other shows as claimed.
* The Runlight item in the admin menu shows this site's numbers in wp-admin, and the full dashboard opens at /runlight on your site, for anyone who can manage options.
* Goals, funnels, short links, email reports, and imports from Umami, Bitly, and other services are all in the dashboard.

The numbers stay in this site's database: in Runlight's own tables, named after WordPress's table prefix (such as wp_runlight_events), when the database is MySQL 8.0.20 or MariaDB 11.4 or later, or else in a SQLite file in the uploads folder. Each site in a network keeps a SQLite file of its own.

If you already run Runlight elsewhere, as the standalone server or inside an app, the plugin can send to that one instead. Press Connect in its settings and that Runlight fills them in, so one dashboard covers all your sites.

= Privacy =

The script sets no cookies and stores nothing in the visitor's browser. Runlight counts a visitor with a hash of a daily salt, your site, their IP address, and their user agent; the address and the user agent are never stored, and the salt is deleted after its day is over and the last visit that began that day has ended, at the next visit or hourly check.

= Source code =

The plugin bundles Runlight's own PHP package, runlight/runlight (MIT), at vendor/runlight/runlight, as Composer lays it out, with its built scripts in vendor/runlight/runlight/assets. Their source, and the tools that build them, are at [github.com/runlightsh/runlight](https://github.com/runlightsh/runlight):

* vendor/runlight/runlight/src is the PHP package itself, from packages/php.
* vendor/runlight/runlight/assets/dashboard.js and dashboard.css are the dashboard, built from packages/dashboard.
* vendor/runlight/runlight/assets/tracker.js, picker.js, and pick-return.js are the tracking script, the goal picker, and the picker's relay page, built from packages/tracker.
* vendor/runlight/runlight/assets/world.json is the dashboard's world map: Natural Earth's 1:110m countries (public domain), by way of the world-atlas package, projected by packages/dashboard/scripts/world.mjs.
* composer.json names the package, as Composer would install it into vendor.
* The plugin's own assets/settings.js, assets/frame.js, and assets/dashboard.js are its source, not built.

Running npm install and then npm run build at the top of the repository builds every one of them and copies them into packages/php/assets.

== Installation ==

1. Install and activate the plugin. It opens its setup screen, and nothing is counted until you choose.
2. Press "Run Runlight in this WordPress". Runlight starts counting this site.
3. Open Runlight in the admin menu to see the numbers, or open /runlight on your site for the full dashboard.

To send to a Runlight you run elsewhere instead, choose "Connect to a Runlight you run elsewhere" on the setup screen, enter its address, and press Connect. That Runlight asks you to allow the connection for the site that counts this domain, or offers to add one when its sites are managed in its dashboard, as on the standalone server, and then sends you back with every setting filled in. Connecting needs wp-admin on https. You can also copy the settings by hand from that Runlight's Settings, Install, where they have the same names: Runlight address, Site id, Agents key, and Dashboard key.

Running Runlight inside WordPress needs PHP 8.2 or later with the mbstring and openssl extensions, and either WordPress's database on MySQL 8.0.20 or MariaDB 11.4 or later, which Runlight reaches through WordPress's own connection, or else PHP's sqlite3 extension. Each site in a network always uses a SQLite file, so a network needs sqlite3. The settings page says when something is missing.

With plain permalinks, Runlight answers at /index.php/runlight rather than /runlight, so it works on every server, and the settings page says so.

== Frequently Asked Questions ==

= Does this send my visitors' data to a third party? =

No. Visits are counted in your own WordPress, or in the Runlight you chose, and nowhere else. Only if you add an AI provider's key and ask the assistant a question do the site's totals go to that provider, as External services describes.

= Does Runlight set cookies? =

No. It sets no cookies and stores nothing on the visitor's device. Whether your site needs a consent notice depends on everything else it runs and on where you and your visitors are, so check what applies to your site.

= Where are the numbers? =

In this site's database, unless you chose a Runlight you run elsewhere. The Runlight item in the admin menu shows them, and its Open in Runlight button opens the full dashboard.

= What happens when I delete the plugin? =

Deleting it removes its settings and, when Runlight ran inside WordPress, all of Runlight's numbers: its own tables, each by name, or its folder in uploads. On a network it does this for every site. Deactivating it keeps everything.

= Does it work with page caches? =

Yes. Cached pages still carry the script, so visits are counted. AI agents that fetch a page a cache answers without running WordPress are not recorded.

== External services ==

Running inside WordPress, Runlight fetches one thing on its own: your site's icon. When you open the dashboard, it shows the icon your site's home page links to, which Runlight fetches from your site, or from wherever that link points, sending nothing with the request.

Beyond that, it sends nothing anywhere until you set something up that needs another service. Each of these is off until you turn it on, and each is described where you turn it on.

* Locations: with "Show which countries visitors come from" on, the plugin downloads DB-IP's free country database from download.db-ip.com once a month and keeps it in its folder in uploads. Before each download it reads DB-IP's download page (https://db-ip.com/db/download/ip-to-country-lite) for the checksum the file must match. Nothing is sent with either request, and visitors' addresses are looked up on your server and never sent. DB-IP's data is under CC BY 4.0 (https://db-ip.com/db/lite.php). Terms: https://db-ip.com/tos.php. Privacy: https://db-ip.com/privacy.php.

Email reports: when an SMTP or mail plugin such as WP Mail SMTP is active in WordPress, Runlight sends the reports you ask for, and test emails, with wp_mail, so they go wherever that plugin sends your site's other email. Otherwise, or when you choose one in the dashboard instead, it sends them through the mail service you set up there, with the key you enter. A report holds the site's totals for the week or month, and it is sent to the addresses you list, from the address you set, only when a report is due or you send a test. To send through an SMTP server, set it up in an SMTP plugin, which Runlight then uses. The services:

* Amazon SES (email.<region>.amazonaws.com). Terms: https://aws.amazon.com/service-terms/. Privacy: https://aws.amazon.com/privacy/.
* Brevo (api.brevo.com). Terms: https://www.brevo.com/legal/termsofuse/. Privacy: https://www.brevo.com/legal/privacypolicy/.
* MailerSend (api.mailersend.com). Terms: https://www.mailersend.com/legal/terms-of-service. Privacy: https://www.mailersend.com/legal/privacy-policy.
* Mailgun (api.mailgun.net or api.eu.mailgun.net). Terms: https://www.mailgun.com/legal/terms/. Privacy: https://www.mailgun.com/legal/privacy-policy/.
* Mailjet (api.mailjet.com). Terms: https://www.mailjet.com/legal/terms/. Privacy: https://www.mailjet.com/legal/privacy-policy/.
* Postmark (api.postmarkapp.com). Terms: https://postmarkapp.com/terms-of-service. Privacy: https://postmarkapp.com/privacy-policy.
* Resend (api.resend.com). Terms: https://resend.com/legal/terms-of-service. Privacy: https://resend.com/legal/privacy-policy.
* SendGrid (api.sendgrid.com), part of Twilio. Terms: https://www.twilio.com/en-us/legal/tos. Privacy: https://www.twilio.com/en-us/legal/privacy.
* SparkPost (api.sparkpost.com or api.eu.sparkpost.com). Terms: https://www.sparkpost.com/policies/tou/. Privacy: https://www.sparkpost.com/policies/privacy/.
* A webhook: the email goes to the address you enter, which is yours, so its terms are your own.

The assistant: when you set up an AI provider in the dashboard, each question you ask the assistant goes to that provider, with the site's totals and lists it needs to answer it, such as pages, sources, or countries with their counts, and only when you ask. Runlight keeps no IP address or user agent, so none is ever sent. The providers:

* Anthropic (api.anthropic.com). Terms: https://www.anthropic.com/legal/commercial-terms. Privacy: https://www.anthropic.com/legal/privacy.
* OpenAI (api.openai.com). Terms: https://openai.com/policies/services-agreement/. Privacy: https://openai.com/policies/privacy-policy/.
* Google Gemini (generativelanguage.googleapis.com). Terms: https://ai.google.dev/gemini-api/terms. Privacy: https://policies.google.com/privacy.
* OpenRouter (openrouter.ai), which passes the question to the model you pick. Terms: https://openrouter.ai/terms. Privacy: https://openrouter.ai/privacy.
* Ollama and LM Studio run a model on a computer you choose, this server by default (localhost), so the question goes only to the address you enter. Ollama's terms: https://ollama.com/terms, and privacy: https://ollama.com/privacy. LM Studio's terms: https://lmstudio.ai/app-terms, and privacy: https://lmstudio.ai/app-privacy.
* Another OpenAI-compatible service: the question goes to the address you enter, under that service's own terms and privacy policy.

Imports: when you import from one of these in the dashboard, Runlight reads your links, or your visits for Umami, from that service with the key or sign-in you enter, once, and sends nothing else:

* Umami: the address you enter, your own Umami or Umami Cloud. Umami Cloud's terms: https://umami.is/terms, and privacy: https://umami.is/privacy.
* Bitly (api-ssl.bitly.com). Terms: https://bitly.com/pages/terms-of-service. Privacy: https://bitly.com/pages/privacy.
* Dub (api.dub.co). Terms: https://dub.co/legal/terms. Privacy: https://dub.co/legal/privacy.
* Rebrandly (api.rebrandly.com). Terms: https://www.rebrandly.com/terms-conditions. Privacy: https://www.rebrandly.com/privacy-policy.
* Short.io (api.short.io and statistics.short.io). Terms: https://short.io/terms. Privacy: https://short.io/privacy.

Other Runlight installs and link domains, only when you set them up in the dashboard:

* Other installs: when you add another Runlight install to the dashboard, to see its sites beside this one's, Runlight sends the API token you enter, or one you allow on that install's own consent page, to the address you enter, and from then on reads that install's site list and numbers from it with that token while you look at them. Removing the install asks it to delete the token. That install is yours, so its terms are your own.
* Short link domains: when you add a custom domain for short links, Runlight checks it by fetching https://<your domain>/.well-known/runlight-link-domain, a file on that domain, and sends nothing with the request. The domain is yours, so its terms are your own.

Sending to a Runlight you run elsewhere, the plugin talks to that Runlight alone, at the address you enter. You run it yourself, so its terms are your own; Runlight is open source software under the MIT licence, and runlight.sh's terms and privacy policy are at https://runlight.sh/terms/ and https://runlight.sh/privacy/.

* Every page loads Runlight's script from that address. In the visitor's browser, the script sends the page's address, the referring page, the screen size, the browser's language, the page's title, how long it was read, and how far down it was scrolled, with any events you set up. Runlight uses the visitor's IP address and user agent to work out a daily visitor count and never stores them.
* When an AI agent such as ChatGPT or Claude fetches a page and you have entered an agents key, the plugin sends that page's address, the agent's user agent, and the agent's IP address to the same Runlight, from your server. Runlight checks the address against the list the agent's company publishes, keeps only whether it matched, and drops the address.
* When an administrator opens the settings page, or saves it, the plugin asks that address whether it answers as Runlight, to tell you whether it is connected.
* When an administrator presses Connect, the plugin asks that address for its OAuth details and registers this site with it, sending the site's host and the wp-admin address to come back to. The administrator then allows the connection on that Runlight's own page, and on the way back the plugin sends the one-time code it was given and gets this site's id, agents key, and dashboard key, which it saves in its setting.
* When an administrator opens the Runlight page in wp-admin and you have entered a dashboard key, the plugin sends that key and the address wp-admin is served from (its scheme, host, and port) to the same Runlight, from your server, and gets back a ticket that opens the dashboard once. The page then loads the dashboard from that Runlight in a frame, in the administrator's browser.

== Screenshots ==

1. The Runlight page in wp-admin shows the site's visitors, visits, pageviews, bounce rate, and visit duration.
2. Further down are the top pages, the sources and channels, the countries, and the hours when people visit.
3. The AI agents box shows which agents fetched your pages, for a person or as crawlers, beside devices and, once you turn them on, Core Web Vitals.
4. Events, campaigns, short links, and goals are in the same dashboard, with their clicks, conversions, and revenue.
5. The first time, you choose whether Runlight runs in this WordPress or on a Runlight you run elsewhere.
6. The settings page sets what Runlight counts.

== Changelog ==

= Unreleased =
* Nothing changes in the WordPress plugin. This release has fixes for other versions of Runlight, and the plugin keeps the same version number as the rest.

= 0.10.1 =
* A Settings button in the dashboard's footer, beside Export, which opens the same settings as the gear by the site's name. People who may only view do not see it.
* The table of daily totals now has a primary key on MySQL and MariaDB, which some database clusters ask of every table. An existing table is given it the first time this version runs, with its rows kept.

= 0.10.0 =
* Dutch. The dashboard, email reports, and the sign-in and account pages speak Dutch, with Dutch numbers, dates, currencies, and plurals. Pick it in the dashboard's footer, or a WordPress site or browser set to Dutch opens in it. Thanks to huizebruin for the translation.
* Journeys: a column that one visit left now has its own wording for one in every language, where it read as a plural, such as "1 gingen nicht weiter".

= 0.9.0 =
* Paths to a conversion. A goal's sheet lists its newest conversions, and clicking one shows the way that visit got there: the same person's earlier visits that day, where each came from, and the pages and events of each, down to the conversion.
* A goal's totals sit in one panel, each with a line that puts it in proportion, and a rate under 10% shows a decimal, so 0.9% no longer reads as 1%.
* A chart that runs to today no longer looks like a sudden drop. Its line is solid to the last whole day or hour, and the step into the one under way is dotted, with "so far" beside its date in the tooltip.

= 0.8.0 =
* Sign in with Runlight. The Runlight apps for iPhone and Mac can sign in to the Runlight on your WordPress site through your WordPress login, with no token to copy. Only an administrator can allow an app. It signs in as Runlight's owner and stays signed in until you delete it under Settings, MCP & API.
* A manage token can now cover every site, for a script that looks after them all.
* The page where you allow an app fits a phone, with Allow on top, and fields keep to 16px text on touch screens so a phone no longer zooms in.
* Fixed: connecting an app or a hub while signed out of WordPress ended on "This app is not registered" after signing in.
* Fixed: a signed-in user who is not an administrator was shown the login form again and again, and now sees that only an administrator can open Runlight.

= 0.7.0 =
* Core Web Vitals. Turn on Measure Core Web Vitals under Settings, Core Web Vitals, and the tracker measures LCP, INP, CLS, FCP, and TTFB in visitors' browsers, the way Google's web-vitals library does, and keeps one set of numbers per page load. A Core Web Vitals box on the Runlight page shows the share of page loads good on LCP, INP, and CLS at once, Google's verdict for the site, and a tile for each vital that opens it in full, with its slowest pages and countries. While it is on, the tracker grows from 2.0 kB to 2.7 kB gzipped, and the snippet stays the same. It is off by default.
* The live view (here now) has a map with a dot for each place people are in now, a Devices tab, and the browser and device on each line of the feed.
* The Runlight page has a refreshed design, in light and dark, and the Settings sidebar links to the docs in the dashboard's language.
* Visits with no source read Direct in Sources, Referrers, and a goal's sources, as the Channels tab already called them. They read "(none)" before.
* Export says it is exporting until a busy site's ZIP starts to download, and a failure shows beside the button instead of at the top of the page.
* A HEAD request for the tracker script gets the same answer as a GET, so uptime monitors and link checkers no longer report it missing. Visitors were never affected.

= 0.6.2 =
* Security: the AI Assistant drafts an email report only to an address you typed in the chat. Page titles, referrers, and event properties are written by your visitors and reach the assistant as data, so an address that came from them is never used.
* Security: test emails and report samples can no longer be used to send mail without end. A site sends at most 20 of them in an hour, and a sample waits a minute for the whole site, not for each report.
* Security: revenue from an event property counts only amounts from 0 up to a billion, so a visitor cannot send a negative or huge amount to change a goal's revenue. This covers amounts stored before too.

= 0.6.1 =
* Maintenance release for the Java library. Nothing changes in how the WordPress plugin works.

= 0.6.0 =
* Import your visit history from Plausible. On the Runlight page, under Settings, Import, Visits, choose the ZIP from Plausible's Export data. It is read in your browser, and nothing shows in your reports until you have reviewed it and kept it. A kept import can be rolled back with one click, and only days before your site's first visit in Runlight are taken, so nothing is counted twice.
* A new setting under Settings, Data honours Global Privacy Control and Do Not Track, dropping every visit from a browser that sends either. It is off unless you turn it on, since Runlight keeps nothing that identifies anyone.
* Campaigns has a button that builds a campaign link with its UTM source, medium, and campaign, ready to copy. The ones your site has seen are offered as you type, so each keeps one spelling.
* The dashboard's Portuguese is now Portugal's, with Portugal's number and date formats.
* Email reports read better after a period with no visitors, and a monthly report compares with "in August" where it said "August".
* Who is on the site now lists each visitor once, on the page they are reading, so the pages, sources, and countries add up to the count above them.

= 0.5.6 =
* Some nginx setups, WordPress's own example among them, answer every address ending in .js or .css themselves, so Runlight's script and the dashboard's files were not found, nothing was counted, and the dashboard was blank. The plugin now checks that its script loads, and when it does not, the settings page, the Runlight page, and Site Health say so, with the nginx rule that fixes it, written for your site's path.

= 0.5.5 =
* Released with Runlight 0.5.5.

= 0.5.4 =
* Released with Runlight 0.5.4.

= 0.5.3 =
* Once Runlight is set up, a short thank you above the dashboard, and at the foot of the settings page, links to a review on WordPress.org and to a star on GitHub. Its X closes it for you on both pages. Closed within 14 days of first showing, it comes back once from then, and closed after that it never shows again. It never shows as a notice elsewhere in the admin.
* Connecting Claude (or another MCP client) to Runlight through OAuth now asks only to read your stats. It used to show the page for connecting a CMS plugin, offering to make a new site for the app.

= 0.5.2 =
* Maintenance release with a new install option for the standalone Runlight server. Nothing changes in how the WordPress plugin works.

= 0.5.1 =
* In the dashboard, a funnel step with a long page path wraps onto a second line instead of running past the edge of the Conversions card.
* For a viewer, the Conversions box sits beside the Links box again instead of taking the whole row.
* Picking a language in a dashboard left open across an upgrade no longer says "Could not load" the language.

= 0.5.0 =
* When a Runlight elsewhere does not answer, AI agent reports pause for a minute, where each request used to wait on it.
* An AI agent is recorded only for a page that was served, not for a missing page, a redirect, or an error.
* The site keeps answering its own pages while Runlight's database is down.
* Pages a browser loads ahead of time are counted only once they are shown, and a page that keeps its filters in the query string no longer counts a pageview for each change.
* An account kept to one site can no longer change that site's domains with a malformed request, and sign-in and OAuth requests are capped in size.
* Short link clicks and AI agent fetches are rate limited, as visits are.

= 0.4.3 =
* Maintenance release with a fix for Express apps using the Runlight library. Nothing changes in how the WordPress plugin works.

= 0.4.2 =
* Visits are counted on hosts that run ModSecurity with the OWASP Core Rule Set, as many shared hosts do. The script sent each visit in a form that rule set refuses, so those sites recorded nothing; it now sends visits to your own site as JSON, which it accepts.

= 0.4.1 =
* Maintenance release with a fix for the Drupal module. Nothing changes in how the WordPress plugin works.

= 0.4.0 =
* AI agents are checked against the addresses their companies publish (OpenAI, Anthropic, Perplexity, Mistral, DuckDuckGo, and Common Crawl). A fetch from a listed address shows under the agent's name, and any other shows as claimed, such as "GPTBot (claimed)". The address is compared, then dropped; only whether it matched is kept.
* The AI agents panel explains each group in a small "?" tip: a live fetch is an assistant reading the page to answer someone, and a crawl is collected for training or a search index.
* With filters applied, the dashboard keeps them in a bar along the top once you scroll past the numbers, so you can change or clear them without scrolling back up.

= 0.3.3 =
* Released with Runlight 0.3.3.

= 0.3.2 =
* Maintenance release with updated dependencies. Nothing changes in how the plugin works.

= 0.3.1 =
* Fixed the Connect button, which stopped with an error before reaching your Runlight. The address it sends you back to now carries a WordPress nonce too.
* Changes made in the dashboard at /runlight, and on its consent page for AI apps, now need a WordPress nonce and must come from your site's own pages.
* Renamed Runlight's tables from wp_rl_ to wp_runlight_ (after your table prefix). Existing tables and their indexes are renamed the first time the new version runs.
* Every value in Runlight's SQL now goes through $wpdb->prepare(), its script is added with wp_enqueue_script(), and its files are written through WordPress's filesystem API.
* Email reports draw the Runlight logo in HTML instead of loading an image from runlight.sh.

= 0.3.0 =
* Updated the bundled Runlight library to 0.3.0. Outbound link and File download events keep the link without its query string or fragment, and a funnel over more than 100,000 visits counts the newest 100,000.
* Fixed a hit tried again after the database was busy counting twice in its visit.
* Refused more IPv6 forms of private addresses where a fetch must reach the public internet.

= 0.2.0 =
* Released with Runlight 0.2.0, whose new ClickHouse support is for the standalone server. Nothing in the plugin changed.

= 0.1.8 =
* Fixed share links and embedded dashboards when the plugin runs Runlight itself. Since 0.1.7 everyone but a signed-in admin was refused.
* Wrote database values to suit a MySQL server set to NO_BACKSLASH_ESCAPES, reading the mode from WordPress's own connection.
* Honoured the X-Forwarded-Proto header behind a proxy.
* Updated the bundled Runlight library to 0.1.8, with shorter-lived daily salts, stronger password hashing, faster reports on big sites, and dashboard accessibility fixes.

= 0.1.7 =
* Sanitized and validated request fields before passing them to Runlight.
* Loaded dashboard and settings scripts from files with WordPress-encoded settings.
* Sanitized the connection address directly when reading the submitted form.

= 0.1.6 =
* Updated the bundled Runlight library to 0.1.6. Includes the dashboard, account-security, and database migration improvements from 0.1.5.

= 0.1.5 =
* Updated the bundled Runlight library to 0.1.5.
* Improved dashboard loading states, Campaigns tabs, and the Goals and Funnels shortcuts.
* Clarified server-side AI agent reporting in the dashboard.
* Fixed account migrations when reopening databases with custom table prefixes.
* Improved account security and site-scoped access in the bundled library.

= 0.1.4 =
* Released with Runlight 0.1.4.

= 0.1.3 =
* Changing a site in Runlight's dashboard checks every field before it changes anything, so a change refused for a bad or taken domain no longer shortens how long visits are kept or deletes older ones.
* A mail service, mail webhook, or AI assistant that redirects to another address is refused before anything is sent there, so its key and the message never leave for a server you didn't choose.
* Those requests connect to the address Runlight checked, so a name that changes between the check and the connection can't lead them to a cloud metadata address.
* The AI assistant's limits hold when questions are sent all at once, so a viewer can't go past the daily limit.
* Behind Cloudflare, countries still come from Cloudflare's headers, now only for requests that came through Cloudflare's own addresses.
* Answers from AI models, mail services, and link domains are read only up to a sensible size.
* A chart over a long range with an interval too fine for it moves up to the next interval that fits, instead of lumping the rest of the range into its last point.

= 0.1.2 =
* Runlight can run inside WordPress. Choose it on the setup screen and the site is counted, with the dashboard in wp-admin and at /runlight on the site, and the numbers in WordPress's database, in tables named after its prefix such as wp_rl_events, or in a SQLite file in uploads. It needs PHP 8.2.
* Running inside WordPress, Runlight counts each visitor by the address the connection came from, and believes X-Forwarded-For only from a proxy on this server or a private network, and Cloudflare's header only from Cloudflare. The runlight_client_ip filter can change it.
* Countries can come from DB-IP's free data, downloaded once a month when you turn it on.
* Email reports go through wp_mail when an SMTP or mail plugin is active.
* A Connect button fills in the site id, agents key, and dashboard key from a Runlight you run elsewhere, once you enter its address, and says why when it cannot reach it.
* The observe key is now called the agents key.
* The dashboard in wp-admin grows to its full height, and the Runlight menu item sits below the core items.
* Deleting the plugin on a network removes what it kept for every site, and drops only Runlight's own tables, each by name.

= 0.1.1 =
* AI agents are reported after the page has been sent, so they never wait on Runlight, and sites in a subfolder report the right address.
* The settings page checks the Runlight address after it loads.
* On a network, only network admins can change the Runlight address.

= 0.1.0 =
* First release: the script, administrators left out, 404s marked, AI agents reported, and the dashboard in wp-admin.
