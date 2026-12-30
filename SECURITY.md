# Security policy

## Supported versions

Security fixes are made on the default branch. Use a currently published
container image and keep the deployment on a maintained Node.js LTS release.

## Reporting a vulnerability

Report security issues through
[GitHub's private vulnerability reporting form](https://github.com/charles2ke/Open-Workflows/security/advisories/new).
This form accepts reports only when private vulnerability reporting is enabled
for the repository. Repository administrators can enable it under **Settings →
Advanced Security → Private vulnerability reporting**. If the form is
unavailable, do not post vulnerability details in a public issue; repository
administrators must enable private reporting or publish an alternative private
contact before reports can be accepted.

Open Workflows is a static, browser-based prototype. Workflow data stays in the
visitor's local storage; the server serves page assets and does not execute
workflows or store user data. The `/metrics` endpoint is unauthenticated, so
production operators should restrict it at their ingress or load balancer if
its operational data should not be public.
