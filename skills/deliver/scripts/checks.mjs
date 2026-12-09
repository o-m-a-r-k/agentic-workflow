#!/usr/bin/env node
// checks: runs the ticket's runnable checks that are due and compares each output with its expect.
// Usage: node checks.mjs <ticket-folder> [--after] --definition <project definition> [--definition <its .local.md>]
//        node checks.mjs <ticket-folder> --validate --definition <project definition> [--definition <its .local.md>]
//        node checks.mjs <ticket-folder> --stop
// A check in CHECKS.json is due "before delivery", or "after <step>"; --after runs both kinds. A check whose due is
// neither fails. Heavy checks run last, one at a time like every other.
//   verify "cmd: <command>": run without a shell, only when its words start with an entry of the definition's
//     checks_allow ("npm test" allows "npm test -- renew", not "npm exec"). An entry with a word starting ./ ../ or /
//     names a file from the definition's folder (an oracle) and runs from there, never from the branch under test,
//     unless DESIGN.md's "Oracles changed:" line names it: then the worktree's copy runs. Any other runs in the worktree
//     named by "in" (default: the first in STATE.md). {worktree} and {ticket} become those folders' paths. It passes
//     when it exits 0, its output holds expect (or matches /regex/flags), and matches none of nothing_ran.
//     A pass stands while every worktree's commit it ran on stands for HEAD, its own repo's tests included (ticket.mjs),
//     and a green proof line with the same words on such a commit is adopted; neither runs again. An oracle always runs.
//   verify "walk: <steps>": passes when evidence/walk-<id>.md has the lines "Check: <id>", "Commit: <repo>@<sha>" on a
//     commit that stands, "Result: pass" and "Seen: <what was seen>".
// Each check is also classified from its declaration as stack-backed or not: a `cmd:` whose words name {worktree} or
// --stack, or a `walk:`, needs a live stack. Its line carries "[stack]" and evidence/checks.json records
// "stackBacked" per check. The mark is a fact about what the check needs: which checks run, their order, what heavy
// defers to a train, and the exit code are unchanged.
// Bound for a train (STATE.md "Target: train …"), a heavy check is not run: it stands as deferred, and the train runs
// it. A train's own folder ("Train: <member folders>") runs, after its own checks, each member's heavy checks that are
// due, and with --after their checks due after a step, as "<member>:<id>", on the train's worktrees: {worktree} is the train's, {ticket} the member's folder, and a
// walk's file is the train's evidence/walk-<member>-<id>.md. A member whose head the train does not hold yet is listed
// as "not merged yet" and its checks are left for a run after its merge.
// One run per ticket (evidence/checks.run, see runner.mjs); --stop ends it. Results are saved after each check so an
// interrupted run keeps completed passes while marking the in-flight check as unfinished (done: false, ok: false).
// Writes evidence/checks.json and evidence/checks/<id>.log, whose first line names the check, its spec and trees.
// Exit 0 when every due check passes, and at least one is due.
import { existsSync, writeFileSync, mkdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ticket, membersOf, ticketDir, definitionOf, proofRules, read, field, matches, trivial, spawnArgs, split, allowed, due, dueKind, specOf, normPath } from './ticket.mjs';
import { runner } from './runner.mjs';

// A check needs a live stack when its declaration says so: a `cmd:` whose words name {worktree} (a runner driving the
// stack against the ticket's own worktree) or --stack, or a walk someone takes in a running app.
// A check needs a live stack when it walks, when its command is given the ticket's worktree or an existing stack,
// or when it runs specs on one (`test:e2e:reuse`). A `cmd:` that starts its own stack (`test:e2e`, `gate:e2e`) does not:
// it pays the build itself and needs nothing left running.
export const stackBacked = (c) => {
  const v = String(c?.verify ?? '').trim();
  if (/^walk:/.test(v)) return true;
  return /^cmd:/.test(v) && (/\{worktree\}|--stack|yarn test:e2e:reuse\b/.test(v));
};

