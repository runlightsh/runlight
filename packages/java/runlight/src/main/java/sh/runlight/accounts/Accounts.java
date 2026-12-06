package sh.runlight.accounts;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Semaphore;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Supplier;
import java.util.regex.Pattern;
import sh.runlight.Js;
import sh.runlight.Json;
import sh.runlight.db.Db;
import sh.runlight.store.SqlStore;

/**
 * Accounts: who may sign in, their password hashes, two-factor, invites, and the signed cookie that
 * keeps them signed in. The standalone server always has them, and an app turns them on with
 * routes({accounts: true}).
 *
 * <p>The owner can do everything, and nobody else can remove them or change their role; they can
 * hand ownership to an admin. An admin can do everything the owner can apart from that. A member
 * changes sites, goals, links, and the rest, but not people, the mail service, the assistant's
 * settings, or deleting a site. A viewer reads every site's stats and changes nothing.
 *
 * <p>A user is a map with the TypeScript User's keys: id, email, hash, role ("owner", "admin",
 * "member", or "viewer"), createdAt, twoFactor (whether sign-in also asks for a code), and
 * recoveryLeft (recovery codes not yet used). An invite has id, email, role, invitedBy, createdAt,
 * and expiresAt.
 */
public final class Accounts {
  public static final String SESSION_COOKIE = "runlight_session";

  /** Thirty days, renewed on every sign-in. */
  public static final long SESSION_MS = 30 * 86_400_000L;

  public static final int MIN_PASSWORD = 10;

  /** The most sign-in keys the throttle remembers at once. */
  public static final int MAX_THROTTLED = 10_000;

  /** How long an invite link works. */
  public static final long INVITE_MS = 7 * 86_400_000L;

  public static final List<String> ROLES = List.of("owner", "admin", "member", "viewer");

  /** What passes for an email address, with JavaScript's \s. */
  private static final Pattern EMAIL =
      Pattern.compile(
          "^[^" + Js.SPACE + "@<>\"]+@[^" + Js.SPACE + "@<>\"]+\\.[^" + Js.SPACE + "@<>\"]+\\z");

  /** The longest an address can be. Anything longer is refused before the pattern reads it. */
  private static final int MAX_EMAIL = 320;

  private static boolean isEmail(String address) {
    return address.length() <= MAX_EMAIL && EMAIL.matcher(address).find();
  }

  private static final Pattern SPACES = Pattern.compile("[" + Js.SPACE + "]");
  private static final Pattern SIX_DIGITS = Pattern.compile("^\\d{6}\\z");
  private static final Pattern INVITE_CODE = Pattern.compile("^[A-Za-z0-9_-]{20,64}\\z");

  /**
   * A password checked against nothing, so a wrong email takes as long as a wrong password. Made
   * when first needed.
   */
  private static volatile String decoy;

  /** Password checks run at once, in this process, and the most that may wait for one. */
  private static final int CHECKING = 4;

  private static final int WAITING = 64;
  private static final Semaphore CHECKS = new Semaphore(CHECKING, true);
  private static final AtomicInteger WAITERS = new AtomicInteger();

  private final SqlStore store;
  private final String secret;
  private volatile boolean ready;

  public Accounts(SqlStore store, String secret) {
    this.store = store;
    this.secret = secret;
  }

  /** A stored role read back; anything unknown reads as a viewer, the least it could be. */
  public static String roleFrom(Object value) {
    return value instanceof String s && ROLES.contains(s) ? s : "viewer";
  }

  /** Whether a role may invite people. The owner and admins invite as admin, member, or viewer. */
  private static boolean mayInvite(Object role) {
    return "owner".equals(role) || "admin".equals(role);
  }

  /**
   * Changes to who has an account take turns: on Postgres and MySQL across processes, through the
   * database's lock, so two owners demoting each other at once cannot leave none, and a
   * double-clicked invite makes one.
   */
  private <T> T turn(Supplier<T> fn) {
    return store.db().exclusive(db -> fn.get());
  }

  private Db db() {
    return store.db();
  }

