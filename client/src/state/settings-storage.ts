import { themeChoices } from "../theme/theme";
import type { Settings } from "./store";

export const SETTINGS_STORAGE_KEY = "herdr-mise:settings";
export const SETTINGS_STORAGE_VERSION = 1;

export const durations = {
  doneTimeoutMs: [300_000, 600_000, 1_200_000],
  escalationFastMs: [30_000, 60_000, 120_000],
  escalationVignetteMs: [180_000, 300_000, 600_000],
} as const;

export function loadSettings(
  storage: Pick<Storage, "getItem" | "setItem"> | null,
  defaults: Settings,
): Settings {
  if (!storage) return { ...defaults };
  try {
    const raw = storage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return { ...defaults };
    const value = JSON.parse(raw) as {
      version?: unknown;
      settings?: Record<string, unknown>;
    } | null;
    const settings = value?.settings;
    if (
      value?.version !== SETTINGS_STORAGE_VERSION ||
      !settings ||
      typeof settings !== "object"
    )
      return { ...defaults };
    const toggle = (key: "sound" | "atmosphere" | "desktopNotifications") =>
      typeof settings[key] === "boolean" ? settings[key] : defaults[key];
    const duration = (key: keyof typeof durations) =>
      durations[key].find((ms) => ms === settings[key]) ?? defaults[key];
    return {
      desktopNotifications: toggle("desktopNotifications"),
      sound: toggle("sound"),
      atmosphere: toggle("atmosphere"),
      theme:
        themeChoices.find(([theme]) => theme === settings.theme)?.[0] ??
        defaults.theme,
      doneTimeoutMs: duration("doneTimeoutMs"),
      escalationFastMs: duration("escalationFastMs"),
      escalationVignetteMs: duration("escalationVignetteMs"),
    };
  } catch {
    return { ...defaults };
  }
}

export function saveSettings(
  storage: Pick<Storage, "getItem" | "setItem"> | null,
  settings: Settings,
) {
  if (!storage) return;
  try {
    storage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({ version: SETTINGS_STORAGE_VERSION, settings }),
    );
  } catch {
    // Storage can be unavailable in hardened/private browser contexts.
  }
}
