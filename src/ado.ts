import { getAccessToken, type AuthOptions } from "./auth.ts";

const adoRegistryDomain = "pkgs.dev.azure.com";
const legacyAdoRegistryDomain = "pkgs.visualstudio.com";

export function parseAdoRegistry(registryUrl: string) {
  const url = new URL(registryUrl);
  if (url.protocol !== "https:") {
    throw new Error("Azure DevOps registry must use HTTPS");
  }
  const pathSegments = url.pathname.split("/").slice(1);
  if (pathSegments.at(-1) === "") pathSegments.pop();
  const pathPrefix = pathSegments.slice(0, -4);
  const [packaging, feed, npm, registry] = pathSegments.slice(-4);
  let apiOrigin: string;

  if (url.host === adoRegistryDomain) {
    if (pathPrefix.length !== 1 && pathPrefix.length !== 2) {
      throw new Error("Invalid Azure DevOps organization/project path");
    }
    apiOrigin = "https://feeds.dev.azure.com";
  } else if (url.host.endsWith(`.${legacyAdoRegistryDomain}`)) {
    if (pathPrefix.length > 1) {
      throw new Error("Invalid legacy Azure DevOps project path");
    }
    const organization = url.host.slice(
      0,
      -`.${legacyAdoRegistryDomain}`.length,
    );
    apiOrigin = `https://${organization}.feeds.visualstudio.com`;
  } else {
    throw new Error("Not supported registry type!");
  }

  if (
    pathSegments.some((segment) => segment === "") ||
    packaging !== "_packaging" ||
    !feed ||
    npm !== "npm" ||
    registry !== "registry"
  ) {
    throw new Error("Invalid Azure DevOps registry path");
  }
  const feedUrl = new URL(apiOrigin);
  feedUrl.pathname = [...pathPrefix, "_apis", "packaging", "feeds", feed].join(
    "/",
  );
  feedUrl.searchParams.set("api-version", "7.1");
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return { registryUrl: url.href, feedUrl };
}

export async function verifyAccessToken(
  registryUrl: string,
  accessToken: string,
): Promise<boolean> {
  const { feedUrl } = parseAdoRegistry(registryUrl);
  if (!accessToken.trim()) return false;

  const response = await fetch(feedUrl, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
      "X-TFS-FedAuthRedirect": "Suppress",
    },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  await response.body?.cancel();

  if (response.status === 401) return false;
  if (response.status !== 200) {
    throw new Error(
      `Access token verification failed: HTTP ${response.status}`,
    );
  }
  return true;
}

export async function getRegistryAccessToken(
  registryUrl: string,
  options: AuthOptions = {},
): Promise<string> {
  const { registryUrl: validatedUrl } = parseAdoRegistry(registryUrl);
  const probe = await fetch(validatedUrl, {
    headers: { "X-TFS-FedAuthRedirect": "Suppress" },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  const tenantId = probe.headers.get("X-VSS-ResourceTenant");
  await probe.body?.cancel();
  if (probe.status !== 200 && probe.status !== 401) {
    throw new Error(`ADO tenant discovery failed: HTTP ${probe.status}`);
  }
  if (
    !tenantId ||
    !/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(
      tenantId,
    ) ||
    tenantId === "00000000-0000-0000-0000-000000000000"
  ) {
    throw new Error(
      "ADO did not identify a Microsoft Entra tenant for this registry",
    );
  }

  return getAccessToken(tenantId, options);
}
