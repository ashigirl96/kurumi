# browser-harness script. env: APP (app id).
# Turns on "Enable Slack MCP Server" (Agents page). The manifest has no key for it.
import os, time, json
exec(open(os.environ["BH_HOME"] + "/../prelude.py").read())
exec(open(os.path.join(os.path.dirname(os.path.abspath(os.environ["SCRIPT"])), "slack.py")).read())

app = os.environ["APP"]
goto_url(f"https://api.slack.com/apps/{app}/app-assistant")
time.sleep(6)
SWITCH = "[...document.querySelectorAll('input[type=checkbox], [role=switch]')].find(e => (e.getAttribute('aria-label') || '').includes('Enable Slack MCP Server'))"
state = lambda: js(f"(() => {{ const e = {SWITCH}; return e ? (e.checked === true || e.getAttribute('aria-checked') === 'true') : null; }})()")
if state() is None:
    raise SystemExit("no Enable Slack MCP Server switch")
if not state():
    js(f"{SWITCH}.click()")
    time.sleep(3)
    dlg = js("(() => { const d = [...document.querySelectorAll('[role=dialog]')].find(d => d.offsetParent !== null); return d ? [d.innerText.replace(/\\s+/g, ' ').slice(0, 200), [...d.querySelectorAll('button')].map(b => b.innerText.trim())] : null; })()")
    if dlg:
        print("dialog", json.dumps(dlg, ensure_ascii=False))
        press("[...document.querySelectorAll('[role=dialog] button')].filter(b => b.offsetParent !== null && !/cancel|キャンセル/i.test(b.innerText)).pop()", "confirm", wait=3)
goto_url(f"https://api.slack.com/apps/{app}/app-assistant")
time.sleep(6)
print("mcp enabled", state())
