# Changelog

## 0.19.2

From the first train on 0.19.1: `checks` on a train ran every listed member's heavy checks, including members the integration branch had not merged yet, so the train edited its `Train:` line before each run to keep them out.

- **A member the train does not hold yet waits.** A member is merged when the train's worktrees contain its head in every repository. `checks` runs only merged members' checks and lists the others as "not merged yet"; `gate` names owners only among merged members and lists the others the same way. `ready` on the train still asks every member merged.

## 0.19.1

From the person's side of 0.19.0: running a train meant writing a train name and `STATE.md` lines by hand, and nothing checked the name. The scripts ignored it, so two trains could take the same ticket, and a ticket could name a train that did not exist.

- **One sentence starts a train.** "Deliver A, B and C as a release train": the session creates the train's folder (`train-<n>`, the first that `mkdir` creates, so unique by construction) and its integration branch, takes each ticket with `Target` pointing at that folder, merges each as it reports ready for train, runs the heavy checks once and delivers once. "Join train <folder>" adds a ticket already running.
- **A train is its folder.** `Target: train <folder>`; `ready` has a `train` row that asks the folder to exist and list the ticket on its `Train:` line, and the train's `members` row refuses a member whose `Target` names another train.
- README: how to run a release train, both ways.
- A ticket started under 0.19.0 with `Target: train <name>` or `release train (…)` now fails `ready`'s `train` row until its `Target` names the train's folder and that folder lists it.

## 0.19.0

From tickets bound for a release train: each was to build on its own branch with targeted tests only and report "ready for train", and one integration branch was to run the heavy suites once. `ready` still asked every gate entry and every check, heavy ones included, and an approval, so workers ran container suites, stack rebuilds and the gate on every fix round. One train ticket ran six heavy suite runs and rebuilt its walkthrough stack three times (once per round), and its `ready` still failed on the approval.

- **A ticket can be bound for a train** (`Target: train <name>` in `STATE.md`). `gate` and `checks` then run only what is light: a gate entry marked `heavy` and a check marked `heavy` stand as deferred. `ready` passes as `ready for train`, listing each repo's branch and head and what was deferred: the heavy entries and checks, a read or conformance review whose screen files a later fix changed, and an approval not yet given. Builders run nothing heavy on the branch, in any round, and rebuild no running app for a round.
- **The train is its own ticket folder** (`Train: <member folders>`) on one integration branch. Its `gate` runs every entry once and names, for each failure, the members whose branch changed a file the entry takes; its `checks` runs each member's heavy checks once on the train's worktrees, as `<member>:<id>`; one capture feeds the deferred reads and conformance reviews. `ready` on the train replaces the verify row with `members`: each member ready for train at heads its branch still has, merged here, with its approval given where its change cannot be undone.
- `CHECKS.json`'s `heavy` now says what makes a check heavy.

## 0.18.0

From two screens rejected on the same day for not following the project's design system, each having passed its read: a dialog that was a flat stack of twelve label-value fields with technical identifiers first, and a dialog with a page-form field laid out in two columns outside its margin. The method judged a screen only by whether readers could answer from it; design-system rules counted only when lint found them, and no step compared a screen with the project's accepted screens. Of 47 read files across eight tickets, none names the design system.

- **A conformance review joins every read.** A fresh reviewer (`roles/conform.md`) takes each captured screen's kind, writes the design system's rules for that kind before judging, answers each against the capture and the source, and compares grouping, separation, hierarchy and belonging with the accepted screen of the same kind. It writes `evidence/conform-<n>.md`; a finding on a screen of the ticket's ground stops delivery as a wrong answer does and goes to the builder in the fix round, whether the change caused it or it was there before; on a screen captured only because a shared component changed, one that was there before goes to the triage judge as a found item. A finding names the design-system section or the reference's own treatment it departs from; a difference with neither is a note. After a fix it rechecks the changed states only. A project that names no design system and no accepted screens passes with a line saying so.
- **`ready` has a `conform` row**, held to the same rule as `read` (the newest file passes and names the commits of every repository whose screens changed, and no screen file of the change changed since). The two rows share one check.
- **The project names each accepted screen's kind** (onboard), so the reviewer can find the reference of the same kind; where none exists, the design system's section for that kind is the reference.
- A ticket mid-flight with a visible change needs a conformance review before its next `ready`.

## 0.17.5

From a session that blamed `lane` for writing relative to the current folder. It writes where its first argument points: given a path relative to the wrong folder (or none, or a flag in its place), `lane` wrote `evidence/lane.md` into a folder that is no ticket, as two tickets' `<ticket>/<ticket>/evidence/lane.md` show. `words` would do the same.

- **Every script that writes takes its ticket folder through one check** (`ticketDir` in `ticket.mjs`): a folder with no `STATE.md` is refused with exit 2 before anything is written, the message saying the first argument is the ticket folder. `lane` and `words` refused nothing before, and `proof` only by failing later; the copies of the check in `checks`, `gate`, `ready` and the runner are gone.

## 0.17.4

From a confirmer that re-ran two checks by hand because `checks` reported them standing after only test files changed. Across six tickets, 45 of 134 kept passes had been kept across edits to the change's own tests.

