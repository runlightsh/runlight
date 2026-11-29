package sh.runlight;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import org.junit.jupiter.api.Test;
import sh.runlight.routes.Make;
import sh.runlight.store.Stores;

/** short-secret.test.ts, ported: a secret or token short enough to guess is warned about once. */
class ShortSecretTest {
  @Test
  void aSecretOrTokenShortEnoughToGuessIsWarnedAboutOnceEach() {
    Set<String> warned = new HashSet<>();
    List<String> said = new ArrayList<>();
    Runlight.warnIfShort("secret", "s".repeat(32), warned, said::add);
    Runlight.warnIfShort("token", "t".repeat(32), warned, said::add);
    Runlight.warnIfShort("token", null, warned, said::add);
    Runlight.warnIfShort("token", "", warned, said::add);
    assertEquals(0, said.size(), "32 characters is long enough, and none is no secret to guess");

    Runlight.warnIfShort("secret", "s".repeat(31), warned, said::add);
    Runlight.warnIfShort("token", "short", warned, said::add);
    Runlight.warnIfShort("secret", "tiny", warned, said::add);
    Runlight.warnIfShort("token", "tiny", warned, said::add);
    assertEquals(2, said.size(), "once for the secret and once for the token, however many");
    assertTrue(said.get(0).contains("the secret is only 31 characters long"), said.get(0));
    assertTrue(said.get(1).contains("the token is only 5 characters long"), said.get(1));
    assertTrue(said.stream().allMatch(line -> line.contains("openssl rand -hex 32")));
    assertFalse(
        said.stream().anyMatch(line -> line.contains("short") || line.contains("s".repeat(31))),
        "never the value itself");
  }

  @Test
  void runlightStillRunsWithAShortOne() {
    Runlight rl =
        new Runlight(
            new Runlight.Options()
                .store(Stores.sqlite(":memory:"))
                .site(Json.object("hostnames", List.of("example.com")))
                .secret("tiny"));
    Routes routes = rl.routes(new Routes.Options().token("short"));
    assertEquals(
        200, routes.handle(Make.owner("/runlight/api/sites", "GET", null, "short")).status());
  }
}
