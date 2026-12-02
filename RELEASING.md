# Releasing `@rovewire-labs/dsh-rovewire`

This repository follows Rovewire's release policy:

- **Identity**: `rovewire-labs` npm Organization (`@rovewire-labs/dsh-rovewire`)
- **Authentication**: OIDC Trusted Publishing (no long-lived `NPM_TOKEN` secrets)
- **Approval**: npm Staged Publishing + maintainer 2FA
- **Attestation**: npm Provenance (`--provenance`)
- **Release cadence**: Explicit release decision only (never auto-published on `main` merge)

Pack the Android distribution with Linux npm (including WSL). The extracted archive must contain an executable `package/bin/relay-probe` with mode `0755`. Native Windows npm can emit mode `0644`, which prevents Android from starting the probe.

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

Because npm Trusted Publisher and Staged Publishing settings live on an existing package's settings page, publish an initial version once using interactive maintainer authentication (2FA):

```bash
mkdir -p bin
sh native/relay-probe/build.sh bin/relay-probe
npm version 0.0.1 --no-git-tag-version
npm publish --access public
```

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
