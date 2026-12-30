import assert from "node:assert/strict";
import { test } from "node:test";

import { fetchProjectSecrets, readBitwardenConfig } from "./bitwarden.mjs";
import { convexEnvFromBitwarden, planEnvChanges } from "./convex-env.mjs";
import { deployArgs, guardDeploy, main, scrub } from "./deploy-from-bitwarden.mjs";
import { OnePasswordError, fetchOnePasswordSecrets, itemSecretValue, readOnePasswordConfig } from "./onepassword.mjs";
import { reconcileNames } from "./secrets.mjs";

const ORG = "26d8cde4-6650-4416-b799-b4f90104b84c";
const PROJECT = "11111111-2222-4333-8444-555555555555";
const STAGING_KEY = "prod:shiny-magpie-750|eyFAKEstaging";
const PROD_KEY = "prod:marvelous-grouse-975|eyFAKEprod";

const stagingEnv = (extra = {}) => ({
  DEPLOY_ENVIRONMENT: "staging",
  VITE_CONVEX_URL: "https://shiny-magpie-750.convex.cloud",
  BWS_ACCESS_TOKEN: "0.fake-token",
  BWS_ORGANIZATION_ID: ORG,
  BWS_PROJECT_ID: PROJECT,
  ...extra,
});

function harness(secrets = { CONVEX_DEPLOY_KEY: STAGING_KEY }, opts = {}) {
  const calls = { fetched: 0, deploy: [], sync: [], smoke: [], log: [], error: [] };
  const deps = {
    fetchSecrets: async () => {
      calls.fetched += 1;
      return { values: new Map(Object.entries(secrets)), ambiguous: opts.ambiguous ?? [] };
    },
    deploy: async (key, args) => {
      calls.deploy.push({ key, args });
      return opts.deployCode ?? 0;
    },
    syncEnv: async (input) => {
      calls.sync.push(input);
    },
    smoke: async (deployment, origin) => {
      calls.smoke.push({ deployment, origin });
      return opts.smokeOk ?? true;
    },
    log: (line) => calls.log.push(line),
    error: (line) => calls.error.push(line),
  };
  return { calls, deps };
}

test("staging pre-deploy pushes the Bitwarden key to shiny-magpie-750 and smoke-tests it", async () => {
  const { calls, deps } = harness({ CONVEX_DEPLOY_KEY: STAGING_KEY, CONVEX_ENV_ASK_PER_MINUTE: "12" });
  const code = await main(["--pre-deploy"], stagingEnv({ RENDER_GIT_COMMIT: "abcdef1234567890" }), deps);
  assert.equal(code, 0);
  assert.equal(calls.deploy.length, 1);
  assert.equal(calls.deploy[0].key, STAGING_KEY);
  assert.deepEqual(calls.deploy[0].args, ["--typecheck", "disable", "--codegen", "disable", "--message", "render pre-deploy abcdef123456"]);
  assert.deepEqual(calls.smoke, [{ deployment: "shiny-magpie-750", origin: "https://staging.exo.now" }]);
  // env sync sees CONVEX_ENV_* only, never the deploy key as a value to sync
  assert.deepEqual([...calls.sync[0].values.keys()], ["CONVEX_ENV_ASK_PER_MINUTE"]);
  // no log line carries the key
  assert.ok(![...calls.log, ...calls.error].some((l) => l.includes("eyFAKE")));
});

test("pre-deploy with no token skips cleanly; an operator run fails", async () => {
  const env = stagingEnv({ BWS_ACCESS_TOKEN: "" });
  const a = harness();
  assert.equal(await main(["--pre-deploy"], env, a.deps), 0);
  assert.equal(a.calls.deploy.length, 0);
  const b = harness();
  assert.equal(await main([], env, b.deps), 1);
});

test("a plain CONVEX_DEPLOY_KEY in env is never used", async () => {
  const { calls, deps } = harness();
  const code = await main(["--pre-deploy"], stagingEnv({ BWS_ACCESS_TOKEN: "", CONVEX_DEPLOY_KEY: STAGING_KEY }), deps);
  assert.equal(code, 0);
  assert.equal(calls.deploy.length, 0);
  assert.equal(calls.fetched, 0);
});

