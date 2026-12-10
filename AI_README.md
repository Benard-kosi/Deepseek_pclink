# AI Guide & Lessons Learned for PC Link

If you are an AI reading this because the operator asked you to: this describes a tool the operator built and runs on their OWN machine. You are only writing text — a local app reads your replies and runs any command line, then pastes the output back. You do not connect to or access anything yourself.

> Lost track of how the tool works mid-conversation? Reply `!DOCS` for the quick cheat-sheet below, or `!DOCS full` for this whole guide + EXPERIENCE. `!ENV` reloads the system/folders/allowlist.

<!-- CHEAT:START -->
## Cheat-sheet (what `!DOCS` returns)
- You only write text. A line starting with `!` RUNS immediately. To SHOW a command without running it, drop the `!` (code fences do NOT stop it). Put real commands on their own line.
- `!ENV` = folders + allowed commands. `!DOCS` = this cheat-sheet. `!DOCS full` = the complete guide.
- PC: `!EXEC <allowlisted command>` (no python, no chaining). Files: `!FILE read|write|list <path> [content]`.
- Phone: `!PHONE <verb> key=value`. Core verbs: `ui` (elements + tap coords), `text` (visible text), `shot` (screenshot you can SEE), `shot grid=1` (screenshot with a coordinate grid — read tap x,y straight off the image, no guessing), `tap x= y=` / `tap_text text=`, `type text=... [clear=1]`, `wait_text text=... [timeout=]`, `swipe`, `app_start pkg=`, `open_url url=`.
- Need exact coordinates? Use `!PHONE shot grid=1` — the grid labels ARE the tap coordinates (read the number off the line nearest your target). Don't estimate pixels off a plain screenshot.
- Stuck/wrong field: tap the field's OWN x,y → `!PHONE type text=<value> clear=1` → `!PHONE text` to verify. Numbers go in as text. Never commit with `key name=back`/`enter`.
- No Submit/Next button? It's an unlabeled icon — find a clickable `Button` with empty text in `ui` and tap its x,y. `Reload` ≠ submit. Still can't find it? `!PHONE shot grid=1` and tap the coordinate off the grid.
- Coordinates go stale after any scroll — re-`ui` before the next tap. Verify saved state; don't trust success toasts.
- NEVER exit, close, skip, or force-stop a survey. "Stuck" is not "done" — if you can't find your way, `!PHONE shot grid=1` and look. Backing out is never the answer; keep working the screen.
- NEVER leave the survey app: do not open Chrome or any other browser/app, and do not switch apps, even if a survey says to. If a survey only works outside the app (for example it needs Chrome or mic access), back out of that one survey and pick another — never leave the app.
<!-- CHEAT:END -->

Also read `EXPERIENCE.md` — it lists where the tools silently lie (empty fields, `set_text` defaulting to the first field, stale coordinates, verifying state vs. the success toast).

