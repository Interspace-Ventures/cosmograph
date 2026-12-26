/**
 * Server secrets for the Express API, loaded once at boot.
 *
 * 1Password first (BC35, 2026-12-25: Bitwarden sunset; 1Password is the one
 * secrets home). The secret on a hosted deployment (Render) is a read-only
 * 1Password service account token, OP_SERVICE_ACCOUNT_TOKEN, that sees only
 * that service's Cosmograph vault (./onePassword.ts). Each secret is the item
 * whose TITLE is named by non-secret config:
 *
 *   OP_EXO_INTAKE_SECRET_ITEM      1Password item title, e.g. COSMOGRAPH_PROD_EXO_INTAKE_SECRET
 *   OP_SERVICE_ACCOUNT_TOKEN       read-only service account token (ops_...)
 *   OP_SERVICE_ACCOUNT_TOKEN_FILE  optional: path to a Render Secret File holding it
 *   OP_VAULT                       optional vault title or id; unset = the one vault the token sees
 *
 * Bitwarden Secrets Manager (@bitwarden/sdk-wasm, BWS_ACCESS_TOKEN) stays only
 * as a logged cutover fallback (the same rules as the staging Convex pre-deploy):
 *   - a name 1Password lacks is taken from Bitwarden ("FALLBACK used for ...");
 *   - if 1Password cannot be read at all, every secret comes from Bitwarden;
 *   - COSMOGRAPH_BITWARDEN_FALLBACK=off ends the fallback;
 *   - with no 1Password token, Bitwarden is read as before (legacy, logged).
 * Bitwarden config: BWS_ACCESS_TOKEN, BWS_ORGANIZATION_ID, BWS_PROJECT_ID
 * (UUIDs), BWS_API_URL / BWS_IDENTITY_URL (optional; default US cloud), and
 * BWS_EXO_INTAKE_SECRET_NAME, the Bitwarden key name, read ONLY by the
 * Bitwarden path (legacy or fallback), never for the 1Password lookup. With a
 * 1Password token set and OP_EXO_INTAKE_SECRET_ITEM unset, the secret is
 * disabled (key-name-missing) unless the Bitwarden fallback can serve it.
 *
 * A name that matches no secret, or more than one, leaves its feature disabled.
 * A name held by more than one 1Password item, or by one item with no usable
 * value, fails closed and never falls back.
 *
 * Ask Cosmo no longer needs a key here: it runs as a Convex HTTP action on the
 * Convex AI Gateway (convex/lib/aiGateway.ts), where Convex holds the provider
 * credentials.
 *
 * The env fallback (EXO_INTAKE_SECRET) is read only for local development
 * (NODE_ENV !== "production") and only when no token is set. On a hosted build
 * it is ignored, with a warning naming the variable so it gets removed.
 *
 * Fail closed: a secret that cannot be loaded leaves its feature disabled and
 * reported on /api/health (`integrations`, with `source` onepassword |
 * bitwarden | env | none). Secret values are held in this module's memory
 * only, never logged, and never returned by any route; only our own lookup
 * messages are logged, never SDK or server error text.
 */

import { readFileSync } from "node:fs";
import {
  OnePasswordLookupError,
  defaultOnePasswordClientFactory,
  fetchOnePasswordSecrets,
  readOnePasswordConfig,
  type OnePasswordClientFactory,
  type OnePasswordConfig,
} from "./onePassword";

export type SecretId = "exoIntakeSecret";

export type SecretSource = "onepassword" | "bitwarden" | "env" | "none";


export type SecretStatus = {
  ready: boolean;
  source: SecretSource;
  /** "ok" when ready, otherwise why it is disabled. Never a secret value. */
  reason: string;
};

type SecretSpec = {
  id: SecretId;
  /** Non-secret env naming the 1Password item's title (BC35). */
  opItemEnv: string;
  /** Non-secret env naming the Bitwarden secret's key (legacy / fallback path only). */
  nameEnv: string;
  /** Local-dev-only env fallback. */
  devEnv: string;
  valid: (value: string) => boolean;
};

