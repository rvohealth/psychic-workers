# Security Policy

## Supported Versions

We currently support the latest version of psychic-workers v2. Our goal is to avoid breaking changes within major versions, facilitating incorporating security patches by updating to the latest minor and patch version within a supported major version.

## Reporting a Vulnerability

To report a vulnerability, please contact us at [psychic-security@rvohealth.com](mailto:psychic-security@rvohealth.com). Once the vulnerability is verified, a patch will be provided. Once the patch is provided, a new version will be published closing the vulnerability. Private contact will resume between the reporter and the code maintainers until the vulnerability is resolved.

## Supply-chain hardening

This package is developed and published with defenses against install-time supply-chain attacks (the Shai-Hulud class of npm worm, which runs from a dependency's `postinstall` and/or publishes a compromised version for maintainers to install before it is noticed):

- **Dependency build scripts are blocked by default.** pnpm 10+ does not run dependency lifecycle scripts; `pnpm-workspace.yaml` keeps an `allowBuilds` allowlist, and every current entry is `false`, so no dependency may run one. Setting an entry to `true` re-opens script execution for that package, so it requires a clear reason.
- **Release-age cooldown.** `pnpm-workspace.yaml` sets `minimumReleaseAge: 4320` (3 days), so freshly-published dependency versions — the window in which most worm-injected releases are caught and unpublished — are not installed. Three days stays under the critical-CVE patch SLA, so routine patching never needs a bypass.
- **pnpm enforces the cooldown.** Every install, including CI's `pnpm install --frozen-lockfile`, applies the policy from `pnpm-workspace.yaml`; there is no separate check. `@rvoh/*` is the only standing exclusion. Changes to `pnpm-workspace.yaml`, `.npmrc`, any pnpmfile or the workflow files are reviewed like any other code change. An urgent third-party patch still inside the cooldown can be taken only as an explicit, exact-version exception that a maintainer approves, never as a dependency override.
- **Registry pinning.** `.npmrc` pins the npm registry so installs cannot be redirected to a malicious mirror.

## Publishing posture

Releases are published to npm by a GitHub Actions workflow, [release.yml](./.github/workflows/release.yml), which runs when a GitHub release is published. It uses npm trusted publishing (OIDC), so no npm token is stored anywhere, and every release carries a signed provenance attestation. The workflow installs from the frozen lockfile and stops before publishing if the `package.json` version does not match the release tag. The steps are in [RELEASING.md](./RELEASING.md).
