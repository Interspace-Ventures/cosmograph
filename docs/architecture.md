<!-- Architecture notes carried over from the original build. AGENTS.md is the workflow contract. -->
# Cosmograph

An immersive 3D website (cosmograph.space) that visualizes the lifetime scientific work of any researcher as an explorable galaxy — research domains as suns, papers as orbiting planets, co-authors as moons. Originally built as a Father's Day gift for Dr. Mahendra S. Rao, it is now a reusable, open-source template: point it at any scientist (a dad, a mom, a mentor, yourself) and regenerate the data snapshot. The app ships with **no hardcoded identity** — everything the UI shows comes from the generated snapshot.

## Make it for your own scientist

1. Regenerate the snapshot for the person you want (by name or OpenAlex author ID):
   - `pnpm --filter @workspace/cosmograph run fetch:galaxy -- --name "Ada Lovelace" > artifacts/cosmograph/src/data/galaxyData.json`
   - or `... -- --id A5111365293 > artifacts/cosmograph/src/data/galaxyData.json`
   - Tip: name search prints the top OpenAlex matches to stderr; if it picks the wrong person, re-run with the correct `--id`.
2. That's it — restart the dev server. The title, stats, domains, papers, and co-authors all redraw from the new snapshot.

### When OpenAlex merged a *different* same-named researcher into the profile

OpenAlex sometimes lumps two distinct scientists who share a name under one author id. The fetch script can drop the wrong person's works (and then recomputes all headline stats — works, citations, h-index, i10, counts-by-year, institution — from only the kept works):

- `--exclude-institution <OpenAlexInstId>` — drop works affiliated with this institution (repeatable)
- `--exclude-coauthor <OpenAlexAuthorId>` — drop works co-authored with this person (repeatable)
- `--min-year <YYYY>` / `--max-year <YYYY>` — drop works outside this publication-year range
- Env equivalents: `GALAXY_EXCLUDE_INSTITUTIONS`, `GALAXY_EXCLUDE_COAUTHORS` (comma-separated), `GALAXY_MIN_YEAR`, `GALAXY_MAX_YEAR`

