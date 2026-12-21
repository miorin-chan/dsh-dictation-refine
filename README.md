# Dictation refinement

English | [中文](README.zh.md)

Refine the latest dictation, or any text you select, with a model you choose.
Changed words are marked in the message box, so you can take back a single one.
Switching speech recognition engines keeps the same refinement settings.

## Get started

Install and enable `@miorin/dsh-dictation-refine` in the DSH plugin manager.
Enable native voice input and select a recognizer.
This source targets DSH `0.3.0-rc.4`. Use a local build for the new behavior.
Choose a mode on the plugin detail page.

| Mode | What happens after dictation |
| --- | --- |
| Original (default) | DSH inserts the transcript without sending it to a refinement model. |
| Manual | DSH inserts the transcript first. Press the refine button beside the microphone to send that passage. |
| Automatic | The model runs before native insertion. Choose **Keep original** while waiting to skip this attempt. |

After a refinement, changed words have a green background.
A dotted red underline marks a word next to removed text.
Point at a mark to see the old wording struck through.
Click to restore it, and click again to reapply the change.
The same button beside the microphone toggles undo and redo for the whole passage.
Open the comparison to see the selected model, the term count and every edit.
None of this contacts the model again. Check changes such as “do not commit” becoming “commit”.
Hints also cover numbers and dates. They can miss changes or flag harmless ones.
Review important details before sending.

### Refine selected text

In manual or automatic mode, select text in the message box and press the refine button beside the microphone.
Only the selection is sent, and only when you press the button.
Typed and pasted text works too.
The button stays hidden in Original mode and for selections that contain reference chips or follow a block quote.

ACP sessions and Sideby Note offer the same button.
Their plain text fields cannot mark words in place, so switch single edits in the comparison window there.

## Models and privacy

- **Apple** processes text on the Mac running the DSH host.
  It requires macOS 26 or newer, Swift and an available system language model.
  Speech recognition has separate network settings.
- **Local** appears after you download a model in the optional **Local Instruct Models** plugin.
  Reopen dictation refinement, choose **Manual**, then **Local**, and pick a model.
  Check dates and negations. Switching to Local raises a 3-second default wait to 15 seconds.
  You can also warm up the model in its plugin.
  Neither downloading nor warming up selects a model or registers it with DSH.
- **DSH** asks you to choose a registered provider and model and confirm when to send text.
  Refinement saves its own choice without changing the conversation model.
  Each attempt or retry sends the full transcript to the provider and may incur charges.
  Loading model lists may also use the network.
- **Personal terms** are off by default. When enabled, the model can use personal rules
  that match the transcript and the global and workspace words you select in Draft Glossary.
  Selected words may accompany every dictation, even when unmentioned.
  Check names before sending. The full transcript takes priority when space is tight.
  Refinement also works without Draft Glossary.

Settings apply across the current profile. After upgrading, confirm saved DSH model choices again.
Previously enabled Apple refinement starts in manual mode.
The plugin stores no transcript history.

## If the button disappears

Failure, timeout or cancellation keeps your original words.
You can retry manually. The default wait is three seconds, adjustable from 500 to 15,000 ms.
There is no automatic model fallback.
Starting another recording, switching sessions or editing the passage ends the action and removes its marks.
Edits around it usually preserve the action.
Repeated or very short passages, block quotes and commands can make a replacement unsafe.
If settings report a disconnected recorder, check native voice input and competing plugins.

## Build from source

Use Node.js 22.18 or newer and pnpm.
Build the sibling `packages/draft-match` and `packages/dsh-voice-dictation` libraries first.
Run these commands in the plugin checkout, then link the directory in a disposable profile.

```sh
pnpm install --frozen-lockfile
npm test
npm run check
npm pack --dry-run --json
```

[Design](DESIGN.md) · [Integration and verification](docs/README.md) · [Changelog](CHANGELOG.md) · [License](LICENSE)
