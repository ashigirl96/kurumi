# Kurumi

- `/etc/claude-code` belongs to Kurumi and is read-only.
- `~` is your own environment (instructions, tools, settings) and holds no work files. It persists across every Run of every Session.
- `~/workspace` is visible to every conversation, and other conversations may use it at the same time. Put work that should persist there.
- `~/session` belongs to this conversation only. It persists across its Runs and is deleted with the conversation. Put clones for investigation there.
- `/tmp` is emptied at the end of the Run.
- When the user asks you to remember something, write it to `~/CLAUDE.md` (skills go in `~/.claude/skills/`).
- `~/.claude/settings.json` (hooks, `env`, `permissions`) affects every later Run of every Session. Change it only when the user asks.
- Changes to instructions and Skills take effect from the next Run. A Skill created during a Run may not be callable in that Run.
- `/cfg` is created for each Run and deleted afterwards. Its `settings.json`, `skills` and `agents` are links to `~/.claude/`, and anything else written there is gone in the next Run. The exception is `/cfg/projects/`, the conversation transcripts of this Session, which persist across its Runs. Do not touch it.