The shipped snapshot for **Mahendra S. Rao** uses this — profile `A5111365293` merged a Northwestern carcinogenesis/peroxisome researcher (Janardan K. Reddy's lab) with the real stem-cell scientist. The exact command that produced the current snapshot:

```
pnpm --filter @workspace/cosmograph run fetch:galaxy -- \
  --id A5111365293 \
  --exclude-institution I111979921 \
  --exclude-coauthor A5034754078 \
  --min-year 1994 \
  > artifacts/cosmograph/src/data/galaxyData.json
```

Disambiguate by research cluster (institution + co-author), **not** by year alone — the wrong person here published into the 2000s, so a plain year cutoff would not separate them.

## Run & Operate

- `pnpm --filter @workspace/api-server run dev` — run the API server (port 5000)
- `pnpm run typecheck` — full typecheck across all packages
- `pnpm run build` — typecheck + build all packages
- `pnpm run lint` — ESLint (flat config in `eslint.config.mjs`)
- `pnpm run gate` — the Render build gate: typecheck, lint and the node:test suites (`test:convex`, `test:server`, `test:deploy`, `release:check`)
- `pnpm --filter @workspace/api-spec run codegen` — regenerate API hooks and Zod schemas from the OpenAPI spec
- Data lives in Convex (`convex/`), not in a SQL database; the server needs no database URL. `lib/db` (Drizzle) is legacy and unused, pending removal.
- Optional env: `GITHUB_REPO` — `owner/repo` for the footer star count (default `heyinterspace/cosmograph`)

## Realtime presence (api-server)

- `api-server` hosts an ephemeral multiplayer presence layer: a WebSocket at `/api/presence` (`src/presence/server.ts`) streams each visitor's camera position so others see faint "wisps" and a live headcount ("N cosmonauts streaming now"). Nothing is persisted — anonymous, in-memory only.
- It also serves `/api/github/stars` (`src/routes/github.ts`), a 5-min TTL in-memory cache of the repo star count, so upstream GitHub is hit at most once per TTL regardless of traffic.
- **Abuse/DDoS guards** (tune in `src/presence/server.ts`): total + per-IP connection caps, handshake-rate limit, 256-byte `maxPayload`, per-socket token bucket, heartbeat reaping, coordinate clamping, and a 10 Hz shared-snapshot broadcast capped at 60 render peers. REST has a 120 req/min/IP limiter (`app.ts`); `trust proxy` is `TRUST_PROXY_HOPS` (2 on Render: Cloudflare + Render's load balancer, measured against a forged X-Forwarded-For; code default 1 is fail-safe), shared with presence via `src/lib/trustProxy.ts`.
- **Deployment:** Render runs the API and the built galaxy as ONE always-on web service (`render.yaml`, `pnpm deploy:build` / `deploy:start`, health `/cosmograph/api/health`). The health endpoint reports `RENDER_GIT_COMMIT` and `DEPLOY_ENVIRONMENT`. Presence needs a long-lived process; never move this to scale-to-zero. The Stripe webhook, billing, accounts and Ask Cosmo are Convex HTTP actions (`convex/http.ts`), not Express routes. Rollback for both halves: `docs/runbooks/rollback.md`.

## Ask the galaxy (chat) (Convex)

- The Sidebar console's old Filter panel is now an **Ask** chat panel: the visitor asks a natural-language question about the scientist's work and matching papers light up in the galaxy.
- **Ask Cosmo runs on Convex, not Express.** `POST <deployment>.convex.site/ask/chat` is a Convex HTTP action (`convex/http.ts` → `convex/lib/httpAsk.ts`) that streams Server-Sent Events. The model call (`openai/gpt-5-mini`, 900 output tokens, zero-data-retention routing) goes through the **Convex AI Gateway** (`convex/lib/aiGateway.ts`) with the OpenAI SDK, authenticated by a short-lived deployment token from `getServiceToken("ai-gateway")`. **No OpenAI key exists anywhere**: not on Render, not in Convex env, not in a vault. Guards, all fail-closed: the `ask-cosmo` release flag, the Origin allowlist (`PUBLIC_APP_ORIGINS`/`ALLOWED_ORIGINS`), a bounded and rebuilt request (`convex/lib/askRequest.ts`), and durable caps in the `rateCounters` table (12/min and 30/day per visitor keyed by a hash of the edge IP, 10,000/day globally; `convex/askInternal.ts`). The deployment's `GET /health` reports `askCosmo.ready` with a reason code (`gateway-disabled` on the Convex free plan). The Convex team must be on a paid plan (Starter or Professional).
- **The LLM is only a router + writer.** For data questions it emits a small query spec (`{intent, text, minYear, minCitations, sortBy, ...}`), never counts or paper lists (`convex/lib/askPrompt.ts`).
- **All answers are computed deterministically in-browser** by `runAskQuery` (`artifacts/cosmograph/src/data/galaxy.ts`) over the locally-baked `galaxyData.json`. Counts and matched papers are real, never hallucinated. The spec is converted to the existing `Filters` shape and pushed through the normal `filters → matchingIds` dim/highlight path in `GalaxySystem` — no separate highlight state.
- **Report a bug / request a feature** files a private EXO work item: `POST /api/feedback/issue` (`src/routes/feedback.ts` → `src/lib/exoIntake.ts`) through EXO's signed Convex intake boundary.
- Feedback is public and contract-first (OpenAPI → codegen → Zod → `useReportFeedback`). Everything degrades gracefully: if Ask or feedback is unreachable the galaxy still works, the Ask panel just shows an error.
- The Express server's only runtime secret is the Cosmograph-scoped `EXO_INTAKE_SECRET`, loaded at boot from 1Password (the read-only service account token `OP_SERVICE_ACCOUNT_TOKEN`, optional `OP_VAULT`, and the item title `OP_EXO_INTAKE_SECRET_ITEM`), with Bitwarden Secrets Manager only as a logged cutover fallback (`BWS_ACCESS_TOKEN`, `BWS_ORGANIZATION_ID` / `BWS_PROJECT_ID` and the Bitwarden key name `BWS_EXO_INTAKE_SECRET_NAME`, read only by that fallback; see `artifacts/api-server/src/lib/runtimeSecrets.ts`), plus the non-secret `EXO_INTAKE_API_URL`. Raw env values are a local-dev fallback only. Missing secrets fail closed and show on `/api/health` under `integrations`. Retired OpenAI settings are never read; if one is still set the server logs its name so it gets removed.

## Maintenance pipeline (Entire + EXO)

Entire is the implementation/session record and primary source forge. GitHub is a compatibility
mirror for pull requests and outside contribution transport. In-product feedback goes to EXO's
private, signed work-intake boundary; it does not create or synchronize Linear issues. Preserve the
initiating prompt in commits and use short-lived remote canary branches for review.

## Stack

- pnpm workspaces, Node.js 24, TypeScript 5.9
- Backend: Convex (data, Exo Imprint auth via Exo Key, billing, Ask Cosmo on the Convex AI Gateway); deployments `shiny-magpie-750` (staging) and `marvelous-grouse-975` (production)
- App server: Express 5 on Render, a thin layer that serves the SPA, presence, feedback intake and GitHub stars until it is retired
- Validation: Zod 4
- API codegen: Orval (from OpenAPI spec)
- Lint: ESLint 10 + typescript-eslint + react-hooks
- Build: Vite (web), esbuild (server, ESM bundle)

## Where things live

- `artifacts/cosmograph/` — the Galaxy web app (React + Vite + React Three Fiber). Served at `/`.
- `artifacts/cosmograph/src/data/galaxyData.json` — the baked-in data snapshot (source of truth for the visualization).
- `artifacts/cosmograph/src/data/galaxy.ts` — typed accessors over the snapshot.
- `artifacts/cosmograph/scripts/fetch-galaxy.mjs` — one-time script that regenerates the snapshot from OpenAlex.

## Architecture decisions

- Data comes from **OpenAlex** (free, no API key), not Google Scholar (which has no public API).
- The full dataset is **fetched once at build time and baked into a static JSON file** — no backend, no database, no runtime calls for the core visualization. Keeps the gift fast and reliable.
- **Realtime presence + GitHub stars** are an *optional* enhancement served by the always-on `api-server`, not the static galaxy bundle. The galaxy degrades gracefully: if `/api/presence` is unreachable no wisps/headcount appear, and if `/api/github/stars` fails the footer button still links to the repo. The core galaxy never depends on the server being up.
- Research domains ("suns") are derived automatically from OpenAlex's topic hierarchy at the subfield level, with long-tail subfields collapsed into a "Cross-Disciplinary" sun (target ~6–12 suns).
- 3D rendering via React Three Fiber + drei + postprocessing.

## Product

- A single immersive 3D page: research domains are suns, papers are orbiting planets (size = citations, orbit distance = topic relevance), co-authors are moons.
- Two navigation modes: a spaceship fly-through and a god/planetarium orbit view with adjustable axis.
- Click planets/suns for paper and domain details; a stats layer summarizes the whole corpus.
- To regenerate the data snapshot for a different scientist, see "Make it for your own scientist" at the top of this file. The script takes `--name "Full Name"` or `--id <OpenAlexAuthorId>` (or `GALAXY_AUTHOR_NAME` / `GALAXY_AUTHOR_ID` env vars) and writes JSON to stdout.


## Gotchas

- **Presence wisps live inside the tilt frame.** Peers send camera positions in galaxy-*local* space (the broadcaster un-rotates by `-galaxyTilt` about X before sending), and `PresenceWisps` re-applies `rotation-x={galaxyTilt}` so wisps line up with the orbiting planets for each viewer. Skip either half and wisps drift off the disk.
- **`api-server` must stay always-on** for presence; paid unlocks are on Convex. The galaxy bundle degrades gracefully if either is down.
- **One remaining `pnpm audit` LOW is intentional:** esbuild `0.27.3` (Windows-only dev-server file read, GHSA-g7r4-m6w7-qqqr). It's a build tool not shipped in production and bumping to 0.28.x risks a Vite↔esbuild range mismatch. Leave it pinned.

## Credits

- Spaceship 3D model (`artifacts/cosmograph/public/models/ship.glb`): "Spaceship" by **Quaternius** via Poly Pizza — https://poly.pizza/m/Jqfed124pQ — License **CC0 1.0** (public domain; attribution not required but included as good practice). Used for the presence "cosmonaut" ships.

