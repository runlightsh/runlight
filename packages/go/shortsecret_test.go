package runlight

import (
	"fmt"
	"strings"
	"testing"
)

func TestASecretOrTokenShortEnoughToGuessIsWarnedAboutOnceEachAndRunlightStillRuns(t *testing.T) {
	// Each warning is said once a process, so the test starts from none said.
	warnedMu.Lock()
	warnedShort = map[string]bool{}
	warnedMu.Unlock()
	said := []string{}
	build := func(secret, token string) {
		t.Helper()
		r, err := New(Options{Store: NewStore(newSettingsDb()), Secret: &secret, Logf: func(format string, args ...any) { said = append(said, fmt.Sprintf(format, args...)) }})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := r.Routes(RoutesOptions{Token: &token}); err != nil {
			t.Fatal(err)
		}
	}
	build(strings.Repeat("s", 32), strings.Repeat("t", 32))
	if len(said) != 0 {
		t.Fatalf("32 characters is long enough: %v", said)
	}
	build(strings.Repeat("s", 31), "short")
	build("tiny", "tiny")
	if len(said) != 2 {
		t.Fatalf("once for the secret and once for the token, however many are made: %v", said)
	}
	if !strings.Contains(said[0], "the secret is only 31 characters long") || !strings.Contains(said[1], "the token is only 5 characters long") {
		t.Errorf("%v", said)
	}
	for _, line := range said {
		if !strings.Contains(line, "openssl rand -hex 32") || strings.Contains(line, "short") || strings.Contains(line, strings.Repeat("s", 31)) {
			t.Errorf("never the value itself: %s", line)
		}
	}
}
