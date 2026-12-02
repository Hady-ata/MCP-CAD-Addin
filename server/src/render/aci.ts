/**
 * AutoCAD Color Index → hex. 1–9 are exact; 10–249 follow the standard hue/value/saturation
 * layout (24 hues × 5 values × {full, half} saturation); 250–255 are greys.
 * ACI 7 is "white/black" — rendered as the foreground color of the target background.
 */
const BASE: Record<number, string> = {
  1: "#ff0000", 2: "#ffff00", 3: "#00ff00", 4: "#00ffff", 5: "#0000ff", 6: "#ff00ff", 7: "#ffffff", 8: "#808080", 9: "#c0c0c0",
  250: "#333333", 251: "#505050", 252: "#696969", 253: "#828282", 254: "#bebebe", 255: "#ffffff",
};

function hsv(h: number, s: number, v: number): string {
  const f = (n: number) => { const k = (n + h / 60) % 6; return v - v * s * Math.max(0, Math.min(k, 4 - k, 1)); };
  const to = (x: number) => Math.round(x * 255).toString(16).padStart(2, "0");
  return `#${to(f(5))}${to(f(3))}${to(f(1))}`;
}

export function aciHex(i: number): string {
  i = Math.abs(i);
  if (BASE[i]) return BASE[i];
  if (i >= 10 && i <= 249) {
    const hue = Math.floor((i - 10) / 10) * 15;
    const sub = (i - 10) % 10;
    const value = [1, 1, 0.8, 0.8, 0.6, 0.6, 0.5, 0.5, 0.3, 0.3][sub];
    const sat = sub % 2 === 0 ? 1 : 0.5;
    return hsv(hue, sat, value);
  }
  return BASE[7];
}

/** Map a color for display on a light background (ACI 7/white → near-black, washed-out yellows darkened). */
export function forLightBg(hex: string): string {
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  if (lum > 200) { const k = 0.45; return `#${[r, g, b].map((c) => Math.round(c * k).toString(16).padStart(2, "0")).join("")}`; }
  return hex;
}
