import type { UsageProviderKind } from "@t3tools/contracts";

/** The approved dark tokens from the web app, copied once so phone and web agree. */
export const tokens = {
  bg: "#0f0f0e",
  surface: "#1a1a19",
  raised: "#202020",
  fillMuted: "#242423",
  text: "#ededeb",
  textSecondary: "#a0a09c",
  textTertiary: "#8c8c88",
  textPreview: "#b8b8b4",
  sectionLabel: "#c4c4c0",
  primary: "#c9c9c5",
  primaryText: "#141413",
  working: "#3ecf6b",
  needs: "#e3b855",
  reviewText: "#e3b855",
  reviewBg: "#241f12",
  reviewBorder: "#453a1d",
  danger: "#f2a49b",
  dangerBg: "#2a1614",
  dangerBorder: "#5d2a25",
  error: "#f2a49b",
  border: "#33332f",
  borderStrong: "#6f6f6b",
  track: "#3f3f3c",
  info: "#4a8cff",
  avatarHalo: "#6f6f6b",
  scrim: "rgba(0,0,0,0.55)",
  goalTagBg: "#1f2a22",
  goalTagText: "#bfe8c8",
} as const;

const PROVIDER_HEX: Record<UsageProviderKind, string> = {
  claude: "#c98500",
  opencode: "#d55181",
  antigravity: "#3987e5",
  codex: "#008300",
  deepseek: "#4d6bfe",
  githubCopilot: "#8c8c88",
  cursor: "#8c8c88",
  grok: "#8c8c88",
  muse: "#8c8c88",
  pi: "#8c8c88",
};

/** Native hex color for provider dots and usage mix bars (React Native cannot resolve CSS `var(--...)`). */
export function nativeProviderColor(provider: UsageProviderKind): string {
  return PROVIDER_HEX[provider] ?? "#8c8c88";
}
