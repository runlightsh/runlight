defmodule Runlight.Vitals do
  @moduledoc false
  # Internal. The Core Web Vitals report (the SDK's vitals.ts): each vital's
  # percentiles, Google's bands, how page loads spread across values, and the
  # pages and countries with the most measured loads.

  alias Runlight.JS
  alias Runlight.Store

  # Google's bands for each vital: good at or under the first number, poor over the second, and needing
  # improvement between. Times in milliseconds, layout shift in thousandths.
  @bands %{
    "lcp" => {2500, 4000},
    "inp" => {200, 500},
    "cls" => {100, 250},
    "fcp" => {1800, 3000},
    "ttfb" => {800, 1800}
  }

  # How many pages the report lists, the most measured first.
  @pages 10

  # How wide each bar of a vital's spread is: steps that both of Google's lines fall on, so no bar holds loads
  # of two grades, out to half again past the poor line. LCP has 24 bars, INP, CLS, and FCP 30, and TTFB 27.
  @bin_step %{"lcp" => 250, "inp" => 25, "cls" => 12.5, "fcp" => 150, "ttfb" => 100}

  @doc "Google's bands for each vital, `{good, poor}`."
  def bands, do: @bands

  @doc "The value at a percentile of a histogram of values and counts (`%{value, n}`), sorted or not."
  @spec percentile([map()], number()) :: number() | nil
  def percentile(histogram, p) do
    sorted = Enum.sort_by(histogram, & &1.value)
    total = Enum.reduce(sorted, 0, &(&1.n + &2))

    if total == 0 do
      nil
    else
      # The nearest-rank percentile: the smallest value that at least p of the loads were at or under.
      rank = max(1, ceil(p * total))

      Enum.reduce_while(sorted, 0, fn h, seen ->
        seen = seen + h.n
        if seen >= rank, do: {:halt, {:found, h.value}}, else: {:cont, seen}
      end)
      |> case do
        {:found, value} -> value
        _ -> List.last(sorted).value
      end
    end
  end

  @doc """
  A histogram of values and counts as equal bars up to half again past the
  poor line: each bar's upper bound and count. A bar holds the loads over the
  bar before's bound and up to its own (the first from 0), so both of
  Google's lines are bounds. The last bar also counts every load past the end.
  """
  @spec binned([map()], String.t()) :: [Runlight.JS.Object.t()]
  def binned(histogram, metric) do
    step = @bin_step[metric]
    {_, poor} = @bands[metric]
    count = JS.round(poor * 1.5 / step)

    counts =
      Enum.reduce(histogram, %{}, fn h, acc ->
        i = min(count - 1, max(0, ceil(h.value / step) - 1))
        Map.update(acc, i, h.n, &(&1 + h.n))
      end)

    for i <- 0..(count - 1), do: JS.obj(to: (i + 1) * step, n: Map.get(counts, i, 0))
  end

  defp summary(histogram, metric) do
    n = sum(histogram)
    {good, poor} = @bands[metric]
    good_n = histogram |> Enum.filter(&(&1.value <= good)) |> sum()
    poor_n = histogram |> Enum.filter(&(&1.value > poor)) |> sum()
    share = fn part -> if n != 0, do: JS.divide(part, n), else: 0 end

    [
      n: n,
      p50: percentile(histogram, 0.5),
      p75: percentile(histogram, 0.75),
      p90: percentile(histogram, 0.9),
      good: share.(good_n),
      improve: share.(n - good_n - poor_n),
      poor: share.(poor_n)
    ]
  end

  defp sum(histogram), do: Enum.reduce(histogram, 0, &(&1.n + &2))

  @doc """
  The Core Web Vitals report for a range, as a list of its keys in order,
  with each vital's p75 over the compared range when there is one.
  """
  @spec report(Store.t(), map(), [map()], map() | nil) :: keyword()
  def report(store, query, buckets, compared) do
    passed = Store.vitals_passed(store, query, @bands)
    previous_passed = if compared, do: Store.vitals_passed(store, compared, @bands)
    pages = Store.vitals_pages(store, query, @pages)
    places = Store.vitals_countries(store, query, @pages)
    paths = Enum.map(pages, & &1.path)
    codes = Enum.map(places, & &1.country)

    per_metric =
      for metric <- Store.vital_metrics() do
        rows = Store.vitals_histogram(store, query, metric, buckets)
        earlier = if compared, do: Store.vitals_histogram(store, compared, metric, nil)
        per_page = Store.vitals_histogram(store, query, metric, nil, paths)
        per_country = Store.vitals_country_histogram(store, query, metric, codes)
        at = buckets |> Enum.with_index() |> Enum.map(fn {_, i} -> Enum.filter(rows, &(&1.i == i)) end)

        series =
          JS.obj(
            p50: Enum.map(at, &percentile(&1, 0.5)),
            p75: Enum.map(at, &percentile(&1, 0.75)),
            p90: Enum.map(at, &percentile(&1, 0.9))
          )

        summary =
          JS.obj(
            summary(rows, metric) ++
              [
                bins: binned(rows, metric),
                series: series,
                previous: if(earlier, do: percentile(earlier, 0.75), else: :undefined)
              ]
          )

        page_p75 = Map.new(paths, fn path -> {path, percentile(Enum.filter(per_page, &(&1.path == path)), 0.75)} end)

        country_p75 =
          Map.new(codes, fn code -> {code, percentile(Enum.filter(per_country, &(&1.country == code)), 0.75)} end)

        {metric, summary, page_p75, country_p75}
      end

    metrics = JS.obj(Enum.map(per_metric, fn {metric, summary, _, _} -> {metric, summary} end))
    # Each vital's p75 on a page or in a country, after its path or code and its loads.
    on_page = fn path -> Enum.map(per_metric, fn {metric, _, by_page, _} -> {metric, by_page[path]} end) end
    in_country = fn code -> Enum.map(per_metric, fn {metric, _, _, by_country} -> {metric, by_country[code]} end) end

    [
      starts: Enum.map(buckets, & &1.start),
      loads: passed.loads,
      passed: JS.obj(measured: passed.measured, passed: passed.passed),
      previousPassed:
        if(previous_passed,
          do: JS.obj(measured: previous_passed.measured, passed: previous_passed.passed),
          else: :undefined
        ),
      metrics: metrics,
      pages: Enum.map(pages, &JS.obj([{"path", &1.path}, {"loads", &1.loads}] ++ on_page.(&1.path))),
      countries: Enum.map(places, &JS.obj([{"country", &1.country}, {"loads", &1.loads}] ++ in_country.(&1.country)))
    ]
  end
end
