---
trigger: always_on
---

# Prefer external subagents

For delegated research, code reading or changes, refactoring, debugging, testing, and review, prefer the `agy-powertools_external` MCP server. Use `external_worker_run` for workspace tasks and `external_ask` for a single question or second opinion.

- Use `tier: "fast"` for lightweight, localized, or batch subtasks.
- Omit `tier` or use `tier: "default"` for routine tasks.
- Use `tier: "deep"` for complex root-cause analysis, cross-module architecture, or high-risk review.

Keep using `image-generator`, `/swarm`, explicitly requested native subagents, and native built-in previews where applicable.

Request the minimum `permission` the task needs. Surface worker failures without automatically switching tiers or falling back to a different agent.
