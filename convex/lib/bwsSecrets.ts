 out;
}

cons"use node";

import { ConvexError } from "convex/values";
import {
  forbiddenSecretEnv,
  type BillingConfig,
  type StripeMode,
} from "./billingConfig";
import {
  OnePasswordLookupError,
  fetchOnePasswordSecrets,
  readOnePasswordConfig,
  type OnePasswordClientFactory,
  type OnePasswordConfig,
} from "./onePassword";

/**
 * Stripe secrets for the Node-runtime billing actions.ecret is empty");
    out.set(name, value);
  }
  return



 *
 * BC35 (2026-12-26): 1Password is the secrets home. When
 * OP_SERVICE_ACCOUNT_TOKEN is set, the secret key and webhook signing secret
 * are read from 1Password (lib/onePassword.ts): the item titles are the same
 * names the Bitwarden project used (BWS_STRIPE_SECRET_KEY_NAME /
 * BWS_STRIPE_WEBHOOK_SECRET_NAME), in OP_VAULT or the one vault the token sees.
 *
 * Bitwarden Secrets Manager (@bitwarden/sdk-wasm, read-only machine token
 * BWS_ACCESS_TOKEN, BWS_ORGANIZATION_ID + BWS_PROJECT_ID) is read ONLY when
 * 1Password is not configured, or its read fails / an item is missing, and
 * only if Bitwarden is fully configured. Secrets with the wrong shape or the
 * wrong mode for STRIPE_MODE fail closed and never fall back.
 *
 * Values live in this module's memory for at most CACHE_TTL_MS and are never
 * written to the database, returned to a client, or logged. Only our own
 * lookup messages are logged (including which source served the secrets),
 * never SDK or server error text.
 *
 * Why the Bitwarden WASM build and not @bitwarden/sdk-napi: Convex runs
 * "use node" actions on linux-arm64, and sdk-napi 1.0.0 ships no linux-arm64
 * binary. convex.json marks both SDKs as external packages because they read
 * their .wasm files from their own package directories at runtime.
 */

export interface BwsSecretIdentifier {
  id: string;
  key: string;
}

export interface BwsSecret {
  id: string;
  key: string;
  value: string;
  projectId: string | null;
}

/** The narrow slice of the Bitwarden SDK this module uses (fakeable in tests). */
export interface BwsClientLike {
  /** Identifiers of every secret the machine account can read in the org. */
  listSecrets(organizationId: string): Promise<BwsSecretIdentifier[]>;
  /** Full secrets (with values) by id. */
  getSecrets(ids: string[]): Promise<BwsSecret[]>;
}

export interface BwsSettings {
  apiUrl: string;
  identityUrl: string;
}

export type BwsClientFactory = (
  token: string,
  settings: BwsSettings,
) => Promise<BwsClientLike>;

export interface StripeSecrets {
  secretKey: string;
  webhookSecret: string;
}

export const CACHE_TTL_MS = 5 * 60_000;

let cache: { key: string; at: number; secrets: StripeSecrets } | null = null;
/** Concurrent actions in one process share a single in-flight read. */
let inflight: { key: string; promise: Promise<StripeSecrets> } | null = null;

export function clearStripeSecretCache(): void {
  cache = null;
  inflight = null;
}

class LookupError extends Error {}

type SdkResponse = { success?: boolean; data?: unknown };

type SdkCtor = new (settings?: string, logLevel?: number) => SdkClient;

/**
 * One SDK client per process. sdk-wasm 0.1.0 installs a global logger when a
 * client is constructed and panics on a second construction in the same
 * process, so the client is created once and reused (re-login per load).
 */
let sdkSingleton: { settings: string; sdk: SdkClient } | null = null;

async function sharedSdk(settings: BwsSettings): Promise<SdkClient> {
  const serialized = JSON.stringify({
    apiUrl: settings.apiUrl,
    identityUrl: settings.identityUrl,
    userAgent: "Cosmograph Convex billing",
    deviceType: "SDK",
  });
  if (sdkSingleton) {
    if (sdkSingleton.settings !== serialized) throw new LookupError("sdk settings changed");
    return sdkSingleton.sdk;
  }
  const mod = (await import("@bitwarden/sdk-wasm")) as unknown as {
    BitwardenClient?: SdkCtor;
    default?: { BitwardenClient?: SdkCtor };
  };
  const Ctor = mod.BitwardenClient ?? mod.default?.BitwardenClient;
  if (!Ctor) throw new LookupError("sdk unavailable");
  if (sdkSingleton) return (sdkSingleton as { sdk: SdkClient }).sdk;
  // LogLevel.Error (4): the SDK logs nothing at the levels we enable.
  sdkSingleton = { settings: serialized, sdk: new Ctor(serialized, 4) };
  return sdkSingleton.sdk;
}