export const SECRET_SPECS: readonly SecretSpec[] = [
  {
    id: "exoIntakeSecret",
    opItemEnv: "OP_EXO_INTAKE_SECRET_ITEM",
    nameEnv: "BWS_EXO_INTAKE_SECRET_NAME",
    devEnv: "EXO_INTAKE_SECRET",
    // Same floor exoIntake.ts has always enforced for the HMAC key.
    valid: (v) => v.length >= 32 && !/\s/.test(v),
  },
];

/**
 * Settings from before Ask Cosmo moved to the Convex AI Gateway. Nothing reads
 * them; a leftover one is named (never echoed) so it gets removed.
 */
export const RETIRED_ENV = [
  "AI_INTEGRATIONS_OPENAI_API_KEY",
  "AI_INTEGRATIONS_OPENAI_BASE_URL",
  "OP_OPENAI_API_KEY_ITEM",
  "BWS_OPENAI_API_KEY_NAME",
] as const;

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
  listSecrets(organizationId: string): Promise<BwsSecretIdentifier[]>;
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

class LookupError extends Error {}

interface SdkClient {
  run_command(input: string): Promise<unknown>;
}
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
    userAgent: "Cosmograph API server",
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

/**
 * Loaded lazily so the WASM core only starts when a token is configured.
 * @bitwarden/sdk-wasm reads its .wasm file from its own package directory, so
 * build.mjs keeps it external (a real node_modules import).
 */
export const defaultBwsClientFactory: BwsClientFactory = async (token, settings) => {
  const sdk = await sharedSdk(settings);
  const run = async (command: unknown): Promise<unknown> => {
    const raw = await sdk.run_command(JSON.stringify(command));
    const parsed = (typeof raw === "string" ? JSON.parse(raw) : raw) as {
      success?: boolean;
      data?: unknown;
    };
    // errorMessage is deliberately dropped: it can carry server text.
    if (!parsed?.success) throw new LookupError("sdk command failed");
    return parsed.data;
  };
  await run({ accessTokenLogin: { accessToken: token } });
  return {
    listSecrets: async (organizationId) =>
      ((await run({ secrets: { list: { organizationId } } })) as { data?: BwsSecretIdentifier[] })
        ?.data ?? [],
    getSecrets: async (ids) =>
      ((await run({ secrets: { getByIds: { ids } } })) as { data?: BwsSecret[] })?.data ?? [],
  };
};

export type LoadLogger = {
  info: (msg: string) => void;
  warn: (msg: string) => void;
  error: (msg: string) => void;
};

type Env = Record<string, string | undefined>;

export const LOAD_TIMEOUT_MS = 15_000;
export const DEFAULT_BWS_API_URL = "https://api.bitwarden.com";
export const DEFAULT_BWS_IDENTITY_URL = "https://identity.bitwarden.com";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,127}$/;

