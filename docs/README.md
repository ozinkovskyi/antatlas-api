# AntAtlas API — Documentation

Persistent documentation kept outside code comments so it survives sessions and is reviewable later.

## Layout

| Directory | Purpose |
|-----------|---------|
| `investigations/` | Root-cause analyses, "why doesn't this work" exploration findings. One file per topic. |
| `features/` | Feature specs, design docs, verification plans. One file per feature (or a sub-directory for larger work). |

## Related

- **Architecture decisions** → `tasks/adr-NNN-{slug}.md` — captures the *why* behind design trade-offs (rejected alternatives, consequences). Decision-focused.
- **Work tracking** → `tasks/todo.md`, `tasks/lessons.md` — active work items, retrospective lessons.
- **Roadmaps** → `tasks/*-roadmap.md` — future plans not yet started.

## Style

- Keep docs terse (1-2 pages typical). Reviewer's time is the bottleneck.
- Lead with the answer, not the journey.
- Include file paths + line numbers when referencing code.
- Update on change — outdated docs are worse than no docs.
