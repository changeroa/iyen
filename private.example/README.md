# private.example

Template for the personal layer that the personal-data aspect (`runtime/aspects/personal.mjs`, docs/ASPECTS.md) reads from
`$IYEN_PRIVATE_DIR` (default `~/.dori/private`). The real directory lives only on the machine and is never committed
(`private/` is gitignored). Copy this tree to `~/.dori/private` and replace the fake values.

- `identity/people.json`: `{"roles": {"<role>": {"<platform>": "<id>" | ["<id>", ...]}}}`. Platforms: slack, discord,
  telegram, email, google-calendar, tailnet. The first ID of a list is the one used for sending; every ID maps back to the role.
  Core code says `'@owner-dm'`; text files (prompts, job.env, briefs, LEAD.md) say `{{@owner-dm:slack}}`.
- `jobs/<job>/`: personal scheduled jobs (job.env, prompt.md, gate, message.txt). `cron/bin/run-job <job>` looks in the public
  `cron/jobs` first, then here.
- `prompts/lead/*.md`: personal LEAD.md sections. `runtime/LEAD.md` marks their place with
  `<!-- private-include: prompts/lead/x.md -->`; `node runtime/lead-prompt.mjs` prints the merged prompt.

No tokens, passwords or keys belong here; those stay in `~/.dori/secrets` and 1Password.
A missing directory makes every advice a pass-through after one warning on stderr.
