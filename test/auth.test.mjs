import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, mock, test } from "node:test";

const directory = await mkdtemp(join(tmpdir(), "registry-auth-test-"));
const platform = Object.getOwnPropertyDescriptor(process, "platform");
const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
const originalFetch = globalThis.fetch;
const originalLog = console.log;
const originalError = console.error;
const environmentKeys = [
  "HOME",
  "USERPROFILE",
  "LOCALAPPDATA",
  "XDG_CACHE_HOME",
  "REGISTRY_AUTH_CLIENT_ID",
];
const originalEnv = Object.fromEntries(
  environmentKeys.map((name) => [name, process.env[name]]),
);
const originalArgv = process.argv;
const originalCwd = process.cwd();
const clientId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
let sequence = 0;
let state;

function nextTenant() {
  return `11111111-2222-4333-8444-${String(++sequence).padStart(12, "0")}`;
}

async function runCli(...args) {
  process.argv = [process.execPath, "registry-auth", ...args];
  await import(new URL(`../dist/main.js?cli=${++sequence}`, import.meta.url));
}

class InteractionRequiredAuthError extends Error {}

mock.module("@azure/msal-node", {
  namedExports: {
    InteractionRequiredAuthError,
    PublicClientApplication: class {
      constructor(config) {
        state.appConfigs.push(config);
      }
      async getAllAccounts() {
        return state.accounts;
      }
      async acquireTokenSilent(request) {
        state.silentRequests.push(request);
        if (state.silentError) throw state.silentError;
        return { accessToken: "fake-entra-token" };
      }
      async acquireTokenInteractive(request) {
        state.methods.push("browser");
        await request.openBrowser("https://login.microsoftonline.com/test");
        return { accessToken: "fake-entra-token" };
      }
      async acquireTokenByDeviceCode(request) {
        state.methods.push("device-code");
        request.deviceCodeCallback({ message: "fake device-code message" });
        return { accessToken: "fake-entra-token" };
      }
    },
  },
});

mock.module("@azure/msal-node-extensions", {
  namedExports: {
    DataProtectionScope: { CurrentUser: "CurrentUser" },
    PersistenceCreator: {
      async createPersistence(config) {
        state.persistenceConfigs.push(config);
        if (state.persistenceError) throw state.persistenceError;
        return { kind: "system" };
      },
    },
    PersistenceCachePlugin: class {
      constructor(persistence) {
        this.persistence = persistence;
      }
    },
  },
});

mock.module("node:readline/promises", {
  namedExports: {
    createInterface: () => ({
      async question() {
        state.prompts++;
        return state.choice;
      },
      close() {
        state.closed++;
      },
    }),
  },
});
mock.module("open", {
  defaultExport: async (url) => {
    state.opened.push(url);
  },
});

const { getAccessToken } = await import("../dist/auth.js");
const { getRegistryAccessToken, verifyAccessToken } =
  await import("../dist/ado.js");

beforeEach(() => {
  state = {
    accounts: [],
    appConfigs: [],
    silentRequests: [],
    methods: [],
    opened: [],
    persistenceConfigs: [],
    messages: [],
    prompts: 0,
    closed: 0,
    choice: "1",
  };
  process.env.HOME = directory;
  process.env.USERPROFILE = directory;
  process.env.LOCALAPPDATA = directory;
  process.env.XDG_CACHE_HOME = directory;
  process.env.REGISTRY_AUTH_CLIENT_ID = clientId;
  Object.defineProperty(process.stdin, "isTTY", {
    configurable: true,
    value: true,
  });
  console.log = console.error = (message) => {
    state.messages.push(String(message));
  };
  globalThis.fetch = async () => {
    throw new Error("Unexpected network request");
  };
});

afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
  else delete process.stdin.isTTY;
  globalThis.fetch = originalFetch;
  console.log = originalLog;
  console.error = originalError;
  process.argv = originalArgv;
  process.chdir(originalCwd);
  process.exitCode = 0;
  for (const name of environmentKeys) {
    if (originalEnv[name] === undefined) delete process.env[name];
    else process.env[name] = originalEnv[name];
  }
});
after(async () => {
  await rm(directory, { recursive: true, force: true });
});