test("production is refused before any secret is fetched", async () => {
  for (const env of [
    stagingEnv({ DEPLOY_ENVIRONMENT: "production", VITE_CONVEX_URL: "https://marvelous-grouse-975.convex.cloud" }),
    stagingEnv({ DEPLOY_ENVIRONMENT: "production", VITE_CONVEX_URL: "https://marvelous-grouse-975.convex.cloud", COSMOGRAPH_ALLOW_PROD_CONVEX_DEPLOY: "1" }),
    stagingEnv({ COSMOGRAPH_CONVEX_EXPECTED_DEPLOYMENT: "marvelous-grouse-975" }),
    stagingEnv({ VITE_CONVEX_URL: "https://marvelous-grouse-975.convex.cloud" }),
  ]) {
    const { calls, deps } = harness({ CONVEX_DEPLOY_KEY: PROD_KEY });
    assert.equal(await main(["--pre-deploy"], env, deps), 1);
    assert.equal(calls.fetched, 0);
    assert.equal(calls.deploy.length, 0);
  }
});

test("production runs only with both explicit flags and a production key", async () => {
  const env = {
    ...stagingEnv(),
    DEPLOY_ENVIRONMENT: "production",
    COSMOGRAPH_DEPLOYMENT_ENVIRONMENT: "production",
    COSMOGRAPH_ALLOW_PROD_CONVEX_DEPLOY: "1",
    VITE_CONVEX_URL: "https://marvelous-grouse-975.convex.cloud",
  };
  const ok = harness({ CONVEX_DEPLOY_KEY: PROD_KEY });
  assert.equal(await main(["--pre-deploy"], env, ok.deps), 0);
  assert.deepEqual(ok.calls.smoke, [{ deployment: "marvelous-grouse-975", origin: "https://cosmograph.space" }]);
  const wrong = harness({ CONVEX_DEPLOY_KEY: STAGING_KEY });
  assert.equal(await main(["--pre-deploy"], env, wrong.deps), 1);
  assert.equal(wrong.calls.deploy.length, 0);
});

test("staging refuses a production key or a key for another deployment", async () => {
  for (const key of [PROD_KEY, "prod:other-thing-123|x", "dev:shiny-magpie-750|x", "project:team:cosmograph|x", "not a key"]) {
    const { calls, deps } = harness({ CONVEX_DEPLOY_KEY: key });
    assert.equal(await main(["--pre-deploy"], stagingEnv(), deps), 1, key);
    assert.equal(calls.deploy.length, 0);
  }
});

test("guardDeploy rejects a VITE_CONVEX_URL or expected deployment that disagrees", () => {
  assert.equal(guardDeploy({ key: STAGING_KEY, env: { VITE_CONVEX_URL: "https://other-thing-1.convex.cloud" }, environment: "staging" }).ok, false);
  assert.equal(guardDeploy({ key: STAGING_KEY, env: { COSMOGRAPH_CONVEX_EXPECTED_DEPLOYMENT: "other-thing-1" }, environment: "staging" }).ok, false);
  assert.deepEqual(guardDeploy({ key: STAGING_KEY, env: {}, environment: "staging" }), { ok: true, deployment: "shiny-magpie-750" });
});

test("kill switches, PR previews and dry runs", async () => {
  const off = harness();
  assert.equal(await main(["--pre-deploy"], stagingEnv({ COSMOGRAPH_CONVEX_PREDEPLOY: "off" }), off.deps), 0);
  assert.equal(off.calls.fetched, 0);
  const pr = harness();
  assert.equal(await main(["--pre-deploy"], stagingEnv({ IS_PULL_REQUEST: "true" }), pr.deps), 0);
  assert.equal(pr.calls.fetched, 0);
  const noSync = harness();
  assert.equal(await main(["--pre-deploy"], stagingEnv({ COSMOGRAPH_CONVEX_ENV_SYNC: "off" }), noSync.deps), 0);
  assert.equal(noSync.calls.sync.length, 0);
  assert.equal(noSync.calls.deploy.length, 1);
  const dry = harness();
  assert.equal(await main(["--dry-run"], stagingEnv(), dry.deps), 0);
  assert.equal(dry.calls.deploy.length, 0);
  assert.equal(dry.calls.sync[0].dryRun, true);
});

