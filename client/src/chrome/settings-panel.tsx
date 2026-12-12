import { useEffect, useRef, useState, type ReactNode } from "react";
import { durations } from "../state/settings-storage";
import { themeChoices } from "../theme/theme";
import type { Settings } from "../state/store";
import { FocusedPanel, type PanelAnchorSource } from "./panel-support";

function Toggle({
  on,
  label,
  onChange,
}: {
  on: boolean;
  label: string;
  onChange(): void;
}) {
  return (
    <button
      role="switch"
      aria-label={label}
      aria-checked={on}
      className={`toggle ${on ? "on" : ""}`}
      onClick={onChange}
    >
      <i />
    </button>
  );
}

export function SettingsPanel({
  settings,
  notificationDeliveryFailed = false,
  onChange,
  onClose,
  avoid,
}: {
  settings: Settings;
  notificationDeliveryFailed?: boolean;
  onChange(patch: Partial<Settings>): void;
  onClose(): void;
  avoid?: PanelAnchorSource;
}) {
  const [permissionStatus, setPermissionStatus] = useState("");
  const pending = useRef<symbol | null>(null);
  useEffect(
    () => () => {
      pending.current = null;
    },
    [],
  );
  const toggleNotifications = async () => {
    if (pending.current) {
      pending.current = null;
      setPermissionStatus("Permission request cancelled");
      return;
    }
    if (settings.desktopNotifications) {
      onChange({ desktopNotifications: false });
      setPermissionStatus("");
      return;
    }
    if (typeof Notification === "undefined") {
      setPermissionStatus("Notifications unavailable in this browser");
      return;
    }
    if (Notification.permission === "denied") {
      setPermissionStatus("Notifications blocked in browser settings");
      return;
    }
    if (Notification.permission !== "granted") {
      const request = Symbol();
      pending.current = request;
      setPermissionStatus(
        "Waiting for browser permission. Press again to cancel.",
      );
      let permission;
      try {
        permission = await Notification.requestPermission();
      } catch {
        if (pending.current !== request) return;
        pending.current = null;
        setPermissionStatus("Permission request failed");
        return;
      }
      if (pending.current !== request) return;
      pending.current = null;
      if (permission !== "granted") {
        setPermissionStatus("Notifications were not allowed");
        return;
      }
    }
    onChange({ desktopNotifications: true });
    setPermissionStatus("");
  };
  const duration = (key: keyof typeof durations, label: string) => (
    <select
      aria-label={label}
      value={settings[key]}
      onChange={(event) => onChange({ [key]: Number(event.target.value) })}
    >
      {durations[key].map((ms) => (
        <option key={ms} value={ms}>
          {ms < 60_000 ? `${ms / 1000} sec` : `${ms / 60_000} min`}
        </option>
      ))}
    </select>
  );
  return (
    <FocusedPanel
      className="panel settingsPanel"
      label="Settings"
      avoid={avoid}
      anchor={() =>
        document
          .querySelector(".settingsTrigger:not(.freezerTrigger)")
          ?.getBoundingClientRect() ?? null
      }
    >
      <header className="settingsHeader">
        <h2>Settings</h2>
        <button onClick={onClose} aria-label="Close settings">
          ✕
        </button>
      </header>
      <SettingRow
        title="Service bell"
        note="Live only. Ding when blocked and at each reminder."
      >
        <Toggle
          label="Service bell"
          on={settings.sound}
          onChange={() => onChange({ sound: !settings.sound })}
        />
      </SettingRow>
      <SettingRow
        title="Desktop notifications"
        note="Blocked counts only, while this tab is hidden"
      >
        <Toggle
          label="Desktop notifications"
          on={settings.desktopNotifications}
          onChange={toggleNotifications}
        />
      </SettingRow>
      <small role="status">
        {settings.desktopNotifications &&
        (typeof Notification === "undefined" ||
          Notification.permission !== "granted")
          ? "Browser permission does not allow notifications"
          : settings.desktopNotifications && notificationDeliveryFailed
            ? "Last notification delivery failed. Check system settings."
            : permissionStatus ||
              (settings.desktopNotifications
                ? "On for this tab. Delivery depends on your browser."
                : "Off by default")}
      </small>
      <SettingRow
        title="Atmosphere"
        note="Working steam, warm light, and freezer frost"
      >
        <Toggle
          label="Atmosphere"
          on={settings.atmosphere}
          onChange={() => onChange({ atmosphere: !settings.atmosphere })}
        />
      </SettingRow>
      <section className="settingBlock">
        <b>Theme</b>
        <div className="segments">
          {themeChoices.map(([value, label]) => (
            <button
              key={value}
              aria-pressed={settings.theme === value}
              onClick={() => onChange({ theme: value })}
            >
              {label}
            </button>
          ))}
        </div>
      </section>
      <SettingRow
        title="Done timeout"
        note="Also applies to dishes already plated, preserving elapsed time"
      >
        {duration("doneTimeoutMs", "Done timeout")}
      </SettingRow>
      <section className="settingBlock">
        <b>Blocked escalation</b>
        <label>
          Faster bell after {duration("escalationFastMs", "Faster bell after")}
        </label>
        <label>
          Screen-edge glow after{" "}
          {duration("escalationVignetteMs", "Screen-edge glow after")}
        </label>
      </section>
    </FocusedPanel>
  );
}

function SettingRow({
  title,
  note,
  children,
}: {
  title: string;
  note: string;
  children: ReactNode;
}) {
  return (
    <section className="settingRow">
      <div>
        <b>{title}</b>
        <small>{note}</small>
      </div>
      {children}
    </section>
  );
}
