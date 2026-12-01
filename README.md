# registry-auth

Authenticate npm with Azure Artifacts. Requires Node.js 22 or later.

## Install

```sh
npm install -g registry-auth
```

## Use

Run from a project whose `.npmrc` contains an Azure Artifacts registry URL.
Your user-level `.npmrc` must also exist (`~/.npmrc`, or `%USERPROFILE%\.npmrc`
on Windows); create an empty file if needed.

```sh
cd /path/to/your/project
registry-auth
npm install
```

When prompted, enter **1** to sign in with your system browser, or **2** to use a
device code from another device (useful over SSH).

Authentication uses Microsoft Entra access tokens instead of creating PATs.
Valid `_authToken` credentials are reused. Existing project `_authToken`
entries are updated in place; otherwise credentials are saved to your user
configuration. Access remains subject to your account's Azure DevOps and feed
permissions.

Access tokens are short-lived, and their lifetime is controlled by Microsoft
Entra ID. npm cannot refresh them itself. Run `registry-auth` before installing
or publishing packages, and again if npm reports an expired token (HTTP 401).
When a cached session is available, the tool attempts silent sign-in before
prompting.

When a new access token is saved, matching legacy `_password` entries for the
same registry in that file are removed after the token is obtained and verified.
This does not revoke existing PATs in Azure DevOps. Tokens in npm configuration
are not encrypted; keep credential files private and out of version control.

Verbose output is disabled by default. Use `registry-auth --verbose` to enable it.
Use `registry-auth --version` (or `-v`) to print the installed version.

## Non-interactive Use

For scripts that must not prompt:

```sh
registry-auth --non-interactive
```

The short form is `registry-auth -N`. The command exits with an error if sign-in
is required. Run `registry-auth --help` to see available options.

## Development

Requires Node.js 24 or later to run tests.

```sh
npm install
npm run build
npm link
npm test
```
