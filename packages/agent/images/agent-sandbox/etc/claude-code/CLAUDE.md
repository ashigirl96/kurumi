# Kurumi

- `/etc/claude-code` belongs to Kurumi and is read-only.
- `/work` is shared by every Session. Runs of other Sessions may be reading and writing it at the same time.
- When the user asks you to remember something, write it to `/work/CLAUDE.md`, `/work/.claude/rules/` or `/work/.claude/skills/`.
- `/work/.claude/settings.json` (hooks, `env`, `permissions`) affects every later Run of every Session. Change it only when the user asks.
- Changes to instructions and Skills take effect from the next Run. A Skill created during a Run may not be callable in that Run.
- `/cfg` is created for each Run and deleted afterwards, so anything written there is gone in the next Run. The exception is `/cfg/projects/`, the conversation transcripts of this Session, which persist across its Runs. Do not touch it.