- **A command's result stands only while its repository's tests stand.** `stands` let a test edit keep any earlier proof. A command ran those tests, so its kept pass in `checks`, a green proof line `checks` would adopt, and `ready`'s checks row now need a run on a commit where the change's tests in the check's own repository are as at HEAD. A green proof line run on HEAD after the edit is still adopted, and a test edit in another repository reruns nothing. Walks and verification reports keep the earlier rule.
- `stands` loses its unused `also` parameter.

## 0.17.3

From a review of an outside design-review plugin against this method: nothing of its pipeline was worth adding, and the review found a gap this method has: a boundary, watch or migration entry that matches no file at its repo's base stops setting the floor when the code it named moves, with no sign.

- **`lane` reports an entry that takes no file at its repo's base** (a boundary, watch or migration entry, for a repo the ticket has a worktree for) as a note under the result. It does not stop: the definition, not the ticket, is what is stale.
- **The brief's Approach names the existing code the change builds on** (`file:line`), or `None found:` and what was searched, on every lane. Replayed with fresh agents on two small projects, Discover found the existing rule with and without the line; with it, every brief said where it lives.

## 0.17.2

From late findings reduced to notes by their arrival time, and failures left unexplained after a retry passed with fewer workers.

- Late findings receive the same evidence-based triage as earlier findings. Fresh judges receive previous rulings and reconsider only what new evidence changes.
- A retry under changed concurrency, load, timeout or selection preserves the original failure. Closing it requires evidence explaining the failure and proving the applicable acceptance conditions. Otherwise it remains open for triage.
- The chat handoff names unresolved failures, notes and leads with their disposition and recommended next action, including when the full report is posted in a tracker.

## 0.17.1

From four tickets where the triage judge put a ticket's own work outside it and the person put it back: wordings of the kind the ticket was fixing filed as a new ticket; more cases of a ticket's own defect opened as two tickets; a lead its brief rested on ruled "next ticket" nine hours later because its fix sat in a boundary; a raw code on the ticket's own page left as a note because its fix needed a product choice; small older defects left as notes that the person added back; and a finished ticket parked seven hours for a test that fails on the base one morning a week, which the same text had fixed in the ticket on two others.

- **The ticket's own work is fixed in the ticket.** The judge rules another case of the defect the ticket exists to end, or something wrong its own work rests on, a finding wherever its fix sits; one nobody has shown needs a run the environments can make, which the builder makes first. Discover puts in the brief what it meets of this on the ticket's ground. A finding in a boundary the design does not cover goes to the designer first.
- **A failing acceptance check, gate or due check is a finding whatever its cause.** A wait is a step only where the definition names one; anything else has its cause fixed in the ticket.
- **What is shown wrong and has a small fix is fixed in the ticket.** The weighing towards a note is replaced by an ordered list of rulings, and the ratio between the ticket and what it takes in by one question: is it still the ticket the person asked for. Everything a delivery rules the next ticket is one ticket.
- **A product choice is no reason to rule an item out.** The judge writes it under `## Questions`, the decision judge answers before the fix round, and the builder gets the answer with the item.
- **A fix round that holds a triage item always ends in a confirming check,** and before a delivery step the orchestrator sees that every item ruled fixed has its commit and a confirm line.

## 0.17.0

A replacement of the method, from tickets that took days: a fifth delivery of one ticket, a plan at its sixth revision after 41 worker returns, small bugs with four to six challenge rounds, and a screen read three times whose fixes were added sentences.

- **Depth follows what the change can damage.** Three lanes: direct, standard, critical. Discover names the lane, critical too when the change adds or changes a rule for a fact people act on outside the map; `lane` sets its floor when the paths touch a boundary or a migration the project has mapped, before the build and again on the diff. The smallest ticket is one worker, a fresh verifier and one gate run.
- **A one-page brief replaces the plan.** `DESIGN.md` exists only on the critical lane, with one challenge and a confirming check of the answers. `plan-shape`, `links` and `rounds` are removed.
- **One verifier does review and verification,** from the brief and the diff, never the builder's account. On the critical lane, one per boundary, with the project's oracles.
- **One gate.** `gate` runs the project's proof as the builder's last act, reruns only the entries that what changed since they passed can reach, and lists deleted, changed and skipped tests for the verifier. Before any delivery step, `ready` confirms the gate, the base, the lane, the newest verification, the checks, the read, the approval and the question sheet at the tree being delivered.
- **Loops end by rule:** a finding needs evidence or it is a note; a confirming checker reads only the fix; a finding still open a second time returns the work to the choice behind it, with one question to the person.
- **Screens start from the person's questions.** A question sheet and an answer key before any layout; three rough directions in the real app; the person picks from screenshots. Readers answer the questions from screenshots alone and are scored against the key. An answer found only in a sentence counts as not given, a question nobody would ask in a state is dropped, and `words` shows where a fix grew a screen's text. The `design` skill is rewritten around this.
- **What is found on the way is judged once, together.** Workers report found items and place none; one fresh triage judge rules on all of them when Verify returns: fixed in the ticket when near the change and cheap now, a hotfix ticket for a wrong fact users can reach, the next ticket for a fix that touches a boundary, otherwise a note in the handoff. Work the person adds to a ticket starts at Discover, and a second fix round is reconsidered before it starts. The new `triage` skill holds the judge's brief.
- **The person** picks a screen's direction and approves what cannot be undone, and no longer approves plans.
- **`record`** writes time to delivery and to acceptance, idle time, rejections by class, agents started, gate runs, lane raises and words per screen.
- **The definition** gains `boundaries`, `watch`, `migrations`, `page_paths`, `gate` and `skip_markers`.

