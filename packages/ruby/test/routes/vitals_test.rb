# frozen_string_literal: true

require "test_helper"
require_relative "make"

# vitals.test.ts, ported: Core Web Vitals from the setting through the tracker and the hits to the report, on
# every database, and the live map's cities in realtime.
class RoutesVitalsTest < RoutesTestCase
  Json = Runlight::Json
  Request = Runlight::Http::Request
  Vitals = Runlight::Vitals
  CHROME_MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36"
  SAFARI_IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"

  def test_percentiles_are_the_nearest_rank_as_googles_are_and_bars_break_on_googles_lines
    loads = [1000, 2000, 3000, 4000].map { |value| { "value" => value, "n" => 1 } }
    assert_equal 2000, Vitals.percentile(loads, 0.5)
    assert_equal 3000, Vitals.percentile(loads, 0.75)
    assert_equal 4000, Vitals.percentile(loads, 0.9)
    assert_nil Vitals.percentile([], 0.75)
    assert_equal 100, Vitals.percentile([{ "value" => 500, "n" => 3 }, { "value" => 100, "n" => 1 }], 0.25), "sorted before it is read"
    %w[lcp inp cls fcp ttfb].each do |metric|
      good, poor = Vitals::BANDS[metric]
      bins = Vitals.binned([{ "value" => good, "n" => 1 }, { "value" => poor, "n" => 1 }], metric)
      # A load on a line is in the bar that ends on it, so no bar holds loads of two grades.
      assert(bins.any? { |b| b["to"] == good && b["n"] == 1 }, "#{metric}: a bar ends on the good line")
      assert(bins.any? { |b| b["to"] == poor && b["n"] == 1 }, "#{metric}: a bar ends on the poor line")
      assert_equal poor * 1.5, bins[-1]["to"], "#{metric}: bars run to half again past the poor line"
    end
    assert_equal 2, Vitals.binned([{ "value" => 999_999, "n" => 2 }], "lcp")[-1]["n"], "the last bar holds everything past the end"
    # Written as JavaScript writes them: 25, not 25.0.
    assert_equal '[{"to":12.5,"n":0},{"to":25,"n":0}]', Json.encode(Vitals.binned([], "cls").first(2))
  end

  def test_the_tracker_is_built_twice_and_only_the_build_with_vitals_measures_them
    plain = File.read(File.join(Runlight::Version::ASSETS, "tracker.js"))
    vitals = File.read(File.join(Runlight::Version::ASSETS, "tracker-vitals.js"))
    refute_includes plain, "layout-shift"
    assert_includes vitals, "layout-shift"
    assert_includes vitals, "largest-contentful-paint"
  end

  # A Runlight on a fresh database of a kind, with a clock the test moves, and its routes.
  def setup_on(kind)
    @now = RoutesMake.utc(2026, 10, 6, 12)
    @rl = RoutesMake.runlight({ "store" => Databases.fresh(kind), "site" => { "hostnames" => ["example.com"] }, "now" => -> { @now } })
    @routes = @rl.routes({ "token" => "secret" })
  end

  def advance(ms)
    @now += ms
  end

  def send_hit(body, init = {})
    headers = { "user-agent" => init["ua"] || CHROME_MAC, "x-forwarded-for" => init["ip"] || "203.0.113.1" }.merge(init["headers"] || {})
    answer = @routes.handle(RoutesMake.req("/runlight/e", "POST", headers, Json.encode(body)))
    assert_equal 202, answer.status
  end

  def get(path)
    answer = @routes.handle(RoutesMake.owner("/runlight#{path}"))
    assert_equal 200, answer.status, answer.text
    RoutesMake.body(answer)
  end

  def patch(body)
    answer = @routes.handle(RoutesMake.owner("/runlight/api/sites/default", "PATCH", body))
    assert_equal 200, answer.status, answer.text
  end

  def script
    @routes.handle(RoutesMake.req("/runlight/s.js")).text
  end

  def vitals_rows
    @rl.store.db.all("SELECT pageview, ts, lcp, inp, cls FROM rl_vitals ORDER BY pageview").map do |r|
      { "pageview" => r["pageview"].to_s, "ts" => Integer(r["ts"]), "lcp" => r["lcp"]&.to_i, "inp" => r["inp"]&.to_i, "cls" => r["cls"]&.to_i }
    end
  end

  on_every_database "core_web_vitals_are_kept_only_for_a_site_that_measures_them_once_per_page_load" do |kind|
    setup_on(kind)
    send_hit({ "k" => "pageview", "u" => "https://example.com/", "i" => "pv1" })
    advance(3_000)
    send_hit({ "k" => "vitals", "u" => "https://example.com/", "i" => "pv1", "v" => { "l" => 1200 } })
    assert_equal [], vitals_rows, "off until it is turned on"
    refute_includes script, "layout-shift", "the plain tracker while off"
    assert_equal false, get("/api/vitals?period=today")["measuring"]

    patch({ "vitals" => true })
    assert_equal true, get("/api/sites")["sites"][0]["vitals"]
    assert_includes script, "layout-shift", "the tracker that measures them once on"

    pageview_at = @now - 3_000
    send_hit({ "k" => "vitals", "u" => "https://example.com/", "i" => "pv1", "v" => { "l" => 2501, "c" => 0 } })
    advance(60_000)
    # Reported again as the page goes on: the latest numbers replace the first, at the page load's own time.
    send_hit({ "k" => "vitals", "u" => "https://example.com/", "i" => "pv1", "v" => { "l" => 2501, "c" => 0.12, "i" => 240 } })
    # Not for a pageview Runlight never saw.
    send_hit({ "k" => "vitals", "u" => "https://example.com/", "i" => "nopv", "v" => { "l" => 900 } })
    assert_equal [{ "pageview" => "pv1", "ts" => pageview_at, "lcp" => 2510, "inp" => 240, "cls" => 120 }], vitals_rows

    patch({ "vitals" => false })
    refute_includes script, "layout-shift", "the plain tracker again once off"
  end

  on_every_database "the_vitals_report_percentiles_grades_the_pass_rate_bars_pages_countries_and_devices" do |kind|
    setup_on(kind)
    patch({ "vitals" => true })
    loads = [
      ["a", "/", "GB", { "l" => 1000, "i" => 100, "c" => 0.01, "f" => 800, "t" => 200 }],
      ["b", "/", "GB", { "l" => 2000, "c" => 0.05, "f" => 900, "t" => 300 }],
      ["c", "/slow", "US", { "l" => 3000, "i" => 300, "c" => 0.2, "f" => 2000, "t" => 900 }],
      ["d", "/slow", "US", { "l" => 5000, "i" => 600, "c" => 0.3, "f" => 3500, "t" => 2000 }],
    ]
    loads.each do |id, path, country, v|
      phone = id == "d"
      who = { "ip" => "203.0.113.#{id.ord}", "ua" => phone ? SAFARI_IPHONE : nil }
      send_hit({ "k" => "pageview", "u" => "https://example.com#{path}", "i" => id }, who.merge("headers" => { "x-vercel-ip-country" => country }))
      send_hit({ "k" => "vitals", "u" => "https://example.com#{path}", "i" => id, "v" => v }, who)
      advance(1_000)
    end
    report = get("/api/vitals?period=today&compare=off")
    assert_equal 4, report["loads"]
    lcp = report["metrics"]["lcp"]
    assert_equal({ "p50" => 2000, "p75" => 3000, "p90" => 5000, "n" => 4 }, lcp.slice("p50", "p75", "p90", "n"))
    assert_equal [0.5, 0.25, 0.25], [lcp["good"], lcp["improve"], lcp["poor"]]
    assert_equal 3, report["metrics"]["inp"]["n"], "INP only where someone interacted"
    assert_equal 200, report["metrics"]["cls"]["p75"]
    # Good on all three: a (all good) and b (no interaction, so it counts on LCP and CLS alone).
    assert_equal({ "measured" => 4, "passed" => 2 }, report["passed"])
    assert_equal 4, lcp["bins"].sum { |b| b["n"] }
    assert_equal [["/", 2, 2000], ["/slow", 2, 5000]], report["pages"].map { |p| [p["path"], p["loads"], p["lcp"]] }
    assert_equal [["GB", 2, 2000], ["US", 2, 5000]], report["countries"].map { |c| [c["country"], c["loads"], c["lcp"]] }
    assert_equal %w[site range measuring starts loads passed metrics pages countries], report.keys, "no compare and nothing previous with compare=off"
    assert_equal %w[lcp inp cls fcp ttfb], report["metrics"].keys
    phones = get("/api/vitals?period=today&compare=off&filter=device:is:mobile")
    assert_equal [1, 5000], [phones["loads"], phones["metrics"]["lcp"]["p75"]]
    slow = get("/api/vitals?period=today&compare=off&filter=page:is:/slow")
    assert_equal [2, 3000], [slow["loads"], slow["metrics"]["lcp"]["p50"]]
    compared = get("/api/vitals?period=today&compare=previous")
    assert_equal({ "measured" => 0, "passed" => 0 }, compared["previousPassed"])
    assert_nil compared["metrics"]["lcp"]["previous"]
    assert compared["metrics"]["lcp"].key?("previous"), "p75 over the compared range, null when nothing was measured there"
  end

  on_every_database "vitals_go_with_retention_and_with_their_site" do |kind|
    setup_on(kind)
    patch({ "vitals" => true })
    send_hit({ "k" => "pageview", "u" => "https://example.com/", "i" => "old" })
    send_hit({ "k" => "vitals", "u" => "https://example.com/", "i" => "old", "v" => { "l" => 1000 } })
    cutoff = @now + 1
    advance(86_400_000)
    send_hit({ "k" => "pageview", "u" => "https://example.com/", "i" => "new" }, { "ip" => "198.51.100.9" })
    send_hit({ "k" => "vitals", "u" => "https://example.com/", "i" => "new", "v" => { "l" => 1000 } }, { "ip" => "198.51.100.9" })
    @rl.store.drop_before("default", cutoff)
    assert_equal ["new"], vitals_rows.map { |r| r["pageview"] }
    @rl.store.delete_site("default")
    assert_equal [], vitals_rows
  end

  on_every_database "realtime_names_cities_only_when_asked_and_never_to_a_share_link" do |kind|
    setup_on(kind)
    send_hit({ "k" => "pageview", "u" => "https://example.com/", "i" => "rt1" },
             { "headers" => { "x-vercel-ip-country" => "CA", "x-vercel-ip-country-region" => "ON", "x-vercel-ip-city" => "Toronto" } })
    refute get("/api/realtime").key?("cities")
    live = get("/api/realtime?cities=1")
    assert_equal [{ "country" => "CA", "region" => "CA-ON", "city" => "Toronto", "visitors" => 1 }], live["cities"]
    assert_equal [{ "value" => "desktop", "visitors" => 1 }], live["devices"]
    assert_equal "Chrome", live["recent"][0]["browser"]
    # A share link sees how many are here and from where by country, but no feed and no cities, asked or not.
    share = RoutesMake.body(@routes.handle(RoutesMake.owner("/runlight/api/shares", "POST", {})))["share"]["id"]
    shared = RoutesMake.body(@routes.handle(RoutesMake.req("/runlight/api/realtime?cities=1", "GET", { "x-runlight-share" => share })))
    assert_equal 1, shared["visitors"]
    assert_equal [], shared["recent"]
    refute shared.key?("cities")
    # Vitals are a share link's to read, as the other reports are.
    assert_equal 200, @routes.handle(RoutesMake.req("/runlight/api/vitals?period=today", "GET", { "x-runlight-share" => share })).status
  end

  on_every_database "the_sites_list_says_what_the_tracker_costs_and_a_bad_setting_is_refused" do |kind|
    setup_on(kind)
    listed = get("/api/sites")
    assert_equal false, listed["sites"][0]["vitals"]
    build = Runlight::Version.build
    assert_equal({ "bytes" => build["trackerBytes"], "vitalsBytes" => build["trackerVitalsBytes"] }, listed["tracker"])
    ["yes", 1, nil].each do |value|
      answer = @routes.handle(RoutesMake.owner("/runlight/api/sites/default", "PATCH", { "vitals" => value }))
      assert_equal 400, answer.status, value.inspect
      assert_equal({ "error" => "vitals is true or false", "code" => "vitals_bad" }, RoutesMake.body(answer))
    end
    # The two builds answer with different ETags, so a browser never keeps the other one.
    plain = @routes.handle(RoutesMake.req("/runlight/s.js")).headers.get("etag")
    patch({ "vitals" => true })
    measuring = @routes.handle(RoutesMake.req("/runlight/s.js")).headers.get("etag")
    refute_equal plain, measuring
    assert measuring.start_with?("\"#{build["trackerVitalsHash"]}-"), measuring
    # Kept among the settings, as the other ports keep it.
    assert_equal "1", @rl.store.setting("vitals:default")
  end

  def test_the_dashboard_page_names_the_places_for_the_live_map
    rl = RoutesMake.runlight({ "site" => { "hostnames" => ["example.com"] } })
    page = rl.routes({ "token" => "secret" }).handle(RoutesMake.req("/runlight")).text
    hash = Runlight::Version.build["placesHash"]
    assert_includes page, " data-places=\"/runlight/assets/places.#{hash}.json\" data-locales="
    places = rl.routes({ "token" => "secret" }).handle(RoutesMake.req("/runlight/assets/places.#{hash}.json"))
    assert_equal 200, places.status
    assert_equal "public, max-age=31536000, immutable", places.headers.get("cache-control")
    assert_equal File.read(File.join(Runlight::Version::ASSETS, "places.json")), places.text
  end
end
