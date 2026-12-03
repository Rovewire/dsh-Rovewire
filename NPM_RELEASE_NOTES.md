# Release Status & Maintainer Notes (`@rovewire-labs/dsh-rovewire`)

This note records the current state of the npm release setup and key operational details so maintainers do not miss required bootstrap steps or break OIDC / Staged Publishing behavior when formal releases begin.

---

## Current Status (2026-11-28)

### GitHub (`Rovewire/dsh-Rovewire`)

- **Repository state**: Infrastructure scaffold is merged on `main` (`version: 0.0.0` with temporary placeholder code).
- **Branch protection (`main`)**: Requires a pull request (at least 1 review, dismiss stale reviews) and passing `verify (22.14.0)` and `verify (24)` checks (`strict: true`); force pushes and branch deletions are disabled (`enforce_admins: false`).
- **Environment (`npm-publish`)**: Configured with `kelai141` and `MCMR-JIM` as reviewers (`prevent_self_review: false`, any one maintainer can approve) and restricted to protected branches (`main`).
- **Secrets**: No `NPM_TOKEN` secret is configured (long-lived publish tokens are disallowed).
- **Workflow verification**: `Release` workflow (`.github/workflows/release.yml`) has been verified with `workflow_dispatch` (`dry_run: true`, `dist_tag: next`); no tarball has been uploaded to npm yet.
- **Dependabot**: Enabled weekly. Note that major TypeScript upgrades (e.g. `7.x`) may fail `ci.yml` and should not be merged without explicit compatibility verification.

### npm Registry (`rovewire-labs`)

- **npm Organization**: `rovewire-labs` (`rovewire` was already taken on npmjs.com).
- **Package name**: `@rovewire-labs/dsh-rovewire` (`publishConfig.access = "public"`).
- **Pending one-time setup**: The package has **not** been published to npm yet. Because npmjs.com only exposes **Trusted Publisher** and **Staged Publishing** settings after a package exists, **OIDC Trusted Publishing and Staged Publishing are not bound on npmjs.com yet**.

---

## Checklist & Pitfalls Before First Real Release

### 1. Remove temporary scaffold files first

Before preparing an actual release, remove or replace the temporary build-simulation placeholders:

- `src/index.ts` (`TEMPORARY_SCAFFOLD = true`)
- `tests/index.test.ts`
- The `Temporary Scaffold Files` section in `README.md`

Never publish the `0.0.0` temporary scaffold to `latest`.

### 2. Bootstrap the package once with interactive 2FA

OIDC Trusted Publishing cannot create a brand-new package on npm from scratch. For the very first publish:

1. Confirm maintainer authentication and 2FA (`auth-and-writes`) locally:
   ```bash
   npm login
   npm whoami
   npm profile get
   ```
2. Merge an actual initial release version (e.g., `0.1.0-next.0` for staging or `0.1.0`) via PR to `main`.
3. Run one interactive 2FA publish locally from `main`:
   ```bash
   npm publish --access public            # initial public release
   # or, if seeding under a prerelease tag:
   npm publish --access public --tag next
   ```
4. Verify on npmjs.com that `@rovewire-labs/dsh-rovewire` is owned/managed by the `rovewire-labs` organization and collaborators have the expected team access.

### 3. Immediately bind OIDC Trusted Publishing and Staged Publishing on npmjs.com

Open `https://www.npmjs.com/package/@rovewire-labs/dsh-rovewire/access`:

1. Under **Trusted Publisher → GitHub Actions**, configure exact case-sensitive values:
   - **Repository owner**: `Rovewire`
   - **Repository name**: `dsh-Rovewire` (capital `R`)
   - **Workflow filename**: `release.yml`
   - **Environment**: `npm-publish`
   - Restrict publisher mode to **Stage-only** if prompted.
2. Enable **Staged Publishing + 2FA approval** on the package.
3. Do **not** create bypass-2FA or long-lived npm tokens.

### 4. Operational details & workflow invariants to preserve

- **Merging to `main` never auto-publishes**: PR merges only run `.github/workflows/ci.yml`. Releases require either publishing a GitHub Release (`prerelease` → `next`, full release → `latest`) or running **Actions → Release → Run workflow** with `dry_run: false`.
- **Two-gate approval per release**:
  1. **GitHub**: Approve the `npm-publish` Environment deployment gate (`kelai141` or `MCMR-JIM`).
  2. **npm**: CI runs `npm stage publish --provenance`, which only queues the version privately. A maintainer must approve it with **2FA** in npmjs.com (**Staged Packages**) or locally:
     ```bash
     npm stage list @rovewire-labs/dsh-rovewire
     npm stage view <stage-id>
     npm stage download <stage-id>   # optional inspection
     npm stage approve <stage-id>    # prompts for 2FA and publishes live
     ```
- **Do NOT add `registry-url` to `actions/setup-node@v4` in `.github/workflows/release.yml`**: `setup-node` writes `//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}` into `.npmrc` whenever `registry-url` is set, which causes npm 11 OIDC Trusted Publishing to fail when `NODE_AUTH_TOKEN` is intentionally unset.
- **Keep `permissions.id-token: write` and Node 24 (`npm >= 11.15.0`)** in `.github/workflows/release.yml` so OIDC and `npm stage publish --provenance` stay functional.
