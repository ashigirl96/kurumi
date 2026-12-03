# browser-harness script. env: WORKSPACE (Slack workspace name), TEAM (team id), ITEM (vault item title), TAG,
# STEP=all (default: generate, then capture) or capture (capture the newest existing row only).
# Generates an App Configuration Token on api.slack.com/apps and stores access + refresh tokens via vault-put.sh.
# The page keeps the values out of the DOM and only writes them to the clipboard on "Copy", so the clipboard
# calls are intercepted inside the page; the user's clipboard is never touched. Never prints or screenshots values.
import os, time, json, subprocess
exec(open(os.environ["BH_HOME"] + "/../prelude.py").read())

workspace, team, item, tag = (os.environ[k] for k in ("WORKSPACE", "TEAM", "ITEM", "TAG"))
step = os.environ.get("STEP", "all")
put = os.path.join(os.path.dirname(os.path.abspath(os.environ["SCRIPT"])), "..", "vault-put.sh")

def center(expr):
    return js("(() => { const e = " + expr + "; if (!e) return null; const r = e.getBoundingClientRect(); return [r.x + r.width/2, r.y + r.height/2]; })()")

goto_url("https://api.slack.com/apps")
time.sleep(5)

if step == "all":
    js("""[...document.querySelectorAll('button, a')].find(e => /^\\s*Generate Token\\s*$/.test(e.innerText)).click()""")
    time.sleep(2)
    dialog = "document.querySelector('.ReactModal__Content[role=dialog]')"
    click_at_xy(*center(f"[...{dialog}.querySelectorAll('button, [role=combobox], [class*=select]')].find(e => /Select a workspace/.test(e.innerText))"))
    time.sleep(1)
    opt = center(f"""[...document.querySelectorAll('[role=option], [class*=option]')].find(o => o.innerText.trim() === {json.dumps(workspace)})""")
    if not opt:
        raise SystemExit(f"no workspace option {workspace}")
    click_at_xy(*opt)
    time.sleep(1)
    click_at_xy(*center(f"[...{dialog}.querySelectorAll('button')].find(b => b.innerText.trim() === 'Generate')"))
    time.sleep(4)

copied = js("""(async () => {
  const got = [];
  const cb = navigator.clipboard;
  if (cb) cb.writeText = t => { got.push(t); return Promise.resolve(); };
  const exec = document.execCommand.bind(document);
  document.execCommand = (cmd, ...rest) => {
    if (cmd === 'copy') { const a = document.activeElement; got.push(a && 'value' in a && a.value ? a.value : String(document.getSelection())); return true; }
    return exec(cmd, ...rest);
  };
  const rows = [...document.querySelectorAll('tr')].filter(r => r.querySelector('td') && r.querySelector('td').innerText.trim() === """ + json.dumps(workspace) + """);
  if (rows.length === 0) return {error: 'no row'};
  const row = rows[rows.length - 1];
  for (const b of [...row.querySelectorAll('button')].filter(b => b.innerText.trim() === 'Copy')) { b.click(); await new Promise(r => setTimeout(r, 500)); }
  return {count: got.length, access: got.filter(v => v.startsWith('xoxe.xoxp-')), refresh: got.filter(v => /^xoxe-/.test(v))};
})()""")
if copied.get("error"):
    raise SystemExit(copied["error"])
print("copied", copied["count"], "access", len(copied["access"]), "refresh", len(copied["refresh"]))
if len(copied["access"]) != 1 or len(copied["refresh"]) != 1:
    raise SystemExit("expected exactly one access and one refresh token")
r = subprocess.run(["sh", put, item, tag, "access-token", "refresh-token", "team-id:text"],
                   input=f"{copied['access'][0]}\n{copied['refresh'][0]}\n{team}\n", text=True, capture_output=True)
print(r.stdout.strip(), r.stderr.strip(), "exit", r.returncode)
