/**
 * Phase 3 (billing) against the in-memory ctx: verified Stripe webhook,
 * idempotency, refunds/disputes, the checkout HTTP edge and its budgets, and
 * the Bitwarden Secrets Manager loader. No network: Stripe signatures are made and
 * checked locally with the SDK's test helper, Stripe API calls hit a fake.
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import Stripe from "stripe";
import { ConvexError } from "convex/values";
import { FakeDb, identity, makeCtx } from "./fakeCtx";
import { entitlementHandler } from "../../convex/account";
import { unlockHandler } from "../../convex/billing";
import { saveHandler as shipSave } from "../../convex/ship";
import { findOrCreateUser } from "../../convex/lib/account";
import * as billingInternal from "../../convex/billingInternal";
import {
  eventSeenHandler,
  prepareCheckoutHandler,
  setStripeCustomerHandler,
} from "../../convex/billingInternal";
import * as stripeNode from "../../convex/stripeNode";
import http from "../../convex/http";
import { applyEventOnce } from "../../convex/lib/entitlement";
import {
  MAX_CHECKOUT_ALLOWLIST,
  PLAN_AMOUNTS,
  billingConfig,
  checkoutAllowlist,
  type BillingConfig,
} from "../../convex/lib/billingConfig";
import { clearPriceCache, runCheckout } from "../../convex/lib/checkout";
import { runWebhook } from "../../convex/lib/webhook";
import {
  clearStripeSecretCache,
  loadStripeSecrets,
  type BwsClientLike,
  type BwsSecret,
} from "../../convex/lib/bwsSecrets";
import {
  handleCheckout,
  handlePortal,
  handlePreflight,
  handleWebhook,
  type BillingHttpDeps,
} from "../../convex/lib/httpBilling";
import type { StripeLike } from "../../convex/lib/stripeLike";

// Dummy, obviously fake key material, assembled so no scanner mistakes it for
// a real secret. Nothing here talks to Stripe.
const SK = ["sk", "test", "fakefakefakefakefake"].join("_");
const WHSEC = ["whsec", "fakefakefakefakefake"].join("_");
const OTHER_WHSEC = ["whsec", "otherotherotherother"].join("_");
const local = new Stripe(SK);

const ANNUAL = "price_annual00001";
const LIFETIME = "price_lifetime0001";
const ORIGIN = "https://staging.exo.now";
const NOW = Date.UTC(2026, 9, 26, 12, 0, 0);

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_PROJECT_ID = "33333333-3333-4333-8333-333333333333";

const ENV: Record<string, string> = {
  RELEASE_CHANNEL: "internal",
  FEATURE_FLAG_OVERRIDES: "convex-account=on",
  STRIPE_PRICE_ANNUAL: ANNUAL,
  STRIPE_PRICE_LIFETIME: LIFETIME,
  BWS_ORGANIZATION_ID: ORG_ID,
  BWS_PROJECT_ID: PROJECT_ID,
  BWS_STRIPE_SECRET_KEY_NAME: "COSMOGRAPH_STAGING_STRIPE_SECRET_KEY",
  BWS_STRIPE_WEBHOOK_SECRET_NAME: "COSMOGRAPH_STAGING_STRIPE_WEBHOOK_SECRET",
  PUBLIC_APP_ORIGINS: ORIGIN,
  BWS_ACCESS_TOKEN: "0.dummy-machine-account-token-for-tests",
};

const ALICE = identity("exo|alice", { email: "a@x.io", email_verified: true });
const cfg = billingConfig(ENV) as BillingConfig;

function code(err: unknown): string | undefined {
  return err instanceof ConvexError ? (err.data as { code?: string }).code : undefined;
}
async function rejectsWith(p: Promise<unknown>, expected: string) {
  await assert.rejects(p, (err) => code(err) === expected);
}

let db: FakeDb;
let calls: string[];
let lastSession: Stripe.Checkout.SessionCreateParams | null;
const subs = new Map<string, unknown>();
const charges = new Map<string, unknown>();
const prices = new Map<string, unknown>();

beforeEach(() => {
  db = new FakeDb();
  calls = [];
  lastSession = null;
  subs.clear();
  charges.clear();
  prices.clear();
  prices.set(ANNUAL, {
    id: ANNUAL, active: true, unit_amount: 5000, currency: "usd",
    recurring: { interval: "year", interval_count: 1 },
  });
  prices.set(LIFETIME, {
    id: LIFETIME, active: true, unit_amount: 2999, currency: "usd", recurring: null,
  });
  clearPriceCache();
  clearStripeSecretCache();
  process.env.RELEASE_CHANNEL = "internal";
  process.env.FEATURE_FLAG_OVERRIDES = "convex-account=on";
});

const fakeStripe: StripeLike = {
  webhooks: local.webhooks,
  prices: {
    retrieve: async (id) => {
      calls.push(`prices.retrieve:${id}`);
      return prices.get(id) as Stripe.Price;
    },
  },
  customers: {
    create: async () => {
      calls.push("customers.create");
      return { id: "cus_new" };
    },
  },
  checkout: {
    sessions: {
      create: async (params) => {
        calls.push("sessions.create");
        lastSession = params;
        return { id: "cs_test_1", url: "https://checkout.stripe.com/c/pay/cs_test_1" };
      },
    },
  },
  billingPortal: {
    sessions: { create: async () => ({ url: "https://billing.stripe.com/p/session/x" }) },
  },
  subscriptions: {
    retrieve: async (id) => subs.get(id) as Stripe.Subscription,
    update: async (id) => calls.push(`subscriptions.update:${id}`),
    cancel: async (id) => calls.push(`subscriptions.cancel:${id}`),
  },
  charges: { retrieve: async (id) => charges.get(id) as Stripe.Charge },
};

const ctx = () => ({ db }) as never;

function signed(event: object, secret = WHSEC) {
  const payload = JSON.stringify(event);
  return { payload, signature: local.webhooks.generateTestHeaderString({ payload, secret }) };
}

function webhook(event: object, secret = WHSEC) {
  const { payload, signature } = signed(event, secret);
  return runWebhook(payload, signature, {
    cfg,
    secrets: async () => ({ secretKey: SK, webhookSecret: WHSEC }),
    stripeFor: () => fakeStripe,
    seen: (eventId) => eventSeenHandler(ctx(), { eventId }),
    apply: (args) => applyEventOnce(ctx(), args, NOW),
  });
}

let nextEvent = 1;
function evt(type: string, object: object, id = `evt_${nextEvent++}`) {
  return { id, object: "event", type, data: { object } };
}

function lifetimeSession(over: Record<string, unknown> = {}, meta: Record<string, string> = {}) {
  return evt("checkout.session.completed", {
    id: "cs_test_life", object: "checkout.session", mode: "payment",
    payment_status: "paid", client_reference_id: ALICE.subject, customer: "cus_A",
    amount_subtotal: 2999, currency: "usd", payment_intent: "pi_A",
    metadata: { exoSubject: ALICE.subject, kind: "membership", plan: "lifetime", author: "A42", ...meta },
    ...over,
  });
}

function annualSub(id: string, status: string, price = ANNUAL, customer = "cus_A") {
  return {
    id, object: "subscription", status, customer, cancel_at_period_end: false,
    metadata: { exoSubject: ALICE.subject },
    items: { data: [{ price: { id: price }, current_period_end: NOW / 1000 + 86400 * 365 }] },
  };
}

function annualSession(subId: string, eventId?: string) {
  return evt(
    "checkout.session.completed",
    {
      id: "cs_test_ann", object: "checkout.session", mode: "subscription",
      payment_status: "paid", client_reference_id: ALICE.subject, customer: "cus_A",
      amount_subtotal: 5000, currency: "usd", subscription: subId,
      metadata: { exoSubject: ALICE.subject, kind: "membership", plan: "annual" },
    },
    eventId,
  );
}

const alice = () => db.rows("users").find((r) => r.exoSubject === ALICE.subject);

// ---------------------------------------------------------------- webhook

test("webhook: a bad or forged signature is rejected and writes nothing", async () => {
  const forged = await webhook(lifetimeSession(), OTHER_WHSEC);
  assert.deepEqual(forged, { status: 400, outcome: "bad_signature" });
  const garbage = await runWebhook(JSON.stringify(lifetimeSession()), "t=1,v1=deadbeef", {
    cfg,
    secrets: async () => ({ secretKey: SK, webhookSecret: WHSEC }),
    stripeFor: () => fakeStripe,
    seen: async () => false,
    apply: async () => assert.fail("must not apply an unverified event"),
  });
  assert.equal(garbage.status, 400);
  assert.equal(db.rows("users").length, 0);
  assert.equal(db.rows("stripeEvents").length, 0);
});

test("webhook: secrets unavailable answers 503 so Stripe retries", async () => {
  const { payload, signature } = signed(lifetimeSession());
  const res = await runWebhook(payload, signature, {
    cfg,
    secrets: async () => { throw new Error("vault down"); },
    stripeFor: () => fakeStripe,
    seen: async () => false,
    apply: async () => assert.fail("no apply without secrets"),
  });
  assert.deepEqual(res, { status: 503, outcome: "unavailable" });
});

test("webhook: verified lifetime checkout grants once; a replay is a no-op", async () => {
  const event = lifetimeSession();
  assert.equal((await webhook(event)).outcome, "applied");
  const row = alice();
  assert.equal(row?.hasPaid, true);
  assert.equal(row?.memberPlan, "lifetime");
  assert.equal(row?.lifetimePaymentIntentId, "pi_A");
  assert.equal(row?.stripeCustomerId, "cus_A");
  assert.equal(row?.memberSince, NOW);
  // The researcher carried through checkout is unlocked by the webhook.
  assert.deepEqual(db.rows("researcherUnlocks").map((r) => r.authorId), ["A42"]);

  // Same event, re-signed (Stripe redelivery or an attacker replaying it).
  assert.equal((await webhook(event)).outcome, "duplicate");
  // Even past the cheap check, the mutation itself refuses a second apply.
  const again = await applyEventOnce(
    ctx(),
    { eventId: event.id, type: event.type, event: { kind: "ignored" }, annualPriceId: ANNUAL },
    NOW,
  );
  assert.equal(again.applied, false);
  assert.equal(db.rows("stripeEvents").length, 1);
  assert.equal(db.rows("researcherUnlocks").length, 1);
});

test("webhook: underpaid, unpaid or mismatched sessions grant nothing", async () => {
  await webhook(lifetimeSession({ amount_subtotal: 999 }));
  await webhook(lifetimeSession({ currency: "eur" }));
  await webhook(lifetimeSession({ payment_status: "unpaid" }));
  await webhook(lifetimeSession({ client_reference_id: "exo|mallory" }));
  await webhook(lifetimeSession({ mode: "subscription" }));
  await webhook(lifetimeSession({}, { kind: "donation" }));
  assert.ok(!db.rows("users").some((r) => r.hasPaid));
  assert.equal(db.rows("researcherUnlocks").length, 0);
});

test("webhook: full refund revokes lifetime; a partial refund keeps it", async () => {
  await webhook(lifetimeSession());
  const charge = { id: "ch_1", object: "charge", customer: "cus_A", payment_intent: "pi_A" };
  await webhook(evt("charge.refunded", { ...charge, refunded: false }));
  assert.equal(alice()?.hasPaid, true);
  await webhook(evt("charge.refunded", { ...charge, refunded: true }));
  assert.equal(alice()?.hasPaid, false);
  assert.equal(alice()?.memberStatus, "refunded");
  const ent = await entitlementHandler(makeCtx(db, ALICE));
  assert.equal(ent.entitled, false);
});

test("webhook: annual checkout syncs the live subscription; refund cancels and revokes", async () => {
  subs.set("sub_1", annualSub("sub_1", "active"));
  await webhook(annualSession("sub_1"));
  assert.equal(alice()?.hasPaid, true);
  assert.equal(alice()?.memberPlan, "annual");
  assert.equal(alice()?.stripeSubscriptionId, "sub_1");

  await webhook(evt("charge.refunded", {
    id: "ch_2", object: "charge", customer: "cus_A", payment_intent: "pi_inv", refunded: true,
  }));
  assert.equal(alice()?.hasPaid, false);
  assert.equal(alice()?.memberStatus, "refunded");
  assert.ok(calls.includes("subscriptions.cancel:sub_1"));
  // A later "canceled" subscription event doesn't flip the refunded state.
  subs.set("sub_1", annualSub("sub_1", "canceled"));
  await webhook(evt("customer.subscription.deleted", annualSub("sub_1", "canceled")));
  assert.equal(alice()?.memberStatus, "refunded");
});

test("webhook: a dispute revokes and cancels the subscription", async () => {
  subs.set("sub_2", annualSub("sub_2", "active"));
  await webhook(annualSession("sub_2"));
  charges.set("ch_d", { id: "ch_d", object: "charge", customer: "cus_A", metadata: {} });
  await webhook(evt("charge.dispute.created", { id: "dp_1", object: "dispute", charge: "ch_d" }));
  assert.equal(alice()?.hasPaid, false);
  assert.equal(alice()?.memberStatus, "disputed");
  assert.ok(calls.includes("subscriptions.cancel:sub_2"));
});

test("webhook: lapses revoke annual; past_due keeps grace; unknown prices never grant", async () => {
  subs.set("sub_x", annualSub("sub_x", "active", "price_somethingelse"));
  await webhook(annualSession("sub_x"));
  assert.ok(!alice()?.hasPaid);

  subs.set("sub_3", annualSub("sub_3", "active"));
  await webhook(annualSession("sub_3"));
  subs.set("sub_3", annualSub("sub_3", "past_due"));
  await webhook(evt("customer.subscription.updated", annualSub("sub_3", "past_due")));
  assert.equal(alice()?.hasPaid, true);
  assert.equal(alice()?.memberStatus, "past_due");
  subs.set("sub_3", annualSub("sub_3", "canceled"));
  await webhook(evt("customer.subscription.deleted", annualSub("sub_3", "canceled")));
  assert.equal(alice()?.hasPaid, false);
  assert.equal(alice()?.memberStatus, "canceled");
});

test("webhook: lifetime upgrade stops the annual renewal; old annual events are ignored", async () => {
  subs.set("sub_4", annualSub("sub_4", "active"));
  await webhook(annualSession("sub_4"));
  await webhook(lifetimeSession());
  assert.equal(alice()?.memberPlan, "lifetime");
  assert.ok(calls.includes("subscriptions.update:sub_4"));
  subs.set("sub_4", annualSub("sub_4", "canceled"));
  await webhook(evt("customer.subscription.deleted", annualSub("sub_4", "canceled")));
  assert.equal(alice()?.hasPaid, true);
  assert.equal(alice()?.memberPlan, "lifetime");
});

// ---------------------------------------------------------------- browser can't set paid

test("the browser can't set paid: grants are internal, and no public path writes hasPaid", async () => {
  for (const fn of [
    billingInternal.applyEvent,
    billingInternal.prepareCheckout,
    billingInternal.setStripeCustomer,
    billingInternal.preparePortal,
    billingInternal.eventSeen,
    stripeNode.createCheckout,
    stripeNode.processWebhook,
    stripeNode.createPortal,
  ]) {
    assert.equal((fn as unknown as { isInternal?: boolean }).isInternal, true);
  }
  // There is no confirm route: the checkout return URL can't grant anything.
  const routes = (http as unknown as { getRoutes(): Array<[string, string]> })
    .getRoutes()
    .map(([path, method]) => `${method} ${path}`)
    .sort();
  // Ask Cosmo (/ask/chat) and /health never touch membership.
  assert.deepEqual(routes, [
    "GET /health",
    "OPTIONS /ask/chat",
    "OPTIONS /billing/checkout",
    "OPTIONS /billing/portal",
    "POST /ask/chat",
    "POST /billing/checkout",
    "POST /billing/portal",
    "POST /stripe/webhook",
  ]);

  // Public Phase 2 paths leave membership alone.
  const a = makeCtx(db, ALICE);
  await findOrCreateUser({ db } as never, ALICE); // what users.ensure does
  await shipSave(a, { seed: "abc" });
  await rejectsWith(unlockHandler(a, { author: "A1" }), "NOT_A_MEMBER");

  // A checkout request claiming payment only ever yields a Stripe URL.
  const seen: unknown[] = [];
  const res = await handleCheckout(
    req("/billing/checkout", { plan: "lifetime", hasPaid: true, entitled: true, memberPlan: "lifetime" }),
    httpDeps({
      checkout: async (args) => {
        seen.push(args);
        return runCheckout(args, checkoutDeps());
      },
    }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(seen[0] as object).sort(), ["email", "origin", "plan", "returnPath", "subject"]);
  assert.equal(alice()?.hasPaid, false);
  assert.equal((await entitlementHandler(a)).entitled, false);
});

// ---------------------------------------------------------------- checkout budget

test("checkout budget: per-minute, daily per-client and global cutoff all fail closed", async () => {
  const limits = { perMinute: 3, dailyPerClient: 5, dailyGlobal: 7 };
  const prep = (subject: string, at: number) =>
    prepareCheckoutHandler(ctx(), { subject, plan: "annual" }, limits, at);
  for (let i = 0; i < 3; i++) await prep("exo|a", NOW);
  await rejectsWith(prep("exo|a", NOW), "RATE_LIMITED");
  const counted = db.rows("rateCounters").map((r) => r.count);
  await rejectsWith(prep("exo|a", NOW), "RATE_LIMITED");
  assert.deepEqual(db.rows("rateCounters").map((r) => r.count), counted); // denials aren't counted
  await prep("exo|a", NOW + 60_000);
  await prep("exo|a", NOW + 60_000);
  await rejectsWith(prep("exo|a", NOW + 120_000), "DAILY_LIMIT");
  await prep("exo|b", NOW + 120_000);
  await prep("exo|b", NOW + 120_000);
  await rejectsWith(prep("exo|c", NOW + 120_000), "GLOBAL_CUTOFF");
  // A new UTC day resets the windows.
  await prep("exo|c", NOW + 86_400_000);
});

test("checkout budget: missing, zero or malformed limits fail closed", async () => {
  for (const raw of ["0", "lots", "-5", "1e9"]) {
    const bad = billingConfig({ ...ENV, CHECKOUT_DAILY_GLOBAL: raw }) as BillingConfig;
    assert.equal(bad.limits.dailyGlobal, 0);
    await rejectsWith(
      prepareCheckoutHandler(ctx(), { subject: "exo|a", plan: "annual" }, bad.limits, NOW),
      "GLOBAL_CUTOFF",
    );
  }
  assert.equal(db.rows("rateCounters").length, 0);
});

test("checkout: members can only move up; lifetime members never reach Stripe", async () => {
  await db.insert("users", { exoSubject: ALICE.subject, hasPaid: true, memberPlan: "lifetime" });
  const res = await runCheckout(
    { subject: ALICE.subject, plan: "lifetime", origin: ORIGIN, returnPath: "/" },
    { ...checkoutDeps(), stripe: async () => assert.fail("no Stripe call for a member") },
  );
  assert.deepEqual(res, { alreadyEntitled: true });
  assert.equal(db.rows("rateCounters").length, 0);
});

// ---------------------------------------------------------------- checkout session

function checkoutDeps() {
  return {
    cfg,
    prepare: (a: { subject: string; email?: string; plan: "annual" | "lifetime" }) =>
      prepareCheckoutHandler(ctx(), a, cfg.limits, NOW),
    saveCustomer: (a: { subject: string; customerId: string }) => setStripeCustomerHandler(ctx(), a),
    stripe: async () => fakeStripe,
    now: () => NOW,
  };
}

test("checkout: sessions use the configured price and allowlisted return URLs only", async () => {
  const res = await runCheckout(
    { subject: ALICE.subject, email: "a@x.io", plan: "annual", origin: ORIGIN, returnPath: "/cosmograph/", author: "A7" },
    checkoutDeps(),
  );
  assert.equal(res.url, "https://checkout.stripe.com/c/pay/cs_test_1");
  const p = lastSession!;
  assert.equal(p.mode, "subscription");
  assert.deepEqual(p.line_items, [{ price: ANNUAL, quantity: 1 }]);
  assert.equal(p.success_url, `${ORIGIN}/cosmograph/?checkout=success&author=A7`);
  assert.equal(p.cancel_url, `${ORIGIN}/cosmograph/?checkout=cancelled&author=A7`);
  assert.equal(p.client_reference_id, ALICE.subject);
  assert.deepEqual(p.metadata, { exoSubject: ALICE.subject, kind: "membership", plan: "annual", author: "A7" });
  assert.equal(p.expires_at, NOW / 1000 + 1800);
  assert.equal(p.allow_promotion_codes, false);
  assert.equal(alice()?.stripeCustomerId, "cus_new");
  // A second checkout reuses the customer; the price check is cached.
  await runCheckout({ subject: ALICE.subject, plan: "lifetime", origin: ORIGIN, returnPath: "/" }, checkoutDeps());
  assert.equal(calls.filter((c) => c === "customers.create").length, 1);
  assert.equal(lastSession!.mode, "payment");
  assert.deepEqual(lastSession!.line_items, [{ price: LIFETIME, quantity: 1 }]);
});

test("checkout: a configured price with the wrong terms is refused before any session", async () => {
  prices.set(ANNUAL, { id: ANNUAL, active: true, unit_amount: 0, currency: "usd", recurring: { interval: "year", interval_count: 1 } });
  await rejectsWith(
    runCheckout({ subject: ALICE.subject, plan: "annual", origin: ORIGIN, returnPath: "/" }, checkoutDeps()),
    "BILLING_UNAVAILABLE",
  );
  assert.ok(!calls.includes("sessions.create"));
  await rejectsWith(
    runCheckout({ subject: ALICE.subject, plan: "annual", origin: "https://evil.example", returnPath: "/" }, checkoutDeps()),
    "BILLING_UNAVAILABLE",
  );
});

// ---------------------------------------------------------------- HTTP edge

function req(path: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request(`https://deploy.convex.site${path}`, {
    method: "POST",
    headers: { Origin: ORIGIN, "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function httpDeps(over: Partial<BillingHttpDeps> = {}): BillingHttpDeps {
  return {
    env: ENV,
    identity: async () => ALICE,
    checkout: async () => ({ alreadyEntitled: false, url: "https://checkout.stripe.com/x" }),
    portal: async () => ({ url: "https://billing.stripe.com/x" }),
    webhook: async () => ({ status: 200 }),
    ...over,
  };
}

test("checkout HTTP: flag, Origin allowlist and auth are enforced before any work", async () => {
  let invoked = 0;
  const counting = httpDeps({ checkout: async () => { invoked++; return { alreadyEntitled: false, url: "u" }; } });
  const off = await handleCheckout(req("/billing/checkout", {}), { ...counting, env: { ...ENV, FEATURE_FLAG_OVERRIDES: "" } });
  assert.equal(off.status, 404);
  const noBilling = await handleCheckout(req("/billing/checkout", {}), { ...counting, env: { ...ENV, STRIPE_PRICE_ANNUAL: "" } });
  assert.equal(noBilling.status, 503);
  for (const origin of ["https://evil.example", "https://staging.exo.now.evil.example", "null", `${ORIGIN}/`]) {
    const res = await handleCheckout(req("/billing/checkout", {}, { Origin: origin }), counting);
    assert.equal(res.status, 403, origin);
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), null);
  }
  const noOrigin = new Request("https://deploy.convex.site/billing/checkout", { method: "POST", body: "{}" });
  assert.equal((await handleCheckout(noOrigin, counting)).status, 403);
  const anon = await handleCheckout(req("/billing/checkout", {}), { ...counting, identity: async () => null });
  assert.equal(anon.status, 401);
  assert.equal(invoked, 0);

  const ok = await handleCheckout(req("/billing/checkout", { plan: "annual", returnPath: "/cosmograph/" }), counting);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("Access-Control-Allow-Origin"), ORIGIN);
  assert.equal(invoked, 1);
  assert.equal(handlePreflight(req("/billing/checkout", {}), ENV).status, 204);
  assert.equal(handlePreflight(req("/billing/checkout", {}, { Origin: "https://evil.example" }), ENV).status, 403);
});

test("checkout HTTP: inputs are bounded and return paths allowlisted", async () => {
  let invoked = 0;
  const deps = httpDeps({ checkout: async () => { invoked++; return { alreadyEntitled: false, url: "u" }; } });
  for (const body of [
    { plan: "free" },
    { plan: ["annual"] },
    { returnPath: "//evil.example/" },
    { returnPath: "https://evil.example/" },
    { returnPath: "/a?next=https://evil.example" },
    { returnPath: "/../etc" },
    { returnPath: `/${"a".repeat(300)}` },
    { author: "A1&x=1" },
    { ship: "battleship" },
    "not json",
    "[]",
  ]) {
    const res = await handleCheckout(req("/billing/checkout", body), deps);
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  const big = await handleCheckout(req("/billing/checkout", { returnPath: "/", pad: "x".repeat(4096) }), deps);
  assert.equal(big.status, 413);
  assert.equal(invoked, 0);
});

test("checkout HTTP: budget and billing errors map to fail-closed statuses", async () => {
  const fails = (c: string) => httpDeps({ checkout: async () => { throw new ConvexError({ code: c, message: c }); } });
  assert.equal((await handleCheckout(req("/billing/checkout", {}), fails("RATE_LIMITED"))).status, 429);
  assert.equal((await handleCheckout(req("/billing/checkout", {}), fails("DAILY_LIMIT"))).status, 429);
  assert.equal((await handleCheckout(req("/billing/checkout", {}), fails("GLOBAL_CUTOFF"))).status, 503);
  assert.equal((await handleCheckout(req("/billing/checkout", {}), fails("BILLING_UNAVAILABLE"))).status, 503);
  const boom = httpDeps({ checkout: async () => { throw new Error("stripe exploded"); } });
  const res = await handleCheckout(req("/billing/checkout", {}), boom);
  assert.equal(res.status, 503);
  assert.ok(!(await res.text()).includes("exploded"));
});

test("webhook HTTP: signature header required, body bounded, flag enforced", async () => {
  const deps = httpDeps({ webhook: async () => ({ status: 200 }) });
  const hook = (body: string, headers: Record<string, string> = {}) =>
    new Request("https://deploy.convex.site/stripe/webhook", { method: "POST", headers, body });
  assert.equal((await handleWebhook(hook("{}"), deps)).status, 400);
  assert.equal((await handleWebhook(hook("x".repeat(600 * 1024), { "Stripe-Signature": "t=1,v1=a" }), deps)).status, 413);
  assert.equal((await handleWebhook(hook("{}", { "Stripe-Signature": "t=1,v1=a" }), deps)).status, 200);
});

// ---------------------------------------- BC67 r12: webhook keyed to billing config

test("webhook HTTP: serves on billing config alone, independent of the convex-account flag", async () => {
  let invoked = 0;
  const deps = httpDeps({ webhook: async () => { invoked++; return { status: 200 }; } });
  const hook = () =>
    new Request("https://deploy.convex.site/stripe/webhook", {
      method: "POST",
      headers: { "Stripe-Signature": "t=1,v1=a" },
      body: "{}",
    });
  const flagOff = { ...ENV, FEATURE_FLAG_OVERRIDES: "", RELEASE_CHANNEL: "public" };
  // Flag off, config present (live mode too): the webhook verifies and applies.
  assert.equal((await handleWebhook(hook(), { ...deps, env: flagOff })).status, 200);
  assert.equal((await handleWebhook(hook(), { ...deps, env: { ...flagOff, STRIPE_MODE: "live" } })).status, 200);
  assert.equal(invoked, 2);
  // Config incomplete (no price, no secret names, bad mode): 503 so Stripe retries; never applied.
  for (const env of [
    { ...flagOff, STRIPE_PRICE_ANNUAL: "" },
    { ...flagOff, BWS_STRIPE_WEBHOOK_SECRET_NAME: "" },
    { ...flagOff, STRIPE_MODE: "prod" },
    { ...ENV, STRIPE_PRICE_ANNUAL: "" },
  ]) {
    assert.equal((await handleWebhook(hook(), { ...deps, env })).status, 503);
  }
  assert.equal(invoked, 2);
  // A signature is still required with the flag off.
  const unsigned = new Request("https://deploy.convex.site/stripe/webhook", { method: "POST", body: "{}" });
  assert.equal((await handleWebhook(unsigned, { ...deps, env: flagOff })).status, 400);
  // Member checkout stays gated by the flag.
  assert.equal((await handleCheckout(req("/billing/checkout", {}), { ...deps, env: flagOff })).status, 404);
});

test("webhook: signed events apply below the HTTP edge with the flag off (no flag read)", async () => {
  process.env.FEATURE_FLAG_OVERRIDES = "";
  const event = lifetimeSession();
  assert.equal((await webhook(event)).status, 200);
  assert.equal(alice()?.hasPaid, true);
});

// ---------------------------------------- BC67 r12: test-account checkout allowlist

const BOB = identity("exo|bob", { email: "b@x.io", email_verified: true });

test("allowlist: default empty; parsed, bounded and junk-free", () => {
  assert.deepEqual(checkoutAllowlist({}), []);
  assert.deepEqual(checkoutAllowlist({ CHECKOUT_ALLOWLIST_SUBJECTS: "" }), []);
  assert.deepEqual(
    checkoutAllowlist({ CHECKOUT_ALLOWLIST_SUBJECTS: " exo|alice , ,exo|alice,exo|has space,exo|bob" }),
    ["exo|alice", "exo|bob"],
  );
  const many = Array.from({ length: 50 }, (_, i) => `exo|u${i}`).join(",");
  assert.equal(checkoutAllowlist({ CHECKOUT_ALLOWLIST_SUBJECTS: many }).length, MAX_CHECKOUT_ALLOWLIST);
});

test("allowlist: with the flag off, listed accounts get checkout; everyone else gets a bare 404", async () => {
  let invoked = 0;
  const flagOff = { ...ENV, FEATURE_FLAG_OVERRIDES: "", RELEASE_CHANNEL: "public", CHECKOUT_ALLOWLIST_SUBJECTS: ALICE.subject };
  const deps = httpDeps({ env: flagOff, checkout: async () => { invoked++; return { alreadyEntitled: false, url: "u" }; } });
  const body = { plan: "annual", returnPath: "/" };

  const listed = await handleCheckout(req("/billing/checkout", body), deps);
  assert.equal(listed.status, 200);
  assert.equal(listed.headers.get("Access-Control-Allow-Origin"), ORIGIN);
  assert.equal(invoked, 1);

  const cases: Array<[string, BillingHttpDeps, Request]> = [
    ["unlisted", { ...deps, identity: async () => BOB }, req("/billing/checkout", body)],
    ["signed out", { ...deps, identity: async () => null }, req("/billing/checkout", body)],
    ["bad origin", deps, req("/billing/checkout", body, { Origin: "https://evil.example" })],
    ["no config", { ...deps, env: { ...flagOff, STRIPE_PRICE_ANNUAL: "" } }, req("/billing/checkout", body)],
    ["empty list", { ...deps, env: { ...flagOff, CHECKOUT_ALLOWLIST_SUBJECTS: "" } }, req("/billing/checkout", body)],
  ];
  for (const [name, d, r] of cases) {
    const res = await handleCheckout(r, d);
    assert.equal(res.status, 404, name);
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), null, name);
    assert.deepEqual(await res.json(), { error: "Not found" }, name);
  }
  // Portal follows the same gate.
  assert.equal((await handlePortal(req("/billing/portal", {}), deps)).status, 200);
  assert.equal((await handlePortal(req("/billing/portal", {}), { ...deps, identity: async () => BOB })).status, 404);
  assert.equal(invoked, 1);

  // Preflight: allowlisted origin passes while a list exists; otherwise bare 404.
  assert.equal(handlePreflight(req("/billing/checkout", {}), flagOff).status, 204);
  assert.equal(handlePreflight(req("/billing/checkout", {}, { Origin: "https://evil.example" }), flagOff).status, 404);
  assert.equal(handlePreflight(req("/billing/checkout", {}), { ...flagOff, CHECKOUT_ALLOWLIST_SUBJECTS: "" }).status, 404);

  // With the flag on, the list changes nothing: every signed-in account may check out.
  const on = await handleCheckout(req("/billing/checkout", body), { ...deps, env: { ...ENV, CHECKOUT_ALLOWLIST_SUBJECTS: ALICE.subject }, identity: async () => BOB });
  assert.equal(on.status, 200);
});

// ---------------------------------------- BC67 r12: one $50/yr plan; lifetime parked

test("plan: membership is $50.00/year; lifetime is offered only when a lifetime price is configured", async () => {
  assert.equal(PLAN_AMOUNTS.annual, 5000);
  const annualOnly = { ...ENV, STRIPE_PRICE_LIFETIME: "" };
  const c = billingConfig(annualOnly)!;
  assert.ok(c, "annual-only config is valid");
  assert.equal(c.priceIds.annual, ANNUAL);
  assert.equal(c.priceIds.lifetime, null);

  let invoked = 0;
  const deps = httpDeps({ env: annualOnly, checkout: async () => { invoked++; return { alreadyEntitled: false, url: "u" }; } });
  assert.equal((await handleCheckout(req("/billing/checkout", { plan: "lifetime" }), deps)).status, 400);
  assert.equal(invoked, 0);
  assert.equal((await handleCheckout(req("/billing/checkout", { plan: "annual" }), deps)).status, 200);
  assert.equal((await handleCheckout(req("/billing/checkout", {}), deps)).status, 200);
  assert.equal(invoked, 2);

  // Defense in depth below the HTTP edge too.
  await rejectsWith(
    runCheckout({ subject: ALICE.subject, plan: "lifetime", origin: ORIGIN, returnPath: "/" }, { ...checkoutDeps(), cfg: c }),
    "BILLING_UNAVAILABLE",
  );
  assert.ok(!calls.includes("sessions.create"));

  // The old $9.99 price is refused as misconfigured; the $50 one opens a subscription session.
  prices.set(ANNUAL, { id: ANNUAL, active: true, unit_amount: 999, currency: "usd", recurring: { interval: "year", interval_count: 1 } });
  await rejectsWith(
    runCheckout({ subject: ALICE.subject, plan: "annual", origin: ORIGIN, returnPath: "/" }, { ...checkoutDeps(), cfg: c }),
    "BILLING_UNAVAILABLE",
  );
  clearPriceCache();
  prices.set(ANNUAL, { id: ANNUAL, active: true, unit_amount: 5000, currency: "usd", recurring: { interval: "year", interval_count: 1 } });
  const res = await runCheckout({ subject: ALICE.subject, plan: "annual", origin: ORIGIN, returnPath: "/" }, { ...checkoutDeps(), cfg: c });
  assert.ok(res.url);
  assert.equal(lastSession?.mode, "subscription");
  assert.deepEqual(lastSession?.line_items, [{ price: ANNUAL, quantity: 1 }]);
  assert.match(String(lastSession?.custom_text?.submit?.message), /\$50/);
});

// ---------------------------------------------------------------- secrets

function fakeBws(
  secrets: Array<{ key: string; value: string; projectId?: string }>,
  onCreate?: () => void,
) {
  return async (token: string): Promise<BwsClientLike> => {
    onCreate?.();
    assert.equal(token, ENV.BWS_ACCESS_TOKEN);
    const all: BwsSecret[] = secrets.map((s, i) => ({
      id: `s${i}`,
      key: s.key,
      value: s.value,
      projectId: s.projectId ?? PROJECT_ID,
    }));
    return {
      listSecrets: async (org) => (org === ORG_ID ? all.map(({ id, key }) => ({ id, key })) : []),
      getSecrets: async (ids) => all.filter((s) => ids.includes(s.id)),
    };
  };
}

test("secrets: Stripe keys come from the Bitwarden project by key name, never env", async () => {
  const items = [
    { key: "COSMOGRAPH_STAGING_STRIPE_SECRET_KEY", value: SK },
    { key: "COSMOGRAPH_STAGING_STRIPE_WEBHOOK_SECRET", value: WHSEC },
    // Same key name in another project the token can see: never used.
    { key: "COSMOGRAPH_STAGING_STRIPE_SECRET_KEY", value: ["sk", "test", "otherprojectother"].join("_"), projectId: OTHER_PROJECT_ID },
  ];
  let created = 0;
  const factory = fakeBws(items, () => created++);
  const got = await loadStripeSecrets(cfg, { env: ENV, factory, now: NOW });
  assert.deepEqual(got, { secretKey: SK, webhookSecret: WHSEC });
  await loadStripeSecrets(cfg, { env: ENV, factory, now: NOW + 1000 });
  assert.equal(created, 1); // cached in memory

  clearStripeSecretCache();
  const [a, b] = await Promise.all([
    loadStripeSecrets(cfg, { env: ENV, factory, now: NOW }),
    loadStripeSecrets(cfg, { env: ENV, factory, now: NOW }),
  ]);
  assert.deepEqual(a, b);
  assert.equal(created, 2); // concurrent loads share one Bitwarden read

  clearStripeSecretCache();
  for (const env of [
    { ...ENV, STRIPE_SECRET_KEY: SK },
    { ...ENV, STRIPE_WEBHOOK_SECRET: WHSEC },
    { ...ENV, BWS_ACCESS_TOKEN: "" },
  ]) {
    await rejectsWith(loadStripeSecrets(cfg, { env, factory: fakeBws(items, () => assert.fail("no Bitwarden read")), now: NOW }), "BILLING_UNAVAILABLE");
  }
  const live = items.map((s, i) => (i === 0 ? { ...s, value: ["sk", "live", "fakefakefakefakefake"].join("_") } : s));
  await rejectsWith(loadStripeSecrets(cfg, { env: ENV, factory: fakeBws(live), now: NOW }), "BILLING_UNAVAILABLE");
  const missing = [items[0]!];
  await rejectsWith(loadStripeSecrets(cfg, { env: ENV, factory: fakeBws(missing), now: NOW }), "BILLING_UNAVAILABLE");
  const ambiguous = [...items.slice(0, 2), { key: "COSMOGRAPH_STAGING_STRIPE_WEBHOOK_SECRET", value: OTHER_WHSEC }];
  await rejectsWith(loadStripeSecrets(cfg, { env: ENV, factory: fakeBws(ambiguous), now: NOW }), "BILLING_UNAVAILABLE");
  const sdkError = async (): Promise<BwsClientLike> => {
    throw new Error(`boom ${SK}`);
  };
  await rejectsWith(loadStripeSecrets(cfg, { env: ENV, factory: sdkError, now: NOW }), "BILLING_UNAVAILABLE");
});

test("config: billing stays off without price ids or Bitwarden config", () => {
  assert.equal(billingConfig({ ...ENV, STRIPE_PRICE_ANNUAL: "" }), null);
  assert.equal(billingConfig({ ...ENV, STRIPE_PRICE_LIFETIME: "prod_123" }), null);
  assert.equal(billingConfig({ ...ENV, STRIPE_PRICE_LIFETIME: ANNUAL }), null);
  assert.equal(billingConfig({ ...ENV, BWS_STRIPE_WEBHOOK_SECRET_NAME: "" }), null);
  assert.equal(billingConfig({ ...ENV, BWS_STRIPE_WEBHOOK_SECRET_NAME: "Cosmograph staging: x" }), null);
  assert.equal(billingConfig({ ...ENV, BWS_STRIPE_WEBHOOK_SECRET_NAME: ENV.BWS_STRIPE_SECRET_KEY_NAME }), null);
  assert.equal(billingConfig({ ...ENV, BWS_PROJECT_ID: "" }), null);
  assert.equal(billingConfig({ ...ENV, BWS_ORGANIZATION_ID: "not-a-uuid" }), null);
  assert.equal(billingConfig({ ...ENV, BWS_API_URL: "http://api.bitwarden.com" }), null);
  assert.equal(billingConfig(ENV)!.bws.apiUrl, "https://api.bitwarden.com");
  assert.equal(billingConfig({ ...ENV, BWS_API_URL: "https://api.bitwarden.eu/", BWS_IDENTITY_URL: "https://identity.bitwarden.eu" })!.bws.apiUrl, "https://api.bitwarden.eu");
  assert.equal(billingConfig({ ...ENV, STRIPE_MODE: "prod" }), null);
  const c = billingConfig({ ...ENV, ALLOWED_ORIGINS: "http://localhost:5173,http://evil.example,https://x.example/path" })!;
  assert.deepEqual(c.origins, [ORIGIN, "http://localhost:5173"]);
});
