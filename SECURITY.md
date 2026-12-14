# Security Policy

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Use GitHub's [Private Vulnerability Reporting](https://github.com/brunotnasc/parley/security/advisories/new) form for this repository so we can triage, fix, and coordinate disclosure safely.

When reporting, include:

- Parley version (`parley --version`) and OS / Node.js version
- Affected surface (MCP tool, CLI command, worktree isolation, config/setup, or provider adapter)
- Minimal reproduction steps and expected vs. actual behavior

## Product Security Model

For Parley's sandbox guardrails, zero-credentials boundary, config trust rules, worktree isolation, and recursion ceiling, see [docs/security.md](docs/security.md).
