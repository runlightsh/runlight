defmodule Runlight.Accounts do
  @moduledoc """
  Accounts: who may sign in, their password hashes, two-factor, invites, and
  the signed cookie that keeps them signed in (the SDK's accounts/auth.ts).
  An app turns them on with `Runlight.routes(rl, accounts: true)`.

  The owner can do everything, and nobody else can remove them or change their
  role; they can hand ownership to an admin. An admin can do everything the
  owner can apart from that. A member changes sites, goals, links, and the
  rest, but not people, the mail service, the assistant's settings, or
  deleting a site. A viewer reads every site's stats and changes nothing.

  A user is a JavaScript object: id, email, hash, role, createdAt,
  twoFactor, and recoveryLeft, and signedOut once the account has signed out.
  """

  alias Runlight.AccountError
  alias Runlight.Crypto
  alias Runlight.Db
  alias Runlight.JS
  alias Runlight.JS.Object
  alias Runlight.State
  alias Runlight.Store
  alias Runlight.Store.Sql

  defstruct [:rl, :store, :secret]

  @type t :: %__MODULE__{}

  @doc "The session cookie's name."
  def session_cookie, do: "runlight_session"

  @doc "Thirty days, renewed on every sign-in."
  def session_ms, do: 30 * 86_400_000

  @doc "The shortest password taken."
  def min_password, do: 10

  @doc "How long an invite link works."
  def invite_ms, do: 7 * 86_400_000

  @roles ["owner", "admin", "member", "viewer"]
  @step_ms 30_000
  # Password checks run at once, per instance, and the most that may wait for one.
  @checking 4
  @waiting 64

  @doc "Accounts in an instance's database, signing with `secret`."
  @spec new(Runlight.t(), String.t()) :: t()
  def new(%Runlight{} = rl, secret), do: %__MODULE__{rl: rl, store: rl.store, secret: secret}

  # A stored role read back; anything unknown reads as a viewer, the least it could be.
  defp role_from(value), do: if(value in @roles, do: value, else: "viewer")

  # Whether a role may invite people. The owner and admins invite as admin, member, or viewer.
  defp may_invite?(role), do: role in ["owner", "admin"]

  defp db(acc), do: acc.store.db
  defp all(acc, sql, params \\ []), do: Db.all(db(acc), sql, params)
  defp run(acc, sql, params \\ []), do: Db.run(db(acc), sql, params)
  # How many rows a statement changed. SQLite has no lock, so this is how a write knows it won.
  defp changed(acc, sql, params) do
    if dialect(acc) == "mysql",
      do: Db.affected(db(acc), sql, params),
      else: length(all(acc, "#{sql} RETURNING id", params))
  end

  defp first(acc, sql, params), do: acc |> all(sql, params) |> List.first()
  defp dialect(acc), do: Db.dialect(db(acc))

  @dialyzer {:nowarn_function, refuse: 2, invite_gone: 0}
  defp refuse(message, code, params \\ []), do: raise(AccountError, message: message, code: code, params: params)

  # Changes to who has an account take turns, in this process and, on Postgres and MySQL, across processes, so two
  # owners demoting each other at once cannot leave none, and a double-clicked invite makes one.
  defp turn(acc, fun) do
    State.one_at_a_time(acc.rl.table, :accounts_turn, fn -> Db.exclusive(db(acc), fn _ -> fun.() end) end)
  end

  @doc false
  def init(acc) do
    table = acc.rl.table

    unless State.get(table, :accounts_ready) do
      State.one_at_a_time(table, :accounts_init, fn ->
        unless State.get(table, :accounts_ready) do
          # Several processes starting at once create the tables one at a time.
          Db.exclusive(db(acc), fn _ -> create(acc) end)
          State.put(table, :accounts_ready, true)
        end
      end)
    end

    :ok
  end

  defp create(acc) do
    # MySQL keys TEXT only by a prefix, so there the keyed columns are VARCHAR, in the binary collation the store's
    # tables use.
    my = dialect(acc) == "mysql"
    str = fn n -> if my, do: "VARCHAR(#{n})", else: "TEXT" end
    table = if my, do: " DEFAULT CHARSET=utf8mb4 COLLATE=#{Sql.mysql_collation()}", else: ""

    run(
      acc,
      "CREATE TABLE IF NOT EXISTS rl_users (id #{str.(100)} PRIMARY KEY, email #{str.(320)} NOT NULL UNIQUE, hash TEXT NOT NULL, created_at BIGINT NOT NULL)#{table}"
    )

    # Roles came later; a table from before them gains the column, and its accounts stay owners.
    columns =
      if dialect(acc) == "sqlite",
        do: all(acc, "PRAGMA table_info(rl_users)"),
        else:
          all(
            acc,
            "SELECT column_name AS name FROM information_schema.columns WHERE table_name = 'rl_users' AND table_schema = #{if my, do: "DATABASE()", else: "current_schema()"}"
          )

    names = Enum.map(columns, &JS.string(&1["name"] || &1["NAME"] || &1["COLUMN_NAME"]))
    unless "role" in names, do: run(acc, "ALTER TABLE rl_users ADD COLUMN role #{str.(20)} NOT NULL DEFAULT 'owner'")

    # Two-factor came later still: the secret (sealed), one being set up, recovery code hashes, and the last code's
    # step. And the mark signing out replaces, later again.
    for {name, type} <- [
          {"totp_secret", "TEXT"},
          {"totp_pending", "TEXT"},
          {"totp_recovery", "TEXT"},
          {"totp_step", "BIGINT"},
          {"signed_out", "TEXT"}
        ],
        name not in names do
      run(acc, "ALTER TABLE rl_users ADD COLUMN #{name} #{type}")
    end

    run(
      acc,
      "CREATE TABLE IF NOT EXISTS rl_invites (id #{str.(100)} PRIMARY KEY, email #{str.(320)} NOT NULL UNIQUE, role #{str.(20)} NOT NULL, code_hash #{str.(128)} NOT NULL UNIQUE, invited_by #{str.(100)} NOT NULL, created_at BIGINT NOT NULL, expires_at BIGINT NOT NULL)#{table}"
    )

    for name <- ["rl_users", "rl_invites"] do
      fields =
        if dialect(acc) == "sqlite",
          do: all(acc, "PRAGMA table_info(#{name})"),
          else:
            all(
              acc,
              "SELECT column_name AS name FROM information_schema.columns WHERE table_name = '#{name}' AND table_schema = #{if my, do: "DATABASE()", else: "current_schema()"}"
            )

      unless Enum.any?(fields, &(&1["name"] == "site")), do: run(acc, "ALTER TABLE #{name} ADD COLUMN site TEXT")
    end

    # A server has one owner. One from before, with several, keeps the first and the rest become admins. Invites to
    # join as an owner become invites as an admin.
    owners = all(acc, "SELECT id FROM rl_users WHERE role = 'owner' ORDER BY created_at, id")

    for extra <- Enum.drop(owners, 1),
        do: run(acc, "UPDATE rl_users SET role = 'admin' WHERE id = ?", [JS.string(extra["id"])])

    run(acc, "UPDATE rl_invites SET role = 'admin' WHERE role = 'owner'")
  end

  def with_site(value, nil), do: value
  def with_site(value, site), do: Object.put(value, "site", site)

  defp row(r) do
    recovery =
      case r["totp_recovery"] do
        v when v in [nil, ""] -> []
        v -> JS.parse!(JS.string(v))
      end

    JS.obj(
      id: JS.string(r["id"]),
      email: JS.string(r["email"]),
      hash: JS.string(r["hash"]),
      role: role_from(r["role"]),
      createdAt: JS.number(r["created_at"]),
      twoFactor: JS.truthy?(r["totp_secret"]),
      recoveryLeft: length(recovery)
    )
    |> with_signed_out(r["signed_out"])
    |> with_site(r["site"])
  end

  # A mark signing out replaces, which every session is signed with.
  defp with_signed_out(value, mark) when mark in [nil, ""], do: value
  defp with_signed_out(value, mark), do: Object.put(value, "signedOut", JS.string(mark))

  # Two-factor: TOTP as authenticator apps expect it (RFC 6238): SHA-1, six digits, 30 seconds.

  # Ten one-use recovery codes, like "k7dq-2mfa".
  defp recovery_codes do
    for _ <- 1..10 do
      raw = 5 |> Crypto.random_bytes() |> Crypto.base32() |> String.downcase()
      "#{binary_part(raw, 0, 4)}-#{binary_part(raw, 4, 4)}"
    end
  end

  @doc false
  def recovery_hash(code),
    do: code |> String.replace(~r/[^a-z0-9]/i, "") |> JS.lower() |> Crypto.sha256() |> Crypto.hex()

  defp code_hash(code), do: code |> Crypto.sha256() |> Crypto.hex()

  @doc "Starts turning on two-factor: a new secret, kept aside until a code from it is confirmed."
  def start_two_factor(acc, id) do
    init(acc)
    secret = Crypto.base32(Crypto.random_bytes(20))
    run(acc, "UPDATE rl_users SET totp_pending = ? WHERE id = ?", [Crypto.seal_text(secret, acc.secret), id])
    secret
  end

  @doc "Turns two-factor on once a code from the new secret checks out, and returns ten recovery codes, shown once."
  def confirm_two_factor(acc, id, code, now) do
    init(acc)
    r = first(acc, "SELECT totp_pending FROM rl_users WHERE id = ?", [id])
    secret = if r && JS.truthy?(r["totp_pending"]), do: Crypto.unseal_text(JS.string(r["totp_pending"]), acc.secret)
    step = if secret, do: match_step(secret, code, now, -1)

    if step == nil do
      nil
    else
      recovery = recovery_codes()
      # The code that turned it on is not marked used, so signing in again at once with it works.
      run(
        acc,
        "UPDATE rl_users SET totp_secret = ?, totp_pending = NULL, totp_recovery = ?, totp_step = NULL WHERE id = ?",
        [
          Crypto.seal_text(secret, acc.secret),
          JS.stringify(Enum.map(recovery, &recovery_hash/1)),
          id
        ]
      )

      recovery
    end
  end

  @doc "New recovery codes in place of the old ones."
  def new_recovery_codes(acc, id) do
    init(acc)
    recovery = recovery_codes()

    run(acc, "UPDATE rl_users SET totp_recovery = ? WHERE id = ?", [
      JS.stringify(Enum.map(recovery, &recovery_hash/1)),
      id
    ])

    recovery
  end

  @doc "Drops a set-up left half done, after too many wrong codes, so it must start again with the password."
  def cancel_two_factor_setup(acc, id) do
    init(acc)
    run(acc, "UPDATE rl_users SET totp_pending = NULL WHERE id = ?", [id])
  end

  def disable_two_factor(acc, id) do
    init(acc)

    run(
      acc,
      "UPDATE rl_users SET totp_secret = NULL, totp_pending = NULL, totp_recovery = NULL, totp_step = NULL WHERE id = ?",
      [id]
    )
  end

  @doc """
  Checks a six-digit code, or a recovery code, for an account with two-factor
  on. A code works once: one already used, or older, is refused, and a
  recovery code is crossed off. One check at a time per account here, and the
  database has the last word, since another process does not wait.
  """
  def check_second_factor(acc, id, code, now) do
    State.one_at_a_time(acc.rl.table, {:second_factor, id}, fn -> check_second_factor_now(acc, id, code, now) end)
  end

  defp check_second_factor_now(acc, id, code, now) do
    init(acc)
    r = first(acc, "SELECT totp_secret, totp_recovery, totp_step FROM rl_users WHERE id = ?", [id])

    if r == nil or not JS.truthy?(r["totp_secret"]) do
      false
    else
      given = JS.trim(code)
      digits = String.replace(given, ~r/\s/u, "")

      if Regex.match?(~r/\A\d{6}\z/, digits) do
        secret = Crypto.unseal_text(JS.string(r["totp_secret"]), acc.secret)
        after_step = if r["totp_step"] == nil, do: -1, else: JS.number(r["totp_step"])
        step = if secret, do: match_step(secret, digits, now, after_step)

        if step == nil do
          false
        else
          # Only if no check since has used this step or a later one: of two at once, one moves it and the other
          # is refused.
          changed(acc, "UPDATE rl_users SET totp_step = ? WHERE id = ? AND (totp_step IS NULL OR totp_step < ?)", [
            step,
            id,
            step
          ]) == 1
        end
      else
        read = if JS.truthy?(r["totp_recovery"]), do: JS.string(r["totp_recovery"])
        hashes = if read, do: JS.parse!(read), else: []
        # Every hash is compared, each in time that does not depend on where it differs.
        mine = recovery_hash(given)

        found =
          hashes
          |> Enum.with_index()
          |> Enum.reduce(nil, fn {hash, i}, at -> if Crypto.same_text?(JS.string(hash), mine), do: i, else: at end)

        case found do
          nil ->
            false

          at ->
            # Only if the codes are still the ones read, so a code crossed off at the same moment elsewhere is not
            # used twice.
            changed(acc, "UPDATE rl_users SET totp_recovery = ? WHERE id = ? AND totp_recovery = ?", [
              JS.stringify(List.delete_at(hashes, at)),
              id,
              read
            ]) == 1
        end
      end
    end
  end

  # The time step a code matches, one step either side for clocks that drift, newer than `after`; else nil.
  @doc false
  def match_step(secret, code, now, after_step) do
    current = Integer.floor_div(now, @step_ms)

    # Every step is worked out and compared in time that does not depend on where the code differs. The current
    # step is checked last, so it is the one kept if two should match.
    Enum.reduce([current + 1, current - 1, current], nil, fn step, found ->
      if Crypto.same_text?(Crypto.totp(secret, step), code) and step > after_step, do: step, else: found
    end)
  end

  @doc "A short-lived ticket naming an account whose password checked out and which still owes a code."
  def pending_for(acc, user, now), do: ticket(acc, "pending", user, now + 5 * 60_000)

  @doc "The account a code-step ticket names."
  def from_pending(acc, value, now), do: from_ticket(acc, "pending", value, now)

  @doc "A ticket for a sign-in link sent by email, for fifteen minutes. A new password withdraws it."
  def link_for(acc, user, now), do: ticket(acc, "link", user, now + 15 * 60_000)

  @doc """
  The account a sign-in link is for. A link works once: using it withdraws it,
  and every link sent before it.
  """
  def from_link(acc, value, now) do
    case from_ticket(acc, "link", value, now) do
      nil ->
        nil

      user ->
        expires = value |> String.split(".") |> Enum.at(1) |> JS.number()

        turn(acc, fn ->
          key = "login-link-used:#{user["id"]}"
          used = Store.setting(acc.store, key)

          if expires <= JS.number(used || 0) do
            nil
          else
            # One write that holds only if nobody used a link since it was read, so of two processes opening it at
            # once, which do not wait for each other's turns on SQLite, one gets in.
            won =
              if used == nil,
                do: Store.add_setting(acc.store, key, JS.string(expires)),
                else: Store.swap_setting(acc.store, key, used, JS.string(expires))

            if won, do: user
          end
        end)
    end
  end

  defp ticket(acc, kind, user, expires) do
    body = "#{user["id"]}.#{expires}"
    "#{body}.#{sign(acc, "#{kind}.#{body}", user["hash"])}"
  end

  defp from_ticket(acc, kind, value, now) do
    case String.split(value, ".") do
      [id, expires, signature | _] when id != "" and expires != "" and signature != "" ->
        n = JS.number(expires)

        if is_number(n) and n > now do
          case by_id(acc, id) do
            nil -> nil
            user -> if Crypto.same_text?(sign(acc, "#{kind}.#{id}.#{expires}", user["hash"]), signature), do: user
          end
        end

      _ ->
        nil
    end
  end

  def count(acc) do
    init(acc)
    r = first(acc, "SELECT COUNT(*) AS n FROM rl_users", [])
    JS.number(JS.nullish(r && r["n"], 0))
  end

  def by_email(acc, email) do
    init(acc)
    r = first(acc, "SELECT * FROM rl_users WHERE email = ?", [email |> JS.trim() |> JS.lower()])
    r && row(r)
  end

  def by_id(acc, id) do
    init(acc)
    r = first(acc, "SELECT * FROM rl_users WHERE id = ?", [id])
    r && row(r)
  end

  def list(acc) do
    init(acc)
    acc |> all("SELECT * FROM rl_users ORDER BY created_at, id") |> Enum.map(&row/1)
  end

  @doc "Changes a role. The owner's never changes here, and nobody becomes the owner here: see hand_over/3."
  def set_role(acc, id, role) do
    init(acc)

    turn(acc, fn ->
      user = Enum.find(list(acc), &(&1["id"] == id)) || refuse("Unknown account", "unknown_account")

      if user["role"] == "owner",
        do: refuse("Only the owner can change their own role, by handing ownership to an admin", "owner_protected")

      if user["site"] != nil and role == "admin", do: refuse("An admin needs access to all sites", "role_scope")
      if role == "owner", do: refuse("Ownership is handed over by the owner", "owner_hand_over")
      run(acc, "UPDATE rl_users SET role = ? WHERE id = ?", [role, id])
      # Someone who may no longer invite takes back the invites they sent, so nobody joins on their word.
      unless may_invite?(role), do: run(acc, "DELETE FROM rl_invites WHERE invited_by = ?", [user["email"]])
      Object.put(user, "role", role)
    end)
  end

  @doc "Makes an admin the owner, and the owner an admin."
  def hand_over(acc, from, to) do
    init(acc)

    turn(acc, fn ->
      users = list(acc)
      owner = Enum.find(users, &(&1["id"] == from))
      next = Enum.find(users, &(&1["id"] == to))

      if owner == nil or owner["role"] != "owner",
        do: refuse("Only the owner can hand over ownership", "owner_hand_over")

      if next == nil, do: refuse("Unknown account", "unknown_account")
      if next["site"] != nil or next["role"] != "admin", do: refuse("Make them an admin first", "owner_needs_admin")
      run(acc, "UPDATE rl_users SET role = 'owner' WHERE id = ?", [to])
      run(acc, "UPDATE rl_users SET role = 'admin' WHERE id = ?", [from])
      :ok
    end)
  end

  @doc """
  Removes the accounts and invitations kept to a site that was deleted. A site made later is often given the
  same id, from its domain, and they must not find their way into it.
  """
  def forget_site(acc, site) do
    init(acc)

    turn(acc, fn ->
      for user <- Enum.filter(list(acc), &(&1["site"] == site)) do
        run(acc, "DELETE FROM rl_users WHERE id = ?", [user["id"]])
        Store.set_setting(acc.store, "login-link-used:#{user["id"]}", nil)
      end

      run(acc, "DELETE FROM rl_invites WHERE site = ?", [site])
      :ok
    end)
  end

  @doc "Removes an account. The owner cannot be removed."
  def remove(acc, id) do
    init(acc)

    turn(acc, fn ->
      user = Enum.find(list(acc), &(&1["id"] == id)) || refuse("Unknown account", "unknown_account")
      if user["role"] == "owner", do: refuse("The owner cannot be removed", "owner_protected")
      run(acc, "DELETE FROM rl_users WHERE id = ?", [id])
      run(acc, "DELETE FROM rl_invites WHERE invited_by = ?", [user["email"]])
      Store.set_setting(acc.store, "login-link-used:#{id}", nil)
      :ok
    end)
  end

  @doc """
  Makes the first account, the owner, from the setup page, or nil when there
  is one already. It takes a turn, so two setups sent at once with the code
  make one owner, and the other finds the account made.
  """
  def set_up(acc, email, password, now) do
    # The tables first: making them takes a lock of its own.
    init(acc)
    turn(acc, fn -> if count(acc) == 0, do: set_password(acc, email, password, now) end)
  end

  @doc """
  Makes an account, or sets a new password on an existing one. A new account
  is the owner when it is the first, and otherwise an admin unless a role is
  given, since a server has one owner.
  """
  def set_password(acc, email, password, now, role \\ nil, site \\ nil) do
    init(acc)

    if site != nil and (site == "" or role not in ["member", "viewer"]),
      do: refuse("Choose member or viewer for one site", "role_scope")

    address = email |> JS.trim() |> JS.lower()
    unless Runlight.email?(address), do: refuse("Enter an email address", "email_invalid")

    if JS.len16(password) < min_password(),
      do: refuse("Use a password of at least #{min_password()} characters", "password_short", min: "#{min_password()}")

    hash = Crypto.hash_password(password)

    case by_email(acc, address) do
      %Object{} = existing ->
        run(acc, "UPDATE rl_users SET hash = ? WHERE id = ?", [hash, existing["id"]])
        Object.put(existing, "hash", hash)

      nil ->
        first = count(acc) == 0
        given = role || if(first, do: "owner", else: "admin")
        role = if given == "owner" and not first, do: "admin", else: given

        user =
          JS.obj(
            id: Crypto.hex(Crypto.random_bytes(12)),
            email: address,
            hash: hash,
            role: role,
            createdAt: now,
            twoFactor: false,
            recoveryLeft: 0
          )

        run(acc, "INSERT INTO rl_users (id, email, hash, role, created_at, site) VALUES (?, ?, ?, ?, ?, ?)", [
          user["id"],
          user["email"],
          user["hash"],
          user["role"],
          user["createdAt"],
          site
        ])

        with_site(user, site)
    end
  end

  defp invite_row(r) do
    JS.obj(
      id: JS.string(r["id"]),
      email: JS.string(r["email"]),
      role: role_from(r["role"]),
      invitedBy: JS.string(r["invited_by"]),
      createdAt: JS.number(r["created_at"]),
      expiresAt: JS.number(r["expires_at"])
    )
    |> with_site(r["site"])
  end

  @doc "Invites that still work, newest first. Expired ones are cleared on the way."
  def invites(acc, now) do
    init(acc)
    run(acc, "DELETE FROM rl_invites WHERE expires_at <= ?", [now])
    acc |> all("SELECT * FROM rl_invites ORDER BY created_at DESC, id") |> Enum.map(&invite_row/1)
  end

  @doc """
  Invites someone to join with a role, and returns the invite and the code for
  their link. Asking again replaces the earlier invite.
  """
  def invite(acc, email, role, invited_by, now, site \\ nil) do
    if site != nil and (site == "" or role not in ["member", "viewer"]),
      do: refuse("Choose member or viewer for one site", "role_scope")

    init(acc)

    turn(acc, fn ->
      address = email |> JS.trim() |> JS.lower()
      unless Runlight.email?(address), do: refuse("Enter an email address", "email_invalid")
      if by_email(acc, address), do: refuse("#{address} already has an account", "account_exists", email: address)
      code = Crypto.base64url(Crypto.random_bytes(24))

      invite =
        JS.obj(
          id: Crypto.hex(Crypto.random_bytes(12)),
          email: address,
          role: role,
          invitedBy: invited_by,
          createdAt: now,
          expiresAt: now + invite_ms()
        )

      run(acc, "DELETE FROM rl_invites WHERE email = ?", [address])

      run(
        acc,
        "INSERT INTO rl_invites (id, email, role, code_hash, invited_by, created_at, expires_at, site) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [
          invite["id"],
          invite["email"],
          invite["role"],
          code_hash(code),
          invite["invitedBy"],
          invite["createdAt"],
          invite["expiresAt"],
          site
        ]
      )

      %{invite: with_site(invite, site), code: code}
    end)
  end

  @doc "The invite a link's code belongs to, while it still works."
  def invite_by_code(acc, code, now) do
    init(acc)

    if Regex.match?(~r/\A[A-Za-z0-9_-]{20,64}\z/, code) do
      r = first(acc, "SELECT * FROM rl_invites WHERE code_hash = ? AND expires_at > ?", [code_hash(code), now])
      r && invite_row(r)
    end
  end

  def cancel_invite(acc, id) do
    init(acc)
    before = length(all(acc, "SELECT id FROM rl_invites WHERE id = ?", [id]))
    run(acc, "DELETE FROM rl_invites WHERE id = ?", [id])
    before > 0
  end

  defp invite_gone, do: refuse("This invite has expired or was already used. Ask for a new one.", "invite_gone")

  @doc """
  Turns an invite into an account with the password its person chose. The link
  then stops working. It takes a turn, so it cannot cross a removal of whoever
  sent it, and the sender must still be someone who may invite.
  """
  def accept_invite(acc, code, password, now) do
    # The tables first: making them takes the same lock as a turn.
    init(acc)

    turn(acc, fn ->
      invite = invite_by_code(acc, code, now) || invite_gone()
      sender = by_email(acc, invite["invitedBy"])

      if sender == nil or sender["site"] != nil or not may_invite?(sender["role"]) do
        run(acc, "DELETE FROM rl_invites WHERE id = ?", [invite["id"]])
        invite_gone()
      end

      if by_email(acc, invite["email"]),
        do: refuse("#{invite["email"]} already has an account", "account_exists", email: invite["email"])

      user = set_password(acc, invite["email"], password, now, invite["role"], invite["site"])
      run(acc, "DELETE FROM rl_invites WHERE id = ?", [invite["id"]])
      user
    end)
  end

  @doc """
  The account for an email and password, or nil. Takes the same time either
  way. Only a few checks run at once; with too many waiting it raises an
  AccountError coded "busy".
  """
  def sign_in(acc, email, password) do
    case by_email(acc, email) do
      nil ->
        hash = decoy(acc)
        slot(acc, fn -> Crypto.check_password(password, hash) end)
        nil

      user ->
        if slot(acc, fn -> Crypto.check_password(password, user["hash"]) end), do: rehashed(acc, user, password)
    end
  end

  # A hash from before the cost rose, or a scrypt one, which is slow to check here, is made again now that the
  # password is here, unless it changed meanwhile.
  defp rehashed(acc, user, password) do
    if Crypto.weaker_than_now?(user["hash"]) or Crypto.slow_here?(user["hash"]) do
      hash = slot(acc, fn -> Crypto.hash_password(password) end)
      run(acc, "UPDATE rl_users SET hash = ? WHERE id = ? AND hash = ?", [hash, user["id"], user["hash"]])
      by_id(acc, user["id"]) || user
    else
      user
    end
  end

  # Runs a password check when one of the few slots is free, so a flood of sign-ins cannot take every core. Past the
  # queue's length it refuses at once. A slot or a place in the queue is held under the process's pid, so one that
  # dies holding it gives it back.
  defp slot(acc, fun) do
    table = acc.rl.table
    me = self()

    key =
      free_slot(table, me) ||
        (
          if waiting(table) >= @waiting,
            do: refuse("Runlight is busy checking other sign-ins. Try again in a moment.", "busy")

          ticket = {:accounts_waiting, make_ref()}
          State.put(table, ticket, me)

          try do
            wait_slot(table, me)
          after
            State.delete(table, ticket)
          end
        )

    try do
      fun.()
    after
      :ets.delete_object(table, {key, me})
    end
  end

  defp wait_slot(table, me) do
    case free_slot(table, me) do
      nil ->
        Process.sleep(1)
        wait_slot(table, me)

      key ->
        key
    end
  end

  defp free_slot(table, me) do
    Enum.find_value(1..@checking, fn n ->
      key = {:accounts_checking, n}

      if :ets.insert_new(table, {key, me}) do
        key
      else
        # A check whose process died without letting go leaves its slot to the next.
        case State.get(table, key) do
          holder when is_pid(holder) -> unless Process.alive?(holder), do: :ets.delete_object(table, {key, holder})
          _ -> :ok
        end

        nil
      end
    end)
  end

  defp waiting(table) do
    {live, dead} = table |> State.entries(:accounts_waiting) |> Enum.split_with(fn {_, pid} -> Process.alive?(pid) end)
    Enum.each(dead, &:ets.delete_object(table, &1))
    length(live)
  end

  # A password checked against nothing, so a wrong email takes as long as a wrong password. Made when first needed.
  defp decoy(acc) do
    case State.get(acc.rl.table, :accounts_decoy) do
      nil -> State.put(acc.rl.table, :accounts_decoy, Crypto.hash_password(Crypto.hex(Crypto.random_bytes(16))))
      hash -> hash
    end
  end

  @doc """
  A cookie value naming the user and when it expires, signed with the
  server's secret and the user's password hash, so changing a password signs
  out every other browser.
  """
  def session_for(acc, user, now) do
    expires = now + session_ms()
    body = "#{user["id"]}.#{expires}"
    "#{body}.#{sign(acc, body, session_key(user))}"
  end

  @doc "The signed-in user for a cookie value, or nil."
  def from_session(acc, value, now) do
    case String.split(value, ".") do
      [id, expires, signature | _] when id != "" and expires != "" and signature != "" ->
        n = JS.number(expires)

        if is_number(n) and n > now do
          case by_id(acc, id) do
            nil -> nil
            user -> if Crypto.same_text?(sign(acc, "#{id}.#{expires}", session_key(user)), signature), do: user
          end
        end

      _ ->
        nil
    end
  end

  @doc """
  A mark for an app's sign-in token, signed as a session is, so whatever ends the account's sessions (a new
  password, two-factor switched on or off, signing out everywhere) ends the app's sign-in too.
  """
  def app_mark(acc, user, token), do: sign(acc, "app.#{token}", session_key(user))

  @doc "The account an app's sign-in token acts as, while its mark still holds, or nil."
  def from_app_mark(acc, id, token, mark) do
    case by_id(acc, id) do
      nil -> nil
      user -> if Crypto.same_text?(sign(acc, "app.#{token}", session_key(user)), mark), do: user
    end
  end

  @doc "Ends every session an account has, in every browser, as signing out does."
  def end_sessions(acc, id) do
    init(acc)
    run(acc, "UPDATE rl_users SET signed_out = ? WHERE id = ?", [Crypto.hex(Crypto.random_bytes(8)), id])
    :ok
  end

  # What a session is signed with: the password hash, whether two-factor is on, and a mark that signing out replaces,
  # so changing any of them ends other sessions.
  defp session_key(user) do
    two_factor = if user["twoFactor"], do: ".2fa", else: ""
    signed_out = if user["signedOut"], do: ".#{user["signedOut"]}", else: ""
    "#{user["hash"]}#{two_factor}#{signed_out}"
  end

  @doc "A long-lived mark for a browser that signed in to an account. A new password withdraws it."
  def device_for(acc, user), do: "#{user["id"]}.#{sign(acc, "device.#{user["id"]}", user["hash"])}"

  def trusts_device(acc, value, user) do
    case String.split(value, ".") do
      [id, signature | _] when signature != "" ->
        id == user["id"] and Crypto.same_text?(sign(acc, "device.#{user["id"]}", user["hash"]), signature)

      _ ->
        false
    end
  end

  defp sign(acc, body, hash), do: Crypto.base64url(Crypto.hmac(:sha256, acc.secret, "#{body}.#{hash}"))
end
