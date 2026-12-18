Create or inspect a dependency-gated flow task DAG.

- `action: "add"`: add one or more tasks `{ id, prompt, name?, dependsOn?, group? }`. Validation is atomic: duplicate/invalid ids, unknown dependencies, self-dependencies, and cycles reject the whole batch.
- Ready tasks (all dependencies done) spawn workers automatically. Successors inherit completed dependency results in their brief; a failed task propagates failure, marks transitive dependents `blocked`, and does not spawn them.
- `action: "list"`: show task states, sessions, failures, and results.
- Flow requires an active `flow` strategy.