  private void init() {
    if (ready) {
      return;
    }
    // Several processes starting at once create the tables one at a time.
    store
        .db()
        .exclusive(
            db -> {
              // MySQL keys TEXT only by a prefix, so there the keyed columns are VARCHAR, in the
              // binary collation the store's tables use.
              boolean my = db.dialect().equals("mysql");
              String table =
                  my ? " DEFAULT CHARSET=utf8mb4 COLLATE=" + SqlStore.MYSQL_COLLATION : "";
              db.run(
                  "CREATE TABLE IF NOT EXISTS rl_users (id "
                      + str(my, 100)
                      + " PRIMARY KEY, email "
                      + str(my, 320)
                      + " NOT NULL UNIQUE, hash TEXT NOT NULL, created_at BIGINT NOT NULL)"
                      + table);
              // Roles came later; a table from before them gains the column, and its accounts stay
              // owners.
              List<Map<String, Object>> columns =
                  db.dialect().equals("sqlite")
                      ? db.all("PRAGMA table_info(rl_users)")
                      : db.all(
                          "SELECT column_name AS name FROM information_schema.columns WHERE table_name = 'rl_users' AND table_schema = "
                              + (my ? "DATABASE()" : "current_schema()"));
              List<String> names = new ArrayList<>();
              for (Map<String, Object> c : columns) {
                Object name = c.containsKey("name") ? c.get("name") : c.get("NAME");
                names.add(name == null ? "" : Js.string(name));
              }
              if (!names.contains("role")) {
                db.run(
                    "ALTER TABLE rl_users ADD COLUMN role "
                        + str(my, 20)
                        + " NOT NULL DEFAULT 'owner'");
              }
              // Two-factor came later still: the secret (sealed), one being set up, recovery code
              // hashes, and the last code's step. And the mark signing out replaces, later again.
              String[][] added = {
                {"totp_secret", "TEXT"},
                {"totp_pending", "TEXT"},
                {"totp_recovery", "TEXT"},
                {"totp_step", "BIGINT"},
                {"signed_out", "TEXT"}
              };
              for (String[] column : added) {
                if (!names.contains(column[0])) {
                  db.run("ALTER TABLE rl_users ADD COLUMN " + column[0] + " " + column[1]);
                }
              }
              db.run(
                  "CREATE TABLE IF NOT EXISTS rl_invites (id "
                      + str(my, 100)
                      + " PRIMARY KEY, email "
                      + str(my, 320)
                      + " NOT NULL UNIQUE, role "
                      + str(my, 20)
                      + " NOT NULL, code_hash "
                      + str(my, 128)
                      + " NOT NULL UNIQUE, invited_by "
                      + str(my, 100)
                      + " NOT NULL, created_at BIGINT NOT NULL, expires_at BIGINT NOT NULL)"
                      + table);
              for (String name : List.of("rl_users", "rl_invites")) {
                var fields =
                    db.dialect().equals("sqlite")
                        ? db.all("PRAGMA table_info(" + name + ")")
                        : db.all(
                            "SELECT column_name AS name FROM information_schema.columns WHERE table_name = '"
                                + name
                                + "' AND table_schema = "
                                + (my ? "DATABASE()" : "current_schema()"));
                if (fields.stream().noneMatch(c -> "site".equals(c.get("name"))))
                  db.run("ALTER TABLE " + name + " ADD COLUMN site TEXT");
              }
              // A server has one owner. One from before, with several, keeps the first and the
              // rest become admins, who can still do everything but remove the owner. Invites to
              // join as an owner become invites as an admin.
              List<Map<String, Object>> owners =
                  db.all("SELECT id FROM rl_users WHERE role = 'owner' ORDER BY created_at, id");
              for (Map<String, Object> extra :
                  owners.subList(Math.min(1, owners.size()), owners.size())) {
                db.run(
                    "UPDATE rl_users SET role = 'admin' WHERE id = ?",
                    List.of(Js.string(extra.get("id"))));
              }
              db.run("UPDATE rl_invites SET role = 'admin' WHERE role = 'owner'");
              return null;
            });
    ready = true;
  }

  private static String str(boolean my, int n) {
    return my ? "VARCHAR(" + n + ")" : "TEXT";
  }

  private static Map<String, Object> first(List<Map<String, Object>> rows) {
    return rows.isEmpty() ? null : rows.get(0);
  }

  private static List<Object> stringList(Object stored) {
    return Js.truthy(stored) ? Js.list(Json.parse(Js.string(stored))) : new ArrayList<>();
  }

