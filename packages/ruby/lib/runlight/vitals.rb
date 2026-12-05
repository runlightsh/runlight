# frozen_string_literal: true

module Runlight
  # The Core Web Vitals report, as vitals.ts makes it: each vital's percentiles, grades, spread, and series over a
  # range, how many page loads passed all three of Google's lines, and the pages and countries with the most loads.
  #
  # The answer: "starts" (when each bucket of the series starts, epoch milliseconds), "loads" (page loads measured
  # in the range), "passed" ({"measured", "passed"}: of the loads whose LCP and CLS were measured, how many had a
  # good LCP, INP, and CLS at once), "previousPassed" when there is a compared range, "metrics" (each vital's
  # {"n", "p50", "p75", "p90", "good", "improve", "poor", "bins", "series", and "previous" when compared}), "pages",
  # and "countries" (each with its loads and every vital's p75 there).
  module Vitals
    # The Core Web Vitals Runlight keeps, as their columns are named.
    METRICS = Store::SqlStore::VITAL_METRICS

    # Google's bands for each vital: good at or under the first number, poor over the second, and needing
    # improvement between. Times in milliseconds, layout shift in thousandths.
    BANDS = {
      "lcp" => [2500, 4000].freeze,
      "inp" => [200, 500].freeze,
      "cls" => [100, 250].freeze,
      "fcp" => [1800, 3000].freeze,
      "ttfb" => [800, 1800].freeze,
    }.freeze

    # How many pages the report lists, the most measured first.
    PAGES = 10
    # How wide each bar of a vital's spread is: steps that both of Google's lines fall on, so no bar holds loads
    # of two grades, out to half again past the poor line. LCP has 24 bars, INP, CLS, and FCP 30, and TTFB 27.
    BIN_STEP = { "lcp" => 250, "inp" => 25, "cls" => 12.5, "fcp" => 150, "ttfb" => 100 }.freeze
    private_constant :PAGES, :BIN_STEP

    module_function

    # The value at a percentile of a histogram of values and counts ({"value", "n"}), sorted or not.
    def percentile(histogram, p)
      sorted = histogram.sort_by { |h| h["value"] }
      total = sorted.sum { |h| h["n"] }
      return nil if total.zero?

      # The nearest-rank percentile: the smallest value that at least p of the loads were at or under.
      rank = [1, (p * total).ceil].max
      seen = 0
      sorted.each do |h|
        seen += h["n"]
        return h["value"] if seen >= rank
      end
      sorted[-1]["value"]
    end

    # A histogram of values and counts as equal bars up to half again past the poor line (see BIN_STEP): each
    # bar's upper bound and count, {"to", "n"}. A bar holds the loads over the bar before's bound and up to its own
    # (the first from 0), so both of Google's lines are bounds. The last bar also counts every load past the end.
    def binned(histogram, metric)
      step = BIN_STEP[metric]
      count = Js.round(BANDS[metric][1] * 1.5 / step).to_i
      bins = Array.new(count) { |i| { "to" => whole((i + 1) * step), "n" => 0 } }
      histogram.each do |h|
        bins[[count - 1, [0, (h["value"] / step.to_f).ceil - 1].max].min]["n"] += h["n"]
      end
      bins
    end

    # The Core Web Vitals report for a range, with each vital's p75 over the compared range when there is one.
    def report(store, query, buckets, compared)
      passed = store.vitals_passed(query, BANDS)
      previous_passed = compared.nil? ? nil : store.vitals_passed(compared, BANDS)
      pages = store.vitals_pages(query, PAGES)
      places = store.vitals_countries(query, PAGES)
      paths = pages.map { |p| p["path"] }
      codes = places.map { |c| c["country"] }
      blank = METRICS.to_h { |metric| [metric, nil] }
      by_page = pages.to_h { |p| [p["path"], p.merge(blank)] }
      by_country = places.to_h { |c| [c["country"], c.merge(blank)] }
      metrics = {}
      METRICS.each do |metric|
        rows = store.vitals_histogram(query, metric, buckets)
        earlier = compared.nil? ? nil : store.vitals_histogram(compared, metric, nil)
        per_page = store.vitals_histogram(query, metric, nil, paths)
        per_country = store.vitals_country_histogram(query, metric, codes)
        at = buckets.each_index.map { |i| rows.select { |r| r["i"] == i } }
        series = {
          "p50" => at.map { |h| percentile(h, 0.5) },
          "p75" => at.map { |h| percentile(h, 0.75) },
          "p90" => at.map { |h| percentile(h, 0.9) },
        }
        metrics[metric] = summary(rows, metric).merge("bins" => binned(rows, metric), "series" => series)
        metrics[metric]["previous"] = percentile(earlier, 0.75) unless earlier.nil?
        paths.each { |path| by_page[path][metric] = percentile(per_page.select { |r| r["path"] == path }, 0.75) }
        codes.each { |code| by_country[code][metric] = percentile(per_country.select { |r| r["country"] == code }, 0.75) }
      end
      out = {
        "starts" => buckets.map { |b| b["start"] },
        "loads" => passed["loads"],
        "passed" => { "measured" => passed["measured"], "passed" => passed["passed"] },
      }
      out["previousPassed"] = { "measured" => previous_passed["measured"], "passed" => previous_passed["passed"] } unless previous_passed.nil?
      out["metrics"] = metrics
      out["pages"] = paths.map { |p| by_page[p] }
      out["countries"] = codes.map { |c| by_country[c] }
      out
    end

    def summary(histogram, metric)
      n = histogram.sum { |h| h["n"] }
      good, poor = BANDS[metric]
      good_n = histogram.select { |h| h["value"] <= good }.sum { |h| h["n"] }
      poor_n = histogram.select { |h| h["value"] > poor }.sum { |h| h["n"] }
      {
        "n" => n,
        "p50" => percentile(histogram, 0.5),
        "p75" => percentile(histogram, 0.75),
        "p90" => percentile(histogram, 0.9),
        "good" => n.positive? ? good_n.fdiv(n) : 0,
        "improve" => n.positive? ? (n - good_n - poor_n).fdiv(n) : 0,
        "poor" => n.positive? ? poor_n.fdiv(n) : 0,
      }
    end

    # A bar's bound as JavaScript writes it: 25 for 25.0, 12.5 as it is.
    def whole(value)
      value.is_a?(Float) && value == value.floor ? value.to_i : value
    end

    private_class_method :summary, :whole
  end
end
