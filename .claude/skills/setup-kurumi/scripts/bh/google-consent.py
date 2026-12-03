# browser-harness script. env: URL_FILE (the consent URL written by google-connect.sh), ACCOUNT (Google account email).
# Walks Google's consent pages on the user's behalf: picks ACCOUNT, ticks the requested scopes, presses
# Continue/Allow, and stops once Google redirects to Kurumi's 127.0.0.1 callback. Consent pages carry no secrets.
import os, time, json
exec(open(os.environ["BH_HOME"] + "/../prelude.py").read())
exec(open(os.path.join(os.path.dirname(os.path.abspath(os.environ["SCRIPT"])), "slack.py")).read())

account = os.environ["ACCOUNT"]
goto_url(open(os.environ["URL_FILE"]).read().strip())
NEXT = "[...document.querySelectorAll('button, [role=button]')].find(b => b.offsetParent !== null && /^(続行|次へ|許可|Continue|Next|Allow)$/.test(b.innerText.trim()))"
for step in range(8):
    time.sleep(4)
    host = js("location.host")
    if host.startswith("127.0.0.1"):
        print("returned to", host, "body:", js("document.body.innerText.slice(0, 80)"))
        break
    print("step", step, host, js("(document.querySelector('h1') || {}).innerText"),
          json.dumps(js("[...document.querySelectorAll('button, [role=button]')].filter(b => b.offsetParent !== null).map(b => b.innerText.trim()).filter(t => t && t.length < 30).slice(0, 8)"), ensure_ascii=False))
    pick = f"document.querySelector('[data-email={json.dumps(account)}], [data-identifier={json.dumps(account)}]')"
    # The consent page also shows the account under the same attributes, so pick it only where there is no Next.
    if not js(f"!!{NEXT}") and js(f"!!{pick}"):
        press(pick, "account", wait=1)
        continue
    boxes = js("[...document.querySelectorAll('input[type=checkbox]')].filter(c => !c.checked && c.offsetParent !== null).length")
    if boxes:
        # "Select all" ticks the others as well, so read each box's state at the moment it would be clicked.
        js("[...document.querySelectorAll('input[type=checkbox]')].forEach(c => c.checked || c.offsetParent === null || c.click())")
        print("ticked", boxes)
        time.sleep(1)
    if js(f"!!{NEXT}"):
        # A mouse click at the button's position does nothing on the consent page; the element's own click() does.
        js("window.scrollTo(0, document.body.scrollHeight)")
        js(f"{NEXT}.click()")
    else:
        shot(f"google-consent-{step}")
        raise SystemExit("no continue button; see the screenshot")
else:
    raise SystemExit("did not return to the callback")
goto_url("about:blank")
