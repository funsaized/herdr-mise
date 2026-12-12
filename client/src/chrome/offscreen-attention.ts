import type { StoreSnapshot } from "../state/store";
import { tokens } from "../theme/tokens";

const favicon = (blocked: boolean) =>
  `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="${tokens.chrome.panel}"/><path d="M14 42h36v8H14zm6-28h24v8H20zm-6 14h36v8H14z" fill="${tokens.chrome.text}"/>${blocked ? `<path d="M32 7v25m0 9v5" stroke="${tokens.semantic.flame}" stroke-width="7"/>` : ""}</svg>`)}`;

const blockedIcon = favicon(true),
  normalIcon = favicon(false);
export class TabAttention {
  private owned: Notification | null = null;
  private originalTitle = document.title;
  private icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  private originalIcon = this.icon?.getAttribute("href") ?? null;
  private createdIcon = false;
  constructor(private onDeliveryFailure?: (failed: boolean) => void) {
    if (!this.icon) {
      this.icon = document.createElement("link");
      this.icon.rel = "icon";
      document.head.append(this.icon);
      this.createdIcon = true;
    }
  }

  canNotify(snapshot: StoreSnapshot) {
    return (
      document.hidden &&
      (snapshot.mode === "live" || snapshot.mode === "empty") &&
      snapshot.settings.desktopNotifications &&
      typeof Notification !== "undefined" &&
      Notification.permission === "granted"
    );
  }

  close() {
    try {
      this.owned?.close();
    } catch {
      /* Browser endpoint may have gone away. */
    }
    this.owned = null;
  }

  render(snapshot: StoreSnapshot) {
    const active = snapshot.mode === "live" || snapshot.mode === "empty";
    const count = active
      ? snapshot.blocked.length + snapshot.blockedElsewhere
      : 0;
    const title = !active
      ? snapshot.mode === "demo"
        ? "DEMO SERVICE — herdr-mise"
        : snapshot.mode === "connecting"
          ? "Connecting — herdr-mise"
          : "Disconnected — herdr-mise"
      : count
        ? `(${count} blocked) herdr-mise`
        : this.originalTitle;
    if (document.title !== title) document.title = title;
    const icon = count ? blockedIcon : (this.originalIcon ?? normalIcon);
    if (this.icon && this.icon.getAttribute("href") !== icon)
      this.icon.href = icon;

    if (!count) this.close();
  }

  notify(count: number, stage: number) {
    const subject =
      count === 1 ? "1 blocked agent needs" : `${count} blocked agents need`;
    const detail =
      stage === 2
        ? " (screen-edge escalation)"
        : stage === 1
          ? " (escalated)"
          : "";
    const body = `${subject} attention${detail}. Open the page to review.`;
    try {
      this.close();
      this.owned = new Notification("herdr-mise", {
        body,
        tag: "herdr-mise-blocked",
        silent: true,
      });
      this.onDeliveryFailure?.(false);
    } catch {
      this.owned = null;
      this.onDeliveryFailure?.(true);
    }
  }

  destroy() {
    this.close();
    document.title = this.originalTitle;
    if (this.createdIcon) this.icon?.remove();
    else if (this.originalIcon === null) this.icon?.removeAttribute("href");
    else this.icon?.setAttribute("href", this.originalIcon);
  }
}
