import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { ConvexError } from "convex/values";
import { billingConfig, type BillingConfig } from "../../convex/lib/billingConfig";
import {
  clearStripeSecretCache,
  loadStripeSecrets,
  type BwsClientFactory,
} from "../../convex/lib/bwsSecrets";
import {
  OnePasswordLookupError,
  fetchOnePasswordSecrets,
  itemSecretValue,
  readOnePasswordConfig,
  type OnePasswordClientFactory,
  type OpItem,
} from "../../convex/lib/onePassword";

const OP_SK = "rk_test_" + "a".repeat(24);
const OP_WH = "whsec_" + "b".repeat(24);
const BWS_SK = "rk_test_" + "c".repeat(24);
const BWS_WH = "whsec_" + "d".repeat(24);
const OP_TOKEN = "ops_" + "e".repeat(40);
const ORG = "11111111-1111-4111-8111-111111111111";
const PROJECT = "22222222-2222-4222-8222-222222222222";
const KEY_NAME = "COSMOGRAPH_TEST_STRIPE_SECRET_KEY";
const HOOK_NAME = "COSMOGRAPH_TEST_STRIPE_WEBHOOK_SECRET";

type Env = Record<string, string | undefined>;

const baseEnv: Env = {
  STRIPE_PRICE_ANNUAL: "price_annual01",
  STRIPE_PRICE_LIFETIME: "price_lifetime01",
  STRIPE_MODE: "test",
  BWS_STRIPE_SECRET_KEY_NAME: KEY_NAME,
  BWS_STRIPE_WEBHOOK_SECRET_NAME: HOOK_NAME,
};
const bwsEnv: Env = { BWS_ORGANIZATION_ID: ORG, BWS_PROJECT_ID: PROJECT, BWS_ACCESS_TOKEN: "bws-test-token" };

function item(title: string, value: string): OpItem {
  return { id: `id-${title}`, title, fields: [{ id: "password", title: "password", fieldType: "Concealed", value }] };
}

function opFactory(items: OpItem[], calls: { n: number }): OnePasswordClientFactory {
  return async () => {
    calls.n += 1;
    return {
      listVaults: async () => [{ id: "v1", title: "Cosmograph Test" }],
      listItems: async () => items.map((i) => ({ id: i.id, title: i.title })),
      getItems: async (_vault: string, ids: string[]) => items.filter((i) => ids.includes(i.id)),
    };
  };
}

const opRefuses: OnePasswordClientFactory = async () => {
  throw new Error("401 unauthorized");
};

function bwsFactory(calls: { n: number }): BwsClientFactory {
  return async () => {
    calls.n += 1;
    return {
      listSecrets: async () => [
        { id: "s1", key: KEY_NAME },
        { id: "s2", key: HOOK_NAME },
      ],
      getSecrets: async () => [
        { id: "s1", key: KEY_NAME, value: BWS_SK, projectId: PROJECT },
        { id: "s2", key: HOOK_NAME, value: BWS_WH, projectId: PROJECT },
      ],
    };
  };
}

function cfg(env: Env): BillingConfig {
  const c = billingConfig(env);
  assert.ok(c, "billing config should be on");
  return c;
}

async function assertUnavailable(p: Promise<unknown>): Promise<void> {
  await assert.rejects(
    p,
    (e: unknown) => e instanceof ConvexError && (e.data as { code: string }).code === "BILLING_UNAVAILABLE",
  );
}

beforeEach(() => clearStripeSecretCache());

test("1Password only: billing config is on without Bitwarden ids and loads from 1Password", async () => {
  const env = { ...baseEnv, OP_SERVICE_ACCOUNT_TOKEN: OP_TOKEN };
  const op = { n: 0 };
  const bws = { n: 0 };
  const secrets = await loadStripeSecrets(cfg(env), {
    env,
    opFactory: opFactory([item(KEY_NAME, OP_SK), item(HOOK_NAME, OP_WH)], op),
    factory: bwsFactory(bws),
  });
  assert.deepEqual(secrets, { secretKey: OP_SK, webhookSecret: OP_WH });
  assert.equal(op.n, 1);
  assert.equal(bws.n, 0);
});

