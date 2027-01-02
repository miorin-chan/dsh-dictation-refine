# Dictation refinement

English | [中文](README.zh.md)

Refine the latest dictation, or any text you select, with the rules and models you choose.
Changes are compared in the message box itself, so you can take back a single word.
Switching speech recognition engines keeps the same refinement settings.

## Get started

Install and enable `@miorin/dsh-dictation-refine` in the DSH plugin manager.
Enable native voice input and select a recognizer.
Use a local build for the new behavior.
Choose a mode on the plugin detail page.

| Mode | What happens after dictation |
| --- | --- |
| Original (default) | DSH inserts the transcript without sending it to a refinement model. |
| Manual | DSH inserts the transcript first. Press the refine button beside the microphone to run the rewrite steps. |
| Auto | The rewrite steps run before native insertion. Choose **Keep original** while waiting to skip this attempt. |

After a manual refinement, the message box shows the changes in place.
New wording has a green background and removed words are struck through in red.
Point at new wording to see what it replaced.
Click a change to switch it, and click again to switch back.
The curved arrow switches the whole passage.
Press the check button, `Esc` or simply keep typing to finish.
In a chat, `Enter` sends the text you see.
In **Desktop input**, it inserts the text into the original app.
After closing the comparison, hand-edit one place and reopen it to review or switch the other changes.
Your hand-edited wording stays when you switch them back.

Afterwards, and after every automatic refinement, a compare button stays beside the microphone.
Its tooltip lists the models and shows separate counts for terms and examples sent.
Reviewing edits makes no new requests.
An orange dot asks you to check changes such as “do not commit” becoming “commit”.
Hints also cover numbers and dates. They can miss changes or flag harmless ones.
Review important details before sending.

### Refine selected text

In manual or automatic mode, select text in the message box and press the refine button beside the microphone.
Only the selection supplies draft text for refinement and reference lookup, and only when you press the button.
Typed and pasted text works too.
The button stays hidden in Original mode and for selections that contain reference chips or follow a block quote.

ACP sessions and Sideby Note offer the same button and the same comparison.

## Models and privacy

Before insertion or refinement, every dictation runs locally through speech post-processing (cleaning spacing
around punctuation, splitting sentences, and applying **Smart ending period omission**
and **Multiple sentences**: **Inline** or **New line**).
Both settings stay available in Original mode and never apply to selected text.
With smart omission turned on (off by default), plain periods (`.` or `。`) are omitted on single-sentence lines and
on every line when split to new lines, while multiple sentences on one line keep every period including the last;
question marks, exclamation marks, ellipses, quotes, decimals and versions stay intact.

### Correct misheard terms

In **Manual** and **Auto**, new dictation runs through **Personal dictation corrections** first by default.
This step runs locally, even if you disable every model step.
Typing, pasting, refining a selection and **Original** mode skip it.

In a workspace, only that workspace’s own enabled folders supply corrections.
Enable the folder in **Draft glossary** and mark corrections in `rules` in `.dsh/glossary-extract/plan.json`,
for example `{ "from": "绘画", "to": "会话", "evidence": "user", "dictation": true }`.
This also changes literal mentions of painting.
Click the corrected word in the comparison to undo that occurrence.

In the **Desktop input** floating editor, you can correct terms from several projects in one passage.
Open **Draft glossary → Desktop dictation corrections** and click **Review and enable**.
Check the shared folders, mark ambiguous terms such as `绘画` **Suggest only**, then click **Confirm and enable**.
Future changes to shared sources apply to new dictation.
Other editors without a workspace get no desktop corrections.

This confirmation leaves model references unchanged.
A later model step receives the corrected passage even when references are off.
**Suggest only** skips the local correction on the desktop.
It does not constrain a model’s edits.

### Arrange rewrite steps

Dictation and selections share an ordered list of rewrite steps.
By default, acronym merging and Chinese numeral conversion (preserving single characters, idioms, approximations,
and clock times, as described in `@miorin/text-morphisms/DESIGN.md`) run locally before the model.
You can run just these local rules without a model.
They respect phrases in the active glossaries.
Acronym merging uses the public list when **Draft glossary** is absent.

In Manual or Auto mode, use **Add step** to repeat any step or model as often as you like.
Each **Model polish** step starts expanded. Click its title to collapse or expand it.
Choose **Runs on** within that step, then select a local model or a DSH provider and model as needed.
Each step has its own chunking and, where supported, personal term and example settings.
For example, turn on **Process short chunks** in the first step to handle short sentences and self-corrections,
then leave it off in the second step to review the whole passage.

Drag the six-dot handle on the left and release to save the order.
Press Esc during a drag to cancel.
You can also focus the handle and press ↑ or ↓. Settings move with the step.
Use the switch to disable that step or the menu to remove it.

To try **Light Whisper ITN r2**, add another **Model polish** step and select **Local** under **Runs on** in that step.
Open **Manage models**, download it under `llama.cpp`, then return and select it.
Move this step before or after your existing model.
Light Whisper uses the author's original prompt and only the text at that step.
Turn off **Chinese numerals** if you want to leave number formatting to Light Whisper alone.

Steps run from top to bottom. Each step receives the previous step's output.
All models and chunks share one wait limit, including the time it takes to load different local weights.
On model failure or timeout, only personal dictation corrections are kept.
A later step can introduce errors.
Try Manual mode first and check the meaning, numbers and units in the comparison.

### Choose where to run and what to include

- **Apple** processes text on the Mac running the DSH host.
  It requires macOS 26 or newer, Swift and an available system language model.
  Speech recognition has separate network settings.
