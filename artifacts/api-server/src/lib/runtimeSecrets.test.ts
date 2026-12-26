import assert from "node:assert/strict";
import test from "node:test";
import {
  loadRuntimeSecrets,
  resetRuntimeSecrets,
  runtimeSecret,
  secretStatus,
  SECRET_SPECS,
  type BwsClientFactory,
  type BwsClientLike,
  type BwsSecret,
} from "./runtimeSecrets";
import type { OnePasswordClientFactory, OnePasswordClientLike, OpItem } from "./onePassword";

const OPENAI = "sk-proj-test0000000000000000000000000000";
const INTAKE = "intake-hmac-test-0123456789abcdefghijklmnopqrstuvwxyz";
const INTAKE_OTHER = "intake-hmac-other-project-0123456789abcdefghijklmn";

const ORG = "11111111-1111-4111-8111-111111111111";
const PROJECT = "22222222-2222-4222-8222-222222222222";
const OTHER_PROJECT = "33333333-3333-4333-8333-333333333333";

const HOSTED = {
  NODE_ENV: "production",
  BWS_ACCESS_TOKEN: "0.test-machine-account-token",
  BWS_ORGANIZATION_ID: ORG,
  BWS_PROJECT_ID: PROJECT,
  BWS_EXO_INTAKE_SECRET_NAME: "COSMOGRAPH_PROD_EXO_INTAKE_SECRET",
};

type Item = { key: string; value: string; projectId?: string };

function fakeBws(
  items: Item[],
  calls: { tokens: string[]; apiUrls: string[]; gets: string[] } = { tokens: [], apiUrls: [], gets: [] },
): BwsClientFactory {
  const all: BwsSecret[] = items.map((s, i) => ({
    id: `s${i}`,
    key: s.key,
    value: s.value,
    projectId: s.projectId ?? PROJECT,
  }));
  const client: BwsClientLike = {
    listSecrets: async (org) => (org === ORG ? all.map(({ id, key }) => ({ id, key })) : []),
    getSecrets: async (ids) => {
      calls.gets.push(...ids);
      return all.filter((s) => ids.includes(s.id));
    },
  };
  return async (token, settings) => {
    calls.tokens.push(token);
    calls.apiUrls.push(settings.apiUrl);
    return client;
  };
}

function capture() {
  const lines: string[] = [];
  return {
    lines,
    log: {
      info: (m: string) => lines.push(m),
      warn: (m: string) => lines.push(m),
      error: (m: string) => lines.push(m),
    },
  };
}

function assertNoSecretsLogged(lines: string[]) {
  for (const line of lines) {
    assert.ok(
      !line.includes(OPENAI) && !line.includes(INTAKE) && !line.includes(INTAKE_OTHER),
      "a secret value was logged",
    );
    assert.ok(!line.includes(HOSTED.BWS_ACCESS_TOKEN), "the access token was logged");
  }
}

test("the server holds no OpenAI key: the intake secret is the only runtime secret", () => {
  assert.deepEqual(
    SECRET_SPECS.map((s) => s.id),
    ["exoIntakeSecret"],
  );
});

test("hosted: loads the intake secret from the Bitwarden project with the access token", async () => {
  resetRuntimeSecrets();
  const calls = { tokens: [] as string[], apiUrls: [] as string[], gets: [] as string[] };
  const { log, lines } = capture();
  const status = await loadRuntimeSecrets({
    env: HOSTED,
    log,
    factory: fakeBws(
      [
        { key: HOSTED.BWS_EXO_INTAKE_SECRET_NAME, value: INTAKE },
        // Same key in a project this app does not use: never read.
        { key: HOSTED.BWS_EXO_INTAKE_SECRET_NAME, value: INTAKE_OTHER, projectId: OTHER_PROJECT },
      ],
      calls,
    ),
  });
  assert.deepEqual(calls.tokens, [HOSTED.BWS_ACCESS_TOKEN]);
  assert.deepEqual(calls.apiUrls, ["https://api.bitwarden.com"]);
  assert.equal(runtimeSecret("exoIntakeSecret"), INTAKE);
  assert.deepEqual(status.exoIntakeSecret, { ready: true, source: "bitwarden", reason: "ok" });
  assertNoSecretsLogged(lines);
});

