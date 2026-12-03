# browser-harness script. env: APP (app id), WORKSPACE (workspace name), OUT (0600 file to write the bot token to).
# Installs the app to its workspace (pressing Allow on the user's behalf) and writes the bot token (xoxb-) to OUT.
# Never prints or screenshots the value.
import os, time
exec(open(os.environ["BH_HOME"] + "/../prelude.py").read())
exec(open(os.path.join(os.path.dirname(os.path.abspath(os.environ["SCRIPT"])), "slack.py")).read())

app, workspace, out = os.environ["APP"], os.environ["WORKSPACE"], os.environ["OUT"]
goto_url(f"https://api.slack.com/apps/{app}/install-on-team")
time.sleep(5)
press(button(f"Install to {workspace}"), "install button", wait=5)
print("consent url", js("location.host + location.pathname"))
press("[...document.querySelectorAll('button, input[type=submit]')].find(b => /^(Allow|許可する)$/.test((b.innerText || b.value || '').trim()))", "Allow", wait=6)
print("after allow", js("location.host + location.pathname"))
if "install-on-team" not in js("location.pathname"):
    goto_url(f"https://api.slack.com/apps/{app}/install-on-team")
    time.sleep(5)

got = capture_copies("document")
bots = [v for v in (got or []) if v.startswith("xoxb-")]
print("copied", len(got or []), "bot tokens", len(bots))
if len(bots) != 1:
    raise SystemExit("expected exactly one bot token")
fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
os.write(fd, (bots[0] + "\n").encode()); os.close(fd)
print("wrote bot token to", out)
