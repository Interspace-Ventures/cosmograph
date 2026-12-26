// Vite's `base` must start AND end with "/": the app builds asset URLs as
// `${import.meta.env.BASE_URL}textures/...`, so a base of "/cosmograph" (no
// trailing slash) produced /cosmographtextures/... and 404s (bug 2026-12-15).
export function normalizeBase(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed || trimmed === "/") return "/";
  if (/^(https?:)?\/\//.test(trimmed) || trimmed.startsWith("./")) {
    return trimmed.endsWith("/") ? trimmed : `${trimmed}/`;
  }
  const core = trimmed.replace(/^\/+|\/+$/g, "");
  return core ? `/${core}/` : "/";
}
