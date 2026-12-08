# agentic-workflow

You give it a ticket, or a group of tickets, and they get delivered. How much process a ticket gets is set by what the change can damage, not by its label: a small fix costs two agents and one test run, and only a change that touches money, access, stored data or a contract gets a design and a challenge.

The plugin is five skills (deliver, onboard, design, test, triage), the files they read, and nine small Node scripts with no dependencies. Agents do the work and judge its meaning; fresh agents check it from raw sources. The scripts count, match and compare: they find the lane a change's paths require, run the project's proof once on the settled tree, list tests that were deleted or skipped, confirm before delivery that every proof still stands at the tree being delivered, count the words on a screen, run the project's fact checks, measure fix-round churn so loops end by rule, sum exact worker session tokens where available, and write each ticket's numbers. No hook enforces anything. It works in Claude Code, Codex, Pi and AGY.

## How it works

**Three lanes.** Discover names the lane; a script sets its floor when the paths touch a boundary the project has mapped; nothing lowers it.

| Lane | When | What it gets |
|---|---|---|
| Direct | Restores or adjusts behaviour that already exists | Discover and build in one worker where no screen changes, a fresh verifier, the gate |
| Standard | New behaviour, no boundary touched | A brief, a build, a fresh verifier, the gate |
| Critical | A boundary or a migration is touched, it adds a rule for a fact people act on, or changes what one decides, outside the mapped code, or it cannot be undone | A short design with one challenge, a verifier per boundary with the project's fact checks, the gate, an audit where it is deployed |

**Screens start from questions.** A new or restructured screen begins with a half-page question sheet (who arrives, what they ask, in what order) and an answer key written from seeded data. Three rough directions are built in the real app and you pick one from screenshots: the one planned wait on you. The built screen is then judged by fresh readers answering the questions from screenshots alone, scored against the key. An answer found only in a sentence counts as not given, so a screen cannot be passed by adding text. A fresh reviewer also judges every captured screen against the project's design system and its accepted screen of the same kind; a screen that answers right but does not belong to the product does not pass.

**Loops end by rule.** A finding needs evidence or it is a note. A recheck reads only the fix. After every fix round and confirming check, `loop` measures open findings, repeated `not closed again` markers, and net diff growth; any signal forces a fresh `reconsider` before continuing, and stalled rounds, repeated open findings, a signal after a `change` ruling, or two reconsiders in one delivery pause for the person with the prior rulings side by side.

**What is found on the way** is reported by the workers and placed once, together, by one fresh triage judge. What the change broke is always fixed, and so is whatever keeps one of the ticket's checks failing. A wrong fact users can reach now gets a hotfix ticket. The ticket's own work (another case of the defect it exists to end, something wrong its work rests on) is fixed in the ticket wherever the fix sits. An unrelated bug whose fix touches a boundary becomes the next ticket. What else is shown wrong and has a small fix is fixed in the ticket, as long as the ticket stays the one the person asked for; what does not fit goes to that same next ticket. The rest is a line in the handoff that the person turns into a ticket by saying so. The `triage` skill holds the judge's brief.

**You are asked for** a screen's direction, approval of a step the project cannot undo, and an access a worker could not get. Product questions are answered by a fresh agent from sources and listed in the handoff for you to overrule.

```mermaid
flowchart TD
  T["Take"] --> D["Discover: one-page brief, lane"]
  D --> L1["lane --paths"]
  L1 -- "new or restructured screen" --> S["Shape: question sheet, three directions"]
  S --> P["You pick a direction"]
  L1 -- "critical" --> De["Design"] --> Ch["Challenge, once"] --> Co["Confirm the answers"]
  L1 -- "direct, standard" --> B
  P --> B["Build: failing test first, then the gate"]
  Co --> B
  B --> L2["lane on the diff"]
  L2 -- "raised" --> De
  L2 --> V["Verify: fresh, from brief and diff"]
  L2 -- "visible change" --> R["Read: answers scored against the key; design conformance against the reference"]
  V --> Tj["Triage judge: what was found on the way"]
  V -- "finding with evidence" --> B
  Tj -- "fix here" --> B
  R -- "wrong answer" --> B
  B -. "before a second fix round" .-> Rc["Reconsider the approach"]
  V --> Rd["ready: every proof stands at this tree"]
  Rd -- "on a release train" --> Tr["ready for train: heavy runs deferred, this ticket's stack goes down here; the train runs the heavy runs once, sends each failure to its owner, delivers once"]
  R --> Rd
  Rd --> Dl["Deliver, handoff"]
  Dl --> A["Audit (critical, deployed)"]
  Dl --> Ac["You accept"]
  Ac -- "rejection: one fix round" --> B
  Ac -- "missed purpose" --> S
```

