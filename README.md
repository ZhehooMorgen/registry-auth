# registry-auth

Cross-platform CLI to authenticate `.npmrc` with Azure Artifacts using Microsoft Entra ID access tokens—no PATs, no Azure CLI, no `vsts-npm-auth`.

Requires **Node.js 22+**.

## Quick Start

Install globally:

```sh
npm install -g registry-auth
```

Run from a project whose `.npmrc` defines an Azure Artifacts registry URL (your user `.npmrc` is created automatically if it doesn't exist):

```sh
cd /path/to/your/project
registry-auth
npm install
```

When sign-in is required, choose a login method:

- **1** — System browser
- **2** — Device code (useful over SSH or on headless machines)

## Options

| Flag                      | Description                                                         |
| ------------------------- | ------------------------------------------------------------------- |
| `-N`, `--non-interactive` | Fail instead of prompting when silent sign-in cannot obtain a token |
| `--verbose`               | Print verbose progress logs                                         |
| `-v`, `--version`         | Print the installed version                                         |
| `-h`, `--help`            | Show CLI help                                                       |

Example for scripts or automation:

```sh
registry-auth --non-interactive
```

## Good to Know

- **Entra access tokens instead of PATs.** Tokens are stored as `_authToken` and remain subject to your Azure DevOps and feed permissions.
- **Short-lived credentials.** Access token lifetime is managed by Microsoft Entra ID, and npm cannot refresh tokens automatically. Re-run `registry-auth` whenever you see `HTTP 401`; if a cached session is available, it refreshes silently without prompting.
- **Reuse and file selection.** Valid `_authToken` entries are reused as-is. Expired project-level `_authToken` entries are updated in place; otherwise, tokens are written to your user `.npmrc`.
- **Legacy PAT cleanup.** After a new access token is acquired and verified, matching `_password` entries for that registry in the updated file are removed. Existing PATs in Azure DevOps are not revoked.
- **Keep credentials private.** Tokens in `.npmrc` are stored as plain text; never commit credential files to version control.

## Development

Running tests requires **Node.js 24+**.

```sh
npm install
npm run build
npm link
npm test
```
