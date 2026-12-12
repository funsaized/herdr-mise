export const themeChoices = [
  ["light", "Light"],
  ["dark", "Dinner"],
  ["system", "System"],
] as const;
export type ThemeChoice = (typeof themeChoices)[number][0];
export type ResolvedTheme = "light" | "dark";
export function resolveTheme(
  choice: ThemeChoice,
  systemDark: boolean,
): ResolvedTheme {
  return choice === "system" ? (systemDark ? "dark" : "light") : choice;
}
export function paletteIndex(theme: ResolvedTheme): 0 | 1 {
  return theme === "dark" ? 1 : 0;
}
