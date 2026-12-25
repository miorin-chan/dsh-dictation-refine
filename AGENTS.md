# Agent Guidelines

Bundle-specific rules for `@miorin/dsh-dictation-refine`, supplementing the enclosing workspace `AGENTS.md`,
`AGENTS.local.md`, `plugins/AGENTS.md`, and `.agents/skills/`.

## Scope

This bundle refines dictated text using an explicitly selected model.
Leave audio, recognition, insertion, and conflict recovery to the native recorder,
and keep glossary storage and local proofreading outside this bundle.
See the [text interface and profile storage](docs/INTEGRATION.md).

## Documentation and locales

- Read [DESIGN.md](DESIGN.md) before changing product behavior, and index implementation notes
  and verification records in [docs/README.md](docs/README.md).
