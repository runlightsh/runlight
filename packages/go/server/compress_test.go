package server

import (
	"strings"
	"testing"

	"runlight.sh/go/internal/web"
)

func TestAcceptEncodingIsReadWithItsWeights(t *testing.T) {
	for _, c := range []struct {
		header string
		want   bool
	}{
		{"", false},
		{"gzip", true},
		{"GZIP", true},
		{"x-gzip", true},
		{"br, gzip;q=0.5", true},
		{"gzip; q=0", false},
		{"gzip;q=0.000", false},
		{"*", true},
		{"*;q=0", false},
		// gzip refused by name stays refused.
		{"gzip;q=0, *", false},
		{"deflate, br", false},
		{"gzip;q=abc", false},
	} {
		if got := acceptsGzip(c.header); got != c.want {
			t.Errorf("%q: %v", c.header, got)
		}
	}
}

func TestOnlyPublicAnswersVaryAndASmallOneStaysAsItIs(t *testing.T) {
	c := newCompressor()
	request := web.NewRequest("GET", "https://stats.example.com/small.txt", web.NewHeaders("accept-encoding", "gzip"), nil)
	small := web.NewResponse(200, []byte("small"), "content-type", "text/plain", "cache-control", "public, max-age=60")
	got := c.compress(request, small)
	if got.Header.Get("content-encoding") != "" || got.Header.Get("vary") != "Accept-Encoding" || string(got.Body) != "small" {
		t.Errorf("under a kilobyte stays as it is, and varies: %v", got.Header)
	}
	if small.Header.Has("vary") {
		t.Error("the answer given is left as it was")
	}
	big := []byte(strings.Repeat("a line of text\n", 100))
	for _, cacheControl := range []string{"no-store", "private, max-age=60", "public, no-transform"} {
		answer := web.NewResponse(200, big, "content-type", "text/plain", "cache-control", cacheControl)
		if got := c.compress(request, answer); got != answer || got.Header.Has("vary") {
			t.Errorf("%s: %v", cacheControl, got.Header)
		}
	}
	varied := c.compress(request, web.NewResponse(200, big, "content-type", "text/plain", "cache-control", "public", "vary", "accept-encoding"))
	if varied.Header.Get("vary") != "accept-encoding" || varied.Header.Get("content-encoding") != "gzip" {
		t.Errorf("a Vary that names it already is kept: %v", varied.Header)
	}
}
