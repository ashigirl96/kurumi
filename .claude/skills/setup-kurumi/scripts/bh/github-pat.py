# browser-harness script. env: NAME (token name), REPO (owner/name), OUT (0600 file to write the token to),
# STEP=fill (default: fill the form and press Generate) or capture (read the token page after the user confirmed access).
# Fills the fine-grained PAT form (365 days, one repository, Contents/Pull requests/Issues RW, Metadata R).
# GitHub asks for sudo (password/passkey) on Generate; that step is the user's. Never prints or screenshots the value.
import os, time, json, urllib.parse
exec(open(os.environ["BH_HOME"] + "/../prelude.py").read())
exec(open(os.path.join(os.path.dirname(os.path.abspath(os.environ["SCRIPT"])), "slack.py")).read())

name, repo, out = os.environ["NAME"], os.environ["REPO"], os.environ["OUT"]
owner, repo_name = repo.split("/")
step = os.environ.get("STEP", "fill")

def state():
    return js("""(() => ({path: location.pathname,
      sudo: /Confirm access|sudo/i.test(document.title + ' ' + ((document.querySelector('h1') || {}).innerText || '')),
      heading: ((document.querySelector('h1, .Subhead-heading') || {}).innerText || '').trim()}))()""")

if step == "fill":
    q = urllib.parse.urlencode({"name": name, "description": f"Kurumi ({repo})", "target_name": owner, "expires_in": 365,
                                "contents": "write", "pull_requests": "write", "issues": "write", "metadata": "read"})
    goto_url(f"https://github.com/settings/personal-access-tokens/new?{q}")
    time.sleep(5)
    press("document.querySelector('input[type=radio][name=install_target][value=selected]')", "Only select repositories", wait=1)
    press("[...document.querySelectorAll('button, summary')].find(b => /Select repositories/.test(b.innerText))", "Select repositories", wait=1)
    cdp("Input.insertText", text=repo_name)
    time.sleep(2)
    press(f"[...document.querySelectorAll('[role=option], [role=menuitemcheckbox], label')].find(o => o.innerText.trim().split('\\n')[0].endsWith({json.dumps(repo_name)}))", repo_name, wait=1)
    press_key("Escape")
    time.sleep(1)
    picked = js("""[...document.querySelectorAll('input[type=radio][name=install_target][value=selected]')][0].checked""")
    summary = js(f"document.body.innerText.includes({json.dumps(repo)}) || document.body.innerText.includes({json.dumps(repo_name)})")
    print("only selected", picked, "repo shown", summary)
    if not (picked and summary):
        raise SystemExit("repository selection went wrong")
    # The first press only closes the repository picker, so press until the summary dialog shows.
    for _ in range(3):
        press("[...document.querySelectorAll('button')].filter(b => b.innerText.trim() === 'Generate token' && b.offsetParent !== null)[0]", "Generate token", wait=2)
        dlg = js("(() => { const d = [...document.querySelectorAll('[role=dialog], dialog[open], modal-dialog')].find(d => d.offsetParent !== null || d.open); return d ? d.innerText.slice(0, 400) : null; })()")
        if dlg:
            break
    print("dialog", json.dumps(dlg, ensure_ascii=False))
    if dlg:
        press("[...document.querySelectorAll('[role=dialog] button, dialog[open] button')].filter(b => b.innerText.trim() === 'Generate token' && b.offsetParent !== null).pop()", "confirm Generate token", wait=4)
    print("state", json.dumps(state(), ensure_ascii=False))
    raise SystemExit(0)

# capture
st = state()
print("state", json.dumps(st, ensure_ascii=False))
token = js("""(() => { const vals = [...document.querySelectorAll('input, code, span, div, clipboard-copy')].flatMap(e => [e.value, e.getAttribute && e.getAttribute('value'), e.children && e.children.length === 0 ? e.textContent.trim() : null]);
  return [...new Set(vals.filter(v => /^github_pat_[A-Za-z0-9_]+$/.test(v || '')))]; })()""")
print("tokens on page", len(token))
if len(token) != 1:
    raise SystemExit("expected exactly one token on the page")
fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
os.write(fd, (token[0] + "\n").encode()); os.close(fd)
# Leave the page at once: password-manager extensions offer to save a token they see on screen.
goto_url("about:blank")
print("wrote token to", out)