  private static Map<String, Object> row(Map<String, Object> r) {
    Map<String, Object> user =
        Json.object(
            "id", Js.string(r.get("id")),
            "email", Js.string(r.get("email")),
            "hash", Js.string(r.get("hash")),
            "role", roleFrom(r.get("role")),
            "createdAt", Js.num(Js.toNumber(r.get("created_at"))),
            "twoFactor", Js.truthy(r.get("totp_secret")),
            "recoveryLeft", (long) stringList(r.get("totp_recovery")).size());
    // A mark signing out replaces, which every session is signed with.
    if (Js.truthy(r.get("signed_out"))) user.put("signedOut", Js.string(r.get("signed_out")));
    return withSite(user, r.get("site"));
  }

  public static Map<String, Object> withSite(Map<String, Object> value, Object site) {
    if (site != null) value.put("site", site);
    return value;
  }

  private static String id(Map<String, Object> user) {
    return (String) user.get("id");
  }

  /**
   * Seals a two-factor secret with the install's secret, so the database alone cannot make codes.
   */
  private String seal(String text) {
    return Crypto.sealText(text, secret);
  }

  private String unseal(String sealed) {
    return Crypto.unsealText(sealed, secret);
  }

  private static String recoveryHashes(List<String> codes) {
    List<Object> hashes = new ArrayList<>();
    for (String code : codes) {
      hashes.add(Crypto.recoveryHash(code));
    }
    return Json.stringify(hashes);
  }

  /** Starts turning on two-factor: a new secret, kept aside until a code from it is confirmed. */
  public String startTwoFactor(String id) {
    init();
    String fresh = Crypto.base32(Crypto.randomBytes(20));
    db().run("UPDATE rl_users SET totp_pending = ? WHERE id = ?", List.of(seal(fresh), id));
    return fresh;
  }

  /**
   * Turns two-factor on once a code from the new secret checks out, and returns ten recovery codes,
   * shown once; null when the code is wrong.
   */
  public List<String> confirmTwoFactor(String id, String code, long now) {
    init();
    Map<String, Object> r =
        first(db().all("SELECT totp_pending FROM rl_users WHERE id = ?", List.of(id)));
    String pending =
        r != null && Js.truthy(r.get("totp_pending"))
            ? unseal(Js.string(r.get("totp_pending")))
            : null;
    Long step =
        pending != null && !pending.isEmpty() ? Crypto.matchStep(pending, code, now, -1) : null;
    if (step == null) {
      return null;
    }
    List<String> recovery = Crypto.recoveryCodes();
    // The code that turned it on is not marked used, so signing in again at once with it works.
    db().run(
            "UPDATE rl_users SET totp_secret = ?, totp_pending = NULL, totp_recovery = ?, totp_step = NULL WHERE id = ?",
            List.of(seal(pending), recoveryHashes(recovery), id));
    return recovery;
  }

  /** New recovery codes in place of the old ones. */
  public List<String> newRecoveryCodes(String id) {
    init();
    List<String> recovery = Crypto.recoveryCodes();
    db().run(
            "UPDATE rl_users SET totp_recovery = ? WHERE id = ?",
            List.of(recoveryHashes(recovery), id));
    return recovery;
  }

  /**
   * Drops a set-up left half done, after too many wrong codes, so it must start again with the
   * password.
   */
  public void cancelTwoFactorSetup(String id) {
    init();
    db().run("UPDATE rl_users SET totp_pending = NULL WHERE id = ?", List.of(id));
  }

  public void disableTwoFactor(String id) {
    init();
    db().run(
            "UPDATE rl_users SET totp_secret = NULL, totp_pending = NULL, totp_recovery = NULL, totp_step = NULL WHERE id = ?",
            List.of(id));
  }

  /**
   * Checks a six-digit code, or a recovery code, for an account with two-factor on. A code works
   * once: one already used, or older, is refused, and a recovery code is crossed off. One check at
   * a time, so two sign-ins at once cannot both use the same code: TypeScript queues them per
   * account in its process, and this port, like the PHP one, takes the database's lock.
   */
  public boolean checkSecondFactor(String id, String code, long now) {
    init();
    return turn(() -> checkSecondFactorNow(id, code, now));
  }