## 0.16.8

From a new-feature ticket whose design took 7 hours over four challenge rounds on a 17,000-word plan, then an hour waiting on an approval the method says never holds the build, and an approval asked again after each revision.

- **A later challenge starts from what the revision changed,** and what that reaches, and spends its round there; a failing state found elsewhere is still an objection, marked as an earlier round's miss. `plan-shape` keeps a copy of the plan, `CHECKS.json` and `design/` at each hash in `evidence/plans/`, so the change can be read; without a copy, the challenger reads the whole plan.
- **The high-risk approval is asked once, when the design is ready,** in the same cycle that starts the build, which never waits for the answer.
- **`design/` is part of the plan:** its documents count in the plan's hash, so a rewritten contract or state machine is challenged again, like any other revision.

## 0.16.7

- **A screen's questions are asked where its person asks them.** Each question in the plan's purpose (up to eight, no minimum) names the states where the person asks it (`asked at:`), which `plan-shape` checks against `States:`; the challenger cuts a question nobody asks or a state where nobody would, and adds a pictured state where the person does; the reader answers each question on those states only. Before, every question was asked of every pictured state (one plan: 8 questions over 29 states), so a Send button was marked down for not saying whether it can be undone, and review spent rounds on "no"s no user would raise.

## 0.16.6

- **The covering suites run before the build, as part of red then green.** The tests table holds the existing suites that cover what the change touches, at every level the project names for that kind of change, its slow environment-backed ones included, each narrowed to the touched area, never the whole suite. Before the challenge the planner runs every row on the base: a "fails before: yes" row fails on its assertion, and each other passes; a failure there is a defect already on the ground, which the design takes in. `plan-shape` requires a passing base run for every "no" row, in the row's repository on a tree git can read (a failure, a run of nothing or a run on a tree with source changed is not one), but a new migration's up-and-down row; an existing test already failing on the base is a "yes" row, red as it stands, without an edit to its file. `links` pairs a "no" row's green with the words of its base pass, as it pairs a red, so the narrowing proven on the base is the one run on HEAD. The implementer's green on HEAD then proves them, and they stand while nothing touches the change's files, so verify doesn't run them again. Heavy checks are left for suites that can't be narrowed. Before, a covering slow suite ran first at verification, after review, and a failure there sent the ticket back through the build.

## 0.16.5

- A worktree path in `STATE.md` is read from the ticket folder or, failing that, from the nearest folder above it where it exists. Two tickets in a row wrote the path from the workspace (`.work/<ticket>/<repo>`) and every script then saw the worktree as missing.

## 0.16.4

From ten tickets where most findings came after the build (review, verification, the reader, the audit and the delivery found 61% of them), a rehearsal where 6 of 9.6 hours were waits on the person and on unread results, and two red-team reviews of this release. The ticket flow is rebuilt so defects are found before the build and nobody waits on the person; the skill's text and scripts are both smaller than 0.16.3.