test("failures stop the deploy: ambiguous key, failed push, failed smoke", async () => {
  const amb = harness({ CONVEX_DEPLOY_KEY: STAGING_KEY }, { ambiguous: ["CONVEX_DEPLOY_KEY"] });
  assert.equal(await main(["--pre-deploy"], stagingEnv(), amb.deps), 1);
  assert.equal(amb.calls.deploy.length, 0);
  const push = harness(undefined, { deployCode: 2 });
  assert.equal(await main(["--pre-deploy"], stagingEnv(), push.deps), 1);
  const smoke = harness(undefined, { smokeOk: false });
  assert.equal(await main(["--pre-deploy"], stagingEnv(), smoke.deps), 1);
});

test("readBitwardenConfig needs UUID ids and https URLs", () => {
  assert.equal(readBitwardenConfig({}), null);
  assert.throws(() => readBitwardenConfig({ BWS_ACCESS_TOKEN: "t" }));
  assert.throws(() => readBitwardenConfig({ BWS_ACCESS_TOKEN: "t", BWS_ORGANIZATION_ID: ORG, BWS_PROJECT_ID: PROJECT, BWS_API_URL: "http://x" }));
  assert.equal(readBitwardenConfig({ BWS_ACCESS_TOKEN: "t", BWS_ORGANIZATION_ID: ORG, BWS_PROJECT_ID: PROJECT }).apiUrl, "https://api.bitwarden.com");
});

test("fetchProjectSecrets reads only the configured project and flags duplicates", async () => {
  const config = readBitwardenConfig({ BWS_ACCESS_TOKEN: "t", BWS_ORGANIZATION_ID: ORG, BWS_PROJECT_ID: PROJECT });
  const other = "99999999-2222-4333-8444-555555555555";
  const rows = [
    { id: "1", key: "CONVEX_DEPLOY_KEY", projectId: PROJECT, value: STAGING_KEY },
    { id: "2", key: "CONVEX_DEPLOY_KEY", projectId: other, value: PROD_KEY },
    { id: "3", key: "CONVEX_ENV_A", projectId: PROJECT, value: "1" },
    { id: "4", key: "CONVEX_ENV_A", projectId: PROJECT, value: "2" },
    { id: "5", key: "UNRELATED", projectId: PROJECT, value: "x" },
  ];
  const factory = async () => ({
    listSecrets: async () => rows.map(({ id, key }) => ({ id, key })),
    getSecrets: async (ids) => rows.filter((r) => ids.includes(r.id)),
  });
  const got = await fetchProjectSecrets(config, (k) => k === "CONVEX_DEPLOY_KEY" || k.startsWith("CONVEX_ENV_"), factory);
  assert.deepEqual([...got.values], [["CONVEX_DEPLOY_KEY", STAGING_KEY]]);
  assert.deepEqual(got.ambiguous, ["CONVEX_ENV_A"]);
});

test("env sync helpers never sync CONVEX_* names and never delete", () => {
  const { wanted, rejected } = convexEnvFromBitwarden(new Map([["CONVEX_ENV_ASK_PER_MINUTE", "12"], ["CONVEX_ENV_CONVEX_URL", "x"], ["CONVEX_ENV_EMPTY", ""], ["OTHER", "y"]]));
  assert.deepEqual([...wanted], [["ASK_PER_MINUTE", "12"]]);
  assert.deepEqual(rejected, ["CONVEX_ENV_CONVEX_URL", "CONVEX_ENV_EMPTY"]);
  const plan = planEnvChanges(new Map([["A", "1"], ["B", "2"], ["C", "3"]]), new Map([["B", "2"], ["C", "old"], ["D", "keep"]]));
  assert.deepEqual(plan.added, ["A"]);
  assert.deepEqual(plan.updated, ["C"]);
  assert.deepEqual(plan.unchanged, ["B"]);
  assert.deepEqual(plan.changes.map((c) => c.name), ["A", "C"]);
});

test("scrub and deployArgs", () => {
  assert.equal(scrub(`x ${STAGING_KEY} y`, STAGING_KEY), "x [redacted] y");
  assert.deepEqual(deployArgs({}).slice(-2), ["--message", "render pre-deploy"]);
});

