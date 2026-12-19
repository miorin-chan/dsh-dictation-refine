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

Open **Plugins → Dictation refine → Manual refinement → Glossary → Manage** to edit spellings and aliases.
The glossary applies only to manual previews, independently of Qwen processing settings.
Workspace terms take precedence over personal global entries, then the built-in dictionary.
Disable an inherited entry or restore it later.
The preview selects `github → GitHub` by default and leaves `给特哈布 → GitHub` unchecked.
The four bundled sources cover 845 input forms.
Only an explicit dictionary update contacts the upstream sources.
It sends no draft or personal terms.
See the [third-party notices](THIRD-PARTY-NOTICES.md).

## After Qwen transcription

The four modes below require this local build.
The npm release `0.1.0` has a single automatic cleanup switch.
If you use the voice bundle, check which build of each plugin it loads.
Model refinement also requires a Qwen build that supports asynchronous processing.

In **Plugins → Dictation refine → After Qwen transcription**, choose a mode and click **Apply**.
The saved profile setting affects only new Qwen transcripts before insertion.
Automatic edits have no preview or undo.
You can still review drafts from SenseVoice, cloud recognition, typing or paste manually.

| Mode | What happens |
| --- | --- |
| **Raw** | Keeps the original transcript. This is the default for new profiles. |
| **Rules** | Runs the selected rules locally. An existing enabled cleanup switch maps to this mode. |
| **Apple** | Runs the rules, then uses the system model on the DSH host. Requires macOS 26 or later, Swift with Foundation Models and an available model supporting Simplified Chinese. |
| **DSH** | Runs the rules, then sends eligible transcript text to the provider and model you choose. Network access and charges may apply. |

Chinese hesitations, repeated openings and spaced English initials are enabled by default in **Basic rules**.
Opening fillers and spacing between Chinese and English are optional.
Disabled rules do not constrain the model.
When enabled, the spacing rule also runs on model output.

Both model modes handle ordinary Chinese up to 512 UTF-16 code units.
Protected text, such as detected commands, dates or denials, receives rules only.
For **DSH**, choose a provider, then a model from its list.
Loading the list may require network access.
Confirm consent when selecting this mode or changing provider or model.
The plugin sends the current transcript after rules, without audio, chat history or glossary entries.
Use **Raw**, **Rules** or **Apple** to keep transcript processing on the DSH host.

Set **Maximum wait** to 500–15000 milliseconds (default 3000).
If the model times out, fails or returns an edit that fails checks, **Fallback** selects **Raw** or **Rules** (default).
Click **Refresh** beside **Last result** to check what happened.
Disabling this plugin leaves the recognizer and its models available.

## Setup

Targets DeepSeek Harness `0.3.0-rc.4` on the `0.3.0` release line.
Run `pnpm install --frozen-lockfile` in the source checkout.
In **Plugins → Add plugin**, select the directory.
When upgrading from the combined package, update Qwen in place first so the old glossary is released.
Dictation refine reuses that storage and imports the old cleanup preference when available.
Explicit choices in Dictation refine take precedence.

Use `npm test`, `npm run check` and `npm pack --dry-run --json` to check a local build.

[Project documentation](docs/README.md)