  private boolean checkSecondFactorNow(String id, String code, long now) {
    Map<String, Object> r =
        first(
            db().all(
                    "SELECT totp_secret, totp_recovery, totp_step FROM rl_users WHERE id = ?",
                    List.of(id)));
    if (r == null || !Js.truthy(r.get("totp_secret"))) {
      return false;
    }
    String given = Js.trim(code);
    String digits = SPACES.matcher(given).replaceAll("");
    if (SIX_DIGITS.matcher(digits).matches()) {
      String totp = unseal(Js.string(r.get("totp_secret")));
      long after = r.get("totp_step") == null ? -1 : (long) Js.toNumber(r.get("totp_step"));
      Long step =
          totp != null && !totp.isEmpty() ? Crypto.matchStep(totp, digits, now, after) : null;
      if (step == null) {
        return false;
      }
      // Only if no check since has used this step or a later one: of two at once, one moves it and
      // the other is refused.
      return changed(
              "UPDATE rl_users SET totp_step = ? WHERE id = ? AND (totp_step IS NULL OR totp_step < ?)",
              List.of(step, id, step))
          == 1;
    }
    Object read = r.get("totp_recovery");
    List<Object> hashes = stringList(read);
    // Every hash is compared, each in time that does not depend on where it differs.
    String mine = Crypto.recoveryHash(given);
    int at = -1;
    for (int i = 0; i < hashes.size(); i++) {
      if (Crypto.sameText(Js.string(hashes.get(i)), mine)) {
        at = i;
      }
    }
    if (at < 0) {
      return false;
    }
    hashes.remove(at);
    // Only if the codes are still the ones read, so a code crossed off at the same moment elsewhere
    // is not used twice.
    return changed(
            "UPDATE rl_users SET totp_recovery = ? WHERE id = ? AND totp_recovery = ?",
            List.of(Json.stringify(hashes), id, Js.string(read)))
        == 1;
  }

  /**
   * How many rows a statement on a user changed. SQLite has no lock to lean on across processes, so
   * this is how a write knows it won.
   */
  private long changed(String sql, List<?> params) {
    if (db().dialect().equals("mysql")) {
      return db().affected(sql, params);
    }
    return db().all(sql + " RETURNING id", params).size();
  }

  /**
   * A short-lived ticket naming an account whose password checked out and which still owes a code.
   * Signed like a session, so it cannot be made up.
   */
  public String pendingFor(Map<String, Object> user, long now) {
    return ticket("pending", user, now + 5 * 60_000L);
  }

  /** The account a code-step ticket names. */
  public Map<String, Object> fromPending(String value, long now) {
    return fromTicket("pending", value, now);
  }

  /**
   * A ticket for a sign-in link sent by email, for fifteen minutes. A new password withdraws it.
   */
  public String linkFor(Map<String, Object> user, long now) {
    return ticket("link", user, now + 15 * 60_000L);
  }

  /**
   * The account a sign-in link is for. A link works once: using it withdraws it, and every link
   * sent before it. Uses take turns, so a link opened twice at once lets one in.
   */
  public Map<String, Object> fromLink(String value, long now) {
    Map<String, Object> user = fromTicket("link", value, now);
    if (user == null) {
      return null;
    }
    String[] parts = value.split("\\.", -1);
    double expires = Js.toNumber(parts.length > 1 ? parts[1] : "");
    return turn(
        () -> {
          String key = "login-link-used:" + id(user);
          String used = store.setting(key);
          if (expires <= Js.toNumber(used == null ? 0L : used)) {
            return null;
          }
          // One write that holds only if nobody used a link since it was read, so of two processes
          // opening it at once, or two Accounts on one store, which do not wait for each other's
          // turns, one gets in.
          String mark = Js.string(Js.num(expires));
          boolean won =
              used == null ? store.addSetting(key, mark) : store.swapSetting(key, used, mark);
          return won ? user : null;
        });
  }

  private String ticket(String kind, Map<String, Object> user, long expires) {
    String body = id(user) + "." + expires;
    return body + "." + sign(kind + "." + body, (String) user.get("hash"));
  }

  private Map<String, Object> fromTicket(String kind, String value, long now) {
    String[] parts = value.split("\\.", -1);
    String id = parts[0];
    String expires = parts.length > 1 ? parts[1] : "";
    String signature = parts.length > 2 ? parts[2] : "";
    if (id.isEmpty() || expires.isEmpty() || signature.isEmpty() || !(Js.toNumber(expires) > now)) {
      return null;
    }
    Map<String, Object> user = byId(id);
    if (user == null) {
      return null;
    }
    return Crypto.sameText(
            sign(kind + "." + id + "." + expires, (String) user.get("hash")), signature)
        ? user
        : null;
  }

