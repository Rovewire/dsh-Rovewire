# Release status and maintainer notes (`@rovewire-labs/dsh-rovewire`)

## Checked on 2026-12-03

- Main declares `0.0.1` in [package.json](package.json). It contains the R0 connection and the R1-A Gateway client, Replica, and isolated Web lab; it is no longer the temporary scaffold.
- An unauthenticated check of the [public npm registry](https://registry.npmjs.org/@rovewire-labs%2Fdsh-rovewire) returned HTTP 404. Do not advertise a public install from npm on that evidence. This check did not inspect private stages or publisher settings.
- The [release workflow](.github/workflows/release.yml) builds the Android probe and runs package checks before staging with OIDC. Merging to main does not publish a version.
- The [Web lab's verification record](docs/r1-native-dsh-lab.md#verification-split) does not cover the real Electron application, the real `desktop` profile, or a real cross-device Gateway.

## Maintainer handoff

Use [RELEASING.md](RELEASING.md) as the procedure for first-package preparation,
publisher binding, and later staged releases. Check the current npm organization,
existing stages, and Trusted Publisher configuration with an authorized
maintainer before attempting a release. Do not add a long-lived `NPM_TOKEN`.
For subsequent releases, keep the GitHub Environment approval and the separate
npm 2FA approval.

Pack from Linux or WSL. CI checks the executable mode of the Android probe in
the final archive, the built entry point, and the manifest's Cordis patch
reference. Check those same files in a first-release candidate.
