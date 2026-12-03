# Contributing to dsh-Rovewire

## Engineering Conventions

- Use English for source code, comments, documentation, pull requests, and atomic Conventional Commits.
- Name branches after a functional goal with a `feat/`, `fix/`, `docs/`, or `chore/` prefix.
- Integrate changes through reviewed pull requests using merge commits.
- Sign off each commit with the Developer Certificate of Origin (`git commit -s`).
- Never commit credentials, machine-local paths, or internal working notes.

## Local Verification

Requirements: Node.js `>=22.14.0` and npm `>=11.15.0` for staged releases.

```bash
npm ci
npm run typecheck
npm test
npm run build
```

Package inspection also needs Linux or WSL and a built Android probe. Follow the preparation steps in [RELEASING.md](RELEASING.md#2-bootstrap-the-package-under-rovewire-labs) before running `npm pack --dry-run`.
