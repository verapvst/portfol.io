#!/usr/bin/env node
/* Stamps one build id into every HTML file and js/version.js.
   Run it before every deploy:   node scripts/stamp-version.cjs
   - The id is a hash of the CONTENT of every js/, css/ and vendor/ file, so it
     changes if and only if something that is served changes (no manual
     counter to forget, and re-running without changes is a no-op).
   - Every ?v=... on local scripts/stylesheets, the <meta name="app-build"> and
     js/version.js all get the same id. version.js refuses to run a page whose
     HTML and scripts come from different builds (see its header comment). */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const root = path.join(__dirname, "..");

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return walk(p);
    return [p];
  });
}
const hash = crypto.createHash("sha1");
for (const d of ["js", "css", "vendor"]) {
  walk(path.join(root, d))
    .sort()
    .forEach((f) => {
      hash.update(path.relative(root, f));
      let body = fs.readFileSync(f, "utf8");
      // version.js holds the build id itself: hash it with the id blanked, so
      // edits to its logic change the build but re-stamping stays a no-op.
      if (f.endsWith("js/version.js")) body = body.replace(/window\.APP_BUILD = "[^"]*";/, 'window.APP_BUILD = "";');
      hash.update(body);
    });
}
const build = hash.digest("hex").slice(0, 10);

const versionJs = path.join(root, "js/version.js");
let vjs = fs.readFileSync(versionJs, "utf8");
vjs = vjs.replace(/window\.APP_BUILD = "[^"]*";/, `window.APP_BUILD = "${build}";`);
fs.writeFileSync(versionJs, vjs);

let changed = 0;
for (const f of fs.readdirSync(root).filter((n) => n.endsWith(".html"))) {
  const p = path.join(root, f);
  const before = fs.readFileSync(p, "utf8");
  let s = before
    .replace(/(\.(?:js|css))\?v=[A-Za-z0-9]+/g, `$1?v=${build}`)
    .replace(/<meta name="app-build" content="[^"]*">/, `<meta name="app-build" content="${build}">`);
  if (s !== before) { fs.writeFileSync(p, s); changed++; }
}
console.log(`build ${build} - ${changed} HTML file(s) updated`);
