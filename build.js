// Builds public/index.html (frontend with embedded images) and server/catalog.json (shared film/cinema data).
// Run: node build.js        — no dependencies.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const R = (...p) => path.join(__dirname, ...p);
const b64 = (f, type) => `data:${type};base64,` + fs.readFileSync(f).toString("base64");
const list = (dir) => fs.readdirSync(R(dir)).filter((f) => /\.(jpe?g|png)$/i.test(f)).sort();

let tpl = fs.readFileSync(R("src", "index.template.html"), "utf8");
// light theme generated from the dark CSS
{ const css = (tpl.match(/<style>([\s\S]*?)<\/style>/) || [])[1] || ""; tpl = tpl.replace("/*__LIGHT__*/", require("./theme.js").lightCSS(css)); }

// 1) shared catalog for the server, read from the frontend's DATA block
const a = tpl.indexOf("/* ===== DATA"), bEnd = tpl.indexOf("\n", tpl.indexOf("const PRICE=")) + 1;
const block = tpl.slice(a, bEnd);
const data = new Function("DOOMSDAY", "PST", block + "\nreturn {F,CIN,LIVE,PRICE};")([], {});
const films = {}; Object.entries(data.F).forEach(([k, f]) => (films[k] = { t: f.t, r: f.r, d: f.d || "", rel: f.rel || null, fm: f.fm || null, g: f.g || "", s: f.s || "", yt: f.yt || "", p: f.p || "", c: f.c || null }));
const catalog = { films, cinemas: data.CIN.map((c) => ({ id: c.id, n: c.n, f: c.f, a: c.a || [] })), live: data.LIVE, price: data.PRICE };
fs.writeFileSync(R("server", "catalog.json"), JSON.stringify(catalog, null, 1));

// 2) frontend. Default: images are separate, cacheable files in public/img (fast). --inline embeds them (single-file preview).
const INLINE = process.argv.includes("--inline");
const V = Date.now().toString(36);
function img(dir, f) {
  if (INLINE) return b64(R("assets", dir, f), "image/jpeg");
  fs.mkdirSync(R("public", "img", dir), { recursive: true });
  fs.copyFileSync(R("assets", dir, f), R("public", "img", dir, f));
  return `/img/${dir}/${f}?v=${V}`;
}
const logo = b64(R("assets", "century-cinemax-logo.png"), "image/png");
const posters = list("assets/posters-doomsday").map((f) => img("posters-doomsday", f));
const filmsImg = {}; list("assets/posters-films").forEach((f) => (filmsImg[f.replace(/\.\w+$/, "")] = img("posters-films", f)));
const cinemas = {}; list("assets/cinemas").forEach((f) => (cinemas[f.replace(/\.\w+$/, "")] = img("cinemas", f)));
let out = tpl.replace("__LOGO__", logo).replace("__POSTERS__", JSON.stringify(posters)).replace("__FILMS__", JSON.stringify(filmsImg)).replace("__CINEMAS__", JSON.stringify(cinemas));
fs.mkdirSync(R("public"), { recursive: true });
// poster URLs for the admin panel
if (!INLINE) { catalog.posters = {}; Object.entries(catalog.films).forEach(([k, f]) => { if (f.p && filmsImg[f.p]) catalog.posters[k] = filmsImg[f.p]; else if (k === "avengers" && posters[0]) catalog.posters[k] = posters[0]; }); fs.writeFileSync(R("server", "catalog.json"), JSON.stringify(catalog, null, 1)); }
// admin panel
if (!INLINE) { fs.copyFileSync(R("src", "admin.html"), R("public", "admin.html")); fs.copyFileSync(R("assets", "century-cinemax-logo.png"), R("public", "logo.png")); }
// 3) favicon + home-screen icons
let icons;
if (INLINE) {
  icons = `<link rel="icon" type="image/png" href="${b64(R("assets", "icons", "favicon-32.png"), "image/png")}"><link rel="apple-touch-icon" href="${b64(R("assets", "icons", "apple-touch-icon.png"), "image/png")}">`;
} else {
  for (const f of fs.readdirSync(R("assets", "icons"))) fs.copyFileSync(R("assets", "icons", f), R("public", f));
  fs.writeFileSync(R("public", "site.webmanifest"), JSON.stringify({ name: "Century Cinemax", short_name: "Cinemax", start_url: "/", display: "standalone", background_color: "#000000", theme_color: "#000000",
    icons: [{ src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any maskable" }, { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any maskable" }] }, null, 1));
  icons = `<link rel="icon" href="/favicon.ico" sizes="48x48"><link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png?v=${V}"><link rel="icon" type="image/png" sizes="16x16" href="/favicon-16.png?v=${V}"><link rel="apple-touch-icon" href="/apple-touch-icon.png?v=${V}"><link rel="manifest" href="/site.webmanifest">`;
}
out = out.replace("<!--__ICONS__-->", icons);
fs.writeFileSync(R("public", INLINE ? "index.inline.html" : "index.html"), out);
console.log(`built public/index.html (${(out.length / 1e6).toFixed(2)} MB) and server/catalog.json (${Object.keys(films).length} films, ${catalog.cinemas.length} cinemas)`);
