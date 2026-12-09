#!/usr/bin/env node
// ready: the one check before a delivery step. It runs nothing but git, reads what the other scripts recorded, and
// compares; it never decides what the work is.
// Usage: node ready.mjs <ticket-folder> --definition <project definition> [--definition <its .local.md>]
// Rows:
//   gate      what `gate --check` decides (ticket.mjs's gateCheck)
//   base      each worktree's HEAD contains its base ref's tip (origin/<from>, else <from>; local refs), or the base's
//             tip is exactly the tree this script last passed on: a repo whose delivery landed stays ready while the
//             next repo's step is taken
//   lane      the floor from the current diff and from "Undo: no" (ticket.mjs's laneFacts) is not above STATE.md's
//             "Risk lane:"
//   verify    at least one evidence/verify-<n>.md. A stream is the verify files with one "Boundary:" value (or none),
//             judged by its newest verify by number. That verify is answered by the newest confirm whose
//             "Confirms:" line names it, if there is one: then the confirm must say "Verdict: closed"; otherwise the
//             verify must say "Verdict: clean". Asked for, and so also held to commits that stand for HEAD
//             (ticket.mjs's proofRules; its "Commit: <repo>@<sha>" lines name every worktree the change touches): on
//             the critical lane each boundary the current diff touches, or where it touches none the streams that
//             name what they verified; elsewhere every stream. A stream not asked for still fails while its
//             findings are unanswered
//   checks    every CHECKS.json check due "before delivery" passed in evidence/checks.json with its current spec, on
//             commits that stand. On the critical lane at least one such check is needed; elsewhere none is "ok (none)"
//   read      with "Screen: touched" or "shaped": the highest-numbered evidence/read-<n>.md says "Verdict: pass" and its
//             "Commit:" lines name every worktree whose change touches screen_paths, with no screen file of the change changed
//             since (a base that moved without touching the change's screen files keeps the read, as it keeps a verify)
//   conform   the same, for the highest-numbered evidence/conform-<n>.md (the design-conformance review)
//   approval  with "Undo: no" in BRIEF.md or at the top of a verify file: STATE.md's "Approval:" starts "given"
//   questions with QUESTIONS.md: STATE.md's "Question sheet: <12 hex>" is the first 12 hex of its sha256
//   loop      only when evidence/rounds.json or evidence/loop.json exists, any post-build confirm left open findings,
//             or 2+ post-build confirm files exist in the current delivery: checks loop.mjs's analyzeLoop for an
//             unanswered reconsider, a pause-for-person stop, a bypassed reconsider between rounds, unrecorded
//             post-build confirms missing from evidence/rounds.json, or open findings remaining in the latest round.
//             Inactive on clean single-confirm or non-loop tickets
//   stack     only when every other row holds: the definition's optional `stack_down` command with {id} (the ticket
//             folder's name), {ticket} (its path) and {worktree} (its first worktree) filled in, and the project folder to
//             run it in, so the stack this ticket brought up comes down at its delivery point. The same row for a ticket
//             bound for a train, whose delivery this is; not for a train's own folder, whose stack the landing, the
//             --after checks and the audit still read. No `stack_down` in the definition, no row; a failing ticket, no
//             row; it never changes the pass or the exit code
// Bound for a train (STATE.md "Target: train <the train's folder>"): a "train" row asks that folder to exist and list
// this ticket on its "Train:" line, so a ticket is in one train and the train is real. the heavy gate entries and heavy checks, a read or conformance review
// whose screen files changed since it passed, and an approval not yet given stand as deferred, listed under
// "Deferred to the train"; a pass prints "ready: ready for train" and ready.json records the heads and what was deferred.
// A train's own folder ("Train: <member folders>"): the verify row becomes "members" (each member's ready.json says
// ready for train, at the heads its branch still has, contained in this folder's worktrees, and a member whose change
// cannot be undone has its approval given, its Target names this folder, and each read or review it deferred passes
// here, names a commit of every repo where that member's change or the train's own commits touch screen_paths, and no
// such screen file changed since); the checks row also asks each member's heavy checks as "<member>:<id>".
// Writes evidence/ready.md (its History line counts the runs and the failed ones) and, on a pass, evidence/ready.json
// (each repo's tree and the base its change was measured from). Exit 0 when every row holds, else 1.
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';
import { ticket, membersOf, trainList, real, ticketDir, git, definitionOf, proofRules, read, field, fields, sha, laneFacts, laneRank, gateCheck, behindOf, dueKind, specOf, namesBetween, screenOf, stackRow } from './ticket.mjs';
import { stackBacked } from './checks.mjs';
import { analyzeLoop } from './loop.mjs';