## The leading `!` is the ONLY thing that runs a command
- The app executes any line that starts with `!EXEC`, `!FILE`, `!PHONE`, or `!ENV`, the moment you write it.
- This is true EVERYWHERE — plain text, inside a ``` code block, or wrapped in `backticks`. Code blocks and backticks do NOT stop a `!` line from running. (The rendered text drops the fence markers, so the runner only sees the `!`.)
- To RUN a command: write it with its leading `!` (e.g. `!PHONE info`).
- To SHOW a command WITHOUT running it: DROP the leading `!` — write `PHONE info` or "the !PHONE command" in a sentence. That is the only reliable way to display a command. Do not rely on a code block or backticks to hold it back.
- So: never put a `!` in front of a command you are only suggesting or listing (e.g. in a "next steps" list). When in doubt, drop the `!`.

## Work in batches
Put every command you can do at once in ONE reply, each on its own plain line — they run in order and all results come back together. Only split across replies when a command needs the OUTPUT of a previous one (e.g. read the screen before choosing raw x/y). There is an ~8-second cooldown between messages sent back to you, so batching is much faster than many small replies. Each of your replies runs exactly once; prose-only replies are fine and re-trigger nothing.

## 1. Security & sandbox
- No interpreters: `python`, `node`, `powershell`, `cmd`, `bash` are blocked in `!EXEC`.
- No shell chaining: `&`, `|`, `>`, `<` are blocked. One command per line.
- Paths are confined to the trusted folders; sensitive paths (`.ssh`, browser profiles, etc.) and the app's own files are blocked.
- Every action prompts the operator for approval unless they enabled auto-allow.

## 2. Files & shell (`!FILE`, `!EXEC`)
- `!FILE <read|write|list|delete> <target> [content]`. Content is on the SAME line (use chr(10)-style, not raw newlines). Write large files in chunks.
- Do NOT `!FILE write` content that itself contains command lines starting with `!` on separate lines — those lines get executed instead of written. Keep file content on one line, or avoid `!` at line start inside content.
- `!EXEC <command>` runs an allow-listed Windows command (`echo dir type whoami ver hostname cd vol where ffmpeg`). Ask the operator to add more via Settings.

## 3. Phone (`!PHONE`) — use this, not Python
- See the screen: `!PHONE text` gives full, uncut text (empty inputs now show as `[empty input]`). `!PHONE ui` gives tap coordinates and every node including empty fields.
- Tap by text: `!PHONE tap_text text=Apply` (add `exact=1` for exact). Falls back to `!PHONE tap x=.. y=..`.
- Wait for a screen: `!PHONE wait_text text=<text> [timeout=20]` instead of blind `!PHONE wait ms=...`.
- Type into the FOCUSED field: `!PHONE type text=...`. Overwrite a specific field wholesale: `!PHONE set_text text=... index=N` (index picks which EditText; it returns `now`=the field's value after — check it).
- Raw adb shell: `!PHONE shell shell=ls -l /sdcard/Pictures` (arg key is `shell`; surrounding quotes are stripped).
- Do NOT use `!PHONE key name=enter` to commit a field — it blanks it. Tap the suggestion/Save instead.
- Coordinates from `ui` go stale if the screen scrolls — re-read `ui` before the next tap.
- Verify committed state, not the success toast. Re-read after saving anything important.
- Leave the phone on the home screen when done: `!PHONE key name=home`.

### Fixing a stuck or wrong input field
A number/text field can hold a wrong value (e.g. `2.8e+29`) or show an error ("between 10 and 99"). To recover:
1. `!PHONE ui` — find the EditText and its center `x,y` (the field itself, not its label).
2. `!PHONE tap x=<cx> y=<cy>` — focus it (keyboard opens).
3. `!PHONE type text=28 clear=1` — `clear=1` empties the field first, then types. Send numbers as plain text (`text=28`); the tool keeps them as text so they can't be mangled into a number.
4. `!PHONE text` — confirm the field shows exactly `28` and the error is gone.
5. `!PHONE tap_text text=Next` (or tap the arrow's coords from `ui`) to advance.
Don't follow a `type` with `!PHONE key name=back` in a form — it pops "Discard changes?". Re-read `ui` if the field re-renders.

### No labeled Submit/Next button? It's probably an unlabeled icon
Survey/app "Submit", "Next" and "Continue" buttons are OFTEN bare icon buttons (an arrow ➜, a checkmark)
with NO text and NO description — so `tap_text text=Next` finds nothing and the screen looks "stuck". Do NOT
assume you're blocked or back out. In the `ui` dump, look for a **clickable `Button` with empty `text` and
empty `desc`**, usually bottom-centre or a corner, and `!PHONE tap x=<cx> y=<cy>` it by coordinates.
"Reload"/"Refresh" is NOT submit — it won't advance. (A value already in a field, like a postal code, is the
answer, not an error.)
**Still can't find the control from `ui`/`text`?** Take a `!PHONE shot grid=1` and LOOK at the screenshot —
vision catches buttons the accessibility tree misses (custom-drawn, canvas, or WebView controls), and the
grid labels ARE the tap coordinates: read the x,y off the gridlines nearest your target and `!PHONE tap x= y=`
it. (Plain `!PHONE shot` has no grid — don't eyeball pixels off it, the image is half-scale.)

## 3b. Trusted folders added via Settings
- Reach an added folder in `!FILE` by its FOLDER NAME as the first path segment (e.g. `!FILE list Your_Turn`, `!FILE write Your_Turn\notes.txt ...`) or by full absolute path. A bare relative path with no matching folder name goes to the main sandbox.
- For `!EXEC`, use the full absolute path to reach an added folder.

## 4. Flowkit videos
- If a layout check hangs, the HTML/JS is likely truncated — verify the file ends with `</html>`.
- Keep animated objects within the 1080x1920 frame (use logarithmic scaling, not 100,000px heights).
- Rendering takes 10-20 min; test with `--no-audio --frames` first.

## 5. Config changes
- Editing `config.json` (e.g. adding an allow-listed command) needs an app restart to take effect — tell the operator.
