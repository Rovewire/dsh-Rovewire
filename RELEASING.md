# Releasing `@rovewire-labs/dsh-rovewire`

This repository follows Rovewire's release policy:

- **Identity**: `rovewire-labs` npm Organization (`@rovewire-labs/dsh-rovewire`)
- **Authentication**: OIDC Trusted Publishing (no long-lived `NPM_TOKEN` secrets)
- **Approval**: npm Staged Publishing + maintainer 2FA
- **Attestation**: npm Provenance (`--provenance`)
- **Release cadence**: Explicit release decision only (never auto-published on `main` merge)

Pack the Android distribution with Linux npm (including WSL). The extracted archive must contain an executable `package/bin/relay-probe` with mode `0755`. Native Windows npm can emit mode `0644`, which prevents Android from starting the probe.

For a Windows desktop package that does not ship the Android probe, pack with the explicit desktop target:

```bash
npm run pack:desktop
```

It builds `dist/index.js`, runs the desktop manifest checks only (no ELF or executable-mode assertions), and writes the tarball into `dist/`. A plain `npm pack` keeps the Android release path and still fails on Windows by design; do not work around that with `--ignore-scripts`.

## One-Time Setup

### 1. Log in to npm locally (WSL)

Requires Node.js `>=22.14.0` and npm `>=11.15.0` (verified on Node `24` / npm `11.17`).

```bash
npm login
npm whoami
npm profile get
```

Ensure 2FA (`auth-and-writes`) is enabled on your npm account and that maintainers are members of the `rovewire-labs` organization (`https://www.npmjs.com/org/rovewire-labs`).

### 2. Bootstrap the package under `rovewire-labs`

From a clean checkout of the reviewed release commit on Linux or WSL, prepare
and inspect the candidate before touching the registry. The chosen version
must already be in `package.json` and the lockfile; do not re-run `npm version`
with that same version. The native build requires the Android NDK and the Rust
target documented in the [probe build guide](docs/r0-probe-bridge.md#build).

```bash
set -e
npm ci
npm run prepublishOnly
rustup target add x86_64-linux-android
mkdir -p bin
sh native/relay-probe/build.sh bin/relay-probe
archive=$(npm pack --silent)
tar -tvf "$archive" package/bin/relay-probe
tar -tf "$archive" package/dist/index.js package/cordis.patch.yml
```

Check that the probe has mode `0755` in the archive. A maintainer with
organization publishing access can then stage the first candidate for review:

```bash
npm stage publish --access public --tag next
```

Per [npm's staged publishing guide](https://docs.npmjs.com/staged-publishing/),
staging a new package can create a public `0.0.0-stage` placeholder. The staged
candidate is not live until a maintainer reviews it and approves with 2FA.
Verify the package's ownership and latest public versions before moving on.
If the package already exists, skip first-package bootstrap and review the
existing publisher binding rather than creating a placeholder again.

### 3. Configure Trusted Publisher and Staged Publishing on npmjs.com

Open `https://www.npmjs.com/package/@rovewire-labs/dsh-rovewire/access` (Package **Settings**):

1. Under **Trusted Publisher**, select **GitHub Actions** and bind:
   - **Repository owner**: `Rovewire`
   - **Repository name**: `dsh-Rovewire`
   - **Workflow filename**: `release.yml`
   - **Environment**: `npm-publish`
   - Restrict publisher permissions to **Stage-only** and require **2FA** / **Staged Publishing** on the package.
2. Do **not** create or store any long-lived `NPM_TOKEN` in GitHub Secrets.

### 4. GitHub Environment protection

The `npm-publish` Environment on `Rovewire/dsh-Rovewire` requires maintainer review (`kelai141` or `MCMR-JIM`) and restricts deployments to protected branches (`main`).

## Release Workflow

1. **Trigger CI staging**:
   - Either publish a GitHub Release (prereleases stage under `next`; full releases stage under `latest`), or run **Actions -> Release -> Run workflow** (`dist_tag`: `next` or `latest`, `dry_run`: `false`).
   - GitHub Actions authenticates via OIDC and runs `npm stage publish --provenance --tag <dist_tag> --access public`.
2. **Review and approve with 2FA**:
   - Staged versions are not publicly installable until approved.
   - Inspect and approve in npmjs.com (**Staged Packages**) or from your local WSL terminal:

```bash
npm stage list @rovewire-labs/dsh-rovewire
npm stage view <stage-id>
npm stage download <stage-id>   # optional tarball inspection
npm stage approve <stage-id>    # prompts for maintainer 2FA
```
