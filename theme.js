// Generates the light theme from the site's dark CSS (run by build.js).
// Neutral colours flip (black ↔ white, greys invert); brand colours, images and the seat picker (#book) stay as they are.
"use strict";
const SKIP_PROPS = /^(-webkit-)?mask|^filter$|^backdrop-filter$|^-webkit-backdrop-filter$|^transition|^animation|^content$/;
const COLOR_PROPS = /^(color|background|background-color|background-image|border|border-(top|right|bottom|left)(-color)?|border-color|outline|outline-color|box-shadow|text-shadow|fill|stroke|caret-color|-webkit-text-fill-color|text-decoration-color|--[\w-]+)$/;
const KEEP_DARK = /#book\b|\.stage\b|\.btop\b|\.legend\b|\.hint\b|\.scard\b|\.zoom\b|\.bbar\b|\.tip\b|\.vt\b|\.flat\b|\.fl-|\.seat3|\.h3\b|\.vp\b|\.world\b|\.f2d\b|#scan|\.scanp|\.sres|\.vf\b/;

const clamp = (n) => Math.max(0, Math.min(255, Math.round(n)));
function flip(r, g, b, a, shadow) {
  const grey = Math.max(r, g, b) - Math.min(r, g, b) < 28;
  if (!grey) return null; // keep brand colours
  const lum = (r + g + b) / 3;
  if (shadow && lum < 60) return `rgba(0,0,0,${+(a * 0.35).toFixed(3)})`; // soften dark shadows
  const v = clamp(255 - lum);
  return a >= 1 ? "#" + [v, v, v].map((x) => x.toString(16).padStart(2, "0")).join("") : `rgba(${v},${v},${v},${a})`;
}
function mapValue(val, shadow) {
  let changed = false;
  const out = val
    .replace(/#([0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})\b/gi, (m, h) => {
      if (h.length <= 4) h = h.split("").map((c) => c + c).join("");
      const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16), a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
      const f = flip(r, g, b, a, shadow); if (f) changed = true; return f || m;
    })
    .replace(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)/gi, (m, r, g, b, a) => {
      const f = flip(+r, +g, +b, a == null ? 1 : +a, shadow); if (f) changed = true; return f || m;
    })
    .replace(/(^|[\s,(:])(white|black)\b/gi, (m, p, n) => { changed = true; return p + (n.toLowerCase() === "white" ? "#0a0a0a" : "#fff"); });
  return changed ? out : null;
}
function scopeSel(sel) {
  return sel.split(",").map((s) => {
    s = s.trim(); if (!s) return null;
    if (/^(:root|html)$/.test(s)) return "html.light";
    if (/^body\b/.test(s)) return "html.light " + s;
    const pi = s.search(/::?(before|after|placeholder|-webkit-scrollbar|selection)/);
    const base = pi >= 0 ? s.slice(0, pi) : s, pseudo = pi >= 0 ? s.slice(pi) : "";
    return `html.light ${base}:not(:where(#book *))${pseudo}`;
  }).filter(Boolean).join(",");
}
function lightCSS(css) {
  css = css.replace(/\/\*[\s\S]*?\*\//g, "");
  let i = 0, out = "";
  function block(end) { // parse rules until matching }
    let res = "";
    while (i < css.length) {
      const open = css.indexOf("{", i), close = css.indexOf("}", i);
      if (close !== -1 && (open === -1 || close < open)) { i = close + 1; return res; }
      if (open === -1) { i = css.length; return res; }
      const head = css.slice(i, open).trim(); i = open + 1;
      if (/^@keyframes|^@font-face/.test(head)) { let d = 1; while (i < css.length && d) { if (css[i] === "{") d++; else if (css[i] === "}") d--; i++; } continue; }
      if (head.startsWith("@")) { const inner = block(); if (inner) res += `${head}{${inner}}`; continue; }
      const endB = css.indexOf("}", i), body = css.slice(i, endB); i = endB + 1;
      if (KEEP_DARK.test(head)) continue;
      const decls = [];
      body.split(";").forEach((d) => {
        const k = d.indexOf(":"); if (k < 0) return;
        const prop = d.slice(0, k).trim().toLowerCase(), val = d.slice(k + 1).trim();
        if (SKIP_PROPS.test(prop) || !COLOR_PROPS.test(prop)) return;
        const m = mapValue(val.replace(/!important/, ""), /shadow/.test(prop)); if (m) decls.push(`${prop}:${m.trim()}${/!important/.test(val) ? "!important" : ""}`);
      });
      if (decls.length) res += `${scopeSel(head)}{${decls.join(";")}}`;
    }
    return res;
  }
  const root = (css.match(/:root\s*\{([^}]*)\}/) || [])[1] || "";
  const vars = root.split(";").filter((d) => /^\s*--/.test(d)).join(";");
  out = block();
  return out + `html.light #book{${vars};color-scheme:dark;color:#fff}` + EXTRA;
}
// hand-tuned bits the automatic flip can't know about
const EXTRA = `
html.light{color-scheme:light}
html.light .ac-row .sw.on{background:#34c759}
html.light .ac-row .sw::after{background:#fff;box-shadow:0 1px 4px rgba(0,0,0,.25)}
html.light .mbg img,html.light .dd .mbg img{filter:blur(70px) saturate(1.4) brightness(1.6);opacity:0}
html.light .mbg img.on{opacity:.85}
html.light .dd-tint{mix-blend-mode:multiply;opacity:.35}
html.light .hero .art img,html.light .xc img,html.light .card img{filter:none}
html.light .ps-im .imx{color:#fff}
html.light .logo{filter:none}
html.light .tk .qr,html.light .hq .q,html.light .em-tk .qr{background:#fff}
html.light .iv{background:#f1f1f1}
html.light .iv-t b{background:linear-gradient(100deg,#5b3fd6 0%,#7a5cff 30%,#1c1c1c 50%,#0a8fb8 75%,#3a6bff 100%);background-size:200% 100%;-webkit-background-clip:text;background-clip:text}
html.light .iv-f,html.light .iv-f::before,html.light .iv-f::after{border-color:rgba(20,80,120,.6)}
html.light .iv-f::before,html.light .iv-f::after{background:rgba(20,80,120,.6)}
html.light .xp-date{background:linear-gradient(180deg,#1a1a1a,#6b6b6b);-webkit-background-clip:text;background-clip:text;color:transparent}
`;
module.exports = { lightCSS };
