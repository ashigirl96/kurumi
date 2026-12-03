# browser-harness script. env: ACCOUNT, PROJECT, CLIENT, LAST4 (the last 4 characters the console shows for the secret to drop).
# Disables, then deletes one client secret, picked by its masked "****LAST4" label so the new secret is never touched.
import os, time, json
exec(open(os.environ["BH_HOME"] + "/../prelude.py").read())
exec(open(os.path.join(os.path.dirname(os.path.abspath(os.environ["SCRIPT"])), "slack.py")).read())

account, project, client, last4 = (os.environ[k] for k in ("ACCOUNT", "PROJECT", "CLIENT", "LAST4"))
goto_url(f"https://console.cloud.google.com/auth/clients/{client}?project={project}&authuser={account}")
for _ in range(30):
    time.sleep(1)
    if js("[...document.querySelectorAll('button')].some(b => b.innerText.includes('Add secret'))"):
        break
time.sleep(2)
# The block of one secret: the smallest ancestor of its "****LAST4" label that also holds the disable/delete controls.
ROW = """(() => { const m = [...document.querySelectorAll('*')].find(e => [...e.childNodes].some(n => n.nodeType === 3 && n.textContent.trim() === '****""" + last4 + """'));
  if (!m) return null; let box = m; while (box.parentElement && !/無効にする|有効にする|Disable|Enable/.test(box.innerText)) box = box.parentElement;
  return box; })()"""
print("row", js(f"(() => {{ const r = {ROW}; return r ? r.innerText.replace(/\\s+/g, ' ').slice(0, 120) : null; }})()"))
if js(f"(() => {{ const r = {ROW}; return !!r && /無効にする|Disable/.test(r.innerText); }})()"):
    press(f"[...({ROW}).querySelectorAll('button, a')].find(b => /^(無効にする|Disable)$/.test(b.innerText.trim()))", "disable", wait=2)
    dlg = js("(() => { const d = [...document.querySelectorAll('[role=dialog], mat-dialog-container')].find(d => d.offsetParent !== null); return d ? [d.innerText.replace(/\\s+/g, ' ').slice(0, 200), [...d.querySelectorAll('button')].map(b => b.innerText.trim())] : null; })()")
    print("disable dialog", json.dumps(dlg, ensure_ascii=False))
    if dlg:
        press("[...document.querySelectorAll('[role=dialog] button, mat-dialog-container button')].find(b => /^(無効化|無効にする|Disable)$/.test(b.innerText.trim()))", "confirm disable", wait=3)
# The trash button has no label: it is the first button after the "****LAST4" label, and for a disabled secret
# the button right after it is "有効にする". Anything else means the layout changed, so stop.
TRASH = """(() => { const m = [...document.querySelectorAll('*')].find(e => [...e.childNodes].some(n => n.nodeType === 3 && n.textContent.trim() === '****""" + last4 + """'));
  const after = [...document.querySelectorAll('button')].filter(b => m && (m.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING));
  return after.length > 1 && after[0].innerText.trim() === '' && /^(有効にする|Enable)$/.test(after[1].innerText.trim()) ? after[0] : null; })()"""
press(TRASH, "trash button of the disabled secret", wait=2)
dlg = js("(() => { const d = [...document.querySelectorAll('[role=dialog], mat-dialog-container')].find(d => d.offsetParent !== null); return d ? [d.innerText.replace(/\\s+/g, ' ').slice(0, 200), [...d.querySelectorAll('button')].map(b => b.innerText.trim())] : null; })()")
print("delete dialog", json.dumps(dlg, ensure_ascii=False))
if not dlg or f"****{last4}" not in dlg[0]:
    raise SystemExit("delete dialog does not name the secret; not confirming")
press("[...document.querySelectorAll('[role=dialog] button, mat-dialog-container button')].find(b => /^(削除|Delete)$/.test(b.innerText.trim()))", "confirm delete", wait=4)
print("still shown", js(f"document.body.innerText.includes('****{last4}')"))
print("masks now", js("document.body.innerText.match(/\\*{4}[A-Za-z0-9_-]{4}/g)"))
