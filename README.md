# Conversation Relay

[![Release](https://img.shields.io/github/v/release/bassemzouari/ConversationRelay)](https://github.com/bassemzouari/ConversationRelay/releases/latest) [![Chromium MV3](https://img.shields.io/badge/Chromium-MV3-007ec6)](extension/manifest.json) [![License: MIT](https://img.shields.io/badge/license-MIT-007ec6)](LICENSE)

Conversation Relay is a Chromium extension for automatically continuing ChatGPT conversations. Each conversation has independent controls for the continuation message, delay, mode and maximum number of sends.

[Download v0.3.0](https://github.com/bassemzouari/ConversationRelay/releases/tag/v0.3.0) · [Changelog](extension/CHANGELOG.md) · [Privacy](PRIVACY.md)

<picture>
  <source media="(min-width: 1000px) and (prefers-color-scheme: dark)" srcset="docs/assets/readme/feature-dark.png">
  <source media="(min-width: 1000px)" srcset="docs/assets/readme/feature-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/popup-dark.png">
  <img src="docs/assets/readme/popup-light.png" alt="Conversation Relay 0.2.0 toolbar popup showing a stopped session, Standard, Timing and Smart modes, the configured message, delay and maximum sends. Start deliberately, choose a mode and set a bounded run.">
</picture>

*Actual v0.2.0 toolbar popup from an isolated synthetic conversation. Wider screens include explanatory callouts; narrow screens retain the original popup.*

<details>
<summary>Watch the 14-second continuation demonstration</summary>

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/readme/continuation-demo-final.png">
  <img src="docs/assets/readme/continuation-demo.gif" alt="Five genuine popup states: ready, countdown, paused, resumed, and limit reached after one synthetic Continue message." width="414">
</picture>

Start a Standard-mode run with a 10-second delay and a maximum of one send. Pause before delivery, resume, and observe the limit reached after exactly one send.

*Actual v0.2.0 popup captured during an isolated, offline test. Cropped status cards and edited frame pacing; no real ChatGPT messages or timing benchmark.*

[Static final result](docs/assets/readme/continuation-demo-final.png)

</details>

## Install

Conversation Relay is distributed on GitHub, not through a browser extension store. It works in Chromium-based desktop browsers such as Chrome and Edge.

1. Download `conversation-relay-0.3.0-managed.zip` and `SHA256SUMS.txt` from the [v0.3.0 release](https://github.com/bassemzouari/ConversationRelay/releases/tag/v0.3.0).
2. Check the download. In PowerShell, run `Get-FileHash conversation-relay-0.3.0-managed.zip -Algorithm SHA256` and compare the hash with `SHA256SUMS.txt`. On Linux, run `sha256sum -c SHA256SUMS.txt`; on macOS, `shasum -a 256 -c SHA256SUMS.txt`.
3. Extract the ZIP into a folder that you will keep.
4. Open the browser's extensions page (`chrome://extensions` or `edge://extensions`), turn on **Developer mode**, choose **Load unpacked** and select the extracted folder.

The browser does not update an unpacked extension. To update, replace the contents of the same folder with the new release and press **Reload** on the extensions page. Keep the folder path unchanged: the browser derives the extension's identity, and with it the saved settings, from that path.

## At a glance

**Version 0.3.0** · Chromium (Manifest V3) · JavaScript · MIT

Conversation Relay is designed for explicitly started, bounded continuation sessions. It does not decide the substance of the next task or guarantee that a conversation will complete successfully.

- Pause, resume, stop, continuation limits, duplicate-send protection and uncertain-delivery recovery.
- Keyboard shortcuts you can change in the browser: Alt+Shift+S turns Relay on or off in the current conversation, Alt+Shift+H pauses or resumes it, Alt+Shift+M continues now, and Alt+Shift+L pauses or resumes every running conversation.
- Optional HANDOFF to a new chat when a conversation reaches ChatGPT's length limit, and diagnostic reports.

| Mode | Decision basis |
| --- | --- |
| Standard | A recognized completed response. |
| Smart | Local rules applied to observed reply text, including progress, blockers and requests for human action. |
| Timing | Observed generation duration, with pauses when evidence is ambiguous. |

### Continuation control

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/overview-dark.svg">
  <img src="docs/assets/readme/overview-light.svg" alt="A user starts a bounded session. Relay observes the conversation, waits during generation, pauses or stops on uncertain evidence, and sends the configured message only when the mode and safeguards permit. Confirmed delivery returns to observation; uncertain delivery pauses or stops.">
</picture>

<details>
<summary>Detailed control flow</summary>

~~~mermaid
flowchart TD
    A["User starts a bounded session"] --> B["Observe conversation"]
    B --> C{"Mode permits continuation?"}
    C -->|Still generating| D["Wait"]
    D --> B
    C -->|Stop or uncertain evidence| S["Pause or stop"]
    C -->|Yes| E{"Send limits and delivery safeguards"}
    E -->|Not satisfied| S
    E -->|Satisfied| F["Submit configured message"]
    F --> G{"Delivery confirmed?"}
    G -->|Confirmed| B
    G -->|Uncertain| S
~~~

</details>

This conceptual diagram omits mode-specific recognition, recovery and diagnostic details. Read the usage and privacy notes before enabling a session.

[Changelog](extension/CHANGELOG.md) · [Privacy](PRIVACY.md) · [License](LICENSE)

## Build from source

Requires Git and Python 3.12 or later. From a committed checkout, run:

~~~console
python -I tools/package.py --target managed
~~~

The package is written to `dist/<version>/managed/`: an `extension` directory to load unpacked, a ZIP and a `BUILD.json` receipt. The build is deterministic. Building the release commit reproduces the published ZIP byte for byte, and the receipt's `artifactSha256` and per-file hashes match the release's `BUILD.json`. The source `extension/manifest.json` is a packaging template; load the packaged directory, not the source directory.

## Usage and limitations

Open a saved, signed-in ChatGPT conversation (`chatgpt.com/c/…`, or one inside a project), open the extension popup, choose the mode, message, delay and maximum, and start Relay explicitly. Pause or stop it whenever you want to intervene. If Relay reports an uncertain delivery, check the conversation before acknowledging it.

- Smart is rule-based, not an AI model. It errs toward pausing.
- Relay depends on ChatGPT's page structure and may stop recognizing replies after site changes.
- Chats without a saved conversation, such as logged-out chats, are not continued.
- Run only one automatic continuation extension in a conversation.
- Some newer interface labels are available in English only. HANDOFF briefs begin with a legacy compatibility header.
- Use conservative limits, and do not leave consequential actions unattended.

## Privacy and permissions

Relay runs in your browser and has no server, account or telemetry. It reads ChatGPT pages, submits your continuation message, and for HANDOFF can submit prepared context to a new ChatGPT chat. Its records stay in local extension storage, which is not guaranteed to be encrypted. See [PRIVACY.md](PRIVACY.md) for details and the purpose of each permission.

## License

MIT. See [LICENSE](LICENSE).
