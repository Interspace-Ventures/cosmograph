/**
 * 1Password reader for the Express API's boot-time secrets (BC35, 2026-12-25:
 * Bitwarden sunset; 1Password is the one secrets home). Same contract as
 * scripts/convex/onepassword.mjs (ported from Exo's
 * src/lib/exo-secure/onepassword.mjs, exo main 5e82b5d6):
 *
 *   OP_SERVICE_ACCOUNT_TOKEN       read-only service account token (ops_...), the one secret on the host
 *   OP_SERVICE_ACCOUNT_TOKEN_FILE  optional: path to a Render Secret File holding it
 *                                  (read only when the caller passes a file reader)
 *   OP_VAULT                       optional vault title or id; unset = the one vault the token sees
 *   OP_ENVIRONMENT                 optional 1Password Environment name or id (BC60). When set, secrets
 *                                  are read from that Environment (secret NAME = the wanted name) and
 *                                  OP_VAULT is ignored; the token needs only Read on the Environment.
 *
 * The item TITLE is the secret name (the same names the Bitwarden project
 * used) and the value is its password field (else an API Credential's
 * credential field, else a lone concealed field). A title held by more than
 * one active item is ambiguous.
 *
 * This is the one copy of the reader: convex/lib/onePassword.ts re-exports it
 * for the Convex billing actions (Convex bundles it from here; it has no file
 * system, so it passes no file reader and names its own integration).
 *
 * Values never leave this module except to the caller; errors carry our own
 * messages, never SDK or server text.
 */

const SERVICE_ACCOUNT_TOKEN = /^ops_[A-Za-z0-9_\-+/=.]{20,}$/;
const VAULT_ID = /^[a-z0-9]{26}$/;

export class OnePasswordLookupError extends Error {}

export type OpField = { id: string; title: string; fieldType: string; value: string };
export type OpItem = { id: string; title: string; fields?: OpField[] };

/** The narrow slice of @1password/sdk this module uses (fakeable in tests). */
export interface OnePasswordClientLike {
  listVaults(): Promise<{ id: string; title: string }[]>;
  listItems(vaultId: string): Promise<{ id: string; title: string }[]>;
  getItems(vaultId: string, ids: string[]): Promise<OpItem[]>;
  /** BC60: every secret in one 1Password Environment (name or id), values revealed. */
  listEnvironmentSecrets?(environment: string): Promise<{ name: string; value: string }[]>;
}

export type OnePasswordClientFactory = (token: string) => Promise<OnePasswordClientLike>;

export type OnePasswordConfig = { token: string; vault: string | null; environment?: string | null };

type Env = Record<string, string | undefined>;

export const isServiceAccountTokenShape = (value: string): boolean =>
  SERVICE_ACCOUNT_TOKEN.test(value.trim());

/**
 * Null when no token is configured; throws OnePasswordLookupError (naming
 * variables, never values) when it is configured but malformed.
 */
export function readOnePasswordConfig(
  env: Env,
  readFile?: (path: string) => string | null,
): OnePasswordConfig | null {
  const tokenFile = readFile ? env["OP_SERVICE_ACCOUNT_TOKEN_FILE"]?.trim() : undefined;
  let token = env["OP_SERVICE_ACCOUNT_TOKEN"]?.trim() ?? "";
  if (tokenFile && readFile) {
    token = readFile(tokenFile)?.trim() ?? "";
    if (!token) throw new OnePasswordLookupError("OP_SERVICE_ACCOUNT_TOKEN_FILE names a missing or empty file");
  }
  if (!token) return null;
  if (!isServiceAccountTokenShape(token)) {
    throw new OnePasswordLookupError("OP_SERVICE_ACCOUNT_TOKEN is not a 1Password service account token");
  }
  const environment = env["OP_ENVIRONMENT"]?.trim() || null;
  // The key is present only when set, so configs without an Environment keep their old shape.
  return { token, vault: env["OP_VAULT"]?.trim() || null, ...(environment ? { environment } : {}) };
}

const SDK_REASONS: [RegExp, string][] = [
  [/service account token|unauthori[sz]ed|unauthenticated|forbidden|\b40[13]\b|invalid (?:auth|credential)/i, "the token was refused"],
  [/rate.?limit|too many requests|\b429\b/i, "rate limited"],
  [/timed? ?out|timeout/i, "timed out"],
  [/network|fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|socket|dns/i, "network error"],
  [/not found|\b404\b|no such vault|vault/i, "vault or item not found"],
  [/wasm|webassembly|core library|sdk-core/i, "the SDK core failed to load"],
];

/** A short, value-free label for an SDK error (allowlisted; never the message text). */
export function sdkReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return SDK_REASONS.find(([pattern]) => pattern.test(message))?.[1] ?? "unrecognised SDK error";
}

/**
 * Loaded lazily so the SDK's WASM core only starts when a token is configured.
 * @1password/sdk reads its .wasm from its own package directory, so build.mjs
 * keeps it external (a real node_modules import).
 */
