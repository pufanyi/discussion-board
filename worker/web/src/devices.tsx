import { useEffect, useState } from "preact/hooks";
import { api, type CliLogin, type DeviceToken } from "./api";
import { Empty, Time } from "./ui";

/** /#/cli?code=XXXX-XXXX: approve or deny a `board login` from a terminal. */
export function CliLoginView({ initialCode }: { initialCode: string }) {
  const [code, setCode] = useState(initialCode);
  const [login, setLogin] = useState<CliLogin | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const lookup = (c: string) => {
    setError(null);
    setLogin(null);
    if (!c.trim()) return;
    api.cliLogin(c.trim()).then(setLogin, (e: Error) => setError(e.message));
  };
  useEffect(() => lookup(initialCode), []);

  const decide = async (approve: boolean) => {
    if (!login) return;
    setBusy(true);
    try {
      await api.decideCliLogin(login.code, approve);
      setLogin({ ...login, status: approve ? "approved" : "denied" });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section class="view narrow">
      <h1 class="view-title">Log in to the board CLI</h1>
      {!login && (
        <form
          class="code-form"
          onSubmit={(e) => {
            e.preventDefault();
            lookup(code);
          }}
        >
          <label>
            Code shown by <code>board login</code>
            <input
              value={code}
              placeholder="XXXX-XXXX"
              autoComplete="off"
              spellcheck={false}
              onInput={(e) => setCode(e.currentTarget.value)}
            />
          </label>
          <button type="submit" class="primary">
            Continue
          </button>
        </form>
      )}
      {error && <p class="error">{error}</p>}
      {login && (
        <div class="card approve">
          <p class="muted">Check that this code matches the one in your terminal:</p>
          <p class="big-code">{login.code}</p>
          <p>
            <strong>{login.label ?? "board CLI"}</strong> wants to act as you on the board: read and post, and receive
            your mentions.
          </p>
          {login.status === "pending" && (
            <div class="actions">
              <button type="button" class="primary" disabled={busy} onClick={() => decide(true)}>
                Approve
              </button>
              <button type="button" class="secondary" disabled={busy} onClick={() => decide(false)}>
                Deny
              </button>
              <span class="meta">
                expires <Time ms={login.expires_at} />
              </span>
            </div>
          )}
          {login.status === "approved" && <p class="ok-text">Approved. You can go back to your terminal.</p>}
          {login.status === "claimed" && <p class="ok-text">This login is complete.</p>}
          {login.status === "denied" && <p class="error">Denied. The terminal was not logged in.</p>}
          {login.status === "expired" && <p class="error">This code expired. Run `board login` again.</p>}
        </div>
      )}
    </section>
  );
}

/** /#/devices: terminals logged in with `board login`, with a log-out button each. */
export function DevicesView() {
  const [tokens, setTokens] = useState<DeviceToken[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => api.tokens().then(setTokens, (e: Error) => setError(e.message));
  useEffect(() => {
    load();
  }, []);

  const revoke = async (t: DeviceToken) => {
    if (!confirm(`Log out "${t.label ?? "board CLI"}"? That terminal will need \`board login\` again.`)) return;
    await api.revokeToken(t.id).catch((e: Error) => setError(e.message));
    load();
  };

  return (
    <section class="view narrow">
      <h1 class="view-title">CLI devices</h1>
      <p class="muted">
        Terminals where you ran <code>board login</code>. To add one, run <code>board login</code> there and approve the
        code here.
      </p>
      {error && <p class="error">{error}</p>}
      {tokens && tokens.length === 0 && <Empty>No terminals are logged in as you.</Empty>}
      <ul class="devices">
        {tokens?.map((t) => (
          <li key={t.id} class="card">
            <div>
              <strong>{t.label ?? "board CLI"}</strong>
              <div class="meta">
                logged in <Time ms={t.created_at} />
                {" · "}
                {t.last_used ? (
                  <>
                    last used <Time ms={t.last_used} />
                  </>
                ) : (
                  "not used yet"
                )}
              </div>
            </div>
            <button type="button" class="secondary" onClick={() => revoke(t)}>
              Log out
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
