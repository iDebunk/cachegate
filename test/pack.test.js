// test/pack.test.js - THE PUBLISHED TARBALL MUST BE STARTABLE.
//
// The defect this exists for (E100.107): `lsh.js` was missing from `files` while `semanticCache.js` does
// `require('./lsh')` at load time. `npm pack` shipped 26 files without it, so `npm install cachegate`
// installed a package that crashed on startup - and nothing in the repo noticed, because the source tree
// has the file.
//
// The check walks npm's own pack listing (`npm pack --dry-run --json`, so there is no tarball to extract
// and it runs wherever `npm test` runs) and requires every RELATIVE require in a packed file to resolve to
// a file the tarball actually contains, in Node's own order: exact, `.js`, `.json`, `/index.js`.
//
// Fails-first: at 20380a0 with this file added and nothing else, the first test reports
// `semanticCache.js requires './lsh' -> not in the tarball`. It goes green when `files` carries lsh.js.
//
// LIMIT, named rather than implied: a computed require (`require(someVar)`) cannot be resolved statically
// and is not checked; the defect class here is a file list, and the literal relative requires are what a
// missing file list breaks.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { execSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");

function packedPaths() {
  const raw = execSync("npm pack --dry-run --json", {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const parsed = JSON.parse(raw);
  const entry = Array.isArray(parsed) ? parsed[0] : parsed;
  return new Set((entry.files || []).map((f) => f.path));
}

function relativeRequires(file) {
  const source = fs.readFileSync(path.join(ROOT, file), "utf8");
  const found = new Set();
  const re = /\brequire\(\s*['"](\.{1,2}\/[^'"]*)['"]\s*\)/g;
  let match;
  while ((match = re.exec(source)) !== null) found.add(match[1]);
  return [...found];
}

function resolvesInPacked(request, fromFile, packed) {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), request));
  return [base, `${base}.js`, `${base}.json`, `${base}/index.js`].some((candidate) => packed.has(candidate));
}

test("every relative require in a packed file resolves inside the tarball", () => {
  const packed = packedPaths();
  assert.ok(packed.size > 0, "npm pack listed no files - the check would be vacuous");
  assert.ok(packed.has("semanticCache.js"), "semanticCache.js is not in the pack listing - the check would be vacuous");
  const missing = [];
  for (const file of packed) {
    if (!file.endsWith(".js")) continue;
    for (const request of relativeRequires(file)) {
      if (!resolvesInPacked(request, file, packed)) {
        missing.push(`${file} requires '${request}' -> the tarball does not contain it`);
      }
    }
  }
  assert.deepEqual(missing, []);
});

test("the package metadata points readers at the project", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.ok(pkg.repository && pkg.repository.url, "package.json has no repository.url - an npm reader cannot find the project");
  assert.ok(pkg.homepage, "package.json has no homepage");
  assert.ok(pkg.bugs && pkg.bugs.url, "package.json has no bugs.url");
});
