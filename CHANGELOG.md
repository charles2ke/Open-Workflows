# Changelog

Notable changes are recorded here. Entries are grouped under `Unreleased` until
they ship in a versioned release.

## Unreleased

- Reject browser approval decisions for prompts that another tab has advanced.
- Checkpoint server memory at approvals without replaying stale writes over
  newer runs' values.
- **Breaking:** Raise the minimum supported Node.js version from 18.17 to 22.
- Update the container base image from Node.js 24 Alpine to Node.js 26 Alpine.
- Rebuild and publish the container weekly against the current base image.
  Rebuilds can overwrite both commit-SHA and `latest` tags, so deployments and
  rollbacks using those tags may pull different content. Use the published image
  digest for reproducible deployments.
