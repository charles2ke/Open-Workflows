# Security policy

## Supported versions

Security fixes are made on the default branch. Use a currently published
container image and keep the deployment on a maintained Node.js LTS release.

## Reporting a vulnerability

Please report security issues privately through GitHub's private vulnerability
reporting feature when it is available for this repository. If it is not
available, contact the repository maintainers privately rather than posting
exploit details in a public issue.

Open Workflows is a static, browser-based prototype. Workflow data stays in the
visitor's local storage; the server serves page assets and does not execute
workflows or store user data. The `/metrics` endpoint is unauthenticated, so
production operators should restrict it at their ingress or load balancer if
its operational data should not be public.
