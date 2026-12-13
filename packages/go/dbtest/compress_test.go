package dbtest

import (
	"bytes"
	"compress/gzip"
	"context"
	"io"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"
)

var appAsset = regexp.MustCompile(`/assets/app\.[a-f0-9]+\.(js|css)`)

func gunzip(t *testing.T, body []byte) string {
	t.Helper()
	r, err := gzip.NewReader(bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	out, err := io.ReadAll(r)
	if err != nil {
		t.Fatal(err)
	}
	return string(out)
}

func TestTheTrackerIsGzippedForABrowserThatTakesItAndTheSameScriptOnceUnpacked(t *testing.T) {
	s := makeServer(t, "", "")
	plain := s.do("GET", "/s.js", "", "")
	if plain.Header.Get("content-encoding") != "" || plain.Header.Get("vary") != "Accept-Encoding" {
		t.Fatalf("a cache keeps the two apart: %v", plain.Header)
	}
	script := plain.Text()

	packed := s.do("GET", "/s.js", "", "", "accept-encoding", "gzip, deflate, br")
	if packed.Status != 200 || packed.Header.Get("content-encoding") != "gzip" || packed.Header.Get("vary") != "Accept-Encoding" {
		t.Fatalf("%d %v", packed.Status, packed.Header)
	}
	if packed.Header.Get("etag") != plain.Header.Get("etag") || packed.Header.Get("cache-control") != plain.Header.Get("cache-control") {
		t.Fatalf("%v", packed.Header)
	}
	if packed.Header.Get("content-length") != strconv.Itoa(len(packed.Body)) {
		t.Fatalf("content-length %s for %d bytes", packed.Header.Get("content-length"), len(packed.Body))
	}
	if float64(len(packed.Body)) >= float64(len(script))/1.4 {
		t.Fatalf("%d bytes from %d", len(packed.Body), len(script))
	}
	if gunzip(t, packed.Body) != script {
		t.Fatal("unpacked, it is the same script")
	}

	if again := s.do("GET", "/s.js", "", "", "accept-encoding", "gzip, deflate, br"); !bytes.Equal(again.Body, packed.Body) {
		t.Fatal("compressed once and kept")
	}

	fresh := s.do("GET", "/s.js", "", "", "accept-encoding", "gzip", "if-none-match", plain.Header.Get("etag"))
	if fresh.Status != 304 || fresh.Header.Get("content-encoding") != "" || fresh.Header.Get("vary") != "Accept-Encoding" {
		t.Fatalf("the etag still answers a recheck: %d %v", fresh.Status, fresh.Header)
	}

	head := s.do("HEAD", "/s.js", "", "", "accept-encoding", "gzip, deflate, br")
	if head.Header.Get("content-encoding") != "" || len(head.Body) != 0 {
		t.Fatalf("%v %d", head.Header, len(head.Body))
	}
}

func TestTheDashboardsScriptAndStylesAreGzippedToo(t *testing.T) {
	s := makeServer(t, "", "")
	if _, err := s.server.Accounts.SetPassword(context.Background(), "jon@example.com", "a long password", time.Now().UnixMilli(), ""); err != nil {
		t.Fatal(err)
	}
	cookie := cookieOf(s.do("POST", "/login", "", form("email", "jon@example.com", "password", "a long password"), "content-type", formType))
	page := s.do("GET", "/", "", "", "cookie", cookie, "accept-encoding", "gzip")
	if page.Status != 200 || page.Header.Get("content-encoding") != "" {
		t.Fatalf("a signed-in page is never compressed: %d %v", page.Status, page.Header)
	}
	found := appAsset.FindAllString(page.Text(), -1)
	for _, asset := range found {
		plain := s.do("GET", asset, "", "").Text()
		packed := s.do("GET", asset, "", "", "accept-encoding", "gzip, deflate, br")
		if packed.Header.Get("content-encoding") != "gzip" {
			t.Fatalf("%s: %v", asset, packed.Header)
		}
		if gunzip(t, packed.Body) != plain {
			t.Fatal(asset)
		}
	}
	if len(found) != 2 {
		t.Fatalf("%v", found)
	}
}

func TestNothingPrivateIsCompressedNorForABrowserThatDeclines(t *testing.T) {
	s := makeServer(t, "", "")
	if _, err := s.server.Accounts.SetPassword(context.Background(), "jon@example.com", "a long password", time.Now().UnixMilli(), ""); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"/login", "/api/sites", "/healthz"} {
		r := s.do("GET", path, "", "", "accept-encoding", "gzip, deflate, br")
		if r.Header.Get("content-encoding") != "" || strings.Contains(r.Header.Get("vary"), "Accept-Encoding") {
			t.Errorf("%s: %v", path, r.Header)
		}
	}
	// The logo is public but no smaller for it, so it only says it varies.
	logo := s.do("GET", "/logo.png", "", "", "accept-encoding", "gzip, deflate, br")
	if logo.Header.Get("content-encoding") != "" || logo.Header.Get("vary") != "Accept-Encoding" {
		t.Errorf("%v", logo.Header)
	}
	for _, encoding := range []string{"gzip;q=0", "identity", "br", "deflate, *;q=0"} {
		if r := s.do("GET", "/s.js", "", "", "accept-encoding", encoding); r.Header.Get("content-encoding") != "" {
			t.Errorf("%s: %v", encoding, r.Header)
		}
	}
}
