import { Resvg } from "@resvg/resvg-js";

/** Rasterize SVG to PNG server-side (no browser needed). */
export function svgToPng(svg: string, width: number): Buffer {
  const r = new Resvg(svg, {
    fitTo: { mode: "width", value: width },
    font: { loadSystemFonts: true, defaultFontFamily: "Arial" },
    background: "#ffffff",
  });
  return Buffer.from(r.render().asPng());
}