The full method is [`skills/deliver/WORKFLOW.md`](skills/deliver/WORKFLOW.md). It takes about ten minutes to read.

## Install

Claude Code:

```bash
claude plugin marketplace add o-m-a-r-k/agentic-workflow
claude plugin install agentic-workflow@agentic-workflow
```

Codex:

```bash
codex plugin marketplace add o-m-a-r-k/agentic-workflow
codex plugin add agentic-workflow@agentic-workflow
```

Claude Code sets each worker's effort from version 2.1.292, and reads `AGENTS.md` without a `CLAUDE.md` from 2.1.277. Earlier versions still work; workers then run at the session's effort. The scripts need Node.js 20 or later on the machine the agents run on.

## Use

Five skills: `deliver`; `onboard`; `design`, which shaping, building and reading follow for anything people see; `test`, so every test earns its place; and `triage`, which says how found items are reported and judged.

1. **Onboard a project once:** ask for the `onboard` skill. An agent describes how your project delivers, from its repos, CI and your words, then proves the description by walking a practice ticket through every safe step, and shows you what it found, what it proved and what proving a change costs. Run it again at any time. It writes only what you confirm.
2. **Deliver:** ask for the `deliver` skill with one or more tickets and their type, for example "deliver EX-41 and EX-42, both bugs". Each ticket runs every check before it is delivered.
3. **Deliver several as a release train** when their heavy checks (container suites, browser suites, a running stack) should run once for all of them, not once per ticket and per fix round.

### Release trains

**From one session (the usual way).** Ask in one sentence:

> Deliver EX-41, EX-42 and EX-43 as a release train.

The session names the train itself (a folder `train-<n>` that did not exist, with its own integration branch), starts each ticket with targeted checks only, merges each one as it reports `ready for train`, runs the full gate and every deferred heavy check once on the train, sends each failure back to the ticket that owns it, and delivers the train once. You type no train name and no `STATE.md` line. A ticket's own running stack comes down when it reports ready for train: deferral means the train does the heavy runs, not that a stack sits idle for hours, and a finding the train sends back brings it up again for that round only.

**Adding a ticket that is already running.** In that ticket's session:

> Join train ../train-3.

(The path is read from the ticket's own folder.)

The session adds the ticket to that train's `Train:` line and binds the ticket to it. From then on its heavy checks wait for the train.

What the session writes, for reference:

```
# the train's STATE.md
Train: ../EX-41, ../EX-42, ../EX-43

# each member's STATE.md
Target: train ../train-3
```

`ready` checks both sides: a ticket's train folder must exist and list it, and the train accepts only members whose `Target` names it. A ticket is therefore in one train, and never in one that does not exist. A ticket that is not on a train runs every heavy check before delivery, as before.

## Where things live

| What | Where |
|---|---|
| The project's rules | each repo's `AGENTS.md` |
| The project definition | `.agents/project.md` in the folder that holds the project's repos, when that folder is versioned (found from the current directory upward, or in a sibling folder); otherwise `~/.agents/projects/<project>.md`; machine-only facts in `~/.agents/projects/<project>.local.md` |
| A ticket's state | `<work>/<ticket>/`, where `work` is set in the project definition: `STATE.md`, `BRIEF.md`, on the critical lane `DESIGN.md` and `CHECKS.json`, for a shaped screen `QUESTIONS.md` and `ANSWERS.md`, `evidence/` and the worktrees. It is never committed; inside a repo, it is excluded through `.git/info/exclude`. |
| Your settings | `~/.agents/workflow.yaml`: role models over [`defaults.yaml`](skills/deliver/defaults.yaml), how many agents and heavy runs at once, context size, and named profiles such as one for a local model (see the deliver skill's Settings) |
| Finished tickets | `~/.agents/records.jsonl`, one line each, written by the `record` script, where `~/.agents` already exists |
| The scripts | `skills/deliver/scripts/`, run as `node <skill folder>/scripts/<name>.mjs`; tests in `test/`, run with `node --test test/*.test.mjs` |

## Coming from 0.16

0.17 replaces the method. A ticket already running stays on the version it started with. For new tickets, run `onboard` again for each project: the definition gains `boundaries`, `watch`, `migrations`, `page_paths` and `gate`, and its Screens section gains the accepted screens, the state axes and how a screen is captured with its visible text. There is no `PLAN.md`, and `plan-shape`, `links` and `rounds` are gone.

## License

[MIT](LICENSE)
