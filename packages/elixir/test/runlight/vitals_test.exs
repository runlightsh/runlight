defmodule Runlight.VitalsTest do
  @moduledoc """
  The SDK's vitals.test.ts: how Core Web Vitals are rounded and read from a
  hit, the report's percentiles and bars, the two builds of the tracker, and
  on every store, the setting, the rows kept, the report, retention, and the
  live map's cities.
  """
  use ExUnit.Case, async: false

  alias Runlight.Assets
  alias Runlight.Http.Request
  alias Runlight.Http.Response
  alias Runlight.JS
  alias Runlight.Payload
  alias Runlight.Store
  alias Runlight.Test.Stores
  alias Runlight.Vitals

  @moduletag timeout: 300_000

  @chrome "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36"
  @safari_iphone "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"
  @now 1_791_471_600_000

  test "a time is kept rounded up, so it never grades better than it was" do
    # Google's lines all fall on a step, so a value just over one stays over it.
    for {given, kept} <- [
          {0, 0},
          {2500, 2500},
          {2501, 2510},
          {2509.9, 2510},
          {4001, 4010},
          {201, 210},
          {10_000, 10_000},
          {10_001, 10_100}
        ],
        do: assert(Payload.round_vital(given) == kept, "#{given} ms")

    # Layout shift in thousandths, worked out in whole ten-thousandths so 0.07 is 70 and not 71.
    for {given, kept} <- [
          {0, 0},
          {0.07, 70},
          {0.1, 100},
          {0.1001, 101},
          {0.25, 250},
          {0.2501, 251},
          {1.0001, 1010},
          {12, 10_000}
        ],
        do: assert(Payload.round_shift(given) == kept, "CLS #{given}")
  end

  test "a vitals hit needs its pageview's id and at least one sane number" do
    parse = fn body -> Payload.parse(JS.stringify(body)) end
    base = [k: "vitals", u: "https://example.com/", i: "pv1"]

    assert parse.(JS.obj(base ++ [v: JS.obj(l: 2501, c: 0.07, t: 300)])).vitals ==
             %{lcp: 2510, inp: nil, cls: 70, fcp: nil, ttfb: 300}

    assert parse.(JS.obj(Keyword.put(base, :i, "") ++ [v: JS.obj(l: 1000)])) == nil, "no pageview"
    assert parse.(JS.obj(base ++ [v: JS.obj([])])) == nil, "nothing measured"
    # Infinity, as JSON.stringify writes it, is null.
    assert parse.(JS.obj(base ++ [v: JS.obj(l: "1000", c: -1, f: :infinity, t: 70_000)])) == nil,
           "nothing sane: text, negative, infinite, past a minute"

    assert parse.(JS.obj(base ++ [v: [1000]])) == nil, "not an object"
    # Vitals sent with another kind of hit are not read.
    assert parse.(JS.obj(k: "pageview", u: "https://example.com/", i: "pv1", v: JS.obj(l: 1000))).vitals == nil
  end

  test "percentiles are the nearest rank, as Google's are, and bars break on Google's lines" do
    loads = Enum.map([1000, 2000, 3000, 4000], &%{value: &1, n: 1})
    assert Vitals.percentile(loads, 0.5) == 2000
    assert Vitals.percentile(loads, 0.75) == 3000
    assert Vitals.percentile(loads, 0.9) == 4000
    assert Vitals.percentile([], 0.75) == nil
    assert Vitals.percentile([%{value: 500, n: 3}, %{value: 100, n: 1}], 0.25) == 100, "sorted before it is read"

    for metric <- Store.vital_metrics() do
      {good, poor} = Vitals.bands()[metric]
      bins = Vitals.binned([%{value: good, n: 1}, %{value: poor, n: 1}], metric)
      # A load on a line is in the bar that ends on it, so no bar holds loads of two grades.
      assert Enum.any?(bins, &(&1["to"] == good and &1["n"] == 1)), "#{metric}: a bar ends on the good line"
      assert Enum.any?(bins, &(&1["to"] == poor and &1["n"] == 1)), "#{metric}: a bar ends on the poor line"
      assert List.last(bins)["to"] == poor * 1.5, "#{metric}: bars run to half again past the poor line"
    end

    assert List.last(Vitals.binned([%{value: 999_999, n: 2}], "lcp"))["n"] == 2,
           "the last bar holds everything past the end"
  end

  test "the tracker is built twice, and only the build with vitals measures them" do
    refute Assets.tracker() =~ "layout-shift"
    assert Assets.tracker_vitals() =~ "layout-shift" and Assets.tracker_vitals() =~ "largest-contentful-paint"
  end

  defp setup_kind(kind, url) do
    {store, cleanup} = Stores.store(kind, url)
    on_exit(cleanup)
    {:ok, clock} = Agent.start_link(fn -> @now end)

    rl =
      Runlight.new(
        store: store,
        site: [hostnames: ["example.com"], timezone: "UTC"],
        now: fn -> Agent.get(clock, & &1) end
      )

    Runlight.init(rl)
    %{rl: rl, routes: Runlight.routes(rl, token: "secret"), clock: clock}
  end

  defp now(t), do: Agent.get(t.clock, & &1)
  defp advance(t, ms), do: Agent.update(t.clock, &(&1 + ms))

  defp send_hit(t, body, opts \\ []) do
    Runlight.collect(
      t.rl,
      Request.new("https://example.com/runlight/e",
        method: "POST",
        headers:
          [{"user-agent", opts[:ua] || @chrome}, {"content-type", "text/plain;charset=UTF-8"}] ++
            Keyword.get(opts, :headers, []),
        body: JS.stringify(body),
        remote_address: opts[:ip] || "203.0.113.9"
      )
    )
  end

  defp call(t, method, path, body \\ nil, headers \\ [{"authorization", "Bearer secret"}]) do
    Runlight.Routes.handle(
      t.routes,
      Request.new("https://example.com/runlight#{path}",
        method: method,
        headers: headers ++ if(body, do: [{"content-type", "application/json"}], else: []),
        body: if(body, do: Jason.encode!(body), else: "")
      )
    )
  end

  defp get(t, path), do: t |> call("GET", path) |> decoded()
  defp decoded(%Response{body: body}), do: Jason.decode!(body)

  defp patch(t, body) do
    answer = call(t, "PATCH", "/api/sites/default", body)
    assert answer.status == 200, answer.body
  end

  defp vitals_rows(t) do
    t.rl.store
    |> Store.all_rows("SELECT pageview, ts, lcp, inp, cls FROM rl_vitals ORDER BY pageview", [])
    |> Enum.map(fn r ->
      Map.new(Runlight.JS.Object.to_list(r), fn {k, v} -> {k, if(k == "pageview", do: v, else: Store.Sql.num(v))} end)
    end)
  end

  defp script(t), do: call(t, "GET", "/s.js", nil, []).body

  test "the site list says what each tracker weighs, and the dashboard loads the places for the live map" do
    t = setup_kind(:sqlite, nil)
    sites = get(t, "/api/sites")
    assert sites["tracker"] == %{"bytes" => Assets.tracker_bytes(), "vitalsBytes" => Assets.tracker_vitals_bytes()}
    assert Assets.tracker_vitals_bytes() > Assets.tracker_bytes()
    assert hd(sites["sites"])["vitals"] == false
    places = "/runlight/assets/places.#{Assets.places_hash()}.json"
    assert call(t, "GET", "/", nil, []).body =~ ~s(data-places="#{places}")
    served = call(t, "GET", "/assets/places.#{Assets.places_hash()}.json", nil, [])
    assert served.status == 200
    assert Response.header(served, "cache-control") == "public, max-age=31536000, immutable"
    assert served.body == Assets.places_json()
  end

  for {kind, url} <- Stores.kinds() do
    @kind kind
    @url url

    test "#{kind}: Core Web Vitals are kept only for a site that measures them, once per page load" do
      t = setup_kind(@kind, @url)
      send_hit(t, JS.obj(k: "pageview", u: "https://example.com/", i: "pv1"))
      advance(t, 3_000)
      send_hit(t, JS.obj(k: "vitals", u: "https://example.com/", i: "pv1", v: JS.obj(l: 1200)))
      assert vitals_rows(t) == [], "off until it is turned on"
      refute script(t) =~ "layout-shift", "the plain tracker while off"
      assert get(t, "/api/vitals?period=today")["measuring"] == false

      patch(t, %{vitals: true})
      assert hd(get(t, "/api/sites")["sites"])["vitals"] == true
      assert script(t) =~ "layout-shift", "the tracker that measures them once on"

      pageview_at = now(t) - 3_000
      send_hit(t, JS.obj(k: "vitals", u: "https://example.com/", i: "pv1", v: JS.obj(l: 2501, c: 0)))
      advance(t, 60_000)
      # Reported again as the page goes on: the latest numbers replace the first, at the page load's own time.
      send_hit(t, JS.obj(k: "vitals", u: "https://example.com/", i: "pv1", v: JS.obj(l: 2501, c: 0.12, i: 240)))
      # Not for a pageview Runlight never saw.
      send_hit(t, JS.obj(k: "vitals", u: "https://example.com/", i: "nopv", v: JS.obj(l: 900)))

      assert vitals_rows(t) == [
               %{"pageview" => "pv1", "ts" => pageview_at, "lcp" => 2510, "inp" => 240, "cls" => 120}
             ]

      patch(t, %{vitals: false})
      refute script(t) =~ "layout-shift", "the plain tracker again once off"
    end

    test "#{kind}: the vitals report: percentiles, grades, the pass rate, bars, pages, countries, and devices" do
      t = setup_kind(@kind, @url)
      patch(t, %{vitals: true})

      loads = [
        {"a", "/", "GB", JS.obj(l: 1000, i: 100, c: 0.01, f: 800, t: 200)},
        {"b", "/", "GB", JS.obj(l: 2000, c: 0.05, f: 900, t: 300)},
        {"c", "/slow", "US", JS.obj(l: 3000, i: 300, c: 0.2, f: 2000, t: 900)},
        {"d", "/slow", "US", JS.obj(l: 5000, i: 600, c: 0.3, f: 3500, t: 2000)}
      ]

      for {id, path, country, v} <- loads do
        <<code>> = id
        opts = [ip: "203.0.113.#{code}", ua: if(id == "d", do: @safari_iphone)]

        send_hit(
          t,
          JS.obj(k: "pageview", u: "https://example.com#{path}", i: id),
          opts ++ [headers: [{"x-vercel-ip-country", country}]]
        )

        send_hit(t, JS.obj(k: "vitals", u: "https://example.com#{path}", i: id, v: v), opts)
        advance(t, 1_000)
      end

      report = get(t, "/api/vitals?period=today&compare=off")
      lcp = report["metrics"]["lcp"]
      assert report["loads"] == 4
      assert Map.take(lcp, ~w(p50 p75 p90 n)) == %{"p50" => 2000, "p75" => 3000, "p90" => 5000, "n" => 4}
      assert [lcp["good"], lcp["improve"], lcp["poor"]] == [0.5, 0.25, 0.25]
      assert report["metrics"]["inp"]["n"] == 3, "INP only where someone interacted"
      assert report["metrics"]["cls"]["p75"] == 200
      # Good on all three: a (all good) and b (no interaction, so it counts on LCP and CLS alone).
      assert report["passed"] == %{"measured" => 4, "passed" => 2}
      assert lcp["bins"] |> Enum.map(& &1["n"]) |> Enum.sum() == 4
      assert Enum.map(report["pages"], &[&1["path"], &1["loads"], &1["lcp"]]) == [["/", 2, 2000], ["/slow", 2, 5000]]

      assert Enum.map(report["countries"], &[&1["country"], &1["loads"], &1["lcp"]]) ==
               [["GB", 2, 2000], ["US", 2, 5000]]

      phones = get(t, "/api/vitals?period=today&compare=off&filter=device:is:mobile")
      assert [phones["loads"], phones["metrics"]["lcp"]["p75"]] == [1, 5000]
      slow = get(t, "/api/vitals?period=today&compare=off&filter=page:is:/slow")
      assert [slow["loads"], slow["metrics"]["lcp"]["p50"]] == [2, 3000]
    end

    test "#{kind}: vitals go with retention and with their site" do
      t = setup_kind(@kind, @url)
      patch(t, %{vitals: true})
      send_hit(t, JS.obj(k: "pageview", u: "https://example.com/", i: "old"))
      send_hit(t, JS.obj(k: "vitals", u: "https://example.com/", i: "old", v: JS.obj(l: 1000)))
      cutoff = now(t) + 1
      advance(t, 86_400_000)
      send_hit(t, JS.obj(k: "pageview", u: "https://example.com/", i: "new"), ip: "198.51.100.9")
      send_hit(t, JS.obj(k: "vitals", u: "https://example.com/", i: "new", v: JS.obj(l: 1000)), ip: "198.51.100.9")
      Store.drop_before(t.rl.store, "default", cutoff)
      assert Enum.map(vitals_rows(t), & &1["pageview"]) == ["new"]
      Store.delete_site(t.rl.store, "default")
      assert vitals_rows(t) == []
    end

    test "#{kind}: realtime names cities only when asked, and never to a share link" do
      t = setup_kind(@kind, @url)

      send_hit(t, JS.obj(k: "pageview", u: "https://example.com/", i: "rt1"),
        headers: [
          {"x-vercel-ip-country", "CA"},
          {"x-vercel-ip-country-region", "ON"},
          {"x-vercel-ip-city", "Toronto"}
        ]
      )

      refute Map.has_key?(get(t, "/api/realtime"), "cities")
      live = get(t, "/api/realtime?cities=1")
      assert live["cities"] == [%{"country" => "CA", "region" => "CA-ON", "city" => "Toronto", "visitors" => 1}]
      assert live["devices"] == [%{"value" => "desktop", "visitors" => 1}]
      assert hd(live["recent"])["browser"] == "Chrome"
      # A share link sees how many are here and from where by country, but no feed and no cities, asked or not.
      %{"share" => %{"id" => share}} = t |> call("POST", "/api/shares", %{}) |> decoded()
      shared = t |> call("GET", "/api/realtime?cities=1", nil, [{"x-runlight-share", share}]) |> decoded()
      assert shared["visitors"] == 1
      assert shared["recent"] == []
      refute Map.has_key?(shared, "cities")
      # Vitals are a share link's to read, as the other reports are.
      assert call(t, "GET", "/api/vitals?period=today", nil, [{"x-runlight-share", share}]).status == 200
    end
  end
end
