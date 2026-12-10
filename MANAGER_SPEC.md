# PCLink — Survey Mode + Auto-Nudge (and a shelved Manager idea)

Status: **built** (survey mode + auto-nudge, in `content.js`). Manager model: **deferred** (appendix A). Date: 2026-12-07.

## 0. What this solves

The main Gemini tab drives the phone through surveys. It periodically stalls — asks a
procedure question, claims it can't control the phone, gives up, or (on the small
fallback model) spews upsell text. The operator used to fix this by hand, pasting canned
nudges. This automates that.

We went back and forth on a second "manager" Gemini that would classify each stall. We
dropped it: the stall types (question / promo / stuck / lost-context) all want the *same*
response — "keep going, use the phone, don't ask" — so there's nothing for a classifier
to decide. One robust nudge does the whole job, with no second account, no extra window,
and no cross-tab routing. The manager design is kept in Appendix A in case a future need
(e.g. cross-survey consistency) justifies it.

## 1. What shipped

### 1.1 The "Start Survey" button (the driving signal)

A toggle in the badge (`#pclink-survey`), grouped with Stop and Re-run.

- **ON** → the tool is driving a survey. Any *completed* model reply that contains **no
  command** (`!EXEC` / `!FILE` / `!PHONE` / `!ENV` / `!DOCS`) is treated as a **stall**.
- **OFF** (default on load) → no stall detection; normal chatting, nothing is auto-pasted.

The button is the explicit signal, replacing any heuristic guess at "are we mid-task." It
can't misfire during ordinary conversation because detection only runs while it's ON.
Default-off each page load is deliberate — you click it when you start farming.

### 1.2 Stall detection

In `processText`, after the command loop:
- `hadCommandSyntax` = did any line start with a command? If yes → the model is acting,
  reset `stallStreak = 0`, no nudge.
- If `!hadCommandSyntax && surveyOn && !isPaused()` and the current `epoch` still matches
  (no Stop pressed) → `handleStall(text)`.

Detection runs once per reply (each model message is processed once via `processedEl`),
so it can't double-fire on the same message. It keys off the *absence of a command*, not
the wording, so it's immune to how the model phrases "I'm stuck" / "I can't" / promo text.

### 1.3 The one nudge (`NUDGE_TEXT`)

Pasted and auto-sent on a stall:

> - Do not exit, skip, or stop the survey.
> - If you are having trouble finding a control, use `!PHONE shot grid=1` and look at the screen.
> - Do not stop to ask me survey questions — adapt, pick the answer most likely to qualify,
>   and stay consistent with the answers you already gave in this survey.
> - Reply with `!DOCS`.

Uses the **short** `!DOCS` cheat-sheet (not `!DOCS full`): the cheat-sheet already
re-grounds phone control, `shot grid=1`, stuck-field / no-submit-button recovery, and the
never-exit rule. Full docs are heavier for no gain mid-survey.

The login / payment / cash-out / CAPTCHA carve-out we discussed is **intentionally left
out for now** — the operator watches and the Stop button is the circuit-breaker. Add it
back as a 5th line if auto-driving unattended later.

### 1.4 Loop guard + safety

- `stallStreak` increments per consecutive stall, resets the moment a command appears.
- `MAX_STALLS = 3`: nudge on stalls 1–3; on the 4th in a row, **stop nudging** and flag
  the operator (red status + `LOOP_GUARD` log). Prevents nudging forever into a wall.
- `sendNudge` goes through the `runChain` queue and captures `epoch`, so it serializes
  with real batches and is aborted by Stop.
- It auto-sends via `setPending` + `flushPending`, which **holds until the tab is focused**
  and retries on foreground — so a nudge never fights Chrome's background-tab throttling.
- Held while `pauseOnLimit` is active (same freeze as commands).
- **Stop** (`terminate`) now also flips survey mode **off** (`setSurvey(false)`), so after
  you hit Stop to talk, no stall nudge can paste over your message.

### 1.5 Logging (`pclink_events.log`)

New events: `SURVEY MODE ON/OFF`, `STALL #n`, `LOOP_GUARD`, plus the nudge rides the
existing send logging. Enough to reproduce and read back.

## 2. To load / use

1. Reload the extension at `chrome://extensions`, then **F5 the Gemini tab** (content.js
   only re-injects on a fresh page load).
2. Click **▶ Survey: off** → turns green **■ Survey: ON** when you start a survey.
3. Let it run. Stalls get one nudge each; 3 in a row pauses nudging and flags you.
4. Hit **■ Stop** anytime to halt everything, leave survey mode, and clear the box.

## 3. Knobs to tune from logs

- `MAX_STALLS` (default 3).
- `NUDGE_TEXT` wording.
- short `!DOCS` vs `!DOCS full` in the nudge.
- whether to persist survey-ON across reloads (currently off each load, by design).

---

## Appendix A — Deferred: the Manager model

Not built. Kept because it's the natural next step if the single nudge ever proves too
blunt — specifically for **cross-survey consistency** (catching "you said full-time two
surveys ago, don't say student now"), which a static nudge can't do.

Sketch of the shelved design:
- A second Gemini on another account, running the same extension, marked as MANAGER from
  the popup.
- Summoned by the tool **only on a stall** (event-driven), **stateless** — re-primed with
  full context each call, so its own forgetting/limits don't matter.
- Returns one constrained word (`CONTINUE` / `PROMO` / `DONE` / `ASKUSER`), loose-matched,
  default `CONTINUE`. The tool fires a per-label nudge.
- Transport: long-lived native port (`chrome.runtime.connectNative`) so the host can push
  to either tab; polling fallback. Manager tab in its own visible window to dodge
  throttling; MutationObserver-based scraping to survive backgrounding.
- Same loop guard + Stop/epoch integration as above.

Why it's not worth it yet: `CONTINUE` and `PROMO` collapse to the same action, `DONE`'s
mis-handling is benign (you want it to start the next survey anyway), and `ASKUSER` is
covered by the operator watching + Stop. So the single nudge captures ~all the value for a
fraction of the machinery.
