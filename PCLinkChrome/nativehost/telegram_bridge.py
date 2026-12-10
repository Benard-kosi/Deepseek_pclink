#!/usr/bin/env python3
"""PC Link Telegram remote.

Lets the user start/stop survey mode from Telegram when away from the PC. Long-polls Telegram,
accepts commands ONLY from the allowlisted chat id, and drops an action file (remote_cmd.json)
next to the native host. content.js polls the host (poll-remote) and acts on it; the host texts
back a confirmation (telegram-send). Stdlib only (urllib) -- no pip install needed.

Run it alongside the bridge (telegram_bridge.bat). Reads telegramToken + telegramChatId from
Deepseek_pclink/config.json.
"""
import json
import os
import time
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
BASE = os.path.abspath(os.path.join(HERE, "..", ".."))      # Deepseek_pclink/
CONFIG = os.path.join(BASE, "config.json")
CMD_FILE = os.path.join(HERE, "remote_cmd.json")

HELP = ("PC Link remote:\n"
        "- start  -> survey mode ON\n"
        "- stop   -> stop all commands + survey mode off\n"
        "- status -> current state\n"
        "(Only works while Chrome + the Gemini tab are open on the PC.)")


def cfg():
    try:
        return json.load(open(CONFIG, encoding="utf-8"))
    except Exception:
        return {}


def api(token, method, params, timeout=40):
    url = "https://api.telegram.org/bot%s/%s" % (token, method)
    data = urllib.parse.urlencode(params).encode()
    with urllib.request.urlopen(url, data=data, timeout=timeout) as r:
        return json.load(r)


def send(token, chat, text):
    try:
        api(token, "sendMessage", {"chat_id": chat, "text": text}, timeout=10)
    except Exception as e:
        print("send error:", e, flush=True)


def queue(action):
    tmp = CMD_FILE + ".tmp"
    json.dump({"action": action, "ts": int(time.time() * 1000)}, open(tmp, "w"))
    os.replace(tmp, CMD_FILE)


def discover(token):
    """telegramChatId not set yet: reply to whoever messages with their chat id, so setup is one step."""
    print("telegram_bridge: telegramChatId is empty. Message your bot now and it will reply with your id.", flush=True)
    offset = None
    while True:
        try:
            params = {"timeout": 30}
            if offset is not None:
                params["offset"] = offset
            resp = api(token, "getUpdates", params)
        except Exception as e:
            print("poll error:", e, flush=True)
            time.sleep(5)
            continue
        for upd in resp.get("result", []):
            offset = upd["update_id"] + 1
            msg = upd.get("message") or upd.get("edited_message") or {}
            cid = str((msg.get("chat") or {}).get("id") or "")
            if cid:
                print("CHAT ID:", cid, flush=True)
                send(token, cid, "Your chat id is: %s\nPut it in config.json as telegramChatId, then restart this window." % cid)


def main():
    c = cfg()
    token = str(c.get("telegramToken") or "").strip()
    chat = str(c.get("telegramChatId") or "").strip()
    if not token:
        print("telegram_bridge: set telegramToken in config.json (from BotFather), then restart.", flush=True)
        return
    if not chat:
        discover(token)
        return
    print("telegram_bridge: listening (authorized chat %s)..." % chat, flush=True)

    offset = None
    # Drain any backlog first so an old message from before startup can't be acted on (stale-command lesson).
    try:
        for u in api(token, "getUpdates", {"timeout": 0}, timeout=15).get("result", []):
            offset = u["update_id"] + 1
    except Exception as e:
        print("drain error:", e, flush=True)

    send(token, chat, "PC Link remote online. Send: start / stop / status")

    while True:
        try:
            params = {"timeout": 30}
            if offset is not None:
                params["offset"] = offset
            resp = api(token, "getUpdates", params)
        except Exception as e:
            print("poll error:", e, flush=True)
            time.sleep(5)
            continue
        for upd in resp.get("result", []):
            offset = upd["update_id"] + 1
            msg = upd.get("message") or upd.get("edited_message") or {}
            frm = str((msg.get("chat") or {}).get("id") or "")
            text = (msg.get("text") or "").strip().lower()
            if frm != chat:                      # ignore everyone but the owner
                continue
            if text in ("start", "go", "survey", "/start"):
                action = "start"
            elif text in ("stop", "halt", "x", "/stop"):
                action = "stop"
            elif text in ("status", "?", "/status"):
                action = "status"
            elif text in ("help", "/help"):
                send(token, chat, HELP)
                continue
            else:
                send(token, chat, "Didn't get that.\n" + HELP)
                continue
            try:
                queue(action)
            except Exception as e:
                send(token, chat, "error queuing: %s" % e)
                continue
            send(token, chat, {"start": "Starting survey...", "stop": "Stopping...",
                               "status": "Checking..."}[action])


if __name__ == "__main__":
    main()