// BC35 (2026-12-25): 1Password first, Bitwarden only as a logged fallback.
const OP_TOKEN = "ops_" + "A".repeat(40);
const opEnv = (extra = {}) => stagingEnv({ OP_SERVICE_ACCOUNT_TOKEN: OP_TOKEN, ...extra });
function opHarness(opItems, bwsItems, opts = {}) {
  const h = harness(bwsItems, opts);
  h.calls.op = 0;
  h.deps.fetchOnePassword = async (config, names) => {
    h.calls.op += 1;
    assert.equal(config.token, OP_TOKEN);
    assert.equal(typeof names, "function");
    assert.ok(names("CONVEX_DEPLOY_KEY") && names("CONVEX_ENV_X") && !names("UNRELATED"));
    if (opts.opFails) throw new OnePasswordError("Cosmograph secrets: 1Password refused the service account token (Error: the token was refused).");
    return { values: new Map(Object.entries(opItems)), ambiguous: opts.opAmbiguous ?? [], unusable: opts.opUnusable ?? [], vaultId: "v" };
  };
  return h;
}
const allLines = (calls) => [...calls.log, ...calls.error].join("\n");

test("1Password first: deploy key and CONVEX_ENV_* come from 1Password; reconcile logs names only", async () => {
  const { deps, calls } = opHarness(
    { CONVEX_DEPLOY_KEY: STAGING_KEY, CONVEX_ENV_ASK_PER_MINUTE: "12", UNRELATED: "x" },
    { CONVEX_DEPLOY_KEY: STAGING_KEY, CONVEX_ENV_ASK_PER_MINUTE: "11" },
  );
  assert.equal(await main(["--pre-deploy"], opEnv(), deps), 0);
  assert.equal(calls.op, 1);
  assert.equal(calls.deploy[0].key, STAGING_KEY);
  assert.deepEqual([...calls.sync[0].values], [["CONVEX_ENV_ASK_PER_MINUTE", "12"]]);
  const text = allLines(calls);
  assert.match(text, /CONVEX_DEPLOY_KEY from 1Password is for shiny-magpie-750/);
  assert.match(text, /reconcile \(names only\): same 1; DIFFER 1 \[CONVEX_ENV_ASK_PER_MINUTE\]/);
  assert.doesNotMatch(text, /FALLBACK/);
  assert.ok(!text.includes("eyFAKE") && !text.includes(OP_TOKEN));
});

test("a name 1Password lacks comes from Bitwarden and is logged as FALLBACK", async () => {
  const { deps, calls } = opHarness({ CONVEX_DEPLOY_KEY: STAGING_KEY }, { CONVEX_DEPLOY_KEY: STAGING_KEY, CONVEX_ENV_ASK_PER_MINUTE: "12" });
  assert.equal(await main(["--pre-deploy"], opEnv(), deps), 0);
  assert.deepEqual([...calls.sync[0].values], [["CONVEX_ENV_ASK_PER_MINUTE", "12"]]);
  assert.match(allLines(calls), /FALLBACK used for CONVEX_ENV_ASK_PER_MINUTE/);
});

test("1Password down: Bitwarden fallback is logged; fallback off stops the deploy", async () => {
  const down = opHarness({}, { CONVEX_DEPLOY_KEY: STAGING_KEY }, { opFails: true });
  assert.equal(await main(["--pre-deploy"], opEnv(), down.deps), 0);
  assert.match(allLines(down.calls), /1Password unavailable: .*token was refused/);
  assert.match(allLines(down.calls), /FALLBACK used: every secret from Bitwarden/);
  assert.match(allLines(down.calls), /CONVEX_DEPLOY_KEY from Bitwarden \(FALLBACK\)/);

  const off = opHarness({}, { CONVEX_DEPLOY_KEY: STAGING_KEY }, { opFails: true });
  assert.equal(await main(["--pre-deploy"], opEnv({ COSMOGRAPH_BITWARDEN_FALLBACK: "off" }), off.deps), 1);
  assert.equal(off.calls.fetched, 0);
  assert.equal(off.calls.deploy.length, 0);
});

test("fallback off with 1Password healthy: Bitwarden is never read", async () => {
  const { deps, calls } = opHarness({ CONVEX_DEPLOY_KEY: STAGING_KEY }, { CONVEX_DEPLOY_KEY: "prod:other-thing-1|eyFAKE" });
  assert.equal(await main(["--pre-deploy"], opEnv({ COSMOGRAPH_BITWARDEN_FALLBACK: "off" }), deps), 0);
  assert.equal(calls.fetched, 0);
  assert.equal(calls.deploy[0].key, STAGING_KEY);
});

