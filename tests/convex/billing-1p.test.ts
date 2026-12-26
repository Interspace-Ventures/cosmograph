import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { ConvexError } from "convex/values";
import { billingConfig, type BillingConfig } from "../../convex/lib/billingConfig";
import {
  clearStripeSecretCache,
  loadStripeSecrets,
  type BwsClientFactory,
} from "../../convex/lib/bwsSecrets";
import type { OnePasswordClientFactory, OpItem } from "../../convex/lib/onePassword";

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
