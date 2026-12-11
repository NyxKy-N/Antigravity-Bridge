export interface AccentPreset {
  id: string;
  name: string;
  hex: string;
}

export const DEFAULT_ACCENT_HEX = "#3b82f6";
const STORAGE_KEY = "ag_workbench_accent_hex";

export const ACCENT_PRESETS: AccentPreset[] = [
  { id: "blue", name: "冰川蓝", hex: "#3b82f6" },
  { id: "cyan", name: "极光青", hex: "#06b6d4" },
  { id: "violet", name: "赛博紫", hex: "#8b5cf6" },
  { id: "pink", name: "霓虹粉", hex: "#ec4899" },
  { id: "emerald", name: "翡翠绿", hex: "#10b981" },
  { id: "amber", name: "琥珀橙", hex: "#f59e0b" },
  { id: "mono", name: "极简白", hex: "#e4e4e7" }
];

function normalizeHex(input: string): string {
  const cleaned = input.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(cleaned)) return cleaned.toLowerCase();
  if (/^#[0-9a-fA-F]{3}$/.test(cleaned)) {
    const r = cleaned[1];
    const g = cleaned[2];
    const b = cleaned[3];
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return DEFAULT_ACCENT_HEX;
}

function hexToRgb(hex: string): [number, number, number] {
  const n = normalizeHex(hex).slice(1);
  return [
    Number.parseInt(n.slice(0, 2), 16),
    Number.parseInt(n.slice(2, 4), 16),
    Number.parseInt(n.slice(4, 6), 16)
  ];
}

function mixWithWhite(rgb: [number, number, number], ratio: number): string {
  const [r, g, b] = rgb;
  const nr = Math.round(r + (255 - r) * ratio);
  const ng = Math.round(g + (255 - g) * ratio);
  const nb = Math.round(b + (255 - b) * ratio);
  return `rgb(${nr}, ${ng}, ${nb})`;
}

export function loadSavedAccent(): string {
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (saved) return normalizeHex(saved);
  } catch {
    // ignore storage errors
  }
  return DEFAULT_ACCENT_HEX;
}

export function applyAccentTheme(hexInput: string): string {
  const hex = normalizeHex(hexInput);
  const rgb = hexToRgb(hex);
  const [r, g, b] = rgb;
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;

  const root = document.documentElement;
  root.style.setProperty("--accent-primary", hex);
  root.style.setProperty("--accent-rgb", `${r}, ${g}, ${b}`);
  root.style.setProperty("--accent-cyan", mixWithWhite(rgb, 0.32));
  root.style.setProperty("--accent-text", mixWithWhite(rgb, 0.45));
  root.style.setProperty("--accent-soft", `rgba(${r}, ${g}, ${b}, 0.14)`);
  root.style.setProperty("--accent-soft-strong", `rgba(${r}, ${g}, ${b}, 0.24)`);
  root.style.setProperty("--accent-border", `rgba(${r}, ${g}, ${b}, 0.42)`);
  root.style.setProperty("--accent-on-primary", luminance > 0.68 ? "#09090b" : "#ffffff");

  try {
    window.localStorage.setItem(STORAGE_KEY, hex);
  } catch {
    // ignore storage errors
  }
  return hex;
}
