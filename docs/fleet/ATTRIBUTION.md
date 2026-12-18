# Attribution (fleet rule): pointer

This repo is public, so the full rule and its source messages are not copied here. The source of
truth is the Attribution section of `docs/fleet/COMMANDMENTS.md` and `docs/fleet/HANDOFF-TEMPLATE.md`
in Interspace-Ventures/exo (@60f48dc4).

In short: nothing is credited to Samir (a choice, request, approval or statement) without his
verbatim quote and the id of the message he said it in. A call made by an agent or a ship is labelled
as theirs.

**Checked by `pnpm run check:attribution`** (`scripts/check-attribution.mjs`, a pinned unmodified copy
of exo `packages/attribution-check` @75d22980; config `config/attribution/`), which runs on pull
requests only (the `attribution` job in `.github/workflows/ci.yml`), never in the Render deploy gate. A credit to Samir with neither a quote nor a message id in the same sentence or on
the next line fails; one with only one of the two is reported. Findings that existed at the baseline, cut from the default staging head (2026-12-09T00:12:24-05:00, @4b66430e),
are listed in `config/attribution/baseline.json`; they are reported, not failed, and are fixed over
time. Exemptions (30 days at most, with a reason) go in `config/attribution/exemptions.json`.
