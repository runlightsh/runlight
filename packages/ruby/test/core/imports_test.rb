# frozen_string_literal: true

require "test_helper"
require_relative "../support/core_test_case"
require_relative "../support/watched_db"
require_relative "../routes/make"

# Daily totals imported from another service, as imports.test.ts tests them, through the routes.
class CoreImportsTest < CoreTestCase
  Json = Runlight::Json
  SITE = { "site" => { "hostnames" => ["example.com"], "timezone" => "UTC" } }.freeze

  # A day's totals as the dashboard sends them, with the numbers not given at zero.
  def self.row(day, dim, value, numbers = {})
    { "day" => day, "dim" => dim, "value" => value, "visitors" => 0, "visits" => 0, "pageviews" => 0, "bounced" => 0, "duration" => 0,
      "engaged" => 0, "views" => 0, "scrollSum" => 0, "scrollN" => 0, "events" => 0 }.merge(numbers)
  end

  def row(...)
    self.class.row(...)
  end

  # Three days of September as Plausible would have counted them, and one after the first visit here.
  SEPTEMBER = [
    row("2026-09-01", "", "", { "visitors" => 10, "visits" => 12, "pageviews" => 30, "bounced" => 4, "duration" => 600_000 }),
    row("2026-09-01", "source", "Google", { "visitors" => 6, "visits" => 7, "pageviews" => 20, "bounced" => 2, "duration" => 400_000 }),
    row("2026-09-01", "page", "/", { "visitors" => 8, "visits" => 9, "pageviews" => 13, "engaged" => 90_000, "views" => 6 }),
    row("2026-09-01", "event", "Signup", { "visitors" => 2, "events" => 3 }),
    row("2026-09-02", "", "", { "visitors" => 5, "visits" => 6, "pageviews" => 9, "bounced" => 2, "duration" => 120_000 }),
    row("2026-09-02", "source", "Google", { "visitors" => 1, "visits" => 1, "pageviews" => 2, "bounced" => 0, "duration" => 10_000 }),
    row("2026-10-20", "", "", { "visitors" => 99, "visits" => 99, "pageviews" => 99 }),
  ].freeze

  # [status, body] of a call to the routes as the owner.
  def call(t, method, path, body = nil)
    response = t.rl.routes({ "token" => "secret" }).handle(RoutesMake.owner("/runlight#{path}", method, body))
    [response.status, Json.decode(response.text)]
  end

  def stats(t, from, to)
    call(t, "GET", "/api/stats?from=#{from}&to=#{to}&compare=off")[1]["stats"]
  end

  def breakdown(t, dimension)
    call(t, "GET", "/api/breakdown?from=2026-09-01&to=2026-09-30&dimension=#{dimension}")[1]["rows"]
  end

  on_every_database("imported daily totals are reviewed then kept then shown then rolled back") do |kind|
    t = Harness.new(kind, SITE)
    # The site's first visit here, on October 6th: imported days must come before it.
    t.track({ "k" => "pageview", "u" => "https://example.com/", "i" => "own1" })

    assert_equal [200, { "imports" => [] }], call(t, "GET", "/api/imports")
    assert_equal "import_source", call(t, "POST", "/api/imports", { "source" => "umami" })[1]["code"]
    status, started = call(t, "POST", "/api/imports", { "source" => "plausible" })
    assert_equal 201, status
    id = started["import"]["id"]
    assert_match(/\A[a-f0-9]{24}\z/, id)
    assert_equal({ "id" => id, "source" => "plausible", "state" => "review", "createdAt" => t.now, "keptAt" => nil, "from" => "", "to" => "", "days" => 0,
                   "visitors" => 0, "visits" => 0, "pageviews" => 0 }, started["import"])
    assert_equal started["import"].keys, %w[id source state createdAt keptAt from to days visitors visits pageviews], "keys in the TypeScript order"

    # A bad row refuses the whole request and says which.
    assert_equal [400, "import_rows_bad", { "row" => "1" }], [*call(t, "POST", "/api/imports/#{id}/rows", { "rows" => [SEPTEMBER[0], SEPTEMBER[1].merge("visits" => -1)] })].then { |s, b| [s, b["code"], b["params"]] }
    [row("2026-02-30", "", ""), row("2026-09-01", "page", ""), row("2026-09-01", "nonsense", "x"), row("2026-09-01", "", "", { "visits" => 1.5 }),
     row("2026-09-01", "", "", { "visits" => true }), row("2026-09-01", "", "", { "visits" => 1_000_000_000_001 })].each do |bad|
      assert_equal "import_rows_bad", call(t, "POST", "/api/imports/#{id}/rows", { "rows" => [bad] })[1]["code"], Json.encode(bad)
    end
    assert_equal({ "row" => "0" }, call(t, "POST", "/api/imports/#{id}/rows", { "rows" => "all of them" })[1]["params"])

    # The day after the first visit here is left out, so nothing is counted twice.
    assert_equal [200, { "addedDays" => 2, "skippedDays" => 1, "rows" => 6 }], call(t, "POST", "/api/imports/#{id}/rows", { "rows" => SEPTEMBER })
    # Sending a day again replaces it.
    assert_equal({ "addedDays" => 1, "skippedDays" => 0, "rows" => 2 }, call(t, "POST", "/api/imports/#{id}/rows", { "rows" => SEPTEMBER[4, 2] })[1])

    review = call(t, "GET", "/api/imports/#{id}")[1]
    assert_equal({ "id" => id, "source" => "plausible", "state" => "review", "createdAt" => t.now, "keptAt" => nil, "from" => "2026-09-01", "to" => "2026-09-02",
                   "days" => 2, "visitors" => 15, "visits" => 18, "pageviews" => 39 }, review["import"])
    assert_equal [{ "month" => "2026-09", "visitors" => 15, "visits" => 18, "pageviews" => 39 }], review["months"]
    # In review, no report shows it.
    assert_equal 0, stats(t, "2026-09-01", "2026-09-30")["visitors"]

    t.advance(MIN)
    kept = call(t, "POST", "/api/imports/#{id}/keep")[1]
    assert_equal "kept", kept["import"]["state"]
    assert_equal t.now, kept["import"]["keptAt"]
    t.advance(MIN)
    assert_equal kept, call(t, "POST", "/api/imports/#{id}/keep")[1], "keeping a kept import answers it unchanged"
    assert_equal [409, "import_kept"], call(t, "POST", "/api/imports/#{id}/rows", { "rows" => SEPTEMBER[0, 1] }).then { |s, b| [s, b["code"]] }
    shown = stats(t, "2026-09-01", "2026-09-30")
    assert_equal [15, 18, 39], shown.values_at("visitors", "visits", "pageviews")
    assert_equal [["Google", 7]], breakdown(t, "source").map { |r| [r["value"], r["visitors"]] }
    # A range reaching past the import adds the site's own visits to it.
    assert_equal 16, stats(t, "2026-09-01", "2026-10-06")["visitors"]

    assert_equal [200, { "ok" => true }], call(t, "DELETE", "/api/imports/#{id}")
    assert_equal 0, stats(t, "2026-09-01", "2026-09-30")["visitors"]
    assert_equal [200, { "imports" => [] }], call(t, "GET", "/api/imports")
    assert_equal [404, "unknown_import"], call(t, "GET", "/api/imports/#{id}").then { |s, b| [s, b["code"]] }
    assert_equal [405, "method_not_allowed"], call(t, "PUT", "/api/imports/#{id}", {}).then { |s, b| [s, b["code"]] }
  end

  on_every_database("kept days stay through what builds days again and retention takes them as it takes visits") do |kind|
    t = Harness.new(kind, SITE)
    t.track({ "k" => "pageview", "u" => "https://example.com/", "i" => "own1" })
    id = call(t, "POST", "/api/imports", { "source" => "plausible" })[1]["import"]["id"]
    call(t, "POST", "/api/imports/#{id}/rows", { "rows" => [*SEPTEMBER[0, 6], row("2026-09-01", "event", "Join", { "visitors" => 1, "events" => 1 })] })
    call(t, "POST", "/api/imports/#{id}/keep")

    # A new timezone and a new way of counting clear every built day, but an imported day cannot be built again.
    t.store.clear_rollups("default")
    t.rl.build_rollups
    assert_equal 15, stats(t, "2026-09-01", "2026-09-30")["visitors"]

    # A click goal renamed takes its imported events along, added to any already under the new name.
    goal = { "name" => "Signup", "kind" => "click", "match" => "#signup", "clickBy" => "selector", "valueMode" => "none" }
    status, made = call(t, "POST", "/api/goals", goal)
    assert_equal 201, status, Json.encode(made)
    status, renamed = call(t, "PATCH", "/api/goals/#{made["goal"]["id"]}", goal.merge("name" => "Join"))
    assert_equal 200, status, Json.encode(renamed)
    assert_equal [["Join", 3, 4]], breakdown(t, "event").map { |r| [r["value"], r["visitors"], r["events"]] }

    # Keeping visits for six months deletes the September days once October 2027 comes.
    t.advance(400 * DAY)
    t.rl.update_site("default", { "retentionMonths" => 6 })
    t.rl.idle
    assert_equal [200, { "imports" => [] }], call(t, "GET", "/api/imports")
    %w[rl_import_days rl_rollup_days rl_rollups].each do |table|
      assert_equal 0, t.count("SELECT COUNT(*) AS n FROM #{table} WHERE day < '2026-10-01'"), table
    end
  end

  on_every_database("a new import throws away one still in review and a kept day belongs to its import alone") do |kind|
    t = Harness.new(kind, SITE)
    first = call(t, "POST", "/api/imports", { "source" => "plausible" })[1]["import"]["id"]
    call(t, "POST", "/api/imports/#{first}/rows", { "rows" => SEPTEMBER[0, 2] })
    t.advance(1000)
    second = call(t, "POST", "/api/imports", { "source" => "plausible" })[1]["import"]["id"]
    assert_equal [second], call(t, "GET", "/api/imports")[1]["imports"].map { |i| i["id"] }
    call(t, "POST", "/api/imports/#{second}/rows", { "rows" => SEPTEMBER[0, 2] })
    call(t, "POST", "/api/imports/#{second}/keep")
    t.advance(1000)
    third = call(t, "POST", "/api/imports", { "source" => "plausible" })[1]["import"]["id"]
    assert_equal({ "addedDays" => 1, "skippedDays" => 1, "rows" => 2 }, call(t, "POST", "/api/imports/#{third}/rows", { "rows" => SEPTEMBER[0, 6] })[1])
    assert_equal [[third, "review", 1], [second, "kept", 1]], call(t, "GET", "/api/imports")[1]["imports"].map { |i| i.values_at("id", "state", "days") }
  end

  def test_two_rows_for_one_value_add_up_and_a_missing_source_reads_as_nothing
    t = Harness.new("sqlite", SITE)
    assert_equal [400, { "error" => "Runlight cannot import from ", "code" => "import_source", "params" => { "source" => "" } }], call(t, "POST", "/api/imports", {})
    id = call(t, "POST", "/api/imports", { "source" => "plausible" })[1]["import"]["id"]
    rows = [row("2026-09-01", "", "", { "visitors" => 2, "visits" => 2, "pageviews" => 3 }), row("2026-09-01", "", "", { "visitors" => 1, "visits" => 1.0, "pageviews" => 1 })]
    assert_equal({ "addedDays" => 1, "skippedDays" => 0, "rows" => 1 }, call(t, "POST", "/api/imports/#{id}/rows", { "rows" => rows })[1])
    summary = call(t, "GET", "/api/imports/#{id}")[1]["import"]
    assert_equal [3, 3, 4], summary.values_at("visitors", "visits", "pageviews")
    assert_kind_of Integer, summary["visits"]
  end

  def test_a_store_that_keeps_no_daily_totals_refuses_imports
    t = Harness.new("sqlite", SITE)
    t.store.define_singleton_method(:keeps_rollups?) { false }
    assert_equal [400, "imports_unsupported"], call(t, "GET", "/api/imports").then { |s, b| [s, b["code"]] }
  end

  def test_deleting_a_site_deletes_its_imports
    t = Harness.new("sqlite", SITE)
    id = call(t, "POST", "/api/imports", { "source" => "plausible" })[1]["import"]["id"]
    call(t, "POST", "/api/imports/#{id}/rows", { "rows" => SEPTEMBER[0, 6] })
    call(t, "POST", "/api/imports/#{id}/keep")
    t.store.delete_site("default")
    %w[rl_imports rl_import_days rl_rollups rl_rollup_days].each do |table|
      assert_equal 0, t.count("SELECT COUNT(*) AS n FROM #{table}"), table
    end
  end

  def test_rows_go_in_six_a_statement_to_stay_under_d1s_limit
    t = Harness.new("sqlite", SITE)
    t.rl.init
    watched = WatchedDb.new(t.store.db)
    inserts = []
    watched.before = ->(sql, params) { inserts << params.length if sql.start_with?("INSERT INTO rl_rollups") }
    view = Runlight::Store::SqlStore.new(watched)
    rows = (1..20).map { |i| row("2026-09-01", "page", "/p#{i}", { "visitors" => i }) }
    view.put_import_days("default", "a" * 24, [{ "day" => "2026-09-01", "start" => 0, "end" => DAY }], rows)
    assert_equal [84, 84, 84, 28], inserts
    assert_equal 20, t.count("SELECT COUNT(*) AS n FROM rl_rollups WHERE dim = 'page'")
  end
end