  public long count() {
    init();
    Map<String, Object> r = first(db().all("SELECT COUNT(*) AS n FROM rl_users"));
    return r == null || r.get("n") == null ? 0 : Js.asLong(r.get("n"));
  }

  public Map<String, Object> byEmail(String email) {
    init();
    Map<String, Object> r =
        first(
            db().all("SELECT * FROM rl_users WHERE email = ?", List.of(Js.lower(Js.trim(email)))));
    return r != null ? row(r) : null;
  }

  public Map<String, Object> byId(String id) {
    init();
    Map<String, Object> r = first(db().all("SELECT * FROM rl_users WHERE id = ?", List.of(id)));
    return r != null ? row(r) : null;
  }

  public List<Map<String, Object>> list() {
    init();
    List<Map<String, Object>> out = new ArrayList<>();
    for (Map<String, Object> r : db().all("SELECT * FROM rl_users ORDER BY created_at, id")) {
      out.add(row(r));
    }
    return out;
  }

  /**
   * Changes a role. The owner's never changes here, and nobody becomes the owner here: see
   * handOver().
   */
  public Map<String, Object> setRole(String id, String role) {
    // The tables first: making them takes the same lock as a turn.
    init();
    return turn(
        () -> {
          Map<String, Object> user = find(id);
          if (user == null) {
            throw new AccountError("Unknown account", "unknown_account");
          }
          if (user.get("role").equals("owner")) {
            throw new AccountError(
                "Only the owner can change their own role, by handing ownership to an admin",
                "owner_protected");
          }
          if (user.get("site") != null && role.equals("admin"))
            throw new AccountError("An admin needs access to all sites", "role_scope");
          if (role.equals("owner")) {
            throw new AccountError("Ownership is handed over by the owner", "owner_hand_over");
          }
          db().run("UPDATE rl_users SET role = ? WHERE id = ?", List.of(role, id));
          // Someone who may no longer invite takes back the invites they sent, so nobody joins on
          // their word.
          if (!mayInvite(role)) {
            db().run("DELETE FROM rl_invites WHERE invited_by = ?", List.of(user.get("email")));
          }
          user.put("role", role);
          return user;
        });
  }

  private Map<String, Object> find(String id) {
    for (Map<String, Object> user : list()) {
      if (id(user).equals(id)) {
        return user;
      }
    }
    return null;
  }

  /** Makes an admin the owner, and the owner an admin. */
  public void handOver(String from, String to) {
    init();
    turn(
        () -> {
          Map<String, Object> owner = find(from);
          Map<String, Object> next = find(to);
          if (owner == null || !owner.get("role").equals("owner")) {
            throw new AccountError("Only the owner can hand over ownership", "owner_hand_over");
          }
          if (next == null) {
            throw new AccountError("Unknown account", "unknown_account");
          }
          if (next.get("site") != null || !next.get("role").equals("admin")) {
            throw new AccountError("Make them an admin first", "owner_needs_admin");
          }
          db().run("UPDATE rl_users SET role = 'owner' WHERE id = ?", List.of(to));
          db().run("UPDATE rl_users SET role = 'admin' WHERE id = ?", List.of(from));
          return null;
        });
  }

  /**
   * Removes the accounts and invitations kept to a site that was deleted. A site made later is
   * often given the same id, from its domain, and they must not find their way into it.
   */
  public void forgetSite(String site) {
    init();
    turn(
        () -> {
          for (Map<String, Object> user : list()) {
            if (site.equals(user.get("site"))) {
              db().run("DELETE FROM rl_users WHERE id = ?", List.of(id(user)));
              store.setSetting("login-link-used:" + id(user), null);
            }
          }
          db().run("DELETE FROM rl_invites WHERE site = ?", List.of(site));
          return null;
        });
  }

  /** Removes an account. The owner cannot be removed. */
  public void remove(String id) {
    // The tables first: making them takes the same lock as a turn.
    init();
    turn(
        () -> {
          Map<String, Object> user = find(id);
          if (user == null) {
            throw new AccountError("Unknown account", "unknown_account");
          }
          if (user.get("role").equals("owner")) {
            throw new AccountError("The owner cannot be removed", "owner_protected");
          }
          db().run("DELETE FROM rl_users WHERE id = ?", List.of(id));
          db().run("DELETE FROM rl_invites WHERE invited_by = ?", List.of(user.get("email")));
          store.setSetting("login-link-used:" + id, null);
          return null;
        });
  }

