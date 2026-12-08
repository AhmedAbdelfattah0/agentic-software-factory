# ASTF-200 real-model qualification (the ASTF-156 journey with both reviewers real)

Run on the commit in source-sha.txt (sanitized copy). Ticket ended shipped, nothing Blocked.

- Real models: CI diagnosis, writer, primary review (claude-opus-5-5) and second opinion (claude-opus-4-8), each served only by its requested model. The argv is the carrier's own; the shim adds nothing.
- The second reviewer wrote prose before its JSON both times and was read.
- The first gate collection was refused (`incomplete_contract`) and both reviewers were asked again automatically.
- Scripted fixture setup: the seeded defect (FAKE-seed) and the first candidate's review. GitHub is fake. No Codex route ran.
- Later commits on this branch change API-billing environment handling, the recorded truncation flag, path resolution and Windows variable names only; the subscription path exercised here is unchanged.