test("1Password wins when both are configured, with no Bitwarden read", async () => {
  const env = { ...baseEnv, ...bwsEnv, OP_SERVICE_ACCOUNT_TOKEN: OP_TOKEN };
  const op = { n: 0 };
  const bws = { n: 0 };
  const secrets = await loadStripeSecrets(cfg(env), {
    env,
    opFactory: opFactory([item(KEY_NAME, OP_SK), item(HOOK_NAME, OP_WH)], op),
    factory: bwsFactory(bws),
  });
  assert.deepEqual(secrets, { secretKey: OP_SK, webhookSecret: OP_WH });
  assert.equal(bws.n, 0);
});

test("a missing 1Password item falls back to Bitwarden", async () => {
  const env = { ...baseEnv, ...bwsEnv, OP_SERVICE_ACCOUNT_TOKEN: OP_TOKEN };
  const op = { n: 0 };
  const bws = { n: 0 };
  const secrets = await loadStripeSecrets(cfg(env), {
    env,
    opFactory: opFactory([item(KEY_NAME, OP_SK)], op),
    factory: bwsFactory(bws),
  });
  assert.deepEqual(secrets, { secretKey: BWS_SK, webhookSecret: BWS_WH });
  assert.equal(bws.n, 1);
});

test("1Password refused and no Bitwarden configured: billing is unavailable", async () => {
  const env = { ...baseEnv, OP_SERVICE_ACCOUNT_TOKEN: OP_TOKEN };
  const bws = { n: 0 };
  await assertUnavailable(loadStripeSecrets(cfg(env), { env, opFactory: opRefuses, factory: bwsFactory(bws) }));
  assert.equal(bws.n, 0);
});

test("a wrong-mode key from 1Password fails closed and never falls back", async () => {
  const env = { ...baseEnv, ...bwsEnv, OP_SERVICE_ACCOUNT_TOKEN: OP_TOKEN };
  const op = { n: 0 };
  const bws = { n: 0 };
  const liveKey = "rk_live_" + "f".repeat(24);
  await assertUnavailable(
    loadStripeSecrets(cfg(env), {
      env,
      opFactory: opFactory([item(KEY_NAME, liveKey), item(HOOK_NAME, OP_WH)], op),
      factory: bwsFactory(bws),
    }),
  );
  assert.equal(bws.n, 0);
});

test("no secrets source: config is off without ids, and unavailable without any token", async () => {
  assert.equal(billingConfig(baseEnv), null);
  const env = { ...baseEnv, BWS_ORGANIZATION_ID: ORG, BWS_PROJECT_ID: PROJECT };
  const bws = { n: 0 };
  await assertUnavailable(loadStripeSecrets(cfg(env), { env, factory: bwsFactory(bws) }));
  assert.equal(bws.n, 0);
});

test("a Stripe secret in deployment env refuses to run before any vault read", async () => {
  const env = { ...baseEnv, OP_SERVICE_ACCOUNT_TOKEN: OP_TOKEN, STRIPE_SECRET_KEY: OP_SK };
  const op = { n: 0 };
  await assertUnavailable(
    loadStripeSecrets(cfg(env), { env, opFactory: opFactory([item(KEY_NAME, OP_SK), item(HOOK_NAME, OP_WH)], op) }),
  );
  assert.equal(op.n, 0);
});

// --- Slop follow-ups (trail 1133): duplicates, unusable items, vault rules, token shape, field choice ---

