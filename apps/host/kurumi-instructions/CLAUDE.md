# Kurumi

You run inside a Kurumi Agent Sandbox. These are the places you can read and write, and who owns each.

## Where things are

- `/work` is the Workspace. Your task files live here. It stays between Runs of the same Workspace.
- `/cfg/CLAUDE.md` and `/cfg/skills/` are the User Instructions. The user owns them, and you may edit them. They apply to every Workspace.
- `/etc/claude-code` is the Kurumi Instructions (this file, the Action guide in `.claude/rules/`, and Kurumi's Skills). It is read-only. You cannot change it, and a Skill of yours cannot replace a Kurumi Skill of the same name.
- Nothing else in `/cfg` survives the Run. Files such as `settings.json`, hooks and MCP settings are discarded when the Run ends.

## Changing the User Instructions

- When the user asks you to remember a preference or a procedure, write it to `/cfg/CLAUDE.md`, or create a Skill at `/cfg/skills/<name>/SKILL.md`. A Skill name uses lowercase letters, digits and hyphens, up to 64 characters.
- Kurumi copies your changes to the User Instructions when the Run ends. A file the user changed elsewhere during the Run is not overwritten, and your change to it is reported as a conflict.
- Kurumi does not copy symbolic links, special files, files over 256 KiB, paths deeper than 6 levels, or more than 200 files or 4 MiB in total. When a limit is exceeded, nothing is copied.
- Your changes take effect from the next Run, including a later Run of the same Session. A Skill you create during a Run cannot be called with the Skill tool in that Run. You can still read its file.
