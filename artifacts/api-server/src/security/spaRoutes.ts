/**
 * The client routes the Cosmograph single-page app actually draws (artifacts/cosmograph/src/App.tsx).
 * The SPA shell is still served for any other GET so the app can show its own "not found" page with the
 * navigation intact, but with HTTP 404, so a made-up address is a real 404 for browsers, crawlers and
 * monitors instead of a 200 that silently draws the galaxy (bug 2026-12-15). Paths here are AFTER the
 * App base path (/cosmograph on staging) is stripped by appBasePathMiddleware.
 *
 * Keep in step with the <Route path=...> list in App.tsx: spaRoutes.test.ts reads App.tsx and fails
 * when the two disagree.
 */
export const SPA_EXACT_PATHS = ["/", "/auth/callback"] as const;

/** Wouter "/sign-in/*?" routes: the path itself and anything under it. */
export const SPA_PREFIX_PATHS = ["/sign-in", "/sign-up"] as const;

export function isSpaRoute(pathname: string): boolean {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, "") || "/" : pathname;
  if ((SPA_EXACT_PATHS as readonly string[]).includes(path)) return true;
  return SPA_PREFIX_PATHS.some((p) => path === p || path.startsWith(`${p}/`));
}
