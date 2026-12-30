// 1Password reader for Cosmograph's Convex pre-deploy (BC35, 2026-12-25: Bitwarden sunset; 1Password
// is the one secrets home). Ported unchanged in behaviour from Exo's src/lib/exo-secure/onepassword.mjs
// (exo main 5e82b5d6, panel-reviewed in exo#1092), with Cosmograph's integration name.
//
// It uses the official `@1password/sdk` with a read-only 1Password SERVICE ACCOUNT token, one per
// environment vault:
//   cosmograph-staging     service account cosmograph-staging-runtime     (read only, one vault)
//   cosmograph-production  service account cosmograph-production-runtime  (read only, one vault)
//
// Configuration (non-secret except the token):
//   OP_SERVICE_ACCOUNT_TOKEN        the one secret on the host: a read-only service account token (ops_...)
//   OP_SERVICE_ACCOUNT_TOKEN_FILE   optional alternative: path to a Render Secret File holding the token
//   OP_VAULT                        optional: vault title or id. Unset: the one vault the token can see.
//   OP_ENVIRONMENT                  optional (BC60): 1Password Environment name or id. When set, secrets are
//                                   read from that Environment (secret NAME = item title above) and OP_VAULT
//                                   is ignored; the token then needs only Read on that Environment.
//
// One item per secret: the item TITLE is the secret name (e.g. CONVEX_DEPLOY_KEY, CONVEX_ENV_<NAME>,
// COSMOGRAPH_PROD_EXO_INTAKE_SECRET), the same names the Bitwarden project used, and the value is its
// password field (an API Credential's credential field, or a lone concealed field, also works). Only
// active items count; a title held by more than one active item is refused as ambiguous.
//
// Values are returned to the caller only. Nothing here logs a value, and errors carry our own messages:
// SDK and server error text is dropped because it can echo request data.

export const OP_TIMEOUT_MS = 20_000

/** Service account tokens are `ops_` followed by base64url-ish data. */
const SERVICE_ACCOUNT_TOKEN = /^ops_[A-Za-z0-9_\-+/=.]{20,}$/
const VAULT_ID = /^[a-z0-9]{26}$/

export class OnePasswordError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message)
    this.name = 'OnePasswordError'
  }
}

/** True when the value has the shape of a 1Password service account token (never logs it). */
export const isServiceAccountTokenShape = (/** @type {string} */ value) =>
  SERVICE_ACCOUNT_TOKEN.test(value.trim())

/**
 * Read the 1Password configuration from env. Returns null when no token is configured at all;
 * throws OnePasswordError (naming variables, never values) when it is configured but malformed.
 * @param {Record<string, string | undefined>} env
 * @param {(path: string) => string | null} [readFile]
 */
export function readOnePasswordConfig(env, readFile) {
  const tokenFile = env.OP_SERVICE_ACCOUNT_TOKEN_FILE?.trim()
  let token = env.OP_SERVICE_ACCOUNT_TOKEN?.trim() ?? ''
  if (tokenFile) {
    token = (readFile ? readFile(tokenFile) : null)?.trim() ?? ''
    if (!token)
      throw new OnePasswordError(
        // The path is not echoed: a token pasted into OP_SERVICE_ACCOUNT_TOKEN_FILE by mistake would print.
        'Cosmograph secrets: OP_SERVICE_ACCOUNT_TOKEN_FILE is set but the file it names is missing or empty.',
      )
  }
  if (!token) return null
  if (!isServiceAccountTokenShape(token))
    throw new OnePasswordError(
      'Cosmograph secrets: OP_SERVICE_ACCOUNT_TOKEN is not a 1Password service account token.',
    )
  const vault = env.OP_VAULT?.trim() || null
  const environment = env.OP_ENVIRONMENT?.trim() || null
  // The key is present only when set, so configs without an Environment keep their old shape.
  return environment ? { token, vault, environment } : { token, vault }
}

/** Allowlisted causes, matched on the SDK message. Only the label leaves; never the message text. */
const SDK_REASONS = /** @type {const} */ ([
  [/service account token|unauthori[sz]ed|unauthenticated|forbidden|\b40[13]\b|invalid (?:auth|credential)/i, 'the token was refused'],
  [/rate.?limit|too many requests|\b429\b/i, 'rate limited'],
  [/timed? ?out|timeout/i, 'timed out'],
  [/network|fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|socket|dns/i, 'network error'],
  [/not found|\b404\b|no such vault|vault/i, 'vault or item not found'],
  [/wasm|webassembly|core library|sdk-core/i, 'the SDK core failed to load'],
])

