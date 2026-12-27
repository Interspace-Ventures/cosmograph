"use node";

/**
 * 1Password reader for the Convex billing actions (BC35 step 2, 2026-12-26:
 * Cosmograph billing secrets move from Bitwarden to 1Password).
 *
 * The reader itself lives in artifacts/api-server/src/lib/onePassword.ts and is
 * shared, not copied: Convex bundles it from there. This file only adapts it:
 *
 *   OP_SERVICE_ACCOUNT_TOKEN   read-only service account token (ops_...)
 *   OP_VAULT                   optional vault title or id; unset = the one vault the token sees
 *
 * Convex has no file system, so OP_SERVICE_ACCOUNT_TOKEN_FILE is not read here.
 * convex.json marks @1password/sdk as an external package because it reads its
 * .wasm file from its own package directory at runtime.
 */

import {
  createOnePasswordClientFactory,
  fetchOnePasswordSecrets as fetchShared,
  readOnePasswordConfig as readShared,
  type OnePasswordClientFactory,
  type OnePasswordConfig,
} from "../../artifacts/api-server/src/lib/onePassword";

export {
  OnePasswordLookupError,
  isServiceAccountTokenShape,
  itemSecretValue,
  sdkReason,
} from "../../artifacts/api-server/src/lib/onePassword";
export type {
  OnePasswordClientFactory,
  OnePasswordClientLike,
  OnePasswordConfig,
  OpField,
  OpItem,
} from "../../artifacts/api-server/src/lib/onePassword";

type Env = Record<string, string | undefined>;

export const defaultOnePasswordClientFactory: OnePasswordClientFactory =
  createOnePasswordClientFactory("Cosmograph billing");

/** Null when no token is set; throws OnePasswordLookupError when it is malformed. */
export function readOnePasswordConfig(env: Env): OnePasswordConfig | null {
  return readShared(env);
}

export function fetchOnePasswordSecrets(
  config: OnePasswordConfig,
  names: readonly string[],
  factory: OnePasswordClientFactory = defaultOnePasswordClientFactory,
) {
  return fetchShared(config, names, factory);
}
