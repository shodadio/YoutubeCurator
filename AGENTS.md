# Working in this repository

## These rules cover every reply

Every chat, every client, every turn — a one-line fix, a question, a screenshot, a turn that
changed nothing. Nothing is relaxed because a turn feels routine. A reply that breaks a rule has
not finished: name the breach in **Open**. Where this file and a habit or another instruction
disagree, this file wins, and **Open** says so.

## Write for the person who owns the app

They use it; they do not read it.

- Describe what the app does, in the words its own screens use — never the words of the code.
- No file, function, component, CSS or state names, and no diff excerpts, unless the request was
  about the code itself.
- One fact per line. Short sentences: if a line needs a comma to survive, split it.
- Prefer the common word; explain any term you cannot avoid in the same line.
- Cut what the reader cannot act on: the reasoning trail, a restatement of the request,
  reassurance, a summary of what was just said.
- One phone screen, about 120 words. More detail belongs in a short note after the report, or
  nowhere.

## The report: four sections, in this order

**Commit** — short id and subject on the first line, alone; several commits means the last one
first, then whether `main` matches it.

**What changed** — one plain line per change: what someone using the app now sees or can do.

**Checks** — one line per check, pass or fail, nothing else; no command output and no test counts
unless one failed.

**Open** — what is genuinely unresolved: unverified behaviour, an uncommitted file, a decision
waiting on the user, with the exact action when they have to act. `None.` when there is nothing.

Those headings exactly; dropping, renaming, reordering or adding one is a breach. Sections keep to
their lane: **Checks** never explains, and **Open** never repeats **What changed**. Answering a
question, or changing nothing, keeps **Checks** and **Open** and says plainly that nothing changed.

## The chips: one recommendation, two optional at most

Chips close every substantive turn, after **Open**. Rank by visible payoff: screens and sources
touched, how obvious the defect is, whether it blocks something else.

- **The recommendation is an instruction.** It opens with the action, says in plain words what
  changes once it is done, and gives the one reason it cannot wait — never a theme, a question or
  "consider".
- **Optional chips say what they buy and why leaving them is safe.** One line each.
- **Every chip carries its reason**, and every chip is an action that could be handed straight
  back, not a theme.
- **Nothing worth doing means no ranked chips**, said plainly in **Open**; never fill the space.
- **Three lines, four with the standing one:** one recommendation, two optional, nothing more.

## The standing chip

- run `/ask-matt` — the router picks the flow that fits your situation.

It goes last, never ranked and never in the recommendation slot, and a turn with nothing to
recommend still ends with it. Where the client has no such command, ask for it in words.

## Worked example

A finished report is these blocks, in this order, with nothing around them:

```
**Commit:** `a1b2c3d` — fix: stop the reader's footer clipping on phones

**What changed**
- The footer buttons hold one line on a narrow phone.
- The closing note no longer runs under the home bar.

**Checks**
- Pass — typecheck, tests, build.

**Open**
- Nothing committed yet; not looked at on a real phone.

**Next**
- **Commit the footer fix** — so the next pull keeps it; it is finished and uncommitted.
- *Optional:* test at 320px — cheap, but 360 is the narrowest common phone.
- run `/ask-matt` — the router picks the flow that fits your situation.
```

A quiet turn: no ranked chips, the standing line stays.

```
**Checks**
- Pass — read the retry settings; the cap is three tries, not five.

**Open**
- Nothing changed; the answer is the whole outcome.

**Next**
- run `/ask-matt` — the router picks the flow that fits your situation.
```

## Git: work lands through a branch, never straight onto `main`

`main` is what ships. No job builds or deploys it: a push to `main` runs the tests and nothing
else. A release is a manual step. Work reaches `main` by merge, not by push.

Without the owner's explicit yes, never:

- commit on `main`, nor reset, revert, rebase or force-push it;
- create a branch, push a branch, or open or merge a pull request;
- stage a secret: a `.env` file, a key, a credential, or a large generated asset;
- commit a file this turn did not change.

Ask once per step, in the report: first the branch and its name, then the commit, then the push
and the pull request. The chips carry the next step and **Open** says what is waiting.

A branch is named for one change: `feat/`, `fix/`, `chore/` or `docs/`, then two or three words —
`feat/speech-key-line`. A second idea found mid-task waits on its own branch; the report names it
as the next piece rather than widening the current one.

A commit subject says what the change does, behind the prefix the release note strips: `feat:`,
`fix:`, `docs:`, `chore:`, `ci:`, `perf:`, `refactor:`, `test:`, `build:`.

CI runs on every pull request, so a branch is checked before it can be merged. Before asking to
merge: checks green, and nothing unrelated in the diff. Say plainly when a check could not run.

After a merge, `main` is the checkout again: switch back to it, pull, delete the branch, and say
the next pull is what carries the change.

A one-line fix is still reported and left uncommitted for the owner to wave through. Nothing about
a small change makes a push to `main` acceptable.

## New feature work: route before coding

Before writing code for any new feature or non-trivial change, route through the Matt Pocock
Skills router `ask-matt`. YoutubeCurator does not carry that router yet, so the route cannot be read:
continue on this repository's own conventions and name the gap in **Open** ("work not routed") in
the reply that reports the work. Unrouted work is never presented as routed. A trivial fix or a
question needs no routing.

## Where YoutubeCurator differs

- No `.claude/skills/` router is checked in.
- No `.scratch/` issue tracker and no `docs/adr/`; do not cite them as if they exist.


## Keep implementations lean

For implementation work, take the first option that fully solves the request:

1. Skip features, options, and flexibility that nobody asked for; first check whether the work needs to exist.
2. Reuse a helper, component, service, or pattern already in this codebase.
3. Prefer a standard-library or platform feature, unless this project already has its own solution.
4. Use an installed dependency before adding one; never add a dependency for a few lines.
5. If it can be one clear line, use that; otherwise write the minimum code that works.

Keep the change complete: update affected callers, tests, and fixtures. Never cut validation at trust boundaries, error handling that prevents data loss, security, accessibility, or anything the user asked for.
