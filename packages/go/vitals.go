package runlight

import (
	"context"
	"math"
	"slices"
	"sort"

	"runlight.sh/go/internal/js"
)

// VitalBands are Google's bands for each vital: good at or under the first number, poor over the second,
// and needing improvement between. Times in milliseconds, layout shift in thousandths.
var VitalBands = map[string][2]float64{
	"lcp":  {2500, 4000},
	"inp":  {200, 500},
	"cls":  {100, 250},
	"fcp":  {1800, 3000},
	"ttfb": {800, 1800},
}

// vitalPages is how many pages the report lists, the most measured first.
const vitalPages = 10

// vitalBinStep is how wide each bar of a vital's spread is: steps that both of Google's lines fall on, so no
// bar holds loads of two grades, out to half again past the poor line. LCP has 24 bars, INP, CLS, and FCP
// 30, and TTFB 27.
var vitalBinStep = map[string]float64{"lcp": 250, "inp": 25, "cls": 12.5, "fcp": 150, "ttfb": 100}

// VitalBin is one bar of a vital's spread: its upper bound and how many page loads it holds.
type VitalBin struct {
	To float64 `json:"to"`
	N  int64   `json:"n"`
}

// percentile is the value at a percentile of a histogram of values and counts, sorted or not; nil when it
// counts nothing.
func percentile(histogram []VitalCount, p float64) *float64 {
	sorted := slices.Clone(histogram)
	sort.SliceStable(sorted, func(i, j int) bool { return sorted[i].Value < sorted[j].Value })
	var total int64
	for _, h := range sorted {
		total += h.N
	}
	if total == 0 {
		return nil
	}
	// The nearest-rank percentile: the smallest value that at least p of the loads were at or under.
	rank := math.Max(1, math.Ceil(p*float64(total)))
	var seen int64
	for _, h := range sorted {
		seen += h.N
		if float64(seen) >= rank {
			v := h.Value
			return &v
		}
	}
	v := sorted[len(sorted)-1].Value
	return &v
}

// binned is a histogram of values and counts as equal bars up to half again past the poor line (see
// vitalBinStep). A bar holds the loads over the bar before's bound and up to its own (the first from 0), so
// both of Google's lines are bounds. The last bar also counts every load past the end.
func binned(histogram []VitalCount, metric string) []VitalBin {
	step := vitalBinStep[metric]
	count := int(js.Round(VitalBands[metric][1] * 1.5 / step))
	bins := make([]VitalBin, count)
	for i := range bins {
		bins[i].To = float64(i+1) * step
	}
	for _, h := range histogram {
		at := int(math.Min(float64(count-1), math.Max(0, math.Ceil(h.Value/step)-1)))
		bins[at].N += h.N
	}
	return bins
}

// percentileValue is a percentile as the report writes it: the number, or null.
func percentileValue(p *float64) any {
	if p == nil {
		return nil
	}
	return *p
}

// summary is a vital's count, percentiles, and the share of loads in each of Google's bands, adding up to 1
// when any were measured.
func summary(histogram []VitalCount, metric string) *js.Object {
	var n, goodN, poorN int64
	band := VitalBands[metric]
	for _, h := range histogram {
		n += h.N
		if h.Value <= band[0] {
			goodN += h.N
		}
		if h.Value > band[1] {
			poorN += h.N
		}
	}
	share := func(k int64) float64 {
		if n == 0 {
			return 0
		}
		return float64(k) / float64(n)
	}
	return js.NewObject(
		"n", n,
		"p50", percentileValue(percentile(histogram, 0.5)),
		"p75", percentileValue(percentile(histogram, 0.75)),
		"p90", percentileValue(percentile(histogram, 0.9)),
		"good", share(goodN),
		"improve", share(n-goodN-poorN),
		"poor", share(poorN),
	)
}