test("retired OpenAI settings are never read, only named so they get removed", async () => {
  resetRuntimeSecrets();
  const calls = { tokens: [] as string[], apiUrls: [] as string[], gets: [] as string[] };
  const { log, lines } = capture();
  await loadRuntimeSecrets({
    env: {
      ...HOSTED,
      OP_OPENAI_API_KEY_ITEM: "Cosmograph production: OPENAI_API_KEY",
      AI_INTEGRATIONS_OPENAI_API_KEY: OPENAI,
      BWS_OPENAI_API_KEY_NAME: "COSMOGRAPH_PROD_OPENAI_API_KEY",
    },
    log,
    factory: fakeBws(
      [
        { key: "COSMOGRAPH_PROD_OPENAI_API_KEY", value: OPENAI },
        { key: HOSTED.BWS_EXO_INTAKE_SECRET_NAME, value: INTAKE },
      ],
      calls,
    ),
  });
  // Only the intake secret (s1) is fetched; the OpenAI secret (s0) is never read.
  assert.deepEqual(calls.gets, ["s1"]);
  for (const name of ["OP_OPENAI_API_KEY_ITEM", "AI_INTEGRATIONS_OPENAI_API_KEY", "BWS_OPENAI_API_KEY_NAME"]) {
    assert.ok(lines.some((l) => l.includes(`${name} is set but unused`)), name);
  }
  assertNoSecretsLogged(lines);
});

test("hosted: env secrets are ignored (named, never echoed) without a token", async () => {
  resetRuntimeSecrets();
  const { log, lines } = capture();
  await loadRuntimeSecrets({
    env: { NODE_ENV: "production", EXO_INTAKE_SECRET: INTAKE },
    log,
    factory: async () => {
      throw new Error("must not be called");
    },
  });
  assert.equal(runtimeSecret("exoIntakeSecret"), null);
  assert.equal(secretStatus("exoIntakeSecret").reason, "token-missing");
  assert.ok(lines.some((l) => l.includes("EXO_INTAKE_SECRET is set in the host env")));
  assert.ok(lines.some((l) => l.includes("OP_SERVICE_ACCOUNT_TOKEN is not set")));
  assertNoSecretsLogged(lines);
});

test("hosted: env secrets are ignored even when Bitwarden is configured", async () => {
  resetRuntimeSecrets();
  await loadRuntimeSecrets({
    env: { ...HOSTED, EXO_INTAKE_SECRET: INTAKE },
    log: capture().log,
    factory: fakeBws([]),
  });
  assert.equal(runtimeSecret("exoIntakeSecret"), null);
  assert.equal(secretStatus("exoIntakeSecret").reason, "secret-not-found");
});

test("local dev: falls back to env only when no token is set", async () => {
  resetRuntimeSecrets();
  await loadRuntimeSecrets({
    env: { NODE_ENV: "development", EXO_INTAKE_SECRET: INTAKE },
    log: capture().log,
  });
  assert.equal(runtimeSecret("exoIntakeSecret"), INTAKE);
  assert.deepEqual(secretStatus("exoIntakeSecret"), { ready: true, source: "env", reason: "ok" });

  resetRuntimeSecrets();
  await loadRuntimeSecrets({
    env: { NODE_ENV: "development", EXO_INTAKE_SECRET: "short" },
    log: capture().log,
  });
  assert.equal(runtimeSecret("exoIntakeSecret"), null);
  assert.equal(secretStatus("exoIntakeSecret").reason, "invalid-shape");
});