/** A client that sees several vaults, each with its own items. */
function multiVaultFactory(vaults: { id: string; title: string; items: OpItem[] }[]): OnePasswordClientFactory {
  return async () => ({
    listVaults: async () => vaults.map((v) => ({ id: v.id, title: v.title })),
    listItems: async (vaultId: string) =>
      (vaults.find((v) => v.id === vaultId)?.items ?? []).map((i) => ({ id: i.id, title: i.title })),
    getItems: async (vaultId: string, ids: string[]) =>
      (vaults.find((v) => v.id === vaultId)?.items ?? []).filter((i) => ids.includes(i.id)),
  });
}

const VAULT_A = "a".repeat(26);
const VAULT_B = "b".repeat(26);
const opConfig = { token: OP_TOKEN, vault: null };

test("duplicate item titles are ambiguous: fall back to Bitwarden, never pick one", async () => {
  const env = { ...baseEnv, ...bwsEnv, OP_SERVICE_ACCOUNT_TOKEN: OP_TOKEN };
  const bws = { n: 0 };
  const dupe = { ...item(KEY_NAME, "rk_test_" + "z".repeat(24)), id: "id-dupe" };
  const secrets = await loadStripeSecrets(cfg(env), {
    env,
    opFactory: opFactory([item(KEY_NAME, OP_SK), dupe, item(HOOK_NAME, OP_WH)], { n: 0 }),
    factory: bwsFactory(bws),
  });
  assert.deepEqual(secrets, { secretKey: BWS_SK, webhookSecret: BWS_WH });
  assert.equal(bws.n, 1);
});

test("duplicate item titles with no Bitwarden: billing is unavailable", async () => {
  const env = { ...baseEnv, OP_SERVICE_ACCOUNT_TOKEN: OP_TOKEN };
  const dupe = { ...item(HOOK_NAME, OP_WH), id: "id-dupe" };
  await assertUnavailable(
    loadStripeSecrets(cfg(env), {
      env,
      opFactory: opFactory([item(KEY_NAME, OP_SK), item(HOOK_NAME, OP_WH), dupe], { n: 0 }),
    }),
  );
});

test("fetchOnePasswordSecrets reports ambiguous, unusable and missing names separately", async () => {
  const blank = item(HOOK_NAME, "   ");
  const twin = { ...item("OTHER", "x"), id: "id-other-2" };
  const result = await fetchOnePasswordSecrets(
    opConfig,
    [KEY_NAME, HOOK_NAME, "OTHER", "ABSENT"],
    opFactory([item(KEY_NAME, OP_SK), blank, item("OTHER", "y"), twin], { n: 0 }),
  );
  assert.deepEqual([...result.values], [[KEY_NAME, OP_SK]]);
  assert.deepEqual(result.ambiguous, ["OTHER"]);
  assert.deepEqual(result.unusable, [HOOK_NAME]);
});

test("an empty or unusable 1Password item falls back to Bitwarden", async () => {
  const env = { ...baseEnv, ...bwsEnv, OP_SERVICE_ACCOUNT_TOKEN: OP_TOKEN };
  for (const hook of [
    item(HOOK_NAME, ""),
    { id: "id-hook", title: HOOK_NAME, fields: [] } as OpItem,
    {
      id: "id-hook",
      title: HOOK_NAME,
      fields: [
        { id: "a", title: "a", fieldType: "Concealed", value: OP_WH },
        { id: "b", title: "b", fieldType: "Concealed", value: OP_WH },
      ],
    } as OpItem,
  ]) {
    clearStripeSecretCache();
    const bws = { n: 0 };
    const secrets = await loadStripeSecrets(cfg(env), {
      env,
      opFactory: opFactory([item(KEY_NAME, OP_SK), hook], { n: 0 }),
      factory: bwsFactory(bws),
    });
    assert.deepEqual(secrets, { secretKey: BWS_SK, webhookSecret: BWS_WH });
    assert.equal(bws.n, 1);
  }
});

