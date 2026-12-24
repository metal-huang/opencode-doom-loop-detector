# Security Policy

## Supported Versions

Security fixes are applied to the latest published release line of `opencode-doom-loop-detector`.

| Version | Supported |
| :--- | :--- |
| Latest (`0.3.x` / `0.4.x`) | Yes |
| Older releases | No |

## Reporting a Vulnerability

Please do not open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately via GitHub Security Advisories for this repository:

- https://github.com/metal-huang/opencode-doom-loop-detector/security/advisories/new

Include:

- Package version and opencode host version
- Steps to reproduce or minimal proof of concept
- Impact assessment (for example, permission bypass, denial of service, or sensitive data exposure)

We aim to acknowledge reports within 7 days and coordinate a fix before public disclosure.

## Privacy & Data-Handling Guarantees

By design, this plugin enforces strict redaction and local-only execution:

- **Zero network I/O**: detection runs purely in-process against tool-call signatures and hashes.
- **No sensitive log fields**: raw shell commands, file paths, URIs, tokens, tool output, and user rejection feedback (`CorrectedError`) are never logged or copied into `doom_loop` permission metadata.
- **Bounded memory**: session caches, signature maps, and line-hash stores are bounded to prevent unbounded memory growth.