/**
 * A short, value-free reason from an SDK error, so a failed sign-in can be diagnosed from the boot
 * log (BC8 staging: "refused" alone did not say whether the token, the network or the SDK failed).
 * Only an allowlisted label and the error's class name (letters only) are returned; the SDK's
 * message text never is, so nothing from a secret or token can reach a log (Trust review 2026-12-17).
 * @param {unknown} error
 */
export function sdkReason(error) {
  const message = error instanceof Error ? error.message : String(error ?? '')
  const rawName = error instanceof Error ? error.name : ''
  const name = /^[A-Za-z]{1,40}$/.test(rawName) ? rawName : 'Error'
  const label = SDK_REASONS.find(([pattern]) => pattern.test(message))?.[1] ?? 'unrecognised SDK error'
  return `${name}: ${label}`
}

/**
 * The real SDK client, reduced to the three reads the pre-deploy needs. Tests inject a fake with the
 * same shape. The SDK client is created per call (boot and pre-deploy each read once).
 * @param {{ token: string }} config
 */
export async function defaultOnePasswordClient(config) {
  /** @type {any} */
  const mod = await import('@1password/sdk')
  const createClient = mod.createClient ?? mod.default?.createClient
  if (!createClient) throw new OnePasswordError('Cosmograph secrets: the 1Password SDK is unavailable.')
  let client
  try {
    client = await createClient({
      auth: config.token,
      integrationName: 'Cosmograph',
      integrationVersion: 'v1',
    })
  } catch (error) {
    throw new OnePasswordError(
      `Cosmograph secrets: 1Password refused the service account token (${sdkReason(error)}).`,
    )
  }
  return {
    /** @returns {Promise<{ id: string, title: string }[]>} */
    listVaults: async () =>
      (await client.vaults.list()).map((/** @type {any} */ v) => ({ id: v.id, title: v.title })),
    /** @param {string} vaultId @returns {Promise<{ id: string, title: string }[]>} */
    listItems: async (vaultId) =>
      (
        await client.items.list(vaultId, {
          type: 'ByState',
          content: { active: true, archived: false },
        })
      ).map((/** @type {any} */ i) => ({ id: i.id, title: i.title })),
    /**
     * @param {string} vaultId @param {string[]} ids
     * @returns {Promise<{ id: string, title: string, category?: string, fields: { id: string, title: string, fieldType: string, value: string }[] }[]>}
     */
    getItems: async (vaultId, ids) => {
      const response = await client.items.getAll(vaultId, ids)
      const items = []
      for (const r of response.individualResponses ?? []) {
        if (r.error || !r.content) throw new OnePasswordError('Cosmograph secrets: a 1Password item could not be read.')
        items.push(r.content)
      }
      return items
    },
    /** BC60: every secret in one Environment (name or id), values revealed. @param {string} environment */
    listEnvironmentSecrets: async (environment) =>
      (await client.environments.listSecrets(environment, true)).map((/** @type {any} */ x) => ({
        name: x.name,
        value: x.value,
      })),
  }
}

/**
 * The secret value of one item: its password field, else an API Credential's credential field,
 * else its only concealed field. Null when none of these is present.
 * @param {{ fields?: { id: string, title: string, fieldType: string, value: string }[] }} item
 */
export function itemSecretValue(item) {
  const fields = item.fields ?? []
  const byId = (/** @type {string} */ id) => fields.find((f) => f.id === id)
  const chosen =
    byId('password') ??
    byId('credential') ??
    (() => {
      const concealed = fields.filter((f) => f.fieldType === 'Concealed')
      return concealed.length === 1 ? concealed[0] : undefined
    })()
  const value = chosen?.value?.trim()
  return value ? value : null
}

/**
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @returns {Promise<T>}
 */
function withTimeout(promise, ms) {
  /** @type {NodeJS.Timeout | undefined} */
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new OnePasswordError('Cosmograph secrets: 1Password timed out.')), ms)
  })
  return /** @type {Promise<T>} */ (
    Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
  )
}

/**
 * Fetch secrets by item title. `names` is a list of titles, a predicate on the title, or null for
 * every active item in the vault. Only matching items are fetched.
 *
 * Resolves to `{ values, ambiguous, unusable, vaultId }`: `values` maps secret name to value; names
 * that match more than one active item are left out and listed in `ambiguous`; names whose one item
 * holds no usable value are listed in `unusable`; names that match none are simply absent. Throws
 * OnePasswordError (our message only) when 1Password cannot be read.
 *
 * @param {NonNullable<ReturnType<typeof readOnePasswordConfig>>} config
 * @param {readonly string[] | ((title: string) => boolean) | null} names
 * @param {{ createClient?: typeof defaultOnePasswordClient, timeoutMs?: number }} [options]
 */
