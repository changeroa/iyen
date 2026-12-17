# archive/codex-runtime

The Codex-runtime version of iyen as it was on main before the live dori sync (also tagged `codex-runtime-archive`).
Kept for reference only: nothing here is built, tested or installed. Do not run `install.sh` from here: it runs
`git pull --ff-only` on ~/.dori/src and re-links the global `dori` binary.

- `skills/iyen`: the Codex lead skill (replaced by runtime/LEAD.md)
- `apps/invoked`: the Cloudflare cf lane; its tests import the Codex skill tree, which harness/skills/dori-mode replaced
- `docs/specs`: codex-runtime-migration.md, current-session-activation.md
- `install.sh`
