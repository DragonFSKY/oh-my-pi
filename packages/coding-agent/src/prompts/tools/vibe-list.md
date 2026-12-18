Worker-session roster: id, state (`starting`/`running`/`idle`/`dead`), model, turn count, queued messages, one-line latest activity. Killed sessions collapse to a trailing line of ids.

Use to recover the roster; NEVER poll it for progress or completion.