// vitalsReport is the Core Web Vitals report for a range, with each vital's p75 over the compared range when
// there is one (compared not nil), as an object to add the site, range, and setting to.
func vitalsReport(ctx context.Context, store *Store, query Query, buckets []Bucket, compared *Query) (*js.Object, error) {
	var loads, measured, passed, previousMeasured, previousPassed int64
	var pages, places []LoadCount
	if err := sideBySide(
		func() (err error) { loads, measured, passed, err = store.VitalsPassed(ctx, query, VitalBands); return },
		func() error {
			if compared == nil {
				return nil
			}
			var err error
			_, previousMeasured, previousPassed, err = store.VitalsPassed(ctx, *compared, VitalBands)
			return err
		},
		func() (err error) { pages, err = store.VitalsPages(ctx, query, vitalPages); return },
		func() (err error) { places, err = store.VitalsCountries(ctx, query, vitalPages); return },
	); err != nil {
		return nil, err
	}
	paths := make([]string, len(pages))
	byPage := make([]*js.Object, len(pages))
	for i, p := range pages {
		paths[i] = p.Value
		byPage[i] = js.NewObject("path", p.Value, "loads", p.Loads, "lcp", nil, "inp", nil, "cls", nil, "fcp", nil, "ttfb", nil)
	}
	codes := make([]string, len(places))
	byCountry := make([]*js.Object, len(places))
	for i, c := range places {
		codes[i] = c.Value
		byCountry[i] = js.NewObject("country", c.Value, "loads", c.Loads, "lcp", nil, "inp", nil, "cls", nil, "fcp", nil, "ttfb", nil)
	}
	metrics := &js.Object{}
	for _, metric := range VitalMetrics {
		var rows, earlier, perPage, perCountry []VitalCount
		if err := sideBySide(
			func() (err error) { rows, err = store.VitalsHistogram(ctx, query, metric, buckets, nil); return },
			func() error {
				if compared == nil {
					return nil
				}
				var err error
				earlier, err = store.VitalsHistogram(ctx, *compared, metric, nil, nil)
				return err
			},
			func() (err error) { perPage, err = store.VitalsHistogram(ctx, query, metric, nil, paths); return },
			func() (err error) { perCountry, err = store.VitalsCountryHistogram(ctx, query, metric, codes); return },
		); err != nil {
			return nil, err
		}
		series := map[string][]any{"p50": {}, "p75": {}, "p90": {}}
		for i := range buckets {
			at := []VitalCount{}
			for _, r := range rows {
				if r.I == i {
					at = append(at, r)
				}
			}
			series["p50"] = append(series["p50"], percentileValue(percentile(at, 0.5)))
			series["p75"] = append(series["p75"], percentileValue(percentile(at, 0.75)))
			series["p90"] = append(series["p90"], percentileValue(percentile(at, 0.9)))
		}
		out := summary(rows, metric)
		out.Set("bins", binned(rows, metric))
		out.Set("series", js.NewObject("p50", series["p50"], "p75", series["p75"], "p90", series["p90"]))
		if compared != nil {
			out.Set("previous", percentileValue(percentile(earlier, 0.75)))
		}
		metrics.Set(metric, out)
		for i, path := range paths {
			byPage[i].Set(metric, percentileValue(percentile(keyed(perPage, path), 0.75)))
		}
		for i, code := range codes {
			byCountry[i].Set(metric, percentileValue(percentile(keyed(perCountry, code), 0.75)))
		}
	}
	starts := make([]int64, len(buckets))
	for i, b := range buckets {
		starts[i] = b.Start
	}
	report := js.NewObject("starts", starts, "loads", loads, "passed", js.NewObject("measured", measured, "passed", passed))
	if compared != nil {
		report.Set("previousPassed", js.NewObject("measured", previousMeasured, "passed", previousPassed))
	}
	report.Set("metrics", metrics)
	report.Set("pages", byPage)
	report.Set("countries", byCountry)
	return report, nil
}

// keyed is the counts of a histogram on one page or in one country.
func keyed(histogram []VitalCount, key string) []VitalCount {
	out := []VitalCount{}
	for _, h := range histogram {
		if h.Key == key {
			out = append(out, h)
		}
	}
	return out
}