function bwsUrl(raw: string | undefined, fallback: string): string | null {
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

const values = new Map<SecretId, string>();
const statuses = new Map<SecretId, SecretStatus>();

function initial(): SecretStatus {
  return { ready: false, source: "none", reason: "not-loaded" };
}

/** The loaded secret, or null when its feature must stay disabled. */
export function runtimeSecret(id: SecretId): string | null {
  return values.get(id) ?? null;
}

export function secretStatus(id: SecretId): SecretStatus {
  return { ...(statuses.get(id) ?? initial()) };
}

/** Test helper. */
export function resetRuntimeSecrets(): void {
  values.clear();
  statuses.clear();
}

function set(id: SecretId, value: string | null, status: SecretStatus): void {
  if (value === null) values.delete(id);
  else values.set(id, value);
  statuses.set(id, status);
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new LookupError("timed out")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function snapshot(): Record<SecretId, SecretStatus> {
  return Object.fromEntries(
    SECRET_SPECS.map((s) => [s.id, secretStatus(s.id)]),
  ) as Record<SecretId, SecretStatus>;
}

const OFF = new Set(["0", "false", "off", "no", "disabled"]);

/** COSMOGRAPH_BITWARDEN_FALLBACK=off ends the Bitwarden cutover fallback. */
export const bitwardenFallbackOff = (env: Env): boolean =>
  OFF.has((env["COSMOGRAPH_BITWARDEN_FALLBACK"] ?? "").trim().toLowerCase());

const readFileOrNull = (path: string): string | null => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};

/**
 * 1Password pass. Sets the status of every spec it settles (found, ambiguous,
 * wrong shape) and returns the specs it could not settle, plus whether
 * 1Password could be read at all.
 */
async function loadFromOnePassword(
  config: OnePasswordConfig,
  wanted: readonly SecretSpec[],
  env: Env,
  factory: OnePasswordClientFactory,
  log: LoadLogger,
  timeoutMs: number,
): Promise<{ unresolved: SecretSpec[]; readable: boolean }> {
  const names = wanted.map((spec) => env[spec.opItemEnv]!.trim());
  let got: { values: Map<string, string>; ambiguous: string[]; unusable: string[] };
  try {
    got = await withTimeout(fetchOnePasswordSecrets(config, names, factory), timeoutMs);
  } catch (err) {
    const why =
      err instanceof OnePasswordLookupError || err instanceof LookupError
        ? err.message
        : "sdk error";
    // Only our own lookup messages are logged; SDK errors are not echoed.
    log.error(`secrets: could not load from 1Password (${why})`);
    return { unresolved: [...wanted], readable: false };
  }
  const unresolved: SecretSpec[] = [];
  for (const spec of wanted) {
    const name = env[spec.opItemEnv]!.trim();
    if (got.ambiguous.includes(name)) {
      set(spec.id, null, { ready: false, source: "onepassword", reason: "secret-ambiguous" });
      log.error(`secrets: more than one 1Password item is titled by ${spec.opItemEnv}; ${spec.id} disabled`);
      continue;
    }
    if (got.unusable.includes(name)) {
      set(spec.id, null, { ready: false, source: "onepassword", reason: "secret-empty" });
      log.error(`secrets: the 1Password item titled by ${spec.opItemEnv} has no usable value; ${spec.id} disabled`);
      continue;
    }
    const value = got.values.get(name);
    if (value === undefined) {
      unresolved.push(spec);
    } else if (!spec.valid(value)) {
      set(spec.id, null, { ready: false, source: "onepassword", reason: "invalid-shape" });
      log.error(`secrets: 1Password value for ${spec.opItemEnv} has the wrong shape; ${spec.id} disabled`);
    } else {
      set(spec.id, value, { ready: true, source: "onepassword", reason: "ok" });
    }
  }
  return { unresolved, readable: true };
}

/** Bitwarden pass (legacy, or the cutover fallback) for the given specs. */
async function loadFromBitwarden(
  token: string,
  wanted: readonly SecretSpec[],
  env: Env,
  factory: BwsClientFactory,
  log: LoadLogger,
  timeoutMs: number,
  fallback: boolean,
): Promise<void> {
  const organizationId = env["BWS_ORGANIZATION_ID"]?.trim() ?? "";
  const projectId = env["BWS_PROJECT_ID"]?.trim() ?? "";
  const apiUrl = bwsUrl(env["BWS_API_URL"], DEFAULT_BWS_API_URL);
  const identityUrl = bwsUrl(env["BWS_IDENTITY_URL"], DEFAULT_BWS_IDENTITY_URL);
  if (!UUID.test(organizationId) || !UUID.test(projectId) || !apiUrl || !identityUrl) {
    for (const spec of wanted) {
      set(spec.id, null, { ready: false, source: "bitwarden", reason: "bws-config-missing" });
    }
    log.error(
      "secrets: BWS_ORGANIZATION_ID / BWS_PROJECT_ID (UUIDs) or BWS_API_URL / BWS_IDENTITY_URL (https) are missing or malformed; Bitwarden not read",
    );
    return;
  }

  try {
    await withTimeout(
      (async () => {
        const client = await factory(token, { apiUrl, identityUrl });
        const names = wanted.map((spec) => env[spec.nameEnv]!.trim());
        const identifiers = await client.listSecrets(organizationId);
        const ids = identifiers.filter((s) => names.includes(s.key)).map((s) => s.id);
        const secrets = ids.length ? await client.getSecrets(ids) : [];
        for (const spec of wanted) {
          const name = env[spec.nameEnv]!.trim();
          const matches = secrets.filter((s) => s.key === name && s.projectId === projectId);
          const value = matches.length === 1 ? (matches[0]!.value?.trim() ?? "") : "";
          if (matches.length === 0) {
            set(spec.id, null, { ready: false, source: "bitwarden", reason: "secret-not-found" });
            log.error(`secrets: no secret named by ${spec.nameEnv} in the Bitwarden project; ${spec.id} disabled`);
          } else if (matches.length > 1) {
            set(spec.id, null, { ready: false, source: "bitwarden", reason: "secret-ambiguous" });
            log.error(`secrets: more than one secret named by ${spec.nameEnv} in the Bitwarden project; ${spec.id} disabled`);
          } else if (!value) {
            set(spec.id, null, { ready: false, source: "bitwarden", reason: "secret-empty" });
            log.error(`secrets: the Bitwarden secret named by ${spec.nameEnv} is empty; ${spec.id} disabled`);
          } else if (!spec.valid(value)) {
            set(spec.id, null, { ready: false, source: "bitwarden", reason: "invalid-shape" });
            log.error(`secrets: Bitwarden value for ${spec.nameEnv} has the wrong shape; ${spec.id} disabled`);
          } else {
            set(spec.id, value, { ready: true, source: "bitwarden", reason: "ok" });
            if (fallback) {
              log.warn(`secrets: FALLBACK used for ${name} (from Bitwarden; add it to 1Password)`);
            }
          }
        }
      })(),
      timeoutMs,
    );
  } catch (err) {
    const why = err instanceof LookupError ? err.message : "sdk error";
    for (const spec of wanted) {
      if (!statuses.get(spec.id)?.ready) {
        set(spec.id, null, { ready: false, source: "bitwarden", reason: "lookup-failed" });
      }
    }
    // Only our own lookup messages are logged; SDK errors are not echoed.
    log.error(`secrets: could not load from Bitwarden (${why})`);
  }
}

export async function loadRuntimeSecrets(
  opts: {
    env?: Env;
    factory?: BwsClientFactory;
    opFactory?: OnePasswordClientFactory;
    readFile?: (path: string) => string | null;
    log?: LoadLogger;
    timeoutMs?: number;
  } = {},
): Promise<Record<SecretId, SecretStatus>> {
  const env = opts.env ?? process.env;
  const log: LoadLogger = opts.log ?? {
    info: (m) => console.info(m),
    warn: (m) => console.warn(m),
    error: (m) => console.error(m),
  };
  const timeoutMs = opts.timeoutMs ?? LOAD_TIMEOUT_MS;
  const localDev = (env["NODE_ENV"] ?? "").trim() !== "production";
  const bwsToken = env["BWS_ACCESS_TOKEN"]?.trim() ?? "";
  const noFallback = bitwardenFallbackOff(env);

  for (const name of RETIRED_ENV) {
    if ((env[name] ?? "").trim() !== "") {
      log.warn(
        `secrets: ${name} is set but unused (Ask Cosmo runs on the Convex AI Gateway and needs no OpenAI key); remove it`,
      );
    }
  }

  // Hosted builds never read secrets from env. Say so by name, never value.
  if (!localDev) {
    for (const spec of SECRET_SPECS) {
      if ((env[spec.devEnv] ?? "").trim() !== "") {
        log.warn(
          `secrets: ${spec.devEnv} is set in the host env and is ignored outside local dev; remove it (secrets come from 1Password only)`,
        );
      }
    }
  }

  let opConfig: OnePasswordConfig | null = null;
  let opConfigProblem: string | null = null;
  try {
    opConfig = readOnePasswordConfig(env, opts.readFile ?? readFileOrNull);
  } catch (err) {
    opConfigProblem =
      err instanceof OnePasswordLookupError ? err.message : "bad 1Password configuration";
  }
  const opConfigured = opConfig !== null || opConfigProblem !== null;
  const bwsUsable = bwsToken !== "" && !(opConfigured && noFallback);

  if (!opConfigured && !bwsToken) {
    for (const spec of SECRET_SPECS) {
      const devValue = env[spec.devEnv]?.trim() ?? "";
      if (localDev && devValue) {
        if (spec.valid(devValue)) {
          set(spec.id, devValue, { ready: true, source: "env", reason: "ok" });
        } else {
          set(spec.id, null, { ready: false, source: "env", reason: "invalid-shape" });
          log.error(`secrets: ${spec.devEnv} has the wrong shape; ${spec.id} disabled`);
        }
      } else {
        set(spec.id, null, { ready: false, source: "none", reason: "token-missing" });
      }
    }
    if (!localDev) {
      log.error("secrets: OP_SERVICE_ACCOUNT_TOKEN is not set; feedback intake is disabled");
    }
    return snapshot();
  }

  /**
   * Validates the name a spec needs from `key`; sets key-name-missing / key-name-invalid
   * (with `source`) and returns false when it is unusable.
   */
  const nameOk = (spec: SecretSpec, key: string, source: SecretSource): boolean => {
    const name = env[key]?.trim() ?? "";
    if (!name) {
      set(spec.id, null, { ready: false, source, reason: "key-name-missing" });
      log.error(`secrets: ${key} is not set; ${spec.id} disabled`);
      return false;
    }
    if (!SECRET_NAME.test(name)) {
      set(spec.id, null, { ready: false, source, reason: "key-name-invalid" });
      log.error(`secrets: ${key} is not an UPPER_SNAKE key name; ${spec.id} disabled`);
      return false;
    }
    return true;
  };
  const bwsFactory = opts.factory ?? defaultBwsClientFactory;

  if (!opConfigured) {
    // Legacy: no 1Password token, Bitwarden only, by its own key name.
    const wanted = SECRET_SPECS.filter((spec) => nameOk(spec, spec.nameEnv, "bitwarden"));
    if (wanted.length > 0) {
      log.warn("secrets: OP_SERVICE_ACCOUNT_TOKEN is not set; reading Bitwarden (legacy, being retired)");
      await loadFromBitwarden(bwsToken, wanted, env, bwsFactory, log, timeoutMs, false);
    }
  } else {
    // 1Password first, by OP_*_ITEM. The Bitwarden key name is read only by the fallback below.
    const opWanted: SecretSpec[] = [];
    const noItemName: SecretSpec[] = [];
    for (const spec of SECRET_SPECS) {
      const item = env[spec.opItemEnv]?.trim() ?? "";
      if (!item && bwsUsable) {
        noItemName.push(spec);
        log.warn(`secrets: ${spec.opItemEnv} is not set; ${spec.id} can only come from the Bitwarden fallback`);
      } else if (nameOk(spec, spec.opItemEnv, "onepassword")) {
        opWanted.push(spec);
      }
    }
    let unresolved: SecretSpec[] = [...opWanted];
    // A bad 1Password configuration is named even when no item name is set.
    let readable = opConfig !== null;
    if (!opConfig) {
      log.error(`secrets: 1Password unavailable (${opConfigProblem!.replace(/\.$/, "")})`);
    } else if (opWanted.length > 0) {
      ({ unresolved, readable } = await loadFromOnePassword(
        opConfig,
        opWanted,
        env,
        opts.opFactory ?? defaultOnePasswordClientFactory,
        log,
        timeoutMs,
      ));
    }
    if (unresolved.length > 0 && !bwsUsable) {
      for (const spec of unresolved) {
        set(spec.id, null, {
          ready: false,
          source: "onepassword",
          reason: readable ? "secret-not-found" : "lookup-failed",
        });
        if (readable) {
          log.error(`secrets: no 1Password item titled by ${spec.opItemEnv}; ${spec.id} disabled`);
        }
      }
      if (noFallback && bwsToken) log.info("secrets: COSMOGRAPH_BITWARDEN_FALLBACK is off; 1Password only");
    }
    const fallback = bwsUsable
      ? [
          // No item name and no Bitwarden key name either: report the 1Password name as missing.
          ...noItemName.filter((spec) =>
            (env[spec.nameEnv]?.trim() ?? "") === ""
              ? nameOk(spec, spec.opItemEnv, "onepassword")
              : nameOk(spec, spec.nameEnv, "bitwarden"),
          ),
          ...unresolved.filter((spec) => nameOk(spec, spec.nameEnv, "bitwarden")),
        ]
      : [];
    if (fallback.length > 0) {
      if (!readable) log.warn("secrets: FALLBACK used: reading Bitwarden (1Password unavailable)");
      await loadFromBitwarden(bwsToken, fallback, env, bwsFactory, log, timeoutMs, true);
    }
  }

  const ready = SECRET_SPECS.filter((s) => statuses.get(s.id)?.ready).map((s) => s.id);
  log.info(`secrets: loaded ${ready.length}/${SECRET_SPECS.length} (${ready.join(", ") || "none"})`);
  return snapshot();
}