test("silent sign-in uses the matching tenant and reuses the client without UI", async () => {
  const tenant = nextTenant();
  state.accounts = [{ tenantId: nextTenant() }, { tenantId: tenant }];
  assert.equal(
    await getAccessToken(tenant, { nonInteractive: true }),
    "fake-entra-token",
  );
  await getAccessToken(tenant);
  assert.equal(state.appConfigs.length, 1);
  assert.equal(state.appConfigs[0].auth.clientId, clientId);
  assert.equal(state.appConfigs[0].broker, undefined);
  assert.equal(state.silentRequests[0].account, state.accounts[1]);
  assert.deepEqual(state.silentRequests[0].scopes, [
    "499b84ac-1321-427f-aa17-267ca6975798/.default",
  ]);
  assert.equal(state.prompts, 0);
});

test("interaction-required offers browser and device code without a TTY, and closes the menu", async () => {
  Object.defineProperty(process.stdin, "isTTY", {
    configurable: true,
    value: false,
  });
  for (const [choice, method] of [
    ["1", "browser"],
    ["2", "device-code"],
  ]) {
    const tenant = nextTenant();
    state.accounts = [{ tenantId: tenant }];
    state.silentError = new InteractionRequiredAuthError("Sign in again");
    state.choice = choice;
    assert.equal(await getAccessToken(tenant), "fake-entra-token");
    assert.equal(state.methods.at(-1), method);
  }
  assert.equal(state.closed, 2);
  assert.equal(state.opened.length, 1);
  assert.ok(state.messages.includes("fake device-code message"));
  state.choice = "9";
  await assert.rejects(
    getAccessToken(nextTenant()),
    /Invalid authentication method/,
  );
  assert.equal(state.closed, 3);
});

test("non-interactive mode never starts a login, including ambiguous accounts", async () => {
  await assert.rejects(
    getAccessToken(nextTenant(), { nonInteractive: true }),
    /Interactive sign-in is required/,
  );
  const tenant = nextTenant();
  state.accounts = [{ tenantId: tenant }, { tenantId: tenant }];
  await assert.rejects(
    getAccessToken(tenant, { nonInteractive: true }),
    /Interactive sign-in is required/,
  );
  assert.equal(state.prompts, 0);
  assert.deepEqual(state.methods, []);
});

test("network or configuration errors from silent auth propagate without prompting", async () => {
  const tenant = nextTenant();
  state.accounts = [{ tenantId: tenant }];
  const failure = new Error("network unavailable");
  state.silentError = failure;
  await assert.rejects(getAccessToken(tenant), (error) => error === failure);
  assert.equal(state.prompts, 0);
});

test("system cache uses platform storage and the registry-auth namespace", async () => {
  for (const name of ["win32", "darwin", "linux"]) {
    Object.defineProperty(process, "platform", { value: name });
    const tenant = nextTenant();
    state.accounts = [{ tenantId: tenant }];
    await getAccessToken(tenant);
    const config = state.persistenceConfigs.at(-1);
    assert.ok(config.cachePath.endsWith(join("registry-auth", "msal.cache")));
    assert.equal(config.dataProtectionScope, "CurrentUser");
    assert.equal(config.usePlaintextFileOnLinux, false);
    assert.equal(config.serviceName, "registry-auth");
    assert.equal(config.accountName, "msal");
  }
  assert.equal(state.persistenceConfigs.length, 3);
});

test("Linux does not persist tokens when encrypted storage is unavailable", async () => {
  Object.defineProperty(process, "platform", { value: "linux" });
  process.env.XDG_CACHE_HOME = join(directory, "headless");
  for (const reason of [
    { errorCode: "GnomeKeyringError" },
    { code: "MODULE_NOT_FOUND" },
    { code: "ERR_MODULE_NOT_FOUND" },
    { code: "ERR_DLOPEN_FAILED" },
  ]) {
    state.persistenceError = Object.assign(
      new Error("Encrypted storage unavailable"),
      reason,
    );
    assert.equal(await getAccessToken(nextTenant()), "fake-entra-token");
    assert.equal(state.appConfigs.at(-1).cache.cachePlugin, undefined);
  }
  assert.equal(state.methods.length, 4);
  assert.ok(
    state.persistenceConfigs.every(
      (config) => config.usePlaintextFileOnLinux === false,
    ),
  );
  assert.deepEqual(
    await readdir(join(process.env.XDG_CACHE_HOME, "registry-auth")),
    [],
  );
});

