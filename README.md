# dsh-Rovewire

First-party DSH Mobile plugin (`@rovewire-labs/dsh-rovewire`) for [Rovewire](https://github.com/Rovewire/Rovewire).

> Status: Repository infrastructure scaffold only. Formal plugin implementation will start once `Rovewire` core interfaces and R0/R1 fixtures settle.

## Temporary Scaffold Files

The following files exist **strictly as temporary placeholders** to exercise `typecheck`, `test`, `build`, `npm pack --dry-run`, and CI/staging simulation. **Remove and replace them when formal package implementation begins:**

- `src/index.ts` — Temporary TypeScript entry placeholder (`TEMPORARY_SCAFFOLD`)
- `tests/index.test.ts` — Temporary smoke test for CI verification

## Scripts

- `npm run typecheck` — Run TypeScript type checking across `src/` and `tests/`
- `npm test` — Compile and execute tests with `node --test`
- `npm run build` — Emit ES modules and declarations into `dist/`
- `npm run clean` — Remove `dist/` and `.test-dist/`
- `npm pack --dry-run` — Inspect files included in the published npm tarball

## Related Repositories

- [Rovewire/Rovewire](https://github.com/Rovewire/Rovewire) — Core protocol, experiments, and runtime
- [Rovewire/Rovewire-plan](https://github.com/Rovewire/Rovewire-plan) — Product roadmap, DSH Mobile integration plan, and joint acceptance criteria

## Documentation

- [CONTRIBUTING.md](CONTRIBUTING.md) — Development workflow, branching, Conventional Commits, and DCO sign-off
- [RELEASING.md](RELEASING.md) — npm Organization bootstrap, OIDC Trusted Publishing, and Staged Publishing + 2FA workflow
- [NPM_RELEASE_NOTES.md](NPM_RELEASE_NOTES.md) — Current setup status, pending bootstrap steps, and release pitfalls checklist

## License

Licensed under the [Apache License 2.0](LICENSE).
