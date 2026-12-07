// The designed footer line every Construct/Exo-built Surface carries (SL footer rule, Samir 2026-12-05 09:17-10:03):
// "Designed in [Brooklyn] with [Construct]. Built on [Exo] at the speed of thought."
// Markup, marks and links come from the ONE shared credits file (repo public/brand/construct-credits.js, styled by
// src/brand/construct-credits.css, follow-ups 3 / construct #1273): Construct links to construct.page, Exo to exo.now,
// both words in the accent, Brooklyn (not a link) in the ink, marks at ~1.6x cap on one baseline, the full stop riding
// with the Construct mark. This repo vendors an exact copy in src/brand (synced from construct 37e4007); update both together.
import "../brand/construct-credits.js";
import "../brand/construct-credits.css";
import type { CSSProperties } from "react";

type CreditsApi = { html(urls?: Record<string, string>, opts?: { lockup?: boolean; line?: "designed" }): string };
const credits = (globalThis as unknown as { ConstructCredits: CreditsApi }).ConstructCredits;

// The shared CSS reads --mono / --ink-dim / --accent-strong; map them to Cosmograph's own tokens.
const vars = {
  "--mono": "var(--font-mono)",
  "--display": "var(--font-display)",
  "--cc-accent": "var(--accent)",
} as CSSProperties;

export function CosmographCredits({ className }: { className?: string }) {
  return (
    <div
      className={className ? `cc ${className}` : "cc"}
      data-tone="dark"
      style={vars}
      // Static, trusted markup from the repo's own brand file (no user input).
      dangerouslySetInnerHTML={{ __html: `<div class="cc-in">${credits.html(undefined, { lockup: false, line: "designed" })}</div>` }}
    />
  );
}
