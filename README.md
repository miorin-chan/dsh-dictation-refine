# Dictation refine

[简体中文](README.zh.md)

Refine an unsent draft from any input source and apply personal or workspace spellings.
Manual refinement works without a voice engine, microphone or model.

## Refine a draft

Try “呃，我想，我想检查 D S H。” in the composer.
Choose **Refine dictation** to preview “我想检查 DSH。”.
Choose **Apply to draft** and check it before sending.
**Undo cleanup** is available until you edit again.
The plugin never sends a message.

Hesitations, repeated openings, spaced initials and case-only spelling fixes start selected.
Changes to meaning, including dates and negations, require confirmation.
Select aliases and other punctuation fixes individually.
The button stays hidden without suggestions.
The plugin skips attachments, references, common commands, multiline drafts and text longer than 4096 UTF-16 code units.
Reopen a stale preview after changing a draft or its terms.

## Glossary

Open **Plugins → Dictation refine** to manage spellings and optional aliases.
Workspace terms take precedence over personal global entries, then the built-in dictionary.
Disable an inherited entry or restore it later.
The preview selects `github → GitHub` by default and leaves `给特哈布 → GitHub` unchecked.
The four bundled sources cover 845 input forms.
Only an explicit dictionary update contacts the upstream sources.
Drafts and private rules stay local.
See the [third-party notices](THIRD-PARTY-NOTICES.md).

## Automatic cleanup

Automatic cleanup starts off on a new profile.
When an engine calls the optional synchronous text interface at transcription time,
it removes Chinese fillers and repeated openings, and joins spaced English initials before the text reaches your draft.
This step has no preview or undo. It never applies glossary substitutions.
Turn it off to refine the original wording in the draft instead.

Only Qwen calls that interface at transcription time, so automatic cleanup currently works only with Qwen.
Drafts from SenseVoice, cloud recognition, typing or paste can still be refined manually.
Disabling this plugin leaves voice input and its models available.

## Setup

Targets DeepSeek Harness `0.3.0-rc.4` on the `0.3.0` release line.
Run `pnpm install --frozen-lockfile` in the source checkout.
In **Plugins → Add plugin**, select the directory.
When upgrading from the combined package, update Qwen in place first so the old glossary is released.
Dictation refine reuses that storage and imports the old cleanup preference when available.
Explicit choices in Dictation refine take precedence.

Use `npm test`, `npm run check` and `npm pack --dry-run --json` to check a local build.

[Project documentation](docs/README.md)
