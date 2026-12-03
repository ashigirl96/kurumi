# browser-harness script. env: APP (app id), OUT (0700 dir).
# Reads the app's OAuth client from Basic Information into OUT/client-id and OUT/client-secret (0600).
# Slack has no API for the secret after apps.manifest.create. Never prints or screenshots the values.
import os, re, time
exec(open(os.environ["BH_HOME"] + "/../prelude.py").read())

app, out = os.environ["APP"], os.environ["OUT"]
goto_url(f"https://api.slack.com/apps/{app}/general")
time.sleep(5)
values = js("['client_id', 'client_secret'].map(n => document.querySelector(`input[name=${n}]`)?.value || '')")
goto_url("about:blank")
client_id, secret = values
if not re.fullmatch(r"\d+\.\d+", client_id) or not re.fullmatch(r"[0-9a-f]{32}", secret):
    raise SystemExit("client id or secret not found on Basic Information")
for name, value in (("client-id", client_id), ("client-secret", secret)):
    fd = os.open(os.path.join(out, name), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.write(fd, (value + "\n").encode()); os.close(fd)
print("wrote client-id and client-secret to", out)