test("fails closed: config missing, key name missing/invalid, ambiguous, empty, wrong shape, SDK error, timeout", async () => {
  for (const env of [
    { ...HOSTED, BWS_PROJECT_ID: "" },
    { ...HOSTED, BWS_ORGANIZATION_ID: "my-org" },
    { ...HOSTED, BWS_API_URL: "http://api.bitwarden.com" },
  ]) {
    resetRuntimeSecrets();
    await loadRuntimeSecrets({
      env,
      log: capture().log,
      factory: async () => {
        throw new Error("must not be called");
      },
    });
    assert.equal(secretStatus("exoIntakeSecret").reason, "bws-config-missing");
  }

  resetRuntimeSecrets();
  await loadRuntimeSecrets({
    env: { ...HOSTED, BWS_EXO_INTAKE_SECRET_NAME: "" },
    log: capture().log,
    factory: fakeBws([]),
  });
  assert.equal(secretStatus("exoIntakeSecret").reason, "key-name-missing");

  resetRuntimeSecrets();
  await loadRuntimeSecrets({
    env: { ...HOSTED, BWS_EXO_INTAKE_SECRET_NAME: "Cosmograph production: EXO_INTAKE_SECRET" },
    log: capture().log,
    factory: fakeBws([]),
  });
  assert.equal(secretStatus("exoIntakeSecret").reason, "key-name-invalid");

  resetRuntimeSecrets();
  await loadRuntimeSecrets({
    env: HOSTED,
    log: capture().log,
    factory: fakeBws([
      { key: HOSTED.BWS_EXO_INTAKE_SECRET_NAME, value: INTAKE },
      { key: HOSTED.BWS_EXO_INTAKE_SECRET_NAME, value: INTAKE_OTHER },
    ]),
  });
  assert.equal(secretStatus("exoIntakeSecret").reason, "secret-ambiguous");
  assert.equal(runtimeSecret("exoIntakeSecret"), null);

  resetRuntimeSecrets();
  await loadRuntimeSecrets({
    env: HOSTED,
    log: capture().log,
    factory: fakeBws([{ key: HOSTED.BWS_EXO_INTAKE_SECRET_NAME, value: "   " }]),
  });
  assert.equal(secretStatus("exoIntakeSecret").reason, "secret-empty");

  resetRuntimeSecrets();
  await loadRuntimeSecrets({
    env: HOSTED,
    log: capture().log,
    factory: fakeBws([{ key: HOSTED.BWS_EXO_INTAKE_SECRET_NAME, value: "too short" }]),
  });
  assert.equal(secretStatus("exoIntakeSecret").reason, "invalid-shape");
  assert.equal(runtimeSecret("exoIntakeSecret"), null);

  resetRuntimeSecrets();
  const { log, lines } = capture();
  await loadRuntimeSecrets({
    env: HOSTED,
    log,
    factory: async () => {
      throw new Error(`boom ${INTAKE}`);
    },
  });
  assert.equal(secretStatus("exoIntakeSecret").reason, "lookup-failed");
  assert.ok(lines.some((l) => l.includes("(sdk error)")));
  assertNoSecretsLogged(lines);

  resetRuntimeSecrets();
  await loadRuntimeSecrets({
    env: HOSTED,
    log: capture().log,
    timeoutMs: 20,
    factory: () => new Promise(() => {}),
  });
  assert.equal(secretStatus("exoIntakeSecret").reason, "lookup-failed");
  assert.equal(runtimeSecret("exoIntakeSecret"), null);
});

// ---- 1Password first (BC35) ----

const OP_TOKEN = "ops_test0000000000000000000000000000000000";
const OP_HOSTED = {
  ...HOSTED,
  OP_SERVICE_ACCOUNT_TOKEN: OP_TOKEN,
  OP_EXO_INTAKE_SECRET_ITEM: HOSTED.BWS_EXO_INTAKE_SECRET_NAME,
};

type OpEntry = { title: string; value: string };

function fakeOp(
  entries: OpEntry[],
  calls: { tokens: string[]; gets: string[][] } = { tokens: [], gets: [] },
  vaults = [{ id: "aaaaaaaaaaaaaaaaaaaaaaaaaa", title: "cosmograph-production" }],
): OnePasswordClientFactory {
  const items: OpItem[] = entries.map((e, i) => ({
    id: `i${i}`,
    title: e.title,
    fields: [{ id: "password", title: "password", fieldType: "Concealed", value: e.value }],
  }));
  const client: OnePasswordClientLike = {
    listVaults: async () => vaults,
    listItems: async () => items.map(({ id, title }) => ({ id, title })),
    getItems: async (_vault, ids) => {
      calls.gets.push(ids);
      return items.filter((i) => ids.includes(i.id));
    },
  };
  return async (token) => {
    calls.tokens.push(token);
    return client;
  };
}

