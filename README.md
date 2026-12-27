# Dictation refinement

English | [中文](README.zh.md)

Refine the latest dictation, or any text you select, with a model you choose.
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
| Manual | DSH inserts the transcript first. Press the refine button beside the microphone to send that passage. |
| Automatic | The model runs before native insertion. Choose **Keep original** while waiting to skip this attempt. |

After a manual refinement, the message box shows the changes in place.
New wording has a green background and removed words are struck through in red.
Point at new wording to see what it replaced.
Click a change to switch it, and click again to switch back.
The curved arrow switches the whole passage.
Press the check button, `Esc` or simply keep typing to finish.
`Enter` sends the text you see.
After closing the comparison, hand-edit one place and reopen it to review or switch the other changes.
Your hand-edited wording stays when you switch them back.

Afterwards, and after every automatic refinement, a compare button stays beside the microphone.
Its tooltip names the model and shows separate counts for terms and examples sent.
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

Dictation and selections share an ordered list of rewrite steps.
By default, acronym merging runs before the model.
You can reorder, disable, remove or restore steps.
Enable **Process short chunks** under **Model polish** when smaller models benefit
from polishing one short sentence or self-correction chunk at a time within the same wait limit.
Acronym merging alone needs no model.
It respects phrases in your workspace glossary and uses the public list when Draft Glossary is absent.

- **Apple** processes text on the Mac running the DSH host.
  It requires macOS 26 or newer, Swift and an available system language model.
  Speech recognition has separate network settings.
- **Local** is always listed under **Runs on** and uses models managed by the optional **Local Instruct Models** plugin.
  Choose **Local** and follow the prompts to install and enable the plugin if needed.
  Click **Manage models** in the model row to download or warm up a model.
  **Back to model selection** refreshes the list and keeps your draft.
  Choose a model to save your changes or click **Cancel** to discard them.
  To switch models, use the same controls.
  Your current choice stays in effect until you select another model.
  Check dates and negations. Switching to Local raises a 3-second default wait to 15 seconds.
  Neither downloading nor warming up selects a model or registers it with DSH.
- **DSH** asks you to choose a registered provider and model and confirm when to send text.
  Refinement saves its own choice without changing the conversation model.
  Each attempt or retry sends the current passage or selection as it reaches the model and may incur charges.
  Earlier steps may already have merged acronyms.
  Loading model lists may also use the network.
- **Personal terms** are off by default. When enabled, the model can use personal rules
  that match the transcript and the global and workspace words you select in Draft Glossary.
  Selected words may accompany every dictation, even when unmentioned.
  Check names before sending. The full transcript takes priority when space is tight.
  Refinement also works without Draft Glossary.
- **Use examples** is off by default. Manage sentences in **Draft glossary** under **Examples**.
  Each request may include up to two pinned sentences and three chosen locally for the current passage or selection.
  The model receives complete sentences, including any you add later.
  Turning off the model step clears this setting.

Settings apply across the current profile. Changing the destination, switching to automatic sending
or enabling either reference option requires a new confirmation for a DSH provider.
To collect examples from sent dictation, open **Draft glossary**, select a workspace and open **Examples**.
Collection starts off. It keeps short sentences from the native composer with markers for later edits and restorations.
Unsent drafts, selection-only rewrites and uncertain matches are skipped.
The glossary stores candidates separately from model references.

## If the button disappears

Failure, timeout or cancellation keeps your original words.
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
npm test
npm run check
npm pack --dry-run --json
```

[Design](DESIGN.md) · [Integration and verification](docs/README.md) · [Changelog](CHANGELOG.md) · [License](LICENSE)
