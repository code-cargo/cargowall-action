# CargoWall GitHub Action
[![CI](https://github.com/code-cargo/cargowall-action/actions/workflows/test.yml/badge.svg)](https://github.com/code-cargo/cargowall-action/actions/workflows/test.yml)
[![Check dist](https://github.com/code-cargo/cargowall-action/actions/workflows/check-dist.yml/badge.svg)](https://github.com/code-cargo/cargowall-action/actions/workflows/check-dist.yml)
[![License](https://img.shields.io/github/license/code-cargo/cargowall-action)](LICENSE)
[![GitHub Release](https://img.shields.io/github/v/release/code-cargo/cargowall-action)](https://github.com/code-cargo/cargowall-action/releases)

The official GitHub Action for [CargoWall](https://github.com/code-cargo/cargowall) — an eBPF-based network firewall for GitHub Actions runners that monitors and controls outbound connections during CI/CD runs.

Secure your GitHub Actions workflows with eBPF-based network egress filtering. Prevent supply chain attacks, block data exfiltration, and control outbound connections at the kernel level.

For concepts, architecture, and platform capabilities, see the [main CargoWall repository](https://github.com/code-cargo/cargowall).

## Features

- **eBPF-based filtering**: Uses kernel-level filtering for high performance and reliability
- **Hostname filtering**: Allow/deny based on domain names
  - Subdomains are automatically allowed (i.e. `example.com` would also allow `api.example.com`), with `*`/`**` wildcards when you need tighter control — see [How Hostnames Match](#how-hostnames-match)
  - CNAME chains of allowed hosts are followed transparently — if an allowed host resolves through a moving CDN edge, the chain's target names and IPs are allowed automatically, so you don't have to wildcard churning CDN targets
- **CIDR filtering**: Allow/deny based on IP address ranges
- **DNS tunneling prevention**: Blocks DNS queries for non-allowed domains
- **Docker support**: Automatically configures Docker containers to respect firewall rules
- **Sudo lockdown**: Optionally restrict sudo for the job's user to an allowlist; see [Sudo Lockdown](#sudo-lockdown) for its limits
- **Graceful degradation**: Warns and continues if eBPF is unavailable

## Quick Start

List only the hosts your build needs. GitHub and Actions hosts are already allowed on port 443 — see [Automatically Allowed Traffic](#automatically-allowed-traffic).

```yaml
- uses: code-cargo/cargowall-action@v1
  with:
    allowed-hosts: |
      registry.npmjs.org
```

Everything else is denied by default.

## Usage

### Basic Example

```yaml
name: Secure Build

on: [push, pull_request]

jobs:
  build:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: actions/checkout@v4

      - uses: code-cargo/cargowall-action@v1
        with:
          allowed-hosts: |
            registry.npmjs.org

      - run: npm ci
      - run: npm run build
      - run: npm test
```

> **Note:** The action connects to the [CodeCargo platform](https://www.codecargo.com) by default. For full integration, your job needs these permissions: `id-token: write` (OIDC authentication) and `contents: read`. If `id-token: write` is not granted, the action will warn and continue without API integration. Set `offline: true` to skip API communication entirely.
>
> The action makes **no GitHub API calls** — `actions: read` is not used. Per-step attribution is causal (eBPF process/socket tagging in the cargowall binary) and step names come from the runner's local Worker log: each step that ran, with the runner's id for it (the `GITHUB_ACTION` its processes carry). A cargowall binary that reads those ids names each step's processes by the id it reads from them in the kernel; an older one matches them by time. Steps skipped by `if:` are left out.

### How Hostnames Match

A plain hostname also matches its subdomains, at any depth:

- `example.com` matches `example.com`, `api.example.com`, and `a.b.example.com`

A hostname containing a wildcard matches **only** what the pattern says — it gets no automatic subdomain matching. `*` matches exactly one DNS label, `**` matches one or more:

- `*.example.com` matches `api.example.com`, but **not** `example.com` or `a.b.example.com`
- `**.example.com` matches `api.example.com` and `a.b.example.com`, but **not** `example.com`

These are two different mechanisms, so the plain form is the broader one: `example.com` allows the apex *and* every subdomain, while `*.example.com` excludes the apex. Reach for a wildcard when you want to *exclude* the apex or pin the depth — not as a way to "add" subdomains.

```yaml
- uses: code-cargo/cargowall-action@v1
  with:
    allowed-hosts: |
      *.github.com
      **.ubuntu.com
      registry.npmjs.org
```

### Restricting Ports

An `allowed-hosts` entry allows **all ports** by default. Append `:port` to scope it, and separate multiple ports with `;`:

```yaml
- uses: code-cargo/cargowall-action@v1
  with:
    allowed-hosts: |
      registry.npmjs.org:443
      internal.example.com:443;80
```

The [automatically allowed](#automatically-allowed-traffic) GitHub and Azure service hostnames are always scoped to port 443. This is why adding `github.com` to `allowed-hosts` is not a no-op: it is *broader* than the built-in rule, opening every port rather than just 443.

### With DNS Search Domains

Cloud runners resolve internal hosts through a DNS search domain. A search-domain suffix is stripped before rule matching, and any name ending in one passes the DNS proxy even without a matching hostname rule — useful when the underlying traffic is already governed by a CIDR rule and per-hostname tracking would be wasteful.

**The suffixes for the detected cloud provider are added automatically** — you do not need to configure these:

| Detected environment                | Suffixes added automatically                                         |
|-------------------------------------|----------------------------------------------------------------------|
| AWS                                 | `.compute.internal`, `.ec2.internal`                                 |
| Azure (incl. GitHub-hosted runners) | `.internal.cloudapp.net`                                             |
| GCP                                 | `.google.internal`                                                   |
| Kubernetes (always)                 | `.cluster.local`, `.svc.cluster.local`, `.default.svc.cluster.local` |

Use `search-domains` for suffixes that auto-detection does not cover — a self-hosted runner, a custom internal zone, or GCP's `.c.PROJECT_ID.internal` (omitted above because it requires a metadata lookup):

```yaml
- uses: code-cargo/cargowall-action@v1
  with:
    allowed-cidrs: |
      10.0.0.0/8
    search-domains: |
      .internal.corp.example.com
```

With this configuration:
- A rule for `bastion` also matches `bastion.internal.corp.example.com` (the suffix is stripped before matching).
- Any name ending in a configured suffix passes the DNS proxy even without a matching hostname rule, while explicit deny rules still win.

Each suffix must have at least two labels (`.compute.internal` is valid, `.internal` is not) and cannot be a public suffix (`.com`, `.co.uk`, `.github.io`, … are rejected). `.home.arpa` is accepted: it is on the public suffix list, but nobody can register a name under it.

**The runner's own `resolv.conf` search list is honoured too — for stripping only.** On a host with `search corp.lan`, a stub resolver asks for `myservice.corp.lan` before `myservice`, so that expanded form is judged as `myservice` and a rule for `myservice` covers it. Unlike the suffixes above it grants no resolution bypass — `resolv.conf` is written by DHCP, not by you — so a name under it still needs a matching rule. Public suffixes on the list are ignored, the list is read once when the firewall starts, and it only ever *adds* a form to match: a host suffix never displaces the one your rules already match through a configured or Kubernetes suffix.

This matters most for clients using c-ares (Node's `dns.resolve*`, grpcio, some curl builds), which end their search on the first refused multi-label attempt: without the stripping, an allowed single-label name was unresolvable on any runner with a search list, and every lookup logged a blocked query for a name nobody asked about.

### With Docker Support

CargoWall automatically configures Docker to use its DNS proxy, so hostname filtering works inside containers:

```yaml
- uses: code-cargo/cargowall-action@v1
  with:
    allowed-hosts: |
      docker.io
      docker.com
      registry.npmjs.org

- name: Build Docker image
  run: docker build -t myapp .
```

### Audit Mode

Run in audit mode to log connections without blocking them — useful for understanding your workflow's network dependencies before enforcing rules:

```yaml
- uses: code-cargo/cargowall-action@v1
  with:
    mode: audit
```

A policy fetched from the [CodeCargo platform](#codecargo-platform) replaces `mode`, and `sudo-lockdown` and `sudo-allow-commands` too when the policy sets the sudo lockdown. With one in play, the start step doesn't announce `mode` as the run's mode, and the configuration echo shows it only as the fallback for a run where no policy loads. Once cargowall is ready, the step reports the mode it applies (`Mode: enforce (set by the CodeCargo policy)`) and the sudo lockdown: on, off, or not applied with cargowall's reason. Without a posture record from cargowall that the step can trust, it says the lockdown was not reported instead. So it does when the binary comes from `binary-path` or `source-ref` and the record has no lockdown line, since such a binary may predate the line.

### When the CodeCargo Policy Can't Be Fetched

The action fetches the resolved policy from the [CodeCargo platform](#codecargo-platform) at startup (unless `offline: true`), and `api-failure-mode` decides what happens when that fetch genuinely fails. **This default matters even if you don't use the platform** — see the trade-off note below the table.

```yaml
- uses: code-cargo/cargowall-action@v1
  with:
    api-failure-mode: audit   # default
```

| Value              | Behaviour on a retrieval failure                                                              |
|--------------------|-----------------------------------------------------------------------------------------------|
| `audit` *(default)* | Run in audit mode — log connections, block nothing. The build completes, and the downgrade is warned in the log and recorded for the dashboard |
| `enforce`           | Use this step's own configuration as-is (the behaviour before this input existed)              |
| `fail`              | Lock the runner down to deny-all and fail the step                                             |

> **Trade-off of the `audit` default — read this if you don't use the CodeCargo platform.** A retrieval failure downgrades the run to logging-only, and "retrieval failure" includes runners that can *never* reach `app.codecargo.com` — e.g. self-hosted runners with restricted egress — not just transient outages. On such a runner the firewall would downgrade on **every** run. If your policy lives in this workflow file rather than the CodeCargo platform, set `api-failure-mode: enforce` (keep enforcing this step's config), or `offline: true` (skip the API entirely — also keeps enforcing). Setting `mode:` explicitly has the same effect as `enforce` here, as shown below.

**Only genuine retrieval failures count**: the API being unreachable, a server error, a timeout, or a policy that can't be parsed. These do *not* count and always fall back to this step's configuration, whatever `api-failure-mode` says:

* the repository is not onboarded to CodeCargo (the everyday case for anyone without an account)
* the OIDC token was rejected, or the workflow is missing `permissions: id-token: write`
* the repository is marked inactive

That distinction keeps a **reachable** API's authoritative answers from ever changing your posture: a repo that isn't onboarded gets a 404 and keeps enforcing. It deliberately does not cover an *unreachable* API — that is a retrieval failure, and the trade-off note above applies.

**An explicit `mode` wins over the default.** If you wrote `mode: enforce` yourself, a fetch failure leaves you enforcing rather than downgrading you to audit — you asked for enforcement in so many words. Setting `api-failure-mode` explicitly overrides that:

| `mode`     | `api-failure-mode` | Posture on a retrieval failure |
|------------|--------------------|--------------------------------|
| unset      | unset              | audit                          |
| `enforce`  | unset              | enforce (your config)          |
| `enforce`  | `audit`            | audit                          |
| any        | `fail`             | deny-all lockdown, step fails  |

This input has no effect when `offline: true` or `api-url` is empty.

### With Sudo Lockdown

Enable sudo lockdown so that later steps can't use sudo to disable the firewall. With no allowlist (no `sudo-allow-commands`, and no CodeCargo policy that sets one), the job's steps get no sudo at all:

```yaml
- uses: code-cargo/cargowall-action@v1
  with:
    sudo-lockdown: true
```

See [Sudo Lockdown](#sudo-lockdown) for what an allowlist gives up, and for the lockdown's limits, docker access among them.

### With Config File

For complex configurations, give the job's rules as a JSON file:

```yaml
- uses: actions/checkout@v6   # the file comes from the repository

- uses: code-cargo/cargowall-action@v1
  with:
    config-file: .github/cargowall.json
```

**`.github/cargowall.json`**:
```json
{
  "defaultAction": "deny",
  "rules": [
    { "type": "hostname", "value": "github.com", "action": "allow" },
    { "type": "hostname", "value": "registry.npmjs.org", "action": "allow" },
    { "type": "cidr", "value": "10.0.0.0/8", "action": "allow",
      "ports": [{ "port": 443, "protocol": "tcp" }, { "port": 80, "protocol": "tcp" }] }
  ],
  "steps": [
    { "id": "publish", "rules": [{ "type": "hostname", "value": "npm.pkg.github.com" }] }
  ]
}
```

- **The file is this step's whole configuration.** It holds `rules`, `defaultAction` (deny when omitted), `searchDomains`, `sudoLockdown` (which replaces `sudo-lockdown` and `sudo-allow-commands`, as a policy's does) and `steps`, each step's own allow rules by its workflow `id:`. So it can't be combined with `allowed-hosts`, `allowed-cidrs` or `search-domains`: give those in the file. `mode`, `github-service-hosts` and `azure-infra-hosts` apply as they do without a file, and so do `sudo-lockdown` and `sudo-allow-commands` unless the file sets `sudoLockdown`.
- **A step's rules apply to that step's connections, and only while [L7](#l7-destination-identity) runs.** A step's connections are judged by the job's rules and then by its own. While step rules are on, a step's names resolve for every process in the job, but only its own connections get its rules. They need `tls-sni: observe` or above: with `tls-sni` off, the default, cargowall drops them and every step gets the job's rules alone. The start step warns when that happens, and the job summary's postures table says why. Under `observe`, which drops nothing at L7, a step's allow for a name on a shared edge address lets the step reach that address under any name, as the job's own allows do; under `enforce` or above, only by the names the job's rules or its own allow there. A step is bound to its rules when cargowall sees it start, so a connection it makes in its first moments can get the job's rules alone: a client that retries gets through. A container started while a step runs gets that step's rules, and so does a command a step runs in a container with `docker exec`, which is how each step of a container job runs. Job and service containers start before any step, so their own processes get the job's rules.
- **Every port entry needs a `protocol`:** `tcp`, `udp`, `icmp` or `all`, in lowercase, as in `{ "port": 443, "protocol": "tcp" }`. cargowall skips an entry without one, which leaves the rule on every port, so the step refuses such a file, and an empty `ports` list, which cargowall also reads as every port: leave `ports` out for that. Keys are matched exactly, in camelCase as shown, at every level, and given once; a key cargowall doesn't read, a different case of one it does, or a repeated key is refused, since cargowall would read any of them loosely.
- **A CodeCargo policy replaces it.** When a policy is fetched and loads, the file is neither read nor merged. The file applies when no policy loads: `offline: true`, `skip-policy-fetch: true`, no `api-url`, no OIDC token, or a fetch the API answers with no policy (not onboarded, a rejected token, an inactive repository).
- **A failed fetch keeps its [`api-failure-mode`](#when-the-codecargo-policy-cant-be-fetched)**, a policy cargowall can't load included. Under `audit` the run is downgraded to audit and under `enforce` it keeps this step's mode, each on the file; under `fail` it locks down and reads no local configuration.
- **When the file sets `sudoLockdown`:** with no API in play, the start step announces the file's lockdown, not the input; with one, it notes the file's value as the fallback. Either way, once cargowall is ready and no policy loaded, it reports the lockdown cargowall applied.
- **A file that can't serve fails the step.** Before DNS is touched or cargowall starts, the step refuses a file that's missing, isn't a JSON object, breaks the key or port rules above, or has a rule cargowall would drop or never match: a `type` other than `hostname` or `cidr`, an empty `value`, a job rule whose `action` isn't `allow` or `deny` (a job rule needs one), a step rule whose `action` is anything but `allow` (or left out), or a `defaultAction` other than `allow` or `deny`. These values are lowercase. A hostname rule's `value` must be a name a DNS query can carry: ASCII labels of letters, digits, hyphens and underscores (punycode for an international name), or a whole-label `*` or `**`, separated by single dots, with no leading or trailing dot and one host per rule. An IP address goes in a `cidr` rule, and ports in `ports`. A `sudoLockdown.allowCommands` entry must be a bare absolute path of letters, digits and `._+@/-`, since cargowall drops any arguments and splits entries on commas, and sudoers reads other characters as its own syntax. A file that passes these checks but that cargowall can't load, such as one with a rule whose value it can't parse (an invalid CIDR), fails the step too: [cargowall refuses to start](#cargowall-refused-to-start) on a configuration that doesn't load, whatever `fail-on-unsupported` says.

### Starting Before Other Actions' Pre Steps

An action can have a pre step. The runner runs every pre step before any step's main part, in the order the steps are listed. CargoWall starts in its main step by default, so by then every other action's pre step has run, unfiltered and unrecorded. `start-phase: pre` starts it from its own pre step instead:

```yaml
steps:
  - uses: code-cargo/cargowall-action@<sha>
    with:
      start-phase: pre
      allowed-hosts: |
        registry.npmjs.org

  - uses: some/action-with-a-pre-step@v1   # its pre step is now filtered
  - uses: actions/checkout@v6
```

- **List the CargoWall step first.** Pre steps run in step order, so one listed before CargoWall's has finished before it starts.
- **The inputs are read before any step has run.** They can't depend on an earlier step or on files from checkout, so not on a [`config-file`](#with-config-file) in the repository or a `binary-path` built in the job. The policy from CodeCargo is fetched as usual. The main step reads the inputs again, and fails if one reads differently than it did in the pre step: cargowall would be running with something other than what the workflow says.
- **Reference the action as `owner/repo@ref`.** The runner runs no pre step for an action referenced by a local path. The main step then fails, and starts nothing: other actions' pre steps have already run, so a start there would not be the one asked for.
- **The step's `if:` does not apply to its pre step.** The runner decides a pre step by the action's own condition, which is always.
- **Under `mode: enforce`, later actions' pre steps are blocked from what the rules don't allow**, as their main steps are. What an action downloads in its pre step has to be allowed.
- **A start that fails stops the main steps, not the other pre steps.** The runner runs those whatever came before, and without cargowall they run unfiltered.

It doesn't reach back before the first pre step: the runner's own setup, its download of the job's actions, and the job's container and services all come earlier.

With the default, `start-phase: main`, the pre step does nothing, but every job that uses the action has it:

- **A job lists it**, as "Pre" and the step's name, and lists the post step even when the step itself is skipped by its `if:`.
- **The runner evaluates the step's `with:` for it, before any step has run.** A reference to an earlier step's output is empty that early, which the pre step ignores. An expression that fails on an empty value fails the job there: `fromJSON(steps.hosts.outputs.json)` does, and `fromJSON(steps.hosts.outputs.json || '{}')` doesn't.

### L7 Destination Identity

An L4 verdict allows a destination *IP*. When a hostname rule resolves to a
shared CDN or edge address (Cloudflare, Akamai, Fastly), that `/32` is open to
**every** tenant behind it — an attacker who puts their own domain on the same
CDN reaches an already-allowed IP, and the packet filter cannot tell the two
apart. The L7 layer pins *which* hostname a flow to that IP may reach, reading
the TLS SNI, the HTTP `Host` header, or the QUIC Initial. It never widens an L4
allow; it only narrows one.

`container-egress` and `tls-sni` are inputs of v2 of this action. `@v1` has
neither: a job that sets one there gets the runner's unexpected-input warning
and runs without it. Until v2 has a release tag, pin a commit SHA, as the
examples here do.

It rides cargowall's root-cgroup egress hook, so the two knobs move together:

| `container-egress` | What the cgroup hook does                                                                                   |
|--------------------|-------------------------------------------------------------------------------------------------------------|
| `observe`          | *(default)* Correlates Docker containers and execs to workflow steps and records what it **would** block     |
| `enforce`          | Authoritative for traffic with a local socket (pre-NAT, in socket context); the TC hook stays as a backstop   |

| `tls-sni`        | What the L7 layer does                                                                          |
|------------------|-------------------------------------------------------------------------------------------------|
| `off`            | *(default)* No name is parsed                                                                    |
| `observe`        | Parses the presented name and records what it **would** drop, dropping nothing                   |
| `enforce`        | Drops a flow whose presented name no rule allows — the name alone, so an allowed name still opens any L7-scoped IP |
| `enforce-pinned` | Also drops when the name never resolved to *that* destination through cargowall's own DNS proxy, closing that gap |

**Per-step allow rules need L7.** A step's own rules, from a CodeCargo policy's steps or a [config file](#with-config-file)'s `steps`, apply only with `tls-sni: observe` or above. With `off`, cargowall drops them and every step gets the job's rules alone; the start step warns when that happens.

Roll out observe-first — the `l7_would_block` records in the audit log are how
you find out what enforcement would cost before it costs it. The audit log is
`/tmp/cargowall-audit.json` on the runner, one JSON event per line. The job
summary and the CodeCargo dashboard leave would-block records out, so read them
in a later step of the job, with
`grep '"event_type":"l7_would_block"' /tmp/cargowall-audit.json` say
(`container-egress: observe` writes its own as `cgroup_would_block`):

```yaml
- uses: code-cargo/cargowall-action@<sha>
  with:
    allowed-hosts: |
      github.com
    tls-sni: observe          # measure only; blocks nothing
```

Then, once the would-block set is empty (or understood), turn the drops on.
The enforce rungs require `container-egress: enforce`, because L7 can only
narrow a pass into a drop and there is nothing to narrow while the hook it
rides is still passing everything it would have blocked:

```yaml
- uses: code-cargo/cargowall-action@<sha>
  with:
    allowed-hosts: |
      github.com
    container-egress: enforce
    tls-sni: enforce
```

Worth knowing before you enable it:

- **Scope is port-based.** TCP/443 is read as TLS, TCP/80 as `Host`, UDP/443 as
  QUIC, plus the CDN alternate ports the same shared edges terminate on. Every
  other port stays governed by the L4 verdict alone — `ssh.github.com:22` is
  unaffected.
- **A first flight that names no host is dropped.** Under the enforce rungs,
  at an address an allowed hostname resolved to, these are dropped and recorded
  as `l7_blocked`: TCP/443 that doesn't open with a TLS ClientHello carrying a
  server name (SSH over 443 to `ssh.github.com`, say); TCP/80 that doesn't open
  with an HTTP/1.x request naming a host, in `Host` or in its target; and on
  UDP/443, a QUIC long header in a version cargowall can't read. No rule
  exempts a destination. The alternate ports are lenient: a first flight there
  that isn't the protocol the port is read as is left to the L4 verdict.
- **`container-egress: enforce` applies the policy on every interface.** The TC
  hook filters the one interface it attaches to. The cgroup hook judges each
  connection a process on the runner or in one of its containers opens,
  whichever interface it leaves by, so traffic over a VPN or a second NIC needs
  an allow rule where it needed none before. Loopback and Docker's bridge
  networks stay open: traffic between containers, and between a container and
  the host at an address on such a network, is not this firewall's to govern.
- **`mode: audit` still wins.** Audit mode remains the run's single source of
  "log, never block", so an enforce rung under it records and drops nothing.
- **A new flow costs one retransmit.** The presented name is matched in
  userspace against the live policy, so a new TLS flow is held until the
  verdict lands rather than leaking its first flight.
- **`container-egress` has no `off`.** The action's `--github-action` preset
  raises `off` to `observe`, so the hook cannot be disabled from here.
- **An enforce rung CargoWall can't apply fails the step.** Under an
  enforcing policy, `container-egress: enforce` and the `tls-sni` enforce rungs
  fail closed: if the cgroup hook can't attach, or can't be limited to this
  job's traffic, CargoWall does not start, and the step fails whatever
  `fail-on-unsupported` says, since carrying on would run the job with no
  firewall at all. Under `mode: audit` the hook drops nothing even at
  `enforce`, so losing it only warns, as an `observe` rung does: the run keeps
  the TC hook's L4-only verdict, and the shared-edge hole stays open for that
  run. A runner that fails the action's own eBPF check (see
  [eBPF not supported](#ebpf-not-supported)) is different: CargoWall is never
  started there, so the step follows `fail-on-unsupported`, and under the
  default `false` it warns and the job runs unfiltered, enforce rungs or not.
  Set `fail-on-unsupported: true` where that must fail the job.
- **ARC with `containerMode: dind` needs `shareProcessNamespace: true`** on the
  runner pod for `container-egress: enforce`. dind makes its containers' cgroups
  outside the pod's cgroup, and CargoWall can judge them only when dind's
  processes share its pid namespace. Stock ARC templates don't set it. Without
  it, CargoWall refuses enforce ("the docker daemon's pid is outside our pid
  namespace") and does not start.
- **What the layer leaves open** is listed in cargowall's
  [L7 design](https://github.com/code-cargo/cargowall/blob/main/design-l7.md),
  under "Bare-label SNI" and "Residual risk, stated honestly".

## Inputs

| Input                        | Description                                                                                                                                                                                                                                                                            | Default                                        |
|------------------------------|----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|------------------------------------------------|
| `mode`                       | Enforcement mode: `enforce` (block) or `audit` (log only)                                                                                                                                                                                                                              | `enforce`                                      |
| `start-phase`                | Which of the step's phases starts cargowall: `main`, the step itself, or `pre`, its pre step, ahead of the pre steps of the actions listed after it. See [Starting Before Other Actions' Pre Steps](#starting-before-other-actions-pre-steps)                                          | `main`                                         |
| `allowed-hosts`              | Allowed hostnames, one per line. Matches subdomains, supports `*`/`**` wildcards, and allows all ports unless you append `:port` (`;`-separated for several). See [How Hostnames Match](#how-hostnames-match)                                                                                                       |                                                |
| `allowed-cidrs`              | Allowed CIDR blocks, one per line                                                                                                                                                                                                                                                      |                                                |
| `search-domains`             | Extra DNS search-domain suffixes, one per line — stripped before hostname-rule matching and bypassed for unmatched DNS queries. The detected cloud provider's suffixes are added [automatically](#with-dns-search-domains). Each suffix needs ≥2 labels and cannot be a public suffix. |                                                |
| `github-service-hosts`       | GitHub service hostnames to auto-allow on port 443 (one per line). Replaces the default list rather than adding to it; an empty value is an error                                                                                                                                      | See [defaults](#automatically-allowed-traffic) |
| `azure-infra-hosts`          | Azure infrastructure hostnames to auto-allow on port 443 (one per line), applied only on Azure. Replaces the default list rather than adding to it; an empty value is an error                                                                                                         | See [defaults](#automatically-allowed-traffic) |
| `config-file`                | A JSON file that is this step's whole configuration, used when no CodeCargo policy loads. Not combinable with `allowed-hosts`, `allowed-cidrs` or `search-domains`; see [With Config File](#with-config-file)                                                                          |                                                |
| `fail-on-unsupported`        | Fail if CargoWall can't run here (eBPF unsupported, or startup failed) rather than warn and continue. Enforcement the runner can't apply, including a cargowall that never came up when an enforcing `container-egress` or `tls-sni` rung was asked for, [always fails the step](#cargowall-refused-to-start) | `false`                                        |
| `sudo-lockdown`              | Restrict sudo for the job's user to the allowlist. Allowlisted commands and docker access are outside it — see [Sudo Lockdown](#sudo-lockdown)                                                                                                                                         | `false`                                        |
| `sudo-allow-commands`        | Command paths to allow via sudo when locked, one per line                                                                                                                                                                                                                              |                                                |
| `dns-upstream`               | Upstream DNS server (auto-detected if not set)                                                                                                                                                                                                                                         | auto-detect                                    |
| `interface`                  | Network interface cargowall attaches to (auto-detected if not set), for a runner with more than one uplink                                                                                                                                                                                                                              |
| `cloud-provider`             | The cloud the runner is on: `aws`, `azure` or `gcp`. Auto-detected if not set; set it where the detection can't read the host's DMI, as in some containers. It selects the cloud auto-allows (metadata endpoint, infrastructure hosts, DNS suffixes)                                                                                    |
| `bpf-stats`                  | Collect kernel BPF runtime statistics and log each program's overhead when cargowall stops (a small cost on the whole host while on)                                                                                                                                                                                                    |
| `allow-existing-connections` | Allow pre-existing TCP connections at startup                                                                                                                                                                                                                                          | `true`                                         |
| `binary-path`                | Path to a pre-built cargowall binary. Skips the download, and with it the pinned-digest verification — see [Setup fails downloading the binary](#setup-fails-downloading-the-binary)                                                                                                    |                                                |
| `source-ref`                 | Build cargowall from source at this branch/tag of `code-cargo/cargowall` instead of downloading a release (testing only; no checksum/provenance verification). `binary-path` takes precedence                                                                                           |                                                |
| `debug`                      | Enable debug logging                                                                                                                                                                                                                                                                   | `false`                                        |
| `audit-summary`              | Render the audit summary into the workflow run summary. **Rendering only** — event collection and the CodeCargo API push happen either way; use `offline: true` to stop API communication                                                                                               | `true`                                         |
| `github-token`               | GitHub token used only to retry the binary download authenticated when the anonymous request is throttled — the action makes no other GitHub API calls                                                                                                                                 | `${{ github.token }}`                          |
| `api-url`                    | CodeCargo API URL for audit upload and policy fetch (policy requires GitHub App)                                                                                                                                                                                                       | `https://app.codecargo.com`                    |
| `api-failure-mode`           | Posture when the policy can't be retrieved from the CodeCargo API: `audit`, `enforce`, or `fail`. Only genuine retrieval failures act on it — but an *unreachable* API counts, so the `audit` default affects non-platform repos too. See [When the CodeCargo Policy Can't Be Fetched](#when-the-codecargo-policy-cant-be-fetched)                                               | `audit` (`enforce` if `mode` is set)           |
| `offline`                    | Skip all CodeCargo API communication (audit upload and policy fetch)                                                                                                                                                                                                                   | `false`                                        |
| `skip-policy-fetch`          | Skip only the policy fetch, so the job runs exactly this step's configuration (a fetched policy would replace it) while the audit push still reports the job to the dashboard. Needs `id-token: write` and firewall rules that allow the `api-url` host; `offline: true` wins            | `false`                                        |
| `job-id`                     | Check run ID of the current job (from workflow context by default; override if needed)                                                                                                                                                                                                 | `${{ job.check_run_id }}`                      |
| `container-egress`           | Root-cgroup egress hook posture: `observe` (report what it would block) or `enforce` (authoritative for traffic with a local socket). See [L7 Destination Identity](#l7-destination-identity)                                                                                          | `observe` (from the preset)                    |
| `tls-sni`                    | L7 destination-identity posture: `off`, `observe`, `enforce`, or `enforce-pinned`. The enforce rungs need `container-egress: enforce`. See [L7 Destination Identity](#l7-destination-identity)                                                                                         | `off`                                          |

## Outputs

| Output      | Description                                                                                  |
|-------------|----------------------------------------------------------------------------------------------|
| `supported` | `true` if the eBPF firewall was activated, `false` if it could not be and the action continued anyway (see below) |
| `pid`       | Process ID of the running cargowall instance (unset when `supported` is `false`)             |

`supported` is only meaningful on the paths where the action **continues** — eBPF is unsupported, or startup failed, and `fail-on-unsupported` is `false` (the default), so the step goes green with the firewall inactive. That is the case worth branching on:

```yaml
- uses: code-cargo/cargowall-action@v1
  id: cargowall
- if: steps.cargowall.outputs.supported != 'true'
  run: echo "::warning::CargoWall is not active — egress is unfiltered"
```

Under `start-phase: pre` the main step sets both outputs from what its pre step's start came to, so they read the same either way.

When the step itself fails — `fail-on-unsupported: true`, an invalid input, or a layer the job asked to enforce that the runner can't apply (see [CargoWall refused to start](#cargowall-refused-to-start)) — the action fails without setting outputs, so neither output is readable.

## How It Works

1. **DNS Interception**: CargoWall runs a DNS proxy that intercepts all DNS queries
2. **JIT Rule Updates**: When a hostname is resolved, the resulting IPs are dynamically added to the firewall
3. **eBPF Filtering**: A TC (Traffic Control) eBPF program filters egress traffic based on destination IP and port
4. **Docker Integration**: Docker daemon is configured to use CargoWall's DNS proxy

```mermaid
flowchart LR
    subgraph runner["GitHub Actions Runner"]
        subgraph steps["Workflow Steps"]
            S1["npm ci / docker build / etc."]
        end

        subgraph cw["CargoWall"]
            DNS["DNS Proxy<br/>127.0.0.1:53"]
            BPF["TC eBPF<br/>on eth0"]
            Rules["Rule Engine"]
        end

        S1 -- "DNS query" --> DNS
        DNS -- "resolve & update rules" --> Rules
        Rules -- "allow/deny IPs" --> BPF
        S1 -- "network traffic" --> BPF
    end

    BPF -- "allowed" --> Internet(("Internet"))
    BPF -. "blocked" .-x Denied(("Denied"))
```

## Security Model

### What Gets Blocked

- **Direct IP connections**: Unless the IP is in an allowed CIDR
- **Hostname connections**: Unless the hostname matches an allowed pattern
- **DNS tunneling**: Queries for non-allowed domains are refused at the proxy

### What Gets Allowed

- Traffic to explicitly allowed hostnames and CIDR ranges
- CNAME targets of an allowed host — their names pass the DNS query filter and their resolved IPs are enforced on the origin rule's ports, reassembled even when the DNS chain is split across separate queries. Connection events are attributed to the enabling allowed hostname, with the full CNAME chain shown as a drill-down. Explicit deny rules still win.
- Pre-existing TCP connections established before CargoWall starts (when `allow-existing-connections: true`, the default)

#### Automatically Allowed Traffic

CargoWall automatically allows certain traffic required for the runner and GitHub Actions to function.

**Infrastructure (hardcoded):**

| Traffic                             | Ports  | Why                                                                                 |
|-------------------------------------|--------|-------------------------------------------------------------------------------------|
| `127.0.0.1`                         | 53/UDP | Local processes and containers reach the DNS proxy                                  |
| DNS upstream server                 | 53/UDP | Required for DNS resolution                                                         |
| Docker bridge IP                    | 53/UDP | DNS for containers                                                                  |
| systemd-resolved upstreams          | 53/UDP | Runner DNS infrastructure                                                           |
| Cloud metadata (169.254.169.254)    | 80     | Instance metadata. Added on every runner; a no-op where no metadata service listens |
| `ACTIONS_RUNTIME_URL` host          | 443    | GitHub Actions runtime                                                              |
| `ACTIONS_RESULTS_URL` host          | 443    | GitHub Actions results                                                              |
| `ACTIONS_CACHE_URL` host            | 443    | GitHub Actions cache                                                                |
| `ACTIONS_ID_TOKEN_REQUEST_URL` host | 443    | GitHub Actions OIDC token requests                                                  |
| CodeCargo API host                  | 443    | Policy fetch and audit upload. Skipped when `offline: true`                         |
| IPv6 multicast (ff00::/8)           | All    | Neighbor discovery, required for IPv6                                               |
| ICMPv6 to link-local (`fe80::/10`)  | All    | Stays on the link: no router forwards it                                            |
| ICMPv6 neighbor discovery           | All    | To a destination on the uplink's own link: resolving neighbors and the gateway      |

Other ICMPv6, `ping -6` included, is filtered as ICMP is on IPv4: it passes only to a destination a rule allows ICMP, or every protocol, for.

Loopback traffic in general is never filtered: the TC program attaches only to the primary network interface, and the cgroup egress hook passes loopback, so nothing on `lo` is filtered. The `127.0.0.1` rule above exists so that *other* interfaces' DNS traffic can reach the proxy.

**Azure only** (detected via DMI — this includes GitHub-hosted runners):

| Traffic                          | Ports             | Why                                                                     |
|----------------------------------|-------------------|-------------------------------------------------------------------------|
| Azure wireserver (168.63.129.16) | 53/UDP, 80, 32526 | Azure host agent and runner DNS infrastructure                          |
| Azure wireserver (168.63.129.16) | ICMP              | Runners periodically ping it; allowing it avoids noise in the audit log |

**GitHub service hostnames** (configurable via `github-service-hosts`):

| Hostname                               | Ports | Why                                 |
|----------------------------------------|-------|-------------------------------------|
| `github.com`                           | 443   | Git operations, API                 |
| `api.github.com`                       | 443   | GitHub REST/GraphQL API             |
| `githubapp.com`                        | 443   | GitHub Apps infrastructure          |
| `actions.githubusercontent.com`        | 443   | Actions artifact/cache/log services |
| `release-assets.githubusercontent.com` | 443   | GitHub release asset downloads      |
| `avatars.githubusercontent.com`        | 443   | GitHub user/org avatar images       |
| `github.githubassets.com`              | 443   | GitHub static assets                |

**Azure infrastructure hostnames** (configurable via `azure-infra-hosts`, applied only when running on Azure):

| Hostname                | Ports | Why                                    |
|-------------------------|-------|----------------------------------------|
| `trafficmanager.net`    | 443   | Azure Traffic Manager (DNS routing)    |
| `blob.core.windows.net` | 443   | Azure Blob Storage (Actions artifacts) |

Both lists follow the [subdomain rule](#how-hostnames-match), so `blob.core.windows.net` also covers `<account>.blob.core.windows.net`. Note that `githubusercontent.com` is *not* allowed at the apex — only the three subdomains listed above — so adding the apex to `allowed-hosts` widens your policy to every user-content subdomain, on every port.

Setting `github-service-hosts` or `azure-infra-hosts` **replaces** the corresponding list rather than adding to it; whatever you list is the whole list. Neither can be disabled by setting it to an empty value — that is rejected with an error, because it would silently hand you a different set of defaults rather than turning the feature off.

### The Job's Environment

cargowall binds most of its settings to `CARGOWALL_*` variables, so the action starts it with a named set of variables only, never the job's whole environment. No variable from the workflow's or job's `env:`, from `$GITHUB_ENV`, or from the runner sets a cargowall setting: not the mode, not the policy fetch's target, not the rules, and none that this step's inputs leave at cargowall's default. Every setting comes from an input, the `config-file`, the CodeCargo policy, or cargowall's own default. The token for the policy fetch is the one the action requests for the job, and `cargowall start` gets it in that environment rather than as an argument.

**A job that sets one of cargowall's own variables fails the step.** When the environment carries a variable cargowall would read as its configuration (`CARGOWALL_AUDIT_MODE`, `CARGOWALL_BLOCKED_HOSTS`, `CARGOWALL_SUDO_LOCKDOWN`, `CARGOWALL_API_URL`, `CODECARGO_AUTH_TOKEN` and the rest of what the pinned cargowall reads), the step stops before it starts cargowall or touches the runner's DNS, and names the variables (never their values). The variable would not have reached cargowall, and a step that went on without it could run weaker than the workflow asked for, with no lockdown or deny list say, and look the same. Remove the variable, wherever it is set (the workflow's, job's or step's `env:`, `$GITHUB_ENV`, the runner's own environment), and use the input that covers the setting: `mode`, `tls-sni`, `sudo-lockdown`, `interface`, `cloud-provider`, `bpf-stats` and so on, or the `config-file` for deny rules. The step's own `env:` can't be told from the job's, so it is refused too. A variable set to an empty value is not counted, and neither is an unrelated one such as `CARGOWALL_VERSION`. A setting with no input (`CARGOWALL_SUDO_LOCKDOWN_USER`, `CARGOWALL_STEP_ORDINAL_BASE` and `CARGOWALL_RUNNER_WORKER_PID`) has no channel.

The variables that do reach cargowall can still change what it does at runtime:

- **A proxy the job sets can break the policy fetch.** Under the default `api-failure-mode` (`audit`, unless `mode` is set), a fetch that fails runs the job in audit mode, blocking nothing. Set `api-failure-mode: fail` where a job's environment must not be able to turn enforcement off this way: a failed fetch then locks the run down instead.
- **A runner endpoint the runner leaves unset can be set by the job.** cargowall allows HTTPS to the host each `ACTIONS_*_URL` names. The runner sets `ACTIONS_RUNTIME_URL` for every action step, overriding the job's value, but sets `ACTIONS_CACHE_URL`, `ACTIONS_RESULTS_URL` and `ACTIONS_ID_TOKEN_REQUEST_URL` only when it has them (the last only with `permissions: id-token: write`). Where it doesn't, a value from the job's `env:` or `$GITHUB_ENV` reaches cargowall and adds that allow.

What reaches cargowall from the job:

- the proxy variables, `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY`, upper and lower case, which the policy fetch and OTLP export honour;
- the OTLP export variables, `OTEL_EXPORTER_OTLP_*`, `OTEL_RESOURCE_ATTRIBUTES` and `OTEL_SERVICE_NAME`;
- the runner's endpoints, `ACTIONS_RUNTIME_URL`, `ACTIONS_RESULTS_URL`, `ACTIONS_CACHE_URL` and `ACTIONS_ID_TOKEN_REQUEST_URL`, which it allows;
- the Docker client's variables: `DOCKER_HOST`, `DOCKER_CONTEXT`, `DOCKER_CONFIG` and `HOME` reach the `sudo` that starts cargowall, from whose environment cargowall works out which Docker daemon the job's `docker` uses; `DOCKER_HOST`, `DOCKER_TLS`, `DOCKER_TLS_VERIFY`, `DOCKER_CERT_PATH` and `DOCKER_API_VERSION` also reach cargowall itself, so its own `docker` probe reaches that daemon. The job's `HOME`, `DOCKER_CONFIG` and `DOCKER_CONTEXT` don't, so root's `docker` never loads the job's CLI config or plugins.

The action finds `sudo` on the job's `PATH`, but cargowall itself never gets the job's `PATH`: it runs `systemctl`, `docker` and the sudoers tools as root. Where sudoers sets `secure_path`, as on GitHub's hosted runners, that is cargowall's `PATH`; where it doesn't, the action's fixed one is (`/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/snap/bin`, Ubuntu's `secure_path`). Beside those, cargowall gets only what the action sets from this step's inputs, and the policy fetch's token.

`SSL_CERT_FILE` and `SSL_CERT_DIR` don't reach cargowall, and the step warns by name when the job sets one and cargowall will fetch a policy or export to OTLP. A runner that needs a private CA to reach the CodeCargo API or an OTLP collector, behind a TLS-intercepting proxy say, should install it in the system trust store, which cargowall reads by default: otherwise the policy fetch fails, and under the default `api-failure-mode` the run is audited.

### Sudo Lockdown

When `sudo-lockdown: true`, sudo for the job's user runs only the allowlist: the commands `sudo-allow-commands` lists, or the CodeCargo policy's when the policy sets the sudo lockdown. Anything else, such as `sudo iptables -F`, `sudo pkill cargowall` or `sudo vim /etc/resolv.conf`, is refused:

```yaml
sudo-lockdown: true
sudo-allow-commands: |
  /usr/bin/apt-get
```

That is the whole guarantee: sudo, for the job's user, runs only the allowlist. Its main limits:

- **Each allowlisted command is a grant outside the guarantee.** Whatever an allowed command can do as root, any later step can do. A package manager such as `apt-get` (as above) and `docker` each give root to whoever can run them through sudo, so allowlisting either gives the job's steps root, and with it the means to disable the firewall.
- **Docker access is outside the lockdown.** The lockdown removes the user from the `docker` group, but that reaches only logins after it. The job's steps inherit the runner's groups and keep docker access for the whole job, and access to the docker socket is root-equivalent on the host. When cargowall can tell which credentials the job's steps run with, it logs a warning if they can still write `/var/run/docker.sock` or the socket the runner's `DOCKER_HOST` names, or if that `DOCKER_HOST` is a network address, which no group restricts. The warning is a line in cargowall's log (`/tmp/cargowall.log`, shown in the job summary's CargoWall Process Log unless `audit-summary: false`). It shows as an annotation only when the action prints that part of the log (the post step prints its last 50 lines), so don't count on one. No warning doesn't mean no docker access.
- **Some hosts get a weaker lockdown.** Where sudo reads another policy source, cargowall leaves the lockdown in place with a warning and the guarantee is weaker. Where `/etc/sudoers` can't be amended, it falls back to its `sudoers.d` file alone, with a warning, only if `/etc/sudoers` still ends by including `sudoers.d` (and sudo-rs isn't reading a file of its own); otherwise the lockdown doesn't come up. cargowall's design.md lists these cases. They don't arise on stock runner images.

A lockdown that doesn't come up fails the step whenever the run enforces: under an enforcing CodeCargo policy, or under `mode: enforce` (the default) when no policy loads (offline, `skip-policy-fetch`, or a fetch that loaded none) and the run isn't downgraded to audit; see [CargoWall refused to start](#cargowall-refused-to-start). Under audit it only warns, and the job summary lists it among the postures not applied.

### Binary Verification

The cargowall binary is pinned to a version *and* a SHA-256 digest baked into
each release of this action, so pinning the action by tag or SHA pins the
binary too. At runtime, setup downloads the binary and checks it against the
pinned digest — nothing served alongside the binary is trusted, and a
substituted asset fails the check regardless of what the download host claims.

Build provenance is verified where the pin is made, not in every job: the
Sigstore attestation's subject *is* the binary's SHA-256, so a byte-for-byte
match with the pin proves the same artifact the attestation signs. The
`check-digests` CI workflow downloads the published binaries, verifies each
against the pin, and runs `gh attestation verify` on each, requiring the
signature of cargowall's release workflow run from `main` or a `release/v*`
branch — on every change
and on a weekly schedule — so an unattested or tampered release asset fails in
this repository's CI, never in your job.

## Runner Compatibility

| Runner Type                   | eBPF Support | Notes                            |
|-------------------------------|--------------|----------------------------------|
| GitHub-hosted (ubuntu-latest) | Yes          | Full support with sudo           |
| GitHub-hosted (ubuntu-22.04)  | Yes          | Full support with sudo           |
| GitHub-hosted (ubuntu-24.04)  | Yes          | Full support with sudo           |
| Self-hosted Linux             | Yes          | Requires kernel 5.x+ and CAP_BPF |
| GitHub-hosted macOS           | No           | macOS doesn't support eBPF       |
| GitHub-hosted Windows         | No           | Windows doesn't support eBPF     |

## Troubleshooting

### eBPF not supported

If you see warnings about eBPF not being supported:

1. Ensure you're using a Linux runner (`ubuntu-latest`)
2. The action runs with `sudo` which is required for eBPF
3. Check kernel version with `uname -r` (need 5.x+)

### CargoWall refused to start

The step fails with "CargoWall refused to start" when the job asked for
enforcement this runner can't give, or when the configuration this step gave
CargoWall doesn't load. It fails whatever `fail-on-unsupported` says: carrying
on would run the job with no firewall at all. The reason names the layer, or
the configuration:

- **A configuration that did not load:** CargoWall can't read the
  [`config-file`](#with-config-file), or, without one, an `allowed-hosts`,
  `allowed-cidrs` or `search-domains` entry, such as `https://github.com` or
  `github.com:443/tcp`. The reason names the file or the entry and what is
  wrong with it. Fix it; this fails under `mode: audit` too, since no mode
  can apply a configuration that isn't there.

- **CargoWall never came up, and this run asked to enforce
  `container-egress` or a `tls-sni` rung under `mode: enforce`:** the launcher
  exited, cargowall died, or it wasn't ready when the startup wait ran out
  (the step stops it), without saying why (a
  `binary-path` or `source-ref` build that predates the flag rejects it this
  way, as does a `sudo` that can't run). The error names the flags. It fails
  the step as cargowall's own refusal would, whatever `fail-on-unsupported`
  says; an `observe` rung, or any rung under `mode: audit`, only warns.

- **`--container-egress=enforce`, or a `--tls-sni` enforce rung, when the
  policy enforces:** the cgroup hook couldn't attach, or couldn't be limited
  to this job's traffic. On ARC with `containerMode: dind`, set
  `shareProcessNamespace: true` on the runner pod. Otherwise lower the input
  to `observe`.
- **`--dns-redirect=true`, when the policy enforces:** the DNS redirect
  doesn't cover all the DNS it should. Without it, DNS from any resolver not
  pointed at CargoWall goes around it, and allowed hostnames are blocked on
  bare IPs. The reason says which part is missing:
  - The kernel couldn't take the redirect, an nftables table, usually because
    nf_tables or its NAT support is missing.
  - The proxy couldn't listen on `[::1]:53`, so IPv6 DNS would go around it.
    That counts wherever another process holds the port, such as a local
    resolver bound to `[::]:53`. Free the port or move that resolver. Any
    other failure there counts only on a runner with an IPv6 address on any
    interface besides loopback, link-local ones included. One such failure is
    loopback having no IPv6 address.
  - The proxy couldn't hold one of the addresses it listens on for container
    DNS, `169.254.0.53` or `fd97:d1fb:f215::53`. Either another process holds
    port 53 there, or CargoWall refused the address: it is already an
    interface's address, a route more specific than the generic one sends it
    out a link, or it is the DNS upstream. This counts only where Docker could
    be present: a Docker socket or a bridge.
- **`--sudo-lockdown=true`, when the policy enforces:** the sudo lockdown,
  asked for by the `sudo-lockdown` input, the CodeCargo policy or the config
  file, didn't
  come up, so the job would run with the runner's sudo unchanged. Either it
  couldn't be applied, a check once it was in place saw sudo still run a
  command the allowlist doesn't name as root, or the job's steps run as root,
  which no sudo lockdown can restrict, or as a user CargoWall can't tell.

The same refusal can come after the step has passed. When the Docker daemon is
still starting as CargoWall starts, `container-egress: enforce` is decided once
the daemon answers. If its containers turn out to be beyond the hook's reach,
CargoWall carries on: the cgroup hook still judges the job's own traffic, and
the TC hook judges the containers' traffic by the run-wide policy. The job's
post step then fails with "CargoWall refused --container-egress mid-job". The
fixes are the same as above.

The post step can only fail on what CargoWall has decided by the time it runs.
A daemon still undecided then passes the job with `container-egress` shown as
applied. That's one that came up in the job's last seconds, or one that sends
CargoWall its events but never answers CargoWall's queries about the daemon
itself.

### DNS resolution fails

If DNS queries are timing out:

1. Check that `dns-upstream` is reachable
2. Verify the allowed hosts include your required domains
3. Enable `debug: true` to see detailed logs

### Docker containers can't reach allowed hosts

1. Ensure Docker is running before the action
2. CargoWall automatically configures Docker DNS
3. Check `/etc/docker/daemon.json` was updated

### Setup fails downloading the binary

A failure in the `CargoWall Setup` group — `socket hang up`, `HTTP 503`, or
`Failed to download https://github.com/...` — happens **before the firewall
starts**, so nothing was blocked. The message is a plain network failure
fetching the release asset from GitHub's CDN, not a policy decision. (The
"CargoWall firewall is active" annotation on the same run comes from other
jobs; annotations are aggregated per run.)

The action downloads a single asset — the binary — with five attempts and
backoff, and logs every retry —
so a blip that recovered is visible in the log rather than silent. If asset
delivery is degraded for longer than that, vendor the binary and skip the
download entirely with `binary-path`. Fetch the version the action pins, its
`CARGOWALL_VERSION` in `src/setup.ts` at the action ref you use: that's the one
tested with that action ref. Whatever the version, the start step can't tell
which one `binary-path` runs, so it reports the sudo lockdown as on, not
applied, or not reported, never as off.

```yaml
- name: Fetch cargowall
  run: |
    gh release download "$CARGOWALL_VERSION" \
      --repo code-cargo/cargowall \
      --pattern "cargowall-linux-${ARCH}" \
      --output "$RUNNER_TEMP/cargowall"
    gh attestation verify "$RUNNER_TEMP/cargowall" --repo code-cargo/cargowall \
      --cert-identity-regex '^https://github\.com/code-cargo/cargowall/\.github/workflows/release\.yml@refs/heads/(main|release/v[0-9]+)$'
  env:
    GH_TOKEN: ${{ github.token }}
    ARCH: ${{ runner.arch == 'ARM64' && 'arm64' || 'amd64' }}
    CARGOWALL_VERSION: <the action's CARGOWALL_VERSION>

- uses: code-cargo/cargowall-action@v1
  with:
    binary-path: ${{ runner.temp }}/cargowall
```

Pair it with `actions/cache` to make the download a cold-start-only cost:

```yaml
- id: cache
  uses: actions/cache@v4
  with:
    path: ${{ runner.temp }}/cargowall
    key: cargowall-<the action's CARGOWALL_VERSION>-${{ runner.arch }}

- if: steps.cache.outputs.cache-hit != 'true'
  run: gh release download "$CARGOWALL_VERSION" --repo code-cargo/cargowall --pattern "cargowall-linux-${ARCH}" --output "$RUNNER_TEMP/cargowall"
  env:
    GH_TOKEN: ${{ github.token }}
    ARCH: ${{ runner.arch == 'ARM64' && 'arm64' || 'amd64' }}
    CARGOWALL_VERSION: <the action's CARGOWALL_VERSION>

# Unconditional: a cache entry is writable by any workflow in the repository,
# so the restored binary needs verifying just as much as a fresh download.
- run: >-
    gh attestation verify "$RUNNER_TEMP/cargowall" --repo code-cargo/cargowall
    --cert-identity-regex '^https://github\.com/code-cargo/cargowall/\.github/workflows/release\.yml@refs/heads/(main|release/v[0-9]+)$'
  env:
    GH_TOKEN: ${{ github.token }}

- uses: code-cargo/cargowall-action@v1
  with:
    binary-path: ${{ runner.temp }}/cargowall
```

`binary-path` skips the action's own pinned-digest verification — the binary is
used as given — so verify it yourself as above.

## CodeCargo Platform

Don't want to manage policies in workflow YAML? Sign up for the [CodeCargo platform](https://www.codecargo.com) to create and assign CargoWall policies from a centralized dashboard — with hierarchical overrides at the org, repo, workflow, and job level. Just keep this action in your workflow and manage everything else from the UI.

## Documentation

* [CargoWall documentation](https://docs.codecargo.com/concepts/cargowall)
* [CargoWall repository](https://github.com/code-cargo/cargowall) — architecture, concepts, and how it works
* [CodeCargo platform](https://www.codecargo.com) — centralized policy management and enterprise features

## License

Apache 2.0 - See [LICENSE](LICENSE) for details.

## Contributing

This action is part of the [CodeCargo](https://github.com/code-cargo) project. Issues and PRs welcome!
