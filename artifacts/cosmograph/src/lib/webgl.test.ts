import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

// Bug 2026-12-15: without WebGL the "needs 3D graphics" notice replaced the WHOLE
// app on every route (nav, panels and sign-in gone; made-up paths drew it too).

test("webglSupported probes once and reports no WebGL when no context can be made", async () => {
  let probes = 0;
  (globalThis as { document?: unknown }).document = {
    createElement: () => {
      probes += 1;
      return { getContext: () => null };
    },
  };
  const { webglSupported, isWebGLAvailable } = await import("./webgl");
  assert.equal(isWebGLAvailable(), false);
  const before = probes;
  assert.equal(webglSupported(), false);
  assert.equal(webglSupported(), false);
  assert.equal(probes - before, 1);
});

const app = readFileSync(path.resolve(import.meta.dirname, "../App.tsx"), "utf8");

test("no WebGL swaps only the galaxy: the shell keeps the overlay, nav and panels", () => {
  const home = app.slice(app.indexOf("function GalaxyHome"), app.indexOf("function NotFoundPage"));
  const noGl = home.slice(home.indexOf("if (!webglOk)"), home.indexOf("return (\n    <ErrorBoundary fallback={<WebGLFallback variant=\"error\" />}>\n      <div className=\"w-screen"));
  assert.match(noGl, /<WebGLFallback variant="no-webgl" embedded \/>/);
  assert.match(noGl, /<Overlay galaxyless \/>/);
  assert.match(noGl, /<Dashboard \/>/);
});

test("a runtime 3D crash swaps only the canvas", () => {
  assert.match(app, /<ErrorBoundary\s+fallback=\{<WebGLFallback variant="error" embedded \/>\}\s*>\s*<Scene \/>/);
});

test("unknown paths draw the not-found page, never the galaxy", () => {
  assert.match(app, /<Route component=\{NotFoundPage\} \/>/);
  assert.doesNotMatch(app, /<Route component=\{GalaxyHome\} \/>/);
});