test("registry access tokens discover the tenant without creating a PAT", async () => {
  for (const host of [
    "pkgs.dev.azure.com/example",
    "example.pkgs.visualstudio.com",
  ]) {
    const tenant = nextTenant();
    state.accounts = [{ tenantId: tenant }];
    const registry = `https://${host}/project/_packaging/feed/npm/registry/`;
    let requests = 0;
    globalThis.fetch = async (url, options) => {
      requests++;
      assert.equal(options.redirect, "error");
      assert.equal(String(url), registry);
      assert.equal(options.headers.Authorization, undefined);
      assert.notEqual(options.method, "POST");
      return new Response(null, {
        status: 401,
        headers: { "X-VSS-ResourceTenant": tenant },
      });
    };
    assert.equal(
      await getRegistryAccessToken(registry, { nonInteractive: true }),
      "fake-entra-token",
    );
    assert.equal(requests, 1);
    assert.equal(
      state.appConfigs.at(-1).auth.authority,
      `https://login.microsoftonline.com/${tenant}`,
    );
  }
  assert.ok(
    !state.messages.some((message) => message.includes("fake-entra-token")),
  );
});

test("discovery and sign-in failures do not produce replacement credentials", async () => {
  const registry =
    "https://pkgs.dev.azure.com/example/_packaging/feed/npm/registry/";
  globalThis.fetch = async () => new Response(null, { status: 500 });
  await assert.rejects(
    getRegistryAccessToken(registry),
    /tenant discovery failed: HTTP 500/,
  );
  globalThis.fetch = async () => new Response(null, { status: 401 });
  await assert.rejects(
    getRegistryAccessToken(registry),
    /did not identify a Microsoft Entra tenant/,
  );
  assert.equal(state.appConfigs.length, 0);
  const tenant = nextTenant();
  state.accounts = [{ tenantId: tenant }];
  state.silentError = new Error("sign-in failed");
  globalThis.fetch = async () =>
    new Response(null, {
      status: 401,
      headers: { "X-VSS-ResourceTenant": tenant },
    });
  await assert.rejects(getRegistryAccessToken(registry), /sign-in failed/);
});

test("verification uses Bearer access tokens and retains HTTP failure semantics", async () => {
  const registry =
    "https://example.pkgs.visualstudio.com/project/_packaging/feed/npm/registry/";
  const accessToken = "fake-entra-token";
  for (const status of [200, 401, 403, 404, 500]) {
    globalThis.fetch = async (url, options) => {
      assert.equal(
        String(url),
        "https://example.feeds.visualstudio.com/project/_apis/packaging/feeds/feed?api-version=7.1",
      );
      assert.equal(options.headers.Authorization, `Bearer ${accessToken}`);
      assert.equal(options.headers["X-TFS-FedAuthRedirect"], "Suppress");
      return new Response(null, { status });
    };
    if (status === 200 || status === 401)
      assert.equal(
        await verifyAccessToken(registry, accessToken),
        status === 200,
      );
    else
      await assert.rejects(
        verifyAccessToken(registry, accessToken),
        new RegExp(`HTTP ${status}`),
      );
  }
  globalThis.fetch = async () => {
    assert.fail("Unsupported registries must not receive network requests");
  };
  for (const url of [
    "https://example.test/",
    "https://pkgs.dev.azure.com:12345/example/_packaging/feed/npm/registry/",
  ]) {
    await assert.rejects(
      verifyAccessToken(url, accessToken),
      /Not supported registry type/,
    );
    await assert.rejects(
      getRegistryAccessToken(url),
      /Not supported registry type/,
    );
  }
});

