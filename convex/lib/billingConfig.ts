import { ConvexError } from "convex/values";

/**
 * Non-secret billing configuration (migration Phase 3). Membership is one
 * plan: $50.00/year, auto-renewing, the same every year (Samir 4043266b,
 * 2027-01-01). The $9.99/yr and $29.99 lifetime tiers are parked: lifetime
 * checkout is offered only while STRIPE_PRICE_LIFETIME is set (unset in
 * production); lifetime entitlements already granted keep working.
 *
 * Everything read here is plain, non-secret env on the Convex deployment, set
 * by Exo delivery. Stripe secrets are deliberately NOT here: the Node action
 * reads the Stripe secret key and the webhook signing secret from Cosmograph's
 * 1Password (BC35; OP_SERVICE_ACCOUNT_TOKEN + optional OP_VAULT, item titles =
 * the secret names below), Bitwarden only as fallback (lib/bwsSecrets.ts), in memory
 * only. The only secret on the deployment is the read-only 1Password service
 * account token OP_SERVICE_ACCOUNT_TOKEN (BWS_ACCESS_TOKEN while the Bitwarden
 * fallback remains).
 *
 *   STRIPE_PRICE_ANNUAL    pre-existing $50.00/year Price id (required)
 *   STRIPE_PRICE_LIFETIME  optional; unset = no lifetime checkout
 *     (prices are created once, outside the app; the app never creates or edits them)
 *   CHECKOUT_ALLOWLIST_SUBJECTS  optional comma list of Exo subjects that may
 *     use checkout and the portal while the convex-account flag is off (test
 *     accounts for a live smoke). Default empty = nobody.
 *   STRIPE_MODE            "test" (default) or "live"; the vault key must match
 *   BWS_ORGANIZATION_ID    Bitwarden organization id (UUID, not secret)
 *   BWS_PROJECT_ID         Secrets Manager project id (UUID, not secret)
 *   BWS_STRIPE_SECRET_KEY_NAME      secret key name, e.g. COSMOGRAPH_PROD_STRIPE_SECRET_KEY
 *   BWS_STRIPE_WEBHOOK_SECRET_NAME  e.g. COSMOGRAPH_PROD_STRIPE_WEBHOOK_SECRET
 *   BWS_API_URL / BWS_IDENTITY_URL  optional; default Bitwarden US cloud
 *   PUBLIC_APP_ORIGINS / ALLOWED_ORIGINS  Origin + return-URL allowlist
 *   CHECKOUT_PER_MINUTE / CHECKOUT_DAILY_PER_CLIENT / CHECKOUT_DAILY_GLOBAL
 *   STRIPE_AUTOMATIC_TAX   "true" to enable Stripe Tax on checkout
 */

export type MemberPlan = "annual" | "lifetime";
export const MEMBER_PLANS: readonly MemberPlan[] = ["annual", "lifetime"];

/** Expected price terms in USD cents. A configured price that differs is refused. */
export const PLAN_AMOUNTS: Record<MemberPlan, number> = {
  annual: 5000,
  lifetime: 2999,
};

export const RENEWAL_NOTICE =
  "Renews automatically every year at $50 until you cancel. Cancel anytime from your account. We'll email you before each renewal.";
export const LIFETIME_NOTICE =
  "One payment. Membership for as long as Cosmograph exists.";

/** Checkout sessions expire quickly so a leaked or stale link can't be reused. */
export const CHECKOUT_SESSION_TTL_SECONDS = 30 * 60;

/** Used only when PUBLIC_APP_ORIGINS is unset (same defaults as #12). */
export const DEFAULT_ORIGINS = [
  "https://cosmograph.space",
  "https://app.cosmograph.space",
  "https://staging.exo.now",
];

export interface CheckoutLimits {
  perMinute: number;
  dailyPerClient: number;
  dailyGlobal: number;
}

/** #12 used 20/day per user and 5000/day globally; per-minute is new. */
export const DEFAULT_LIMITS: CheckoutLimits = {
  perMinute: 3,
  dailyPerClient: 20,
  dailyGlobal: 5000,
};

export type StripeMode = "test" | "live";

export interface BwsConfig {
  organizationId: string;
  projectId: string;
  secretKeyName: string;
  webhookSecretName: string;
  apiUrl: string;
  identityUrl: string;
}

export const DEFAULT_BWS_API_URL = "https://api.bitwarden.com";
export const DEFAULT_BWS_IDENTITY_URL = "https://identity.bitwarden.com";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Secrets Manager key names as Cosmograph uses them (upper snake case). */
const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,127}$/;

/** https only, no path beyond "/", no credentials; null when malformed. */
export function bwsUrl(raw: string | undefined, fallback: string): string | null {
  const value = raw?.trim();
  if (!value) return fallback;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
      return null;
    }
    return url.toString().replace(/\/$/, "");
  } catch {
    return null;
  }
}

