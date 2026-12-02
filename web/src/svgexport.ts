// Saving an on-screen drawing (the Topology) as an SVG or PNG file. The page
// styles the drawing with CSS classes and theme variables, which a saved file
// doesn't have: each element's resolved style is copied onto it, as SVG
// presentation attributes (a style attribute would break the page's Content
// Security Policy). The view's pan and zoom are dropped and the picture is
// cropped to what is drawn.

const PROPS = [
  "fill", "fill-opacity", "stroke", "stroke-width", "stroke-dasharray", "stroke-opacity", "stroke-linecap", "stroke-linejoin",
  "opacity", "font-family", "font-size", "font-weight", "font-style", "text-anchor", "dominant-baseline", "paint-order",
];

export interface Picture { svg: string; width: number; height: number }

// picture makes a standalone SVG of layer (a group in svg), on background.
export function picture(svg: SVGSVGElement, layer: SVGGElement, background: string, pad = 24): Picture {
  const box = layer.getBBox();
  const width = Math.ceil(box.width + 2 * pad), height = Math.ceil(box.height + 2 * pad);
  const copy = svg.cloneNode(true) as SVGSVGElement;
  // styles, element by element (the copy has the same elements in the same order)
  const src = [svg, ...svg.querySelectorAll<SVGElement>("*")];
  const dst = [copy, ...copy.querySelectorAll<SVGElement>("*")];
  const gone: Element[] = [];
  src.forEach((el, i) => {
    const cs = getComputedStyle(el);
    const out = dst[i];
    if (cs.display === "none" || cs.visibility === "hidden") { gone.push(out); return; }
    for (const p of PROPS) {
      const v = cs.getPropertyValue(p);
      if (v) out.setAttribute(p, v);
    }
    out.removeAttribute("class");
    out.removeAttribute("style");
  });
  for (const el of gone) el.remove();
  const g = copy.querySelector(":scope > g");
  g?.removeAttribute("transform");
  copy.setAttribute("viewBox", `${box.x - pad} ${box.y - pad} ${width} ${height}`);
  copy.setAttribute("width", String(width));
  copy.setAttribute("height", String(height));
  copy.removeAttribute("style");
  const bg = document.createElementNS("http://www.w3.org/2000/svg", "rect");
  bg.setAttribute("x", String(box.x - pad)); bg.setAttribute("y", String(box.y - pad));
  bg.setAttribute("width", String(width)); bg.setAttribute("height", String(height));
  bg.setAttribute("fill", background);
  copy.insertBefore(bg, copy.firstChild);
  return { svg: '<?xml version="1.0" encoding="UTF-8"?>\n' + new XMLSerializer().serializeToString(copy), width, height };
}

// png renders a picture at scale (2: sharp on high-density screens), within
// the size browsers allow for a canvas.
export async function png(p: Picture, scale = 2): Promise<Blob> {
  const max = 16384;
  const k = Math.min(scale, max / p.width, max / p.height);
  const img = new Image();
  img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(p.svg);
  await img.decode();
  const c = document.createElement("canvas");
  c.width = Math.round(p.width * k);
  c.height = Math.round(p.height * k);
  const g = c.getContext("2d");
  if (!g) throw new Error("this browser can't draw the picture");
  g.drawImage(img, 0, 0, c.width, c.height);
  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error("the picture is too large for a PNG"))), "image/png"));
}

// save offers a file for download.
export function save(blob: Blob, name: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

// fileName makes a file name from parts: letters, digits, dots and dashes.
export const fileName = (...parts: string[]) =>
  parts.filter(Boolean).join("-").replace(/[^A-Za-z0-9.-]+/g, "_").replace(/_+/g, "_").slice(0, 120);
