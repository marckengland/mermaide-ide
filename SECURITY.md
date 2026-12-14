# Security policy

## Report a vulnerability

Report vulnerabilities privately through GitHub's private vulnerability reporting: open the repository's **Security** tab and select **Report a vulnerability**. Don't open a public issue for a security problem.

Include:

- the affected version or commit,
- the steps to reproduce,
- what an attacker could do.

## What happens next

- We acknowledge the report within 3 business days.
- We confirm or rule out the issue, and agree a disclosure date with you. The default is 90 days from the report, or sooner once a fix ships.
- We request a CVE for confirmed issues, publish an advisory with the fix, and credit you unless you'd rather stay anonymous.
- Every fixed security bug gets a regression test in one of the security corpora (listed in `scripts/lib/security-suites.mjs`), so that it can't come back. `npm run dogfood:issues` fails when a fixed security issue has none. A dedicated `evals/security/` suite is planned.

## Supported versions

Until 1.0, only the latest release gets security fixes.