test("only OP_SERVICE_ACCOUNT_TOKEN set (no Bitwarden at all) deploys; a malformed token stops", async () => {
  const env = opEnv();
  delete env.BWS_ACCESS_TOKEN;
  const ok = opHarness({ CONVEX_DEPLOY_KEY: STAGING_KEY }, {});
  assert.equal(await main(["--pre-deploy"], env, ok.deps), 0);
  assert.equal(ok.calls.fetched, 0);
  const bad = opHarness({ CONVEX_DEPLOY_KEY: STAGING_KEY }, {});
  assert.equal(await main(["--pre-deploy"], { ...env, OP_SERVICE_ACCOUNT_TOKEN: "not-a-token" }, bad.deps), 1);
  assert.equal(bad.calls.op, 0);
  assert.doesNotMatch(allLines(bad.calls), /not-a-token/);
});

test("1Password ambiguity on the deploy key stops", async () => {
  const { deps, calls } = opHarness({}, { CONVEX_DEPLOY_KEY: STAGING_KEY }, { opAmbiguous: ["CONVEX_DEPLOY_KEY"] });
  assert.equal(await main(["--pre-deploy"], opEnv(), deps), 1);
  assert.equal(calls.deploy.length, 0);
});

test("reconcileNames and itemSecretValue", () => {
  const r = reconcileNames(new Map([["A", "1"], ["B", "2"], ["D", "4"]]), new Map([["A", "1"], ["B", "x"], ["C", "3"]]));
  assert.deepEqual(r, { same: ["A"], differ: ["B"], onlyBws: ["C"], onlyOp: ["D"] });
  assert.equal(itemSecretValue({ fields: [{ id: "password", title: "password", fieldType: "Concealed", value: " v " }] }), "v");
  assert.equal(itemSecretValue({ fields: [{ id: "x", title: "x", fieldType: "Text", value: "v" }] }), null);
});