const neverBws: BwsClientFactory = async () => {
  throw new Error("Bitwarden must not be called");
};

function assertNoTokensLogged(lines: string[]) {
  assertNoSecretsLogged(lines);
  for (const line of lines) assert.ok(!line.includes(OP_TOKEN), "the 1Password token was logged");
}

test("1Password first: the intake secret comes from the item titled by its key name; Bitwarden is not read", async () => {
  resetRuntimeSecrets();
  const calls = { tokens: [] as string[], gets: [] as string[][] };
  const { log, lines } = capture();
  const status = await loadRuntimeSecrets({
    env: OP_HOSTED,
    log,
    opFactory: fakeOp([{ title: HOSTED.BWS_EXO_INTAKE_SECRET_NAME, value: INTAKE }, { title: "OTHER", value: INTAKE_OTHER }], calls),
    factory: neverBws,
  });
  assert.deepEqual(calls.tokens, [OP_TOKEN]);
  assert.deepEqual(calls.gets, [["i0"]]);
  assert.equal(runtimeSecret("exoIntakeSecret"), INTAKE);
  assert.deepEqual(status.exoIntakeSecret, { ready: true, source: "onepassword", reason: "ok" });
  assert.ok(!lines.some((l) => l.includes("FALLBACK")));
  assertNoTokensLogged(lines);
});

test("1Password lacks the item: Bitwarden fallback is used and logged by name", async () => {
  resetRuntimeSecrets();
  const { log, lines } = capture();
  await loadRuntimeSecrets({
    env: OP_HOSTED,
    log,
    opFactory: fakeOp([]),
    factory: fakeBws([{ key: HOSTED.BWS_EXO_INTAKE_SECRET_NAME, value: INTAKE }]),
  });
  assert.equal(runtimeSecret("exoIntakeSecret"), INTAKE);
  assert.deepEqual(secretStatus("exoIntakeSecret"), { ready: true, source: "bitwarden", reason: "ok" });
  assert.ok(lines.some((l) => l.includes(`FALLBACK used for ${HOSTED.BWS_EXO_INTAKE_SECRET_NAME}`)));
  assertNoTokensLogged(lines);
});

test("1Password unreadable: everything falls back to Bitwarden; SDK text is never logged", async () => {
  resetRuntimeSecrets();
  const { log, lines } = capture();
  await loadRuntimeSecrets({
    env: OP_HOSTED,
    log,
    opFactory: async () => {
      throw new Error(`unauthorized ${INTAKE}`);
    },
    factory: fakeBws([{ key: HOSTED.BWS_EXO_INTAKE_SECRET_NAME, value: INTAKE }]),
  });
  assert.equal(runtimeSecret("exoIntakeSecret"), INTAKE);
  assert.equal(secretStatus("exoIntakeSecret").source, "bitwarden");
  assert.ok(lines.some((l) => l.includes("could not load from 1Password (the token was refused)")));
  assert.ok(lines.some((l) => l.includes("FALLBACK used: reading Bitwarden")));
  assert.ok(!lines.some((l) => l.includes("unauthorized")));
  assertNoTokensLogged(lines);
});