test("OP_VAULT picks the named vault by title or id when the token sees several", async () => {
  const factory = multiVaultFactory([
    { id: VAULT_A, title: "Cosmograph Test", items: [item(KEY_NAME, OP_SK), item(HOOK_NAME, OP_WH)] },
    { id: VAULT_B, title: "Other", items: [item(KEY_NAME, BWS_SK), item(HOOK_NAME, BWS_WH)] },
  ]);
  for (const vault of ["Cosmograph Test", VAULT_A]) {
    const { values } = await fetchOnePasswordSecrets({ token: OP_TOKEN, vault }, [KEY_NAME, HOOK_NAME], factory);
    assert.equal(values.get(KEY_NAME), OP_SK);
    assert.equal(values.get(HOOK_NAME), OP_WH);
  }
});

test("several vaults without OP_VAULT, or an OP_VAULT the token can't see, are refused", async () => {
  const factory = multiVaultFactory([
    { id: VAULT_A, title: "Cosmograph Test", items: [item(KEY_NAME, OP_SK)] },
    { id: VAULT_B, title: "Other", items: [] },
  ]);
  await assert.rejects(fetchOnePasswordSecrets(opConfig, [KEY_NAME], factory), /sees 2 vaults; set OP_VAULT/);
  await assert.rejects(
    fetchOnePasswordSecrets({ token: OP_TOKEN, vault: "Nope" }, [KEY_NAME], factory),
    /cannot see the vault OP_VAULT names/,
  );
  const twins = multiVaultFactory([
    { id: VAULT_A, title: "Same", items: [] },
    { id: VAULT_B, title: "Same", items: [] },
  ]);
  await assert.rejects(
    fetchOnePasswordSecrets({ token: OP_TOKEN, vault: "Same" }, [KEY_NAME], twins),
    /more than one vault matches OP_VAULT/,
  );
});

test("several vaults without OP_VAULT fall back to Bitwarden in billing", async () => {
  const env = { ...baseEnv, ...bwsEnv, OP_SERVICE_ACCOUNT_TOKEN: OP_TOKEN };
  const bws = { n: 0 };
  const secrets = await loadStripeSecrets(cfg(env), {
    env,
    opFactory: multiVaultFactory([
      { id: VAULT_A, title: "A", items: [item(KEY_NAME, OP_SK), item(HOOK_NAME, OP_WH)] },
      { id: VAULT_B, title: "B", items: [] },
    ]),
    factory: bwsFactory(bws),
  });
  assert.deepEqual(secrets, { secretKey: BWS_SK, webhookSecret: BWS_WH });
  assert.equal(bws.n, 1);
});

test("a malformed token is refused by name, never echoed, and billing uses Bitwarden or fails closed", async () => {
  const bad = "not-a-token-" + "q".repeat(30);
  assert.throws(
    () => readOnePasswordConfig({ OP_SERVICE_ACCOUNT_TOKEN: bad }),
    (e: unknown) => e instanceof OnePasswordLookupError && !e.message.includes(bad),
  );
  assert.equal(readOnePasswordConfig({}), null);
  assert.deepEqual(readOnePasswordConfig({ OP_SERVICE_ACCOUNT_TOKEN: ` ${OP_TOKEN} `, OP_VAULT: " V " }), {
    token: OP_TOKEN,
    vault: "V",
  });

  const op = { n: 0 };
  const withBws = { ...baseEnv, ...bwsEnv, OP_SERVICE_ACCOUNT_TOKEN: bad };
  const bws = { n: 0 };
  const secrets = await loadStripeSecrets(cfg(withBws), {
    env: withBws,
    opFactory: opFactory([item(KEY_NAME, OP_SK), item(HOOK_NAME, OP_WH)], op),
    factory: bwsFactory(bws),
  });
  assert.deepEqual(secrets, { secretKey: BWS_SK, webhookSecret: BWS_WH });
  assert.equal(op.n, 0);

  clearStripeSecretCache();
  const alone = { ...baseEnv, OP_SERVICE_ACCOUNT_TOKEN: bad };
  await assertUnavailable(
    loadStripeSecrets(cfg(alone), { env: alone, opFactory: opFactory([], op), factory: bwsFactory(bws) }),
  );
  assert.equal(op.n, 0);
});