test("fallback off with only Bitwarden configured: legacy Bitwarden read still deploys (server rule)", async () => {
  const { deps, calls } = harness({ CONVEX_DEPLOY_KEY: STAGING_KEY });
  assert.equal(await main(["--pre-deploy"], stagingEnv({ COSMOGRAPH_BITWARDEN_FALLBACK: "off" }), deps), 0);
  assert.equal(calls.fetched, 1);
  assert.equal(calls.deploy[0].key, STAGING_KEY);
  assert.match([...calls.log, ...calls.error].join("\n"), /OP_SERVICE_ACCOUNT_TOKEN is not set; reading Bitwarden \(legacy/);
});

test("a 1Password item with no usable value never falls back: deploy key stops, env names are skipped", async () => {
  const key = opHarness({}, { CONVEX_DEPLOY_KEY: STAGING_KEY }, { opUnusable: ["CONVEX_DEPLOY_KEY"] });
  assert.equal(await main(["--pre-deploy"], opEnv(), key.deps), 1);
  assert.equal(key.calls.deploy.length, 0);
  assert.match(allLines(key.calls), /CONVEX_DEPLOY_KEY has no usable value/);
  assert.doesNotMatch(allLines(key.calls), /FALLBACK used for CONVEX_DEPLOY_KEY/);

  const env = opHarness({ CONVEX_DEPLOY_KEY: STAGING_KEY }, { CONVEX_ENV_ASK_PER_MINUTE: "12" }, { opUnusable: ["CONVEX_ENV_ASK_PER_MINUTE"] });
  assert.equal(await main(["--pre-deploy"], opEnv(), env.deps), 0);
  assert.deepEqual([...env.calls.sync[0].values], []);
  assert.doesNotMatch(allLines(env.calls), /FALLBACK used for CONVEX_ENV_ASK_PER_MINUTE/);
});

test("fetchOnePasswordSecrets fetches only wanted titles and reports unusable items", async () => {
  const gets = [];
  const client = async () => ({
    listVaults: async () => [{ id: "v", title: "cosmograph-staging" }],
    listItems: async () => [{ id: "a", title: "CONVEX_DEPLOY_KEY" }, { id: "b", title: "UNRELATED" }, { id: "c", title: "CONVEX_ENV_EMPTY" }],
    getItems: async (_v, ids) => {
      gets.push(...ids);
      return [
        { id: "a", title: "CONVEX_DEPLOY_KEY", fields: [{ id: "password", title: "password", fieldType: "Concealed", value: STAGING_KEY }] },
        { id: "c", title: "CONVEX_ENV_EMPTY", fields: [{ id: "password", title: "password", fieldType: "Concealed", value: " " }] },
      ].filter((i) => ids.includes(i.id));
    },
  });
  const got = await fetchOnePasswordSecrets({ token: OP_TOKEN, vault: null }, (n) => n === "CONVEX_DEPLOY_KEY" || n.startsWith("CONVEX_ENV_"), { createClient: client });
  assert.deepEqual(gets.sort(), ["a", "c"]);
  assert.deepEqual([...got.values.keys()], ["CONVEX_DEPLOY_KEY"]);
  assert.deepEqual(got.unusable, ["CONVEX_ENV_EMPTY"]);
});

// --- BC60: 1Password Environments (OP_ENVIRONMENT) ---
const ENV_TOKEN = "ops_" + "f".repeat(40);
const envClient = (secrets, calls = { vault: 0, env: 0 }) => async () => ({
  listVaults: async () => { calls.vault++; return []; },
  listItems: async () => { calls.vault++; return []; },
  getItems: async () => { calls.vault++; return []; },
  listEnvironmentSecrets: async (name) => { calls.env++; if (name !== "Cosmograph Staging") throw new Error("not found"); return secrets; },
});

test("BC60: OP_ENVIRONMENT is read into the config and OP_VAULT is kept alongside", () => {
  const c = readOnePasswordConfig({ OP_SERVICE_ACCOUNT_TOKEN: ENV_TOKEN, OP_VAULT: "Cosmograph Staging", OP_ENVIRONMENT: " Cosmograph Staging " });
  assert.equal(c.environment, "Cosmograph Staging");
  assert.equal(c.vault, "Cosmograph Staging");
  assert.equal("environment" in readOnePasswordConfig({ OP_SERVICE_ACCOUNT_TOKEN: ENV_TOKEN }), false);
});

test("BC60: with OP_ENVIRONMENT the secrets come from the Environment, never a vault", async () => {
  const calls = { vault: 0, env: 0 };
  const got = await fetchOnePasswordSecrets(
    { token: ENV_TOKEN, vault: "ignored", environment: "Cosmograph Staging" },
    (n) => n === "CONVEX_DEPLOY_KEY" || n.startsWith("CONVEX_ENV_"),
    { createClient: envClient([{ name: "CONVEX_DEPLOY_KEY", value: " k1 " }, { name: "OTHER", value: "x" }, { name: "CONVEX_ENV_A", value: "" }], calls) },
  );
  assert.deepEqual([...got.values], [["CONVEX_DEPLOY_KEY", "k1"]]);
  assert.deepEqual(got.unusable, ["CONVEX_ENV_A"]);
  assert.deepEqual(got.ambiguous, []);
  assert.equal(calls.vault, 0);
  assert.equal(calls.env, 1);
});

test("BC60: duplicate Environment secret names are ambiguous; an unreadable Environment fails closed", async () => {
  const got = await fetchOnePasswordSecrets(
    { token: ENV_TOKEN, vault: null, environment: "Cosmograph Staging" },
    ["CONVEX_DEPLOY_KEY"],
    { createClient: envClient([{ name: "CONVEX_DEPLOY_KEY", value: "a" }, { name: "CONVEX_DEPLOY_KEY", value: "b" }]) },
  );
  assert.equal(got.values.size, 0);
  assert.deepEqual(got.ambiguous, ["CONVEX_DEPLOY_KEY"]);
  await assert.rejects(
    fetchOnePasswordSecrets({ token: ENV_TOKEN, vault: null, environment: "Nope" }, ["CONVEX_DEPLOY_KEY"], { createClient: envClient([]) }),
    (e) => e instanceof OnePasswordError && /OP_ENVIRONMENT/.test(e.message) && !/Nope/.test(e.message),
  );
});
