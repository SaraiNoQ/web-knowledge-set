import { isCoverHex, type CoverHex, type HomePresentation } from "../../shared/home";

export type CoverColor = HomePresentation["color"];
// Keep the original keys and paper tones for saved books and the default theme.
const papers = {
  sage: "#b8c5a5",
  sky: "#b8cbd2",
  ochre: "#e5c777",
  rust: "#d89173",
  paper: "#e5dcc4",
} as const;
export const swatches = [
  ["sage", "苔绿"],
  ["#e3aca1", "桃露"],
  ["#aaa1c2", "藤紫"],
  ["#326862", "松烟"],
  ["#599eac", "碧波"],
  ["sky", "雾蓝"],
  ["ochre", "麦黄"],
  ["rust", "陶红"],
  ["#ab3b31", "丹砂"],
  ["paper", "原纸"],
  ["#263d63", "靛夜"],
  ["#343939", "玄墨"],
] as const satisfies readonly (readonly [CoverColor, string])[];

export function coverHex(color: CoverColor): CoverHex {
  return isCoverHex(color) ? (color.toLowerCase() as CoverHex) : papers[color];
}

export function colorName(color: CoverColor) {
  return swatches.find(([key]) => coverHex(key) === coverHex(color))?.[1] ?? coverHex(color).toUpperCase();
}

function channels(hex: CoverHex) {
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
}
export function foreground(hex: CoverHex) {
  const [r, g, b] = channels(hex).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.185 ? "#152320" : "#fffaf0";
}

export type Hsl = [hue: number, saturation: number, lightness: number];
export function toHsl(hex: CoverHex): Hsl {
  const [r, g, b] = channels(hex);
  const max = Math.max(r, g, b),
    min = Math.min(r, g, b),
    delta = max - min,
    l = (max + min) / 2;
  const hue = !delta ? 0 : max === r ? ((g - b) / delta + 6) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
  return [Math.round(hue * 60) % 360, delta ? Math.round((100 * delta) / (1 - Math.abs(2 * l - 1))) : 0, Math.round(l * 100)];
}

export function toHex([h, s, lightness]: Hsl): CoverHex {
  const l = lightness / 100;
  const a = (s * Math.min(l, 1 - l)) / 100;
  return `#${[0, 8, 4]
    .map((i) => {
      const k = (i + h / 30) % 12;
      const value = l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
      return Math.round(value * 255)
        .toString(16)
        .padStart(2, "0");
    })
    .join("")}`;
}