test("COSMOGRAPH_BITWARDEN_FALLBACK=off: 1Password only, fails closed when the item is missing or 1Password is down", async () => {
  resetRuntimeSecrets();
  await loadRuntimeSecrets({
    env: { ...OP_HOSTED, COSMOGRAPH_BITWARDEN_FALLBACK: "off" },
    log: capture().log,
    opFactory: fakeOp([]),
    factory: neverBws,
  });
  assert.equal(runtimeSecret("exoIntakeSecret"), null);
  assert.deepEqual(secretStatus("exoIntakeSecret"), { ready: false, source: "onepassword", reason: "secret-not-found" });

  resetRuntimeSecrets();
  await loadRuntimeSecrets({
    env: { ...OP_HOSTED, COSMOGRAPH_BITWARDEN_FALLBACK: "off" },
    log: capture().log,
    timeoutMs: 20,
    opFactory: () => new Promise(() => {}),
    factory: neverBws,
  });
  assert.deepEqual(secretStatus("exoIntakeSecret"), { ready: false, source: "onepassword", reason: "lookup-failed" });
});

test("1Password item with no usable value fails closed (secret-empty) and never falls back", async () => {
  for (const fields of [
    [{ id: "password", title: "password", fieldType: "Concealed", value: "   " }],
    [{ id: "notes", title: "notes", fieldType: "Text", value: INTAKE }],
  ]) {
    resetRuntimeSecrets();
    const { log, lines } = capture();
    await loadRuntimeSecrets({
      env: OP_HOSTED,
      log,
      opFactory: async () => ({
        listVaults: async () => [{ id: "aaaaaaaaaaaaaaaaaaaaaaaaaa", title: "cosmograph-production" }],
        listItems: async () => [{ id: "i0", title: HOSTED.BWS_EXO_INTAKE_SECRET_NAME }],
        getItems: async () => [{ id: "i0", title: HOSTED.BWS_EXO_INTAKE_SECRET_NAME, fields }],
      }),
      factory: neverBws,
    });
    assert.deepEqual(secretStatus("exoIntakeSecret"), { ready: false, source: "onepassword", reason: "secret-empty" });
    assert.equal(runtimeSecret("exoIntakeSecret"), null);
    assert.ok(!lines.some((l) => l.includes("FALLBACK")));
    assertNoTokensLogged(lines);
  }
});

test("1Password ambiguous or wrong-shaped item fails closed and never falls back", async () => {
  resetRuntimeSecrets();
  await loadRuntimeSecrets({
    env: OP_HOSTED,
    log: capture().log,
    opFactory: fakeOp([
      { title: HOSTED.BWS_EXO_INTAKE_SECRET_NAME, value: INTAKE },
      { title: HOSTED.BWS_EXO_INTAKE_SECRET_NAME, value: INTAKE_OTHER },
    ]),
    factory: neverBws,
  });
  assert.deepEqual(secretStatus("exoIntakeSecret"), { ready: false, source: "onepassword", reason: "secret-ambiguous" });

  resetRuntimeSecrets();
  await loadRuntimeSecrets({
    env: OP_HOSTED,
    log: capture().log,
    opFactory: fakeOp([{ title: HOSTED.BWS_EXO_INTAKE_SECRET_NAME, value: "too short" }]),
    factory: neverBws,
  });
  assert.deepEqual(secretStatus("exoIntakeSecret"), { ready: false, source: "onepassword", reason: "invalid-shape" });
  assert.equal(runtimeSecret("exoIntakeSecret"), null);
});

test("malformed 1Password token or token file: named, never echoed; Bitwarden fallback still serves", async () => {
  resetRuntimeSecrets();
  const { log, lines } = capture();
  await loadRuntimeSecrets({
    env: { ...HOSTED, OP_SERVICE_ACCOUNT_TOKEN: "not-a-token-value-123" },
    log,
    opFactory: async () => {
      throw new Error("must not be called");
    },
    factory: fakeBws([{ key: HOSTED.BWS_EXO_INTAKE_SECRET_NAME, value: INTAKE }]),
  });
  assert.equal(secretStatus("exoIntakeSecret").source, "bitwarden");
  assert.ok(lines.some((l) => l.includes("OP_SERVICE_ACCOUNT_TOKEN is not a 1Password service account token")));
  assert.ok(!lines.some((l) => l.includes("not-a-token-value-123")));

  resetRuntimeSecrets();
  const calls = { tokens: [] as string[], gets: [] as string[][] };
  await loadRuntimeSecrets({
    env: { NODE_ENV: "production", OP_SERVICE_ACCOUNT_TOKEN_FILE: "/etc/secrets/op", OP_EXO_INTAKE_SECRET_ITEM: HOSTED.BWS_EXO_INTAKE_SECRET_NAME },
    log: capture().log,
    readFile: (p) => (p === "/etc/secrets/op" ? `${OP_TOKEN}\n` : null),
    opFactory: fakeOp([{ title: HOSTED.BWS_EXO_INTAKE_SECRET_NAME, value: INTAKE }], calls),
  });
  assert.deepEqual(calls.tokens, [OP_TOKEN]);
  assert.deepEqual(secretStatus("exoIntakeSecret"), { ready: true, source: "onepassword", reason: "ok" });
});

