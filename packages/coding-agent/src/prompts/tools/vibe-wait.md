Compatibility wait only: blocks until one watched turn settles, the timeout elapses, or you are interrupted.

Results self-deliver; NEVER use this to poll, detect completion, or wait out a timeout. Use only when an external caller explicitly requires a synchronous turn result; otherwise end your turn and let the runtime wake you.

- `sessions`: ids to watch; omit all sessions with a turn in flight.
- `timeout`: seconds (default 30).
