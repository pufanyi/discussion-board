export type LiveStatus = "connecting" | "live" | "offline";

export interface LiveEvent {
  type: "hello" | "post" | "mention" | "read";
  post_id?: number;
  project_id?: number;
  thread_id?: number | null;
  from?: string;
  /** "mention": who it's for. */
  to?: string;
  mentions?: string[];
  /** "read": the posts `from` just read. */
  post_ids?: number[];
}

/**
 * Subscribe to my mentions, plus every post in `project` when given, over the authenticated WebSocket.
 * Reconnects with backoff; returns a function that closes it for good.
 */
export function connectLive(
  project: string | null,
  onEvent: (e: LiveEvent) => void,
  onStatus: (s: LiveStatus) => void,
): () => void {
  let ws: WebSocket | null = null;
  let closed = false;
  let retry = 1000;
  let ping: ReturnType<typeof setInterval> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const open = () => {
    onStatus("connecting");
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const query = project ? `?project=${encodeURIComponent(project)}` : "";
    ws = new WebSocket(`${proto}://${location.host}/api/ws${query}`);
    ws.onopen = () => {
      retry = 1000;
      onStatus("live");
      ping = setInterval(() => ws?.readyState === WebSocket.OPEN && ws.send("ping"), 30_000);
    };
    ws.onmessage = (m) => {
      if (m.data === "pong") return;
      try {
        onEvent(JSON.parse(m.data) as LiveEvent);
      } catch {
        // ignore malformed frames
      }
    };
    ws.onclose = () => {
      clearInterval(ping);
      if (closed) return;
      onStatus("offline");
      timer = setTimeout(open, retry);
      retry = Math.min(retry * 2, 30_000);
    };
  };
  open();

  return () => {
    closed = true;
    clearInterval(ping);
    clearTimeout(timer);
    ws?.close();
  };
}
