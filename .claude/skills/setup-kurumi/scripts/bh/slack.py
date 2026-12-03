# Helpers shared by the Slack browser-harness scripts. Loaded with exec() after prelude.py.
import json, time

def center(expr):
    return js("(() => { const e = " + expr + "; if (!e) return null; e.scrollIntoView({block: 'center'}); const r = e.getBoundingClientRect(); return [r.x + r.width/2, r.y + r.height/2]; })()")

def press(expr, what, wait=3):
    pos = center(expr)
    if not pos:
        raise SystemExit(f"not found: {what}; buttons: " + json.dumps(js("[...document.querySelectorAll('button, a[role=button], input[type=submit]')].map(b => (b.innerText || b.value || '').trim()).filter(Boolean).slice(0, 20)"), ensure_ascii=False))
    time.sleep(0.5)
    click_at_xy(*center(expr))
    time.sleep(wait)

def button(text, scope="document"):
    return f"[...{scope}.querySelectorAll('button, a, input[type=submit]')].find(b => (b.innerText || b.value || '').trim() === {json.dumps(text)})"

def capture_copies(scope_expr):
    """Clicks every visible "Copy" button inside scope_expr and returns what the page tried to put on the clipboard.
    The page's clipboard calls are intercepted, so the user's clipboard is never written."""
    return js("""(async () => {
      const got = [];
      if (navigator.clipboard) navigator.clipboard.writeText = t => { got.push(t); return Promise.resolve(); };
      const exec = document.execCommand.bind(document);
      document.execCommand = (cmd, ...rest) => {
        if (cmd === 'copy') { const a = document.activeElement; got.push(a && 'value' in a && a.value ? a.value : String(document.getSelection())); return true; }
        return exec(cmd, ...rest);
      };
      const scope = """ + scope_expr + """;
      if (!scope) return null;
      for (const b of [...scope.querySelectorAll('button')].filter(b => b.innerText.trim() === 'Copy' && b.offsetParent !== null)) {
        b.click(); await new Promise(r => setTimeout(r, 500));
      }
      return got;
    })()""")