test("Convex ignores OP_SERVICE_ACCOUNT_TOKEN_FILE (it has no file system)", () => {
  assert.equal(readOnePasswordConfig({ OP_SERVICE_ACCOUNT_TOKEN_FILE: "/etc/secrets/op" }), null);
  assert.deepEqual(
    readOnePasswordConfig({ OP_SERVICE_ACCOUNT_TOKEN_FILE: "/etc/secrets/op", OP_SERVICE_ACCOUNT_TOKEN: OP_TOKEN }),
    { token: OP_TOKEN, vault: null },
  );
});

test("field selection: password, then API credential, then a lone concealed field", () => {
  const f = (id: string, fieldType: string, value: string) => ({ id, title: id, fieldType, value });
  const it = (...fields: ReturnType<typeof f>[]): OpItem => ({ id: "i", title: "T", fields });
  assert.equal(itemSecretValue(it(f("credential", "Concealed", "cred"), f("password", "Concealed", "pw"))), "pw");
  assert.equal(itemSecretValue(it(f("username", "Text", "u"), f("credential", "Concealed", "cred"))), "cred");
  assert.equal(itemSecretValue(it(f("notes", "Text", "n"), f("x", "Concealed", " lone "))), "lone");
  assert.equal(itemSecretValue(it(f("x", "Concealed", "1"), f("y", "Concealed", "2"))), null);
  assert.equal(itemSecretValue(it(f("password", "Concealed", "  "))), null);
  assert.equal(itemSecretValue(it(f("username", "Text", "u"))), null);
  assert.equal(itemSecretValue({ id: "i", title: "T" }), null);
});

// --- BC60: 1Password Environments (OP_ENVIRONMENT) ---

function envFactory(secrets: { name: string; value: string }[], calls = { vault: 0, env: 0 }): OnePasswordClientFactory {
  return async () => ({
    listVaults: async () => { calls.vault++; return []; },
    listItems: async () => { calls.vault++; return []; },
    getItems: async () => { calls.vault++; return []; },
    listEnvironmentSecrets: async (name: string) => {
      calls.env++;
      if (name !== "Cosmograph Staging") throw new Error("not found");
      return secrets;
    },
  });
}

test("BC60: readOnePasswordConfig picks up OP_ENVIRONMENT (absent when unset)", () => {
  assert.equal(readOnePasswordConfig({ OP_SERVICE_ACCOUNT_TOKEN: OP_TOKEN, OP_ENVIRONMENT: "Cosmograph Staging" })?.environment, "Cosmograph Staging");
  assert.deepEqual(readOnePasswordConfig({ OP_SERVICE_ACCOUNT_TOKEN: OP_TOKEN, OP_VAULT: "V" }), { token: OP_TOKEN, vault: "V" });
});

test("BC60: with an Environment set, Stripe names are read from it and no vault is listed", async () => {
  const calls = { vault: 0, env: 0 };
  const got = await fetchOnePasswordSecrets(
    { token: OP_TOKEN, vault: "ignored", environment: "Cosmograph Staging" },
    [KEY_NAME, HOOK_NAME],
    envFactory([{ name: KEY_NAME, value: OP_SK }, { name: HOOK_NAME, value: OP_WH }, { name: "UNRELATED", value: "x" }], calls),
  );
  assert.equal(got.values.get(KEY_NAME), OP_SK);
  assert.equal(got.values.get(HOOK_NAME), OP_WH);
  assert.equal(got.values.size, 2);
  assert.equal(calls.vault, 0);
});

test("BC60: an Environment the token cannot read fails closed with our own message", async () => {
  await assert.rejects(
    fetchOnePasswordSecrets({ token: OP_TOKEN, vault: null, environment: "Other" }, [KEY_NAME], envFactory([])),
    (e: unknown) => e instanceof OnePasswordLookupError && /OP_ENVIRONMENT/.test((e as Error).message),
  );
});
