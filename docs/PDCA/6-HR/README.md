# HR: disagreements between agents

When one agent (Claude, Codex/Astra, agy's Neon, anyone) reviews another's work and reports a finding, and a later agent can't confirm it, the later agent must not quietly drop it. Post it here. Joao decides.

HR is not a PDCA stage. It only records open disputes and Joao's decisions on them.

## Format
Use one file per release, for example `v0.2.1.md`. Number the entries and keep each one short. Write the claim out in full, because the stage file it cites is deleted after the PR is merged.

```markdown
## 1. 4-Check/v0.2.1.md, finding 3
- **Claim** (<agent>): <what was reported>
- **Evidence:** <command, output, file:line, or "none">
- **Position** (<agent>): couldn't reproduce | disagree
- **Evidence:** <what was tried or read>
- **Status:** open
```

## Status
- Every new entry is `open`. Only Joao closes it: replace `open` with `decided (<date>): <decision>`.
- Don't delete a release file while it has an open entry, even after the PR is merged.