/**
 * Secret names only, for 1Password deployments (BC35): the 1Password item
 * titles are the same names the Bitwarden project used. The Bitwarden ids are
 * left blank, so the Bitwarden fallback stays off unless BWS_ORGANIZATION_ID
 * and BWS_PROJECT_ID are set too.
 */
export function secretNamesOnlyConfig(
  env: Env,
  names: { secretKeyEnv: string; webhookSecretEnv: string },
): BwsConfig | null {
  const secretKeyName = env[names.secretKeyEnv]?.trim() ?? "";
  const webhookSecretName = env[names.webhookSecretEnv]?.trim() ?? "";
  if (!SECRET_NAME.test(secretKeyName) || !SECRET_NAME.test(webhookSecretName)) return null;
  if (secretKeyName === webhookSecretName) return null;
  return {
    organizationId: "",
    projectId: "",
    secretKeyName,
    webhookSecretName,
    apiUrl: DEFAULT_BWS_API_URL,
    identityUrl: DEFAULT_BWS_IDENTITY_URL,
  };
}

/** Where the Stripe secrets live in Bitwarden, or null when unconfigured. */
export function bwsConfigFromEnv(
  env: Env,
  names: { secretKeyEnv: string; webhookSecretEnv: string },
): BwsConfig | null {
  const organizationId = env.BWS_ORGANIZATION_ID?.trim() ?? "";
  const projectId = env.BWS_PROJECT_ID?.trim() ?? "";
  const secretKeyName = env[names.secretKeyEnv]?.trim() ?? "";
  const webhookSecretName = env[names.webhookSecretEnv]?.trim() ?? "";
  if (!UUID.test(organizationId) || !UUID.test(projectId)) return null;
  if (!SECRET_NAME.test(secretKeyName) || !SECRET_NAME.test(webhookSecretName)) return null;
  if (secretKeyName === webhookSecretName) return null;
  const apiUrl = bwsUrl(env.BWS_API_URL, DEFAULT_BWS_API_URL);
  const identityUrl = bwsUrl(env.BWS_IDENTITY_URL, DEFAULT_BWS_IDENTITY_URL);
  if (!apiUrl || !identityUrl) return null;
  return { organizationId, projectId, secretKeyName, webhookSecretName, apiUrl, identityUrl };
}

export interface BillingConfig {
  /** lifetime is null when no lifetime price is configured (not offered). */
  priceIds: { annual: string; lifetime: string | null };
  origins: string[];
  limits: CheckoutLimits;
  bws: BwsConfig;
  stripeMode: StripeMode;
  automaticTax: boolean;
}

type Env = Record<string, string | undefined>;

/**
 * Stripe secrets must never be deployment env. If one shows up anyway, billing
 * refuses to run until it is removed (fail closed, and loud in the logs).
 */
export const FORBIDDEN_SECRET_ENV = [
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "STRIPE_API_KEY",
  "STRIPE_RESTRICTED_KEY",
] as const;

export function forbiddenSecretEnv(env: Env = process.env): string[] {
  return FORBIDDEN_SECRET_ENV.filter((name) => (env[name] ?? "").trim() !== "");
}

/** Unset uses the default; anything malformed becomes 0, which fails closed. */
export function limitFromEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const trimmed = raw.trim();
  return /^\d{1,9}$/.test(trimmed) ? Number(trimmed) : 0;
}

/** Comma list of bare origins: https anywhere, http only for localhost. */
export function parseOrigins(list: string | undefined): string[] {
  const out: string[] = [];
  for (const raw of (list ?? "").split(",")) {
    const value = raw.trim().replace(/\/$/, "");
    if (!value) continue;
    try {
      const url = new URL(value);
      const okScheme =
        url.protocol === "https:" ||
        (url.protocol === "http:" && url.hostname === "localhost");
      if (
        okScheme &&
        url.pathname === "/" &&
        !url.search &&
        !url.hash &&
        !url.username &&
        !url.password
      ) {
        out.push(url.origin);
      }
    } catch {
      // ignore malformed entries
    }
  }
  return [...new Set(out)];
}

/**
 * The browser origins allowed to call Cosmograph's HTTP actions (billing and
 * Ask Cosmo): PUBLIC_APP_ORIGINS (or DEFAULT_ORIGINS when unset) plus
 * ALLOWED_ORIGINS, e.g. a local dev port.
 */
export function appOrigins(env: Env = process.env): string[] {
  const configured = parseOrigins(env.PUBLIC_APP_ORIGINS);
  return [
    ...new Set([
      ...(configured.length ? configured : DEFAULT_ORIGINS),
      ...parseOrigins(env.ALLOWED_ORIGINS),
    ]),
  ];
}

const PRICE_ID = /^price_[A-Za-z0-9]{6,64}$/;

/**
 * The deployment's billing config, or null when anything required is missing
 * or malformed. Null means billing is off: every billing endpoint answers 503.
 */
