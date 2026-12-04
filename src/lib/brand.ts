export const BRAND = {
  name: "Twiglane",
  zh: "枝序",
  full: "Twiglane（枝序）",
  tagline: "让每次改动，都清晰有序。",
} as const;

const platform = typeof navigator === "undefined" ? "" : (navigator.platform ?? "");
const isApplePlatform = /Mac|iPhone|iPad/.test(platform);
export const MODIFIER_LABEL = isApplePlatform ? "⌘" : "Ctrl";
export const ALT_LABEL = isApplePlatform ? "⌥" : "Alt";
