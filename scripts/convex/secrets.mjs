// Where the Convex pre-deploy's secrets come from (BC35, 2026-12-25: Bitwarden sunset).
//
// 1Password first (scripts/convex/onepassword.mjs, OP_SERVICE_ACCOUNT_TOKEN). Bitwarden
// (scripts/convex/bitwarden.mjs, BWS_ACCESS_TOKEN) stays only as a logged cutover fallback:
//   - a wanted name 1Password lacks is taken from Bitwarden, logged as "FALLBACK used for <NAME>";
//   - if 1Password cannot be read at all, everything comes from Bitwarden, logged as "FALLBACK used".
// COSMOGRAPH_BITWARDEN_FALLBACK=off ends the fallback (names 1Password lacks are then simply absent).
// With no OP_SERVICE_ACCOUNT_TOKEN the service still reads Bitwarden as before (legacy, logged); the
// fallback switch only applies once 1Password is configured (same rule as the server's runtimeSecrets.ts).
// A name held by more than one 1Password item (ambiguous) or by one item with no usable value
// (unusable) never falls back.
//
// While both are configured it also logs a names-only reconcile (same / DIFFER / only-in-Bitwarden /
// only-in-1Password) so the cutover can be checked from the deploy log. Values are never logged.

import { BitwardenError, fetchProjectSecrets, readBitwardenConfig } from "./bitwarden.mjs";
import { OnePasswordError, fetchOnePasswordSecrets, readOnePasswordConfig } from "./onepassword.mjs";
import { readFileSync } from "node:fs";

/** Our own, value-free error; its message is safe to log. */
export class SecretsError extends Error {}

const OFF = new Set(["0", "false", "off", "no", "disabled"]);
export const fallbackOff = (env) => OFF.has(String(env.COSMOGRAPH_BITWARDEN_FALLBACK ?? "").trim().toLowerCase());

const readFile = (path) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};

/** True when either secrets store is configured (the pre-deploy skips when neither is). */
export function secretsConfigured(env) {
  return Boolean(env.OP_SERVICE_ACCOUNT_TOKEN?.trim() || env.OP_SERVICE_ACCOUNT_TOKEN_FILE?.trim() || env.BWS_ACCESS_TOKEN?.trim());
}

/** Names-only comparison; never values. */
export function reconcileNames(op, bws) {
  const same = [];
  const differ = [];
  const onlyBws = [];
  const onlyOp = [];
  for (const [name, value] of bws) {
    if (!op.has(name)) onlyBws.push(name);
    else if (op.get(name) === value) same.push(name);
    else differ.push(name);
  }
  for (const name of op.keys()) if (!bws.has(name)) onlyOp.push(name);
  return { same: same.sort(), differ: differ.sort(), onlyBws: onlyBws.sort(), onlyOp: onlyOp.sort() };
}

/**
 * Load the wanted secrets. Resolves to { values: Map, ambiguous: string[], unusable: string[], source, sources: Map<name, source> }
 * where source is "1password" | "bitwarden" | "mixed". Throws SecretsError (our message) when nothing
 * can be read.
 *
 * deps: fetchOnePassword(config, wanted: (name) => boolean) -> { values, ambiguous, unusable } (unusable names
 * fail closed and never fall back), fetchBitwarden(config, wanted) -> { values, ambiguous }, log.
 */