test("1Password vault selection: OP_VAULT picks one vault; several visible vaults without OP_VAULT fail closed", async () => {
  const vaults = [
    { id: "aaaaaaaaaaaaaaaaaaaaaaaaaa", title: "cosmograph-production" },
    { id: "bbbbbbbbbbbbbbbbbbbbbbbbbb", title: "cosmograph-staging" },
  ];
  resetRuntimeSecrets();
  await loadRuntimeSecrets({
    env: { ...OP_HOSTED, BWS_ACCESS_TOKEN: "", OP_VAULT: "cosmograph-production" },
    log: capture().log,
    opFactory: fakeOp([{ title: HOSTED.BWS_EXO_INTAKE_SECRET_NAME, value: INTAKE }], undefined, vaults),
  });
  assert.equal(secretStatus("exoIntakeSecret").source, "onepassword");
  assert.equal(runtimeSecret("exoIntakeSecret"), INTAKE);

  resetRuntimeSecrets();
  const { log, lines } = capture();
  await loadRuntimeSecrets({
    env: { ...OP_HOSTED, BWS_ACCESS_TOKEN: "" },
    log,
    opFactory: fakeOp([{ title: HOSTED.BWS_EXO_INTAKE_SECRET_NAME, value: INTAKE }], undefined, vaults),
  });
  assert.deepEqual(secretStatus("exoIntakeSecret"), { ready: false, source: "onepassword", reason: "lookup-failed" });
  assert.ok(lines.some((l) => l.includes("set OP_VAULT")));
});

test("no 1Password token: Bitwarden is read as legacy and says so", async () => {
  resetRuntimeSecrets();
  const { log, lines } = capture();
  await loadRuntimeSecrets({
    env: HOSTED,
    log,
    opFactory: async () => {
      throw new Error("must not be called");
    },
    factory: fakeBws([{ key: HOSTED.BWS_EXO_INTAKE_SECRET_NAME, value: INTAKE }]),
  });
  assert.equal(secretStatus("exoIntakeSecret").source, "bitwarden");
  assert.ok(lines.some((l) => l.includes("reading Bitwarden (legacy")));
});

// ---- 1Password item names come from OP_*_ITEM (BC35 follow-up) ----

const mustNotOp: OnePasswordClientFactory = async () => {
  throw new Error("1Password must not be called");
};

