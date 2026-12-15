import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { normalizeBase } from "../../basePath.ts";

// Bug 2026-12-15: staging served under /cosmograph requested
// /cosmographtextures/... and /cosmographmodels/... (404) because Vite's base
// had no trailing slash.

test("normalizeBase always yields a leading and trailing slash", () => {
  assert.equal(normalizeBase("/cosmograph"), "/cosmograph/");
  assert.equal(normalizeBase("/cosmograph/"), "/cosmograph/");
  assert.equal(normalizeBase("cosmograph"), "/cosmograph/");
  assert.equal(normalizeBase("/a/b"), "/a/b/");
  assert.equal(normalizeBase("/"), "/");
  assert.equal(normalizeBase(""), "/");
  assert.equal(normalizeBase(undefined), "/");
});

test("asset URLs built from the base keep the slash before textures/ and models/", () => {
  for (const raw of ["/cosmograph", "/cosmograph/", "/"]) {
    const base = normalizeBase(raw);
    for (const asset of ["textures/galaxy_starfield.png", "models/ship.glb", "logo-mark.svg"]) {
      const url = `${base}${asset}`;
      assert.doesNotMatch(url, /cosmograph(textures|models|logo)/);
      assert.match(url, raw === "/" ? new RegExp(`^/${asset}$`) : new RegExp(`^/cosmograph/${asset}$`));
    }
  }
});

test("vite.config.ts passes the env base through normalizeBase", () => {
  const cfg = readFileSync(path.resolve(import.meta.dirname, "../../vite.config.ts"), "utf8");
  assert.match(cfg, /normalizeBase\(process\.env\.APP_BASE_PATH/);
  assert.match(cfg, /base: basePath/);
});