export const createOnePasswordClientFactory =
  (integrationName: string): OnePasswordClientFactory =>
  async (token) => {
    let mod: { createClient?: (o: unknown) => Promise<unknown>; default?: { createClient?: (o: unknown) => Promise<unknown> } };
    try {
      mod = (await import("@1password/sdk")) as unknown as typeof mod;
    } catch {
      throw new OnePasswordLookupError("the 1Password SDK is unavailable");
    }
    const createClient = mod.createClient ?? mod.default?.createClient;
    if (!createClient) throw new OnePasswordLookupError("the 1Password SDK is unavailable");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let client: any;
    try {
      client = await createClient({ auth: token, integrationName, integrationVersion: "v1" });
    } catch (error) {
      throw new OnePasswordLookupError(`1Password refused the service account token (${sdkReason(error)})`);
    }
    return {
      listVaults: async () =>
        ((await client.vaults.list()) as { id: string; title: string }[]).map((v) => ({ id: v.id, title: v.title })),
      listItems: async (vaultId) =>
        (
          (await client.items.list(vaultId, {
            type: "ByState",
            content: { active: true, archived: false },
          })) as { id: string; title: string }[]
        ).map((i) => ({ id: i.id, title: i.title })),
      getItems: async (vaultId, ids) => {
        const response = (await client.items.getAll(vaultId, ids)) as {
          individualResponses?: { error?: unknown; content?: OpItem }[];
        };
        const items: OpItem[] = [];
        for (const r of response.individualResponses ?? []) {
          if (r.error || !r.content) throw new OnePasswordLookupError("a 1Password item could not be read");
          items.push(r.content);
        }
        return items;
      },
      listEnvironmentSecrets: async (environment) =>
        ((await client.environments.listSecrets(environment, true)) as { name: string; value: string }[]).map((x) => ({
          name: x.name,
          value: x.value,
        })),
    };
  };

export const defaultOnePasswordClientFactory: OnePasswordClientFactory = createOnePasswordClientFactory("Cosmograph");

export function itemSecretValue(item: OpItem): string | null {
  const fields = item.fields ?? [];
  const byId = (id: string) => fields.find((f) => f.id === id);
  const concealed = fields.filter((f) => f.fieldType === "Concealed");
  const chosen = byId("password") ?? byId("credential") ?? (concealed.length === 1 ? concealed[0] : undefined);
  const value = chosen?.value?.trim();
  return value ? value : null;
}

/**
 * Fetch the named items. `values` maps name to value; names held by more than
 * one active item are left out and listed in `ambiguous`; names whose one item
 * holds no usable value (blank, or no password / credential / lone concealed
 * field) are listed in `unusable`; names with no item are simply absent.
 * Throws OnePasswordLookupError when 1Password can't be read.
 */
export async function fetchOnePasswordSecrets(
  config: OnePasswordConfig,
  names: readonly string[],
  factory: OnePasswordClientFactory = defaultOnePasswordClientFactory,
): Promise<{ values: Map<string, string>; ambiguous: string[]; unusable: string[] }> {
  try {
    const client = await factory(config.token);
    if (config.environment) {
      if (!client.listEnvironmentSecrets) throw new OnePasswordLookupError("this 1Password client cannot read Environments");
      let secrets: { name: string; value: string }[];
      try {
        secrets = await client.listEnvironmentSecrets(config.environment);
      } catch (error) {
        throw new OnePasswordLookupError(`the token cannot read the Environment OP_ENVIRONMENT names (${sdkReason(error)})`);
      }
      const wantedNames = new Set(names);
      const counts = new Map<string, number>();
      for (const x of secrets) if (wantedNames.has(x.name)) counts.set(x.name, (counts.get(x.name) ?? 0) + 1);
      const values = new Map<string, string>();
      const ambiguous: string[] = [];
      const unusable: string[] = [];
      for (const [name, n] of counts) if (n > 1) ambiguous.push(name);
      for (const x of secrets) {
        if (!wantedNames.has(x.name) || ambiguous.includes(x.name)) continue;
        const value = x.value?.trim();
        if (value) values.set(x.name, value);
        else if (!unusable.includes(x.name)) unusable.push(x.name);
      }
      return { values, ambiguous, unusable };
    }
    const vaults = await client.listVaults();
    let vault: { id: string; title: string } | undefined;
    if (config.vault) {
      const wanted = config.vault;
      const matches = vaults.filter((v) => v.title === wanted || (VAULT_ID.test(wanted) && v.id === wanted));
      if (matches.length !== 1) {
        throw new OnePasswordLookupError(matches.length ? "more than one vault matches OP_VAULT" : "the token cannot see the vault OP_VAULT names");
      }
      vault = matches[0];
    } else {
      if (vaults.length !== 1) throw new OnePasswordLookupError(`the token sees ${vaults.length} vaults; set OP_VAULT`);
      vault = vaults[0];
    }
    const wanted = new Set(names);
    const idsByTitle = new Map<string, string[]>();
    for (const o of await client.listItems(vault!.id)) {
      if (wanted.has(o.title)) idsByTitle.set(o.title, [...(idsByTitle.get(o.title) ?? []), o.id]);
    }
    const ambiguous: string[] = [];
    const ids: string[] = [];
    for (const [title, found] of idsByTitle) {
      if (found.length > 1) ambiguous.push(title);
      else ids.push(found[0]!);
    }
    const items = ids.length ? await client.getItems(vault!.id, ids) : [];
    const values = new Map<string, string>();
    const unusable: string[] = [];
    for (const item of items) {
      if (!wanted.has(item.title) || ambiguous.includes(item.title)) continue;
      const value = itemSecretValue(item);
      if (value) values.set(item.title, value);
      else if (!unusable.includes(item.title)) unusable.push(item.title);
    }
    return { values, ambiguous, unusable };
  } catch (error) {
    if (error instanceof OnePasswordLookupError) throw error;
    throw new OnePasswordLookupError(`could not load from 1Password (${sdkReason(error)})`);
  }
}