- **Local** is always listed under **Runs on** and is built directly into this plugin,
  so no separate model server or helper plugin is required.
  Choose **Local** and click **Manage models** in the model row to download, cancel, warm up or delete weights.
  The package ships no weights; downloads come directly from Hugging Face and are verified
  by size and SHA-256 with resumable support before they become selectable.
  Files live under `$DSH_HOME/dictation-refine/models/` (injected via `dataRoot` in `cordis.patch.yml`,
  with a `DSH_HOME` fallback) and are shared by profiles under the same home directory.
  Apple Silicon Macs enable Metal GPU offload by default (falling back to CPU when unavailable), while Windows
  and Linux prefer Vulkan GPU builds with CPU fallback; the `llama.cpp` worker uses prefix KV cache reuse,
  dynamic output budgets, and soft cancellation to keep warm weights alive.
  On Apple Silicon, **Manage models** also offers an optional **MLX** engine (prepared
  on demand via managed `uv` + `mlx-lm`) for Safetensors / MLX weights.
  When recording starts, Auto mode warms the first two distinct local models in parallel.
  Steps still run in order and repeated steps reuse the same loaded model.
  Up to two models stay loaded. A third model replaces the least recently used idle model first.
  Each model unloads independently after 3 minutes of inactivity by default (1m / 3m / 15m / Keep).
  **Back to model selection** refreshes the list and keeps your draft.
  Choose a model to save your changes or click **Cancel** to discard them.
  To switch models, use the same controls.
  Your current choice stays in effect until you select another model.
  Check dates and negations. Switching to Local raises a 3-second default wait to 15 seconds.
  Neither downloading nor warming up selects a model or registers it with DSH.

  | Model | Engine | Download | Best for | Weight license |
  | --- | --- | ---: | --- | --- |
  | [Diction Labs Raccoon 0.6B v1.2](https://huggingface.co/DictionLabs/Raccoon-0.6B) | `llama.cpp` | 444.4 MB | Everyday dictation, filler cleanup, keeping self-corrections | [CC BY-NC 4.0, non-commercial](https://huggingface.co/DictionLabs/Raccoon-0.6B#license) |
  | [Dictation Polish 0.6B v8b](https://huggingface.co/liangyue36/qwen3-0.6b-dictation-polish-GGUF) | `llama.cpp` | 639.4 MB | Preserving emphasis, occasionally leaving unintended repeats | Apache-2.0 |
  | [Light Whisper ITN r2](https://huggingface.co/yipengsun/light-whisper-itn) | `llama.cpp` | 639.4 MB | Formatting numbers, times and monetary amounts in Chinese dictation | Apache-2.0 |
  | [AgenticASR Refiner 1B](https://huggingface.co/MigoXV/AgenticASR-Refiner-GGUF) | `llama.cpp` | 688.1 MB | More aggressive repeat cleanup; may drop emphasis or details | Apache-2.0 |
  | [AgenticASR Refiner 1B (MLX)](https://huggingface.co/Andrew0425/AgenticASR-Refiner) | `MLX` (Apple Silicon) | 685.7 MB | Same family in official `mlx-int4` Safetensors format | Apache-2.0 |

If you previously used weights from the retired Local Instruct Models plugin or Qwen2.5 catalog,
download and select one of the models above; old files are left untouched and never redirected.
- **DSH** asks you to choose a registered provider and model and confirm when to send text.
  Refinement saves its own choice without changing the conversation model.
  Each model step or chunk makes a separate request and may incur charges.
  The provider receives the passage or selection as it reaches that step.
  Earlier steps may already have merged acronyms or rewritten text with another model.
  Loading model lists may also use the network.
- **Use personal terms** is off by default. When enabled, the model can use matching rules
  from folders enabled in this workspace and the shared glossaries it accepts.
  In **Desktop input**, only matching global terms are available.
  In a workspace, `selected` words from its own folders may accompany every dictation, even when unmentioned.
  Check names before sending. The full transcript takes priority when space is tight.
  Refinement also works without **Draft glossary**.
- **Use examples** is off by default. Each request may include up to two sentences pinned
  in this workspace and three examples matched locally from the effective glossaries.
  Open **Draft glossary** to check the sources for a workspace or desktop input.
  Desktop input uses global sources only. Pinned examples can still match the current text there.
  The model receives complete sentences, including any updates made to `plan.json` on disk.

Settings apply across the current profile.
Adding or re-enabling a DSH model step requires confirmation, even if another step uses the same model.
Changing the destination, switching to automatic sending
or enabling either reference option opens a confirmation dialog listing the affected steps.
Reordering alone needs no confirmation.

## If the button disappears

Cancelling keeps the original text, as does model failure when there are no personal corrections.
You can retry manually. The default wait is three seconds, adjustable from 0.5 to 15 seconds.
There is no automatic model fallback. Starting another recording, switching sessions,
rewriting a large part of the passage or an uncertain location ends the action and removes its marks.
A small hand edit settles only the suggestion it touches; the others remain reviewable and switchable.
Edits around it usually preserve the action.
Repeated or very short passages, block quotes and commands can make a replacement unsafe.
If settings report a disconnected recorder, check native voice input and competing plugins.

## Build from source

Use Node.js 22.18 or newer and pnpm.
Build `packages/cs-ai-acronyms`, `packages/text-morphisms` and `packages/dsh-voice-dictation` first.
Run these commands in the plugin checkout, then link the directory in a disposable profile.

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm run check
pnpm pack --dry-run --json
```

[Design](DESIGN.md) · [Integration and verification](docs/README.md) · [Changelog](CHANGELOG.md) · [License](LICENSE)