test("1Password item title comes from OP_EXO_INTAKE_SECRET_ITEM, never from the Bitwarden key name", async () => {
  resetRuntimeSecrets();
  const { log, lines } = capture();
  await loadRuntimeSecrets({
    env: { ...OP_HOSTED, OP_EXO_INTAKE_SECRET_ITEM: "COSMOGRAPH_STAGING_EXO_INTAKE_SECRET", BWS_EXO_INTAKE_SECRET_NAME: "SOME_BITWARDEN_KEY" },
    log,
    opFactory: fakeOp([
      { title: "SOME_BITWARDEN_KEY", value: INTAKE_OTHER },
      { title: "COSMOGRAPH_STAGING_EXO_INTAKE_SECRET", value: INTAKE },
    ]),
    factory: neverBws,
  });
  assert.equal(runtimeSecret("exoIntakeSecret"), INTAKE);
  assert.deepEqual(secretStatus("exoIntakeSecret"), { ready: true, source: "onepassword", reason: "ok" });
  assert.ok(lines.some((l) => l.includes("loaded 1/1 (exoIntakeSecret)")));
  assertNoTokensLogged(lines);

  // An item titled only by the Bitwarden key name is not used for the 1Password lookup.
  resetRuntimeSecrets();
  const second = capture();
  await loadRuntimeSecrets({
    env: { ...OP_HOSTED, OP_EXO_INTAKE_SECRET_ITEM: "COSMOGRAPH_STAGING_EXO_INTAKE_SECRET", COSMOGRAPH_BITWARDEN_FALLBACK: "off" },
    log: second.log,
    opFactory: fakeOp([{ title: HOSTED.BWS_EXO_INTAKE_SECRET_NAME, value: INTAKE }]),
    factory: neverBws,
  });
  assert.equal(runtimeSecret("exoIntakeSecret"), null);
  assert.deepEqual(secretStatus("exoIntakeSecret"), { ready: false, source: "onepassword", reason: "secret-not-found" });
  assert.ok(second.lines.some((l) => l.includes("no 1Password item titled by OP_EXO_INTAKE_SECRET_ITEM")));
});

test("OP_EXO_INTAKE_SECRET_ITEM unset: 1Password is not asked; the Bitwarden fallback serves by its own key name, logged", async () => {
  resetRuntimeSecrets();
  const { log, lines } = capture();
  const env: Record<string, string | undefined> = { ...OP_HOSTED };
  delete env["OP_EXO_INTAKE_SECRET_ITEM"];
  await loadRuntimeSecrets({
    env,
    log,
    opFactory: mustNotOp,
    factory: fakeBws([{ key: HOSTED.BWS_EXO_INTAKE_SECRET_NAME, value: INTAKE }]),
  });
  assert.equal(runtimeSecret("exoIntakeSecret"), INTAKE);
  assert.equal(secretStatus("exoIntakeSecret").source, "bitwarden");
  assert.ok(lines.some((l) => l.includes("OP_EXO_INTAKE_SECRET_ITEM is not set")));
  assert.ok(lines.some((l) => l.includes(`FALLBACK used for ${HOSTED.BWS_EXO_INTAKE_SECRET_NAME}`)));
  assertNoTokensLogged(lines);
});

test("OP_EXO_INTAKE_SECRET_ITEM unset with no Bitwarden name or the fallback off: key-name-missing names the 1Password variable", async () => {
  const env: Record<string, string | undefined> = { ...OP_HOSTED };
  delete env["OP_EXO_INTAKE_SECRET_ITEM"];
  for (const extra of [{ BWS_EXO_INTAKE_SECRET_NAME: "" }, { COSMOGRAPH_BITWARDEN_FALLBACK: "off" }]) {
    resetRuntimeSecrets();
    const { log, lines } = capture();
    await loadRuntimeSecrets({ env: { ...env, ...extra }, log, opFactory: mustNotOp, factory: neverBws });
    assert.deepEqual(secretStatus("exoIntakeSecret"), { ready: false, source: "onepassword", reason: "key-name-missing" });
    assert.ok(lines.some((l) => l.includes("OP_EXO_INTAKE_SECRET_ITEM is not set; exoIntakeSecret disabled")));
    assert.ok(lines.some((l) => l.includes("loaded 0/1 (none)")));
  }
});

test("invalid OP_EXO_INTAKE_SECRET_ITEM fails closed (key-name-invalid) and never falls back", async () => {
  resetRuntimeSecrets();
  const { log, lines } = capture();
  await loadRuntimeSecrets({
    env: { ...OP_HOSTED, OP_EXO_INTAKE_SECRET_ITEM: "Cosmograph staging: intake" },
    log,
    opFactory: mustNotOp,
    factory: neverBws,
  });
  assert.deepEqual(secretStatus("exoIntakeSecret"), { ready: false, source: "onepassword", reason: "key-name-invalid" });
  assert.ok(lines.some((l) => l.includes("OP_EXO_INTAKE_SECRET_ITEM is not an UPPER_SNAKE key name")));
});
