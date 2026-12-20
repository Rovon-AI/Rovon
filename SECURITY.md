# Security Policy

## Supported Versions

Rovon is currently in **beta**. Security fixes are provided for the latest release line only:

| Version | Supported |
| :--- | :--- |
| Latest beta release (`0.2.x-beta` / `main`) | Yes |
| Older beta releases | No |

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub Issues, discussions, or social media.

Instead, report vulnerabilities privately via GitHub **Security Advisories (Private Vulnerability Reporting)**:

- Open a private report at: https://github.com/Rovon-AI/rovon/security/advisories/new

Please include as much of the following as possible to help us reproduce and triage the issue:

- Rovon version or commit SHA
- Installation method (Docker Compose, `pip`, or source)
- Affected endpoint, feature, or configuration
- Step-by-step reproduction instructions or proof of concept
- Potential impact and any suggested remediation

We will acknowledge your report as soon as possible and coordinate disclosure once a fix is ready.

## Deployment Security Notes

When running Rovon outside a single-user local environment:

- **Change default database credentials**: Replace `POSTGRES_PASSWORD=rovon_dev_password` in `.env` before starting `compose.yaml`.
- **Keep dev auth disabled**: Leave `ROVON_DEV_AUTH_MODE=false` (default) on any shared or network-accessible server.
- **Review public defaults**:
  - Self-registration is enabled by default (`ROVON_ALLOW_REGISTRATION=true`); set it to `false` after creating team accounts on private servers.
  - API documentation (`/docs`, `/redoc`, `/openapi.json`) is enabled by default (`ROVON_ENABLE_DOCS=true`); set it to `false` on internet-facing deployments.
- **Use HTTPS or a VPN**: Do not expose plain HTTP directly to the public internet. Place Rovon behind a TLS-terminating reverse proxy (e.g., Nginx, Caddy) or access it over a VPN (e.g., Tailscale, WireGuard). With `ROVON_COOKIE_SECURE=auto` (default), session cookies enable the `Secure` flag automatically over HTTPS (`X-Forwarded-Proto: https`).
