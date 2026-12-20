# Dictation refine

[简体中文](README.zh.md)

Refine a dictation on demand with Qwen, SenseVoice or cloud recognition.
Qwen also supports automatic refinement.
Sideby Note and ACP editors built with the shared dictation component follow the same settings.
You can also preview edits to an unsent draft from any source.
Draft previews work without a voice engine, microphone or model.

## Refine a draft

Try “呃，我想，我想检查 D S H。” in the composer.
Choose **Refine draft** on the right of the composer to preview “我想检查 DSH。”.
Choose **Apply to draft** and check it before sending.
Undo and redo are available until you edit again.
The plugin never sends a message.

Hesitations, repeated openings, spaced initials and case-only spelling fixes start selected.
Changes to meaning, including dates and negations, require confirmation.
Select aliases and other punctuation fixes individually.
The button stays hidden without suggestions.
The plugin skips attachments, references, common commands, multiline drafts and text longer than 4096 UTF-16 code units.
Reopen a stale preview after changing a draft or its terms.

## Glossary

Open **Plugins → Dictation refine → Terms and corrections → Glossary → Manage** to edit spellings and aliases.
The native composer uses the same local glossary for automatic refinement, on-demand refinement and draft previews.
The model receives neither the glossary nor recent prompts.
Workspace terms take precedence over personal global entries, then the built-in dictionary.
Disable an inherited entry or restore it later.
The preview selects `github → GitHub` by default and leaves `给特哈布 → GitHub` unchecked.
The four bundled sources cover 845 input forms.
Only an explicit dictionary update contacts the upstream sources.
It sends no draft or personal terms.
See the [third-party notices](THIRD-PARTY-NOTICES.md).

## After dictation

The modes below require this local build.
The npm release `0.1.0` has a single automatic cleanup switch.
If you use the voice bundle, check which build of each plugin it loads.
If you use Qwen, model refinement requires a build that supports asynchronous processing.

Choose a mode in **Plugins → Dictation refine → After dictation**.
Selecting **Raw**, **Rules** or **Apple** saves immediately.
Switches also save immediately unless DSH needs your consent.
New dictations use the last saved settings until the change succeeds.
You can still review typed and pasted drafts manually.

| Mode | What happens |
| --- | --- |
| **Raw** | Keeps the original transcript. This is the default for new profiles. |
| **Rules** | Runs the selected rules locally with Qwen. An existing enabled cleanup switch maps to this mode. |
| **Apple** | Edits the original with the system model on the DSH host. Requires macOS 26 or later, Swift with Foundation Models and an available model supporting Simplified Chinese. |
| **DSH** | Sends the complete transcript to the provider and model you approve. Network access and charges may apply. |

**Apple** appears only when the DSH host runs macOS, including when you connect remotely.
If the system model is unavailable on a Mac, the settings show why.
On other systems, a profile set to **Apple** uses **Raw** until you choose another mode.
If you move it back to a Mac without changing the setting, it keeps the original Apple selection.

Chinese hesitations, repeated openings and spaced English initials are enabled by default in **Basic rules**.
Opening fillers and spacing between Chinese and English are optional.
These settings apply only in **Rules** mode.
Manual preview remains independent.

With Qwen, **Apple** and **DSH** share the **Refine automatically** switch.
It starts on, including for existing model users.
With it on, the model refines each transcript before insertion.
Turn it off to keep the selected model and insert the original immediately.
The model runs only when you click the refinement button.
The switch has no effect on **Raw** or **Rules**.

Each model call uses the original, including commands, numbers, dates and negations.
Set **Maximum wait** to a whole number from 500 to 15000 milliseconds (default 3000).
Press Enter or leave the field to save a valid value.
Click **Refresh** beside **Last result** to check what happened.

### Refine, undo and redo beside the microphone

With other speech engines, choose a model and **Refine automatically** stays off and disabled.
The original goes into your draft immediately.
Press the button beside the microphone to refine it.
If you previously selected **Rules**, you will see **Raw** instead.
Switching engines alone preserves your settings for when you return to Qwen.

The native composer limits refinement to the latest dictation.
Update both Qwen and Dictation refine to check for local corrections even when the model returns the original.

| Chinese dictation | Result |
| --- | --- |
| 把当前绘画移到侧边栏 | Corrects 绘画 to 会话 (session). Undo restores the original. |
| 把我的绘画改个名字 | Keeps the wording. Choose **会话？** to use 会话 or keep 绘画. Escape leaves the choice open for later. |
| 把这幅绘画移到画布上 | Keeps 绘画 (painting) without a suggestion. |

For several suggestions, choose **Review suggestions for this dictation** and select individual changes.
Choose **Keep as is** to dismiss the remaining suggestions.
Custom spellings and disabled entries take priority.
Unresolved glossary data, ambiguous context or multiple occurrences of 绘画 prevent automatic substitution.

- When automatic refinement is off or the model times out, fails or returns blank text,
  a refinement button appears once the original transcript is in the draft.
  Click it to refine just that passage with the selected model.
  Success replaces only that passage.
  If the call fails, the original stays intact and you can try again.
- If automatic or manual refinement changes the text, click **Undo** to restore the original passage.
  Suggestions can appear alongside Undo.
  With no changes or suggestions, both controls disappear.
- Click **Redo** to restore the last result, including accepted suggestions and any warning badge.
  You can switch back and forth without another model call.
  The surrounding draft stays intact.

Use **Undo** and **Redo** to compare both versions directly in the input box.
A yellow badge flags specific changes worth checking, such as “do not submit → do submit”.
Clicking the button undoes the edit immediately, even with a badge.
Check important details before sending.
Warnings can miss changes and are skipped if either text exceeds 4096 UTF-16 code units.

The plugin keeps both versions in memory for this session only.
You can edit or send even during manual refinement.
Editing the draft, sending, starting a new recording or leaving the session clears the button and both temporary copies.
Late results cannot overwrite the draft.

### Provider access

For **DSH**, choose a provider, then a model from its list.
Loading the list may require network access.
When you select this mode, change provider or model, or turn automatic refinement back on,
check the consent box after selecting both the provider and model.
This saves your choice immediately. Turning it off with the same provider and model needs no new consent.
If you choose a new provider or model while using another speech engine, consent covers manual calls only.
To enable automatic calls after returning to Qwen, turn the switch on and confirm consent.
If you previously approved sending filtered text, processing defaults to **Raw** until you approve the new scope.
This setting covers all workspaces in the profile.
Automatic refinement sends each new Qwen transcript to the provider.
With it off, only clicking the refinement button sends the transcript.
Each call, including retries, sends the full passage and editing instructions and may incur a charge.
The text may contain sensitive information.
Your chosen recognizer handles the audio. Cloud recognition may upload it.
Refinement requests exclude audio, existing drafts, chat history and glossary entries.
Use **Raw**, **Rules** or **Apple** to keep transcript processing on the DSH host.

Disabling this plugin leaves the recognizer and its models available.

## Setup

Targets DeepSeek Harness `0.3.0-rc.4` on the `0.3.0` release line.
For a local source build, first run `pnpm --dir ../../packages/dsh-voice-dictation install --frozen-lockfile`,
then `pnpm install --frozen-lockfile` in this checkout.
The packaged plugin includes the shared client code.
In **Plugins → Add plugin**, select the directory.
When upgrading from the combined package, update Qwen in place first so the old glossary is released.
Dictation refine reuses that storage and imports the old cleanup preference when available.
Explicit choices in Dictation refine take precedence.

Use `npm test`, `npm run check` and `npm pack --dry-run --json` to check a local build.

[Project documentation](docs/README.md)
