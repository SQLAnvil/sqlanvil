# prd-ids: the ID ledger

This branch is not code. It is the **ID ledger** of this repository's PRDs, kept by
[prd-toolkit](https://github.com/PRDAnvil/prd-toolkit). Every time someone working on a PRD needs a new
ID (a requirement, an acceptance criterion, a test case, an error entry, a change number), the
toolkit claims it here first. Claiming before use means two branches, two clones or two sessions
can never take the same number.

## What is on it

- **One `<prd folder>.ids` file per PRD folder** in the repository. A repository with several
  PRDs keeps a separate sequence for each.
- **One line per claim**, in the order the claims were made:

  ```
  <ID> <YYYY-MM-DD> seed
  <ID> <YYYY-MM-DD> claim
  ```

  Each line is the ID, the date, and `claim`. The first lines of a file end in `seed` instead:
  they record the highest numbers already used when the ledger started, read from every branch.
- **This README**, which the toolkit writes. Don't edit it: the next claim puts back the
  toolkit's own text.

A line names no branch, title or person, and the commits carry the neutral identity
`prd-toolkit <prd-toolkit@invalid>`. The branch is pushed before any review and is never
rewritten, so nothing more is ever written here.

## Leave it alone

This branch only ever moves forward, one claim commit at a time. Doing any of the following
breaks numbering for everyone working on the repository:

- **Don't merge it** into another branch, or another branch into it. It shares no history
  with `main` and never will.
- **Don't rebase, reset or force-push it.** A claim that disappears from the ledger can be
  handed out again, and two changes end up with one ID.
- **Don't delete it.** The next claim would start a new ledger from the numbers on the branches
  it can see, and an ID that was claimed but is not yet on any pushed branch would be handed
  out again.
- **Don't edit, add or remove lines by hand.** Claim an ID with the toolkit instead.
- **Don't protect it against pushes** from the people who change the PRD. Every claim is a
  push.

You never need to check it out. The toolkit fetches it by itself, even in a shallow or
single-branch clone.

## Claiming an ID

The toolkit claims for you whenever it needs a number:

- `prd change ids claim <prd dir> <kind> [<kind> …]` claims one ID per kind and prints them.
  The kinds are `FR`, `NFR`, `UJ`, `S`, `P`, `A`, `CS`, `E`, `AC-<nnn>` and `T-<nnn>`.
- `prd error new` claims the error entry's `E-nnn`.
- `prd change record` claims the change number `CH-nnn`.
- `prd links changeset` claims the change set's `CS-nnn`.

Each claim fetches this branch, takes one above the highest number on it and in your working
tree, and pushes one commit, `ids: claim <IDs> [skip ci]`. If another claim got there first,
it fetches again and retries. A claim never changes your working tree, your index or `HEAD`.

**Gaps are expected.** An ID claimed for a change that was later dropped is never handed out
again, so numbers in the PRD can skip. Lint only checks that IDs stay in ascending order.

**The PRD version is not claimed here.** A change carries its change number `CH-nnn` while it
is in review. Its version is written when the branch lands (`prd change land`), in landing
order, so two branches never fight over a version.

## When a claim is refused

A claim never falls back to a local number, because a number nobody else can see is the
problem this branch exists to prevent. Each refusal says what to fix:

| The refusal says | What to do |
|---|---|
| `cannot reach the remote …; retry when it is reachable` | Get back on the network, or fix the remote's credentials, and run the command again. |
| `the remote … refused the claim: …` | A host rule blocked the push. Exempt `prd-ids` from branch protection and push rules for everyone who changes the PRD. Allow unsigned commits and the `ids: claim … [skip ci]` message on this branch. |
| `…; if the host requires a known committer, set PRD_IDS_IDENTITY=repository` | The host accepts only a known committer. Set `PRD_IDS_IDENTITY=repository`, and claims are then committed under your repository's git identity. |
| `5 claims in a row lost the race to another claim; retry` | Many claims arrived at once. Run the command again. |
| `the local prd-ids … and <remote>/prd-ids … are unrelated ledgers; join them by hand` | The repository was copied rather than cloned, and both copies claimed IDs. Ask the PRD's owner to combine the two ledgers before anyone claims again. |
| `no remote to claim on: …` | Set `branch.main.remote`, or add a remote named `origin`. |

## CI

Claim commits carry `[skip ci]`, and the CI the toolkit generates runs only for pull and merge
requests, so no pipeline runs for a claim. Keep it that way: a pipeline on every push to this
branch would run once per ID.
