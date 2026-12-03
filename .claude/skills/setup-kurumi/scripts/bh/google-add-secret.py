# browser-harness script. env: ACCOUNT, PROJECT (project id), CLIENT (client id), OUT (0700 directory; writes client-secret, 0600).
# Adds a new secret to an OAuth client and captures it. The console shows a secret only once, right after it is
# created, so this is also the way to recover a lost secret. Never prints or screenshots the value.
import os, time, json
exec(open(os.environ["BH_HOME"] + "/../prelude.py").read())
exec(open(os.path.join(os.path.dirname(os.path.abspath(os.environ["SCRIPT"])), "slack.py")).read())

account, project, client, out = (os.environ[k] for k in ("ACCOUNT", "PROJECT", "CLIENT", "OUT"))
goto_url(f"https://console.cloud.google.com/auth/clients/{client}?project={project}&authuser={account}")
ADD = "[...document.querySelectorAll('button')].find(b => b.offsetParent !== null && b.innerText.includes('Add secret'))"
for _ in range(30):
    time.sleep(1)
    if js(f"!!{ADD}"):
        break
FIND = "[...new Set((document.body.innerText + ' ' + [...document.querySelectorAll('*')].flatMap(e => [...e.attributes].map(a => a.value)).join(' ')).match(/GOCSPX-[A-Za-z0-9_-]{20,}/g) || [])]"
before = js(FIND)
press(ADD, "Add secret", wait=8)
secrets = [s for s in js(FIND) if s not in before]
print("new secrets", len(secrets))
if len(secrets) != 1:
    goto_url("about:blank")
    raise SystemExit("expected exactly one new secret")
fd = os.open(os.path.join(out, "client-secret"), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
os.write(fd, (secrets[0] + "\n").encode()); os.close(fd)
# Leave at once: password-manager extensions offer to save secrets they see on screen.
goto_url("about:blank")
print("wrote client-secret to", out)
