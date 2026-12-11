# Contributing to CargoWall Action

Welcome! We're glad you're interested in contributing to CargoWall Action. Whether it's a bug report, feature request, or code contribution, your help is appreciated.

## Getting Started

- **Open an issue first** — Before submitting a large change, open an issue to discuss the approach. This avoids wasted effort and helps align on direction.
- **Small fixes are welcome** — Typo corrections, documentation improvements, and small bug fixes can go straight to a PR.

## Development

This is a TypeScript GitHub Action built with [@vercel/ncc](https://github.com/vercel/ncc). The source lives in `src/` and is compiled to `dist/`.

### Building

```sh
npm install
npm run build
```

The `dist/` directory must be committed — GitHub Actions runs the compiled output directly.

`action.yml` names three bundles, one per phase of the step: `dist/pre`, `dist/main` and `dist/post`. The runner runs the pre step for every job that uses the action, so a bundle missing from the commit fails all of them. It runs no pre step for an action referenced by a local path, which is how this repository's own workflows reference it: `.github/workflows/test-start-phase.yml` runs main's copy instead, so a change to the pre step is exercised there only after it merges. To try one before that, push the branch and point a scratch workflow's `uses:` at its commit.

### Bumping the cargowall version

`CARGOWALL_VERSION` in `src/setup.ts` is pinned alongside `CARGOWALL_DIGESTS`,
the SHA-256 of each published binary. Both must move together — the pinned
digest is the *only* verification setup performs at runtime, so it carries the
provenance story too (the Sigstore attestation's subject is this digest).

```sh
curl -sSL https://github.com/code-cargo/cargowall/releases/download/vX.Y.Z/checksums.txt
```

`.github/workflows/check-digests.yml` downloads the published binaries,
compares them to the pins, and runs `gh attestation verify` on each — on every
push/PR and weekly. A forgotten update, a digest without provenance, or a
tampered release asset is caught in this repo's CI rather than in a consumer's
job.

Recheck what cargowall reads from its environment, at the new pin, against
`src/env.ts`: the allowlist (`JOB_VARS`, `JOB_PREFIXES`), and the names it
lists as what cargowall reads (`CARGOWALL_READS`), which never pass and
which fail the step when the job sets one:

```sh
git grep -o 'env:"[A-Z0-9_,]*"' vX.Y.Z -- 'cmd/*.go' ':!*_test.go'
git grep -n -E 'os\.(Getenv|LookupEnv|Environ)\(|getenv\(' vX.Y.Z -- '*.go' ':!*_test.go'
git grep -n -o -E '"(CARGOWALL|CODECARGO|OTEL|DOCKER|ACTIONS)_[A-Z0-9_]*"' vX.Y.Z -- '*.go' ':!*_test.go'
```

The last catches names read through a helper (`logsFirst(getenv, "OTEL_…")`,
`os.Getenv(envVar)` over a list). `check-digests` fails a pin bump whose
binary's `start --help` names a variable `CARGOWALL_READS` lacks, but not a
direct read or one cargowall needs from the job, which only this recheck
finds.

Every new variable is either a setting, which joins `CARGOWALL_READS` and stays
out, or something cargowall needs from the job (as the proxy, OTLP and
runner-endpoint variables are), which joins the allowlist with a comment
saying why. Also check what the libraries cargowall links read: Go's HTTP
proxy variables, the OTLP exporter's `OTEL_*`, and the trust-store
variables, which stay out.

Recheck `STARTUP_TIMEOUT` in `src/startup.ts` against the new cargowall's
bounded waits on its way to ready; its comment lists them and their sum. It
must stay well above that sum, or the action gives up on a cargowall still
starting within its own limits. Then move `STARTUP_BOUNDS_CHECKED_AGAINST`
to the new version: `src/startup.test.ts` fails until it equals
`CARGOWALL_VERSION`.

### Releasing

The action and the cargowall binary it pins are versioned separately, and the
setup log prints both. Bump `ACTION_VERSION` in `src/version.ts` to the release's
version in the release PR, without an `-rc.N` suffix, and rebuild `dist/`.
`release.yml` refuses to create a release whose tag doesn't match it, and
`check-version.yml` checks a tag pushed by hand.

### Project Structure

- `src/main.ts` — Action entry point
- `src/post.ts` — Post-action cleanup
- `src/setup.ts` — Binary download and setup
- `src/start.ts` — CargoWall process management
- `src/summary.ts` — Audit summary generation
- `action.yml` — Action metadata and input definitions

## Pull Request Guidelines

- Keep PRs focused — one logical change per PR.
- Write a clear title and description. Reference the related issue (e.g., `Fixes #42`).
- Rebase your branch on `main` before submitting.
- Keep commits clean and minimal. Squash work-in-progress commits.
- Run `npm run build` and commit the updated `dist/` directory.

## Developer Certificate of Origin (DCO)

CargoWall is licensed under [Apache 2.0](LICENSE). All contributions must include a DCO sign-off to certify that you have the right to submit the work under this license.

Add a `Signed-off-by` line to each commit message:

```
Signed-off-by: Your Name <your.email@example.com>
```

You can do this automatically with the `-s` flag:

```sh
git commit -s -m "Your commit message"
```

By signing off, you certify the following (from [developercertificate.org](https://developercertificate.org/)):

```
Developer Certificate of Origin
Version 1.1

Copyright (C) 2004, 2006 The Linux Foundation and its contributors.
1 Letterman Drive
Suite D4700
San Francisco, CA, 94129

Everyone is permitted to copy and distribute verbatim copies of this
license document, but changing it is not allowed.

Developer's Certificate of Origin 1.1

By making a contribution to this project, I certify that:

(a) The contribution was created in whole or in part by me and I
    have the right to submit it under the open source license
    indicated in the file; or

(b) The contribution is based upon previous work that, to the best
    of my knowledge, is covered under an appropriate open source
    license and I have the right under that license to submit that
    work with modifications, whether created in whole or in part
    by me, under the same open source license (unless I am
    permitted to submit under a different license), as indicated
    in the file; or

(c) The contribution was provided directly to me by some other
    person who certified (a), (b) or (c) and I have not modified
    it.

(d) I understand and agree that this project and the contribution
    are public and that a record of the contribution (including all
    personal information I submit with it, including my sign-off) is
    maintained indefinitely and may be redistributed consistent with
    this project or the open source license(s) involved.
```

> I certify that I have the right to submit this contribution under the open source license indicated in the file.

Please use your legal name — pseudonyms or anonymous contributions cannot be accepted for DCO purposes.
