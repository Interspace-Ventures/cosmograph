import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { spaShell } from "./csp";
import { isSpaRoute, SPA_EXACT_PATHS, SPA_PREFIX_PATHS } from "./spaRoutes";

test("isSpaRoute: the galaxy, the auth callback and the sign-in/up panels are app routes", () => {
  for (const p of ["/", "/auth/callback", "/auth/callback/", "/sign-in", "/sign-in/", "/sign-in/factor-one", "/sign-up", "/sign-up/verify"]) {
    assert.equal(isSpaRoute(p), true, p);
  }
});

test("isSpaRoute: made-up addresses are not app routes (404)", () => {
  for (const p of ["/membership", "/story", "/gift", "/account", "/definitely-not-a-page", "/sign-inx", "/auth", "/auth/callbackx", "/cosmograph/membership"]) {
    assert.equal(isSpaRoute(p), false, p);
  }
});

test("spaRoutes stays in step with the <Route> list in App.tsx", () => {
  const app = readFileSync(
    path.resolve(import.meta.dirname, "../../../cosmograph/src/App.tsx"),
    "utf8",
  );
  const declared = [...app.matchAll(/<Route\b[^>]*\bpath="([^"]+)"/g)].map((m) => m[1]!);
  const expected = [
    ...SPA_EXACT_PATHS,
    ...SPA_PREFIX_PATHS.map((p) => `${p}/*?`),
  ].sort();
  assert.deepEqual([...new Set(declared)].sort(), expected);
});

function run(pathname: string) {
  const dir = mkdtempSync(path.join(tmpdir(), "spa-"));
  writeFileSync(path.join(dir, "index.html"), "<html><script src=x></script></html>");
  const handler = spaShell(dir);
  const out: { status?: number; body?: string } = {};
  const res = {
    locals: { cspNonce: "n" },
    status(code: number) { out.status = code; return res; },
    type() { return res; },
    set() { return res; },
    send(body: string) { out.body = body; return res; },
  };
  let nextCalled = false;
  handler({ method: "GET", path: pathname } as never, res as never, () => { nextCalled = true; });
  return { ...out, nextCalled };
}

test("spaShell answers 200 for app routes and 404 (still the shell) for unknown ones", () => {
  assert.equal(run("/").status, 200);
  assert.equal(run("/sign-in").status, 200);
  const missing = run("/membership");
  assert.equal(missing.status, 404);
  assert.match(missing.body ?? "", /<script nonce="n"/);
  assert.equal(run("/made/up/path").status, 404);
});

test("spaShell leaves /api to the API router", () => {
  assert.equal(run("/api/nope").nextCalled, true);
});
