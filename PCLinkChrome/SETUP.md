# PC Link for Gemini (Chrome extension)

This runs the PC Link command engine **inside your real Chrome**, on `gemini.google.com`, where
you're already signed in. That sidesteps the "this browser or app may not be secure" block you hit
in the Electron app — Gemini is just your normal logged-in Gemini, so history/memory and image
recognition all work.

It has two parts:
- **The extension** (`PCLinkChrome/`) — a content script on gemini.google.com that reads Gemini's
  replies, runs any `!EXEC`/`!FILE`/`!PHONE`/`!ENV` line, and types the result back.
- **The native host** (`PCLinkChrome/nativehost/`) — a small Node program Chrome launches over a
  private pipe (no open network port). It runs the commands using the **same `config.json`,
  allowlist, FORBIDDEN list, path confinement and phone-bridge forwarding** as DeepApp.

## Prerequisites
- **Node.js on PATH** (you already have it — DeepApp uses `npm`). The host is launched as `node`.
- **`config.json`** in `Deepseek_pclink\` (already there). The extension reuses it — `autoAllow`,
  `trustedFolders`, `allowlist`, `phoneBridgeDir`, `sendCooldownSec`, etc.
- For `!PHONE`: **`phone_bridge.bat` running**, same as before.

## Install (one time)
1. **Load the extension.** Chrome → `chrome://extensions` → turn on **Developer mode** (top right) →
   **Load unpacked** → select the `PCLinkChrome` folder.
   - The ID should be **`pncdpjakigdfndiiicbbijlfgmaenkoe`** (fixed by the key in the manifest).
2. **Register the native host.** Open `PCLinkChrome\nativehost\` and double-click **`install_host.bat`**.
   - If (and only if) Chrome showed a *different* ID in step 1, run it from a terminal as
     `install_host.bat THAT_ID` instead.
3. **Restart Chrome** (fully — so it picks up the host registration).
4. Open **`gemini.google.com`**. You should see a **"PC Link (Gemini)"** badge at the bottom-right.

## Use
1. Paste the **reminder** below into a new Gemini chat so it knows the convention.
2. Type `!ENV` to confirm it's wired up — you should get back your trusted folders + allowlist.
3. Then use it exactly like DeepSeek: `!PHONE ui`, `!EXEC hostname`, `!FILE read notes.txt`, etc.

### Reminder to paste into a new Gemini chat
```
I built a tool that lets you run commands on my PC and Android phone by writing them as plain text.
A local extension reads your replies and runs any line starting with !EXEC, !FILE, !PHONE, or !ENV,
then pastes the output back to you. You are only writing text — you do not connect to anything yourself.

RULES:
- A line starting with ! RUNS immediately. Only use the leading ! when you actually want it to run.
- To SHOW a command without running it, DROP the leading ! (write EXEC hostname, PHONE ui, etc.).
  A ! line runs even inside a code block or backticks — the leading ! is the only thing that matters.
- To SEE the phone screen, use !PHONE shot — the screenshot is attached back to this chat as an
  image you can actually look at (your vision), not just the text dump.
- If you forget how any of this works later, reply !DOCS for a quick cheat-sheet (or !DOCS full for everything).

To begin, type !ENV on its own line. (And !DOCS any time you need a refresher.)
```

## Screenshots → Gemini's vision
`!PHONE shot` takes a screenshot on the phone, and the extension attaches the actual JPG to the
composer before sending, so Gemini *sees* the screen instead of only reading the accessibility text.
The native host reads the image off disk (from `phone-bridge\shots\`) and hands its bytes to the
extension, which drops the file into the input. If the image doesn't attach (Gemini changes how its
uploader works), the text result still sends — and the attach method (`attachImage` in `content.js`)
is the one place to adjust.

## How approvals work
The native host always enforces the hard limits (allowlist, FORBIDDEN interpreters, path confinement) no
matter what the page sends. On top of that:
- With `autoAllow` on (your current setting) commands run hands-free.
- With it off, the extension shows a Chrome confirm dialog before each command (there's no tray dialog
  like DeepApp had, so the prompt is in the page).

## Troubleshooting
- **No badge** on gemini.google.com → reload the tab; confirm the extension is enabled.
- **"native host: ... not found / forbidden"** → run `install_host.bat` (with the right ID), fully
  restart Chrome, and make sure `node` works in a plain Command Prompt.
- **Commands do nothing / wrong box** → this is the expected Gemini-DOM tuning (see below). Check the
  host log at `PCLinkChrome\nativehost\pclink_host.log`.

## Known rough edge: Gemini's DOM
Gemini's reply containers and composer (a Quill editor) use class names Google changes often. The
selectors in `content.js` (the `A = {...}` adapter near the top) are best-effort. If reading replies,
typing results, or sending misfires, that adapter is the one place to adjust — same situation as the
DeepSeek scraper.