test("CLI makes verbose output opt-in and passes -N without changing configuration", async () => {
  const project = join(directory, "project");
  await mkdir(project);
  const original =
    "registry=https://pkgs.dev.azure.com/example/_packaging/feed/npm/registry/\n" +
    "//pkgs.dev.azure.com/example/_packaging/feed/npm/registry/:_password=old-pat\n";
  await writeFile(join(project, ".npmrc"), original);
  await writeFile(join(directory, ".npmrc"), "");
  process.chdir(project);
  for (const flags of [[], ["--verbose"]]) {
    state.messages = [];
    process.exitCode = 0;
    const tenant = nextTenant();
    globalThis.fetch = async (_url, options) => {
      assert.notEqual(options.method, "POST");
      return new Response(null, {
        status: 401,
        headers: { "X-VSS-ResourceTenant": tenant },
      });
    };
    await runCli("-N", ...flags);
    assert.equal(process.exitCode, 1);
    assert.equal(state.prompts, 0);
    assert.equal(
      state.messages.includes("verbose: registry-auth"),
      flags.length > 0,
    );
    assert.equal(
      state.messages.filter((message) => !message.startsWith("verbose: "))
        .length,
      1,
    );
    assert.ok(
      state.messages.some((message) =>
        message.startsWith("Interactive sign-in is required."),
      ),
    );
    assert.equal(await readFile(join(project, ".npmrc"), "utf8"), original);
    assert.equal(await readFile(join(directory, ".npmrc"), "utf8"), "");
  }
});

test("CLI credential management", async (context) => {
  const prefix = "//pkgs.dev.azure.com/example/_packaging/feed/npm/registry/";
  const registry = `https:${prefix}`;
  const feedUrl =
    "https://feeds.dev.azure.com/example/_apis/packaging/feeds/feed?api-version=7.1";
  const projectSettings = `registry=${registry}\n; keep project settings\n`;
  const unrelated = "//other.example/:_authToken=unrelated-token";
  const tokenEntry = `${prefix}:_authToken=fake-entra-token\n`;

  async function prepareConfig(projectContent, userContent) {
    const project = await mkdtemp(join(directory, "migration-"));
    const projectFile = join(project, ".npmrc");
    const userFile = join(directory, ".npmrc");
    await writeFile(projectFile, projectContent);
    if (userContent === undefined) {
      await rm(userFile, { force: true });
    } else {
      await writeFile(userFile, userContent);
    }
    process.chdir(project);
    return { projectFile, userFile };
  }

  function expectTokenRefresh(existingToken) {
    const tenant = nextTenant();
    state.accounts = [{ tenantId: tenant }];
    const expectedRequests = [
      {
        url: registry,
        authorization: undefined,
        status: 401,
        headers: { "X-VSS-ResourceTenant": tenant },
      },
      {
        url: feedUrl,
        authorization: "Bearer fake-entra-token",
        status: 200,
      },
    ];
    if (existingToken) {
      expectedRequests.unshift({
        url: feedUrl,
        authorization: `Bearer ${existingToken}`,
        status: 401,
      });
    }
    let requests = 0;
    globalThis.fetch = async (url, options) => {
      const expected = expectedRequests[requests++];
      assert.ok(expected, "Unexpected network request");
      assert.equal(String(url), expected.url);
      assert.equal(options.headers.Authorization, expected.authorization);
      assert.notEqual(options.method, "POST");
      return new Response(null, {
        status: expected.status,
        headers: expected.headers,
      });
    };
    return () => {
      assert.equal(requests, expectedRequests.length);
      assert.equal(process.exitCode, 0);
      assert.equal(state.prompts, 0);
      assert.ok(
        !state.messages.some((message) => message.includes("fake-entra-token")),
      );
    };
  }

  await context.test("creates user config when it does not exist", async () => {
    const { projectFile, userFile } = await prepareConfig(projectSettings);
    const verifyRefresh = expectTokenRefresh();
    await runCli("-N");
    verifyRefresh();
    assert.equal(await readFile(projectFile, "utf8"), projectSettings);
    assert.equal(await readFile(userFile, "utf8"), tokenEntry);
  });

  await context.test(
    "adds an access token to an empty user config",
    async () => {
      const { projectFile, userFile } = await prepareConfig(
        projectSettings,
        "",
      );
      const verifyRefresh = expectTokenRefresh();
      await runCli("-N");
      verifyRefresh();
      assert.equal(await readFile(projectFile, "utf8"), projectSettings);
      assert.equal(await readFile(userFile, "utf8"), tokenEntry);
    },
  );

  await context.test(
    "removes legacy _password entries in user config and preserves CRLF",
    async () => {
      const userSettings =
        `; keep user settings\r\n${unrelated}\r\n` +
        `${prefix}:username=existing-user\r\n`;
      const oldPasswords =
        `${prefix}:_password=old-one\r\n` +
        `${prefix.slice(0, -1)}:_password=old-two\r\n` +
        `${prefix}:_password=old-three`;
      const { projectFile, userFile } = await prepareConfig(
        projectSettings,
        userSettings + oldPasswords,
      );
      const verifyRefresh = expectTokenRefresh();
      await runCli("-N");
      verifyRefresh();
      assert.equal(await readFile(projectFile, "utf8"), projectSettings);
      assert.equal(
        await readFile(userFile, "utf8"),
        userSettings + tokenEntry.replace(/\n/g, "\r\n"),
      );
    },
  );

  await context.test(
    "updates an expired project token in place without changing user config",
    async () => {
      const userSettings = "; untouched user settings\n";
      const { projectFile, userFile } = await prepareConfig(
        projectSettings + `${prefix}:_authToken=expired-token\n` + unrelated,
        userSettings,
      );
      const verifyRefresh = expectTokenRefresh("expired-token");
      await runCli("-N");
      verifyRefresh();
      assert.equal(
        await readFile(projectFile, "utf8"),
        projectSettings + tokenEntry + unrelated,
      );
      assert.equal(await readFile(userFile, "utf8"), userSettings);
    },
  );

  await context.test(
    "reuses a valid project or user token without prompting",
    async () => {
      for (const [projectEntry, userEntry, expected] of [
        [
          `${prefix}:_authToken=project-token\n`,
          `${prefix}:_authToken=user-token\n`,
          "project-token",
        ],
        ["", `${prefix}:_authToken=user-token\n`, "user-token"],
      ]) {
        const projectContent = projectSettings + projectEntry;
        const { projectFile, userFile } = await prepareConfig(
          projectContent,
          userEntry,
        );
        process.exitCode = 0;
        let requests = 0;
        globalThis.fetch = async (url, options) => {
          requests++;
          assert.equal(String(url), feedUrl);
          assert.equal(options.headers.Authorization, `Bearer ${expected}`);
          return new Response(null, { status: 200 });
        };
        await runCli("-N");
        assert.equal(process.exitCode, 0);
        assert.equal(requests, 1);
        assert.equal(await readFile(projectFile, "utf8"), projectContent);
        assert.equal(await readFile(userFile, "utf8"), userEntry);
      }
      assert.equal(state.appConfigs.length, 0);
      assert.equal(state.prompts, 0);
    },
  );
});

