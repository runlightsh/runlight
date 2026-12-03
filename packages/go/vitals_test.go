package runlight

import (
	"fmt"
	"strings"
	"testing"

	"runlight.sh/go/internal/assets"
)

func TestATimeIsKeptRoundedUpSoItNeverGradesBetterThanItWas(t *testing.T) {
	// Google's lines all fall on a step, so a value just over one stays over it.
	for _, c := range [][2]float64{{0, 0}, {2500, 2500}, {2501, 2510}, {2509.9, 2510}, {4001, 4010}, {201, 210}, {10_000, 10_000}, {10_001, 10_100}} {
		if got := roundVital(c[0]); got != int64(c[1]) {
			t.Errorf("%v ms: %d, want %v", c[0], got, c[1])
		}
	}
	// Layout shift in thousandths, worked out in whole ten-thousandths so 0.07 is 70 and not 71.
	for _, c := range [][2]float64{{0, 0}, {0.07, 70}, {0.1, 100}, {0.1001, 101}, {0.25, 250}, {0.2501, 251}, {1.0001, 1010}, {12, 10_000}} {
		if got := roundShift(c[0]); got != int64(c[1]) {
			t.Errorf("CLS %v: %d, want %v", c[0], got, c[1])
		}
	}
}

func TestAVitalsHitNeedsItsPageviewsIDAndAtLeastOneSaneNumber(t *testing.T) {
	parse := func(body string) *Payload { return ParsePayload(body) }
	const base = `"k":"vitals","u":"https://example.com/"`
	p := parse(`{` + base + `,"i":"pv1","v":{"l":2501,"c":0.07,"t":300}}`)
	if p == nil || p.Vitals == nil {
		t.Fatal("a sane vitals hit was dropped")
	}
	show := func(v *int64) string {
		if v == nil {
			return "null"
		}
		return fmt.Sprint(*v)
	}
	if got := strings.Join([]string{show(p.Vitals.LCP), show(p.Vitals.INP), show(p.Vitals.CLS), show(p.Vitals.FCP), show(p.Vitals.TTFB)}, " "); got != "2510 null 70 null 300" {
		t.Errorf("vitals %s", got)
	}
	for label, body := range map[string]string{
		"no pageview":      `{` + base + `,"i":"","v":{"l":1000}}`,
		"nothing measured": `{` + base + `,"i":"pv1","v":{}}`,
		// JSON has no Infinity, so a huge number stands for it.
		"nothing sane: text, negative, infinite, past a minute": `{` + base + `,"i":"pv1","v":{"l":"1000","c":-1,"f":1e999,"t":70000}}`,
		"not an object": `{` + base + `,"i":"pv1","v":[1000]}`,
	} {
		if parse(body) != nil {
			t.Errorf("%s: kept", label)
		}
	}
	// Vitals sent with another kind of hit are not read.
	if p := parse(`{"k":"pageview","u":"https://example.com/","i":"pv1","v":{"l":1000}}`); p == nil || p.Vitals != nil {
		t.Errorf("a pageview's vitals: %+v", p)
	}
}

func TestPercentilesAreTheNearestRankAndBarsBreakOnGooglesLines(t *testing.T) {
	loads := []VitalCount{{Value: 1000, N: 1}, {Value: 2000, N: 1}, {Value: 3000, N: 1}, {Value: 4000, N: 1}}
	at := func(h []VitalCount, p float64) any {
		if v := percentile(h, p); v != nil {
			return *v
		}
		return nil
	}
	for p, want := range map[float64]any{0.5: 2000.0, 0.75: 3000.0, 0.9: 4000.0} {
		if got := at(loads, p); got != want {
			t.Errorf("p%v: %v, want %v", p*100, got, want)
		}
	}
	if got := at(nil, 0.75); got != nil {
		t.Errorf("no loads: %v", got)
	}
	if got := at([]VitalCount{{Value: 500, N: 3}, {Value: 100, N: 1}}, 0.25); got != 100.0 {
		t.Errorf("sorted before it is read: %v", got)
	}
	for _, metric := range VitalMetrics {
		band := VitalBands[metric]
		bins := binned([]VitalCount{{Value: band[0], N: 1}, {Value: band[1], N: 1}}, metric)
		// A load on a line is in the bar that ends on it, so no bar holds loads of two grades.
		good, poor := false, false
		for _, b := range bins {
			good = good || (b.To == band[0] && b.N == 1)
			poor = poor || (b.To == band[1] && b.N == 1)
		}
		if !good || !poor {
			t.Errorf("%s: a bar ends on each line: good %v, poor %v", metric, good, poor)
		}
		if last := bins[len(bins)-1].To; last != band[1]*1.5 {
			t.Errorf("%s: bars run to %v, want half again past the poor line", metric, last)
		}
	}
	if bins := binned([]VitalCount{{Value: 999_999, N: 2}}, "lcp"); bins[len(bins)-1].N != 2 {
		t.Error("the last bar holds everything past the end")
	}
}

func TestTheTrackerIsBuiltTwiceAndOnlyTheBuildWithVitalsMeasuresThem(t *testing.T) {
	if strings.Contains(assets.Tracker, "layout-shift") {
		t.Error("the plain tracker measures layout shift")
	}
	if !strings.Contains(assets.TrackerVitals, "layout-shift") || !strings.Contains(assets.TrackerVitals, "largest-contentful-paint") {
		t.Error("the vitals tracker does not measure them")
	}
}
