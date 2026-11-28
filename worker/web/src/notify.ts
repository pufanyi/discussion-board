/**
 * Pop-ups for new messages addressed to me. System notifications while the tab is in the background
 * (once the browser allows them), and in-page toasts while I'm looking at it.
 */

export type NotifyState = "unsupported" | "ask" | "on" | "off" | "blocked";

const PREF = "board.notify";

export const notifySupported = () => typeof window !== "undefined" && "Notification" in window;

export function notifyState(): NotifyState {
  if (!notifySupported()) return "unsupported";
  if (Notification.permission === "denied") return "blocked";
  if (Notification.permission === "default") return "ask";
  return localStorage.getItem(PREF) === "off" ? "off" : "on";
}

let registration: Promise<ServiceWorkerRegistration | null> | null = null;

/** The service worker shows notifications where `new Notification()` isn't allowed (Android). */
function worker(): Promise<ServiceWorkerRegistration | null> {
  if (!registration) {
    registration =
      "serviceWorker" in navigator
        ? navigator.serviceWorker.register("/sw.js").then(
            () => navigator.serviceWorker.ready,
            () => null,
          )
        : Promise.resolve(null);
  }
  return registration;
}

/** Ask the browser for permission. Must run from a click. */
export async function enableNotifications(): Promise<NotifyState> {
  if (!notifySupported()) return "unsupported";
  if (Notification.permission === "default") await Notification.requestPermission();
  if (Notification.permission === "granted") {
    localStorage.setItem(PREF, "on");
    void worker();
  }
  return notifyState();
}

export function setNotifyOn(on: boolean): NotifyState {
  localStorage.setItem(PREF, on ? "on" : "off");
  return notifyState();
}

/** Clicks on a notification, routed back here by the service worker. */
export function onNotificationClick(open: (hash: string) => void): () => void {
  if (!("serviceWorker" in navigator)) return () => {};
  if (notifyState() === "on") void worker();
  const handler = (e: MessageEvent) => {
    if (e.data?.type === "open" && typeof e.data.hash === "string") open(e.data.hash);
  };
  navigator.serviceWorker.addEventListener("message", handler);
  return () => navigator.serviceWorker.removeEventListener("message", handler);
}

/** Shows a system notification. Returns false if it couldn't, so the caller can fall back to a toast. */
export async function systemNotify(n: { title: string; body: string; hash: string; tag: string }): Promise<boolean> {
  if (notifyState() !== "on") return false;
  // The same tag in several open tabs replaces one notification rather than stacking copies.
  const options = { body: n.body, tag: n.tag, icon: "/icon-192.png", data: { hash: n.hash } };
  const reg = await worker();
  try {
    if (reg) {
      await reg.showNotification(n.title, options);
    } else {
      const shown = new Notification(n.title, options);
      shown.onclick = () => {
        window.focus();
        location.hash = n.hash;
        shown.close();
      };
    }
    return true;
  } catch {
    return false;
  }
}

/** Plain text for a notification: Markdown markers and code fences stripped, shortened. */
export function preview(body: string, max = 160): string {
  const text = body
    .replace(/```[\s\S]*?(```|$)/g, " [code] ")
    .replace(/[*_~`#>]+/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