export function billingConfig(env: Env = process.env): BillingConfig | null {
  const annual = env.STRIPE_PRICE_ANNUAL?.trim() ?? "";
  const lifetimeRaw = env.STRIPE_PRICE_LIFETIME?.trim() ?? "";
  if (!PRICE_ID.test(annual)) return null;
  // Optional, but a set value must be a distinct, well-formed Price id.
  if (lifetimeRaw && (!PRICE_ID.test(lifetimeRaw) || lifetimeRaw === annual)) return null;
  const lifetime = lifetimeRaw || null;
  const secretNames = {
    secretKeyEnv: "BWS_STRIPE_SECRET_KEY_NAME",
    webhookSecretEnv: "BWS_STRIPE_WEBHOOK_SECRET_NAME",
  };
  const onePasswordSet = (env.OP_SERVICE_ACCOUNT_TOKEN?.trim() ?? "") !== "";
  const bws =
    bwsConfigFromEnv(env, secretNames) ??
    (onePasswordSet ? secretNamesOnlyConfig(env, secretNames) : null);
  if (!bws) return null;
  const mode = env.STRIPE_MODE?.trim() || "test";
  if (mode !== "test" && mode !== "live") return null;
  const origins = appOrigins(env);
  return {
    priceIds: { annual, lifetime },
    origins,
    limits: {
      perMinute: limitFromEnv(env.CHECKOUT_PER_MINUTE, DEFAULT_LIMITS.perMinute),
      dailyPerClient: limitFromEnv(
        env.CHECKOUT_DAILY_PER_CLIENT,
        DEFAULT_LIMITS.dailyPerClient,
      ),
      dailyGlobal: limitFromEnv(
        env.CHECKOUT_DAILY_GLOBAL,
        DEFAULT_LIMITS.dailyGlobal,
      ),
    },
    bws,
    stripeMode: mode,
    automaticTax: env.STRIPE_AUTOMATIC_TAX === "true",
  };
}

/** Exo subjects look like "exo|<id>"; anything with spaces or controls is dropped. */
const SUBJECT = /^[A-Za-z0-9|:._@+-]{1,200}$/;
export const MAX_CHECKOUT_ALLOWLIST = 20;

/**
 * Accounts that may use checkout and the portal while the convex-account
 * flag is off (friends-and-family / live smoke). Default: empty, nobody.
 */
export function checkoutAllowlist(env: Env = process.env): string[] {
  const out: string[] = [];
  for (const raw of (env.CHECKOUT_ALLOWLIST_SUBJECTS ?? "").split(",")) {
    const value = raw.trim();
    if (value && SUBJECT.test(value) && !out.includes(value)) out.push(value);
    if (out.length >= MAX_CHECKOUT_ALLOWLIST) break;
  }
  return out;
}

/** Exact-origin match against the allowlist (no path, credentials or junk). */
export function isAllowedOrigin(
  origin: string | null | undefined,
  origins: readonly string[],
): origin is string {
  if (!origin || origin.length > 200) return false;
  try {
    const url = new URL(origin);
    return url.origin === origin && origins.includes(url.origin);
  } catch {
    return false;
  }
}

export const MAX_RETURN_PATH = 256;
const RETURN_PATH = /^\/(?!\/)[A-Za-z0-9\-._~/]*$/;

/**
 * The in-app path Stripe sends the visitor back to. Only a plain absolute
 * path is accepted (no scheme, host, `//`, `..`, query or fragment); the
 * origin is always the allowlisted request Origin. Returns null if invalid.
 */
export function safeReturnPath(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return "/";
  if (typeof raw !== "string" || raw.length > MAX_RETURN_PATH) return null;
  if (!RETURN_PATH.test(raw) || raw.includes("..")) return null;
  return raw;
}

/** Stripe return URLs, built only from an allowlisted origin + safe path. */
export function checkoutReturnUrls(
  origin: string,
  path: string,
  author?: string,
): { success: string; cancel: string } {
  const extra = author ? `&author=${author}` : "";
  return {
    success: `${origin}${path}?checkout=success${extra}`,
    cancel: `${origin}${path}?checkout=cancelled${extra}`,
  };
}

export function billingError(
  code:
    | "BILLING_UNAVAILABLE"
    | "RATE_LIMITED"
    | "DAILY_LIMIT"
    | "GLOBAL_CUTOFF"
    | "NOT_A_MEMBER",
  message?: string,
): ConvexError<{ code: string; message: string }> {
  const defaults: Record<string, string> = {
    BILLING_UNAVAILABLE: "Checkout is unavailable right now.",
    RATE_LIMITED: "Too many checkout attempts. Please wait a minute.",
    DAILY_LIMIT: "Too many checkout attempts today. Please try again tomorrow.",
    GLOBAL_CUTOFF: "Checkout is paused right now. Please try again later.",
    NOT_A_MEMBER: "An active membership is required.",
  };
  return new ConvexError({ code, message: message ?? defaults[code]! });
}
