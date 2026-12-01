# Security Policy

## Trust & Authority Model

DSH Edge Orchestrator enforces strict authority boundaries between controllers, coordinators, and workers (see [docs/06_SECURITY_AND_AUTHORITY.md](docs/06_SECURITY_AND_AUTHORITY.md)):

- **Mandatory TLS**: `FleetClient` and Edge Agents refuse plaintext `http://`, embedded URL credentials, automatic redirects, and disabled certificate verification.
- **Explicit Capability & Program Allowlists**: Workers only execute capabilities and host binaries explicitly granted via `--allow-programs` and `--workspace`.
- **Artifact Integrity & Path Containment**: All artifact transfers verify byte length and SHA-256 checksums; artifact writes reject path traversal, absolute paths, and symlink targets (`O_NOFOLLOW` + `lstat`).
- **Single-Use Dynamic Pairing**: Pairing tokens are time-bounded and single-use.

## Reporting a Vulnerability

If you discover a security issue (e.g., auth bypass, path traversal, command injection, or artifact spoofing):

1. **Do not** open a public issue with exploit details or sensitive tokens.
2. Report privately via GitHub Security Advisories on this repository, or open a minimal contact issue requesting a private channel.
3. Strip all real bearer tokens, TLS private keys, and host paths from logs before sharing.
