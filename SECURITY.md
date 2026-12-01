# Security policy

This project is a password vault. Security reports are taken seriously and handled before
other work.

## Reporting a vulnerability

**Do not open a public issue, pull request or discussion for a security problem.**

Report it privately through GitHub's private vulnerability reporting:
<https://github.com/gekophetweb/vault.gekophetweb.nl/security/advisories/new>

Please include:

- what is affected (server, web app, `packages/core` crypto, import/export, deployment files)
- steps to reproduce, or a proof of concept
- the impact as you understand it (for example: vault contents readable by the server,
  account takeover, bypass of 2FA or lockout, team key exposure)
- the commit or release you tested against

You will get an acknowledgement as soon as possible. Once a fix is released, the advisory is
published and you are credited unless you prefer not to be.

## Supported versions

Only the latest release on `main` receives security fixes. Fixes ship as a `hotfix/*` release.

## Scope

In scope:

- the code in this repository (`apps/`, `packages/`, `docker/`)
- the cryptographic design described in `docs/superpowers/specs/`
- the documented deployment in `docs/deploy.md`

Out of scope:

- vulnerabilities in third-party dependencies with no demonstrated impact on this project
  (report those upstream)
- attacks that need an already compromised device or browser of the user
- denial of service by volume, social engineering, and physical attacks
- missing hardening on a self-hosted instance that deviates from `docs/deploy.md`

## Safe harbour

Good-faith research that respects this policy, avoids accessing or changing other people's
data, and does not degrade the service will not be pursued legally.