/** Loaded lazily so the WASM core only starts inside the Node action. */
export const defaultBwsClientFactory: BwsClientFactory = async (token, settings) => {
  const sdk = await sharedSdk(settings);
  const run = async (command: unknown): Promise<unknown> => {
    const raw = await sdk.run_command(JSON.stringify(command));
    const parsed = (typeof raw === "string" ? JSON.parse(raw) : raw) as SdkResponse;
    // errorMessage is deliberately dropped: it can carry server text.
    if (!parsed?.success) throw new LookupError("sdk command failed");
    return parsed.data;
  };
  await run({ accessTokenLogin: { accessToken: token } });
  return {
    listSecrets: async (organizationId) => {
      const data = (await run({ secrets: { list: { organizationId } } })) as {
        data?: BwsSecretIdentifier[];
      };
      return data?.data ?? [];
    },
    getSecrets: async (ids) => {
      const data = (await run({ secrets: { getByIds: { ids } } })) as { data?: BwsSecret[] };
      return data?.data ?? [];
    },
  };
};

interface SdkClient {
  run_command(input: string): Promise<unknown>;
}

function unavailable(): ConvexError<{ code: string; message: string }> {
  return new ConvexError({
    code: "BILLING_UNAVAILABLE",
    message: "Checkout is unavailable right now.",
  });
}

/** A Stripe API key whose mode matches the deployment's STRIPE_MODE. */
export function keyMatchesMode(key: string, mode: StripeMode): boolean {
  const pattern =
    mode === "live"
      ? /^(sk|rk)_live_[A-Za-z0-9]{10,}$/
      : /^(sk|rk)_test_[A-Za-z0-9]{10,}$/;
  return pattern.test(key);
}

/**
 * Reads the named secrets from one project. Every name must match exactly one
 * secret in the project with a non-empty value, or the whole read fails.
 */