  /**
   * Makes the first account, the owner, from the setup page, or null when there is one already. It
   * takes a turn, so two setups sent at once with the code make one owner, and the other finds the
   * account made.
   */
  public Map<String, Object> setUp(String email, String password, long now) {
    // The tables first: making them takes the same lock as a turn.
    init();
    return turn(() -> count() == 0 ? setPassword(email, password, now) : null);
  }

  /**
   * As {@link #setPassword(String, String, long, String, String...)}, the role chosen for a new
   * account.
   */
  public Map<String, Object> setPassword(String email, String password, long now) {
    return setPassword(email, password, now, null);
  }

  /**
   * Makes an account, or sets a new password on an existing one. A new account is the owner when it
   * is the first, and otherwise an admin unless a role is given, since a server has one owner.
   */
  public Map<String, Object> setPassword(
      String email, String password, long now, String role, String... sites) {
    String site = sites.length > 0 ? sites[0] : null;
    init();
    if (site != null && (site.isEmpty() || !("member".equals(role) || "viewer".equals(role)))) {
      throw new AccountError("Choose member or viewer for one site", "role_scope");
    }
    String address = Js.lower(Js.trim(email));
    if (!isEmail(address)) {
      throw new AccountError("Enter an email address", "email_invalid");
    }
    if (password.length() < MIN_PASSWORD) {
      throw new AccountError(
          "Use a password of at least " + MIN_PASSWORD + " characters",
          "password_short",
          Json.object("min", Integer.toString(MIN_PASSWORD)));
    }
    String hash = Crypto.hashPassword(password);
    Map<String, Object> existing = byEmail(address);
    if (existing != null) {
      db().run("UPDATE rl_users SET hash = ? WHERE id = ?", List.of(hash, id(existing)));
      existing.put("hash", hash);
      return existing;
    }
    boolean firstOne = count() == 0;
    String given = role != null ? role : firstOne ? "owner" : "admin";
    Map<String, Object> user =
        Json.object(
            "id",
            Crypto.hex(Crypto.randomBytes(12)),
            "email",
            address,
            "hash",
            hash,
            "role",
            given.equals("owner") && !firstOne ? "admin" : given,
            "createdAt",
            now,
            "twoFactor",
            false,
            "recoveryLeft",
            0L);
    db().run(
            "INSERT INTO rl_users (id, email, hash, role, created_at, site) VALUES (?, ?, ?, ?, ?, ?)",
            java.util.Arrays.asList(
                user.get("id"), user.get("email"), user.get("hash"), user.get("role"), now, site));
    return withSite(user, site);
  }

  private static Map<String, Object> inviteRow(Map<String, Object> r) {
    return withSite(
        Json.object(
            "id", Js.string(r.get("id")),
            "email", Js.string(r.get("email")),
            "role", roleFrom(r.get("role")),
            "invitedBy", Js.string(r.get("invited_by")),
            "createdAt", Js.num(Js.toNumber(r.get("created_at"))),
            "expiresAt", Js.num(Js.toNumber(r.get("expires_at")))),
        r.get("site"));
  }

  /** Invites that still work, newest first. Expired ones are cleared on the way. */
  public List<Map<String, Object>> invites(long now) {
    init();
    db().run("DELETE FROM rl_invites WHERE expires_at <= ?", List.of(now));
    List<Map<String, Object>> out = new ArrayList<>();
    for (Map<String, Object> r :
        db().all("SELECT * FROM rl_invites ORDER BY created_at DESC, id")) {
      out.add(inviteRow(r));
    }
    return out;
  }

  /**
   * Invites someone to join with a role, and returns the code for their link as {invite, code}.
   * Asking again replaces the earlier invite, so only the newest link works.
   */
  public Map<String, Object> invite(
      String email, String role, String invitedBy, long now, String... sites) {
    String site = sites.length > 0 ? sites[0] : null;
    init();
    return turn(() -> inviteNow(email, role, invitedBy, now, site));
  }

