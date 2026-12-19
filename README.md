# Dictation refine

[简体中文](README.zh.md)

Refine each new Qwen transcript automatically or review an unsent draft from any source by hand.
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
The profile setting applies to new Qwen transcripts.
Automatic processing happens before insertion.
You cannot undo just the refinement to recover the original.
You can still review drafts from SenseVoice, cloud recognition, typing or paste manually.

| Mode | What happens |
| --- | --- |
| **Raw** | Keeps the original transcript. This is the default for new profiles. |
| **Rules** | Runs the selected rules locally. An existing enabled cleanup switch maps to this mode. |
| **Apple** | Edits the original with the system model on the DSH host. Requires macOS 26 or later, Swift with Foundation Models and an available model supporting Simplified Chinese. |
| **DSH** | Sends the complete transcript to the provider and model you approve. Network access and charges may apply. |

Chinese hesitations, repeated openings and spaced English initials are enabled by default in **Basic rules**.
Opening fillers and spacing between Chinese and English are optional.
These settings apply only in **Rules** mode.
Manual preview remains independent.

Both model modes receive the original, including commands, numbers, dates and negations.
Set **Maximum wait** to 500–15000 milliseconds (default 3000).
Click **Refresh** beside **Last result** to check what happened.

### Beside the dictation button

With a compatible Qwen build and the native voice control, one spot beside the microphone serves two purposes.

- If the model times out, fails or returns blank text, the original transcript goes into the draft unchanged.
  A refinement button appears only after that insertion.
  Click it to retry just that passage with the same model.
  Success replaces only that passage.
  If the retry fails, you can try again.
- After successful automatic refinement or a retry, a warning appears in that spot only
  for specific changes worth checking.
  Hover, focus or tap it to compare wording such as “do not submit → do submit”.
  Otherwise the spot stays empty.

You can edit or send immediately, even during a retry.
Editing, sending or starting another recording clears the control and prevents late results from changing the draft.
Review important details before sending as warnings can miss changes.
If either text exceeds 4096 UTF-16 code units, refinement still works but no warning appears.

### Provider access

For **DSH**, choose a provider, then a model from its list.
Loading the list may require network access.
Confirm consent when selecting this mode or changing provider or model.
If you previously approved sending filtered text, processing defaults to **Raw** until you approve the new scope.
In every workspace in this profile the provider receives the full original transcript and editing instructions.
Each retry sends that passage again and may incur another charge.
The text may contain sensitive information.
The plugin excludes audio, existing drafts, chat history and glossary entries.
Use **Raw**, **Rules** or **Apple** to keep transcript processing on the DSH host.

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
