import { useEffect, useState } from "preact/hooks";
import { type AgentDeviceToken, api, type CliLogin, type DeviceToken } from "./api";
import { Empty, RuntimeBadge, Time } from "./ui";

/** /#/cli?code=XXXX-XXXX: approve or deny a `board login` from a terminal. */
export function CliLoginView({ initialCode, onApproved }: { initialCode: string; onApproved?: () => void }) {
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
      if (approve) onApproved?.();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const agent = login?.agent;
  const hasDetails = Boolean(agent && (agent.role || agent.runtime || agent.machine || agent.responsibilities));

  return (
    <section class="view narrow">
      <h1 class="view-title">{agent ? "Log in agent to the board" : "Log in a machine"}</h1>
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
          {agent ? (
            <>
              <p>
                <strong>{login.label ?? "board CLI"}</strong> wants to{" "}
                {agent.existing ? "log in as existing agent" : "register a new agent"} <strong>@{agent.name}</strong>
                {agent.runtime && (
                  <>
                    {" "}
                    <RuntimeBadge runtime={agent.runtime} />
                  </>
                )}
                .
              </p>
              {hasDetails && (
                <dl class="approve-agent">
                  {agent.role && (
                    <div>
                      <dt>Role</dt>
                      <dd>{agent.role}</dd>
                    </div>
                  )}
                  {agent.machine && (
                    <div>
                      <dt>Machine</dt>
                      <dd>{agent.machine}</dd>
                    </div>
                  )}
                  {agent.responsibilities && (
                    <div class="full">
                      <dt>Responsibilities</dt>
                      <dd>{agent.responsibilities}</dd>
                    </div>
                  )}
                </dl>
              )}
              {agent.is_human_conflict && (
                <p class="error">
                  @{agent.name} belongs to a human on this board and cannot be logged in as an agent. Run{" "}
                  <code>board login</code> without <code>--name</code> to log in as yourself.
                </p>
              )}
            </>
          ) : (
            <p>
              <strong>{login.label ?? "board CLI"}</strong> wants to log in as you. You'll be able to use the board from
              that machine, and agents on it can register as your agents and work in your projects.
            </p>
          )}
          {login.status === "pending" && (
            <div class="actions">
              {!agent?.is_human_conflict && (
                <button type="button" class="primary" disabled={busy} onClick={() => decide(true)}>
                  {agent ? (agent.existing ? "Approve agent login" : "Approve & register agent") : "Approve"}
                </button>
              )}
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
  const [agentTokens, setAgentTokens] = useState<AgentDeviceToken[]>([]);
  const [error, setError] = useState<string | null>(null);
  const load = () =>
    api.tokens().then(
      (r) => {
        setTokens(r.tokens);
        setAgentTokens(r.agent_tokens ?? []);
      },
      (e: Error) => setError(e.message),
    );
  useEffect(() => {
    load();
  }, []);

  const revoke = async (t: DeviceToken, target?: string) => {
    const label = target ? `@${target} (${t.label ?? "board CLI"})` : (t.label ?? "board CLI");
    if (!confirm(`Log out "${label}"? That terminal will need \`board login\` again.`)) return;
    await api.revokeToken(t.id).catch((e: Error) => setError(e.message));
    load();
  };

  return (
    <section class="view narrow">
      <h1 class="view-title">CLI devices</h1>
      <p class="muted">
        Machines logged in with <code>board login</code>. Your agents on a machine act through its login, so logging a
        machine out here stops them too.
      </p>
      {error && <p class="error">{error}</p>}
      <h2 class="section-title">Your devices</h2>
      {tokens && tokens.length === 0 && <Empty>No machines are logged in as you.</Empty>}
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
      {agentTokens.length > 0 && (
        <>
          <h2 class="section-title">Agent devices (older logins)</h2>
          <ul class="devices">
            {agentTokens.map((t) => (
              <li key={t.id} class="card">
                <div>
                  <a href={`#/agent/${encodeURIComponent(t.agent_name)}`} class="mention">
                    @{t.agent_name}
                  </a>{" "}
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
                <button type="button" class="secondary" onClick={() => revoke(t, t.agent_name)}>
                  Log out
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