  private Map<String, Object> inviteNow(
      String email, String role, String invitedBy, long now, String site) {
    if (site != null && (site.isEmpty() || !(role.equals("member") || role.equals("viewer"))))
      throw new AccountError("Choose member or viewer for one site", "role_scope");
    String address = Js.lower(Js.trim(email));
    if (!isEmail(address)) {
      throw new AccountError("Enter an email address", "email_invalid");
    }
    if (byEmail(address) != null) {
      throw new AccountError(
          address + " already has an account", "account_exists", Json.object("email", address));
    }
    String code = Crypto.base64url(Crypto.randomBytes(24));
    Map<String, Object> invite =
        Json.object(
            "id", Crypto.hex(Crypto.randomBytes(12)),
            "email", address,
            "role", role,
            "invitedBy", invitedBy,
            "createdAt", now,
            "expiresAt", now + INVITE_MS);
    db().run("DELETE FROM rl_invites WHERE email = ?", List.of(address));
    db().run(
            "INSERT INTO rl_invites (id, email, role, code_hash, invited_by, created_at, expires_at, site) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            java.util.Arrays.asList(
                invite.get("id"),
                address,
                role,
                codeHash(code),
                invitedBy,
                now,
                now + INVITE_MS,
                site));
    return Json.object("invite", withSite(invite, site), "code", code);
  }

  private static String codeHash(String code) {
    return Crypto.hex(Crypto.sha256(code));
  }

  /** The invite a link's code belongs to, while it still works. */
  public Map<String, Object> inviteByCode(String code, long now) {
    init();
    if (!INVITE_CODE.matcher(code).matches()) {
      return null;
    }
    Map<String, Object> r =
        first(
            db().all(
                    "SELECT * FROM rl_invites WHERE code_hash = ? AND expires_at > ?",
                    List.of(codeHash(code), now)));
    return r != null ? inviteRow(r) : null;
  }

  public boolean cancelInvite(String id) {
    init();
    int before = db().all("SELECT id FROM rl_invites WHERE id = ?", List.of(id)).size();
    db().run("DELETE FROM rl_invites WHERE id = ?", List.of(id));
    return before > 0;
  }

  /**
   * Turns an invite into an account with the password its person chose. The link then stops
   * working. It takes a turn, so it cannot cross a removal of whoever sent it, and the sender must
   * still be someone who may invite.
   */
  public Map<String, Object> acceptInvite(String code, String password, long now) {
    // The tables first: making them takes the same lock as a turn.
    init();
    return turn(
        () -> {
          Map<String, Object> invite = inviteByCode(code, now);
          if (invite == null) {
            throw inviteGone();
          }
          Map<String, Object> sender = byEmail((String) invite.get("invitedBy"));
          if (sender == null || sender.get("site") != null || !mayInvite(sender.get("role"))) {
            db().run("DELETE FROM rl_invites WHERE id = ?", List.of(invite.get("id")));
            throw inviteGone();
          }
          String email = (String) invite.get("email");
          if (byEmail(email) != null) {
            throw new AccountError(
                email + " already has an account", "account_exists", Json.object("email", email));
          }
          Map<String, Object> user =
              setPassword(
                  email, password, now, (String) invite.get("role"), (String) invite.get("site"));
          db().run("DELETE FROM rl_invites WHERE id = ?", List.of(invite.get("id")));
          return user;
        });
  }

  private static AccountError inviteGone() {
    return new AccountError(
        "This invite has expired or was already used. Ask for a new one.", "invite_gone");
  }

  /**
   * The account for an email and password, or null. Takes the same time either way. Only a few
   * checks run at once; with too many waiting it throws an AccountError coded "busy".
   */
  public Map<String, Object> signIn(String email, String password) {
    Map<String, Object> user = byEmail(email);
    if (user == null) {
      String against = decoy;
      if (against == null) {
        against = Crypto.hashPassword(Crypto.hex(Crypto.randomBytes(16)));
        decoy = against;
      }
      String hash = against;
      slot(() -> Crypto.checkPassword(password, hash));
      return null;
    }
    String stored = (String) user.get("hash");
    if (!slot(() -> Crypto.checkPassword(password, stored))) {
      return null;
    }
    if (!Crypto.weakerThanNow(stored)) {
      return user;
    }
    // A hash from before the cost rose is made again now that the password is here, unless it
    // changed meanwhile.
    String hash = slot(() -> Crypto.hashPassword(password));
    db().run(
            "UPDATE rl_users SET hash = ? WHERE id = ? AND hash = ?",
            List.of(hash, id(user), stored));
    Map<String, Object> now = byId(id(user));
    return now != null ? now : user;
  }

  /**
   * Runs a password check when one of the few slots is free, so a flood of sign-ins cannot take
   * every core. Past the queue's length it refuses at once, with an AccountError coded "busy".
   * Scrypt's own turns, about one per core, still bound every derivation's memory besides.
   */
  static <T> T slot(Supplier<T> fn) {
    if (!CHECKS.tryAcquire()) {
      if (WAITERS.incrementAndGet() > WAITING) {
        WAITERS.decrementAndGet();
        throw new AccountError(
            "Runlight is busy checking other sign-ins. Try again in a moment.", "busy");
      }
      try {
        CHECKS.acquireUninterruptibly();
      } finally {
        WAITERS.decrementAndGet();
      }
    }
    try {
      return fn.get();
    } finally {
      CHECKS.release();
    }
  }

  /** How many password checks wait for a slot now, for tests. */
  static int waitingChecks() {
    return WAITERS.get();
  }

  /**
   * A cookie value naming the user and when it expires, signed with the server's secret and the
   * user's password hash, so changing a password signs out every other browser.
   */
  public String sessionFor(Map<String, Object> user, long now) {
    long expires = now + SESSION_MS;
    String body = id(user) + "." + expires;
    return body + "." + sign(body, sessionKey(user));
  }

  /** The signed-in user for a cookie value, or null. */
  public Map<String, Object> fromSession(String value, long now) {
    String[] parts = value.split("\\.", -1);
    String id = parts[0];
    String expires = parts.length > 1 ? parts[1] : "";
    String signature = parts.length > 2 ? parts[2] : "";
    if (id.isEmpty() || expires.isEmpty() || signature.isEmpty() || !(Js.toNumber(expires) > now)) {
      return null;
    }
    Map<String, Object> user = byId(id);
    if (user == null) {
      return null;
    }
    return Crypto.sameText(sign(id + "." + expires, sessionKey(user)), signature) ? user : null;
  }

  /**
   * A mark for an app's sign-in token, signed as a session is, so whatever ends the account's
   * sessions (a new password, two-factor switched on or off, signing out everywhere) ends the app's
   * sign-in too.
   */
  public String appMark(Map<String, Object> user, String token) {
    return sign("app." + token, sessionKey(user));
  }

  /** The account an app's sign-in token acts as, while its mark still holds, or null. */
  public Map<String, Object> fromAppMark(String id, String token, String mark) {
    Map<String, Object> user = byId(id);
    if (user == null) {
      return null;
    }
    return Crypto.sameText(sign("app." + token, sessionKey(user)), mark) ? user : null;
  }

  /** Ends every session an account has, in every browser, as signing out does. */
  public void endSessions(String id) {
    init();
    db().run(
            "UPDATE rl_users SET signed_out = ? WHERE id = ?",
            List.of(Crypto.hex(Crypto.randomBytes(8)), id));
  }

  /**
   * What a session is signed with: the password hash, whether two-factor is on, and a mark that
   * signing out replaces, so changing any of them ends other sessions.
   */
  private static String sessionKey(Map<String, Object> user) {
    Object signedOut = user.get("signedOut");
    return user.get("hash")
        + (Boolean.TRUE.equals(user.get("twoFactor")) ? ".2fa" : "")
        + (Js.truthy(signedOut) ? "." + signedOut : "");
  }

  /**
   * A long-lived mark for a browser that signed in to an account. With it, failed tries by others
   * against that account cannot lock this browser out; the per-address limit still applies. A new
   * password withdraws it.
   */
  public String deviceFor(Map<String, Object> user) {
    return id(user) + "." + sign("device." + id(user), (String) user.get("hash"));
  }

  public boolean trustsDevice(String value, Map<String, Object> user) {
    String[] parts = value.split("\\.", -1);
    String id = parts[0];
    String signature = parts.length > 1 ? parts[1] : "";
    if (!id.equals(user.get("id")) || signature.isEmpty()) {
      return false;
    }
    return Crypto.sameText(sign("device." + id(user), (String) user.get("hash")), signature);
  }

  private String sign(String body, String hash) {
    return Crypto.signature(secret, body, hash);
  }
}
