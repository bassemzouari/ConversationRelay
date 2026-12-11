# Conversation Relay changelog

## 0.3.0

- Keyboard shortcuts. **Alt+Shift+S** turns Relay on or off in the current conversation, **Alt+Shift+H** pauses or resumes it (pausing cancels the countdown), **Alt+Shift+M** sends the pending continuation now, and **Alt+Shift+L** pauses every running conversation, every HANDOFF counting down and a started Resume at countdown; when nothing is running, it resumes the conversations it paused (a shortcut pauses a HANDOFF but never resumes one; use its Resume button in the popup). Each press is confirmed in one line on the page. Shortcuts follow the same rules as the buttons: turning Relay back on starts a fresh countdown instead of sending an earlier reply at once, Continue now works only while the page shows its Continue now button, and Resume all restarts each countdown from the full delay and leaves alone any conversation you have paused, resumed or stopped yourself since, or that has reached its maximum. Within 1.2 s of a press, the same shortcut can only stop or pause, so a held key never starts, resumes or continues twice; held past the repeat delay after a Start or Resume, it ends stopped or paused.
- The popup footer has a Shortcuts view that lists the current keys and opens the browser's shortcut settings, where you can change them. The Pause, Resume, Start and Stop buttons name their keys in their tooltips.
- Fixed: a HANDOFF waiting for its tab to come to the foreground could not be paused, resumed, continued or stopped from its own tab (the popup answered that another tab owned it).

## 0.2.1

- Relay no longer shares page names with the store ChatSequel extension. Its chip, notices, page attributes and the records it keeps in the ChatGPT page's storage use Relay's own names. The two extensions can no longer read or change each other's elements or HANDOFF draft records.
- While another continuation extension of the same family shows its chip as enabled in a tab, Relay holds in that tab. It starts no countdown, Retry or HANDOFF, sends nothing, and its chip shows "Held: another continuation extension is on in this tab". It continues normally once the other extension is switched off.

## 0.2.0

The first stable release. It includes the 0.2.0-dev.6, 0.2.0-dev.7 and 0.2.0-dev.8 development snapshots.

- Timing counts a measured reply only after a continuation that Relay confirmed in the same conversation and browser page, including when ChatGPT unloads earlier turns. Time that was not observed no longer counts toward the measured duration.
- Smart recognizes more ways of stating a concrete next step, including reported progress with a named next milestone. It asks for stronger evidence when your message was a question or contained examples, and it pauses on mixed or withdrawn plans, ambiguous content, approval requests and stated operational limits.
- Long conversations use less page time: Relay caches its label lists and avoids repeated layout reads.
- **Delete saved copies** under About also erases the full-text message archive that Relay keeps for HANDOFF, and the remaining prompts, quoted excerpts and attachments of completed transfers. Before, these stayed until **Clear saved excerpts** in each chat or automatic cleanup. The button is now available whenever any of this text is saved, and a capture running at the same time can no longer write text back.
- The interface, translations, Teach menu, dialogs, downloaded file names and HANDOFF attachments use the Conversation Relay name. HANDOFF briefs keep their earlier header so that transfers in progress remain recognized.
- Published under the MIT License, with a privacy statement in the repository.
- Removed unused images, promotion text and a stray backup file from the package.

## 0.2.0-dev.4

- Smart recognizes explicit stops, blockers, completion and requests for intervention even when the initial assignment has scrolled out of view. A repeated assistant reply after a continuation pauses the countdown.
- The saved Smart opt-in allows tentative next steps. Missing evidence and replies without a next step pause.
- Relay rechecks the selected policy when a reply changes, when claiming the countdown and before authorizing a click.
- Timing observes changes to native generation controls and accepts the completed marker on a bound assistant turn. Sampling interruptions widen the measured interval and earn no generation time.

## 0.2.0-dev.3

- Delivery recovery shows the message recorded for the earlier attempt and reports any rejection in the recovery panel.
- Skipping an old attempt preserves an unsent draft, pauses Relay, and leaves the continuation count unchanged.

## 0.2.0-dev.2

- Timing keeps a measured reply bound to the same connected origin when ChatGPT adds transcript UI after its reply controls. Changed or unavailable evidence still pauses Timing.

## 0.2.0-dev.1

- Redesigned the toolbar popup around the current conversation: what Relay is doing, why, and what happens next, with only the controls that apply.
- Mode is now a Standard, Timing or Smart choice for each conversation. A change applies from the next reply and never alters a running countdown.
- Paused states say what Resume will do. The limit state offers Change maximum and Stop.
- Smart continues more often when a reply states a clear next step, and still pauses for questions, blockers and finished work.
- Restyled the in-page chip and notices so that they read on both ChatGPT themes. Off is now neutral instead of red, and pause and limit messages fit beside their actions.
- On the page, only the Continue now button sends early; clicking the countdown text no longer does. Buttons follow the popup's order: Pause or Resume, Stop, Continue now.
- Countdowns show whole seconds, and the page hides buttons that cannot work in the current state.
- New Relay icon.
- In a logged-out ChatGPT chat, the popup now says that Relay does not continue there, instead of showing it as watching or offering Start. Relay never sent in those chats.
- Relay no longer watches ChatGPT's network traffic for usage figures, and uses less page time while it runs.

## 0.1.0-dev.1

- Established a separate local development identity and reproducible packages.
- Retained ordinary and project conversation recognition, continuation modes, and delivery controls.
- Replaced inherited product identification and removed vendor promotion and support links.