async function main() {
  const args = process.argv.slice(2);
  const dir = ticketDir(args[0], 'checks');
  const R0 = runner(dir, 'checks.run', 'checks');
  if (args.includes('--stop')) R0.stop();
  const after = args.includes('--after');
  const validate = args.includes('--validate');
  const def = definitionOf(args);
  const allow = def.list('checks_allow') || [], nothingRan = def.list('nothing_ran') || [];

  const T = ticket(dir);
  if (T.checksError) { console.error(`checks${validate ? ' --validate' : ''}: CHECKS.json: ${T.checksError}`); process.exit(1); }
  const W = Object.fromEntries(T.repos.map((w) => [w.name, w]));

  if (validate) {
    const errors = [];
    const seen = new Set();
    if (!T.checks.length) errors.push('CHECKS.json has no checks');
    if (T.lane === 'critical' && T.checks.length && !T.checks.some((c) => dueKind(c) === 'before')) {
      errors.push('the critical lane needs at least one check due "before delivery"');
    }
    for (const [i, c] of T.checks.entries()) {
      const id = String(c?.id ?? '').trim() || `#${i + 1}`;
      if (!String(c?.id ?? '').trim()) errors.push(`${id}: missing id`);
      else if (seen.has(id)) errors.push(`${id}: duplicate id`);
      else seen.add(id);
      if (!dueKind(c)) errors.push(`${id}: due "${c?.due ?? ''}" is neither "before delivery" nor "after <step>"`);
      const repo = c?.in || Object.keys(W)[0];
      if (!repo || !W[repo]) errors.push(`${id}: no worktree "${repo || ''}" in STATE.md`);
      const v = String(c?.verify ?? '').trim();
      if (/^cmd:/.test(v)) {
        const argv = split(v.slice(4).trim());
        const entry = allowed(argv, allow);
        if (!argv?.length) errors.push(`${id}: not a plain command: no shell operators, pipes or variables`);
        else if (!entry) errors.push(`${id}: "${argv.slice(0, 2).join(' ')}" does not start with an entry of checks_allow`);
        else {
          const own = entry.split(/\s+/).filter((x) => /^(\.{1,2})?\//.test(x));
          const changedHere = (x) => T.oraclesChanged.includes(normPath(x)) && W[normPath(x).split('/')[0]];
          const where = (x) => (changedHere(x) ? join(W[normPath(x).split('/')[0]].path, normPath(x).split('/').slice(1).join('/')) : resolve(def.dir, x));
          if (own.some((x) => !existsSync(where(x)))) {
            errors.push(`${id}: ${own.join(' ')} is not in ${own.some(changedHere) ? 'the worktree' : `the definition's folder ${def.dir}`}`);
          }
        }
        if (trivial(c?.expect)) errors.push(`${id}: expect is empty or matches anything, so the check can't fail`);
      } else if (/^walk:/.test(v)) {
        if (!String(c?.expect ?? '').trim()) errors.push(`${id}: walk check has empty expect`);
      } else {
        errors.push(`${id}: verify must start with "cmd:" or "walk:"`);
      }
    }
    console.log(`checks --validate: ${errors.length ? 'fail' : 'pass'} (${T.checks.length} check${T.checks.length === 1 ? '' : 's'}${errors.length ? `, ${errors.length} problem${errors.length === 1 ? '' : 's'}` : ''}; definition ${def.files.join(', ')})`);
    for (const e of errors) console.log(`- ${e}`);
    process.exit(errors.length ? 1 : 0);
  }

  const R = proofRules(T, def);
  const heads = Object.fromEntries(T.repos.map((w) => [w.name, w.head])), trees = Object.fromEntries(T.repos.map((w) => [w.name, w.tree]));
  // A command's pass stands while its own repository's tests stand too; another repository's tests it never ran.
  const allStand = (hs = {}, repo) => T.repos.every((w) => (w.name === repo ? R.ranStands : R.stands)(w, hs[w.name]));
  let last = null;
  try { last = JSON.parse(read(join(T.ev, 'checks.json'))); } catch {}
  R0.hold();
  mkdirSync(join(T.ev, 'checks'), { recursive: true });

  // Each check saves checks.json as it starts (marking it unfinished) and ends, so a stopped or killed run keeps
  // completed passes while never leaving a running check or an overwritten log as passing.
  const writeLog = (c, spec, text, id = c.id) => { writeFileSync(join(T.ev, 'checks', `${id.replace(':', '-')}.log`), `check ${id} spec ${spec} trees ${JSON.stringify(trees)}\n${text}`); };

  const results = [];
  const label = (c, id = c.id) => `${id}${(c.surface || []).length ? ` [${c.surface.join(', ')}]` : ''}`;
  const members = membersOf(T), waiting = members.filter((m) => !m.merged).map((m) => m.id);
  const items = [...T.checks.map((c) => ({ c, id: c.id, home: dir })), ...members.filter((m) => m.merged).flatMap((m) => m.M.checks.filter((c) => (c.heavy || dueKind(c) === 'after') && due(c, after)).map((c) => ({ c, id: `${m.id}:${c.id}`, home: m.dir })))];
  const byId = new Map(items.map((x) => [x.id, x.c]));
  // The line ends with [stack] when the check needs a live stack; everything before it reads as it always has.
  const formatLine = (r) => {
    const base = r.line ?? `${label(byId.get(r.id), r.id)}: ${r.running ? 'running' : r.ok ? 'pass' : `fail: ${r.reason}`}`;
    return r.stackBacked ? `${base} [stack]` : base;
  };
  const save = (done) => {
    const ok = done && results.length > 0 && results.every((r) => r.ok);
    writeFileSync(join(T.ev, 'checks.json'), JSON.stringify({ after, done, ok, ...(waiting.length ? { notMerged: waiting } : {}), trees, heads, definition: def.files, results: results.map((r) => ({ id: r.id, ok: !!r.ok, stackBacked: r.stackBacked, ...(r.running ? { running: true } : {}), ...(r.deferred ? { deferred: r.deferred } : {}), line: formatLine(r), log: r.log, spec: r.spec, heads: r.heads })) }, null, 2) + '\n');
    return ok;
  };
  const order = [...items.filter((x) => !dueKind(x.c)), ...items.filter((x) => due(x.c, after) && !x.c.heavy), ...items.filter((x) => due(x.c, after) && x.c.heavy)];
  for (const { c, id, home } of order) {
    const repo = c.in || Object.keys(W)[0], w = W[repo], spec = specOf(c, def);
    const r = { id, spec, heads, stackBacked: stackBacked(c), results: [] };
    results.push(r);
    const no = (reason) => Object.assign(r, { ok: false, reason });
    if (!dueKind(c)) { no(`due "${c.due ?? ''}" is neither "before delivery" nor "after <step>"`); continue; }
    if (T.train && c.heavy) { Object.assign(r, { ok: true, deferred: true, line: `${label(c, id)}: deferred to the train` }); continue; }
    if (!w) { no(`no worktree "${repo}" in STATE.md`); continue; }
    if (!/^cmd:/.test(c.verify)) {
      const file = `evidence/walk-${id.replace(':', '-')}.md`, ev = read(join(dir, file)), [wr, ws] = field(ev, 'commit').split(/\s/)[0].split('@');
      if (!ev) no(`no ${file}`);
      else if (![c.id, id].includes(field(ev, 'check'))) no(`${file} has no "Check: ${id}" line`);
      else if (!/^pass\b/i.test(field(ev, 'result'))) no(`${file} says Result: ${field(ev, 'result') || '(none)'}`);
      else if (!field(ev, 'seen')) no(`${file} has no "Seen:" line saying what was seen`);
      else if (!W[wr] || !R.stands(W[wr], ws)) no(`${file} names ${field(ev, 'commit') || 'no commit'}, which doesn't stand for ${wr || repo} HEAD`);
      else Object.assign(r, { ok: true, log: file });
      continue;
    }
    const argv = split(c.verify.slice(4).trim());
    const entry = allowed(argv, allow);
    if (!argv?.length) { no('not a plain command: no shell operators, pipes or variables'); continue; }
    if (!entry) { no(`"${argv.slice(0, 2).join(' ')}" does not start with an entry of checks_allow; it is a walk`); continue; }
    if (trivial(c.expect)) { no("expect is empty or matches anything, so the check can't fail"); continue; }
    const own = entry.split(/\s+/).filter((x) => /^(\.{1,2})?\//.test(x));
    const changedHere = (x) => T.oraclesChanged.includes(normPath(x)) && W[normPath(x).split('/')[0]];
    const where = (x) => (changedHere(x) ? join(W[normPath(x).split('/')[0]].path, normPath(x).split('/').slice(1).join('/')) : resolve(def.dir, x));
    if (own.some((x) => !existsSync(where(x)))) { no(`${own.join(' ')} is not in ${own.some(changedHere) ? 'the worktree' : `the definition's folder ${def.dir}`}`); continue; }
    const sub = argv.map((a) => (own.includes(a) ? where(a) : a.replaceAll('{worktree}', w.path).replaceAll('{ticket}', home)));
    const holds = (out) => !nothingRan.find((p) => matches(out, p)) && matches(out, c.expect);
    // The same check passed on commits that stand, or a green proof line ran these words on one: it stands, unrun.
    const kept = !own.length && last?.results?.find((x) => x.id === id && x.ok && x.spec === spec && (home === dir ? allStand(x.heads, repo) : R.ranStands(w, x.heads?.[repo])));
    const proof = !own.length && T.proofs.findLast((p) => p.repository === w.repository && R.isGreen(p) && JSON.stringify(p.argv) === JSON.stringify(sub) && holds(p.log || ''));
    if (kept) { Object.assign(r, { ok: true, log: kept.log, heads: kept.heads, line: `${label(c, id)}: pass (stands from ${kept.heads[repo]?.slice(0, 12)})` }); continue; }
    if (proof) {
      writeLog(c, spec, `adopted: the proof line of ${proof.time} ran these words at ${proof.head}\n${proof.log}\n`, id);
      Object.assign(r, { ok: true, log: `evidence/checks/${id.replace(':', '-')}.log`, line: `${label(c, id)}: pass (adopted from proof, ${proof.time})` });
      save(false);
      continue;
    }
    const cwd = own.length ? def.dir : w.path, s = spawnArgs(sub);
    if (s.error) { no(s.error); continue; }
    Object.assign(r, { ok: false, running: true });
    save(false);
    const run = await R0.exec(s.argv[0], s.argv.slice(1), { cwd, env: { ...process.env, ...s.env, CHECK_WORKTREE: w.path, CHECK_TICKET: home }, windowsVerbatimArguments: !!s.verbatim });
    const out = `${run.stdout || ''}${run.stderr || ''}${run.error ? run.error.message : ''}`;
    const empty = nothingRan.find((p) => matches(out, p));
    writeLog(c, spec, `$ ${sub.join(' ')}\n(in ${cwd})\n${out}\nexit ${run.status ?? run.signal}\n`, id);
    delete r.running;
    Object.assign(r, { ok: !run.error && run.status === 0 && holds(out), log: `evidence/checks/${id.replace(':', '-')}.log` });
    if (!r.ok) r.reason = run.error ? `did not run: ${run.error.message}` : run.status !== 0 ? `exit ${run.status ?? run.signal}` : empty ? `ran nothing ("${empty}")` : `output does not hold expect "${c.expect}"`;
    save(false);
  }

  const ok = save(true);
  console.log(`checks: ${ok ? 'pass' : 'fail'} (${results.filter((r) => r.ok).length}/${results.length} due${after ? ', after steps included' : ''}; definition ${def.files.join(', ')})`);
  for (const r of results) console.log(`- ${formatLine(r)}`);
  if (!results.length) console.log('- no check is due');
  for (const id of waiting) console.log(`- ${id}: not merged yet, its checks not run`);
  if (!allow.length && T.checks.some((c) => due(c, after) && /^cmd:/.test(c.verify))) console.log('- no checks_allow in the project definition');
  process.exit(ok ? 0 : 1);
}

const invoked = process.argv[1] && (() => { try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; } })();
if (invoked) await main();
