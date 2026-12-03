# browser-harness script. env: APP (app id), OUT (0600 file to write the token to).
# Generates the app-level token (xapp-) with connections:write on Basic Information and writes it to OUT.
# Slack has no API for this token. Never prints or screenshots the value.
import os, time, json
exec(open(os.environ["BH_HOME"] + "/../prelude.py").read())
exec(open(os.path.join(os.path.dirname(os.path.abspath(os.environ["SCRIPT"])), "slack.py")).read())

app, out = os.environ["APP"], os.environ["OUT"]
modal = "document.querySelector('.ReactModal__Content[role=dialog]')"
goto_url(f"https://api.slack.com/apps/{app}/general")
time.sleep(5)
press(button("Generate Token and Scopes"), "generate app-level token", wait=2)
set_input("input[name=app_level_tokens_generate_modal_description], #app_level_tokens_generate_modal_description", "socket-mode")
press(button("Add Scope", modal), "Add Scope", wait=1)
# Clicking options by position picks a neighbour; the opened combobox has focus, so type and confirm instead.
cdp("Input.insertText", text="connections:write")
time.sleep(1)
press_key("Enter")
time.sleep(1)
text = js(f"{modal}.innerText")
if "connections:write" not in text or "authorizations:read" in text:
    raise SystemExit("scope selection went wrong; cancel the modal and retry")
press(button("Generate", modal), "Generate", wait=3)

got = capture_copies(modal)
tokens = [v for v in (got or []) if v.startswith("xapp-")]
print("copied", len(got or []), "app tokens", len(tokens))
if len(tokens) != 1:
    raise SystemExit("expected exactly one app-level token")
fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
os.write(fd, (tokens[0] + "\n").encode()); os.close(fd)
press(button("Done", modal), "Done", wait=1)
print("wrote app-level token to", out)
