# frozen_string_literal: true

require "test_helper"
require_relative "support/harness"
require_relative "routes/make"

# Goals and funnels checked from the dashboard, against the goals fixture (written from the TypeScript SDK by
# scripts/php-fixtures-store.mts), and the checks goals.test.ts and funnels.test.ts make.
class GoalsTest < RoutesTestCase
  Goals = Runlight::Goals
  Funnels = Runlight::Funnels
  Json = Runlight::Json

  # The answer as the fixture writes it: the row with a new id as "<random>", or the error.
  def outcome(fresh)
    value = yield
    value["id"] = "<random>" if fresh && value["id"].to_s.match?(/\A[0-9a-f]{24}\z/)
    Json.encode({ "value" => value })
  rescue Runlight::GoalError, Runlight::FunnelError => e
    Json.encode({ "error" => { "message" => e.message, "code" => e.code, "params" => e.params } })
  end

  on_every_database("a_conversions_path_joins_that_persons_visits_of_the_day_up_to_the_conversion_never_on_a_share") do |kind|
    t = Harness.new(kind)
    routes = t.rl.routes({ "token" => "secret" })
    get = lambda do |path|
      response = routes.handle(RoutesMake.owner("/runlight#{path}"))
      assert_equal 200, response.status, "#{path}: #{response.text}"
      Json.decode(response.text)
    end
    a = { "ip" => "203.0.113.1" }
    # First visit, from Google, two pages.
    t.track({ "k" => "pageview", "u" => "https://example.com/blog/notes", "r" => "https://www.google.com/", "i" => "a1" }, a)
    t.advance(60_000)
    t.track({ "k" => "pageview", "u" => "https://example.com/pricing", "i" => "a2" }, a)
    # Back two hours later, straight in: a refresh, a signup event, the purchase, then a page after it.
    t.advance(2 * Harness::HOUR)
    t.track({ "k" => "pageview", "u" => "https://example.com/", "i" => "a3" }, a)
    t.advance(30_000)
    t.track({ "k" => "pageview", "u" => "https://example.com/pricing", "i" => "a4" }, a)
    t.advance(5_000)
    t.track({ "k" => "pageview", "u" => "https://example.com/pricing", "i" => "a5" }, a)
    t.advance(20_000)
    t.track({ "k" => "event", "u" => "https://example.com/pricing", "i" => "a5", "n" => "Signup", "p" => { "email" => "someone@example.com" } }, a)
    t.advance(20_000)
    t.track({ "k" => "event", "u" => "https://example.com/pricing", "i" => "a5", "n" => "Purchase", "p" => { "revenue" => 49 } }, a)
    t.advance(20_000)
    t.track({ "k" => "pageview", "u" => "https://example.com/thanks", "i" => "a6" }, a)
    # Someone else buys once, in a visit of their own.
    t.advance(60_000)
    b = { "ip" => "203.0.113.2" }
    t.track({ "k" => "pageview", "u" => "https://example.com/pricing", "r" => "https://news.ycombinator.com/", "i" => "b1" }, b)
    t.track({ "k" => "event", "u" => "https://example.com/pricing", "i" => "b1", "n" => "Purchase", "p" => { "revenue" => 19 } }, b)

    made = routes.handle(RoutesMake.owner("/runlight/api/goals", "POST",
                                          { "name" => "Purchase", "kind" => "event", "match" => "Purchase", "valueMode" => "prop", "valueProp" => "revenue" }))
    goal = Json.decode(made.text)["goal"]["id"]
    list = get.call("/api/goals/#{goal}/conversions?period=today&compare=off")
    assert_equal [["Hacker News", "/pricing", 19], ["", "/pricing", 49]], list["conversions"].map { |c| [c["source"], c["path"], c["value"]] },
                 "newest first, with where each visit came from and what it was worth"
    own = list["conversions"][1]
    assert_equal 0, own["hour"] % Harness::HOUR, "a conversion's time goes out only to its hour"
    refute own.key?("ts")

    path = get.call("/api/goals/#{goal}/conversions/#{own["session"]}?period=today")
    assert_equal "2026-10-06", path["day"]
    assert_equal 2, path["visits"].length, "the earlier visit that day is joined by its visitor id"
    assert_equal [["Google", 0], ["", 7_260_000]], path["visits"].map { |v| [v["source"], v["after"]] }
    assert_equal [["page:/blog/notes", "page:/pricing"], ["page:/", "page:/pricing", "event:Signup", "event:Purchase*"]],
                 path["visits"].map { |v| v["steps"].map { |s| "#{s["kind"]}:#{s["value"]}#{s["conversion"] ? "*" : ""}" } },
                 "a refresh counts once, and the path ends at the conversion"
    last = path["visits"][1]["steps"][-1]
    assert_equal 49, last["amount"]
    assert_equal 7_260_000 + 75_000, last["after"], "steps say how long after the first visit began"
    refute_includes Json.encode(path), "someone@example.com", "event properties never go out"

    # Someone else's visit, a goal of another site's, and a visit that never converted are not found.
    assert_equal 404, routes.handle(RoutesMake.owner("/runlight/api/goals/#{goal}/conversions/nope?period=today")).status

    # The next day the same person gets a new id, so their visit stands alone.
    t.advance(Harness::DAY)
    t.track({ "k" => "pageview", "u" => "https://example.com/pricing", "i" => "a7" }, a)
    t.track({ "k" => "event", "u" => "https://example.com/pricing", "i" => "a7", "n" => "Purchase", "p" => { "revenue" => 49 } }, a)
    following = get.call("/api/goals/#{goal}/conversions?period=today&compare=off")
    alone = get.call("/api/goals/#{goal}/conversions/#{following["conversions"][0]["session"]}?period=today")
    assert_equal 1, alone["visits"].length
    assert_equal "2026-10-07", alone["day"]

    # A share link sees the goal's totals, never one person's way through the site.
    share = Json.decode(routes.handle(RoutesMake.owner("/runlight/api/shares", "POST", { "name" => "Public" })).text)["share"]["id"]
    shared = ->(p) { routes.handle(RoutesMake.req("/runlight#{p}", "GET", { "x-runlight-share" => share })).status }
    assert_equal 200, shared.call("/api/goals/#{goal}?period=today")
    assert_equal 403, shared.call("/api/goals/#{goal}/conversions?period=today")
    assert_equal 403, shared.call("/api/goals/#{goal}/conversions/#{own["session"]}?period=today")
  end

  def test_goals_are_checked_as_the_type_script_sdk_checks_them
    fixture = Fixtures.load("goals")
    existing = fixture["existing"]
    assert_operator fixture["goals"].length, :>, 50
    fixture["goals"].each_with_index do |c, i|
      id = c["id"]
      assert_equal Json.encode(c["result"]), outcome(id.nil?) { Goals.goal_from(c["input"], "s", existing, 1000, id) }, "##{i} #{Json.encode(c["input"])}"
    end
  end

  def test_funnels_are_checked_as_the_type_script_sdk_checks_them
    fixture = Fixtures.load("goals")
    existing = fixture["existingFunnels"]
    fixture["funnels"].each_with_index do |c, i|
      id = c["id"]
      assert_equal Json.encode(c["result"]), outcome(id.nil?) { Funnels.funnel_from(c["input"], "s", existing, 1000, id) }, "##{i} #{Json.encode(c["input"])}"
    end
  end

  def test_page_patterns_and_click_rules
    fixture = Fixtures.load("goals")
    fixture["patterns"].each do |c|
      if c["result"].nil?
        assert_nil Goals.page_pattern(c["input"]), c["input"]
      else
        assert_equal c["result"], Goals.page_pattern(c["input"]), c["input"]
      end
    end
    goal = lambda do |id, g|
      { "id" => id, "site" => "s", "name" => id, "kind" => "event", "match" => id, "clickBy" => "", "valueMode" => "none", "value" => 0,
        "valueProp" => "", "currency" => "USD", "createdAt" => 5 }.merge(g)
    end
    rules = Goals.click_rules(
      [{ "id" => "s", "name" => "S", "hostnames" => ["www.example.com", "shop.example.com"], "timezone" => "UTC" },
       { "id" => "t", "name" => "T", "hostnames" => [], "timezone" => "UTC" },
       { "id" => "u", "name" => "U", "hostnames" => ["u.example"], "timezone" => "UTC" }],
      [goal.call("c" * 24, { "name" => "Buy", "kind" => "click", "match" => ".buy", "clickBy" => "selector" }),
       goal.call("d" * 24, { "name" => "Out", "kind" => "click", "match" => "https://x.example/*", "clickBy" => "link", "site" => "t" }),
       goal.call("e" * 24, { "name" => "E", "site" => "u" })],
    )
    assert_equal Json.encode(fixture["rules"]), Json.encode(rules)
  end

  def test_goal_checks_say_what_is_wrong
    made = Goals.goal_from({ "name" => "X", "kind" => "event", "match" => "X" }, "default", [], 1)
    codes = [
      [{ "name" => "x", "kind" => "event", "match" => "Y" }, [made]],
      [{ "name" => "Y", "kind" => "event", "match" => "Y", "currency" => "dollars" }, []],
      [{ "name" => "Z", "kind" => "event", "match" => "Z", "valueMode" => "fixed", "value" => -1 }, []],
      [{ "name" => "W", "kind" => "event", "match" => "W", "valueMode" => "prop", "valueProp" => "a b" }, []],
      [{ "name" => "P", "kind" => "page", "match" => "/p", "valueMode" => "prop" }, []],
    ].map do |input, existing|
      Goals.goal_from(input, "default", existing, 1)
      "none"
    rescue Runlight::GoalError => e
      e.code
    end
    assert_equal %w[goal_exists goal_currency goal_amount goal_prop_name goal_prop_kind], codes
    renamed = Goals.goal_from({ "name" => "Renamed", "kind" => "event", "match" => "X" }, "default", [made], 99, made["id"])
    assert_equal [made["id"], 1], [renamed["id"], renamed["createdAt"]], "a goal changed keeps its id and when it was made"
  end
end
