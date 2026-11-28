defmodule Runlight.ImportsTest do
  @moduledoc "Daily totals imported from another service, as imports.test.ts tests them."
  use ExUnit.Case, async: false

  alias Runlight.Http.Request
  alias Runlight.JS
  alias Runlight.Store
  alias Runlight.Test.Stores

  @moduletag timeout: 300_000
  @day 86_400_000

  # A day's totals as the dashboard sends them, with the numbers not given at zero.
  defp row(day, dim, value, numbers \\ %{}) do
    Map.merge(
      %{
        day: day,
        dim: dim,
        value: value,
        visitors: 0,
        visits: 0,
        pageviews: 0,
        bounced: 0,
        duration: 0,
        engaged: 0,
        views: 0,
        scrollSum: 0,
        scrollN: 0,
        events: 0
      },
      numbers
    )
  end

  # Three days of September as Plausible would have counted them.
  defp september do
    [
      row("2026-09-01", "", "", %{visitors: 10, visits: 12, pageviews: 30, bounced: 4, duration: 600_000}),
      row("2026-09-01", "source", "Google", %{visitors: 6, visits: 7, pageviews: 20, bounced: 2, duration: 400_000}),
      row("2026-09-01", "page", "/", %{visitors: 8, visits: 9, pageviews: 13, engaged: 90_000, views: 6}),
      row("2026-09-01", "event", "Signup", %{visitors: 2, events: 3}),
      row("2026-09-02", "", "", %{visitors: 5, visits: 6, pageviews: 9, bounced: 2, duration: 120_000}),
      row("2026-09-02", "source", "Google", %{visitors: 1, visits: 1, pageviews: 2, bounced: 0, duration: 10_000}),
      row("2026-10-20", "", "", %{visitors: 99, visits: 99, pageviews: 99})
    ]
  end

  defp setup_rl(kind, url) do
    {store, cleanup} = Stores.store(kind, url)
    on_exit(cleanup)
    clock = :counters.new(1, [])
    :counters.put(clock, 1, JS.date_parse("2026-10-06T12:00:00Z"))

    rl =
      Runlight.new(
        store: store,
        site: [hostnames: ["example.com"], timezone: "UTC"],
        now: fn -> :counters.get(clock, 1) end
      )

    Runlight.init(rl)
    routes = Runlight.routes(rl, token: "secret")

    call = fn method, path, body ->
      headers = [{"authorization", "Bearer secret"}] ++ if(body, do: [{"content-type", "application/json"}], else: [])

      response =
        Runlight.Routes.handle(
          routes,
          Request.new("https://example.com/runlight#{path}",
            method: method,
            headers: headers,
            body: if(body, do: Jason.encode!(body), else: "")
          )
        )

      %{status: response.status, body: Jason.decode!(response.body)}
    end

    %{rl: rl, clock: clock, call: call}
  end

  defp send_hit(rl, body) do
    Runlight.collect(
      rl,
      Request.new("https://example.com/runlight/e",
        method: "POST",
        headers: [
          {"user-agent",
           "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36"},
          {"x-forwarded-for", "203.0.113.1"},
          {"content-type", "text/plain;charset=UTF-8"}
        ],
        body: JS.stringify(JS.obj(body))
      )
    )

    assert Store.first_seen(rl.store, "default") != nil
  end

  defp stats(t, from, to), do: t.call.("GET", "/api/stats?from=#{from}&to=#{to}&compare=off", nil).body["stats"]

  defp sources(t, from, to),
    do: t.call.("GET", "/api/breakdown?from=#{from}&to=#{to}&dimension=source", nil).body["rows"]

  defp zeroed(summary), do: Map.merge(summary, %{"createdAt" => 0})

  for {kind, url} <- Stores.kinds() do
    @kind kind
    @url url

    test "#{kind}: imported daily totals are reviewed, then kept, then shown, then rolled back" do
      t = setup_rl(@kind, @url)
      call = t.call
      # The site's first visit here, on October 6th: imported days must come before it.
      send_hit(t.rl, k: "pageview", u: "https://example.com/", i: "own1")

      assert call.("GET", "/api/imports", nil).body == %{"imports" => []}
      assert call.("POST", "/api/imports", %{source: "umami"}).body["code"] == "import_source"
      started = call.("POST", "/api/imports", %{source: "plausible"})
      assert started.status == 201
      id = started.body["import"]["id"]
      assert id =~ ~r/\A[a-f0-9]{24}\z/

      assert zeroed(started.body["import"]) == %{
               "id" => id,
               "source" => "plausible",
               "state" => "review",
               "createdAt" => 0,
               "keptAt" => nil,
               "from" => "",
               "to" => "",
               "days" => 0,
               "visitors" => 0,
               "visits" => 0,
               "pageviews" => 0
             }

      # A bad row refuses the whole request and says which.
      [first, second | _] = september()
      bad = call.("POST", "/api/imports/#{id}/rows", %{rows: [first, %{second | visits: -1}]})
      assert {bad.status, bad.body["code"], bad.body["params"]} == {400, "import_rows_bad", %{"row" => "1"}}

      for sent <- [row("2026-02-30", "", ""), row("2026-09-01", "page", ""), row("2026-09-01", "nonsense", "x")] do
        assert call.("POST", "/api/imports/#{id}/rows", %{rows: [sent]}).body["code"] == "import_rows_bad"
      end

      # The day after the first visit here is left out, so nothing is counted twice.
      assert call.("POST", "/api/imports/#{id}/rows", %{rows: september()}).body ==
               %{"addedDays" => 2, "skippedDays" => 1, "rows" => 6}

      # Sending a day again replaces it.
      assert call.("POST", "/api/imports/#{id}/rows", %{rows: Enum.slice(september(), 4, 2)}).body ==
               %{"addedDays" => 1, "skippedDays" => 0, "rows" => 2}

      review = call.("GET", "/api/imports/#{id}", nil).body

      assert zeroed(review["import"]) == %{
               "id" => id,
               "source" => "plausible",
               "state" => "review",
               "createdAt" => 0,
               "keptAt" => nil,
               "from" => "2026-09-01",
               "to" => "2026-09-02",
               "days" => 2,
               "visitors" => 15,
               "visits" => 18,
               "pageviews" => 39
             }

      assert review["months"] == [%{"month" => "2026-09", "visitors" => 15, "visits" => 18, "pageviews" => 39}]
      # In review, no report shows it.
      assert stats(t, "2026-09-01", "2026-09-30")["visitors"] == 0

      kept = call.("POST", "/api/imports/#{id}/keep", nil)
      assert kept.body["import"]["state"] == "kept"
      assert kept.body["import"]["keptAt"] == :counters.get(t.clock, 1)
      assert call.("POST", "/api/imports/#{id}/rows", %{rows: [first]}).status == 409
      shown = stats(t, "2026-09-01", "2026-09-30")
      assert {shown["visitors"], shown["visits"], shown["pageviews"]} == {15, 18, 39}
      assert Enum.map(sources(t, "2026-09-01", "2026-09-30"), &[&1["value"], &1["visitors"]]) == [["Google", 7]]
      # A range reaching past the import adds the site's own visits to it.
      assert stats(t, "2026-09-01", "2026-10-06")["visitors"] == 16

      assert call.("DELETE", "/api/imports/#{id}", nil).body == %{"ok" => true}
      assert stats(t, "2026-09-01", "2026-09-30")["visitors"] == 0
      assert call.("GET", "/api/imports", nil).body == %{"imports" => []}
      assert call.("GET", "/api/imports/#{id}", nil).status == 404
    end

    test "#{kind}: kept days stay through what builds days again, and retention takes them as it takes visits" do
      t = setup_rl(@kind, @url)
      call = t.call
      send_hit(t.rl, k: "pageview", u: "https://example.com/", i: "own1")
      id = call.("POST", "/api/imports", %{source: "plausible"}).body["import"]["id"]

      call.("POST", "/api/imports/#{id}/rows", %{
        rows: Enum.take(september(), 6) ++ [row("2026-09-01", "event", "Join", %{visitors: 1, events: 1})]
      })

      call.("POST", "/api/imports/#{id}/keep", nil)

      # A new timezone and a new way of counting clear every built day, but an imported day cannot be built again.
      Store.clear_rollups(t.rl.store, "default")
      Runlight.build_rollups(t.rl)
      assert stats(t, "2026-09-01", "2026-09-30")["visitors"] == 15

      # A click goal renamed takes its imported events along, added to any already under the new name.
      goal =
        call.("POST", "/api/goals", %{
          name: "Signup",
          kind: "click",
          match: "#signup",
          clickBy: "selector",
          valueMode: "none"
        })

      assert goal.status == 201, inspect(goal.body)

      renamed =
        call.("PATCH", "/api/goals/#{goal.body["goal"]["id"]}", %{
          name: "Join",
          kind: "click",
          match: "#signup",
          clickBy: "selector",
          valueMode: "none"
        })

      assert renamed.status == 200, inspect(renamed.body)

      events =
        call.("GET", "/api/breakdown?from=2026-09-01&to=2026-09-30&dimension=event", nil).body["rows"]
        |> Enum.map(&[&1["value"], &1["visitors"], &1["events"]])

      assert events == [["Join", 3, 4]]

      # Keeping visits for six months deletes the September days once October 2027 comes.
      :counters.add(t.clock, 1, 400 * @day)
      Runlight.update_site(t.rl, "default", %{"retentionMonths" => 6})
      Runlight.idle(t.rl)
      assert call.("GET", "/api/imports", nil).body == %{"imports" => []}
      assert Store.rollup_days(t.rl.store, "default") |> Enum.filter(&String.starts_with?(&1, "2026-09")) == []
    end

    test "#{kind}: a new import throws away one still in review, and a kept day belongs to its import alone" do
      t = setup_rl(@kind, @url)
      call = t.call
      start = fn -> call.("POST", "/api/imports", %{source: "plausible"}).body["import"]["id"] end
      first = start.()
      call.("POST", "/api/imports/#{first}/rows", %{rows: Enum.take(september(), 2)})
      :counters.add(t.clock, 1, 1000)
      second = start.()
      assert Enum.map(call.("GET", "/api/imports", nil).body["imports"], & &1["id"]) == [second]
      call.("POST", "/api/imports/#{second}/rows", %{rows: Enum.take(september(), 2)})
      call.("POST", "/api/imports/#{second}/keep", nil)
      :counters.add(t.clock, 1, 1000)
      third = start.()

      assert call.("POST", "/api/imports/#{third}/rows", %{rows: Enum.take(september(), 6)}).body ==
               %{"addedDays" => 1, "skippedDays" => 1, "rows" => 2}

      assert Enum.map(call.("GET", "/api/imports", nil).body["imports"], &[&1["id"], &1["state"], &1["days"]]) == [
               [third, "review", 1],
               [second, "kept", 1]
             ]
    end
  end

  test "two rows for one value of one day add up, and a site with no visits yet takes days before today" do
    t = setup_rl(:sqlite, nil)
    id = t.call.("POST", "/api/imports", %{source: "plausible"}).body["import"]["id"]

    rows = [
      row("2026-10-05", "", "", %{visitors: 2, visits: 2, pageviews: 3}),
      row("2026-10-05", "", "", %{visitors: 1, visits: 1, pageviews: 1}),
      row("2026-10-06", "", "", %{visitors: 9, visits: 9, pageviews: 9})
    ]

    assert t.call.("POST", "/api/imports/#{id}/rows", %{rows: rows}).body ==
             %{"addedDays" => 1, "skippedDays" => 1, "rows" => 1}

    assert t.call.("GET", "/api/imports/#{id}", nil).body["months"] == [
             %{"month" => "2026-10", "visitors" => 3, "visits" => 3, "pageviews" => 4}
           ]

    assert t.call.("POST", "/api/imports/#{id}/rows", %{rows: [%{row("2026-10-05", "", "") | visits: 1.5}]}).body[
             "params"
           ] == %{"row" => "0"}

    assert t.call.("PUT", "/api/imports/#{id}", %{}).status == 405
  end
end