- **Discover, design, challenge.** Investigation becomes Discover: the current state of everything the change touches, what is already broken there and every impact, each finding shown by running something; the ground's reach comes from the size table, and a gap a challenger shows gets a discover of its own. The plan becomes a design from the outcome and the current state (the screen's purpose by the `design` skill; contracts, data, migrations with their way back, state machines, idempotency, failure paths and the structure; documents in `design/`), whose tests table is the acceptance tests, committed first on the ticket branch. The one-shot plan judge becomes challengers, each naming the plan's hash, until none can name a failing state; taste never counts. One size table sets depth (discover, design, challengers, and what runs after the build), never the bar.
- **Nobody waits on the person.** A fresh decision judge (`roles/decide.md`) answers every product question, dispute and extra from established practice, the users' experience and safety, each source opened and quoted; on money, tax, law, access and data, established practice wins; where sources disagree or none exists, the most reversible option, marked. The planner records each answer as a decision, raising the revision; the challenger checks every product choice has one; the handoff, report and record list them to overrule. Memos, step 5 and holding delivery on memos are gone. The one approval left, for a change the project can't undo, is one plain message of what `plan-shape --print approval` prints, recorded with the plan's hash; it holds only the irreversible step. Every return line carries `questions <n>`; the orchestrator routes them at once.
- **Found before the build.** The planner runs every check once and sees every "fails before" test fail before the challenge; `plan-shape` requires it (each check's log names its spec), a check of a new fact states its success output, a migration has an up-and-down row.
- **Review goes on while it finds a failing state;** a later round adds findings only in code changed since, or says why earlier rounds missed them. No round cap, no held delivery. Verify classifies a failing check as product or check, and `links` sends it to the implementer or the planner. Screens changed after the read are read again.
- **One delivery** unless people are failing now; the ticket moves to delivered only after its last.
- **Sources count for what they establish.** A decision's source is a resolving line of code, an evidence line outside `## Proposals`, or a dated address.
- **One reader and one set of proof rules** (`scripts/ticket.mjs`) for every script. A commit stands for HEAD while nothing since touches the change's files but tests (and a review's findings' files): a merge that changes no byte, or a base move away from the change, reruns nothing. A red is a failing run that ran something, on the base with only tests changed, the row's own among them; its green uses its words. `checks` keeps passes whose commits stand, adopts a green proof line with the same words, runs heavy checks once the newest review is clean, and an oracle always; a plan-named oracle change runs from the worktree. Walks are read by their `Check:`, `Commit:`, `Result:` and `Seen:` lines; `CHECKS.json` has no `passes` or `evidence`. `checks --only` is gone.
- **What an honest mistake can't get past:** a verdict is one whole `Verdict:` line and a review's fix count equals its findings; a `Commit:` sha must exist; `links` needs plan-shape to pass on the current plan, `checks.json` fresh against `CHECKS.json` with a check due, and every challenge of the current plan hash to say build; a plan changed by anyone but its planner stops; a missing definition is an error and each result names the one it read; CRLF and path forms (`./`, backslashes, `>` for `›`, escaped pipes, extensionless files, addresses) read the same; plan-shape fails a delivery the plan lacks.
- **Kept from the unreleased 0.16.4 work:** on Windows, words reach `cmd.exe` as environment variables expanded after parsing, and a word holding a quote is refused; a trailing `**` in `test_files` matches nested paths.
- **Removed:** judge files and their aside counting, round caps, held deliveries, proof lines without exact words, and the migration note for ticket folders from before 0.16.

## 0.16.3

From tickets whose `links` refused most tests rows although the tests had run red on the base and green on the change. On those tickets the rows were refused for different reasons: a run that proved several rows named only one, a green on a tree a later commit replaced, red and green run with different words, a red in another checkout of the same repository.

- **`links` says why a tests row is refused and what to run.** Each refused row names its reason: no proof line names it, green only on an earlier tree (and when the worktree has files that keep any run off HEAD's tree), never green, no failing base run, or a base red with other words than the green. Below the table, `Run` lists each command to run once, with the rows it proves: the red's exact words on HEAD, or a base run where the red ran in another repository; a line recorded before exact words were kept is printed as its text, and a word that names an output path is flagged. An implementer sent back by `links`, and the delivery worker after a base update, run what it lists instead of choosing their own words.
- **`proof --test` takes several rows** (`T3,T4`): one command proving several rows writes a line for each; a `--base` run names only the rows whose assertion was seen failing. Lines keep the command's exact words (`argv`) and its repository.
- **Runs pair by repository, not by worktree path:** a red in another worktree of the same repository counts, and so does a green after STATE.md points the repo at another worktree on the same tree.

## 0.16.2

From parallel tickets sharing one machine.

- **`checks --only <id,...>` reruns just those commands** and keeps the others' results, when the last run was the same delivery on the same commits and the kept commands, with any oracle file they name, are unchanged; otherwise it runs nothing and exits 2. Walks are always re-read. Nobody merges results by hand.
- **A `checks` run belongs to its ticket.** It holds `evidence/checks.run` while it runs, a ticket has one run at a time, and `checks <folder> --stop` ends that run and its command's process group, giving the command's own teardown a minute, and ends a command left by a run that was killed outright. A run that doesn't finish leaves no results. Workers no longer need to find a run by matching process names, which reached other tickets' runs.

## 0.16.1

From the first tickets run on 0.16.0.

- **Extras are shown before they become tickets.** An extra (a defect outside the ticket) is a finding like any other: it names the state that triggers it and shows it by running it. One the project's environments can't show is a lead in the handoff with what would show it, and opens no ticket. Investigate, implement, judge, review and the `STATE.md` template write it that way.
- **No check asks for a clean run of what already fails on the base.** The investigator runs a whole suite the plan will rely on once on the base and lists what fails; the planner's check runs what the change must make true (the suites it touches, or the runner's exclusion of the base failures), and the base failures go under "Outside the ticket".
- **No ticket waits open on an outside party.** A remaining delivery that can only wait for an outside party's answer or elapsed time (never the person's own memo or approval) becomes a follow-up ticket with its plan and its branch, listed first in the handoff as work not done, and the ticket moves to its delivered status; with nothing delivered yet, the ticket is held and the person told.
- **The cold audit always runs, one file per delivery.** The auditor writes `evidence/audit-<n>.md` and records and cleans after the last one. `links` shows a broken `audit <k>` row for any other delivered delivery without one (wait for a running auditor rather than start another); `record` sums the findings and lists `audits_missing`. A 0.16.0 folder's `audit.md` is renamed on migration.
- **`links` requires `--definition`.** Without it, it exits 2 instead of reporting the project's oracle kinds as missing.

## 0.16.0

Tickets terminate in a fixed number of agent rounds, and wrong money, data and permissions are caught by comparing facts rather than by more rounds. Agents judge meaning; six small scripts count, match and compare, and none decides what the work is.