test("CLI leaves legacy credentials intact when a new access token is rejected", async () => {
  const prefix = "//pkgs.dev.azure.com/example/_packaging/feed/npm/registry/";
  const registry = `https:${prefix}`;
  const project = await mkdtemp(join(directory, "rejected-"));
  const projectFile = join(project, ".npmrc");
  const userFile = join(directory, ".npmrc");
  const projectContent = `registry=${registry}\n`;
  const userOriginal = `${prefix}:_password=old-pat\n`;
  await writeFile(projectFile, projectContent);
  await writeFile(userFile, userOriginal);
  process.chdir(project);
  for (const status of [401, 403]) {
    process.exitCode = 0;
    const tenant = nextTenant();
    state.accounts = [{ tenantId: tenant }];
    let requests = 0;
    globalThis.fetch = async (url, options) => {
      requests++;
      assert.notEqual(options.method, "POST");
      if (String(url) === registry) {
        return new Response(null, {
          status: 401,
          headers: { "X-VSS-ResourceTenant": tenant },
        });
      }
      assert.equal(options.headers.Authorization, "Bearer fake-entra-token");
      return new Response(null, { status });
    };
    await runCli("-N");
    assert.equal(process.exitCode, 1);
    assert.equal(requests, 2);
    assert.equal(await readFile(projectFile, "utf8"), projectContent);
    assert.equal(await readFile(userFile, "utf8"), userOriginal);
  }
});

test("CLI prints version without configuration or authentication", async () => {
  const project = join(directory, "version");
  await mkdir(project);
  process.chdir(project);
  const { version } = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8"),
  );
  for (const flags of [["-v"], ["--version"], ["--version", "--verbose"]]) {
    state.messages = [];
    process.exitCode = 0;
    await runCli(...flags);
    assert.equal(process.exitCode, 0);
    assert.deepEqual(state.messages, [version]);
  }
  assert.equal(state.prompts, 0);
  assert.deepEqual(state.appConfigs, []);
});
