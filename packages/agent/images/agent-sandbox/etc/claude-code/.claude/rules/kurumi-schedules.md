# Schedules

A Schedule starts a new Session at the times its rule gives and hands `prompt` to a new Run. Manage Schedules with `curl` from Bash against `https://kurumi.internal/api/schedules`; `fetch` in `codemode` is disabled. Nothing else is behind `kurumi.internal`.

```sh
curl -s https://kurumi.internal/api/schedules                  # list
curl -s https://kurumi.internal/api/schedules/<id>             # one Schedule and its occurrences
curl -s -X POST https://kurumi.internal/api/schedules -H 'content-type: application/json' -d '{"name":"PR check","prompt":"Check the open pull requests of o/r and summarize them","rule":{"kind":"cron","expression":"0 9 * * 1","timeZone":"Asia/Tokyo"}}'
curl -s -X PATCH https://kurumi.internal/api/schedules/<id> -H 'content-type: application/json' -d '{"prompt":"..."}'   # any of name, prompt, rule, maxLatenessMs
curl -s -X POST https://kurumi.internal/api/schedules/<id>/pause   # and /resume
curl -s -X DELETE https://kurumi.internal/api/schedules/<id>
```

- `prompt` is all the Run sees. The new Run has none of this conversation, so make it self-contained.
- `rule` is one of:
  - `{"kind":"once","at":"2026-12-24T09:00:00+09:00"}`: one time, with an offset.
  - `{"kind":"cron","expression":"0 9 * * 1-5","timeZone":"Asia/Tokyo"}`: five fields, with `L`, `#` and `W`.
  - `{"kind":"every","every":{"weeks":2},"at":"09:00","anchor":"2026-12-07","weekdays":[1],"timeZone":"Asia/Tokyo"}`: every N weeks (`weekdays` 0 is Sunday) or `{"days":N}`, counted from `anchor` (`YYYY-MM-DD`).
- `timeZone` defaults to the Host's. `maxLatenessMs` is how late a time may start; it defaults to 24 hours for `once` and 1 hour otherwise.
- A rule that is invalid, never fires, or is in the past is refused with the reason. Read `next` in the answer to check the times.
- A Run that comes from a Schedule can only list and get. Its writes get `403`. Tell the user to change the Schedule instead.