export async function fetchOnePasswordSecrets(config, names, options = {}) {
  const work = async () => {
    let client
    try {
      client = await (options.createClient ?? defaultOnePasswordClient)(config)
    } catch (error) {
      if (error instanceof OnePasswordError) throw error
      throw new OnePasswordError('Cosmograph secrets: could not sign in to 1Password.')
    }
    if (config.environment) {
      if (typeof client.listEnvironmentSecrets !== 'function')
        throw new OnePasswordError('Cosmograph secrets: this 1Password client cannot read Environments.')
      let secrets
      try {
        secrets = await client.listEnvironmentSecrets(config.environment)
      } catch (error) {
        throw new OnePasswordError(
          `Cosmograph secrets: the service account cannot read the 1Password Environment OP_ENVIRONMENT names (${sdkReason(error)}).`,
        )
      }
      const titles = Array.isArray(names) ? new Set(names) : null
      /** @type {(title: string) => boolean} */
      const want =
        typeof names === 'function' ? names : titles ? (title) => titles.has(title) : () => true
      /** @type {Map<string, number>} */
      const counts = new Map()
      for (const x of secrets) if (want(x.name)) counts.set(x.name, (counts.get(x.name) ?? 0) + 1)
      /** @type {string[]} */
      const ambiguous = [...counts].filter(([, n]) => n > 1).map(([name]) => name)
      /** @type {Map<string, string>} */
      const values = new Map()
      /** @type {string[]} */
      const unusable = []
      for (const x of secrets) {
        if (!want(x.name) || ambiguous.includes(x.name)) continue
        const value = x.value?.trim()
        if (value) values.set(x.name, value)
        else if (!unusable.includes(x.name)) unusable.push(x.name)
      }
      return { values, ambiguous, unusable, vaultId: null, environment: config.environment }
    }
    const vaults = await client.listVaults()
    let vault
    if (config.vault) {
      const wanted = config.vault
      const matches = vaults.filter(
        (v) => v.title === wanted || (VAULT_ID.test(wanted) && v.id === wanted),
      )
      if (matches.length !== 1)
        throw new OnePasswordError(
          matches.length
            ? 'Cosmograph secrets: more than one 1Password vault matches OP_VAULT.'
            : 'Cosmograph secrets: the service account cannot see the 1Password vault OP_VAULT names.',
        )
      vault = matches[0]
    } else {
      if (vaults.length !== 1)
        throw new OnePasswordError(
          `Cosmograph secrets: the service account sees ${vaults.length} vaults; set OP_VAULT to pick one.`,
        )
      vault = vaults[0]
    }
    const titles = Array.isArray(names) ? new Set(names) : null
    /** @type {(title: string) => boolean} */
    const want =
      typeof names === 'function' ? names : titles ? (title) => titles.has(title) : () => true
    const overviews = (await client.listItems(vault.id)).filter((i) => want(i.title))
    /** @type {Map<string, string[]>} */
    const idsByTitle = new Map()
    for (const o of overviews) idsByTitle.set(o.title, [...(idsByTitle.get(o.title) ?? []), o.id])
    /** @type {string[]} */
    const ambiguous = []
    /** @type {string[]} */
    const ids = []
    for (const [title, found] of idsByTitle) {
      if (found.length > 1) ambiguous.push(title)
      else ids.push(found[0])
    }
    const items = ids.length ? await client.getItems(vault.id, ids) : []
    /** @type {Map<string, string>} */
    const values = new Map()
    /** @type {string[]} */
    const unusable = []
    for (const item of items) {
      if (!want(item.title)) continue
      if (ambiguous.includes(item.title)) continue
      const value = itemSecretValue(item)
      if (value) values.set(item.title, value)
      else if (!unusable.includes(item.title)) unusable.push(item.title)
    }
    return { values, ambiguous, unusable, vaultId: vault.id }
  }
  try {
    return await withTimeout(work(), options.timeoutMs ?? OP_TIMEOUT_MS)
  } catch (error) {
    if (error instanceof OnePasswordError) throw error
    throw new OnePasswordError(
      `Cosmograph secrets: could not load from 1Password (${sdkReason(error)}).`,
    )
  }
}