const args = process.argv.slice(2);
const dir = ticketDir(args[0], 'ready');
const def = definitionOf(args);
const T = ticket(dir), R = proofRules(T, def), W = Object.fromEntries(T.repos.map((w) => [w.name, w]));
const critical = T.lane === 'critical';
const rows = [], deferred = [], members = membersOf(T);
const row = (name, why) => rows.push({ name, ok: !/^fail\b/.test(why) && why !== '', text: why });
const fail = (why) => `fail: ${why}`;
const top = (rx) => T.names.filter((f) => rx.test(f)).sort((a, b) => +a.match(rx)[1] - +b.match(rx)[1]);
const verdictOf = (t) => field(t, 'Verdict').replace(/[*_`.]/g, '').trim().toLowerCase().split(/[\s:,;]/)[0] || '';
const commitsOf = (t) => fields(t, 'Commit').flatMap((v) => [...v.matchAll(/([\w.-]+)@([0-9a-f]{7,40})/g)].map((m) => ({ repo: m[1], sha: m[2] })));
// A read or conformance review goes stale only when a screen file of the change it judged changed since the commits it
// names: `mine(repo)` is that change's files, this ticket's own or, on a train, the member's and the train's own
// commits'. Another member's change is a moved base to it and keeps what was seen, as a moved base does for a ticket.
const screen = screenOf(def);
const staleOf = (cs, mine) => cs.flatMap((c) => { const w = W[c.repo], n = w && namesBetween(w.path, c.sha, 'HEAD'); return !n ? [`${c.repo}@${c.sha.slice(0, 12)} is not a commit here`] : n.filter((x) => screen(`${c.repo}/${x}`) && (mine(c.repo) || []).includes(x)).slice(0, 3).map((x) => `${c.repo}/${x} changed since`); });
const touched = T.repos.filter((w) => w.tree !== w.baseTree).map((w) => w.name);

// the train a bound ticket names: its folder exists and lists this ticket, so a ticket belongs to exactly one train
if (T.train) {
  const td = T.trainDir;
  row('train', !td ? fail('Target names no train folder: write "Target: train <the train\'s folder>"') : !existsSync(join(td, 'STATE.md')) ? fail(`${td} is not a train folder (no STATE.md)`) : !trainList(td).includes(real(dir)) ? fail(`${td}'s Train: line does not list this ticket`) : `ok (${td})`);
}

// gate and base
const g = gateCheck(T, def);
deferred.push(...g.deferred.map((x) => `gate ${x.replace(/: deferred to the train$/, '')}`));
row('gate', g.ok ? `ok${g.deferred.length ? ` (${g.deferred.length} heavy deferred to the train)` : ''}` : fail(g.reason));
const behind = behindOf(T);
row('base', !T.repos.length ? fail('no worktree') : behind.length ? fail(behind.map((b) => `${b.name}: ${b.why}`).join('; ')) : 'ok');

// lane
const F = laneFacts(T, def, false);
row('lane', laneRank(T.lane) < 0 ? fail('STATE.md has no "Risk lane: direct | standard | critical"') : F.floor === 'critical' && laneRank(T.lane) < laneRank('critical') ? fail(`the floor is critical (${[...F.kinds.map((k) => k.kind), ...(F.migrations.length ? ['migrations'] : []), ...(T.undo === 'no' ? ['cannot be undone'] : [])].join(', ')}) and the lane is ${T.lane}`) : `ok (floor ${F.floor}, lane ${T.lane})`);

// verify
const standsAll = (t) => {
  const cs = commitsOf(t);
  if (!cs.length) return 'no "Commit: <repo>@<sha>" line';
  const missing = touched.filter((r) => !cs.some((c) => c.repo === r));
  if (missing.length) return `no Commit: line names ${missing.join(', ')}`;
  const bad = cs.filter((c) => !W[c.repo] || !R.stands(W[c.repo], c.sha));
  return bad.length ? `${bad.map((c) => `${c.repo}@${c.sha.slice(0, 12)}`).join(', ')} does not stand for HEAD` : '';
};
{
  const V = /^verify-(\d+)\.md$/, C = /^confirm-(\d+)\.md$/;
  const head = (f) => read(join(T.ev, f)).split('\n').slice(0, 12).join('\n');
  const of = (f) => field(head(f), 'Boundary').toLowerCase().split(/\s/)[0];
  const verifies = top(V), confirms = top(C);
  const confirmOf = (v) => confirms.filter((c) => fields(head(c), 'Confirms').some((x) => x.replace(/[`*]/g, '').split(/[\s,]+/).includes(v.replace(/\.md$/, '')))).at(-1);
  const kinds = critical ? F.kinds.map((k) => k.kind.toLowerCase()) : [];
  const streams = [...new Set(verifies.map(of))];
  const asked = !critical ? streams : kinds.length ? kinds : streams.filter(Boolean);
  if (T.members.length) {
    // What the train itself changed (a conflict resolved in a merge, a commit of its own) has no member's verification,
    // and its files count as every member's when a member's screen review is judged: no member's reader saw them.
    const ownOf = Object.fromEntries(T.repos.map((w) => {
      const heads = members.flatMap((m) => m.M.repos.filter((x) => x.name === w.name).map((x) => x.head)).filter(Boolean);
      const commits = (git(w.path, 'rev-list', 'HEAD', `^${w.base}`, ...heads.map((h) => `^${h}`)) || '').split('\n').filter(Boolean);
      return [w.name, commits.flatMap((c) => {
        const merge = (git(w.path, 'rev-list', '--parents', '-n', '1', c) || '').split(' ').length > 2;
        const files = (git(w.path, 'show', '--format=', '--name-only', ...(merge ? ['--cc'] : []), c) || '').split('\n').filter(Boolean);
        return !merge || files.length ? [{ c, files }] : [];
      })];
    }));
    const own = T.repos.flatMap((w) => ownOf[w.name].map(({ c }) => `${w.name}@${c.slice(0, 12)}`));
    const ownFiles = (r) => (ownOf[r] || []).flatMap((x) => x.files);
    const bad = members.flatMap((m) => {
      let rj = null;
      try { rj = JSON.parse(read(join(m.dir, 'evidence', 'ready.json'))); } catch {}
      if (m.M.trainDir !== real(dir)) return [`${m.id}: its Target names ${m.M.trainDir || 'no train folder'}, not this train`];
      if (!rj?.train) return [`${m.id}: no ready for train (evidence/ready.json)`];
      const gone = Object.keys(rj.heads || {}).filter((r) => !m.M.repos.some((w) => w.name === r));
      if (gone.length) return [`${m.id}: no worktree for ${gone.join(', ')} to compare its heads with`];
      return m.M.repos.flatMap((w) => {
        const h = rj.heads?.[w.name];
        if (!h) return [];
        if (h !== w.head) return [`${m.id}: ${w.name} moved since ready for train (${h.slice(0, 12)}, now ${String(w.head).slice(0, 12)})`];
        if (!W[w.name]) return [`${m.id}: no worktree "${w.name}" here`];
        return git(W[w.name].path, 'merge-base', '--is-ancestor', h, 'HEAD') === null ? [`${m.id}: ${w.name}@${h.slice(0, 12)} is not merged here`] : [];
      }).concat(m.M.undo === 'no' && !/^given\b/i.test(field(m.M.state, 'Approval')) ? [`${m.id}: cannot be undone and its Approval is not given`] : []);
    });
    // Deferred reads and conformance reviews: the train's read-<member>-<n>.md / conform-<member>-<n>.md passes on its commits.
    for (const m of members) {
      let rj = {};
      try { rj = JSON.parse(read(join(m.dir, 'evidence', 'ready.json'))) || {}; } catch {}
      for (const kind of ['read', 'conform']) {
        if (!(rj.deferred || []).some((d) => d.startsWith(`${kind}:`))) continue;
        const f = top(new RegExp(`^${kind}-${m.id.replace(/[^\w-]/g, '')}-(\\d+)\\.md$`)).at(-1), t = f ? read(join(T.ev, f)) : '';
        if (!f) bad.push(`${m.id}: deferred ${kind}, and no evidence/${kind}-${m.id}-<n>.md here`);
        else if (verdictOf(t) !== 'pass') bad.push(`${m.id}: ${f} says Verdict: ${verdictOf(t) || '(none)'}`);
        else {
          const mine = (r) => [...(m.changes[r] || []), ...ownFiles(r)];
          const cs = commitsOf(t), missing = T.repos.map((w) => w.name).filter((r) => mine(r).some((x) => screen(`${r}/${x}`)) && !cs.some((c) => c.repo === r));
          const stale = staleOf(cs, mine);
          if (!cs.length || missing.length || stale.length) bad.push(`${m.id}: ${f} ${!cs.length ? 'has no "Commit: <repo>@<sha>" line' : missing.length ? `names no commit of ${missing.join(', ')}` : stale.join(', ')}`);
        }
      }
    }
    row('members', !members.length ? fail('no member ticket') : bad.length ? fail(bad.join('; ')) : `ok (${members.map((m) => m.id).join(', ')})`);
    if (own.length) {
      const v = verifies.at(-1), c = v && confirmOf(v), t = v ? read(join(T.ev, c || v)) : '', want = c ? 'closed' : 'clean';
      row('verify', !v ? fail(`the train changed code no member verified (${own.join(', ')}): no evidence/verify-<n>.md`) : verdictOf(t) !== want ? fail(`${c || v} says Verdict: ${verdictOf(t) || '(none)'}, not ${want}`) : standsAll(t) ? fail(`${c || v} ${standsAll(t)}`) : `ok (${c || v} covers ${own.join(', ')})`);
    }
  } else if (!verifies.length) row('verify', fail('no evidence/verify-<n>.md'));
  else if (!asked.length) row('verify', fail('on the critical lane no verify file says what it verified ("Boundary: <kind>")'));
  else {
    const out = [...new Set([...asked, ...streams])].flatMap((s) => {
      const v = verifies.filter((f) => of(f) === s).at(-1), label = s ? `${s}: ` : '';
      if (!v) return [{ ok: false, text: `${s}: no verify file names this boundary` }];
      const c = confirmOf(v), judged = c || v, t = read(join(T.ev, judged)), want = c ? 'closed' : 'clean', got = verdictOf(t);
      if (got !== want) return [{ ok: false, text: `${label}${judged} says Verdict: ${got || '(none)'}, not ${want}` }];
      if (!asked.includes(s)) return [];
      const st = standsAll(t);
      return [{ ok: !st, text: `${label}${judged} ${st || `says ${want}`}` }];
    });
    row('verify', out.every((o) => o.ok) ? `ok (${out.map((o) => o.text).join('; ')})` : fail(out.filter((o) => !o.ok).map((o) => o.text).join('; ')));
  }
}

// checks
{
  const due = [...T.checks.filter((c) => dueKind(c) === 'before').map((c) => ({ ...c, key: c.id })), ...members.flatMap((m) => m.M.checks.filter((c) => c.heavy && dueKind(c) === 'before').map((c) => ({ ...c, key: `${m.id}:${c.id}` })))];
  const later = T.train ? due.filter((c) => c.heavy) : [];
  deferred.push(...later.map((c) => `check ${c.id}: ${c.verify}`));
  const need = due.filter((c) => !later.includes(c));
  let cj = null;
  try { cj = JSON.parse(read(join(T.ev, 'checks.json'))); } catch {}
  if (T.checksError) row('checks', fail(`CHECKS.json ${T.checksError}`));
  else if (!due.length) row('checks', critical ? fail('the critical lane has no CHECKS.json check due "before delivery"') : 'ok (none)');
  else if (!need.length) row('checks', `ok (${later.length} heavy deferred to the train)`);
  else if (!cj) row('checks', fail('no evidence/checks.json: run checks'));
  else {
    const bad = need.flatMap((c) => {
      const x = (cj.results || []).find((y) => y.id === c.key), cc = { ...c }; delete cc.key;
      return !x ? [`${c.key} never ran`] : !x.ok || x.deferred ? [`${c.key} ${x.deferred ? 'was deferred' : x.running ? 'did not finish' : 'failed'}`] : x.spec !== specOf(cc, def) ? [`${c.key} changed since it ran`] : !T.repos.every((w) => (/^cmd:/.test(c.verify) && w.name === (c.in || T.repos[0]?.name) ? R.ranStands : R.stands)(w, x.heads?.[w.name])) ? [`${c.key} ran on commits that no longer stand`] : [];
    });
    row('checks', bad.length ? fail(bad.join(', ')) : `ok (${need.length} due${later.length ? `, ${later.length} heavy deferred to the train` : ''})`);
  }
}

// read and conform: the same rule for the readers' score and the design-conformance review
const screenRow = (name) => {
  if (!['touched', 'shaped'].includes(T.screen)) return row(name, 'ok (none)');
  const f = top(new RegExp(`^${name}-(\\d+)\\.md$`)).at(-1);
  if (!f) return row(name, fail(`no evidence/${name}-<n>.md`));
  const t = read(join(T.ev, f)), cs = commitsOf(t);
  const screenRepos = T.repos.filter((w) => (namesBetween(w.path, w.base, 'HEAD') || []).some((x) => screen(`${w.name}/${x}`))).map((w) => w.name);
  const missing = screenRepos.filter((r) => !cs.some((c) => c.repo === r));
  const stale = staleOf(cs, (r) => W[r] && R.changeFiles(W[r]));
  if (T.train && stale.length && verdictOf(t) === 'pass' && cs.length && !missing.length) { deferred.push(`${name}: ${f} again on the changed states (${stale.join(', ')})`); return row(name, `ok (${f}; the changed states deferred to the train)`); }
  row(name, verdictOf(t) !== 'pass' ? fail(`${f} says Verdict: ${verdictOf(t) || '(none)'}`) : !cs.length ? fail(`${f} has no "Commit: <repo>@<sha>" line`) : missing.length ? fail(`${f} names no commit of ${missing.join(', ')}`) : stale.length ? fail(`${f}: ${stale.join(', ')}`) : `ok (${f})`);
};
screenRow('read');
screenRow('conform');

// approval and the question sheet
if (T.undo !== 'no') row('approval', 'ok (none needed)');
else { const a = field(T.state, 'Approval'); if (T.train && !/^given\b/i.test(a)) deferred.push(`approval: the change cannot be undone; the person's approval before the train lands`); row('approval', /^given\b/i.test(a) ? 'ok' : T.train ? 'ok (deferred to the train)' : fail(`Undo: no and STATE.md's Approval is "${a || 'missing'}", not "given: …"`)); }
const qs = join(dir, 'QUESTIONS.md');
if (!existsSync(qs)) row('questions', 'ok (none)');
else { const want = sha(readFileSync(qs, 'utf8')), have = (field(T.state, 'Question sheet').match(/^[0-9a-f]{12}\b/) || [])[0]; row('questions', have === want ? 'ok' : fail(have ? `QUESTIONS.md changed since the person saw it (${have}, now ${want})` : `no "Question sheet: ${want}" in STATE.md`)); }

// loop (conditional: only when loop tracking files exist, any round had open findings, or 2+ post-build confirms exist)
{
  const loop = analyzeLoop(T);
  const loopActive = loop.has_rounds_file || loop.has_loop_file || loop.delivery_rounds.some((r) => r.open_count > 0) || loop.delivery_rounds.length >= 2;
  if (loopActive) {
    const reasons = loop.reasons.join('; ') || loop.signals.join(', ');
    if (loop.action === 'pause-for-person') {
      row('loop', fail(`loop paused for the person (${reasons}) — ask the person and record their answer with loop <ticket> ack --note "..."`));
    } else if (loop.action === 'reconsider') {
      row('loop', fail(`loop signal requires fresh reconsider (${reasons}) before continuing`));
    } else if (loop.bypassed_reconsider) {
      row('loop', fail(loop.bypassed_pause_rounds?.length
        ? `a fix round ran after pause-for-person (round ${loop.bypassed_pause_rounds.join(', ')}) without recording the person's answer via loop ack`
        : 'a fix round ran after open findings without a reconsider'));
    } else if (loop.has_rounds_file && loop.unrecorded_confirms.length > 0) {
      row('loop', fail(`unrecorded confirm file(s) missing from evidence/rounds.json: ${loop.unrecorded_confirms.join(', ')}`));
    } else if ((loop.delivery_rounds.at(-1)?.open_count ?? 0) > 0) {
      const latest = loop.delivery_rounds.at(-1);
      if (loop.superseded_by_verify && rows.find((r) => r.name === 'verify')?.ok) {
        row('loop', `ok (${loop.delivery_rounds.length} round(s), ${loop.reconsiders.length} reconsider(s); ${loop.ruling} superseded by ${loop.superseded_by_verify})`);
      } else {
        row('loop', fail(`latest confirming round still has ${latest.open_count} open finding(s) — close findings before delivery`));
      }
    } else {
      row('loop', `ok (${loop.delivery_rounds.length} round(s), ${loop.reconsiders.length} reconsider(s))`);
    }
  }
}

// The stack this ticket brought up comes down at its delivery point, ready for train included; the definition's optional
// `stack_down` says how. A row only, and only when every other row holds: it never decides the pass or the exit code.
const afterReads = T.checks.some((c) => dueKind(c) === 'after' && stackBacked(c));
const stack = stackRow({ stackDown: def.get('stack_down'), ticketPath: dir, repos: T.repos, rows, isTrain: trainList(dir).length > 0, afterReads, projectDir: def.dir });
if (stack) rows.push(stack);

const failed = rows.filter((r) => !r.ok);
const last = (read(join(T.ev, 'ready.md')).match(/^History: (\d+) runs, (\d+) failed$/m) || []).slice(1).map(Number);
const out = [
  `ready: ${failed.length ? `stop, ${failed.length} of ${rows.length} rows fail` : T.train ? 'ready for train' : 'pass'}`,
  `History: ${(last[0] || 0) + 1} runs, ${(last[1] || 0) + (failed.length ? 1 : 0)} failed`,
  '',
  '| Row | Holds |',
  '|---|---|',
  ...rows.map((r) => `| ${r.name} | ${r.text.replace(/\|/g, '\\|')} |`),
  ...(T.train ? ['', 'Heads:', ...T.repos.map((w) => `- ${w.name}: ${git(w.path, 'symbolic-ref', '--short', '-q', 'HEAD') || '(detached)'} at ${w.head}`), '', 'Deferred to the train:', ...(deferred.length ? deferred.map((d) => `- ${d}`) : ['- nothing'])] : []),
].join('\n');
mkdirSync(T.ev, { recursive: true });
writeFileSync(join(T.ev, 'ready.md'), out + '\n');
{
  const readyJsonPath = join(T.ev, 'ready.json');
  let prev = null;
  try { prev = JSON.parse(read(readyJsonPath)); } catch {}
  const prevDeliveries = { ...(prev?.deliveries && typeof prev.deliveries === 'object' ? prev.deliveries : {}) };
  if (prev?.repos) {
    const prevNum = String(prev.delivery ?? 1);
    if (!prevDeliveries[prevNum]) {
      prevDeliveries[prevNum] = { repos: prev.repos, ...(prev.heads ? { heads: prev.heads } : {}) };
    }
  }
  if (failed.length && T.train) {
    const earlierOnly = Object.fromEntries(
      Object.entries(prevDeliveries).filter(([d]) => Number.isFinite(Number(d)) && Number(d) > 0 && Number(d) <= T.deliveries.length)
    );
    if (Object.keys(earlierOnly).length > 0) {
      writeFileSync(readyJsonPath, JSON.stringify({ deliveries: earlierOnly }, null, 2) + '\n');
    } else {
      rmSync(readyJsonPath, { force: true });
    }
  }
  if (!failed.length) {
    const deliveryNum = T.deliveries.length + 1;
    const currentRepos = Object.fromEntries(T.repos.map((w) => [w.name, { tree: w.tree, base: w.base }]));
    const currentHeads = Object.fromEntries(T.repos.map((w) => [w.name, w.head]));
    const deliveries = {
      ...prevDeliveries,
      [deliveryNum]: { repos: currentRepos, heads: currentHeads },
    };
    writeFileSync(readyJsonPath, JSON.stringify({
      delivery: deliveryNum,
      repos: currentRepos,
      ...(T.train ? { train: true, heads: currentHeads, deferred } : {}),
      deliveries,
    }, null, 2) + '\n');
  }
}
console.log(out);
process.exit(failed.length ? 1 : 0);
