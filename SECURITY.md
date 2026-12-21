# Security policy

## Report a vulnerability

[Report vulnerabilities privately on GitHub](https://github.com/rchardx/pi-packages/security/advisories/new).
Do not disclose an unpatched vulnerability in a public issue or pull request.

Include the affected package, commit or nightly snapshot, steps to reproduce,
and the potential impact. Use dummy credentials and redact sensitive information
from logs and screenshots. If a credential was exposed, revoke or rotate it
immediately rather than waiting for a response.

## Scope

We review reports against the latest `main` and the latest nightly snapshot.
Fixes land on `main` and appear in subsequent nightly snapshots. We do not
backport fixes to older commits or snapshots.

Examples of security issues include:

- File access or command execution beyond what the user authorized.
- Exposure of credentials, cookies, or private session data.
- Sending data to external services without authorization.
- Bypassing a documented permission check, confirmation, or isolation boundary.

If an extension performs an operation the user authorized, explain what went
beyond that authorization.

## Coordinated disclosure

Maintainers review reports privately and work with reporters to coordinate
fixes and disclosure. Please agree on a disclosure date with the maintainers
before publishing details. Response and resolution times are not guaranteed.
