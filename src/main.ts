#!/usr/bin/env node
import { parse as iniParse } from "ini";
import { existsSync } from "node:fs";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  getRegistryAccessToken,
  parseAdoRegistry,
  verifyAccessToken,
} from "./ado.ts";
import { logVerbose, setVerbose, type NpmConfig } from "./utility.ts";

function parseConfig(config: string): NpmConfig[] {
  const configs = new Map<string, NpmConfig>();

  config.split(/\r\n|\r|\n/).forEach((content, line) => {
    for (const [name, value] of Object.entries(iniParse(content))) {
      configs.set(name, { name, value, position: { line } });
    }
  });

  return [...configs.values()];
}

function parseRegistryConfigs(configs: NpmConfig[]): NpmConfig[] {
  return configs.filter((config) => {
    if (config.name === "registry") return true;
    const nameSections = config.name.split(":");
    if (nameSections.length === 2 && nameSections[1] === "registry")
      return true;
    return false;
  });
}

function getTokenConfigs(configs: NpmConfig[]): NpmConfig[] {
  return configs.filter((c) => {
    const nameSections = c.name.split(":");
    if (nameSections.length === 2 && nameSections[1] === "_authToken")
      return true;
    return false;
  });
}

function getTokenConfigName(registryUrl: string): string {
  const url = new URL(registryUrl);
  const pathname = url.pathname.endsWith("/")
    ? url.pathname
    : `${url.pathname}/`;

  return `//${url.host}${pathname}:_authToken`;
}

function findTokenConfig(
  configName: string,
  configs: NpmConfig[],
): NpmConfig | undefined {
  const configNameWithoutSlash = configName.replace(
    /\/:_authToken$/,
    ":_authToken",
  );
  return (
    configs.find((config) => config.name === configName) ??
    configs.find((config) => config.name === configNameWithoutSlash)
  );
}

async function updateToken(filename: string, tokenConfig: NpmConfig) {
  const content = await readFile(filename, "utf8");
  const config = parseConfig(content).find(
    (config) => config.name === tokenConfig.name,
  );
  if (!config) {
    throw new Error(`Config not found: ${tokenConfig.name}`);
  }

  const lines = content.split(/(\r\n|\r|\n)/);
  const index = config.position.line * 2;
  lines[index] = `${config.name}=${tokenConfig.value}`;
  await writeFile(filename, lines.join(""), "utf8");
}

async function addToken(filename: string, configName: string, token: string) {
  const content = await readFile(filename, "utf8");
  const newline = content.match(/\r\n|\r|\n/)?.[0] ?? "\n";
  const separator = content && !/[\r\n]$/.test(content) ? newline : "";
  await appendFile(
    filename,
    separator + `${configName}=${token}` + newline,
    "utf8",
  );
}

