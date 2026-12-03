# browser-harness script. env: URL_FILE (consent URL from oauth-connect.sh), WORKSPACE (expected workspace name).
# Presses Allow on Slack's user-token consent page after checking it is for WORKSPACE, and waits for Kurumi's
# 127.0.0.1 callback. The page carries no secrets.
import os, time, json
exec(open(os.environ["BH_HOME"] + "/../prelude.py").read())

workspace = os.environ["WORKSPACE"]
goto_url(open(os.environ["URL_FILE"]).read().strip())
time.sleep(6)
text = js("document.body.innerText")
print("host", js("location.host"), "buttons", json.dumps(js("[...document.querySelectorAll('button')].filter(b => b.offsetParent !== null).map(b => b.innerText.trim()).filter(Boolean).slice(0, 8)"), ensure_ascii=False))
if workspace not in text:
    shot("slack-consent")
    raise SystemExit(f"consent page does not name workspace {workspace}; see the screenshot")
js("[...document.querySelectorAll('button')].find(b => b.offsetParent !== null && /^(許可する|Allow)$/.test(b.innerText.trim())).click()")
for _ in range(20):
    time.sleep(1)
    if js("location.host").startswith("127.0.0.1"):
        break
print("returned to", js("location.host"))
goto_url("about:blank")