export async function readProjectSecrets(
  client: BwsClientLike,
  organizationId: string,
  projectId: string,
  names: readonly string[],
): Promise<Map<string, string>> {
  const identifiers = await client.listSecrets(organizationId);
  const ids = identifiers.filter((s) => names.includes(s.key)).map((s) => s.id);
  const secrets = ids.length ? await client.getSecrets(ids) : [];
  const out = new Map<string, string>();
  for (const name of names) {
    const matches = secrets.filter((s) => s.key === name && s.projectId === projectId);
    if (matches.length === 0) throw new LookupError("secret not found");
    if (matches.length > 1) throw new LookupError("secret key is ambiguous");
    const value = matches[0]!.value?.trim() ?? "";
    if (!value) throw new LookupError("secret is empty");
    out.set(name, value);
  }
  return out;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Bitwarden is usable only with a token and real organization/project ids. */
function bitwardenUsable(cfg: BillingConfig, token: string | null): boolean {
  return !!token && UUID.test(cfg.bws.organizationId) && UUID.test(cfg.bws.projectId);
}

export async function loadStripeSecrets(
  cfg: BillingConfig,
  opts: {
    env?: Record<string, string | undefined>;
    factory?: BwsClientFactory;
    opFactory?: OnePasswordClientFactory;
    now?: number;
  } = {},
): Promise<StripeSecrets> {
  const env = opts.env ?? process.env;
  if (forbiddenSecretEnv(env).length > 0) {
    console.error(
      "billing: a Stripe secret is set as deployment env; refusing to run. Remove it (secrets come from 1Password only).",
    );
    throw unavailable();
  }

  let op: OnePasswordConfig | null = null;
  try {
    op = readOnePasswordConfig(env, () => null);
  } catch (err) {
    console.error(
      `billing: ${err instanceof OnePasswordLookupError ? err.message : "1Password settings are invalid"}`,
    );
  }
  const bwsToken = env.BWS_ACCESS_TOKEN?.trim() || null;
  const bwsOk = bitwardenUsable(cfg, bwsToken);
  if (!op && !bwsOk) {
    console.error("billing: no secrets source is configured (set OP_SERVICE_ACCOUNT_TOKEN)");
    throw unavailable();
  }

  const now = opts.now ?? Date.now();
  const { bws } = cfg;
  const key = [
    op ? "op" : "",
    op?.vault ?? "",
    bwsOk ? "bws" : "",
    bws.organizationId,
    bws.projectId,
    bws.secretKeyName,
    bws.webhookSecretName,
    bws.apiUrl,
    cfg.stripeMode,
  ].join("\u0000");
  if (cache && cache.key === key && now - cache.at < CACHE_TTL_MS) {
    return cache.secrets;
  }

  if (inflight && inflight.key === key) return await inflight.promise;
  const promise = readStripeSecrets(
    cfg,
    op,
    bwsOk ? bwsToken : null,
    opts.factory,
    opts.opFactory,
  );
  inflight = { key, promise };
  try {
    const secrets = await promise;
    cache = { key, at: now, secrets };
    return secrets;
  } finally {
    if (inflight?.promise === promise) inflight = null;
  }
}

function checkShape(secrets: StripeSecrets, mode: StripeMode, source: string): void {
  if (
    !keyMatchesMode(secrets.secretKey, mode) ||
    !/^whsec_[A-Za-z0-9]{10,}$/.test(secrets.webhookSecret)
  ) {
    console.error(
      `billing: ${source} Stripe secrets have the wrong shape or the wrong mode for STRIPE_MODE`,
    );
    throw unavailable();
  }
}

async function readStripeSecrets(
  cfg: BillingConfig,
  op: OnePasswordConfig | null,
  bwsToken: string | null,
  factory: BwsClientFactory | undefined,
  opFactory: OnePasswordClientFactory | undefined,
): Promise<StripeSecrets> {
  if (op) {
    let fromOp: StripeSecrets | null = null;
    try {
      fromOp = await readFromOnePassword(cfg, op, opFactory);
    } catch (err) {
      console.error(
        `billing: could not load Stripe secrets from 1Password (${
          err instanceof OnePasswordLookupError || err instanceof LookupError
            ? err.message
            : "sdk error"
        })`,
      );
    }
    if (fromOp) {
      // Wrong shape or mode fails closed here; it never falls back.
      checkShape(fromOp, cfg.stripeMode, "1Password");
      console.log("billing: Stripe secrets loaded from 1Password");
      return fromOp;
    }
    if (!bwsToken) throw unavailable();
    console.warn("billing: falling back to Bitwarden for Stripe secrets");
  }
  if (!bwsToken) throw unavailable();
  const fromBws = await readFromBitwarden(cfg, bwsToken, factory);
  checkShape(fromBws, cfg.stripeMode, "Bitwarden");
  console.log("billing: Stripe secrets loaded from Bitwarden");
  return fromBws;
}

async function readFromOnePassword(
  cfg: BillingConfig,
  op: OnePasswordConfig,
  opFactory: OnePasswordClientFactory | undefined,
): Promise<StripeSecrets> {
  const { secretKeyName, webhookSecretName } = cfg.bws;
  const { values, ambiguous, unusable } = await fetchOnePasswordSecrets(
    op,
    [secretKeyName, webhookSecretName],
    opFactory,
  );
  if (ambiguous.length > 0) throw new LookupError("secret key is ambiguous");
  if (unusable.length > 0) throw new LookupError("secret is empty");
  const secretKey = values.get(secretKeyName);
  const webhookSecret = values.get(webhookSecretName);
  if (!secretKey || !webhookSecret) throw new LookupError("secret not found");
  return { secretKey, webhookSecret };
}

async function readFromBitwarden(
  cfg: BillingConfig,
  token: string,
  factory: BwsClientFactory | undefined,
): Promise<StripeSecrets> {
  const { bws } = cfg;
  try {
    const client = await (factory ?? defaultBwsClientFactory)(token, {
      apiUrl: bws.apiUrl,
      identityUrl: bws.identityUrl,
    });
    const values = await readProjectSecrets(client, bws.organizationId, bws.projectId, [
      bws.secretKeyName,
      bws.webhookSecretName,
    ]);
    return {
      secretKey: values.get(bws.secretKeyName)!,
      webhookSecret: values.get(bws.webhookSecretName)!,
    };
  } catch (err) {
    // Only our own lookup messages are logged; SDK errors are not echoed.
    console.error(
      `billing: could not load Stripe secrets from Bitwarden (${
        err instanceof LookupError ? err.message : "sdk error"
      })`,
    );
    throw unavailable();
  }
}ut =
tU =