async function removeLegacyPassword(filename: string, tokenConfigName: string) {
  const passwordConfigName = tokenConfigName.replace(
    /:_authToken$/,
    ":_password",
  );
  const passwordConfigNameWithoutSlash = passwordConfigName.replace(
    /\/:_password$/,
    ":_password",
  );
  const legacyNames = new Set([
    passwordConfigName,
    passwordConfigNameWithoutSlash,
  ]);

  const content = await readFile(filename, "utf8");
  const lines = content.split(/(\r\n|\r|\n)/);
  let changed = false;

  for (let index = 0; index < lines.length; index += 2) {
    const names = Object.keys(iniParse(lines[index]));
    if (names.some((name) => legacyNames.has(name))) {
      lines[index] = "";
      if (index + 1 < lines.length) lines[index + 1] = "";
      changed = true;
    }
  }

  if (changed) {
    await writeFile(filename, lines.join(""), "utf8");
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      "non-interactive": { type: "boolean", short: "N", default: false },
      verbose: { type: "boolean", default: false },
      version: { type: "boolean", short: "v", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
    strict: true,
  });
  if (values.help) {
    console.log(
      "Usage: registry-auth [--non-interactive|-N] [--verbose] [--version|-v]\n\n--non-interactive       Fail when silent sign-in cannot obtain a token\n--verbose               Show verbose output\n--version, -v           Show version",
    );
    return;
  }
  if (values.version) {
    const { version } = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8"),
    );
    console.log(version);
    return;
  }
  setVerbose(values.verbose);
  const authOptions = {
    nonInteractive: values["non-interactive"],
  };
  logVerbose(`registry-auth`);

  const npmrcFilename = ".npmrc";
  const userNpmrcFilename = join(homedir(), ".npmrc");
  let userNpmrcExists = existsSync(userNpmrcFilename);

  const npmrcConfigs = parseConfig(await readFile(npmrcFilename, "utf-8"));

  const userNpmrcConfigs = userNpmrcExists
    ? parseConfig(await readFile(userNpmrcFilename, "utf-8"))
    : [];

  const registryConfigs = parseRegistryConfigs(npmrcConfigs);

  const repoTokenConfigs = getTokenConfigs(npmrcConfigs);
  const userTokenConfigs = getTokenConfigs(userNpmrcConfigs);

  const registryUrls = new Set(
    registryConfigs.map((config) => parseAdoRegistry(config.value).registryUrl),
  );
  for (const registryUrl of registryUrls) {
    logVerbose(`Processing registry: ${registryUrl}`);
    const tokenConfigName = getTokenConfigName(registryUrl);

    logVerbose(`trying to match access token from repo .npmrc`);
    const repoTokenConfig = findTokenConfig(tokenConfigName, repoTokenConfigs);
    if (repoTokenConfig) {
      logVerbose(`Found access token in repo .npmrc, verifying...`);
      if (await verifyAccessToken(registryUrl, repoTokenConfig.value)) {
        logVerbose(`Access token is valid`);
        continue;
      } else {
        logVerbose(`Access token is invalid`);
        logVerbose(`Acquiring new access token for repo .npmrc`);
        const newToken = await getRegistryAccessToken(registryUrl, authOptions);
        if (!(await verifyAccessToken(registryUrl, newToken))) {
          throw new Error("Azure Artifacts rejected the access token");
        }
        logVerbose(`Acquired new access token`);
        console.log(`Update repo .npmrc with new access token`);
        const newRepoTokenConfig: NpmConfig = {
          ...repoTokenConfig,
          value: newToken,
        };
        await updateToken(npmrcFilename, newRepoTokenConfig);
        await removeLegacyPassword(npmrcFilename, tokenConfigName);
        continue;
      }
    } else {
      logVerbose(`No access token found in repo .npmrc`);
    }

    logVerbose(`trying to match access token from user .npmrc`);
    const userTokenConfig = findTokenConfig(tokenConfigName, userTokenConfigs);
    if (userTokenConfig) {
      logVerbose(`Found access token in user .npmrc, verifying...`);
      if (await verifyAccessToken(registryUrl, userTokenConfig.value)) {
        logVerbose(`Access token is valid`);
        continue;
      } else {
        logVerbose(`Access token is invalid`);
      }
    } else {
      logVerbose(`No access token found in user .npmrc`);
    }

    logVerbose(`Acquiring new access token for user .npmrc`);
    const newToken = await getRegistryAccessToken(registryUrl, authOptions);
    if (!(await verifyAccessToken(registryUrl, newToken))) {
      throw new Error("Azure Artifacts rejected the access token");
    }
    logVerbose(`Acquired new access token`);
    if (userTokenConfig) {
      console.log(`Update user .npmrc with new access token`);
      const newUserTokenConfig: NpmConfig = {
        ...userTokenConfig,
        value: newToken,
      };
      await updateToken(userNpmrcFilename, newUserTokenConfig);
      await removeLegacyPassword(userNpmrcFilename, tokenConfigName);
      continue;
    }
    if (!userNpmrcExists) {
      logVerbose(`Creating user .npmrc`);
      await writeFile(userNpmrcFilename, "", { encoding: "utf8", mode: 0o600 });
      userNpmrcExists = true;
    }
    console.log(`Add new access token to user .npmrc`);
    await addToken(userNpmrcFilename, tokenConfigName, newToken);
    await removeLegacyPassword(userNpmrcFilename, tokenConfigName);
  }
}

await main().catch((error: unknown) => {
  console.error(
    error instanceof Error ? error.message : "Registry authentication failed",
  );
  process.exitCode = 1;
});