export async function loadSecrets(env, wanted, deps = {}) {
  const log = deps.log ?? console.log;
  const tag = deps.tag ?? "[convex-deploy]";
  const fetchOp = deps.fetchOnePassword ?? fetchOnePasswordSecrets;
  const fetchBws = deps.fetchBitwarden ?? fetchProjectSecrets;

  let opConfig = null;
  let opProblem = null;
  try {
    opConfig = readOnePasswordConfig(env, deps.readFile ?? readFile);
  } catch (err) {
    opProblem = err instanceof OnePasswordError ? err.message : "bad 1Password configuration";
  }
  let bwsConfig = null;
  let bwsProblem = null;
  try {
    bwsConfig = readBitwardenConfig(env);
  } catch (err) {
    bwsProblem = err instanceof BitwardenError ? err.message : "bad Bitwarden configuration";
  }
  const noFallback = fallbackOff(env);
  const opConfigured = Boolean(opConfig || opProblem);

  const pick = (map) => {
    const out = new Map();
    for (const [name, value] of map) if (wanted(name)) out.set(name, value);
    return out;
  };

  // 1. 1Password.
  let op = null;
  if (opConfig) {
    try {
      const got = await fetchOp(opConfig, wanted);
      op = {
        values: pick(got.values),
        ambiguous: (got.ambiguous ?? []).filter(wanted),
        unusable: (got.unusable ?? []).filter(wanted),
      };
      for (const name of op.unusable) log(`${tag} secrets: the 1Password item ${name} has no usable value; not used and not taken from Bitwarden.`);
      log(`${tag} secrets: 1Password read ${op.values.size} wanted item(s).`);
    } catch (err) {
      opProblem = (err instanceof OnePasswordError ? err.message : "could not load from 1Password").replace(/\.$/, "");
    }
  }
  if (opProblem) log(`${tag} secrets: 1Password unavailable: ${opProblem}.`);

  // 2. Bitwarden: legacy when 1Password isn't configured; otherwise only while the fallback is on
  // (and for the reconcile log).
  let bws = null;
  if (bwsConfig && !(opConfigured && noFallback)) {
    try {
      bws = await fetchBws(bwsConfig, wanted);
    } catch (err) {
      bwsProblem = (err instanceof BitwardenError ? err.message : "could not load from Bitwarden").replace(/\.$/, "");
    }
  }
  if (bwsProblem && (bwsConfig || !op)) log(`${tag} secrets: Bitwarden unavailable: ${bwsProblem}.`);

  if (!op && !bws) {
    if (opConfigured) throw new SecretsError(`1Password unavailable${noFallback ? " and COSMOGRAPH_BITWARDEN_FALLBACK is off" : bwsConfig ? " and Bitwarden unavailable" : " and no Bitwarden fallback configured"}`);
    throw new SecretsError(bwsProblem ?? "no secrets store configured");
  }

  if (!op) {
    log(
      opConfigured
        ? `${tag} secrets: FALLBACK used: every secret from Bitwarden (1Password unavailable).`
        : `${tag} secrets: OP_SERVICE_ACCOUNT_TOKEN is not set; reading Bitwarden (legacy, being retired).`,
    );
    const sources = new Map([...bws.values.keys()].map((n) => [n, "bitwarden"]));
    return { values: bws.values, ambiguous: bws.ambiguous ?? [], unusable: [], source: "bitwarden", sources };
  }

  const values = new Map(op.values);
  const sources = new Map([...op.values.keys()].map((n) => [n, "1password"]));
  const ambiguous = [...op.ambiguous];
  if (bws) {
    const r = reconcileNames(op.values, bws.values);
    log(
      `${tag} secrets: reconcile (names only): same ${r.same.length}; DIFFER ${r.differ.length}${r.differ.length ? ` [${r.differ.join(", ")}]` : ""}; only-in-Bitwarden ${r.onlyBws.length}${r.onlyBws.length ? ` [${r.onlyBws.join(", ")}]` : ""}; only-in-1Password ${r.onlyOp.length}${r.onlyOp.length ? ` [${r.onlyOp.join(", ")}]` : ""}.`,
    );
    for (const name of r.onlyBws) {
      if (ambiguous.includes(name) || op.unusable.includes(name)) continue;
      values.set(name, bws.values.get(name));
      sources.set(name, "bitwarden");
      log(`${tag} secrets: FALLBACK used for ${name} (from Bitwarden; add it to 1Password).`);
    }
    for (const name of bws.ambiguous ?? []) if (!values.has(name) && !ambiguous.includes(name) && !op.unusable.includes(name)) ambiguous.push(name);
  } else if (noFallback) {
    log(`${tag} secrets: COSMOGRAPH_BITWARDEN_FALLBACK is off; 1Password only.`);
  }
  const usedBws = [...sources.values()].includes("bitwarden");
  return { values, ambiguous, unusable: op.unusable, source: usedBws ? "mixed" : "1password", sources };
}
