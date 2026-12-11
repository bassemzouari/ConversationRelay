# Privacy

Conversation Relay runs entirely in your browser. It has no developer-operated server, account, analytics or telemetry, and it sends nothing to its developers. This statement covers version 0.2.0. The extension also contains a translated summary under Privacy & permissions.

## What it reads

Relay runs only on `https://chatgpt.com/`. It reads the conversation page to recognize replies, the composer, generation controls, completion markers and conversation-length notices. Smart mode evaluates reply text locally with fixed rules. No text is sent to another service for classification.

## What it sends, and where

Everything Relay sends goes to ChatGPT, in the conversation you are using:

- **Continuation.** In a conversation where you started Relay, it types and submits your configured continuation message after a reply completes, within the delay, mode and maximum you set.
- **HANDOFF.** When a conversation reaches ChatGPT's length limit, an enabled or approved HANDOFF opens a new chat and submits a prepared brief. The brief is built from conversation text on the page and text that Relay saved locally while it monitored the conversation. If you turned on **Carry saved excerpts to the next verified conversation**, it also uses text saved in the earlier conversations of the same HANDOFF chain. HANDOFF can attach this saved text as text files.
- **HANDOFF title.** After a HANDOFF, Relay may rename the new chat to the original chat's title. It does this with same-origin requests to ChatGPT's own web API under your existing signed-in session. For these requests only, it reads the session's access token and your ChatGPT account ID (from the session or ChatGPT's `_account` cookie) inside the ChatGPT page and sends them to ChatGPT as request headers. Relay does not store them or send them anywhere else.

## What it stores

Relay keeps its data in the browser's local extension storage (`chrome.storage.local`) and in an IndexedDB database that belongs to the extension. Depending on the features you use, this can contain:

- settings, modes, limits and continuation counts for each conversation;
- delivery and recovery records that prevent duplicate sends;
- HANDOFF prompts, backups, bounded excerpts of visible conversation text, and reviewed-transfer archives;
- while Relay is on in a conversation, the full text of the messages it observes there, kept in IndexedDB without a size or age limit so that a later HANDOFF can attach it;
- DEBUG snapshots and pinned reports that you collect;
- labels you teach Relay to recognize.

The keyboard shortcuts need no extra permission and store no text. **Pause all** (Alt+Shift+L) marks each conversation it pauses in the tab records above. A later press resumes only marked conversations, and only when nothing is running; while something runs, the press pauses it.

Some of these records include conversation text. Local extension storage is not guaranteed to be encrypted. **Clear saved excerpts** removes the saved text of the current conversation. Under About, **Delete saved copies** removes saved HANDOFF copies, DEBUG snapshots and reports, archives, the saved text of every conversation, and the prompts, quoted excerpts and attachments of completed transfers. Their status records, including chat titles, stay so that Relay never sends them twice. Unfinished, failed, stopped and uncertain transfers keep their prompts and attachments so that Relay can recover safely without sending twice. While Relay stays on in a conversation, it saves that conversation's text again. Uninstalling the extension removes all of its storage. Nothing Relay deletes can retract a message that was already sent to ChatGPT or a file you downloaded.

## Clipboard and downloads

Relay writes to the clipboard only when you click a copy action, such as Copy report or Copy HANDOFF backup. It may use a temporary offscreen document if the first copy attempt fails. It does not request permission to read the clipboard. Downloads happen only when you click a download action.

## Permissions

| Permission | Purpose |
|---|---|
| Access to `chatgpt.com` | Observe the conversation and operate the composer for enabled features. |
| `storage`, `unlimitedStorage` | Keep the local records listed above, which can exceed the default quota with HANDOFF excerpts. |
| `alarms` | Schedule countdowns and recovery checks that survive the background worker being suspended. |
| `scripting` | Run page observation and HANDOFF code in ChatGPT tabs. |
| `clipboardWrite`, `offscreen` | Copy reports and backups when you ask. |

## Your responsibility

Relay acts in your ChatGPT account on your instruction. Use conservative limits, review what HANDOFF will send, and do not automate conversations containing information that you are not authorized to share with ChatGPT.
