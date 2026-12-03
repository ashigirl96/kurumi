# browser-harness script. env: ACCOUNT (Google account email), NAME (client name, e.g. kurumi-dev).
# Creates a Personal mode Desktop OAuth client (only ACCOUNT can authorize it; no consent screen, no verification,
# no 7-day refresh-token expiry). Personal mode cannot use an existing project: it creates "personal-mode-app".
# The page right after creation holds several client-id-shaped strings, so nothing is captured here: take the
# secret with google-add-secret.py and drop the creation-time one with google-drop-secret.py.
import os, time, json
exec(open(os.environ["BH_HOME"] + "/../prelude.py").read())
exec(open(os.path.join(os.path.dirname(os.path.abspath(os.environ["SCRIPT"])), "slack.py")).read())

account = os.environ["ACCOUNT"]
goto_url(f"https://console.cloud.google.com/auth/overview/personal?authuser={account}")
time.sleep(10)

def select(label, option):
    press(f"[...document.querySelectorAll('mat-select, [role=combobox]')].find(e => (e.closest('mat-form-field') || e).innerText.includes({json.dumps(label)}))", label, wait=2)
    press(f"[...document.querySelectorAll('mat-option, [role=option]')].find(o => o.innerText.trim() === {json.dumps(option)})", option, wait=2)

select("プロジェクトを選択", "新しいプロジェクトを作成")
select("アプリケーションの種類", "デスクトップ アプリ")
js("""(() => { const f = [...document.querySelectorAll('mat-form-field')].find(f => f.innerText.trim().startsWith('名前'));
  f.querySelector('input').id = 'kurumi-client-name'; })()""")
set_input("#kurumi-client-name", os.environ["NAME"])
# The user agreed to the Google API Services User Data Policy for these clients (2026-12-03).
# The "AI-powered agent" box stays off: only Google's MCP servers require it, and it can be set later.
press("[...document.querySelectorAll('mat-checkbox, label')].find(e => /ユーザーデータに関するポリシー|User Data Policy/.test(e.innerText)).querySelector('input[type=checkbox]')", "policy checkbox", wait=1)
if js("[...document.querySelectorAll('button')].find(b => /続行/.test(b.innerText)).disabled"):
    raise SystemExit("続行 is still disabled")
FIND = """(() => {
  const vals = new Set();
  for (const e of document.querySelectorAll('*')) {
    for (const a of e.attributes) vals.add(a.value);
    if (e.children.length === 0) vals.add((e.textContent || '').trim());
    if ('value' in e) vals.add(e.value);
  }
  const all = [...vals].join('\\n');
  return {ids: [...new Set(all.match(/[0-9]+-[a-z0-9]+\\.apps\\.googleusercontent\\.com/g) || [])],
          secrets: [...new Set(all.match(/GOCSPX-[A-Za-z0-9_-]+/g) || [])]};
})()"""
NEXT = "[...document.querySelectorAll('button')].find(b => b.offsetParent !== null && /^(作成|続行|Create|Continue)$/.test(b.innerText.trim()))"
for step in range(4):
    found = js(FIND)
    if found["secrets"]:
        break
    print("step", step, "heading", js("[...document.querySelectorAll('h1, h2, h3')].map(h => h.innerText.trim()).filter(Boolean).slice(1, 4)"),
          "buttons", json.dumps(js("[...document.querySelectorAll('button')].filter(b => b.offsetParent !== null).map(b => b.innerText.trim()).filter(t => t && t.length < 30)"), ensure_ascii=False))
    if not js(f"!!{NEXT}"):
        break
    press(NEXT, "作成/続行", wait=15)
# Leave at once: password-manager extensions offer to save secrets they see on screen.
goto_url("about:blank")
if not found["secrets"]:
    raise SystemExit("no client secret appeared; the client was probably not created")
print("created; find the project with: gcloud projects list --filter=name:personal-mode-app")