- **Twelve steps, bounded.** Take, understand (one pass per angle), plan, one plan judge, one bundled message to the person, build, one reader for screens, at most two reviews, verify, deliver, a cold audit, record and clean. A backend bug or hotfix is investigated and planned by one worker, has no reader, and the worker that delivers it records and cleans: six agents with one review. After the second review, anything the outcome names is fixed by one implementer; a third, narrow review reads only the fix of an open `[S<n>]` finding (one on a Surface line) or a diff after review that `links` reports (a defect verification found, a base conflict); after it, anything open holds the delivery, which still gets its handoff. A second judge comes only after an implementer's `plan wrong`, the old judge file moved aside; a third holds the ticket. The rest goes into the handoff. Nobody is asked to choose, and no verdict or question form offers drop, limit or cut.
- **Rubric judges.** The challenge and grounding roles become one plan judge with eight yes/no items, each answered with the evidence that decided it (an item without evidence is no), and a verdict of `build`, `fix items … once` or `approval needed`. Review becomes eight items with a verdict of `clean` or `fix: <count>`, read together with its `F<n>` findings (a disagreement is rewritten in place by a fresh reviewer, `rounds` answering `next: rewrite <file>`, no new round); its round 2 reads the fixes only. The rubrics name the states production meets: real volumes, migrations and their way back, repeated and concurrent events, partial failure, one owner per rule, consumers beyond the worktrees. Risk is high when the definition's undo can't reverse the change. The reader answers the purpose's five to eight questions per pictured state, yes or no, where, and from an element or a sentence; what it had to work out is a handoff note. Every judge runs `rounds` first and refuses past its cap. Every worker is fresh and its brief is paths.
- **The Surface.** A change shows or writes facts people act on (an amount, an appointment time, a slot's availability, a status, who may do what), and each must equal its record in every reachable state. Each plan lists every such fact, with its kind, where it is met and the record it must equal, and a check per line whose expect would fail on the wrong state, comparing what is shown with the record read apart from the code: the project's oracle for that kind where it has one, run from the definition's folder, never from the branch. A line marked "not touched" is judged like any other. It is what a high-risk approval covers, asked again only when a line is added or removed, turns touched or not, or changes its kind or record (compared by hash; wording doesn't count). A Surface extra, a wrong fact people act on reachable now, opens a hotfix ticket at once and the person is told; it starts after the current delivery unless they say now, and they can veto it. After delivery, where a Surface line's kind has an oracle, a fresh agent audits the Surface against the stored records and the running stack; its count goes into the record.
- **Six scripts** in `skills/deliver/scripts/`, Node with no dependencies, read-only apart from one result file each: `plan-shape` (fields, citations resolving at the named commits, partial paths included, decisions with a real source and the alternative, tests rows, memos with their delivery, every Surface line covered by a check that can fail, the draft lines whose meaning changed), `rounds` (judge 1, read 1, review 2 and the narrow third per planned delivery, from exact file names), `proof` (runs a command and records its tree, exit and output), `checks` (runs only commands that start with an allow-listed prefix, without a shell, compares with `expect`, fails a run that executed nothing, keeps each output in `evidence/checks/<id>.log`; a walk stands on HEAD, the same change on a moved base, or a repair within the last review's findings plus tests), `links` (the plan judged and the memos due decided, verdict lines read however a model writes them, the last review clean or with no open `[S<n>]` finding, at HEAD, the same change on a moved base, or a later commit within its findings' files and tests; the same test command red on base and green on HEAD's tree, oracles unchanged on the branch, checks fresh including those due after a delivery step, reader and screenshots current, approval on this Surface, worktrees clean; a round overrun and a Surface kind with no oracle are reported, not a stop). Round files count only by exact name in `rounds`, `links` and `record`; others are listed as ignored. Every tests row due by the delivery (a Delivery column) is green on HEAD. `plan-shape --print reader|memos` gives the orchestrator what it copies, so it never reads the plan; the delivery worker gets no transcript., `record` (the record line from the files). Tests in `test/`, run in CI.
- **State.** `PROGRESS.md` becomes `STATE.md`: fixed fields the orchestrator overwrites each cycle and reads with the scripts' output, never `PLAN.md`; the narrative goes to `evidence/log.md`. There are no per-revision plan copies. A ticket folder from an earlier version is renamed in place.
- **Onboarding** asks which facts the project's users act on that must never be wrong and how each is read from its record, and adds the front-matter keys `checks_allow`, `nothing_ran`, `screen_paths`, `surface_kinds` and `oracles` (a map from kind to command), a convention for oracles, `test_files` (globs, with a multi-language default), the screenshot rule (any name holding the state, its words joined by spaces, dashes or underscores, and the commit; `!<repo>` in `screen_paths` says a repo has no screens), and asks for real volumes, how failures and parallel stacks are produced, which consumers leave the project, the other bases a hotfix must reach, how long outside steps take and where screenshots go. Projects onboarded earlier get them by re-running onboarding.
- **Gone:** `roles/challenge.md`, `roles/ground.md`, the open review brief, the delivery agent's prose link list and hand-written record line, re-grounding and per-cycle re-reading of the plan, picture spikes and readers before the build, re-approval on design or scope, risk "medium", market memos for anything that isn't a product decision, the design principles as a review checklist, closed questions per state, one-place-computes-it, the file freeze and the memory-admission details (now the project definition's). The record line adds plan revisions, judge, read and review rounds, overruns, Surface lines and extras, and the cold-audit count. Skill text is 13.2k words, down from 16.4k in 0.15.0.

## 0.15.0

Screen design rounds are bounded. Each question in a screen's purpose is closed, with its answer and that answer's source listed per real state before design; an open question is broken into closed ones that together answer it in every state, and leaving a part out is the person's decision. Behaviour a screen shows is computed in one place in the product, never assembled by the screen; where that place is missing, building it is related work, and removing a claim or question is the person's decision with its cost. Readers never see the listed answers; the grounder (on a picture) and review (on a build) compare the reader's answers with them by fact, and what the reader worked out is a note. A question that fails twice across reads goes to the person, dropping it among the options. A state no path can produce, shown from the code and grounded, is a stated limit with a guard; missing data is not that evidence.

## 0.14.2

Heavy test runs start when measured free memory covers their peak, not by a count. Free memory is taken less what every heavy run already going, whoever started it, has yet to reach of its peak; a run makes itself visible before it takes memory, and both the container VM and the machine must have room. A run with no recorded peak starts only alone. The project definition gives peaks, margin, where to measure and how a run is seen; onboarding measures peaks and no longer writes `heavy_runs: 1`. `heavy_runs`, when set, is only an outer limit.

## 0.14.1

Screens answer with what they show, not with sentences. Each question in a plan's purpose names the element that answers it (a labelled value, a state, a mark, a control or a link); a sentence needs the reason no element can carry the fact, since a sentence is a claim that can turn false in a state nobody pictured. A request to change a screen's words starts from the question its user couldn't answer. A screen that failed through its words is redone by what it shows; options that differ only in wording are one direction. A question a reader answered only from explaining text is unanswered.

## 0.14.0

Screens are designed so they don't fail their first reading. The design answers every question in its purpose whether or not the data exists yet; what it needs and the product lacks is the ticket's work, in the delivery the plan gives it. What a screen says will happen, and its figures, come from the rules and data the product acts on, not from words written apart from them. Pictures are rendered from the code that will draw the screen, with the product's own rules and one consistent set of data the product could hold, in a spike saved as a patch the build starts from. The plan names the rule behind each consequence and figure a screen shows, so grounding can check it. When the person couldn't tell from one short line what an action will do in their case, simpler behaviour goes to the person before design.

## 0.13.1

A plan is written on the code it will be built on. Each revision names the commit of each worktree it read, and while it is written, grounded and challenged the orchestrator starts no worker that would change the files its claims rest on; a fix due there waits for the revision or joins it. Other files, work for an earlier delivery and base updates go on. The grounder and challenger read at those commits and say first if a worktree moved; the grounder's return line names the move.

## 0.13.0

Tickets stop looping on work that isn't theirs. Related work is the ticket's: what the users can't get the outcome without, and what the change caused. Everything else found is an extra, shown to the person in plain words, one at a time or together, with a recommendation (file it, fix it now, fix it after this delivery) while work goes on; a hotfix shows them after its first delivery. The users' part ships first when the related work beyond it is large, and is held back only by a regression or what it can't be true without; plans, checks and progress track each delivery, and the ticket moves to delivered with the last. Only a changed decision or corrected claim is a plan revision. A rare failure on a money or setup path stops safely for an operator; automatic recovery is the person's decision. Investigation walks the users' path, read-only, before planning. An unrelated check that fails the same way on the base is an extra, not a blocker. A re-plan that doesn't help stops the ticket for the person. Proof is the tests a change reaches; a complete suite runs only for dependencies, build or test tooling, or shared infrastructure, once per delivery.

## 0.12.2

A production hotfix stays on its failure and root cause. Its outcome is the failure stopping and its cause removed at its root; nothing else is, even in the same screen or code. Planner, challenger, implementer, reviewer and the reader's purpose stay on that cause; a check that fails off the cause path and fails the same way on the base doesn't block it. Nothing is filed while it runs: what would be is held under "Outside the ticket" in `PROGRESS.md` and named, one line each, in the handoff of the delivery that stops the failure, for the person to decide. Wrong money, data, permissions or state reaching users now is told to the person at once, still not fixed in the hotfix. A bug's or hotfix's outcome is the behaviour working again as it did before the change that broke it, found from history and measured against that version, or as it was meant to where it never worked. How the product met the failure is outside the ticket; hiding, retrying or recovering from a failure whose cause stays, or altering what users relied on, doesn't count toward it, and a cause that can't be removed without such a change is the person's decision, undoing the breaking change among the options. Planner, challenger, reviewer and the design loop are held to the cause path for bugs as well as hotfixes. A picture earns its place by showing what no other does. A value's length, rounding or format, a width and a language are shown in the state they stress, not as states of their own; the other direction is pictured once, in the state with the most parts; a change to words re-takes only the pictures that show them. The reader, review and delivery screenshots cover the pictured states only.

## 0.12.1

Work stops looping. Progress is an item gone from what `PROGRESS.md` says stands between the users and the outcome, judged against when it is needed; a finding, a revision or a passing run is not progress by itself. When one re-plan hasn't brought it nearer, or the time will pass first, the person gets the evidence and the options, always including delivering first the part that makes the outcome true for the users waiting, with nothing wrong left reachable and the rest staying this ticket's work; that is not a waiver, and agents never ask for one. The planner orders that part first; a hotfix whose cause takes longer is two deliveries of one ticket, cleaned up after the second. Later review rounds read the fixes against earlier findings. A base update is made only when delivery needs the branch current, the delivery agent names what it touched, and only the checks covering that overlap run again. `heavy_runs` counts every heavy run on the machine; the project definition says how a run claims a slot and how to see the others. The orchestrator runs no tests, builds, containers or servers, and a permission a worker couldn't get goes to the person, not to the orchestrator. Projects onboarded earlier get how to claim and see heavy runs by re-running onboarding.

## 0.12.0

What the project's environments can produce is produced and checked: a ticket never reports a walkthrough, a state or a check it could have run as unchecked or a limit, and the handoff lists only what couldn't be produced, as work not done. Verification walks the outcome through as its users meet it, in the running app, through the product's real paths (a mocked response passes no check), runs each check as written and sets only its result; the delivery agent treats a producible gap as a failed link. Everything a worker starts or creates, and whatever its runs leave behind that it can trace to itself, is removed or recorded in `PROGRESS.md` as left behind; cleanup removes that list and whatever the project's way of finding leftovers shows. The orchestrator routes what workers return, never rules on findings about the plan or the change, never writes fixes, checks, memos or a reader's purpose, asks only what the method gives the person, records their standing instructions once and doesn't ask again; nobody offers the person a waiver. The reader gets the plan's purpose word for word, and the planner changes it only when the person or a grounded fact does, so rounds are comparable. The plan is rewritten in place with current decisions only, each revision copied to `evidence/` so grounding and approval compare against it, and it owns `CHECKS.json`, grounded with it. A product decision is one whose answer changes what the users or the business get and that nothing else settles. Only a change that can't alter any answer the reader gives skips the picture, and a builder returns a screen that fails its purpose to the plan. A failure counts as possible when the product's real paths reach it. Delivery screenshots are the states the plan names. Every message to the person opens with where the outcome stands. Onboarding records how an agent runs the app to walk through, the browser it drives, and how a ticket's leftovers are found and removed; projects onboarded earlier get these by re-running onboarding.

## 0.11.0

The workflow is built around the ticket's outcome instead of its steps. Each ticket starts by writing what will be true in its users' world once it is delivered, the most direct evidence of it and how soon it is needed. The orchestrator owns the distance to that outcome and picks each move by what shortens it, weighed against time; the steps stay the usual moves, and grounding, review, verification, high-risk approval and delivery checks are never skipped. Local reproductions, benchmarks, suites, readers and sign-offs count only while shown to track the outcome; progress is the distance shrinking, and a round that shrinks nothing sends the work back to the outcome rather than to another round, another check or a filed ticket. A plan shows the change is enough to reach the outcome, not only that it improves something; the challenger tests that and whether the outcome is the whole of the ticket. Investigation reads a failure where it happens first. Verification runs the proofs the plan names, once, on the final tree. Delivery looks for the outcome where it lives and says what will show it when only time or real use can. The reader says what it would do on a screen, not only what it can answer. The method's text is shorter, and several case clauses fold into the outcome.

## 0.10.2

Show, don't tell: a screen carries its meaning in what it shows, and text that explains it or narrates what to do elsewhere is the design not yet done; the action is offered where it is needed, and a missing action is a product question for the person, never a sentence. Errors, confirmations and required notices stay words, short and in place. The reader says whether each answer came from what the screen shows or only from explaining text; at the picture read such an answer goes back into the design unless the planner records why text is the right form, and in review one the reviewer confirms the screen should show counts as unanswered, so the screen is redesigned rather than reworded. What can't be done is shown by the state that prevents it.

## 0.10.1

What a ticket delivers is the whole feature as its users will meet it, so a defect in it is the ticket's to fix whoever wrote it and however old it is; wrong money, data, permissions or state is never minor or cheap, and whether it can happen is settled in the ticket, not filed as untraced. The orchestrator judges what workers list as outside the ticket before filing it, and filing never makes a ticket smaller; the handoff names each ticket filed and why it lies outside.

## 0.10.0

A `design` skill holds the goal, principles and practice for anything people see: purpose before layout, visible importance with one focal point, grouping by meaning, like things alike, one clear next step, the common shown and the rare disclosed, the person's words and formats, every real state designed, belonging to the product, and use by everyone. It adds visual craft, a screen whose words and actions agree, one name per thing, and feedback, prevention and recovery. A visible change is proven as a rendered picture before the build, showing the actions and the states that stress it: one for a small change, two or three directions that differ in structure for a new, contested or failed screen; a fresh reader reads the chosen picture before the plan is grounded. Plan, implement, review and verify follow the skill instead of carrying their own design clauses, and onboarding records each project's design system, reference screens and cheapest renderer.

## 0.9.11

What a screen shows or says is a claim like any other, true in every real state that shows it: the grounder checks the plan's words that way and review checks the built ones. A state shown to be unreachable through real use or existing data gets no design of its own, only the guard that keeps it safe.

## 0.9.10

A screen that fails its purpose is redesigned as a whole, not mended finding by finding. It fails when the person rejects it, or when its fresh reader leaves one of its user's questions unanswered and review confirms it, even where the screen was built as planned; a question answered only in part counts as unanswered. Review raises that as one finding, not as fixes or questions for the person, and its return line says the screen goes back to the plan, which derives again what it must say, in what order and form, from its user's questions and compares two or three directions before anything is rebuilt. The reviewer's other findings stand. What the reader had to work out on a screen that answers every question is still reviewed item by item. Any question still unanswered after the redesign is the same gap left open.

## 0.9.9

The project definition can live in the project's own versioned folder: `.agents/project.md`, found from the current directory upward or in a sibling folder, with paths relative to it and no `roots`. A personal `<project>.local.md` adds machine-only facts and never removes any. Onboarding writes it there when the folder is versioned, so a checkout in the cloud or on a new machine carries the same definition. Where `~/.agents` does not exist, the report and the record line are skipped and the tracker comment is the record. Screenshots are a named gate: when the change affects what people see, the handoff carries every screenshot of the delivered commit attached in the tracker, read back and matched, before the ticket moves to `delivered`. A definition has a `name`; a repo-held one wins over a personal one, which onboarding retires; the personal `.local.md` may give this machine's paths and never removes a step.

## 0.9.8

Meaning first: what a person sees, a screen or a report, is shaped by who it is for and what they must come away knowing or doing. The plan's new "What people see" section holds that purpose, the user's questions and the reference screen; a new or rejected screen compares two or three directions against those questions, chosen by the planner where the design system settles the look and by the person otherwise. A new `read` role, isolated from code, plan and data, sees only a commit's screenshots and that purpose before each review round on a changed screen, answers the user's questions from the screen alone and lists what it had to work out; review raises what holds as findings, and delivery checks the reader saw the delivered screens. A rejected screen restarts from its purpose, checked with the person before rebuilding. Handoffs open with what the reader must know or do.

## 0.9.7

Settings for running on a small or local model. `agents_at_once: 1` runs every step and agent one after another, with the orchestrator idle while a worker runs, so the workflow keeps one model call in flight at a time; the method is unchanged, and a slow worker counts as gone only when the harness says it ended. `context_tokens` tells the orchestrator and workers the window to read within. `models: session` runs every role on the session's model. `profiles.<name>` groups settings, active when named in the session or by `AGENTS_WORKFLOW_PROFILE`, and wins over a project's role models. Records carry the profile. The orchestrator reads only the plan parts the next decision needs.

## 0.9.6

Screens are judged as their user reads them, for any visible change, new or altered, from a whole page to one component; a shared component is judged on the screens that use it. The plan names the existing page, drawer, form or component of the same kind each visible change follows. The implementer looks at the running screen itself, and review reads the whole design-system sections for what is on it and judges composition: what is found first, grouping, labels and values in the user's words, use of space. Neighbours are screens that do the same kind of job, not the nearest route; fitting every width is not looking right; a new arrangement of existing components is a new look for the person to decide.

## 0.9.5

A ticket's scope is what it delivers, never a wider guarantee than it asks for. A guarantee the change leans on is named with where it holds; making it hold everywhere is its own ticket, unless the change breaks it. Shared-code defects and the reach search cover what the ticket's own paths hit and the inconsistencies the change would create. The challenger tests the plan against what the ticket asks and what already works, and work counts as stalled when a round's fixes keep opening gaps of their own.

## 0.9.4

Project and personal instructions can add steps to the method but never remove one. Authority to deliver doesn't approve a high-risk plan; only the person, in the session, can waive a step, for the ticket they name.

## 0.9.3

A check that fails while proving a ticket is fixed in that ticket, even when the failure sits in untouched code or only happens sometimes. A delivery never stands on a red or flaky run, and a failing test is not filed away as a separate ticket.

## 0.9.2

A `test` skill, which planning, building and review follow: every test names the failure it catches, sits at the cheapest level that can see it, asserts outcomes, and the change removes the tests it makes redundant, so the suite stays fast. The build role now defaults to Sonnet on Claude Code; planning, challenge and review stay on Opus.

## 0.9.1

Every delivery record now lists what was missed and where it was caught (grounding, challenge, review, verification, the person, or after delivery). Learning and re-running onboarding read these records first, so a kind of miss that repeats points at the wording to improve.

## 0.9.0

A complete replacement. agentic-workflow is now a plugin made only of text: a `deliver` skill with its way of working (`WORKFLOW.md`), role briefs, templates and default role models, and an `onboard` skill that writes each project's definition. The engine, the `wf` CLI, the hooks, the adapters and the scenario suite are gone. It installs in Claude Code and Codex from the same repository.

Every finished delivery ends with a report to the person, the same as the tracker handoff: what changed, its impact and how that was proven, every screenshot, the tickets filed along the way, accepted risks, and where it lives. The report and its screenshots are kept in `~/.agents/reports/<project>/<ticket>/`, so they outlive the ticket folder.

## 0.8 and earlier

See the git history and the `v0.*` tags.
