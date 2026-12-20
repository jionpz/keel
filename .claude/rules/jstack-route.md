## JStack workflow

For code changes, reviews, debugging, or questions about this repository, load its `route` skill first (or read `.jstack/vendor/plugins/flow/skills/route/SKILL.md`), then use the installed `spec` and `pstack` skills directly. If `.jstack/vendor/` is missing, run `jstack hydrate`; without `jstack`, reproduce/inspect tests, make the minimal change, verify checks, and stop at PR-ready.

Skip routing for ordinary conversation or an explicit other workflow entry, while always keeping the repo delivery boundary: verify on the real surface and never merge, enable auto-merge, or push to the default branch unless explicitly named in the current message.
