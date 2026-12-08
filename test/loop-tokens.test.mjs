import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ticket as readTicket } from '../skills/deliver/scripts/ticket.mjs';
import { analyzeLoop, parseConfirmFile } from '../skills/deliver/scripts/loop.mjs';
import { tokensOf, isValidSessionId } from '../skills/deliver/scripts/tokens.mjs';

const scripts = join(dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'deliver', 'scripts');

const write = (p, text) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function initRepo(dir, files = { 'src/app.js': 'export const x = 1;\n' }) {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test User');
  for (const [rel, content] of Object.entries(files)) write(join(dir, rel), content);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  const base = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'checkout', '-q', '-b', 'fix/T-1');
  return { path: dir, base };
}

function commitFile(repoPath, rel, content, msg = 'change') {
  write(join(repoPath, rel), content);
  git(repoPath, 'add', '.');
  git(repoPath, 'commit', '-q', '-m', msg);
  return git(repoPath, 'rev-parse', 'HEAD');
}

function makeFixture({ multiRepo = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'aw-loop-tok-'));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });

  const api = initRepo(join(root, 'api'), { 'src/index.js': 'export const a = 1;\n', 'test/a.test.js': 'ok\n' });
  const web = multiRepo ? initRepo(join(root, 'web'), { 'src/ui.js': 'export const u = 1;\n' }) : null;

  const t = join(root, 'work', 'EX-1');
  mkdirSync(join(t, 'evidence'), { recursive: true });

  const defPath = join(root, '.agents', 'project.md');
  write(defPath, [
    '---',
    'project: demo',
    'checks_allow: [node -v]',
    'boundaries: {}',
    'gate:',
    '  - api | always | node -v',
    ...(web ? ['  - web | always | node -v'] : []),
    '---',
    '',
  ].join('\n'));

  const writeState = (extra = '') => {
    const lines = [
      'Project: demo',
      'Ticket: EX-1',
      'Type: bug',
      'Risk lane: standard',
      'Screen: none',
      'Hotfix: no',
      'Started: 2026-01-05T09:00:00Z',
      `Worktree api: ${api.path} from main at ${api.base}`,
      ...(web ? [`Worktree web: ${web.path} from main at ${web.base}`] : []),
      ...(extra ? [extra] : []),
      '',
    ];
    write(join(t, 'STATE.md'), lines.join('\n'));
  };
  writeState();
  write(join(t, 'BRIEF.md'), 'Lane: standard\nUndo: yes\nScreen: none\n\n## Paths\n- api/src/index.js\n');

  const runScript = (name, ...args) => {
    const res = spawnSync(process.execPath, [join(scripts, `${name}.mjs`), ...args], {
      encoding: 'utf8',
      env: { ...process.env, HOME: home, AGENTS_WORKFLOW_PROFILE: '' },
    });
    return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
  };

  const runScriptWithEnv = (name, extraEnv, ...args) => {
    const res = spawnSync(process.execPath, [join(scripts, `${name}.mjs`), ...args], {
      encoding: 'utf8',
      env: { ...process.env, HOME: home, ...extraEnv },
    });
    return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
  };

  const ev = (name) => join(t, 'evidence', name);
  const passGate = () => {
    const g = runScript('gate', t, '--definition', defPath);
    assert.equal(g.status, 0, g.stdout + g.stderr);
  };
  const ready = () => runScript('ready', t, '--definition', defPath);
  const done = () => rmSync(root, { recursive: true, force: true });

  return { root, home, api, web, t, defPath, ev, writeState, runScript, runScriptWithEnv, passGate, ready, done };
}

const linesText = (n, prefix = 'line') => Array.from({ length: n }, (_, i) => `export const ${prefix}_${i} = ${i};`).join('\n') + '\n';

test('loop: round 1 closed (even with >300 net lines) clears with exit 0 and ready passes; loop never touches log.md', () => {
  const f = makeFixture();
  try {
    const head = commitFile(f.api.path, 'src/big.js', linesText(350, 'big'), 'big feature');
    write(f.ev('verify-1.md'), `Commit: api@${head}\nVerdict: fix: 1\n\n## Findings\n- F1: edge case\n`);
    write(f.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${head}\nVerdict: closed\n\n- verify-1 F1: closed — test passes\n`);
    f.passGate();

    const r = f.runScript('loop', 'record', f.t, '--json');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const data = JSON.parse(r.stdout);
    assert.equal(data.action, 'none');
    assert.equal(data.ok, true);
    assert.equal(data.delivery_rounds[0].repo_diff.net, 350);
    assert.deepEqual(data.signals, []);
    assert.equal(existsSync(f.ev('log.md')), false, 'loop.mjs must never write evidence/log.md');

    const rd = f.ready();
    assert.equal(rd.status, 0, rd.stdout + rd.stderr);
    assert.match(rd.stdout, /^\| loop \| ok \(1 round\(s\), 0 reconsider\(s\)\) \|$/m);
  } finally {
    f.done();
  }
});

test('loop: round 1 open -> reconsider -> carry on (with or without Round header) -> round 2 open_not_shrunk -> pause-for-person -> ack clears', () => {
  const f = makeFixture();
  try {
    const h1 = commitFile(f.api.path, 'src/index.js', 'export const a = 2;\n', 'fix 1');
    write(f.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: fix: 3\n\n## Findings\n- F1: one\n- F2: two\n- F3: three\n`);
    write(f.ev('confirm-1.md'), [
      'Confirms: verify-1',
      `Commit: api@${h1}`,
      'Verdict: open: 1',
      '',
      '- verify-1 F1: closed — fixed',
      '- verify-1 F2: closed — fixed',
      '- verify-1 F3: not closed — still failing',
      '',
    ].join('\n'));

    // Round 1 shrinks 3 -> 1 with small diff: triggers second_round_due -> reconsider.
    let r = f.runScript('loop', 'record', f.t, '--json');
    assert.equal(r.status, 1, r.stdout + r.stderr);
    let data = JSON.parse(r.stdout);
    assert.equal(data.action, 'reconsider');
    assert.deepEqual(data.signals, ['second_round_due']);

    // Writing reconsider-1.md WITHOUT Round header clears Round 1 immediately (no mtime race).
    write(f.ev('reconsider-1.md'), 'Ruling: carry on\n\nSeparate slip.\n');
    r = f.runScript('loop', 'check', f.t, '--json');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    data = JSON.parse(r.stdout);
    assert.equal(data.action, 'proceed');
    assert.equal(data.ruling, 'carry on');

    // Also verify WITH explicit Round: 1 header works identically.
    write(f.ev('reconsider-1.md'), 'Ruling: carry on\nRound: 1\n\nSeparate slip.\n');
    r = f.runScript('loop', f.t, '--json');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(JSON.parse(r.stdout).action, 'proceed');

    // Round 2: open count stays 1 (1 -> 1 => open_not_shrunk) with a different new finding ID -> pause-for-person.
    const h2 = commitFile(f.api.path, 'src/index.js', 'export const a = 3;\n', 'fix 2');
    write(f.ev('confirm-2.md'), [
      'Confirms: verify-1',
      `Commit: api@${h2}`,
      'Verdict: open: 1',
      '',
      '- verify-1 F3: closed — fixed',
      '',
      '## Findings',
      '- F1: regression introduced by fix',
      '',
    ].join('\n'));
    r = f.runScript('loop', 'record', f.t, '--json');
    assert.equal(r.status, 1);
    data = JSON.parse(r.stdout);
    assert.equal(data.action, 'pause-for-person');
    assert.ok(data.signals.includes('open_not_shrunk'));
    assert.equal(data.prior_rulings.length, 1);
    assert.equal(data.prior_rulings[0].ruling, 'carry on');

    // Person ack clears pause-for-person.
    r = f.runScript('loop', 'ack', f.t, '--note', 'Keep old retry semantics', '--json');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    data = JSON.parse(r.stdout);
    assert.equal(data.action, 'proceed');
    assert.equal(data.ok, true);
    assert.equal(data.acknowledgements.length, 1);
    assert.equal(data.acknowledgements[0].note, 'Keep old retry semantics');
  } finally {
    f.done();
  }
});

test('loop: repeated_again fires on explicit "not closed again" and implicit repeated scoped ID; file-scoped IDs never collide', () => {
  const f = makeFixture();
  try {
    const h1 = commitFile(f.api.path, 'src/index.js', 'export const a = 2;\n', 'r1');
    write(f.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: fix: 3\n\n## Findings\n- F1: a\n- F2: b\n- F3: c\n`);
    write(f.ev('confirm-1.md'), [
      'Confirms: verify-1',
      `Commit: api@${h1}`,
      'Verdict: open: 2',
      '',
      '- verify-1 F1: closed — ok',
      '- verify-1 F2: not closed — still bad',
      '',
      '## Findings',
      '- F1: new finding in confirm-1 (scoped confirm-1:F1, distinct from verify-1:F1)',
      '',
    ].join('\n'));

    let r = f.runScript('loop', 'record', f.t, '--json');
    assert.equal(r.status, 1);
    let data = JSON.parse(r.stdout);
    assert.deepEqual(data.delivery_rounds[0].open_ids.sort(), ['confirm-1:F1', 'verify-1:F2']);
    assert.equal(data.delivery_rounds[0].signals.includes('repeated_again'), false);

    write(f.ev('reconsider-1.md'), 'Ruling: carry on\nRound: 1\n');

    // Round 2 shrinks open count (2 -> 1), WITHOUT writing "again", but repeats verify-1:F2 implicitly!
    const h2 = commitFile(f.api.path, 'src/index.js', 'export const a = 3;\n', 'r2');
    write(f.ev('confirm-2.md'), [
      'Confirms: verify-1',
      `Commit: api@${h2}`,
      'Verdict: open: 1',
      '',
      '- confirm-1 F1: closed — ok',
      '- `verify-1:F2`: not closed — still broken',
      '',
    ].join('\n'));
    r = f.runScript('loop', 'record', f.t, '--json');
    assert.equal(r.status, 1);
    data = JSON.parse(r.stdout);
    assert.ok(data.signals.includes('repeated_again'), 'implicit repeated scoped ID must trigger repeated_again');
    assert.equal(data.action, 'pause-for-person');
  } finally {
    f.done();
  }

  // Also test explicit "not closed again" on round 2 even if ID wasn't in round 1.
  const f2 = makeFixture();
  try {
    const h1 = commitFile(f2.api.path, 'src/index.js', 'export const a = 2;\n', 'r1');
    write(f2.ev('confirm-1.md'), [
      'Confirms: verify-1',
      `Commit: api@${h1}`,
      'Verdict: open: 2',
      '',
      '- verify-1 F1: not closed — bad',
      '- verify-1 F2: not closed — bad',
      '- verify-1 F3: closed — ok',
      '',
    ].join('\n'));
    f2.runScript('loop', 'record', f2.t);
    write(f2.ev('reconsider-1.md'), 'Ruling: carry on\n');

    const h2 = commitFile(f2.api.path, 'src/index.js', 'export const a = 3;\n', 'r2');
    write(f2.ev('confirm-2.md'), [
      'Confirms: verify-1',
      `Commit: api@${h2}`,
      'Verdict: open: 1',
      '',
      '- triage-1 T2: not closed again — still open',
      '',
    ].join('\n'));
    const r = f2.runScript('loop', 'record', f2.t, '--json');
    assert.equal(r.status, 1);
    const data = JSON.parse(r.stdout);
    assert.ok(data.signals.includes('repeated_again'));
    assert.equal(data.action, 'pause-for-person');
  } finally {
    f2.done();
  }
});

test('loop: diff_bloat re-fires fresh reconsider at round 2, and a 3rd signal after 2 reconsiders pauses for person', () => {
  const f = makeFixture();
  try {
    // Round 1: 4 -> 3 open, small diff -> second_round_due -> reconsider-1 (carry on)
    const h1 = commitFile(f.api.path, 'src/index.js', 'export const a = 2;\n', 'r1');
    write(f.ev('confirm-1.md'), [
      'Confirms: verify-1',
      `Commit: api@${h1}`,
      'Verdict: open: 3',
      '',
      '- verify-1 F1: closed — ok',
      '- verify-1 F2: not closed — a',
      '- verify-1 F3: not closed — b',
      '- verify-1 F4: not closed — c',
      '',
    ].join('\n'));
    assert.equal(f.runScript('loop', 'record', f.t).status, 1);
    write(f.ev('reconsider-1.md'), 'Ruling: carry on\n');

    // Round 2: shrinks 3 -> 2 with new distinct IDs, no repeated_again, BUT +310 net lines -> diff_bloat -> fresh reconsider!
    const h2 = commitFile(f.api.path, 'src/bloat1.js', linesText(310, 'b1'), 'r2 bloat');
    write(f.ev('confirm-2.md'), [
      'Confirms: verify-1',
      `Commit: api@${h2}`,
      'Verdict: open: 2',
      '',
      '- verify-1 F2: closed — ok',
      '- verify-1 F3: closed — ok',
      '- verify-1 F4: closed — ok',
      '',
      '## Findings',
      '- F1: new issue 1',
      '- F2: new issue 2',
      '',
    ].join('\n'));
    let r = f.runScript('loop', 'record', f.t, '--json');
    assert.equal(r.status, 1);
    let data = JSON.parse(r.stdout);
    assert.deepEqual(data.signals, ['diff_bloat']);
    assert.equal(data.action, 'reconsider', 'diff_bloat after 1 carry on must re-fire reconsider at round 2');

    // Fresh reconsider-2.md clears round 2.
    write(f.ev('reconsider-2.md'), 'Ruling: carry on\n');
    r = f.runScript('loop', 'check', f.t, '--json');
    assert.equal(r.status, 0);
    assert.equal(JSON.parse(r.stdout).action, 'proceed');

    // Round 3: shrinks 2 -> 1, BUT +310 net lines again after 2 prior reconsiders -> pause-for-person (reconsider cap)!
    const h3 = commitFile(f.api.path, 'src/bloat2.js', linesText(310, 'b2'), 'r3 bloat');
    write(f.ev('confirm-3.md'), [
      'Confirms: verify-1',
      `Commit: api@${h3}`,
      'Verdict: open: 1',
      '',
      '- confirm-2 F1: closed — ok',
      '- confirm-2 F2: closed — ok',
      '',
      '## Findings',
      '- F1: yet another issue',
      '',
    ].join('\n'));
    r = f.runScript('loop', 'record', f.t, '--json');
    assert.equal(r.status, 1);
    data = JSON.parse(r.stdout);
    assert.equal(data.action, 'pause-for-person');
    assert.equal(data.prior_rulings.length, 2);
  } finally {
    f.done();
  }
});

test('loop: second-change stop pauses for person with prior change ruling listed', () => {
  const f = makeFixture();
  try {
    const h1 = commitFile(f.api.path, 'src/index.js', 'export const a = 2;\n', 'r1');
    write(f.ev('confirm-1.md'), [
      'Confirms: verify-1',
      `Commit: api@${h1}`,
      'Verdict: open: 3',
      '',
      '- verify-1 F1: closed — ok',
      '- verify-1 F2: not closed — x',
      '- verify-1 F3: not closed — y',
      '- verify-1 F4: not closed — z',
      '',
    ].join('\n'));
    assert.equal(f.runScript('loop', 'record', f.t).status, 1);
    write(f.ev('reconsider-1.md'), 'Ruling: change\n\nSwitch strategy.\n');

    // Round 2 shrinks 3 -> 2 (distinct IDs) but triggers diff_bloat after prior "change" ruling -> pause-for-person!
    const h2 = commitFile(f.api.path, 'src/rewrite.js', linesText(320, 'rw'), 'r2');
    write(f.ev('confirm-2.md'), [
      'Confirms: verify-1',
      `Commit: api@${h2}`,
      'Verdict: open: 2',
      '',
      '- verify-1 F2: closed — ok',
      '- verify-1 F3: closed — ok',
      '- verify-1 F4: closed — ok',
      '',
      '## Findings',
      '- F1: new 1',
      '- F2: new 2',
      '',
    ].join('\n'));
    const r = f.runScript('loop', 'record', f.t, '--json');
    assert.equal(r.status, 1);
    const data = JSON.parse(r.stdout);
    assert.equal(data.action, 'pause-for-person');
    assert.equal(data.prior_rulings[0].ruling, 'change');
    assert.match(data.reasons.join(' '), /change/);
  } finally {
    f.done();
  }
});

test('loop: custom threshold, workflow.yaml + profile override, binary files, --open mismatch, challenge skip/reject, multi-repo, and delivery 2 reset', () => {
  const f = makeFixture({ multiRepo: true });
  try {
    // Configure workflow.yaml with top-level threshold 100 and profile "strict" threshold 15.
    write(join(f.home, '.agents', 'workflow.yaml'), [
      'loop_diff_threshold: 100',
      'profiles:',
      '  strict:',
      '    loop_diff_threshold: 15',
      '',
    ].join('\n'));

    // Add a binary file + 20 lines across two repos (12 in api, 10 in web => net 22).
    write(join(f.api.path, 'assets/logo.bin'), Buffer.from([0, 1, 2, 0, 255, 10, 0]));
    const hApi = commitFile(f.api.path, 'src/extra.js', linesText(12, 'api'), 'api+bin');
    const hWeb = commitFile(f.web.path, 'src/extra.js', linesText(10, 'web'), 'web');

    // Pre-build challenge confirm must be ignored automatically and rejected by --confirm.
    write(f.ev('confirm-1.md'), `Confirms: challenge-1\nCommit: api@${hApi} web@${hWeb}\nVerdict: open: 2\n`);
    const badConfirm = f.runScript('loop', 'record', f.t, '--confirm', 'confirm-1.md');
    assert.equal(badConfirm.status, 2);
    assert.match(badConfirm.stderr, /challenge/);

    // Invalid SHA exits 2.
    write(f.ev('confirm-2.md'), [
      'Confirms: verify-1',
      `Commit: api@${hApi} web@${hWeb}`,
      'Verdict: open: 2',
      '',
      '- verify-1 F1: closed — ok',
      '- verify-1 F2: not closed — a',
      '- verify-1 F3: not closed — b',
      '',
    ].join('\n'));
    assert.equal(f.runScript('loop', 'record', f.t, '--head', 'api@deadbeef').status, 2);
    assert.equal(f.runScript('loop', 'record', f.t, '--diff-threshold', '-5').status, 2);

    // Caller --open under-reports (1 item vs Verdict open: 2) -> warns on stderr and keeps authoritative open_count = 2.
    // Profile "strict" (threshold 15) makes net 22 trigger diff_bloat!
    f.writeState('Profile: strict');
    let r = f.runScript('loop', 'record', f.t, '--open', 'verify-1:F2', '--json');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /warning/i);
    let data = JSON.parse(r.stdout);
    assert.equal(data.threshold, 15);
    assert.equal(data.delivery_rounds[0].open_count, 2, 'under-reporting --open must never lower authoritative open_count');
    assert.equal(data.delivery_rounds[0].repo_diff.net, 22);
    assert.equal(data.delivery_rounds[0].repo_diff.by_repo.api.net, 12);
    assert.equal(data.delivery_rounds[0].repo_diff.by_repo.web.net, 10);
    assert.ok(data.signals.includes('diff_bloat'));
    assert.ok(data.mismatches.length > 0);

    // CLI --diff-threshold overrides workflow.yaml profile.
    r = f.runScript('loop', 'check', f.t, '--diff-threshold', '50', '--json');
    data = JSON.parse(r.stdout);
    assert.equal(data.threshold, 50);
    assert.equal(data.signals.includes('diff_bloat'), false);

    // Finish delivery 1 cleanly with reconsider-1 (change) and confirm-3 (closed), then mark Delivered -> delivery 2 starts fresh!
    write(f.ev('reconsider-1.md'), 'Ruling: change\n');
    const hApi2 = commitFile(f.api.path, 'src/extra.js', linesText(13, 'api'), 'close d1');
    write(f.ev('confirm-3.md'), `Confirms: verify-1\nCommit: api@${hApi2} web@${hWeb}\nVerdict: closed\n\n- verify-1 F2: closed — ok\n- verify-1 F3: closed — ok\n`);
    assert.equal(f.runScript('loop', 'record', f.t).status, 0);

    // Post-delivery rejection starts delivery 2: prior delivery 1 "change" ruling must NOT cause pause-for-person on delivery 2 round 1.
    f.writeState('Profile: none\nDelivered: 2026-01-05T12:00:00Z main');
    const hApi3 = commitFile(f.api.path, 'src/extra.js', linesText(14, 'api'), 'd2 r1');
    write(f.ev('confirm-4.md'), [
      'Confirms: verify-2',
      `Commit: api@${hApi3} web@${hWeb}`,
      'Verdict: open: 1',
      '',
      '- verify-2 F1: closed — ok',
      '- verify-2 F2: not closed — needs tweak',
      '',
    ].join('\n'));
    r = f.runScript('loop', 'record', f.t, '--json');
    assert.equal(r.status, 1);
    data = JSON.parse(r.stdout);
    assert.equal(data.delivery, 2);
    assert.equal(data.delivery_rounds.length, 1);
    assert.equal(data.delivery_rounds[0].round, 1);
    assert.equal(data.action, 'reconsider', 'delivery 2 round 1 starts fresh and asks reconsider, not pause-for-person');
    assert.equal(data.prior_rulings.length, 0);
  } finally {
    f.done();
  }
});

test('ready: conditional loop row stays hidden on clean tickets and catches unanswered reconsider, pause-for-person, bypassed reconsider, and unrecorded confirms', () => {
  // 1. Non-loop ticket (no confirms): stays 9 rows, no loop row.
  const f1 = makeFixture();
  try {
    const h = commitFile(f1.api.path, 'src/index.js', 'export const a = 2;\n', 'fix');
    f1.passGate();
    write(f1.ev('verify-1.md'), `Commit: api@${h}\nVerdict: clean\n`);
    const r = f1.ready();
    assert.equal(r.status, 0, r.stdout);
    assert.doesNotMatch(r.stdout, /^\| loop \|/m);
    const tableRows = r.stdout.split('\n').filter((l) => /^\| (?!Row|---)/.test(l));
    assert.equal(tableRows.length, 9);
  } finally {
    f1.done();
  }

  // 2. Single clean confirm-1.md (no rounds.json): passes with no loop row.
  const f2 = makeFixture();
  try {
    const h = commitFile(f2.api.path, 'src/index.js', 'export const a = 2;\n', 'fix');
    f2.passGate();
    write(f2.ev('verify-1.md'), `Commit: api@${h}\nVerdict: fix: 1\n`);
    write(f2.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h}\nVerdict: closed\n`);
    const r = f2.ready();
    assert.equal(r.status, 0, r.stdout);
    assert.doesNotMatch(r.stdout, /^\| loop \|/m);
  } finally {
    f2.done();
  }

  // 3. Skipped reconsider: round 1 open: 2 -> round 2 closed with zero reconsider -> ready fails loop row (bypassed_reconsider).
  const f3 = makeFixture();
  try {
    const h1 = commitFile(f3.api.path, 'src/index.js', 'export const a = 2;\n', 'r1');
    write(f3.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: fix: 2\n`);
    write(f3.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: open: 2\n\n- verify-1 F1: not closed — a\n- verify-1 F2: not closed — b\n`);
    const h2 = commitFile(f3.api.path, 'src/index.js', 'export const a = 3;\n', 'r2');
    write(f3.ev('confirm-2.md'), `Confirms: verify-1\nCommit: api@${h2}\nVerdict: closed\n\n- verify-1 F1: closed — ok\n- verify-1 F2: closed — ok\n`);
    f3.passGate();
    const r = f3.ready();
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /^\| loop \| fail: a fix round ran after open findings without a reconsider \|$/m);
  } finally {
    f3.done();
  }

  // 4. Unanswered reconsider, unrecorded confirm when rounds.json exists, pause-for-person, and properly reconsidered + closed pass.
  const f4 = makeFixture();
  try {
    const h1 = commitFile(f4.api.path, 'src/index.js', 'export const a = 2;\n', 'r1');
    write(f4.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: fix: 2\n`);
    write(f4.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: open: 1\n\n- verify-1 F1: closed — ok\n- verify-1 F2: not closed — open\n`);
    f4.runScript('loop', 'record', f4.t);
    f4.passGate();

    // Unanswered reconsider fails ready.
    let r = f4.ready();
    assert.equal(r.status, 1);
    assert.match(r.stdout, /^\| loop \| fail: loop signal requires fresh reconsider/m);

    // Reconsider added, then confirm-2 closed written WITHOUT recording in rounds.json -> fails unrecorded confirm check.
    write(f4.ev('reconsider-1.md'), 'Ruling: carry on\n');
    const h2 = commitFile(f4.api.path, 'src/index.js', 'export const a = 3;\n', 'r2');
    write(f4.ev('confirm-2.md'), `Confirms: verify-1\nCommit: api@${h2}\nVerdict: closed\n\n- verify-1 F2: closed — ok\n`);
    f4.passGate();
    r = f4.ready();
    assert.equal(r.status, 1);
    assert.match(r.stdout, /^\| loop \| fail: unrecorded confirm file\(s\) missing from evidence\/rounds\.json: confirm-2\.md \|$/m);

    // Record confirm-2 -> ready passes!
    assert.equal(f4.runScript('loop', 'record', f4.t).status, 0);
    r = f4.ready();
    assert.equal(r.status, 0, r.stdout);
    assert.match(r.stdout, /^\| loop \| ok \(2 round\(s\), 1 reconsider\(s\)\) \|$/m);
  } finally {
    f4.done();
  }

  // 5. pause-for-person fails ready's loop row with pause message.
  const f5 = makeFixture();
  try {
    const h1 = commitFile(f5.api.path, 'src/index.js', 'export const a = 2;\n', 'r1');
    write(f5.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: fix: 2\n`);
    write(f5.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: open: 1\n\n- verify-1 F1: closed — ok\n- verify-1 F2: not closed — open\n`);
    f5.runScript('loop', 'record', f5.t);
    write(f5.ev('reconsider-1.md'), 'Ruling: carry on\n');
    const h2 = commitFile(f5.api.path, 'src/index.js', 'export const a = 3;\n', 'r2');
    write(f5.ev('confirm-2.md'), `Confirms: verify-1\nCommit: api@${h2}\nVerdict: open: 1\n\n- verify-1 F2: not closed again — still open\n`);
    f5.runScript('loop', 'record', f5.t);
    f5.passGate();
    const r = f5.ready();
    assert.equal(r.status, 1);
    assert.match(r.stdout, /^\| loop \| fail: loop paused for the person \(.*\) — ask the person and record their answer with loop <ticket> ack --note "\.\.\." \|$/m);
    assert.doesNotMatch(r.stdout, /or close findings/i);
  } finally {
    f5.done();
  }
});

test('tokens: validation, record, Claude/Codex/Pi JSONL parsing, partial availability, log.md inline tags, and record.mjs integration', () => {
  // isValidSessionId checks
  assert.equal(isValidSessionId('abc-1234_xy.9'), true);
  assert.equal(isValidSessionId('../etc/passwd'), false);
  assert.equal(isValidSessionId('a/b/c'), false);
  assert.equal(isValidSessionId('a\\b'), false);
  assert.equal(isValidSessionId('has space'), false);
  assert.equal(isValidSessionId('abc'), false);
  assert.equal(isValidSessionId(''), false);

  const f = makeFixture();
  try {
    // 1. No session IDs -> prints "not available", exit 0; record writes tokens: null.
    let r = f.runScript('tokens', f.t);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /tokens not available/i);
    assert.equal(tokensOf(f.t, { home: f.home }), null);

    const recFile = join(f.root, 'records.jsonl');
    r = f.runScript('record', f.t, '--records', recFile, '--print');
    assert.equal(r.status, 0, r.stderr);
    const firstRecord = JSON.parse(r.stdout.split('\n')[0]);
    assert.equal(firstRecord.tokens, null);
    assert.equal(firstRecord.loop_signals, null);

    // 2. Rejects path-traversal session IDs and missing STATE.md.
    assert.equal(f.runScript('tokens', 'record', f.t, '--role', 'build', '--tool', 'claude', '--session', '../etc/passwd').status, 2);
    assert.equal(f.runScript('tokens', 'record', f.t, '--role', 'build', '--tool', 'claude', '--session', 'a/b').status, 2);
    assert.equal(f.runScript('tokens', f.root).status, 2);

    // 3. Create realistic Claude, Codex (with one mismatched session_meta file), and Pi logs under isolated HOME.
    const claudeId = 'claude-sess-001';
    write(join(f.home, '.claude', 'projects', 'demo', `${claudeId}.jsonl`), [
      // Streaming duplicate message.id: should deduplicate and keep highest token counts!
      JSON.stringify({ message: { id: 'msg_1', usage: { input_tokens: 100, cache_read_input_tokens: 500, cache_creation_input_tokens: 50, output_tokens: 10 } }, costUSD: 0.01 }),
      JSON.stringify({ message: { id: 'msg_1', usage: { input_tokens: 100, cache_read_input_tokens: 500, cache_creation_input_tokens: 50, output_tokens: 40 } }, costUSD: 0.015 }),
      // Second distinct message
      JSON.stringify({ requestId: 'req_2', message: { usage: { input_tokens: 200, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, output_tokens: 60 } }, total_cost_usd: 0.025 }),
    ].join('\n') + '\n');

    const codexId = '0194abcd-1111-2222-3333-444455556666';
    // Mismatched session_meta file whose filename matches suffix — must be skipped!
    write(join(f.home, '.codex', 'sessions', '2026', '01', `rollout-wrong-${codexId}.jsonl`), [
      JSON.stringify({ type: 'session_meta', payload: { id: 'some-other-session' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 999999, cached_input_tokens: 0, output_tokens: 999999, total_tokens: 1999998 } } } }),
    ].join('\n') + '\n');
    // Real matching codex file
    write(join(f.home, '.codex', 'sessions', '2026', '01', `rollout-2026-01-05-${codexId}.jsonl`), [
      JSON.stringify({ type: 'session_meta', payload: { id: codexId } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 500, cached_input_tokens: 200, output_tokens: 50, total_tokens: 550 } } } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 700, output_tokens: 250, total_tokens: 1250 } } } }),
    ].join('\n') + '\n');

    // Pi session matched by session header id (even with unrelated filename)
    const piId = 'pi-sess-999';
    write(join(f.home, '.pi', 'agent', 'sessions', 'demo', '2026-01-05_custom-name.jsonl'), [
      JSON.stringify({ type: 'session', id: piId }),
      JSON.stringify({ type: 'message', message: { role: 'assistant', usage: { input: 300, cacheRead: 100, cacheWrite: 50, output: 80, cost: { total: 0.02 } } } }),
      JSON.stringify({ type: 'message', message: { role: 'user', usage: { input: 999, output: 999 } } }), // ignored non-assistant
    ].join('\n') + '\n');

    // Record Claude via CLI, Codex via dispatch-*.json, Pi via inline log.md (plus duplicate Claude in log.md + unsupported agy worker).
    assert.equal(f.runScript('tokens', 'record', f.t, '--role', 'build', '--tool', 'claude', '--session', claudeId, '--instance', '1', '--model', 'sonnet').status, 0);
    assert.equal(f.runScript('tokens', 'record', f.t, '--role', 'verify', '--tool', 'agy', '--session', 'agy-sess-1234').status, 0);
    write(f.ev('dispatch-verify-1.json'), JSON.stringify({ role: 'verify', instance: 1, tool: 'codex', model: 'gpt-5', session_id: codexId }));
    write(f.ev('log.md'), [
      `2026-01-05T09:00:00Z start build (session claude:${claudeId})`,
      `2026-01-05T09:10:00Z return build: done at abc1234 (session claude:${claudeId})`,
      `2026-01-05T09:15:00Z start read (session ${piId})`,
      `2026-01-05T09:20:00Z return read: pass`,
      '2026-01-05T09:25:00Z start deliver',
      '2026-01-05T09:30:00Z return deliver: delivered — main',
      '',
    ].join('\n'));

    // Verify ticket.mjs log parser is unaffected by inline (session ...) tags.
    const T = readTicket(f.t);
    assert.equal(T.log.length, 6);
    assert.deepEqual(T.log.map((e) => `${e.kind} ${e.role}`), ['start build', 'return build', 'start read', 'return read', 'start deliver', 'return deliver']);

    // Check tokens aggregation.
    r = f.runScript('tokens', f.t, '--json');
    assert.equal(r.status, 0, r.stderr);
    const tok = JSON.parse(r.stdout);
    assert.equal(tok.status, 'partial');
    assert.equal(tok.available_workers, 3);
    assert.equal(tok.unavailable_workers, 1);

    // Claude: uncached=300 (100+200), cached=650 (500+50+100), input=950, output=100 (40+60), total=1050, cost=0.04
    assert.equal(tok.by_tool.claude.input_tokens, 950);
    assert.equal(tok.by_tool.claude.cached_input_tokens, 650);
    assert.equal(tok.by_tool.claude.output_tokens, 100);
    assert.equal(tok.by_tool.claude.total_tokens, 1050);
    assert.equal(tok.by_tool.claude.cost_usd, 0.04);

    // Codex: input=1000, cached=700, uncached=300, output=250, total=1250, cost=null
    assert.equal(tok.by_tool.codex.input_tokens, 1000);
    assert.equal(tok.by_tool.codex.cached_input_tokens, 700);
    assert.equal(tok.by_tool.codex.output_tokens, 250);
    assert.equal(tok.by_tool.codex.total_tokens, 1250);
    assert.equal(tok.by_tool.codex.cost_usd, null);

    // Pi: uncached=300, cached=150 (100+50), input=450, output=80, total=530, cost=0.02
    assert.equal(tok.by_tool.pi.input_tokens, 450);
    assert.equal(tok.by_tool.pi.cached_input_tokens, 150);
    assert.equal(tok.by_tool.pi.output_tokens, 80);
    assert.equal(tok.by_tool.pi.total_tokens, 530);
    assert.equal(tok.by_tool.pi.cost_usd, 0.02);

    // Totals across Claude + Codex + Pi
    assert.equal(tok.input_tokens, 2400);
    assert.equal(tok.uncached_input_tokens, 900);
    assert.equal(tok.cached_input_tokens, 1500);
    assert.equal(tok.output_tokens, 430);
    assert.equal(tok.total_tokens, 2830);
    assert.equal(tok.cost_usd, 0.06);

    // Also add a loop round to verify record.mjs writes both loop_signals and tokens and preserves summary format.
    const h1 = commitFile(f.api.path, 'src/index.js', 'export const a = 2;\n', 'fix');
    write(f.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: open: 1\n\n- verify-1 F1: closed — ok\n- verify-1 F2: not closed — open\n`);
    f.runScript('loop', 'record', f.t);

    r = f.runScript('record', f.t, '--records', recFile);
    assert.equal(r.status, 0, r.stderr);
    const saved = JSON.parse(readFileSync(recFile, 'utf8').trim());
    assert.equal(saved.idle_minutes, 10, 'inline session tags must not break idle_minutes calculation (5+5 min gaps)');
    assert.equal(saved.minutes_to_delivery, 30);
    assert.equal(saved.loop_signals, 1);
    assert.equal(saved.tokens.status, 'partial');
    assert.equal(saved.tokens.total_tokens, 2830);
    assert.match(r.stdout, /^record: EX-1, standard: 30 min to delivery \(10 with no worker running\).*no earlier ticket of this lane to compare$/m);
    assert.match(r.stdout, /^record: tokens partial — 2830 total \(2400 in, 430 out; 3\/4 sessions\)$/m);
  } finally {
    f.done();
  }
});

test('tokens: untyped session_id found in multiple tool directories is marked ambiguous (never guessed)', () => {
  const f = makeFixture();
  try {
    const sharedId = 'ambig-sess-777';
    write(join(f.home, '.claude', 'projects', 'p', `${sharedId}.jsonl`), JSON.stringify({ message: { id: 'm1', usage: { input_tokens: 10, output_tokens: 5 } } }) + '\n');
    write(join(f.home, '.codex', 'sessions', `${sharedId}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id: sharedId } }) + '\n');
    write(f.ev('log.md'), `2026-01-05T09:00:00Z start build (session ${sharedId})\n`);

    const tok = tokensOf(f.t, { home: f.home });
    assert.equal(tok.status, 'not available');
    assert.equal(tok.unavailable_workers, 1);
    assert.equal(tok.workers[0].reason, 'ambiguous session_id across tools');
  } finally {
    f.done();
  }
});

test('loop & tokens: SKILL.md CLI ordering (<ticket> record, <ticket> ack, tokens <ticket> record)', () => {
  const f = makeFixture();
  try {
    const h1 = commitFile(f.api.path, 'src/index.js', 'export const a = 2;\n', 'r1');
    write(f.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: fix: 2\n\n## Findings\n- F1: one\n- F2: two\n`);
    write(f.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: open: 1\n\n- verify-1 F1: closed — ok\n- verify-1 F2: not closed — bad\n`);

    // SKILL.md form: loop <ticket> record
    let r = f.runScript('loop', f.t, 'record', '--json');
    assert.equal(r.status, 1, r.stdout + r.stderr);
    let data = JSON.parse(r.stdout);
    assert.equal(data.delivery_rounds.length, 1);
    assert.equal(data.action, 'reconsider');

    write(f.ev('reconsider-1.md'), 'Ruling: carry on\n');
    const h2 = commitFile(f.api.path, 'src/index.js', 'export const a = 3;\n', 'r2');
    write(f.ev('confirm-2.md'), `Confirms: verify-1\nCommit: api@${h2}\nVerdict: open: 1\n\n- verify-1 F2: not closed again — still bad\n`);

    r = f.runScript('loop', f.t, 'record', '--json');
    assert.equal(r.status, 1);
    assert.equal(JSON.parse(r.stdout).action, 'pause-for-person');

    // SKILL.md form: loop <ticket> ack --note "..."
    r = f.runScript('loop', f.t, 'ack', '--note', 'Keep current behavior', '--json');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    data = JSON.parse(r.stdout);
    assert.equal(data.action, 'proceed');
    assert.equal(data.ok, true);

    // SKILL.md form: tokens <ticket> record
    const sid = 'claude-order-001';
    write(join(f.home, '.claude', 'projects', 'demo', `${sid}.jsonl`), JSON.stringify({ message: { id: 'm1', usage: { input_tokens: 10, output_tokens: 5 } } }) + '\n');
    r = f.runScript('tokens', f.t, 'record', '--role', 'build', '--tool', 'claude', '--session', sid, '--json');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(JSON.parse(r.stdout).session_id, sid);

    r = f.runScript('tokens', f.t, '--json');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).total_tokens, 15);
  } finally {
    f.done();
  }
});

test('loop: multi-boundary parallel confirms group into one round (unrecorded, recorded together, and recorded sequentially)', () => {
  // 1. Unrecorded parallel confirms on same commit with distinct Confirms: targets synthesize as 1 round.
  const f1 = makeFixture();
  try {
    const h1 = commitFile(f1.api.path, 'src/index.js', 'export const a = 2;\n', 'fix 1');
    write(f1.ev('verify-1.md'), `Boundary: auth\nCommit: api@${h1}\nVerdict: fix: 2\n\n## Findings\n- F1: a\n- F2: b\n`);
    write(f1.ev('verify-2.md'), `Boundary: billing\nCommit: api@${h1}\nVerdict: fix: 1\n\n## Findings\n- F1: c\n`);
    write(f1.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: open: 1\n\n- verify-1 F1: closed — ok\n- verify-1 F2: not closed — bad\n`);
    write(f1.ev('confirm-2.md'), `Confirms: verify-2\nCommit: api@${h1}\nVerdict: closed\n\n- verify-2 F1: closed — ok\n`);

    let r = f1.runScript('loop', 'check', f1.t, '--json');
    assert.equal(r.status, 1, r.stdout + r.stderr);
    let data = JSON.parse(r.stdout);
    assert.equal(data.delivery_rounds.length, 1, 'parallel confirms on same commit must group into 1 round');
    assert.deepEqual(data.delivery_rounds[0].confirms, ['confirm-1.md', 'confirm-2.md']);
    assert.equal(data.delivery_rounds[0].entered_open_count, 3);
    assert.equal(data.delivery_rounds[0].open_count, 1);
    assert.equal(data.bypassed_reconsider, false);
    assert.equal(data.action, 'reconsider');

    // Recording with --confirm omitted records both parallel confirms into Round 1.
    r = f1.runScript('loop', 'record', f1.t, '--json');
    assert.equal(r.status, 1);
    data = JSON.parse(r.stdout);
    assert.equal(data.delivery_rounds.length, 1);
    assert.deepEqual(data.delivery_rounds[0].confirms, ['confirm-1.md', 'confirm-2.md']);
    assert.deepEqual(data.unrecorded_confirms, []);
    assert.equal(data.delivery_rounds[0].entered_open_count, 3);
    assert.equal(data.delivery_rounds[0].open_count, 1);
  } finally {
    f1.done();
  }

  // 2. Sequential recording of parallel boundary confirms merges into existing Round 1 instead of creating bogus Round 2.
  const f2 = makeFixture();
  try {
    const h1 = commitFile(f2.api.path, 'src/index.js', 'export const a = 2;\n', 'fix 1');
    write(f2.ev('verify-1.md'), `Boundary: auth\nCommit: api@${h1}\nVerdict: fix: 2\n`);
    write(f2.ev('verify-2.md'), `Boundary: billing\nCommit: api@${h1}\nVerdict: fix: 2\n`);
    write(f2.ev('confirm-1.md'), [
      'Confirms: verify-1',
      `Commit: api@${h1}`,
      'Verdict: open: 1',
      '',
      '- verify-1 F1: closed — ok',
      '- verify-1 F2: not closed — bad',
      '',
      '## Found on the way',
      '- FOW1: unrelated note',
      '',
    ].join('\n'));

    // First boundary confirm arrives and is recorded as Round 1.
    let r = f2.runScript('loop', 'record', f2.t, '--confirm', 'confirm-1.md', '--json');
    assert.equal(r.status, 1);
    let data = JSON.parse(r.stdout);
    assert.equal(data.delivery_rounds.length, 1);
    assert.equal(data.delivery_rounds[0].open_count, 1);

    // Second parallel boundary confirm arrives on identical commit with disjoint Confirms: target.
    write(f2.ev('confirm-2.md'), [
      'Confirms: verify-2',
      `Commit: api@${h1}`,
      'Verdict: open: 1',
      '',
      '- verify-2 F1: closed — ok',
      '- verify-2 F2: not closed again — still broken',
      '',
      '## Found on the way',
      '- FOW2: second note',
      '',
    ].join('\n'));

    // Even before recording confirm-2, analyzeLoop must NOT fabricate a bypassed Round 2.
    let pre = f2.runScript('loop', 'check', f2.t, '--json');
    let preData = JSON.parse(pre.stdout);
    assert.equal(preData.delivery_rounds.length, 1);
    assert.equal(preData.bypassed_reconsider, false);
    assert.deepEqual(preData.unrecorded_confirms, ['confirm-2.md']);

    // Recording confirm-2 merges into Round 1 and recomputes combined fields.
    r = f2.runScript('loop', 'record', f2.t, '--confirm', 'confirm-2.md', '--json');
    assert.equal(r.status, 1);
    data = JSON.parse(r.stdout);
    assert.equal(data.delivery_rounds.length, 1, 'sequential parallel confirm must merge into Round 1');
    assert.deepEqual(data.delivery_rounds[0].confirms, ['confirm-1.md', 'confirm-2.md']);
    assert.equal(data.delivery_rounds[0].entered_open_count, 4);
    assert.equal(data.delivery_rounds[0].open_count, 2);
    assert.deepEqual(data.delivery_rounds[0].open_ids.sort(), ['verify-1:F2', 'verify-2:F2']);
    assert.deepEqual(data.delivery_rounds[0].again_ids, ['verify-2:F2']);
    assert.deepEqual(data.delivery_rounds[0].found_ids.sort(), ['FOW1', 'FOW2']);
    assert.equal(data.bypassed_reconsider, false);

    // Overlapping Confirms: target on the same commit must NOT merge (stays a separate round).
    write(f2.ev('confirm-3.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: closed\n\n- verify-1 F2: closed — rechecked\n`);
    r = f2.runScript('loop', 'record', f2.t, '--confirm', 'confirm-3.md', '--json');
    data = JSON.parse(r.stdout);
    assert.equal(data.delivery_rounds.length, 2, 'overlapping Confirms: target must not merge into Round 1');
  } finally {
    f2.done();
  }
});

test('loop & ready: Delivery 1 unrecorded clean confirm and change reconsider never leak into Delivery 2', () => {
  // 1. Delivery 1 unrecorded clean confirm (landed into main) -> Delivery 2 open round fires open_not_shrunk and ready doesn't choke on confirm-1.md.
  const f1 = makeFixture();
  try {
    const h1 = commitFile(f1.api.path, 'src/index.js', 'export const a = 2;\n', 'd1 fix');
    write(f1.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: fix: 1\n\n## Findings\n- F1: d1 bug\n`);
    write(f1.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: closed\n\n- verify-1 F1: closed — ok\n`);
    // Delivery 1 lands into main (fast-forward) without rounds.json ever being created.
    git(f1.api.path, 'checkout', '-q', 'main');
    git(f1.api.path, 'merge', '-q', '--ff-only', 'fix/T-1');
    git(f1.api.path, 'checkout', '-q', 'fix/T-1');
    f1.writeState('Delivered: 2026-01-05T12:00:00Z main');

    // Delivery 2 commits new work with 2 open findings that did not shrink (2 -> 2).
    const h2 = commitFile(f1.api.path, 'src/index.js', 'export const a = 3;\n', 'd2 fix');
    write(f1.ev('verify-2.md'), `Commit: api@${h2}\nVerdict: fix: 2\n\n## Findings\n- F1: d2 bug 1\n- F2: d2 bug 2\n`);
    write(f1.ev('confirm-2.md'), [
      'Confirms: verify-2',
      `Commit: api@${h2}`,
      'Verdict: open: 2',
      '',
      '- verify-2 F1: not closed — still broken',
      '- verify-2 F2: not closed — still broken',
      '',
    ].join('\n'));

    // Before recording: confirm-1.md is scoped to Delivery 1, NOT Delivery 2.
    let r = f1.runScript('loop', 'check', f1.t, '--json');
    assert.equal(r.status, 1);
    let data = JSON.parse(r.stdout);
    assert.equal(data.delivery, 2);
    assert.equal(data.delivery_rounds.length, 1);
    assert.deepEqual(data.delivery_rounds[0].confirms, ['confirm-2.md']);
    assert.ok(data.signals.includes('open_not_shrunk'), 'open_not_shrunk must fire on Delivery 2 Round 1 (2 -> 2)');
    assert.deepEqual(data.unrecorded_confirms, ['confirm-2.md'], 'confirm-1.md from Delivery 1 must not appear in Delivery 2 unrecorded_confirms');

    // Record Delivery 2 Round 1, reconsider, close Delivery 2 -> ready passes without choking on confirm-1.md.
    r = f1.runScript('loop', 'record', f1.t, '--confirm', 'confirm-2.md', '--json');
    assert.equal(r.status, 1);
    data = JSON.parse(r.stdout);
    assert.deepEqual(data.unrecorded_confirms, []);

    write(f1.ev('reconsider-1.md'), 'Ruling: carry on\n');
    const h3 = commitFile(f1.api.path, 'src/index.js', 'export const a = 4;\n', 'd2 close');
    write(f1.ev('confirm-3.md'), `Confirms: verify-2\nCommit: api@${h3}\nVerdict: closed\n\n- verify-2 F1: closed — ok\n- verify-2 F2: closed — ok\n`);
    assert.equal(f1.runScript('loop', 'record', f1.t).status, 0);
    f1.passGate();

    const rd = f1.ready();
    assert.equal(rd.status, 0, rd.stdout + rd.stderr);
    assert.match(rd.stdout, /^\| loop \| ok \(2 round\(s\), 1 reconsider\(s\)\) \|$/m);
  } finally {
    f1.done();
  }

  // 2. Delivery 1 unrecorded "change" reconsider (even with Round: 1) must NOT leak into Delivery 2.
  const f2 = makeFixture();
  try {
    const h1 = commitFile(f2.api.path, 'src/index.js', 'export const a = 2;\n', 'd1 r1');
    write(f2.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: open: 1\n\n- verify-1 F1: not closed — bad\n`);
    write(f2.ev('reconsider-1.md'), 'Ruling: change\nRound: 1\n\nSwitch approach in Delivery 1.\n');
    const h1b = commitFile(f2.api.path, 'src/index.js', 'export const a = 3;\n', 'd1 r2');
    write(f2.ev('confirm-2.md'), `Confirms: verify-1\nCommit: api@${h1b}\nVerdict: closed\n\n- verify-1 F1: closed — ok\n`);

    git(f2.api.path, 'checkout', '-q', 'main');
    git(f2.api.path, 'merge', '-q', '--ff-only', 'fix/T-1');
    git(f2.api.path, 'checkout', '-q', 'fix/T-1');
    f2.writeState('Delivered: 2026-01-05T12:00:00Z main');

    const h2 = commitFile(f2.api.path, 'src/index.js', 'export const a = 4;\n', 'd2 r1');
    write(f2.ev('confirm-3.md'), `Confirms: verify-2\nCommit: api@${h2}\nVerdict: open: 1\n\n- verify-2 F1: closed — ok\n- verify-2 F2: not closed — needs work\n`);

    // Unrecorded check in Delivery 2: must ask reconsider (NOT proceed via stale Round: 1 and NOT pause-for-person).
    let r = f2.runScript('loop', 'check', f2.t, '--json');
    assert.equal(r.status, 1);
    let data = JSON.parse(r.stdout);
    assert.equal(data.delivery, 2);
    assert.equal(data.action, 'reconsider');
    assert.deepEqual(data.prior_rulings, []);
    assert.deepEqual(data.reconsiders, []);

    // Recording Delivery 2 Round 1 must NOT exempt Delivery 1's Round: 1 reconsider from reconsiders_before.
    r = f2.runScript('loop', 'record', f2.t, '--json');
    assert.equal(r.status, 1);
    data = JSON.parse(r.stdout);
    assert.equal(data.action, 'reconsider');
    assert.deepEqual(data.prior_rulings, []);
    assert.ok(data.recorded_round.reconsiders_before.includes('reconsider-1.md'), 'stale Round: 1 reconsider from Delivery 1 must stay in reconsiders_before');
  } finally {
    f2.done();
  }
});

test('loop: closed round followed by a new open round in same delivery uses entered_open_count (no false open_not_shrunk)', () => {
  const f = makeFixture();
  try {
    const h1 = commitFile(f.api.path, 'src/index.js', 'export const a = 2;\n', 'r1');
    write(f.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: closed\n\n- verify-1 F1: closed — ok\n`);
    assert.equal(f.runScript('loop', 'record', f.t).status, 0);

    // Later in the same delivery, a new open episode enters with 3 findings and shrinks to 1.
    const h2 = commitFile(f.api.path, 'src/index.js', 'export const a = 3;\n', 'r2');
    write(f.ev('confirm-2.md'), [
      'Confirms: verify-2',
      `Commit: api@${h2}`,
      'Verdict: open: 1',
      '',
      '- verify-2 F1: closed — ok',
      '- verify-2 F2: closed — ok',
      '- verify-2 F3: not closed — edge case',
      '',
    ].join('\n'));
    let r = f.runScript('loop', 'record', f.t, '--json');
    assert.equal(r.status, 1);
    let data = JSON.parse(r.stdout);
    assert.equal(data.signals.includes('open_not_shrunk'), false, 'shrinking 3 -> 1 after a closed round must not trigger open_not_shrunk');
    assert.deepEqual(data.signals, ['second_round_due']);
    assert.equal(data.action, 'reconsider');

    // Answering with reconsider clears it.
    write(f.ev('reconsider-1.md'), 'Ruling: carry on\n');
    r = f.runScript('loop', 'check', f.t, '--json');
    assert.equal(r.status, 0);
    assert.equal(JSON.parse(r.stdout).action, 'proceed');
  } finally {
    f.done();
  }
});

test('loop: parseConfirmFile handles ## Findings checked, bold markdown, colon delimiter, ## New findings, and None placeholders', () => {
  const f = makeFixture();
  try {
    write(f.ev('confirm-1.md'), [
      'Confirms: verify-1',
      'Commit: api@1234567',
      'Verdict: open: 3',
      '',
      '## Findings checked',
      '- **verify-1** **F1**: **closed** — passes now',
      '- **verify-1 F2**: **not closed**: still fails on empty input',
      '- `verify-1:F3`: `not closed again`: keeps failing',
      '- __verify-1:F4:__ __closed__ — verified',
      '',
      '## New findings',
      '- **F1**: new regression in retry path',
      '- None: no new findings',
      '- (none)',
      '- None',
      '',
      '## Found on the way',
      '- None: nothing found',
      '',
    ].join('\n'));

    const parsed = parseConfirmFile(f.ev('.'), 'confirm-1.md');
    assert.equal(parsed.checked_count, 4, 'all 4 earlier findings under ## Findings checked must be counted');
    assert.equal(parsed.entered_open_count, 4);
    assert.deepEqual(parsed.open_ids.sort(), ['confirm-1:F1', 'verify-1:F2', 'verify-1:F3']);
    assert.deepEqual(parsed.again_ids, ['verify-1:F3']);
    assert.deepEqual(parsed.found_ids, []);
    assert.equal(parsed.open_count, 3);

    // Closed confirm with ## Findings containing only None placeholder stays open_count === 0.
    write(f.ev('confirm-2.md'), [
      'Confirms: verify-1',
      'Commit: api@1234567',
      'Verdict: closed',
      '',
      '## Findings reviewed',
      '- verify-1 F2: closed — fixed',
      '- verify-1 F3: closed — fixed',
      '',
      '## Findings',
      '- None: no new findings',
      '',
    ].join('\n'));
    const parsed2 = parseConfirmFile(f.ev('.'), 'confirm-2.md');
    assert.equal(parsed2.checked_count, 2);
    assert.deepEqual(parsed2.open_ids, []);
    assert.equal(parsed2.open_count, 0);
  } finally {
    f.done();
  }
});

test('loop: ack exits 1 when still failing and defaults --round to latest bypassed round when latest is closed', () => {
  // 1. Round 1 bypassed + Round 2 open -> ack without --round acks Round 2 but Round 1 is still bypassed -> exits 1!
  const f1 = makeFixture();
  try {
    const h1 = commitFile(f1.api.path, 'src/index.js', 'export const a = 2;\n', 'r1');
    write(f1.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: open: 1\n\n- verify-1 F1: not closed — a\n`);
    assert.equal(f1.runScript('loop', 'record', f1.t).status, 1);

    // Skip reconsider and record Round 2 still open.
    const h2 = commitFile(f1.api.path, 'src/index.js', 'export const a = 3;\n', 'r2');
    write(f1.ev('confirm-2.md'), `Confirms: verify-1\nCommit: api@${h2}\nVerdict: open: 1\n\n- verify-1 F1: not closed again — still a\n`);
    assert.equal(f1.runScript('loop', 'record', f1.t).status, 1);

    let r = f1.runScript('loop', 'ack', f1.t, '--note', 'Ack round 2 only', '--json');
    assert.equal(r.status, 1, 'ack must exit 1 when after.ok is false (Round 1 still bypassed)');
    let data = JSON.parse(r.stdout);
    assert.equal(data.ok, false);
    assert.deepEqual(data.bypassed_rounds, [1]);

    // Explicitly acking Round 1 clears the bypass and exits 0.
    r = f1.runScript('loop', 'ack', f1.t, '--round', '1', '--note', 'Approved bypass of round 1', '--json');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(JSON.parse(r.stdout).ok, true);
  } finally {
    f1.done();
  }

  // 2. Round 1 bypassed + Round 2 closed -> ack without --round defaults to bypassed Round 1 and exits 0!
  const f2 = makeFixture();
  try {
    const h1 = commitFile(f2.api.path, 'src/index.js', 'export const a = 2;\n', 'r1');
    write(f2.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: open: 1\n\n- verify-1 F1: not closed — a\n`);
    f2.runScript('loop', 'record', f2.t);
    const h2 = commitFile(f2.api.path, 'src/index.js', 'export const a = 3;\n', 'r2');
    write(f2.ev('confirm-2.md'), `Confirms: verify-1\nCommit: api@${h2}\nVerdict: closed\n\n- verify-1 F1: closed — ok\n`);
    assert.equal(f2.runScript('loop', 'record', f2.t).status, 1);

    const r = f2.runScript('loop', 'ack', f2.t, '--note', 'Person accepted skipped reconsider', '--json');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const data = JSON.parse(r.stdout);
    assert.equal(data.ok, true);
    assert.deepEqual(data.bypassed_rounds, []);
    assert.equal(data.acknowledgements[0].round, 1);
  } finally {
    f2.done();
  }
});

test('loop: post-Round-2 un-numbered reconsider-1.md does NOT retroactively clear bypassed Round 1', () => {
  const f = makeFixture();
  try {
    const h1 = commitFile(f.api.path, 'src/index.js', 'export const a = 2;\n', 'r1');
    write(f.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: fix: 1\n`);
    write(f.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: open: 1\n\n- verify-1 F1: not closed — a\n`);
    assert.equal(f.runScript('loop', 'record', f.t).status, 1);

    // Skip reconsider and record Round 2 closed (reconsiders_before: []).
    const h2 = commitFile(f.api.path, 'src/index.js', 'export const a = 3;\n', 'r2');
    write(f.ev('confirm-2.md'), `Confirms: verify-1\nCommit: api@${h2}\nVerdict: closed\n\n- verify-1 F1: closed — ok\n`);
    assert.equal(f.runScript('loop', 'record', f.t).status, 1);

    // Write un-numbered reconsider-1.md AFTER Round 2 was recorded.
    write(f.ev('reconsider-1.md'), 'Ruling: carry on\n\nRetroactive attempt.\n');

    const r = f.runScript('loop', 'check', f.t, '--json');
    assert.equal(r.status, 1, 'retroactive un-numbered reconsider must not clear bypassed Round 1');
    const data = JSON.parse(r.stdout);
    assert.equal(data.ok, false);
    assert.equal(data.bypassed_reconsider, true);
    assert.deepEqual(data.bypassed_rounds, [1]);

    f.passGate();
    const rd = f.ready();
    assert.equal(rd.status, 1);
    assert.match(rd.stdout, /^\| loop \| fail: a fix round ran after open findings without a reconsider \|$/m);
  } finally {
    f.done();
  }
});

test('loop: --open normalizes space-separated "<file> <id>" and rejects subcommand-inappropriate flags with exit 2', () => {
  const f = makeFixture();
  try {
    const h1 = commitFile(f.api.path, 'src/index.js', 'export const a = 2;\n', 'r1');
    write(f.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: open: 1\n\n- verify-1 F2: not closed — bad\n`);

    // Space-separated "verify-1 F2" normalizes to "verify-1:F2" and deduplicates with "verify-1:F2" with zero warnings.
    const r = f.runScript('loop', 'record', f.t, '--open', 'verify-1 F2,verify-1:F2', '--json');
    assert.equal(r.status, 1);
    assert.equal(r.stderr, '', 'normalized --open matching parsed open_ids must produce no warnings');
    const data = JSON.parse(r.stdout);
    assert.deepEqual(data.mismatches, []);
    assert.deepEqual(data.delivery_rounds[0].open_ids, ['verify-1:F2']);

    // Subcommand-inappropriate flags must exit 2.
    assert.equal(f.runScript('loop', 'check', f.t, '--note', 'hi').status, 2);
    assert.equal(f.runScript('loop', 'check', f.t, '--confirm', 'confirm-1.md').status, 2);
    assert.equal(f.runScript('loop', 'check', f.t, '--base', h1).status, 2);
    assert.equal(f.runScript('loop', 'check', f.t, '--head', h1).status, 2);
    assert.equal(f.runScript('loop', 'check', f.t, '--open', 'F1').status, 2);
    assert.equal(f.runScript('loop', 'check', f.t, '--found', 'F1').status, 2);
    assert.equal(f.runScript('loop', 'check', f.t, '--round', '1').status, 2);
    assert.equal(f.runScript('loop', 'record', f.t, '--note', 'hi').status, 2);
    assert.equal(f.runScript('loop', 'ack', f.t, '--note', 'hi', '--confirm', 'confirm-1.md').status, 2);
    assert.equal(f.runScript('loop', 'ack', f.t, '--note', 'hi', '--base', h1).status, 2);
    assert.equal(f.runScript('loop', 'ack', f.t, '--note', 'hi', '--head', h1).status, 2);
    assert.equal(f.runScript('loop', 'ack', f.t, '--note', 'hi', '--open', 'F1').status, 2);
    assert.equal(f.runScript('loop', 'ack', f.t, '--note', 'hi', '--found', 'F1').status, 2);
    assert.equal(f.runScript('loop', 'ack', f.t, '--note', 'hi', '--diff-threshold', '100').status, 2);
  } finally {
    f.done();
  }
});

test('ready: suppresses stack row when loop row fails and shows it once loop holds', () => {
  const f = makeFixture();
  try {
    write(f.defPath, [
      '---',
      'project: demo',
      'checks_allow: [node -v]',
      'boundaries: {}',
      'stack_down: docker compose -p {id} down',
      'gate:',
      '  - api | always | node -v',
      '---',
      '',
    ].join('\n'));
    const h1 = commitFile(f.api.path, 'src/index.js', 'export const a = 2;\n', 'r1');
    write(f.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: fix: 1\n`);
    write(f.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: open: 1\n\n- verify-1 F1: not closed — bad\n`);
    const h2 = commitFile(f.api.path, 'src/index.js', 'export const a = 3;\n', 'r2');
    write(f.ev('confirm-2.md'), `Confirms: verify-1\nCommit: api@${h2}\nVerdict: closed\n\n- verify-1 F1: closed — ok\n`);
    f.passGate();

    // Bypassed reconsider makes loop row fail -> stack row MUST be suppressed.
    let rd = f.ready();
    assert.equal(rd.status, 1, rd.stdout);
    assert.match(rd.stdout, /^\| loop \| fail:/m);
    assert.doesNotMatch(rd.stdout, /^\| stack \|/m, 'stack row must not appear when loop row fails');

    // Ack the bypassed round -> all rows pass and stack row appears!
    assert.equal(f.runScript('loop', 'ack', f.t, '--note', 'ok').status, 0);
    rd = f.ready();
    assert.equal(rd.status, 0, rd.stdout);
    assert.match(rd.stdout, /^\| stack \| docker compose -p EX-1 down /m);
  } finally {
    f.done();
  }
});

test('loop & tokens: refuse non-ticket directory with exit 2 without creating any files', () => {
  const f = makeFixture();
  try {
    const nonTicket = join(f.root, 'not-a-ticket');
    mkdirSync(nonTicket, { recursive: true });

    assert.equal(f.runScript('loop', 'check', nonTicket).status, 2);
    assert.equal(f.runScript('loop', 'record', nonTicket).status, 2);
    assert.equal(f.runScript('loop', 'ack', nonTicket, '--note', 'test').status, 2);
    assert.equal(f.runScript('tokens', nonTicket).status, 2);
    assert.equal(f.runScript('tokens', 'record', nonTicket, '--role', 'build', '--tool', 'claude', '--session', 'sess-1234').status, 2);

    assert.equal(existsSync(join(nonTicket, 'evidence')), false, 'must not create evidence/ in non-ticket dir');
    assert.equal(existsSync(join(nonTicket, 'rounds.json')), false);
    assert.equal(existsSync(join(nonTicket, 'loop.json')), false);
    assert.equal(existsSync(join(nonTicket, 'sessions.jsonl')), false);
  } finally {
    f.done();
  }
});

test('tokens: Claude agent-<id>, type:result fallback/no-double-count, Codex cumulative total_cost_usd, malformed JSONL, Pi large body, and secret non-leakage', () => {
  const f = makeFixture();
  try {
    const secretCanary = 'SECRET_API_KEY_CANARY_98765';
    const promptCanary = 'PRIVATE_USER_PROMPT_DO_NOT_ECHO';

    // 1. Claude subagent file `agent-<id>.jsonl` WITH per-message usage AND trailing type:"result" summary + malformed line + secrets.
    const claudeAgentId = 'subagent-42';
    write(join(f.home, '.claude', 'projects', 'demo', `agent-${claudeAgentId}.jsonl`), [
      '{not valid json at all',
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'msg_a1',
          content: [{ type: 'text', text: `${promptCanary} ${secretCanary}` }],
          usage: { input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 25, output_tokens: 40 },
        },
        costUSD: 0.02,
      }),
      // Summary result line repeating totals — must NOT double-count!
      JSON.stringify({
        type: 'result',
        result: `${secretCanary}`,
        usage: { input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 25, output_tokens: 40 },
        total_cost_usd: 0.02,
      }),
    ].join('\n') + '\n');

    // 2. Claude session with ONLY type:"result" (no per-message usage) — must use result as fallback!
    const claudeResultOnlyId = 'claude-res-only-01';
    write(join(f.home, '.claude', 'sessions', `${claudeResultOnlyId}.jsonl`), [
      JSON.stringify({ type: 'user', message: { content: promptCanary } }),
      JSON.stringify({
        type: 'result',
        usage: { input_tokens: 80, cache_read_input_tokens: 20, cache_creation_input_tokens: 0, output_tokens: 30 },
        total_cost_usd: 0.015,
      }),
    ].join('\n') + '\n');

    // 3. Codex session with cumulative total_cost_usd (both top-level and payload.info) + malformed line + secret.
    const codexCumId = 'codex-cum-001';
    write(join(f.home, '.codex', 'sessions', '2026', '01', `rollout-${codexCumId}.jsonl`), [
      JSON.stringify({ type: 'session_meta', payload: { id: codexCumId, prompt: promptCanary } }),
      'corrupted json line {{{',
      JSON.stringify({ type: 'event_msg', total_cost_usd: 0.02, payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 200, cached_input_tokens: 50, output_tokens: 20, total_tokens: 220 } } } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_cost_usd: 0.05, total_token_usage: { input_tokens: 500, cached_input_tokens: 100, output_tokens: 60, total_tokens: 560 } } } }),
    ].join('\n') + '\n');

    // 4. Codex session with incremental per-turn cost_usd (should still sum).
    const codexIncId = 'codex-inc-002';
    write(join(f.home, '.codex', 'sessions', '2026', '01', `rollout-${codexIncId}.jsonl`), [
      JSON.stringify({ type: 'session_meta', payload: { id: codexIncId } }),
      JSON.stringify({ type: 'event_msg', cost_usd: 0.01, payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 } } } }),
      JSON.stringify({ type: 'event_msg', payload: { cost_usd: 0.02, type: 'token_count', info: { last_token_usage: { input_tokens: 150, cached_input_tokens: 50, output_tokens: 15 } } } }),
    ].join('\n') + '\n');

    // 5. Pi sessions including an unrelated multi-MB file (header-only 16 KiB scan) and malformed lines + secret.
    const piId = 'pi-fast-001';
    write(join(f.home, '.pi', 'agent', 'sessions', 'demo', 'huge-unrelated.jsonl'),
      JSON.stringify({ type: 'session', id: 'other-session-id' }) + '\n' + 'x'.repeat(2 * 1024 * 1024) + '\n'
    );
    write(join(f.home, '.pi', 'agent', 'sessions', 'demo', 'target.jsonl'), [
      JSON.stringify({ type: 'session', id: piId }),
      'bad-json-line',
      JSON.stringify({ type: 'message', message: { role: 'assistant', content: secretCanary, usage: { input: 60, cacheRead: 40, cacheWrite: 0, output: 20, cost: { total: 0.005 } } } }),
    ].join('\n') + '\n');

    // Also put a malformed line into evidence/sessions.jsonl alongside valid entries.
    write(f.ev('sessions.jsonl'), [
      '{malformed sessions line',
      JSON.stringify({ role: 'build', tool: 'claude', session_id: claudeAgentId }),
      JSON.stringify({ role: 'verify', tool: 'claude', session_id: claudeResultOnlyId }),
      JSON.stringify({ role: 'confirm', tool: 'codex', session_id: codexCumId }),
      JSON.stringify({ role: 'read', tool: 'codex', session_id: codexIncId }),
      JSON.stringify({ role: 'audit', tool: 'pi', session_id: piId }),
      '',
    ].join('\n'));

    const tok = tokensOf(f.t, { home: f.home });
    assert.equal(tok.status, 'ok');
    assert.equal(tok.available_workers, 5);
    assert.equal(tok.unavailable_workers, 0);

    const wAgent = tok.workers.find((w) => w.session_id === claudeAgentId);
    assert.equal(wAgent.input_tokens, 175, 'Claude type:result must not double-count per-message usage');
    assert.equal(wAgent.output_tokens, 40);
    assert.equal(wAgent.total_tokens, 215);
    assert.equal(wAgent.cost_usd, 0.02, 'Claude type:result must not double-count cost');

    const wResOnly = tok.workers.find((w) => w.session_id === claudeResultOnlyId);
    assert.equal(wResOnly.input_tokens, 100, 'Claude type:result must work as fallback when no per-message records exist');
    assert.equal(wResOnly.output_tokens, 30);
    assert.equal(wResOnly.cost_usd, 0.015);

    const wCodexCum = tok.workers.find((w) => w.session_id === codexCumId);
    assert.equal(wCodexCum.total_tokens, 560);
    assert.equal(wCodexCum.cost_usd, 0.05, 'Codex cumulative total_cost_usd must overwrite (0.05), never sum (0.07)');

    const wCodexInc = tok.workers.find((w) => w.session_id === codexIncId);
    assert.equal(wCodexInc.total_tokens, 275);
    assert.equal(wCodexInc.cost_usd, 0.03, 'Codex incremental per-turn cost_usd must sum (0.03)');

    const wPi = tok.workers.find((w) => w.session_id === piId);
    assert.equal(wPi.total_tokens, 120);
    assert.equal(wPi.cost_usd, 0.005);

    // Assert secret and prompt strings NEVER leak into JSON or text CLI output.
    const rJson = f.runScript('tokens', f.t, '--json');
    assert.equal(rJson.status, 0);
    const rText = f.runScript('tokens', f.t);
    assert.equal(rText.status, 0);
    for (const out of [rJson.stdout, rJson.stderr, rText.stdout, rText.stderr, JSON.stringify(tok)]) {
      assert.equal(out.includes(secretCanary), false, 'secret canary must never appear in tokens output');
      assert.equal(out.includes(promptCanary), false, 'prompt canary must never appear in tokens output');
    }
  } finally {
    f.done();
  }
});

test('loop & ready: writing an extra reconsider and advancing to Round 3 (closed or open) NEVER bypasses pause-for-person until acked', () => {
  // 1. Round 2 triggers pause-for-person (open_not_shrunk / repeated_again) -> extra reconsider-2.md -> Round 3 closed -> STILL fails until ack!
  const f1 = makeFixture();
  try {
    const h1 = commitFile(f1.api.path, 'src/index.js', 'export const a = 2;\n', 'r1');
    write(f1.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: fix: 2\n\n## Findings\n- F1: one\n- F2: two\n`);
    write(f1.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: open: 1\n\n- verify-1 F1: closed — ok\n- verify-1 F2: not closed — open\n`);
    assert.equal(f1.runScript('loop', 'record', f1.t).status, 1);

    write(f1.ev('reconsider-1.md'), 'Ruling: carry on\nRound: 1\n');
    const h2 = commitFile(f1.api.path, 'src/index.js', 'export const a = 3;\n', 'r2');
    write(f1.ev('confirm-2.md'), `Confirms: verify-1\nCommit: api@${h2}\nVerdict: open: 1\n\n- verify-1 F2: not closed again — still open\n`);
    let r = f1.runScript('loop', 'record', f1.t, '--json');
    assert.equal(r.status, 1);
    assert.equal(JSON.parse(r.stdout).action, 'pause-for-person');

    // Attempt to bypass pause-for-person by writing reconsider-2.md and closing findings in Round 3.
    write(f1.ev('reconsider-2.md'), 'Ruling: carry on\nRound: 2\n');
    const h3 = commitFile(f1.api.path, 'src/index.js', 'export const a = 4;\n', 'r3');
    write(f1.ev('confirm-3.md'), `Confirms: verify-1\nCommit: api@${h3}\nVerdict: closed\n\n- verify-1 F2: closed — fixed\n`);

    r = f1.runScript('loop', 'record', f1.t, '--json');
    assert.equal(r.status, 1, 'advancing past pause-for-person with reconsider-2.md must still fail loop');
    let data = JSON.parse(r.stdout);
    assert.equal(data.ok, false);
    assert.equal(data.bypassed_reconsider, true);
    assert.deepEqual(data.bypassed_rounds, [2]);
    assert.deepEqual(data.bypassed_pause_rounds, [2]);

    f1.passGate();
    let rd = f1.ready();
    assert.equal(rd.status, 1, 'ready must fail when pause-for-person was bypassed');
    assert.match(rd.stdout, /^\| loop \| fail:.*pause-for-person/m);

    // Ack Round 2 (defaulting to bypassed Round 2 since Round 3 is closed) -> clears loop and ready passes.
    r = f1.runScript('loop', 'ack', f1.t, '--note', 'Person reviewed and accepted Round 3 fix', '--json');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    data = JSON.parse(r.stdout);
    assert.equal(data.ok, true);
    assert.deepEqual(data.bypassed_rounds, []);
    assert.equal(data.acknowledgements[0].round, 2);

    rd = f1.ready();
    assert.equal(rd.status, 0, rd.stdout + rd.stderr);
  } finally {
    f1.done();
  }

  // 2. Round 2 triggers pause-for-person (prior change + diff_bloat) -> extra reconsider-2.md -> Round 3 open (shrunk, clean diff) -> STILL fails until Round 2 acked!
  const f2 = makeFixture();
  try {
    const h1 = commitFile(f2.api.path, 'src/index.js', 'export const a = 2;\n', 'r1');
    write(f2.ev('confirm-1.md'), [
      'Confirms: verify-1',
      `Commit: api@${h1}`,
      'Verdict: open: 3',
      '',
      '- verify-1 F1: closed — ok',
      '- verify-1 F2: not closed — a',
      '- verify-1 F3: not closed — b',
      '- verify-1 F4: not closed — c',
      '',
    ].join('\n'));
    assert.equal(f2.runScript('loop', 'record', f2.t).status, 1);

    write(f2.ev('reconsider-1.md'), 'Ruling: change\nRound: 1\n');
    const h2 = commitFile(f2.api.path, 'src/bloat.js', linesText(320, 'bl'), 'r2');
    write(f2.ev('confirm-2.md'), [
      'Confirms: verify-1',
      `Commit: api@${h2}`,
      'Verdict: open: 2',
      '',
      '- verify-1 F2: closed — ok',
      '- verify-1 F3: closed — ok',
      '- verify-1 F4: closed — ok',
      '',
      '## Findings',
      '- F1: new 1',
      '- F2: new 2',
      '',
    ].join('\n'));
    let r = f2.runScript('loop', 'record', f2.t, '--json');
    assert.equal(r.status, 1);
    assert.equal(JSON.parse(r.stdout).action, 'pause-for-person');

    // Write extra reconsider-2.md and advance to Round 3 (open: 1, shrunk 2 -> 1, small diff, new ID).
    write(f2.ev('reconsider-2.md'), 'Ruling: carry on\nRound: 2\n');
    const h3 = commitFile(f2.api.path, 'src/index.js', 'export const a = 3;\n', 'r3');
    write(f2.ev('confirm-3.md'), [
      'Confirms: verify-1',
      `Commit: api@${h3}`,
      'Verdict: open: 1',
      '',
      '- confirm-2 F1: closed — ok',
      '- confirm-2 F2: closed — ok',
      '',
      '## Findings',
      '- F1: minor slip',
      '',
    ].join('\n'));
    r = f2.runScript('loop', 'record', f2.t, '--json');
    assert.equal(r.status, 1);
    let data = JSON.parse(r.stdout);
    assert.equal(data.ok, false);
    assert.equal(data.bypassed_reconsider, true);
    assert.deepEqual(data.bypassed_rounds, [2]);
    assert.deepEqual(data.bypassed_pause_rounds, [2]);

    // Even acking Round 3 leaves Round 2 bypassed until Round 2 is explicitly acked.
    r = f2.runScript('loop', 'ack', f2.t, '--note', 'Ack round 3 only', '--json');
    assert.equal(r.status, 1);
    assert.deepEqual(JSON.parse(r.stdout).bypassed_rounds, [2]);

    r = f2.runScript('loop', 'ack', f2.t, '--round', '2', '--note', 'Ack round 2 pause', '--json');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(JSON.parse(r.stdout).ok, true);
  } finally {
    f2.done();
  }
});

test('loop: record rejects empty --confirm and already-recorded --confirm with exit 2 without corrupting rounds.json', () => {
  const f = makeFixture();
  try {
    const h1 = commitFile(f.api.path, 'src/index.js', 'export const a = 2;\n', 'r1');
    write(f.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: closed\n\n- verify-1 F1: closed — ok\n`);

    // Empty / whitespace-comma --confirm must exit 2 before creating rounds.json.
    let r = f.runScript('loop', 'record', f.t, '--confirm', '');
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--confirm requires at least one/);
    assert.equal(existsSync(f.ev('rounds.json')), false);

    r = f.runScript('loop', 'record', f.t, '--confirm', ' , ');
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--confirm requires at least one/);
    assert.equal(existsSync(f.ev('rounds.json')), false);

    // Record confirm-1.md cleanly.
    r = f.runScript('loop', 'record', f.t, '--confirm', 'confirm-1.md');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const beforeRoundsRaw = readFileSync(f.ev('rounds.json'), 'utf8');

    // Re-recording already-recorded confirm-1.md must exit 2 and leave rounds.json untouched.
    r = f.runScript('loop', 'record', f.t, '--confirm', 'confirm-1.md');
    assert.equal(r.status, 2);
    assert.match(r.stderr, /already recorded in rounds\.json.*confirm-1\.md/);
    assert.equal(readFileSync(f.ev('rounds.json'), 'utf8'), beforeRoundsRaw);
  } finally {
    f.done();
  }
});

test('loop: checking with loop <ticket> then writing un-numbered reconsider-1.md then running loop record does NOT trap reconsider-1.md in reconsiders_before', () => {
  const f = makeFixture();
  try {
    const h1 = commitFile(f.api.path, 'src/index.js', 'export const a = 2;\n', 'r1');
    write(f.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: fix: 2\n`);
    write(f.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: open: 1\n\n- verify-1 F1: closed — ok\n- verify-1 F2: not closed — still open\n`);

    // Step 1: check (without recording) says reconsider.
    let r = f.runScript('loop', f.t, '--json');
    assert.equal(r.status, 1);
    assert.equal(JSON.parse(r.stdout).action, 'reconsider');

    // Step 2: write un-numbered reconsider-1.md (no Round: header).
    write(f.ev('reconsider-1.md'), 'Ruling: carry on\n\nSmall slip.\n');

    // Step 3: now call loop record — must NOT trap reconsider-1.md in Round 1's reconsiders_before!
    r = f.runScript('loop', 'record', f.t, '--json');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    let data = JSON.parse(r.stdout);
    assert.equal(data.ok, true);
    assert.equal(data.action, 'proceed');
    assert.equal(data.ruling, 'carry on');
    assert.deepEqual(data.recorded_round.reconsiders_before, []);

    // Step 4: Round 2 closed records cleanly with reconsider-1.md in Round 2's reconsiders_before, and ready passes.
    const h2 = commitFile(f.api.path, 'src/index.js', 'export const a = 3;\n', 'r2');
    write(f.ev('confirm-2.md'), `Confirms: verify-1\nCommit: api@${h2}\nVerdict: closed\n\n- verify-1 F2: closed — fixed\n`);
    r = f.runScript('loop', 'record', f.t, '--json');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    data = JSON.parse(r.stdout);
    assert.equal(data.ok, true);
    assert.equal(data.bypassed_reconsider, false);
    assert.deepEqual(data.recorded_round.reconsiders_before, ['reconsider-1.md']);

    f.passGate();
    const rd = f.ready();
    assert.equal(rd.status, 0, rd.stdout + rd.stderr);
    assert.match(rd.stdout, /^\| loop \| ok \(2 round\(s\), 1 reconsider\(s\)\) \|$/m);
  } finally {
    f.done();
  }
});

test('loop & ready: Delivery 1 unrecorded confirms + change reconsider do NOT leak into Delivery 2 after squash merge (even if main advances) or staging deploy without merge', () => {
  // 1. Squash merge onto main + unrelated commit advancing main.
  const f1 = makeFixture();
  try {
    const h1 = commitFile(f1.api.path, 'src/index.js', 'export const a = 2;\n', 'd1 r1');
    write(f1.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: fix: 1\n`);
    write(f1.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: open: 1\n\n- verify-1 F1: not closed — open\n`);
    write(f1.ev('reconsider-1.md'), 'Ruling: change\n\nSwitch strategy in Delivery 1.\n');
    const h2 = commitFile(f1.api.path, 'src/index.js', 'export const a = 3;\n', 'd1 r2');
    write(f1.ev('confirm-2.md'), `Confirms: verify-1\nCommit: api@${h2}\nVerdict: closed\n\n- verify-1 F1: closed — ok\n`);
    f1.passGate();
    assert.equal(f1.ready().status, 0); // writes evidence/ready.json with tree(h2)

    // Squash-merge Delivery 1 into main (so h1 and h2 are NOT ancestors of main), then advance main with another commit.
    git(f1.api.path, 'checkout', '-q', 'main');
    git(f1.api.path, 'merge', '-q', '--squash', 'fix/T-1');
    git(f1.api.path, 'commit', '-q', '-m', 'squash d1');
    commitFile(f1.api.path, 'src/other.js', 'export const other = 1;\n', 'unrelated commit on main');
    git(f1.api.path, 'checkout', '-q', 'fix/T-1');
    git(f1.api.path, 'merge', '-q', 'main', '-m', 'sync main');
    f1.writeState('Delivered: 2026-01-05T12:00:00Z main');

    // Delivery 2 commits h3 with open finding.
    const h3 = commitFile(f1.api.path, 'src/index.js', 'export const a = 4;\n', 'd2 r1');
    write(f1.ev('verify-2.md'), `Commit: api@${h3}\nVerdict: fix: 2\n`);
    write(f1.ev('confirm-3.md'), `Confirms: verify-2\nCommit: api@${h3}\nVerdict: open: 1\n\n- verify-2 F1: closed — ok\n- verify-2 F2: not closed — needs tweak\n`);

    // Default loop check scopes Delivery 1 (confirm-1, confirm-2, reconsider-1) out of Delivery 2.
    let r = f1.runScript('loop', f1.t, '--json');
    assert.equal(r.status, 1);
    let data = JSON.parse(r.stdout);
    assert.equal(data.delivery, 2);
    assert.equal(data.delivery_rounds.length, 1);
    assert.deepEqual(data.delivery_rounds[0].confirms, ['confirm-3.md']);
    assert.deepEqual(data.unrecorded_confirms, ['confirm-3.md']);
    assert.equal(data.action, 'reconsider', 'Delivery 1 change ruling must NOT cause pause-for-person in Delivery 2');
    assert.deepEqual(data.prior_rulings, []);

    // Default loop record (no --confirm flag) records ONLY confirm-3.md as Delivery 2 Round 1.
    r = f1.runScript('loop', 'record', f1.t, '--json');
    assert.equal(r.status, 1);
    data = JSON.parse(r.stdout);
    assert.equal(data.delivery_rounds.length, 1);
    assert.deepEqual(data.delivery_rounds[0].confirms, ['confirm-3.md']);
    assert.deepEqual(data.unrecorded_confirms, []);
    assert.equal(data.action, 'reconsider');

    // Close Delivery 2 -> ready passes cleanly.
    write(f1.ev('reconsider-2.md'), 'Ruling: carry on\n');
    const h4 = commitFile(f1.api.path, 'src/index.js', 'export const a = 5;\n', 'd2 r2');
    write(f1.ev('confirm-4.md'), `Confirms: verify-2\nCommit: api@${h4}\nVerdict: closed\n\n- verify-2 F2: closed — ok\n`);
    assert.equal(f1.runScript('loop', 'record', f1.t).status, 0);
    f1.passGate();
    const rd = f1.ready();
    assert.equal(rd.status, 0, rd.stdout + rd.stderr);
    assert.match(rd.stdout, /^\| loop \| ok \(2 round\(s\), 1 reconsider\(s\)\) \|$/m);
  } finally {
    f1.done();
  }

  // 2. Staging deploy without merging into main (ready.json + Delivered: in STATE.md).
  const f2 = makeFixture();
  try {
    const h1 = commitFile(f2.api.path, 'src/index.js', 'export const a = 2;\n', 'd1 r1');
    write(f2.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: fix: 1\n`);
    write(f2.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: open: 1\n\n- verify-1 F1: not closed — open\n`);
    write(f2.ev('reconsider-1.md'), 'Ruling: change\nRound: 1\n\nSwitch approach on staging.\n');
    const h2 = commitFile(f2.api.path, 'src/index.js', 'export const a = 3;\n', 'd1 r2');
    write(f2.ev('confirm-2.md'), `Confirms: verify-1\nCommit: api@${h2}\nVerdict: closed\n\n- verify-1 F1: closed — ok\n`);
    f2.passGate();
    assert.equal(f2.ready().status, 0); // writes evidence/ready.json with tree(h2)

    // Delivered to staging WITHOUT merging fix/T-1 into main!
    f2.writeState('Delivered: 2026-01-05T12:00:00Z staging');

    // Delivery 2 commits h3 with confirm-3.md (open: 1).
    const h3 = commitFile(f2.api.path, 'src/index.js', 'export const a = 4;\n', 'd2 r1');
    write(f2.ev('verify-2.md'), `Commit: api@${h3}\nVerdict: fix: 2\n`);
    write(f2.ev('confirm-3.md'), `Confirms: verify-2\nCommit: api@${h3}\nVerdict: open: 1\n\n- verify-2 F1: closed — ok\n- verify-2 F2: not closed — open\n`);

    let r = f2.runScript('loop', f2.t, '--json');
    assert.equal(r.status, 1);
    let data = JSON.parse(r.stdout);
    assert.equal(data.delivery, 2);
    assert.equal(data.delivery_rounds.length, 1);
    assert.deepEqual(data.delivery_rounds[0].confirms, ['confirm-3.md']);
    assert.deepEqual(data.unrecorded_confirms, ['confirm-3.md']);
    assert.equal(data.action, 'reconsider');
    assert.deepEqual(data.prior_rulings, []);

    // Default loop record records ONLY confirm-3.md and puts Delivery 1 confirms into prior_confirms.
    r = f2.runScript('loop', 'record', f2.t, '--json');
    assert.equal(r.status, 1);
    data = JSON.parse(r.stdout);
    assert.equal(data.delivery_rounds.length, 1);
    assert.deepEqual(data.delivery_rounds[0].confirms, ['confirm-3.md']);
    assert.deepEqual(data.unrecorded_confirms, []);
    assert.ok(data.recorded_round.reconsiders_before.includes('reconsider-1.md'));

    write(f2.ev('reconsider-2.md'), 'Ruling: carry on\n');
    const h4 = commitFile(f2.api.path, 'src/index.js', 'export const a = 5;\n', 'd2 r2');
    write(f2.ev('confirm-4.md'), `Confirms: verify-2\nCommit: api@${h4}\nVerdict: closed\n\n- verify-2 F2: closed — ok\n`);
    assert.equal(f2.runScript('loop', 'record', f2.t).status, 0);
    f2.passGate();
    const rd = f2.ready();
    assert.equal(rd.status, 0, rd.stdout + rd.stderr);
    assert.match(rd.stdout, /^\| loop \| ok \(2 round\(s\), 1 reconsider\(s\)\) \|$/m);
  } finally {
    f2.done();
  }

  // 3. Squash merge without ready.json (condition c) and train delivery ready.json with heads (condition d).
  const f3 = makeFixture();
  try {
    const h1 = commitFile(f3.api.path, 'src/index.js', 'export const a = 2;\n', 'd1 r1');
    write(f3.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: open: 1\n\n- verify-1 F1: not closed — open\n`);
    write(f3.ev('reconsider-1.md'), 'Ruling: change\n');
    const h2 = commitFile(f3.api.path, 'src/index.js', 'export const a = 3;\n', 'd1 r2');
    write(f3.ev('confirm-2.md'), `Confirms: verify-1\nCommit: api@${h2}\nVerdict: closed\n\n- verify-1 F1: closed — ok\n`);

    // Squash merge into main WITHOUT evidence/ready.json.
    git(f3.api.path, 'checkout', '-q', 'main');
    git(f3.api.path, 'merge', '-q', '--squash', 'fix/T-1');
    git(f3.api.path, 'commit', '-q', '-m', 'squash d1 no ready.json');
    git(f3.api.path, 'checkout', '-q', 'fix/T-1');
    f3.writeState('Delivered: 2026-01-05T12:00:00Z main');

    const h3 = commitFile(f3.api.path, 'src/index.js', 'export const a = 4;\n', 'd2 r1');
    write(f3.ev('confirm-3.md'), `Confirms: verify-2\nCommit: api@${h3}\nVerdict: open: 1\n\n- verify-2 F1: not closed — open\n`);

    let r = f3.runScript('loop', f3.t, '--json');
    assert.equal(r.status, 1);
    let data = JSON.parse(r.stdout);
    assert.deepEqual(data.delivery_rounds[0].confirms, ['confirm-3.md']);
    assert.deepEqual(data.unrecorded_confirms, ['confirm-3.md']);
    assert.equal(data.action, 'reconsider');

    // Now test train delivery (ready.json heads[repo] with h2 as head, main unmerged and moved away).
    git(f3.api.path, 'checkout', '-q', 'main');
    commitFile(f3.api.path, 'src/unrelated.js', 'export const u = 1;\n', 'move main tree');
    git(f3.api.path, 'checkout', '-q', 'fix/T-1');
    write(f3.ev('ready.json'), JSON.stringify({ repos: { api: { tree: '0'.repeat(40), base: f3.api.base } }, train: true, heads: { api: h2 } }));

    r = f3.runScript('loop', f3.t, '--json');
    assert.equal(r.status, 1);
    data = JSON.parse(r.stdout);
    assert.deepEqual(data.delivery_rounds[0].confirms, ['confirm-3.md']);
    assert.deepEqual(data.unrecorded_confirms, ['confirm-3.md']);
    assert.equal(data.action, 'reconsider');
  } finally {
    f3.done();
  }
});

test('tokens: Claude per-message usage (no costUSD) falls back to trailing type:result total_cost_usd without doubling tokens', () => {
  const f = makeFixture();
  try {
    const sid = 'claude-res-cost-fb-01';
    write(join(f.home, '.claude', 'projects', 'demo', `${sid}.jsonl`), [
      JSON.stringify({
        type: 'assistant',
        message: { id: 'm1', usage: { input_tokens: 120, cache_read_input_tokens: 80, cache_creation_input_tokens: 20, output_tokens: 50 } },
      }),
      JSON.stringify({
        type: 'assistant',
        message: { id: 'm2', usage: { input_tokens: 80, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, output_tokens: 30 } },
      }),
      JSON.stringify({
        type: 'result',
        usage: { input_tokens: 200, cache_read_input_tokens: 180, cache_creation_input_tokens: 20, output_tokens: 80 },
        total_cost_usd: 0.0425,
      }),
    ].join('\n') + '\n');

    write(f.ev('sessions.jsonl'), JSON.stringify({ role: 'build', tool: 'claude', session_id: sid }) + '\n');
    const tok = tokensOf(f.t, { home: f.home });
    assert.equal(tok.status, 'ok');
    assert.equal(tok.uncached_input_tokens, 200, 'per-message uncached input must not be doubled by type:result');
    assert.equal(tok.cached_input_tokens, 200, 'per-message cached input must not be doubled by type:result');
    assert.equal(tok.input_tokens, 400);
    assert.equal(tok.output_tokens, 80);
    assert.equal(tok.total_tokens, 480);
    assert.equal(tok.cost_usd, 0.0425, 'cost_usd must fall back to type:result total_cost_usd when per-message costUSD is absent');
    assert.equal(tok.by_tool.claude.cost_usd, 0.0425);
  } finally {
    f.done();
  }
});

test('tokens & record: Pi session with assistant usage and NO cost field returns valid totals with cost_usd: null without throwing', () => {
  const f = makeFixture();
  try {
    const piId = 'pi-nocost-001';
    write(join(f.home, '.pi', 'agent', 'sessions', 'demo', 'nocost.jsonl'), [
      JSON.stringify({ type: 'session', id: piId }),
      JSON.stringify({ type: 'message', message: { role: 'assistant', usage: { input: 120, cacheRead: 80, cacheWrite: 20, output: 45 } } }),
      JSON.stringify({ type: 'message', message: { role: 'assistant', usage: { input: 30, cacheRead: 20, cacheWrite: 0, output: 15 } } }),
    ].join('\n') + '\n');

    write(f.ev('sessions.jsonl'), JSON.stringify({ role: 'build', tool: 'pi', session_id: piId }) + '\n');
    write(f.ev('log.md'), [
      `2026-01-05T09:00:00Z start build (pi:${piId})`,
      '2026-01-05T09:15:00Z end build',
      '',
    ].join('\n'));
    f.writeState('Delivered: 2026-01-05T09:20:00Z main');

    const tok = tokensOf(f.t, { home: f.home });
    assert.equal(tok.status, 'ok');
    assert.equal(tok.uncached_input_tokens, 150);
    assert.equal(tok.cached_input_tokens, 120);
    assert.equal(tok.input_tokens, 270);
    assert.equal(tok.output_tokens, 60);
    assert.equal(tok.total_tokens, 330);
    assert.equal(tok.cost_usd, null);
    assert.equal(tok.by_tool.pi.cost_usd, null);

    const tCli = f.runScript('tokens', f.t, '--json');
    assert.equal(tCli.status, 0, tCli.stdout + tCli.stderr);
    assert.equal(JSON.parse(tCli.stdout).cost_usd, null);

    const recFile = join(f.root, 'records.jsonl');
    const rec = f.runScript('record', f.t, '--records', recFile);
    assert.equal(rec.status, 0, rec.stdout + rec.stderr);
    const saved = JSON.parse(readFileSync(recFile, 'utf8').trim());
    assert.equal(saved.tokens.status, 'ok');
    assert.equal(saved.tokens.total_tokens, 330);
    assert.equal(saved.tokens.cost_usd, null);
  } finally {
    f.done();
  }
});

test('loop & ready: Delivery 2 loop record --confirm confirm-3.md does NOT bury unrecorded open confirm-2.md into prior_confirms', () => {
  const f = makeFixture();
  try {
    // Delivery 1 delivered cleanly on main (no rounds.json).
    const h1 = commitFile(f.api.path, 'src/index.js', 'export const a = 2;\n', 'd1');
    write(f.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: fix: 1\n`);
    write(f.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: closed\n\n- verify-1 F1: closed — ok\n`);
    git(f.api.path, 'checkout', '-q', 'main');
    git(f.api.path, 'merge', '-q', '--ff-only', 'fix/T-1');
    git(f.api.path, 'checkout', '-q', 'fix/T-1');
    f.writeState('Delivered: 2026-01-05T12:00:00Z main');

    // Delivery 2: confirm-2.md (open: 1) -> confirm-3.md (closed, no reconsider).
    const h2 = commitFile(f.api.path, 'src/index.js', 'export const a = 3;\n', 'd2 r1');
    write(f.ev('verify-2.md'), `Commit: api@${h2}\nVerdict: fix: 1\n`);
    write(f.ev('confirm-2.md'), `Confirms: verify-2\nCommit: api@${h2}\nVerdict: open: 1\n\n- verify-2 F1: not closed — still broken\n`);
    const h3 = commitFile(f.api.path, 'src/index.js', 'export const a = 4;\n', 'd2 r2');
    write(f.ev('confirm-3.md'), `Confirms: verify-2\nCommit: api@${h3}\nVerdict: closed\n\n- verify-2 F1: closed — fixed\n`);

    // Before recording, loop check detects bypassed_reconsider in Delivery 2.
    let chk = f.runScript('loop', f.t, '--json');
    assert.equal(chk.status, 1);
    let data = JSON.parse(chk.stdout);
    assert.equal(data.bypassed_reconsider, true);
    assert.deepEqual(data.unrecorded_confirms, ['confirm-2.md', 'confirm-3.md']);

    // Attempt loophole: record only confirm-3.md before earlier unrecorded confirm-2.md.
    const rec = f.runScript('loop', 'record', f.t, '--confirm', 'confirm-3.md', '--json');
    assert.equal(rec.status, 2, 'recording confirm-3.md before earlier unrecorded confirm-2.md must exit 2');
    assert.match(rec.stderr, /cannot record confirm-3\.md before earlier unrecorded confirm file\(s\): confirm-2\.md/);
    assert.equal(existsSync(f.ev('rounds.json')), false, 'refused out-of-order record must leave rounds.json unwritten');

    // Both loop check and ready must still fail on bypassed_reconsider.
    chk = f.runScript('loop', f.t, '--json');
    assert.equal(chk.status, 1);
    data = JSON.parse(chk.stdout);
    assert.equal(data.bypassed_reconsider, true);
    assert.deepEqual(data.unrecorded_confirms, ['confirm-2.md', 'confirm-3.md']);

    f.passGate();
    const rd = f.ready();
    assert.equal(rd.status, 1, 'ready must still fail on bypassed_reconsider');
    assert.match(rd.stdout, /^\| loop \| fail: a fix round ran after open findings without a reconsider \|$/m);
  } finally {
    f.done();
  }
});

test('loop & ready: Delivery 2 ready.json (delivery: 2) never misclassifies Delivery 2 confirms as earlier-delivery', () => {
  const f = makeFixture();
  try {
    // Delivery 1 delivered cleanly on main.
    const h1 = commitFile(f.api.path, 'src/index.js', 'export const a = 2;\n', 'd1');
    write(f.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: fix: 1\n`);
    write(f.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: closed\n\n- verify-1 F1: closed — ok\n`);
    git(f.api.path, 'checkout', '-q', 'main');
    git(f.api.path, 'merge', '-q', '--ff-only', 'fix/T-1');
    git(f.api.path, 'checkout', '-q', 'fix/T-1');
    f.writeState('Delivered: 2026-01-05T12:00:00Z main');

    // Delivery 2 (no rounds.json): confirm-2 (open: 1) -> reconsider-1 (change) -> confirm-3 (closed).
    const h2 = commitFile(f.api.path, 'src/index.js', 'export const a = 3;\n', 'd2 r1');
    write(f.ev('verify-2.md'), `Commit: api@${h2}\nVerdict: fix: 2\n`);
    write(f.ev('confirm-2.md'), `Confirms: verify-2\nCommit: api@${h2}\nVerdict: open: 1\n\n- verify-2 F1: closed — ok\n- verify-2 F2: not closed — bad\n`);
    write(f.ev('reconsider-1.md'), 'Ruling: change\n\nChange approach in Delivery 2.\n');
    const h3 = commitFile(f.api.path, 'src/index.js', 'export const a = 4;\n', 'd2 r2');
    write(f.ev('confirm-3.md'), `Confirms: verify-2\nCommit: api@${h3}\nVerdict: closed\n\n- verify-2 F2: closed — fixed\n`);

    f.passGate();
    let rd = f.ready();
    assert.equal(rd.status, 0, rd.stdout + rd.stderr);
    assert.match(rd.stdout, /^\| loop \| ok \(2 round\(s\), 1 reconsider\(s\)\) \|$/m);

    const rj = JSON.parse(readFileSync(f.ev('ready.json'), 'utf8'));
    assert.equal(rj.delivery, 2, 'ready.json must record delivery: T.deliveries.length + 1');

    // Re-running loop check and ready must keep Delivery 2's rounds visible (NOT hidden by ready.json).
    let chk = f.runScript('loop', f.t, '--json');
    assert.equal(chk.status, 0, chk.stdout + chk.stderr);
    let data = JSON.parse(chk.stdout);
    assert.equal(data.delivery, 2);
    assert.equal(data.delivery_rounds.length, 2);
    assert.deepEqual(data.delivery_rounds.map((r) => r.confirms), [['confirm-2.md'], ['confirm-3.md']]);

    rd = f.ready();
    assert.equal(rd.status, 0, rd.stdout + rd.stderr);
    assert.match(rd.stdout, /^\| loop \| ok \(2 round\(s\), 1 reconsider\(s\)\) \|$/m);

    // Subsequent Delivery 2 confirm-4 (open: 1 with diff_bloat) must still see Delivery 2's change ruling and fire pause-for-person!
    const h4 = commitFile(f.api.path, 'src/bloat.js', linesText(320, 'd2b'), 'd2 r3 bloat');
    write(f.ev('confirm-4.md'), `Confirms: verify-2\nCommit: api@${h4}\nVerdict: open: 1\n\n- verify-2 F3: not closed — regression\n`);

    chk = f.runScript('loop', f.t, '--json');
    assert.equal(chk.status, 1);
    data = JSON.parse(chk.stdout);
    assert.equal(data.action, 'pause-for-person', 'Delivery 2 change ruling must remain visible after ready.json and trigger pause-for-person');
    assert.ok(data.signals.includes('diff_bloat'));
    assert.ok(data.prior_rulings.some((p) => p.file === 'reconsider-1.md' && p.ruling === 'change'));

    f.passGate();
    rd = f.ready();
    assert.equal(rd.status, 1);
    assert.match(rd.stdout, /^\| loop \| fail: loop paused for the person.*prior change ruling/m);
  } finally {
    f.done();
  }
});

test('loop: record --confirm rejects non-confirm filenames like verify-1.md with exit 2 without writing rounds.json', () => {
  const f = makeFixture();
  try {
    const h1 = commitFile(f.api.path, 'src/index.js', 'export const a = 2;\n', 'r1');
    write(f.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: pass\n`);

    const r = f.runScript('loop', 'record', f.t, '--confirm', 'verify-1.md');
    assert.equal(r.status, 2);
    assert.match(r.stderr, /not a confirm-<n>\.md file/);
    assert.equal(existsSync(f.ev('rounds.json')), false, 'must not create rounds.json on invalid --confirm filename');
  } finally {
    f.done();
  }
});

test('ready & loop: Delivery 2 repeated ready runs preserve Delivery 1 snapshot in ready.json (staging deploy without merge or rounds.json)', () => {
  const f = makeFixture();
  try {
    // Delivery 1 (no rounds.json, staging deploy without merge): confirm-1 open -> reconsider-1 (change) -> confirm-2 closed -> ready #1.
    const h1 = commitFile(f.api.path, 'src/index.js', 'export const a = 2;\n', 'd1 r1');
    write(f.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: fix: 1\n`);
    write(f.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: open: 1\n\n- verify-1 F1: not closed — open\n`);
    write(f.ev('reconsider-1.md'), 'Ruling: change\nRound: 1\n\nSwitch strategy on staging.\n');
    const h2 = commitFile(f.api.path, 'src/index.js', 'export const a = 3;\n', 'd1 r2');
    write(f.ev('confirm-2.md'), `Confirms: verify-1\nCommit: api@${h2}\nVerdict: closed\n\n- verify-1 F1: closed — ok\n`);
    f.passGate();
    let rd = f.ready();
    assert.equal(rd.status, 0, rd.stdout + rd.stderr);
    assert.match(rd.stdout, /^\| loop \| ok \(2 round\(s\), 1 reconsider\(s\)\) \|$/m);

    // Delivered to staging WITHOUT merging fix/T-1 into main and WITHOUT rounds.json.
    f.writeState('Delivered: 2026-01-05T12:00:00Z staging');

    // Delivery 2 (no rounds.json): confirm-3 open -> reconsider-2 -> confirm-4 closed.
    const h3 = commitFile(f.api.path, 'src/index.js', 'export const a = 4;\n', 'd2 r1');
    write(f.ev('verify-2.md'), `Commit: api@${h3}\nVerdict: fix: 2\n`);
    write(f.ev('confirm-3.md'), `Confirms: verify-2\nCommit: api@${h3}\nVerdict: open: 1\n\n- verify-2 F1: closed — ok\n- verify-2 F2: not closed — open\n`);
    write(f.ev('reconsider-2.md'), 'Ruling: carry on\n\nSeparate slip.\n');
    const h4 = commitFile(f.api.path, 'src/index.js', 'export const a = 5;\n', 'd2 r2');
    write(f.ev('confirm-4.md'), `Confirms: verify-2\nCommit: api@${h4}\nVerdict: closed\n\n- verify-2 F2: closed — fixed\n`);
    f.passGate();

    // Delivery 2 ready #1 passes and preserves Delivery 1 snapshot inside ready.json.deliveries["1"].
    rd = f.ready();
    assert.equal(rd.status, 0, rd.stdout + rd.stderr);
    assert.match(rd.stdout, /^\| loop \| ok \(2 round\(s\), 1 reconsider\(s\)\) \|$/m);
    const rj1 = JSON.parse(readFileSync(f.ev('ready.json'), 'utf8'));
    assert.equal(rj1.delivery, 2);
    assert.ok(rj1.deliveries?.['1']?.repos?.api?.tree, 'ready.json must preserve Delivery 1 snapshot');
    assert.ok(rj1.deliveries?.['2']?.repos?.api?.tree, 'ready.json must record Delivery 2 snapshot');

    // Delivery 2 ready #2 on the exact same tree MUST still pass with 2 rounds and 1 reconsider!
    rd = f.ready();
    assert.equal(rd.status, 0, rd.stdout + rd.stderr);
    assert.match(rd.stdout, /^\| loop \| ok \(2 round\(s\), 1 reconsider\(s\)\) \|$/m);

    // Train failure in Delivery 2 preserves ONLY Delivery 1 snapshot (no train: true, no top-level repos).
    const trainDir = join(f.root, 'work', 'TRAIN-1');
    write(join(trainDir, 'STATE.md'), `Project: demo\nTicket: TRAIN-1\nTrain: ${f.t}\n`);
    f.writeState(`Delivered: 2026-01-05T12:00:00Z staging\nTarget: train ${trainDir}`);
    // Break verify so ready fails on the train ticket.
    const h5 = commitFile(f.api.path, 'src/index.js', 'export const a = 6;\n', 'unverified');
    assert.ok(h5);
    rd = f.ready();
    assert.equal(rd.status, 1);
    const rjFail = JSON.parse(readFileSync(f.ev('ready.json'), 'utf8'));
    assert.equal(Boolean(rjFail.train), false, 'failed train ready must clear train: true');
    assert.equal(rjFail.repos, undefined, 'failed train ready must not keep top-level repos');
    assert.ok(rjFail.deliveries?.['1']?.repos?.api?.tree, 'failed train ready must preserve Delivery 1 snapshot');
    assert.equal(rjFail.deliveries?.['2'], undefined, 'failed train ready must drop current Delivery 2 snapshot');
  } finally {
    f.done();
  }
});

test('loop: indented sub-bullets under Findings, New findings, Found on the way, and verify Findings do NOT inflate counts or cause false open_not_shrunk', () => {
  const f = makeFixture();
  try {
    const h1 = commitFile(f.api.path, 'src/index.js', 'export const a = 2;\n', 'r1');
    write(f.ev('verify-1.md'), [
      `Commit: api@${h1}`,
      'Verdict: fix: 2',
      '',
      '## Findings',
      '- F1: auth check missing',
      '  - Evidence: test failed on line 12',
      '  - Impact: unauthorized read',
      '  - File: src/index.js',
      '- F2: error message unclear',
      '  - Evidence: returned 500',
      '  - File: src/index.js',
      '',
    ].join('\n'));
    write(f.ev('confirm-1.md'), [
      'Confirms: verify-1',
      `Commit: api@${h1}`,
      'Verdict: open: 1',
      '',
      '## Findings',
      '- F1: subtle regression in parser',
      '  - Evidence: fails on empty payload',
      '  - Impact: crashes request handler',
      '  - File: src/index.js',
      '',
      '## New findings',
      '- None',
      '  - Note: checked all paths',
      '',
      '## Found on the way',
      '- FOW1: dead import in helper',
      '  - File: src/helper.js',
      '  - Impact: lint warning',
      '',
    ].join('\n'));

    const parsed = parseConfirmFile(f.ev('.'), 'confirm-1.md');
    assert.equal(parsed.entered_open_count, 2, 'verify-1 indented sub-bullets must not inflate entered_open_count');
    assert.deepEqual(parsed.open_ids, ['confirm-1:F1'], 'indented sub-bullets under ## Findings must not become separate open IDs');
    assert.equal(parsed.open_count, 1);
    assert.deepEqual(parsed.found_ids, ['FOW1'], 'indented sub-bullets under ## Found on the way must not inflate found_ids');

    // Shrinking 2 -> 1 must NOT trigger false open_not_shrunk!
    const r = f.runScript('loop', 'record', f.t, '--json');
    assert.equal(r.status, 1);
    const data = JSON.parse(r.stdout);
    assert.equal(data.delivery_rounds[0].entered_open_count, 2);
    assert.equal(data.delivery_rounds[0].open_count, 1);
    assert.equal(data.signals.includes('open_not_shrunk'), false, 'indented sub-bullets must not cause false open_not_shrunk');
    assert.deepEqual(data.signals, ['second_round_due']);
  } finally {
    f.done();
  }
});

test('ready & loop: ready fails on latest.open_count > 0 even when loop.action is proceed; out-of-order loop record --confirm exits 2', () => {
  // (a) ready fails loop row when latest.open_count > 0 even when loop.action === 'proceed'.
  const f1 = makeFixture();
  try {
    const h1 = commitFile(f1.api.path, 'src/index.js', 'export const a = 2;\n', 'r1');
    write(f1.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: fix: 1\n\n## Findings\n- F1: bug\n`);
    write(f1.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: closed\n\n- verify-1 F1: closed — ok\n`);
    // Parallel triage-1 confirm on same commit leaves 1 open finding, answered by reconsider-1 (Ruling: decide).
    write(f1.ev('confirm-2.md'), `Confirms: triage-1\nCommit: api@${h1}\nVerdict: open: 1\n\n- triage-1 T1: not closed — waiting on decision\n`);
    write(f1.ev('reconsider-1.md'), 'Ruling: decide\n\nProduct question needs decision.\n');

    let r = f1.runScript('loop', 'record', f1.t, '--json');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    let data = JSON.parse(r.stdout);
    assert.equal(data.action, 'proceed');
    assert.equal(data.ruling, 'decide');
    assert.equal(data.delivery_rounds.at(-1).open_count, 1);

    // verify row passes (confirm-1.md says closed), gate passes, yet ready MUST fail loop row because latest round has 1 open finding!
    f1.passGate();
    const rd = f1.ready();
    assert.equal(rd.status, 1, rd.stdout);
    assert.match(rd.stdout, /^\| verify \| ok /m);
    assert.match(rd.stdout, /^\| loop \| fail: latest confirming round still has 1 open finding\(s\) — close findings before delivery \|$/m);
  } finally {
    f1.done();
  }

  // (b) Out-of-order loop record --confirm confirm-2.md when confirm-1.md is unrecorded in same delivery exits 2 without writing rounds.json.
  const f2 = makeFixture();
  try {
    const h1 = commitFile(f2.api.path, 'src/index.js', 'export const a = 2;\n', 'r1');
    write(f2.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: fix: 1\n`);
    write(f2.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: open: 1\n\n- verify-1 F1: not closed — open\n`);
    const h2 = commitFile(f2.api.path, 'src/index.js', 'export const a = 3;\n', 'r2');
    write(f2.ev('confirm-2.md'), `Confirms: verify-1\nCommit: api@${h2}\nVerdict: closed\n\n- verify-1 F1: closed — fixed\n`);

    const r = f2.runScript('loop', 'record', f2.t, '--confirm', 'confirm-2.md');
    assert.equal(r.status, 2);
    assert.match(r.stderr, /cannot record confirm-2\.md before earlier unrecorded confirm file\(s\): confirm-1\.md/);
    assert.equal(existsSync(f2.ev('rounds.json')), false, 'must not create or corrupt rounds.json on out-of-order --confirm');
  } finally {
    f2.done();
  }
});

test('loop: pre-build design reconsider-1.md (Round: design, Round: 0, or Scope: design) does NOT answer Fix Round 1', () => {
  for (const header of ['Round: design', 'Round: 0', 'Scope: design']) {
    const f = makeFixture();
    try {
      const h1 = commitFile(f.api.path, 'src/index.js', 'export const a = 2;\n', 'r1');
      write(f.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: fix: 2\n`);
      write(f.ev('reconsider-1.md'), `Ruling: change\n${header}\n\nPre-build design choice changed.\n`);
      write(f.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: open: 1\n\n- verify-1 F1: closed — ok\n- verify-1 F2: not closed — open\n`);

      let r = f.runScript('loop', 'record', f.t, '--json');
      assert.equal(r.status, 1, `${header}: Fix Round 1 must still require fresh reconsider`);
      let data = JSON.parse(r.stdout);
      assert.equal(data.action, 'reconsider');
      assert.deepEqual(data.reconsiders, [], `${header}: design-only reconsider must be excluded from fix-round reconsiders`);
      assert.deepEqual(data.prior_rulings, [], `${header}: design-only reconsider must be excluded from prior_rulings`);
      assert.deepEqual(data.recorded_round.reconsiders_before, [], `${header}: design-only reconsider must be excluded from reconsiders_before`);

      // A real post-build reconsider-2.md answers Round 1, and closing in Round 2 counts only 1 fix-round reconsider.
      write(f.ev('reconsider-2.md'), 'Ruling: carry on\nRound: 1\n');
      const h2 = commitFile(f.api.path, 'src/index.js', 'export const a = 3;\n', 'r2');
      write(f.ev('confirm-2.md'), `Confirms: verify-1\nCommit: api@${h2}\nVerdict: closed\n\n- verify-1 F2: closed — fixed\n`);
      r = f.runScript('loop', 'record', f.t, '--json');
      assert.equal(r.status, 0, r.stdout + r.stderr);
      data = JSON.parse(r.stdout);
      assert.equal(data.reconsiders.length, 1);
      assert.equal(data.reconsiders[0].file, 'reconsider-2.md');
    } finally {
      f.done();
    }
  }
});

test('loop: parallel boundary confirms with prose annotations in Confirms: group into one round without bypassed_reconsider', () => {
  const f = makeFixture();
  try {
    const h1 = commitFile(f.api.path, 'src/index.js', 'export const a = 2;\n', 'r1');
    write(f.ev('verify-1.md'), `Boundary: auth\nCommit: api@${h1}\nVerdict: fix: 2\n`);
    write(f.ev('verify-2.md'), `Boundary: billing\nCommit: api@${h1}\nVerdict: fix: 1\n`);
    write(f.ev('confirm-1.md'), `Confirms: verify-1 (auth boundary)\nCommit: api@${h1}\nVerdict: open: 1\n\n- verify-1 F1: closed — ok\n- verify-1 F2: not closed — bad\n`);
    write(f.ev('confirm-2.md'), `Confirms: verify-2 (billing boundary)\nCommit: api@${h1}\nVerdict: closed\n\n- verify-2 F1: closed — ok\n`);

    const p1 = parseConfirmFile(f.ev('.'), 'confirm-1.md');
    const p2 = parseConfirmFile(f.ev('.'), 'confirm-2.md');
    assert.deepEqual(p1.confirms, ['verify-1']);
    assert.deepEqual(p2.confirms, ['verify-2']);

    let r = f.runScript('loop', 'check', f.t, '--json');
    assert.equal(r.status, 1, r.stdout + r.stderr);
    let data = JSON.parse(r.stdout);
    assert.equal(data.delivery_rounds.length, 1, 'annotated parallel confirms on same commit must group into 1 round');
    assert.deepEqual(data.delivery_rounds[0].confirms, ['confirm-1.md', 'confirm-2.md']);
    assert.equal(data.bypassed_reconsider, false);
    assert.equal(data.action, 'reconsider');

    r = f.runScript('loop', 'record', f.t, '--json');
    assert.equal(r.status, 1);
    data = JSON.parse(r.stdout);
    assert.equal(data.delivery_rounds.length, 1);
    assert.deepEqual(data.delivery_rounds[0].confirms, ['confirm-1.md', 'confirm-2.md']);
    assert.equal(data.bypassed_reconsider, false);
  } finally {
    f.done();
  }
});

test('loop: Delivery 3 after unrecorded Delivery 1 and recorded Delivery 2 isolates Delivery 1 in delivery 0 and never lets Delivery 1 Round: 1 reconsider claim Delivery 3', () => {
  // 1. Unrecorded Delivery 1 (confirm-1 open + reconsider-1 Round:1 Ruling:change + confirm-2 closed) -> recorded Delivery 2 (confirm-3 + reconsider-2 + confirm-4) -> Delivery 3 open confirm-5.
  const f1 = makeFixture();
  try {
    // Delivery 1 (unrecorded, no rounds.json).
    const h1 = commitFile(f1.api.path, 'src/index.js', 'export const a = 2;\n', 'd1 r1');
    write(f1.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: fix: 1\n`);
    write(f1.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: open: 1\n\n- verify-1 F1: not closed — d1 open\n`);
    write(f1.ev('reconsider-1.md'), 'Ruling: change\nRound: 1\n\nChange approach in Delivery 1.\n');
    const h2 = commitFile(f1.api.path, 'src/index.js', 'export const a = 3;\n', 'd1 r2');
    write(f1.ev('confirm-2.md'), `Confirms: verify-1\nCommit: api@${h2}\nVerdict: closed\n\n- verify-1 F1: closed — d1 fixed\n`);

    git(f1.api.path, 'checkout', '-q', 'main');
    git(f1.api.path, 'merge', '-q', '--ff-only', 'fix/T-1');
    git(f1.api.path, 'checkout', '-q', 'fix/T-1');
    f1.writeState('Delivered: 2026-01-05T12:00:00Z main');

    // Delivery 2 (recorded in rounds.json).
    const h3 = commitFile(f1.api.path, 'src/index.js', 'export const a = 4;\n', 'd2 r1');
    write(f1.ev('verify-2.md'), `Commit: api@${h3}\nVerdict: fix: 2\n`);
    write(f1.ev('confirm-3.md'), `Confirms: verify-2\nCommit: api@${h3}\nVerdict: open: 1\n\n- verify-2 F1: closed — ok\n- verify-2 F2: not closed — d2 open\n`);
    assert.equal(f1.runScript('loop', 'record', f1.t).status, 1);

    write(f1.ev('reconsider-2.md'), 'Ruling: carry on\nRound: 1\n\nDelivery 2 carry on.\n');
    const h4 = commitFile(f1.api.path, 'src/index.js', 'export const a = 5;\n', 'd2 r2');
    write(f1.ev('confirm-4.md'), `Confirms: verify-2\nCommit: api@${h4}\nVerdict: closed\n\n- verify-2 F2: closed — d2 fixed\n`);
    assert.equal(f1.runScript('loop', 'record', f1.t).status, 0);

    git(f1.api.path, 'checkout', '-q', 'main');
    git(f1.api.path, 'merge', '-q', '--ff-only', 'fix/T-1');
    git(f1.api.path, 'checkout', '-q', 'fix/T-1');
    f1.writeState('Delivered: 2026-01-05T12:00:00Z main\nDelivered: 2026-01-06T12:00:00Z main');

    // Delivery 3 (unrecorded): open confirm-5.
    const h5 = commitFile(f1.api.path, 'src/index.js', 'export const a = 6;\n', 'd3 r1');
    write(f1.ev('verify-3.md'), `Commit: api@${h5}\nVerdict: fix: 2\n`);
    write(f1.ev('confirm-5.md'), `Confirms: verify-3\nCommit: api@${h5}\nVerdict: open: 1\n\n- verify-3 F1: closed — ok\n- verify-3 F2: not closed — d3 open\n`);

    const r = f1.runScript('loop', 'check', f1.t, '--json');
    assert.equal(r.status, 1, 'Delivery 3 open confirm-5 must exit 1 and require reconsider');
    const data = JSON.parse(r.stdout);
    assert.equal(data.delivery, 3);
    assert.equal(data.action, 'reconsider', 'Delivery 1 Round: 1 change reconsider must NEVER claim Delivery 3 Round 1');
    assert.equal(data.ruling, null);
    assert.deepEqual(data.prior_rulings, []);
    assert.deepEqual(data.reconsiders, []);
    assert.equal(data.delivery_rounds.length, 1);
    assert.deepEqual(data.delivery_rounds[0].confirms, ['confirm-5.md']);

    // Delivery 2's rounds must NOT gain Delivery 1's confirms; Delivery 1's unrecorded confirms must be isolated in delivery 0.
    const d0Rounds = data.all_rounds.filter((x) => x.delivery === 0);
    const d2Rounds = data.all_rounds.filter((x) => x.delivery === 2);
    assert.deepEqual(d0Rounds.map((x) => x.confirms), [['confirm-1.md'], ['confirm-2.md']]);
    assert.deepEqual(d2Rounds.map((x) => x.confirms), [['confirm-3.md'], ['confirm-4.md']]);
  } finally {
    f1.done();
  }

  // 2. Cumulative reconsiders_before check: even if Delivery 1 had no unrecorded confirms on disk (only reconsider-1.md in Delivery 2's reconsiders_before), Delivery 3 Round 1 must NOT be claimed by reconsider-1.md.
  const f2 = makeFixture();
  try {
    write(f2.ev('reconsider-1.md'), 'Ruling: change\nRound: 1\n\nPre-Delivery-2 reconsider.\n');
    f2.writeState('Delivered: 2026-01-05T12:00:00Z main');

    const h2 = commitFile(f2.api.path, 'src/index.js', 'export const a = 2;\n', 'd2 r1');
    write(f2.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h2}\nVerdict: closed\n\n- verify-1 F1: closed — ok\n`);
    assert.equal(f2.runScript('loop', 'record', f2.t).status, 0);

    git(f2.api.path, 'checkout', '-q', 'main');
    git(f2.api.path, 'merge', '-q', '--ff-only', 'fix/T-1');
    git(f2.api.path, 'checkout', '-q', 'fix/T-1');
    f2.writeState('Delivered: 2026-01-05T12:00:00Z main\nDelivered: 2026-01-06T12:00:00Z main');

    const h3 = commitFile(f2.api.path, 'src/index.js', 'export const a = 3;\n', 'd3 r1');
    write(f2.ev('confirm-2.md'), `Confirms: verify-2\nCommit: api@${h3}\nVerdict: open: 1\n\n- verify-2 F1: not closed — open\n`);

    const r = f2.runScript('loop', 'check', f2.t, '--json');
    assert.equal(r.status, 1);
    const data = JSON.parse(r.stdout);
    assert.equal(data.delivery, 3);
    assert.equal(data.action, 'reconsider');
    assert.equal(data.ruling, null);
    assert.deepEqual(data.reconsiders, []);
  } finally {
    f2.done();
  }
});

test('loop: record --confirm confirm-1.md,confirm-2.md exits 2 without writing rounds.json when confirms are non-parallel', () => {
  // 1. Different commits.
  const f1 = makeFixture();
  try {
    const h1 = commitFile(f1.api.path, 'src/index.js', 'export const a = 2;\n', 'r1');
    const h2 = commitFile(f1.api.path, 'src/index.js', 'export const a = 3;\n', 'r2');
    write(f1.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: open: 1\n\n- verify-1 F1: not closed — open\n`);
    write(f1.ev('confirm-2.md'), `Confirms: verify-2\nCommit: api@${h2}\nVerdict: closed\n\n- verify-2 F1: closed — ok\n`);

    const r = f1.runScript('loop', 'record', f1.t, '--confirm', 'confirm-1.md,confirm-2.md');
    assert.equal(r.status, 2, 'non-parallel confirms on different commits must exit 2');
    assert.match(r.stderr, /cannot be grouped in parallel/);
    assert.equal(existsSync(f1.ev('rounds.json')), false, 'must not create rounds.json when multi-confirm grouping fails');
  } finally {
    f1.done();
  }

  // 2. Same commit, overlapping Confirms: targets.
  const f2 = makeFixture();
  try {
    const h1 = commitFile(f2.api.path, 'src/index.js', 'export const a = 2;\n', 'r1');
    write(f2.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: open: 1\n\n- verify-1 F1: not closed — open\n`);
    write(f2.ev('confirm-2.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: closed\n\n- verify-1 F1: closed — rechecked\n`);

    const r = f2.runScript('loop', 'record', f2.t, '--confirm', 'confirm-1.md,confirm-2.md');
    assert.equal(r.status, 2, 'non-parallel confirms with overlapping Confirms: targets must exit 2');
    assert.match(r.stderr, /cannot be grouped in parallel/);
    assert.equal(existsSync(f2.ev('rounds.json')), false, 'must not create rounds.json when Confirms: targets overlap');
  } finally {
    f2.done();
  }
});

test('loop: record --confirm confirm-3.md (on h2) exits 2 without modifying rounds.json when Round 1 still has an unrecorded parallel confirm (confirm-2.md on h1)', () => {
  const f = makeFixture();
  try {
    const h1 = commitFile(f.api.path, 'src/index.js', 'export const a = 2;\n', 'r1');
    write(f.ev('verify-1.md'), `Boundary: auth\nCommit: api@${h1}\nVerdict: fix: 1\n`);
    write(f.ev('verify-2.md'), `Boundary: billing\nCommit: api@${h1}\nVerdict: fix: 1\n`);
    write(f.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: closed\n\n- verify-1 F1: closed — ok\n`);
    write(f.ev('confirm-2.md'), `Confirms: verify-2\nCommit: api@${h1}\nVerdict: open: 1\n\n- verify-2 F1: not closed — open\n`);

    // Record only confirm-1.md for Round 1 (confirm-2.md remains unrecorded on h1).
    let r = f.runScript('loop', 'record', f.t, '--confirm', 'confirm-1.md');
    assert.equal(r.status, 1, 'open confirm-2.md folds into Round 1 during analysis and requires reconsider');
    const roundsBefore = readFileSync(f.ev('rounds.json'), 'utf8');

    // Create Round 2 confirm-3.md on h2 and attempt to record it before recording confirm-2.md.
    const h2 = commitFile(f.api.path, 'src/index.js', 'export const a = 3;\n', 'r2');
    write(f.ev('confirm-3.md'), `Confirms: verify-2\nCommit: api@${h2}\nVerdict: closed\n\n- verify-2 F1: closed — fixed\n`);

    r = f.runScript('loop', 'record', f.t, '--confirm', 'confirm-3.md');
    assert.equal(r.status, 2, 'starting Round 2 while Round 1 has an unrecorded parallel confirm must exit 2');
    assert.match(r.stderr, /cannot record confirm-3\.md before earlier unrecorded confirm file\(s\): confirm-2\.md/);
    assert.equal(readFileSync(f.ev('rounds.json'), 'utf8'), roundsBefore, 'rounds.json must remain untouched on exit 2');

    // Recording parallel confirm-2.md merges into Round 1 cleanly.
    r = f.runScript('loop', 'record', f.t, '--confirm', 'confirm-2.md', '--json');
    assert.equal(r.status, 1);
    const merged = JSON.parse(r.stdout);
    assert.deepEqual(merged.delivery_rounds[0].confirms, ['confirm-1.md', 'confirm-2.md']);
  } finally {
    f.done();
  }
});

test('tokens: tool "constructor" in sessions.jsonl and log.md populates by_tool.constructor cleanly without mutating Object.workers', () => {
  const f = makeFixture();
  try {
    write(f.ev('sessions.jsonl'), JSON.stringify({ role: 'build', tool: 'constructor', session_id: 'ctor-sess-001' }) + '\n');
    write(f.ev('log.md'), [
      '2026-01-05T09:00:00Z start verify (session constructor:ctor-sess-002)',
      '2026-01-05T09:05:00Z return verify',
      '',
    ].join('\n'));

    const tok = tokensOf(f.t, { home: f.home });
    assert.equal(Object.workers, undefined, 'Object.workers must NEVER be mutated');
    assert.equal(Object.prototype.workers, undefined, 'Object.prototype.workers must NEVER be mutated');
    assert.equal(Object.prototype.hasOwnProperty.call(tok.by_tool, 'constructor'), true, 'by_tool must have own property "constructor"');
    assert.deepEqual(tok.by_tool.constructor, {
      workers: 2,
      available_workers: 0,
      input_tokens: 0,
      cached_input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
      cost_usd: null,
    });

    const cli = f.runScript('tokens', f.t, '--json');
    assert.equal(cli.status, 0, cli.stdout + cli.stderr);
    const parsed = JSON.parse(cli.stdout);
    assert.equal(Object.prototype.hasOwnProperty.call(parsed.by_tool, 'constructor'), true);
    assert.equal(parsed.by_tool.constructor.workers, 2);
  } finally {
    f.done();
  }
});

test('ready & loop: reconsider change or take out superseded by fresh clean verify-2.md passes ready, while carry on still fails', () => {
  for (const ruling of ['change', 'take out']) {
    const f = makeFixture();
    try {
      write(join(f.api.path, 'src/extra.js'), 'export const extra = 1;\n');
      const h1 = commitFile(f.api.path, 'src/index.js', 'export const a = 2;\n', 'r1');
      write(f.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: fix: 2\n\n## Findings\n- F1: one\n- F2: two\n`);
      write(f.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: open: 1\n\n- verify-1 F1: closed — ok\n- verify-1 F2: not closed — needs redesign\n`);
      assert.equal(f.runScript('loop', 'record', f.t).status, 1);

      // Reconsider rules change / take out -> returns to revised/reverted code + fresh clean verify-2.md (no new confirm).
      write(f.ev('reconsider-1.md'), `Ruling: ${ruling}\nRound: 1\n\nReturn to earlier step and re-verify.\n`);
      if (ruling === 'take out') rmSync(join(f.api.path, 'src/extra.js'));
      const h2 = commitFile(f.api.path, 'src/index.js', ruling === 'take out' ? 'export const a = 2;\n' : 'export const a = 3;\n', `apply ${ruling}`);
      write(f.ev('verify-2.md'), `Commit: api@${h2}\nVerdict: clean\n`);

      const chk = f.runScript('loop', 'check', f.t, '--json');
      assert.equal(chk.status, 0, chk.stdout + chk.stderr);
      const data = JSON.parse(chk.stdout);
      assert.equal(data.action, 'proceed');
      assert.equal(data.ruling, ruling);
      assert.equal(data.superseded_by_verify, 'verify-2.md');

      f.passGate();
      const rd = f.ready();
      assert.equal(rd.status, 0, `${ruling}: ready must pass after fresh clean verify-2.md\n${rd.stdout}${rd.stderr}`);
      assert.match(rd.stdout, /^\| verify \| ok \(verify-2\.md says clean\) \|$/m);
      assert.match(rd.stdout, new RegExp(`^\\| loop \\| ok \\(1 round\\(s\\), 1 reconsider\\(s\\); ${ruling} superseded by verify-2\\.md\\) \\|$`, 'm'));
    } finally {
      f.done();
    }
  }

  // Carry on does NOT get superseded by verify-2.md — latest open finding must still fail ready.
  const fCarry = makeFixture();
  try {
    const h1 = commitFile(fCarry.api.path, 'src/index.js', 'export const a = 2;\n', 'r1');
    write(fCarry.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: fix: 2\n\n## Findings\n- F1: one\n- F2: two\n`);
    write(fCarry.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: open: 1\n\n- verify-1 F1: closed — ok\n- verify-1 F2: not closed — open\n`);
    assert.equal(fCarry.runScript('loop', 'record', fCarry.t).status, 1);

    write(fCarry.ev('reconsider-1.md'), 'Ruling: carry on\nRound: 1\n\nKeep approach and fix F2.\n');
    const h2 = commitFile(fCarry.api.path, 'src/index.js', 'export const a = 3;\n', 'fix without confirm');
    write(fCarry.ev('verify-2.md'), `Commit: api@${h2}\nVerdict: clean\n`);

    const chk = fCarry.runScript('loop', 'check', fCarry.t, '--json');
    assert.equal(chk.status, 0, chk.stdout + chk.stderr);
    const data = JSON.parse(chk.stdout);
    assert.equal(data.ruling, 'carry on');
    assert.equal(data.superseded_by_verify, null, 'carry on must not be marked superseded_by_verify');

    fCarry.passGate();
    const rd = fCarry.ready();
    assert.equal(rd.status, 1, 'carry on without closing confirm must still fail ready');
    assert.match(rd.stdout, /^\| loop \| fail: latest confirming round still has 1 open finding\(s\) — close findings before delivery \|$/m);
  } finally {
    fCarry.done();
  }
});

test('loop & ready: backfilling loop record when Round 1 and Round 2 reconsiders (explicit or un-numbered) are already on disk does NOT trap reconsider-2.md in Round 1', () => {
  for (const withRoundHeaders of [true, false]) {
    const f = makeFixture();
    try {
      const h1 = commitFile(f.api.path, 'src/index.js', 'export const a = 2;\n', 'r1');
      write(f.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: fix: 4\n\n## Findings\n- F1: a\n- F2: b\n- F3: c\n- F4: d\n`);
      write(f.ev('confirm-1.md'), [
        'Confirms: verify-1',
        `Commit: api@${h1}`,
        'Verdict: open: 3',
        '',
        '- verify-1 F1: closed — ok',
        '- verify-1 F2: not closed — a',
        '- verify-1 F3: not closed — b',
        '- verify-1 F4: not closed — c',
        '',
      ].join('\n'));
      write(f.ev('reconsider-1.md'), `Ruling: carry on\n${withRoundHeaders ? 'Round: 1\n' : ''}\nSeparate slips.\n`);

      // Round 2 shrinks 3 -> 2 with new distinct IDs, triggering diff_bloat -> answered by reconsider-2.md.
      const h2 = commitFile(f.api.path, 'src/bloat.js', linesText(310, 'bf'), 'r2 bloat');
      write(f.ev('confirm-2.md'), [
        'Confirms: verify-1',
        `Commit: api@${h2}`,
        'Verdict: open: 2',
        '',
        '- verify-1 F2: closed — ok',
        '- verify-1 F3: closed — ok',
        '- verify-1 F4: closed — ok',
        '',
        '## Findings',
        '- F1: new issue 1',
        '- F2: new issue 2',
        '',
      ].join('\n'));
      write(f.ev('reconsider-2.md'), `Ruling: carry on\n${withRoundHeaders ? 'Round: 2\n' : ''}\nScoped refactor justified.\n`);

      // Backfill Round 1 first: must NOT trap reconsider-2.md (or reconsider-1.md) in Round 1's reconsiders_before.
      let r = f.runScript('loop', 'record', f.t, '--json');
      assert.equal(r.status, 0, `withRoundHeaders=${withRoundHeaders}: backfill Round 1 failed\n${r.stdout}${r.stderr}`);
      let data = JSON.parse(r.stdout);
      assert.equal(data.recorded_round.round, 1);
      assert.deepEqual(data.recorded_round.reconsiders_before, [], `withRoundHeaders=${withRoundHeaders}: Round 1 must not trap reconsider-1 or reconsider-2`);

      // Backfill Round 2 next: reconsider-1.md is in reconsiders_before, reconsider-2.md answers Round 2!
      r = f.runScript('loop', 'record', f.t, '--json');
      assert.equal(r.status, 0, `withRoundHeaders=${withRoundHeaders}: backfill Round 2 failed\n${r.stdout}${r.stderr}`);
      data = JSON.parse(r.stdout);
      assert.equal(data.recorded_round.round, 2);
      assert.deepEqual(data.recorded_round.reconsiders_before, ['reconsider-1.md']);
      assert.equal(data.action, 'proceed');
      assert.equal(data.bypassed_reconsider, false);

      // Close in Round 3 -> ready passes cleanly!
      const h3 = commitFile(f.api.path, 'src/index.js', 'export const a = 3;\n', 'r3 close');
      write(f.ev('confirm-3.md'), `Confirms: verify-1\nCommit: api@${h3}\nVerdict: closed\n\n- confirm-2 F1: closed — fixed\n- confirm-2 F2: closed — fixed\n`);
      r = f.runScript('loop', 'record', f.t, '--json');
      assert.equal(r.status, 0, r.stdout + r.stderr);
      data = JSON.parse(r.stdout);
      assert.equal(data.ok, true);
      assert.equal(data.bypassed_reconsider, false);
      assert.deepEqual(data.recorded_round.reconsiders_before, ['reconsider-1.md', 'reconsider-2.md']);

      f.passGate();
      const rd = f.ready();
      assert.equal(rd.status, 0, rd.stdout + rd.stderr);
      assert.match(rd.stdout, /^\| loop \| ok \(3 round\(s\), 2 reconsider\(s\)\) \|$/m);
    } finally {
      f.done();
    }
  }
});

test('loop: multiple earlier deliveries (two unrecorded, or recorded Delivery 1 + unrecorded Delivery 2) partition into chronologically ordered episodes without leaking into Delivery 3', () => {
  // (a) Two unrecorded earlier deliveries followed by Delivery 3 open confirm-5.md.
  const f1 = makeFixture();
  try {
    // Delivery 1 (unrecorded): confirm-1 (open: 1) + reconsider-1 (Round: 1, carry on) + confirm-2 (closed).
    const h1 = commitFile(f1.api.path, 'src/index.js', 'export const a = 2;\n', 'd1 r1');
    write(f1.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: fix: 1\n`);
    write(f1.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: open: 1\n\n- verify-1 F1: not closed — d1 open\n`);
    write(f1.ev('reconsider-1.md'), 'Ruling: carry on\nRound: 1\n\nDelivery 1 carry on.\n');
    const h2 = commitFile(f1.api.path, 'src/index.js', 'export const a = 3;\n', 'd1 r2');
    write(f1.ev('confirm-2.md'), `Confirms: verify-1\nCommit: api@${h2}\nVerdict: closed\n\n- verify-1 F1: closed — d1 fixed\n`);

    git(f1.api.path, 'checkout', '-q', 'main');
    git(f1.api.path, 'merge', '-q', '--ff-only', 'fix/T-1');
    git(f1.api.path, 'checkout', '-q', 'fix/T-1');
    f1.writeState('Delivered: 2026-01-05T12:00:00Z main');

    // Delivery 2 (unrecorded): confirm-3 (open: 1) + reconsider-2 (Round: 1, change) + confirm-4 (closed).
    const h3 = commitFile(f1.api.path, 'src/index.js', 'export const a = 4;\n', 'd2 r1');
    write(f1.ev('verify-2.md'), `Commit: api@${h3}\nVerdict: fix: 1\n`);
    write(f1.ev('confirm-3.md'), `Confirms: verify-2\nCommit: api@${h3}\nVerdict: open: 1\n\n- verify-2 F1: not closed — d2 open\n`);
    write(f1.ev('reconsider-2.md'), 'Ruling: change\nRound: 1\n\nDelivery 2 change.\n');
    const h4 = commitFile(f1.api.path, 'src/index.js', 'export const a = 5;\n', 'd2 r2');
    write(f1.ev('confirm-4.md'), `Confirms: verify-2\nCommit: api@${h4}\nVerdict: closed\n\n- verify-2 F1: closed — d2 fixed\n`);

    git(f1.api.path, 'checkout', '-q', 'main');
    git(f1.api.path, 'merge', '-q', '--ff-only', 'fix/T-1');
    git(f1.api.path, 'checkout', '-q', 'fix/T-1');
    f1.writeState('Delivered: 2026-01-05T12:00:00Z main\nDelivered: 2026-01-06T12:00:00Z main');

    // Delivery 3: confirm-5 (open: 1) -> must cleanly trigger action: 'reconsider' (exit 1, NOT proceed/change).
    const h5 = commitFile(f1.api.path, 'src/index.js', 'export const a = 6;\n', 'd3 r1');
    write(f1.ev('verify-3.md'), `Commit: api@${h5}\nVerdict: fix: 2\n`);
    write(f1.ev('confirm-5.md'), `Confirms: verify-3\nCommit: api@${h5}\nVerdict: open: 1\n\n- verify-3 F1: closed — ok\n- verify-3 F2: not closed — d3 open\n`);

    let r = f1.runScript('loop', 'check', f1.t, '--json');
    assert.equal(r.status, 1, 'Delivery 3 open confirm-5 must exit 1 and require reconsider');
    let data = JSON.parse(r.stdout);
    assert.equal(data.delivery, 3);
    assert.equal(data.action, 'reconsider');
    assert.equal(data.ruling, null);
    assert.deepEqual(data.reconsiders, []);
    assert.deepEqual(data.prior_rulings, []);
    assert.deepEqual(data.delivery_rounds.map((x) => x.confirms), [['confirm-5.md']]);

    // Earlier unrecorded deliveries must be split into two distinct episodes ordered chronologically before Delivery 3.
    const earlierDeliveries = [...new Set(data.all_rounds.filter((x) => x.delivery !== 3).map((x) => x.delivery))];
    assert.equal(earlierDeliveries.length, 2, 'two unrecorded earlier deliveries must partition into 2 separate episodes');
    assert.deepEqual(
      data.all_rounds.map((x) => x.confirms),
      [['confirm-1.md'], ['confirm-2.md'], ['confirm-3.md'], ['confirm-4.md'], ['confirm-5.md']]
    );

    // Recording Delivery 3 Round 1 must preserve both earlier reconsiders in reconsiders_before and still require reconsider.
    r = f1.runScript('loop', 'record', f1.t, '--json');
    assert.equal(r.status, 1);
    data = JSON.parse(r.stdout);
    assert.equal(data.action, 'reconsider');
    assert.deepEqual(data.recorded_round.reconsiders_before, ['reconsider-1.md', 'reconsider-2.md']);
  } finally {
    f1.done();
  }

  // (b) Recorded Delivery 1 + unrecorded Delivery 2 + Delivery 3 open confirm-5.md.
  const f2 = makeFixture();
  try {
    // Delivery 1 (RECORDED): confirm-1 (open: 1) + reconsider-1 (carry on) + confirm-2 (closed).
    const h1 = commitFile(f2.api.path, 'src/index.js', 'export const a = 2;\n', 'd1 r1');
    write(f2.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: fix: 1\n`);
    write(f2.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: open: 1\n\n- verify-1 F1: not closed — d1 open\n`);
    assert.equal(f2.runScript('loop', 'record', f2.t).status, 1);

    write(f2.ev('reconsider-1.md'), 'Ruling: carry on\n\nDelivery 1 carry on.\n');
    const h2 = commitFile(f2.api.path, 'src/index.js', 'export const a = 3;\n', 'd1 r2');
    write(f2.ev('confirm-2.md'), `Confirms: verify-1\nCommit: api@${h2}\nVerdict: closed\n\n- verify-1 F1: closed — d1 fixed\n`);
    assert.equal(f2.runScript('loop', 'record', f2.t).status, 0);

    git(f2.api.path, 'checkout', '-q', 'main');
    git(f2.api.path, 'merge', '-q', '--ff-only', 'fix/T-1');
    git(f2.api.path, 'checkout', '-q', 'fix/T-1');
    f2.writeState('Delivered: 2026-01-05T12:00:00Z main');

    // Delivery 2 (UNRECORDED): confirm-3 (open: 1) + reconsider-2 (change) + confirm-4 (closed).
    const h3 = commitFile(f2.api.path, 'src/index.js', 'export const a = 4;\n', 'd2 r1');
    write(f2.ev('verify-2.md'), `Commit: api@${h3}\nVerdict: fix: 1\n`);
    write(f2.ev('confirm-3.md'), `Confirms: verify-2\nCommit: api@${h3}\nVerdict: open: 1\n\n- verify-2 F1: not closed — d2 open\n`);
    write(f2.ev('reconsider-2.md'), 'Ruling: change\nRound: 1\n\nDelivery 2 change.\n');
    const h4 = commitFile(f2.api.path, 'src/index.js', 'export const a = 5;\n', 'd2 r2');
    write(f2.ev('confirm-4.md'), `Confirms: verify-2\nCommit: api@${h4}\nVerdict: closed\n\n- verify-2 F1: closed — d2 fixed\n`);

    git(f2.api.path, 'checkout', '-q', 'main');
    git(f2.api.path, 'merge', '-q', '--ff-only', 'fix/T-1');
    git(f2.api.path, 'checkout', '-q', 'fix/T-1');
    f2.writeState('Delivered: 2026-01-05T12:00:00Z main\nDelivered: 2026-01-06T12:00:00Z main');

    // Delivery 3: confirm-5 (open: 1) -> Delivery 1 keeps reconsider-1, Delivery 2 keeps reconsider-2, Delivery 3 requires reconsider!
    const h5 = commitFile(f2.api.path, 'src/index.js', 'export const a = 6;\n', 'd3 r1');
    write(f2.ev('verify-3.md'), `Commit: api@${h5}\nVerdict: fix: 2\n`);
    write(f2.ev('confirm-5.md'), `Confirms: verify-3\nCommit: api@${h5}\nVerdict: open: 1\n\n- verify-3 F1: closed — ok\n- verify-3 F2: not closed — d3 open\n`);

    let r = f2.runScript('loop', 'check', f2.t, '--json');
    assert.equal(r.status, 1, 'Delivery 3 open confirm-5 must exit 1 and require reconsider');
    let data = JSON.parse(r.stdout);
    assert.equal(data.delivery, 3);
    assert.equal(data.action, 'reconsider');
    assert.equal(data.ruling, null);
    assert.deepEqual(data.reconsiders, []);
    assert.deepEqual(data.prior_rulings, []);
    assert.deepEqual(data.delivery_rounds.map((x) => x.confirms), [['confirm-5.md']]);

    // Chronological order: recorded Delivery 1 (confirm-1..2) -> unrecorded Delivery 2 (confirm-3..4) -> Delivery 3 (confirm-5).
    assert.deepEqual(
      data.all_rounds.map((x) => x.confirms),
      [['confirm-1.md'], ['confirm-2.md'], ['confirm-3.md'], ['confirm-4.md'], ['confirm-5.md']]
    );

    // Recording Delivery 3 Round 1 must preserve both earlier reconsiders in reconsiders_before and still require reconsider.
    r = f2.runScript('loop', 'record', f2.t, '--json');
    assert.equal(r.status, 1);
    data = JSON.parse(r.stdout);
    assert.equal(data.action, 'reconsider');
    assert.deepEqual(data.recorded_round.reconsiders_before, ['reconsider-1.md', 'reconsider-2.md']);
  } finally {
    f2.done();
  }
});

test('ready & loop: tightened findSupersedingVerify rejects Delivery 1 clean verify, same-commit sibling verify, and mismatched-boundary verify', () => {
  // (1) Delivery 1 clean verify-1.md does NOT supersede Delivery 2 open triage-1 confirm + Ruling: change.
  const f1 = makeFixture();
  try {
    const h1 = commitFile(f1.api.path, 'src/index.js', 'export const a = 2;\n', 'd1');
    write(f1.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: clean\n`);
    f1.passGate();
    assert.equal(f1.ready().status, 0);

    git(f1.api.path, 'checkout', '-q', 'main');
    git(f1.api.path, 'merge', '-q', '--ff-only', 'fix/T-1');
    git(f1.api.path, 'checkout', '-q', 'fix/T-1');
    f1.writeState('Delivered: 2026-01-05T12:00:00Z main');

    const h2 = commitFile(f1.api.path, 'src/index.js', 'export const a = 3;\n', 'd2 r1');
    write(f1.ev('confirm-1.md'), `Confirms: triage-1\nCommit: api@${h2}\nVerdict: open: 1\n\n- triage-1 T1: not closed — open\n`);
    write(f1.ev('reconsider-1.md'), 'Ruling: change\nRound: 1\n\nChange approach.\n');

    const chk = f1.runScript('loop', 'check', f1.t, '--json');
    assert.equal(chk.status, 0, chk.stdout + chk.stderr);
    const data = JSON.parse(chk.stdout);
    assert.equal(data.action, 'proceed');
    assert.equal(data.ruling, 'change');
    assert.equal(data.superseded_by_verify, null, 'Delivery 1 clean verify-1.md must NOT supersede Delivery 2 open confirm');

    f1.passGate();
    const rd = f1.ready();
    assert.equal(rd.status, 1, 'ready must exit 1 when only Delivery 1 clean verify-1.md exists');
    assert.match(rd.stdout, /^\| loop \| fail: latest confirming round still has 1 open finding\(s\) — close findings before delivery \|$/m);
  } finally {
    f1.done();
  }

  // (2) Sibling-boundary clean verify-2.md on the same commit h2 does NOT supersede open triage-1 confirm + Ruling: change.
  const f2 = makeFixture();
  try {
    const h2 = commitFile(f2.api.path, 'src/index.js', 'export const a = 2;\n', 'r1');
    write(f2.ev('verify-1.md'), `Boundary: auth\nCommit: api@${h2}\nVerdict: clean\n`);
    write(f2.ev('verify-2.md'), `Boundary: billing\nCommit: api@${h2}\nVerdict: clean\n`);
    write(f2.ev('confirm-1.md'), `Confirms: triage-1\nCommit: api@${h2}\nVerdict: open: 1\n\n- triage-1 T1: not closed — open\n`);
    write(f2.ev('reconsider-1.md'), 'Ruling: change\nRound: 1\n\nSwitch approach.\n');

    const chk = f2.runScript('loop', 'check', f2.t, '--json');
    assert.equal(chk.status, 0, chk.stdout + chk.stderr);
    const data = JSON.parse(chk.stdout);
    assert.equal(data.action, 'proceed');
    assert.equal(data.ruling, 'change');
    assert.equal(data.superseded_by_verify, null, 'same-commit sibling-boundary verify-2.md must NOT supersede open triage-1 confirm');

    f2.passGate();
    const rd = f2.ready();
    assert.equal(rd.status, 1, 'ready must exit 1 even when sibling-boundary verify-2.md passes verify row on same commit');
    assert.match(rd.stdout, /^\| verify \| ok /m);
    assert.match(rd.stdout, /^\| loop \| fail: latest confirming round still has 1 open finding\(s\) — close findings before delivery \|$/m);
  } finally {
    f2.done();
  }

  // (3) Boundary-scoped open confirm requires matching Boundary: on the newer clean verify.
  const f3 = makeFixture();
  try {
    const h1 = commitFile(f3.api.path, 'src/index.js', 'export const a = 2;\n', 'r1');
    write(f3.ev('verify-1.md'), `Boundary: auth\nCommit: api@${h1}\nVerdict: fix: 1\n\n## Findings\n- F1: token bug\n`);
    write(f3.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: open: 1\n\n- verify-1 F1: not closed — redesign\n`);
    write(f3.ev('reconsider-1.md'), 'Ruling: change\nRound: 1\n\nRedesign auth.\n');

    const h2 = commitFile(f3.api.path, 'src/index.js', 'export const a = 3;\n', 'r2 redesign');
    write(f3.ev('verify-2.md'), `Boundary: billing\nCommit: api@${h2}\nVerdict: clean\n`);

    let chk = f3.runScript('loop', 'check', f3.t, '--json');
    assert.equal(chk.status, 0);
    assert.equal(JSON.parse(chk.stdout).superseded_by_verify, null, 'mismatched boundary verify-2.md must NOT supersede auth verify-1.md');

    f3.passGate();
    assert.equal(f3.ready().status, 1);

    write(f3.ev('verify-3.md'), `Boundary: Auth\nCommit: api@${h2}\nVerdict: clean\n`);
    chk = f3.runScript('loop', 'check', f3.t, '--json');
    assert.equal(chk.status, 0);
    assert.equal(JSON.parse(chk.stdout).superseded_by_verify, 'verify-3.md');

    const rd = f3.ready();
    assert.equal(rd.status, 0, rd.stdout + rd.stderr);
    assert.match(rd.stdout, /^\| loop \| ok \(1 round\(s\), 1 reconsider\(s\); change superseded by verify-3\.md\) \|$/m);
  } finally {
    f3.done();
  }
});

test('ready & loop: non-train unmerged staging deploy records deliveries[n].heads so Delivery 2 does NOT inherit Delivery 1 open confirm or change ruling', () => {
  const f = makeFixture();
  try {
    // Delivery 1 (unmerged staging deploy, no rounds.json):
    // confirm-1.md (h1, open: 1) -> reconsider-1.md (Ruling: change) -> h2 + fresh clean verify-2.md -> ready passes.
    const h1 = commitFile(f.api.path, 'src/index.js', 'export const a = 2;\n', 'd1 r1');
    write(f.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: fix: 2\n\n## Findings\n- F1: one\n- F2: two\n`);
    write(f.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: open: 1\n\n- verify-1 F1: closed — ok\n- verify-1 F2: not closed — redesign\n`);
    write(f.ev('reconsider-1.md'), 'Ruling: change\nRound: 1\n\nChange approach before staging.\n');

    const h2 = commitFile(f.api.path, 'src/index.js', 'export const a = 3;\n', 'd1 change');
    write(f.ev('verify-2.md'), `Commit: api@${h2}\nVerdict: clean\n`);
    f.passGate();

    const rd1 = f.ready();
    assert.equal(rd1.status, 0, rd1.stdout + rd1.stderr);
    const rj1 = JSON.parse(readFileSync(f.ev('ready.json'), 'utf8'));
    assert.equal(rj1.delivery, 1);
    assert.equal(rj1.train, undefined, 'non-train ready.json must keep top-level train absent');
    assert.equal(rj1.heads, undefined, 'non-train ready.json must keep top-level heads absent');
    assert.equal(rj1.deferred, undefined, 'non-train ready.json must keep top-level deferred absent');
    assert.deepEqual(rj1.deliveries?.['1']?.heads, { api: h2 }, 'deliveries["1"].heads must record repo heads even for non-train deploys');

    // Delivered to staging WITHOUT merging fix/T-1 into main.
    f.writeState('Delivered: 2026-01-05T12:00:00Z staging');

    // Delivery 2: h3, confirm-2.md (open: 1, shrunk 2 -> 1).
    const h3 = commitFile(f.api.path, 'src/index.js', 'export const a = 4;\n', 'd2 r1');
    write(f.ev('verify-3.md'), `Commit: api@${h3}\nVerdict: fix: 2\n\n## Findings\n- F1: a\n- F2: b\n`);
    write(f.ev('confirm-2.md'), `Confirms: verify-3\nCommit: api@${h3}\nVerdict: open: 1\n\n- verify-3 F1: closed — ok\n- verify-3 F2: not closed — open\n`);

    const chk = f.runScript('loop', 'check', f.t, '--json');
    assert.equal(chk.status, 1, chk.stdout + chk.stderr);
    const data = JSON.parse(chk.stdout);
    assert.equal(data.delivery, 2);
    assert.equal(data.action, 'reconsider', 'Delivery 2 must NOT inherit Delivery 1 confirm-1.md or change ruling (must not false pause-for-person)');
    assert.deepEqual(data.prior_rulings, []);
    assert.deepEqual(data.delivery_rounds.map((r) => r.confirms), [['confirm-2.md']]);
    assert.deepEqual(data.unrecorded_confirms, ['confirm-2.md']);
  } finally {
    f.done();
  }
});

test('loop: sequential parallel-confirm backfill starting with a closed confirm does NOT trap reconsider-1.md in reconsiders_before', () => {
  for (const withRoundHeader of [false, true]) {
    const f = makeFixture();
    try {
      const h1 = commitFile(f.api.path, 'src/index.js', 'export const a = 2;\n', 'r1');
      write(f.ev('verify-1.md'), `Boundary: auth\nCommit: api@${h1}\nVerdict: fix: 1\n`);
      write(f.ev('verify-2.md'), `Boundary: billing\nCommit: api@${h1}\nVerdict: fix: 2\n`);
      write(f.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: closed\n\n- verify-1 F1: closed — ok\n`);
      write(f.ev('confirm-2.md'), `Confirms: verify-2\nCommit: api@${h1}\nVerdict: open: 1\n\n- verify-2 F1: closed — ok\n- verify-2 F2: not closed — open\n`);

      // Check sees both parallel confirms grouped into Round 1 (open: 1) -> requires reconsider.
      let r = f.runScript('loop', 'check', f.t, '--json');
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.equal(JSON.parse(r.stdout).action, 'reconsider');

      // Write reconsider-1.md (carry on) before backfilling confirms sequentially.
      write(f.ev('reconsider-1.md'), `Ruling: carry on\n${withRoundHeader ? 'Round: 1\n' : ''}\nSeparate slip.\n`);

      // Backfill sequentially: first closed confirm-1.md, then open confirm-2.md.
      r = f.runScript('loop', 'record', f.t, '--confirm', 'confirm-1.md', '--json');
      assert.equal(r.status, 0, `withRoundHeader=${withRoundHeader}: first backfill failed\n${r.stdout}${r.stderr}`);
      let data = JSON.parse(r.stdout);
      assert.deepEqual(data.recorded_round.reconsiders_before, [], `withRoundHeader=${withRoundHeader}: closed confirm-1.md must NOT trap reconsider-1.md in reconsiders_before`);
      assert.equal(data.action, 'proceed');
      assert.equal(data.ruling, 'carry on');

      r = f.runScript('loop', 'record', f.t, '--confirm', 'confirm-2.md', '--json');
      assert.equal(r.status, 0, `withRoundHeader=${withRoundHeader}: second backfill failed\n${r.stdout}${r.stderr}`);
      data = JSON.parse(r.stdout);
      assert.equal(data.action, 'proceed');
      assert.equal(data.ruling, 'carry on');
      assert.equal(data.ok, true);
      assert.deepEqual(data.delivery_rounds[0].confirms, ['confirm-1.md', 'confirm-2.md']);
      assert.deepEqual(data.recorded_round.reconsiders_before, []);
      assert.deepEqual(data.unrecorded_confirms, []);
    } finally {
      f.done();
    }
  }
});

test('loop: strictly later recorded reconsiders_before prevents earlier delivery (acked or unrecorded) from stealing Delivery 2 reconsider-1.md', () => {
  // (a) Recorded Delivery 1 resolved via loop ack + Delivery 2 recorded Round 1 + newly written reconsider-1.md (with and without Round: 1).
  for (const withRoundHeader of [true, false]) {
    const f1 = makeFixture();
    try {
      // Delivery 1 (recorded, resolved via loop ack without writing any reconsider).
      const h1 = commitFile(f1.api.path, 'src/index.js', 'export const a = 2;\n', 'd1 r1');
      write(f1.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: fix: 2\n\n## Findings\n- F1: one\n- F2: two\n`);
      write(f1.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: open: 1\n\n- verify-1 F1: closed — ok\n- verify-1 F2: not closed — open\n`);
      assert.equal(f1.runScript('loop', 'record', f1.t).status, 1);
      assert.equal(f1.runScript('loop', 'ack', f1.t, '--note', 'Proceed with Delivery 1 fix').status, 0);

      const h2 = commitFile(f1.api.path, 'src/index.js', 'export const a = 3;\n', 'd1 r2');
      write(f1.ev('confirm-2.md'), `Confirms: verify-1\nCommit: api@${h2}\nVerdict: closed\n\n- verify-1 F2: closed — fixed\n`);
      assert.equal(f1.runScript('loop', 'record', f1.t).status, 0);

      git(f1.api.path, 'checkout', '-q', 'main');
      git(f1.api.path, 'merge', '-q', '--ff-only', 'fix/T-1');
      git(f1.api.path, 'checkout', '-q', 'fix/T-1');
      f1.writeState('Delivered: 2026-01-05T12:00:00Z main');

      // Delivery 2 (recorded Round 1, reconsiders_before: []).
      const h3 = commitFile(f1.api.path, 'src/index.js', 'export const a = 4;\n', 'd2 r1');
      write(f1.ev('verify-2.md'), `Commit: api@${h3}\nVerdict: fix: 2\n\n## Findings\n- F1: one\n- F2: two\n`);
      write(f1.ev('confirm-3.md'), `Confirms: verify-2\nCommit: api@${h3}\nVerdict: open: 1\n\n- verify-2 F1: closed — ok\n- verify-2 F2: not closed — open\n`);
      let r = f1.runScript('loop', 'record', f1.t, '--json');
      assert.equal(r.status, 1);
      assert.deepEqual(JSON.parse(r.stdout).recorded_round.reconsiders_before, []);

      // Newly written reconsider-1.md must answer Delivery 2 Round 1, NOT be stolen by Delivery 1 Round 1.
      write(f1.ev('reconsider-1.md'), `Ruling: carry on\n${withRoundHeader ? 'Round: 1\n' : ''}\nDelivery 2 carry on.\n`);
      r = f1.runScript('loop', 'check', f1.t, '--json');
      assert.equal(r.status, 0, `(a) withRoundHeader=${withRoundHeader}: Delivery 2 Round 1 must receive reconsider-1.md\n${r.stdout}${r.stderr}`);
      const data = JSON.parse(r.stdout);
      assert.equal(data.delivery, 2);
      assert.equal(data.action, 'proceed');
      assert.equal(data.ruling, 'carry on');
      assert.deepEqual(data.reconsiders.map((x) => x.file), ['reconsider-1.md']);
    } finally {
      f1.done();
    }
  }

  // (b) Unrecorded Delivery 1 (confirm-1 open -> confirm-2 closed, no reconsider) + Delivery 2 recorded Round 1 + newly written reconsider-1.md (with and without Round: 1).
  for (const withRoundHeader of [true, false]) {
    const f2 = makeFixture();
    try {
      // Delivery 1 (unrecorded, no rounds.json, no reconsider).
      const h1 = commitFile(f2.api.path, 'src/index.js', 'export const a = 2;\n', 'd1 r1');
      write(f2.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: fix: 2\n\n## Findings\n- F1: one\n- F2: two\n`);
      write(f2.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: open: 1\n\n- verify-1 F1: closed — ok\n- verify-1 F2: not closed — open\n`);
      const h2 = commitFile(f2.api.path, 'src/index.js', 'export const a = 3;\n', 'd1 r2');
      write(f2.ev('confirm-2.md'), `Confirms: verify-1\nCommit: api@${h2}\nVerdict: closed\n\n- verify-1 F2: closed — fixed\n`);

      git(f2.api.path, 'checkout', '-q', 'main');
      git(f2.api.path, 'merge', '-q', '--ff-only', 'fix/T-1');
      git(f2.api.path, 'checkout', '-q', 'fix/T-1');
      f2.writeState('Delivered: 2026-01-05T12:00:00Z main');

      // Delivery 2 (recorded Round 1, reconsiders_before: []).
      const h3 = commitFile(f2.api.path, 'src/index.js', 'export const a = 4;\n', 'd2 r1');
      write(f2.ev('verify-2.md'), `Commit: api@${h3}\nVerdict: fix: 2\n\n## Findings\n- F1: one\n- F2: two\n`);
      write(f2.ev('confirm-3.md'), `Confirms: verify-2\nCommit: api@${h3}\nVerdict: open: 1\n\n- verify-2 F1: closed — ok\n- verify-2 F2: not closed — open\n`);
      let r = f2.runScript('loop', 'record', f2.t, '--json');
      assert.equal(r.status, 1);
      assert.deepEqual(JSON.parse(r.stdout).recorded_round.reconsiders_before, []);

      // Newly written reconsider-1.md must answer Delivery 2 Round 1, NOT be stolen by unrecorded Delivery 1.
      write(f2.ev('reconsider-1.md'), `Ruling: carry on\n${withRoundHeader ? 'Round: 1\n' : ''}\nDelivery 2 carry on.\n`);
      r = f2.runScript('loop', 'check', f2.t, '--json');
      assert.equal(r.status, 0, `(b) withRoundHeader=${withRoundHeader}: Delivery 2 Round 1 must receive reconsider-1.md\n${r.stdout}${r.stderr}`);
      const data = JSON.parse(r.stdout);
      assert.equal(data.delivery, 2);
      assert.equal(data.action, 'proceed');
      assert.equal(data.ruling, 'carry on');
      assert.deepEqual(data.reconsiders.map((x) => x.file), ['reconsider-1.md']);
    } finally {
      f2.done();
    }
  }
});

test('loop: ready.json deliveries["1"] keeps unrecorded Delivery 1 as one episode across closed->open->closed confirms so Round: 2 reconsider does not leak into Delivery 2', () => {
  const f = makeFixture();
  try {
    // Delivery 1 (unrecorded): confirm-1 (closed) -> confirm-2 (open: 1) -> reconsider-1 (Round: 2) -> confirm-3 (closed) -> ready.json deliveries["1"] at h3.
    const h1 = commitFile(f.api.path, 'src/index.js', 'export const a = 2;\n', 'd1 r1');
    write(f.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: fix: 1\n\n## Findings\n- F1: a\n`);
    write(f.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: closed\n\n- verify-1 F1: closed — ok\n`);

    const h2 = commitFile(f.api.path, 'src/index.js', 'export const a = 3;\n', 'd1 r2');
    write(f.ev('verify-2.md'), `Commit: api@${h2}\nVerdict: fix: 2\n\n## Findings\n- F1: b\n- F2: c\n`);
    write(f.ev('confirm-2.md'), `Confirms: verify-2\nCommit: api@${h2}\nVerdict: open: 1\n\n- verify-2 F1: closed — ok\n- verify-2 F2: not closed — open\n`);
    write(f.ev('reconsider-1.md'), 'Ruling: carry on\nRound: 2\n\nDelivery 1 Round 2 carry on.\n');

    const h3 = commitFile(f.api.path, 'src/index.js', 'export const a = 4;\n', 'd1 r3');
    write(f.ev('confirm-3.md'), `Confirms: verify-2\nCommit: api@${h3}\nVerdict: closed\n\n- verify-2 F2: closed — fixed\n`);

    f.passGate();
    const rd1 = f.ready();
    assert.equal(rd1.status, 0, rd1.stdout + rd1.stderr);
    const rj1 = JSON.parse(readFileSync(f.ev('ready.json'), 'utf8'));
    assert.equal(rj1.deliveries?.['1']?.heads?.api, h3);

    git(f.api.path, 'checkout', '-q', 'main');
    git(f.api.path, 'merge', '-q', '--ff-only', 'fix/T-1');
    git(f.api.path, 'checkout', '-q', 'fix/T-1');
    f.writeState('Delivered: 2026-01-05T12:00:00Z main');

    // Delivery 2: confirm-4 (open: 2) -> reconsider-2 (Round: 1, carry on) -> confirm-5 (open: 1 with diff_bloat).
    const h4 = commitFile(f.api.path, 'src/index.js', 'export const a = 5;\n', 'd2 r1');
    write(f.ev('verify-3.md'), `Commit: api@${h4}\nVerdict: fix: 3\n\n## Findings\n- F1: a\n- F2: b\n- F3: c\n`);
    write(f.ev('confirm-4.md'), [
      'Confirms: verify-3',
      `Commit: api@${h4}`,
      'Verdict: open: 2',
      '',
      '- verify-3 F1: closed — ok',
      '- verify-3 F2: not closed — open',
      '- verify-3 F3: not closed — open',
      '',
    ].join('\n'));
    write(f.ev('reconsider-2.md'), 'Ruling: carry on\nRound: 1\n\nDelivery 2 Round 1 carry on.\n');

    const h5 = commitFile(f.api.path, 'src/bloat.js', linesText(320, 'd2b'), 'd2 r2 bloat');
    write(f.ev('confirm-5.md'), [
      'Confirms: verify-3',
      `Commit: api@${h5}`,
      'Verdict: open: 1',
      '',
      '- verify-3 F2: closed — fixed',
      '- verify-3 F3: closed — fixed',
      '',
      '## Findings',
      '- F1: new distinct regression',
      '',
    ].join('\n'));

    const r = f.runScript('loop', 'check', f.t, '--json');
    assert.equal(r.status, 1, 'Delivery 2 Round 2 with diff_bloat must require reconsider');
    const data = JSON.parse(r.stdout);
    assert.equal(data.delivery, 2);
    assert.equal(data.action, 'reconsider', 'reconsider-1.md (Round: 2) must stay in Delivery 1 and NOT satisfy Delivery 2 Round 2');
    assert.deepEqual(data.signals, ['diff_bloat']);
    assert.deepEqual(data.reconsiders.map((x) => ({ file: x.file, round: x.round })), [{ file: 'reconsider-2.md', round: 1 }]);

    // Delivery 1 must stay one single earlier episode (3 rounds: confirm-1, confirm-2, confirm-3).
    const earlierDeliveries = [...new Set(data.all_rounds.filter((x) => x.delivery !== 2).map((x) => x.delivery))];
    assert.deepEqual(earlierDeliveries, [0], 'unrecorded Delivery 1 confirms matching ready.json deliveries["1"] must stay in one episode');
    const d1Rounds = data.all_rounds.filter((x) => x.delivery === 0);
    assert.deepEqual(d1Rounds.map((x) => x.confirms), [['confirm-1.md'], ['confirm-2.md'], ['confirm-3.md']]);
    assert.deepEqual(data.delivery_rounds.map((x) => x.confirms), [['confirm-4.md'], ['confirm-5.md']]);
  } finally {
    f.done();
  }
});

test('ready & loop: multi-repo Delivery 2 (catalog + web) where only catalog moves supersedes Ruling: change via fresh clean verify-3.md', () => {
  const root = mkdtempSync(join(tmpdir(), 'aw-loop-mr-'));
  try {
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    const catalog = initRepo(join(root, 'catalog'), { 'src/catalog.js': 'export const c = 1;\n' });
    const web = initRepo(join(root, 'web'), { 'src/web.js': 'export const w = 1;\n' });

    const t = join(root, 'work', 'MR-1');
    mkdirSync(join(t, 'evidence'), { recursive: true });
    const ev = (name) => join(t, 'evidence', name);

    const defPath = join(root, '.agents', 'project.md');
    write(defPath, [
      '---',
      'project: demo',
      'checks_allow: [node -v]',
      'boundaries: {}',
      'gate:',
      '  - catalog | always | node -v',
      '  - web | always | node -v',
      '---',
      '',
    ].join('\n'));

    const writeState = (extra = '') => {
      write(join(t, 'STATE.md'), [
        'Project: demo',
        'Ticket: MR-1',
        'Type: bug',
        'Risk lane: standard',
        'Screen: none',
        'Hotfix: no',
        'Started: 2026-01-05T09:00:00Z',
        `Worktree catalog: ${catalog.path} from main at ${catalog.base}`,
        `Worktree web: ${web.path} from main at ${web.base}`,
        ...(extra ? [extra] : []),
        '',
      ].join('\n'));
    };
    writeState();
    write(join(t, 'BRIEF.md'), 'Lane: standard\nUndo: yes\nScreen: none\n\n## Paths\n- catalog/src/catalog.js\n- web/src/web.js\n');

    const runScript = (name, ...args) => {
      const res = spawnSync(process.execPath, [join(scripts, `${name}.mjs`), ...args], {
        encoding: 'utf8',
        env: { ...process.env, HOME: home, AGENTS_WORKFLOW_PROFILE: '' },
      });
      return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
    };

    // Delivery 1: both catalog and web land on main at a1 and w1.
    const a1 = commitFile(catalog.path, 'src/catalog.js', 'export const c = 2;\n', 'd1 catalog');
    const w1 = commitFile(web.path, 'src/web.js', 'export const w = 2;\n', 'd1 web');
    write(ev('verify-1.md'), `Commit: catalog@${a1} web@${w1}\nVerdict: clean\n`);
    assert.equal(runScript('gate', t, '--definition', defPath).status, 0);
    assert.equal(runScript('ready', t, '--definition', defPath).status, 0);

    for (const repo of [catalog, web]) {
      git(repo.path, 'checkout', '-q', 'main');
      git(repo.path, 'merge', '-q', '--ff-only', 'fix/T-1');
      git(repo.path, 'checkout', '-q', 'fix/T-1');
    }
    writeState('Delivered: 2026-01-05T12:00:00Z main');

    // Delivery 2: ONLY catalog moves (a2 -> a3); web stays at Delivery 1 landed head w1.
    const a2 = commitFile(catalog.path, 'src/catalog.js', 'export const c = 3;\n', 'd2 catalog r1');
    write(ev('verify-2.md'), `Commit: catalog@${a2} web@${w1}\nVerdict: fix: 2\n\n## Findings\n- F1: one\n- F2: two\n`);
    write(ev('confirm-1.md'), `Confirms: verify-2\nCommit: catalog@${a2} web@${w1}\nVerdict: open: 1\n\n- verify-2 F1: closed — ok\n- verify-2 F2: not closed — redesign\n`);
    assert.equal(runScript('loop', 'record', t).status, 1);

    write(ev('reconsider-1.md'), 'Ruling: change\nRound: 1\n\nRedesign catalog handling.\n');
    const a3 = commitFile(catalog.path, 'src/catalog.js', 'export const c = 4;\n', 'd2 catalog redesign');
    write(ev('verify-3.md'), `Commit: catalog@${a3} web@${w1}\nVerdict: clean\n`);

    const chk = runScript('loop', 'check', t, '--json');
    assert.equal(chk.status, 0, chk.stdout + chk.stderr);
    const data = JSON.parse(chk.stdout);
    assert.equal(data.delivery, 2);
    assert.equal(data.action, 'proceed');
    assert.equal(data.ruling, 'change');
    assert.equal(data.superseded_by_verify, 'verify-3.md', 'fresh clean verify-3.md moving catalog@a3 while web@w1 stays untouched must supersede Ruling: change');

    assert.equal(runScript('gate', t, '--definition', defPath).status, 0);
    const rd = runScript('ready', t, '--definition', defPath);
    assert.equal(rd.status, 0, rd.stdout + rd.stderr);
    assert.match(rd.stdout, /^\| verify \| ok \(verify-3\.md says clean\) \|$/m);
    assert.match(rd.stdout, /^\| loop \| ok \(1 round\(s\), 1 reconsider\(s\); change superseded by verify-3\.md\) \|$/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ready & loop: amending a test-only commit after open confirm + Ruling: change does NOT let pre-confirm verify-1.md falsely supersede confirm-1.md', () => {
  const root = mkdtempSync(join(tmpdir(), 'aw-loop-amend-'));
  try {
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    const catalog = initRepo(join(root, 'catalog'), {
      'src/catalog.js': 'export const c = 1;\n',
      'test/catalog.test.js': 'ok\n',
    });

    const t = join(root, 'work', 'AM-1');
    mkdirSync(join(t, 'evidence'), { recursive: true });
    const ev = (name) => join(t, 'evidence', name);

    const defPath = join(root, '.agents', 'project.md');
    write(defPath, [
      '---',
      'project: demo',
      'checks_allow: [node -v]',
      'boundaries: {}',
      'gate:',
      '  - catalog | always | node -v',
      '---',
      '',
    ].join('\n'));

    write(join(t, 'STATE.md'), [
      'Project: demo',
      'Ticket: AM-1',
      'Type: bug',
      'Risk lane: standard',
      'Screen: none',
      'Hotfix: no',
      'Started: 2026-01-05T09:00:00Z',
      `Worktree catalog: ${catalog.path} from main at ${catalog.base}`,
      '',
    ].join('\n'));
    write(join(t, 'BRIEF.md'), 'Lane: standard\nUndo: yes\nScreen: none\n\n## Paths\n- catalog/src/catalog.js\n');

    const runScript = (name, ...args) => {
      const res = spawnSync(process.execPath, [join(scripts, `${name}.mjs`), ...args], {
        encoding: 'utf8',
        env: { ...process.env, HOME: home, AGENTS_WORKFLOW_PROFILE: '' },
      });
      return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
    };

    // 1. Clean verify-1.md on c1.
    const c1 = commitFile(catalog.path, 'src/catalog.js', 'export const c = 2;\n', 'feature');
    write(ev('verify-1.md'), `Commit: catalog@${c1}\nVerdict: clean\n`);

    // 2. Test-only triage fix commit c2 + open triage-1 confirm-1.md + reconsider-1.md (Ruling: change).
    const c2 = commitFile(catalog.path, 'test/catalog.test.js', 'ok\n// triage fix\n', 'triage test fix');
    write(ev('confirm-1.md'), `Confirms: triage-1\nCommit: catalog@${c2}\nVerdict: open: 1\n\n- triage-1 T1: not closed — open\n`);
    write(ev('reconsider-1.md'), 'Ruling: change\nRound: 1\n\nChange approach.\n');

    // 3. git commit --amend on c2 (still test-only, no verify-2.md).
    write(join(catalog.path, 'test/catalog.test.js'), 'ok\n// triage fix amended\n');
    git(catalog.path, 'add', '.');
    git(catalog.path, 'commit', '-q', '--amend', '-m', 'triage test fix amended');
    const c2Amended = git(catalog.path, 'rev-parse', 'HEAD');
    assert.notEqual(c2Amended, c2);

    let chk = runScript('loop', 'check', t, '--json');
    assert.equal(chk.status, 0, chk.stdout + chk.stderr);
    let data = JSON.parse(chk.stdout);
    assert.equal(data.action, 'proceed');
    assert.equal(data.ruling, 'change');
    assert.equal(data.superseded_by_verify, null, 'pre-confirm verify-1.md (strict ancestor of c2) must NOT supersede confirm-1.md after amending c2');

    assert.equal(runScript('gate', t, '--definition', defPath).status, 0);
    let rd = runScript('ready', t, '--definition', defPath);
    assert.equal(rd.status, 1, 'ready must exit 1 when only pre-confirm verify-1.md exists after amending c2');
    assert.match(rd.stdout, /^\| verify \| ok \(verify-1\.md says clean\) \|$/m);
    assert.match(rd.stdout, /^\| loop \| fail: latest confirming round still has 1 open finding\(s\) — close findings before delivery \|$/m);

    // 4. Genuine revert back to c1's exact tree DOES allow verify-1.md to supersede Ruling: change.
    git(catalog.path, 'revert', '--no-edit', 'HEAD');
    assert.equal(git(catalog.path, 'rev-parse', 'HEAD^{tree}'), git(catalog.path, 'rev-parse', `${c1}^{tree}`));

    chk = runScript('loop', 'check', t, '--json');
    assert.equal(chk.status, 0, chk.stdout + chk.stderr);
    data = JSON.parse(chk.stdout);
    assert.equal(data.superseded_by_verify, 'verify-1.md', 'genuine revert whose HEAD tree matches verify-1.md tree must supersede Ruling: change');

    assert.equal(runScript('gate', t, '--definition', defPath).status, 0);
    rd = runScript('ready', t, '--definition', defPath);
    assert.equal(rd.status, 0, rd.stdout + rd.stderr);
    assert.match(rd.stdout, /^\| loop \| ok \(1 round\(s\), 1 reconsider\(s\); change superseded by verify-1\.md\) \|$/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('loop: upgraded v0.20.0 tree-only deliveries["1"] + v0.21.0 heads-bearing deliveries["2"] keep confirm-1..3 in Delivery 1, confirm-4..5 in Delivery 2, and Delivery 3 returns reconsider', () => {
  const f = makeFixture();
  try {
    // Delivery 1 (unrecorded, upgraded from v0.20.0 tree-only snapshot at h3 without heads):
    // confirm-1 (h1, closed) -> confirm-2 (h2, open: 1) + reconsider-1 (Round: 2) -> confirm-3 (h3, closed).
    const h1 = commitFile(f.api.path, 'src/index.js', 'export const a = 2;\n', 'd1 r1');
    write(f.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: fix: 1\n\n## Findings\n- F1: a\n`);
    write(f.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: closed\n\n- verify-1 F1: closed — ok\n`);

    const h2 = commitFile(f.api.path, 'src/index.js', 'export const a = 3;\n', 'd1 r2');
    write(f.ev('verify-2.md'), `Commit: api@${h2}\nVerdict: fix: 2\n\n## Findings\n- F1: b\n- F2: c\n`);
    write(f.ev('confirm-2.md'), `Confirms: verify-2\nCommit: api@${h2}\nVerdict: open: 1\n\n- verify-2 F1: closed — ok\n- verify-2 F2: not closed — open\n`);
    write(f.ev('reconsider-1.md'), 'Ruling: carry on\nRound: 2\n\nDelivery 1 Round 2 carry on.\n');

    const h3 = commitFile(f.api.path, 'src/index.js', 'export const a = 4;\n', 'd1 r3');
    write(f.ev('confirm-3.md'), `Confirms: verify-2\nCommit: api@${h3}\nVerdict: closed\n\n- verify-2 F2: closed — fixed\n`);

    // Simulate v0.20.0 ready.json for Delivery 1: tree-only deliveries["1"] (no heads field).
    const t3 = git(f.api.path, 'rev-parse', `${h3}^{tree}`);
    write(f.ev('ready.json'), JSON.stringify({
      delivery: 1,
      repos: { api: { tree: t3, base: f.api.base } },
      deliveries: { '1': { repos: { api: { tree: t3, base: f.api.base } } } },
    }));
    f.writeState('Delivered: 2026-01-05T12:00:00Z staging');

    // Delivery 2 (unrecorded, v0.21.0 heads-bearing snapshot at h5):
    // confirm-4 (h4, open: 1) + reconsider-2 (Round: 1, change) -> confirm-5 (h5, closed).
    const h4 = commitFile(f.api.path, 'src/index.js', 'export const a = 5;\n', 'd2 r1');
    write(f.ev('verify-3.md'), `Commit: api@${h4}\nVerdict: fix: 2\n\n## Findings\n- F1: d\n- F2: e\n`);
    write(f.ev('confirm-4.md'), `Confirms: verify-3\nCommit: api@${h4}\nVerdict: open: 1\n\n- verify-3 F1: closed — ok\n- verify-3 F2: not closed — open\n`);
    write(f.ev('reconsider-2.md'), 'Ruling: change\nRound: 1\n\nDelivery 2 Round 1 change.\n');

    const h5 = commitFile(f.api.path, 'src/index.js', 'export const a = 6;\n', 'd2 r2');
    write(f.ev('confirm-5.md'), `Confirms: verify-3\nCommit: api@${h5}\nVerdict: closed\n\n- verify-3 F2: closed — fixed\n`);

    // Run v0.21.0 ready for Delivery 2: writes heads-bearing deliveries["2"] while keeping tree-only deliveries["1"].
    f.passGate();
    const rd2 = f.ready();
    assert.equal(rd2.status, 0, rd2.stdout + rd2.stderr);
    const rj2 = JSON.parse(readFileSync(f.ev('ready.json'), 'utf8'));
    assert.equal(rj2.deliveries?.['1']?.repos?.api?.tree, t3);
    assert.equal(rj2.deliveries?.['1']?.heads, undefined, 'deliveries["1"] must remain v0.20.0 tree-only without heads');
    assert.equal(rj2.deliveries?.['2']?.heads?.api, h5, 'deliveries["2"] must carry v0.21.0 heads');

    f.writeState('Delivered: 2026-01-05T12:00:00Z staging\nDelivered: 2026-01-06T12:00:00Z staging');

    // Delivery 3: confirm-6 (h6, open: 1) -> must cleanly return action: 'reconsider' (exit 1).
    const h6 = commitFile(f.api.path, 'src/index.js', 'export const a = 7;\n', 'd3 r1');
    write(f.ev('verify-4.md'), `Commit: api@${h6}\nVerdict: fix: 2\n\n## Findings\n- F1: f\n- F2: g\n`);
    write(f.ev('confirm-6.md'), `Confirms: verify-4\nCommit: api@${h6}\nVerdict: open: 1\n\n- verify-4 F1: closed — ok\n- verify-4 F2: not closed — open\n`);

    const r = f.runScript('loop', 'check', f.t, '--json');
    assert.equal(r.status, 1, 'Delivery 3 open confirm-6 must exit 1 and require reconsider');
    const data = JSON.parse(r.stdout);
    assert.equal(data.delivery, 3);
    assert.equal(data.action, 'reconsider');
    assert.equal(data.ruling, null);
    assert.deepEqual(data.reconsiders, []);
    assert.deepEqual(data.prior_rulings, []);

    const d1Rounds = data.all_rounds.filter((x) => x.delivery === 0);
    const d2Rounds = data.all_rounds.filter((x) => x.delivery === -1);
    assert.deepEqual(d1Rounds.map((x) => x.confirms), [['confirm-1.md'], ['confirm-2.md'], ['confirm-3.md']], 'confirm-1..3 must all stay in Delivery 1');
    assert.deepEqual(d2Rounds.map((x) => x.confirms), [['confirm-4.md'], ['confirm-5.md']], 'confirm-4..5 must stay in Delivery 2');
    assert.deepEqual(data.delivery_rounds.map((x) => x.confirms), [['confirm-6.md']], 'confirm-6 must be the only round in Delivery 3');
  } finally {
    f.done();
  }
});

test('ready & loop: direct git revert (without prior amend) back to verify-1.md tree supersedes Ruling: take out, while no-op empty commit amend does not', () => {
  const f = makeFixture();
  try {
    // 1. Clean verify-1.md on c1.
    const c1 = commitFile(f.api.path, 'src/index.js', 'export const a = 2;\n', 'feature');
    write(f.ev('verify-1.md'), `Commit: api@${c1}\nVerdict: clean\n`);

    // 2. Additional commit c2 + open triage-1 confirm-1.md + reconsider-1.md (Ruling: take out).
    const c2 = commitFile(f.api.path, 'src/extra.js', 'export const extra = 1;\n', 'extra feature');
    write(f.ev('confirm-1.md'), `Confirms: triage-1\nCommit: api@${c2}\nVerdict: open: 1\n\n- triage-1 T1: not closed — open\n`);
    write(f.ev('reconsider-1.md'), 'Ruling: take out\nRound: 1\n\nRevert extra feature.\n');

    // 3. Direct non-history-rewriting git revert (HEAD is a descendant of c2, tree matches c1 !== tree(c2)).
    git(f.api.path, 'revert', '--no-edit', 'HEAD');
    assert.equal(git(f.api.path, 'rev-parse', 'HEAD^{tree}'), git(f.api.path, 'rev-parse', `${c1}^{tree}`));

    const chk = f.runScript('loop', 'check', f.t, '--json');
    assert.equal(chk.status, 0, chk.stdout + chk.stderr);
    const data = JSON.parse(chk.stdout);
    assert.equal(data.superseded_by_verify, 'verify-1.md', 'direct git revert back to verify-1.md tree must supersede Ruling: take out');

    f.passGate();
    const rd = f.ready();
    assert.equal(rd.status, 0, rd.stdout + rd.stderr);
    assert.match(rd.stdout, /^\| loop \| ok \(1 round\(s\), 1 reconsider\(s\); take out superseded by verify-1\.md\) \|$/m);

    // 4. Negative check: amending a no-op empty commit (tree(c2) === tree(c1)) must NOT supersede.
    const f2 = makeFixture();
    try {
      const b1 = commitFile(f2.api.path, 'src/index.js', 'export const a = 2;\n', 'feature');
      write(f2.ev('verify-1.md'), `Commit: api@${b1}\nVerdict: clean\n`);
      git(f2.api.path, 'commit', '-q', '--allow-empty', '-m', 'empty noop');
      const b2 = git(f2.api.path, 'rev-parse', 'HEAD');
      write(f2.ev('confirm-1.md'), `Confirms: triage-1\nCommit: api@${b2}\nVerdict: open: 1\n\n- triage-1 T1: not closed — open\n`);
      write(f2.ev('reconsider-1.md'), 'Ruling: change\nRound: 1\n\nChange.\n');
      git(f2.api.path, 'commit', '-q', '--allow-empty', '--amend', '-m', 'empty noop amended');

      const chk2 = f2.runScript('loop', 'check', f2.t, '--json');
      assert.equal(chk2.status, 0, chk2.stdout + chk2.stderr);
      const data2 = JSON.parse(chk2.stdout);
      assert.equal(data2.superseded_by_verify, null, 'no-op empty commit amend with unchanged tree must NOT allow pre-confirm verify-1.md to supersede');
    } finally {
      f2.done();
    }
  } finally {
    f.done();
  }
});

test('loop: countVerifyFindings lowercases mixed-case Confirms: Verify-1 so fallback entered_open_count works on case-sensitive filesystems', () => {
  const f = makeFixture();
  try {
    const h1 = commitFile(f.api.path, 'src/index.js', 'export const a = 2;\n', 'fix');
    write(f.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: fix: 2\n\n## Findings\n- F1: first\n- F2: second\n`);
    write(f.ev('confirm-1.md'), `Confirms: Verify-1\nCommit: api@${h1}\nVerdict: open: 2\n`);

    const parsed = parseConfirmFile(join(f.t, 'evidence'), 'confirm-1.md');
    assert.equal(parsed.entered_open_count, 2, 'must read verify-1.md via lowercased target');
    const r = f.runScript('loop', 'record', f.t, '--json');
    assert.equal(r.status, 1);
    const data = JSON.parse(r.stdout);
    assert.ok(data.reasons.includes('open_not_shrunk'), '2 -> 2 must fire open_not_shrunk via fallback entered_open_count');
  } finally {
    f.done();
  }
});

test('ready & loop: multi-repo partial revert (reverting only api while web stays at w2) must NOT let pre-confirm verify-1.md supersede open confirm-1.md', () => {
  const f = makeFixture({ multiRepo: true });
  try {
    // 1. Clean verify-1.md at catalog@c1 web@w1.
    const c1 = commitFile(f.api.path, 'src/index.js', 'export const a = 2;\n', 'api feat');
    const w1 = commitFile(f.web.path, 'src/app.js', 'export const w = 2;\n', 'web feat');
    write(f.ev('verify-1.md'), `Commit: api@${c1} web@${w1}\nVerdict: clean\n`);

    // 2. Triage commits on both repos (web change is test-only so verify-1.md would still stand for web in ready's verify row).
    const c2 = commitFile(f.api.path, 'src/extra.js', 'export const e = 1;\n', 'api extra');
    const w2 = commitFile(f.web.path, 'test/app.test.js', 'test\n', 'web test extra');
    write(f.ev('confirm-1.md'), `Confirms: triage-1\nCommit: api@${c2} web@${w2}\nVerdict: open: 1\n\n- triage-1 T1: not closed — web test broken\n`);
    write(f.ev('reconsider-1.md'), 'Ruling: take out\nRound: 1\n\nRevert both.\n');

    // 3. Partial revert: revert ONLY api (leaving web at w2, un-reverted and unverified).
    git(f.api.path, 'revert', '--no-edit', 'HEAD');
    assert.equal(git(f.api.path, 'rev-parse', 'HEAD^{tree}'), git(f.api.path, 'rev-parse', `${c1}^{tree}`));

    let chk = f.runScript('loop', 'check', f.t, '--json');
    assert.equal(chk.status, 0, chk.stdout + chk.stderr);
    let data = JSON.parse(chk.stdout);
    assert.equal(data.superseded_by_verify, null, 'partial revert must NOT allow verify-1.md to supersede confirm-1.md while web remains at un-reverted w2');

    f.passGate();
    let rd = f.ready();
    assert.equal(rd.status, 1, 'ready must fail loop row when only one of two repos reverted');
    assert.match(rd.stdout, /^\| loop \| fail: latest confirming round still has 1 open finding\(s\) — close findings before delivery \|$/m);

    // 4. Reverting web too restores BOTH trees to verify-1.md -> now verify-1.md legitimately supersedes.
    git(f.web.path, 'revert', '--no-edit', 'HEAD');
    assert.equal(git(f.web.path, 'rev-parse', 'HEAD^{tree}'), git(f.web.path, 'rev-parse', `${w1}^{tree}`));

    chk = f.runScript('loop', 'check', f.t, '--json');
    assert.equal(chk.status, 0, chk.stdout + chk.stderr);
    data = JSON.parse(chk.stdout);
    assert.equal(data.superseded_by_verify, 'verify-1.md', 'reverting both repos to verify-1.md trees must allow superseding');

    f.passGate();
    rd = f.ready();
    assert.equal(rd.status, 0, rd.stdout + rd.stderr);
    assert.match(rd.stdout, /^\| loop \| ok \(1 round\(s\), 1 reconsider\(s\); take out superseded by verify-1\.md\) \|$/m);
  } finally {
    f.done();
  }
});

test('ready & loop: findSupersedingVerify holds across moved base (rebase after change + verify-2, and revert + merge main after take out)', () => {
  // Scenario A: rebase after Ruling: change + clean verify-2.md when main advances on unrelated file.
  const f1 = makeFixture();
  try {
    const h1 = commitFile(f1.api.path, 'src/index.js', 'export const a = 2;\n', 'r1');
    write(f1.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: fix: 1\n\n## Findings\n- F1: bug\n`);
    write(f1.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: open: 1\n\n- verify-1 F1: not closed — open\n`);
    assert.equal(f1.runScript('loop', 'record', f1.t).status, 1);

    write(f1.ev('reconsider-1.md'), 'Ruling: change\nRound: 1\n\nRedesign.\n');
    const h2 = commitFile(f1.api.path, 'src/index.js', 'export const a = 3;\n', 'redesign');
    write(f1.ev('verify-2.md'), `Commit: api@${h2}\nVerdict: clean\n`);

    // Advance main on unrelated file and rebase ticket branch onto main.
    git(f1.api.path, 'checkout', '-q', 'main');
    commitFile(f1.api.path, 'docs/other.md', 'unrelated\n', 'main moves');
    git(f1.api.path, 'checkout', '-q', 'fix/T-1');
    git(f1.api.path, 'rebase', '-q', 'main');

    const chk = f1.runScript('loop', 'check', f1.t, '--json');
    assert.equal(chk.status, 0, chk.stdout + chk.stderr);
    assert.equal(JSON.parse(chk.stdout).superseded_by_verify, 'verify-2.md', 'clean rebase onto moved base must keep verify-2.md superseding Ruling: change');

    f1.passGate();
    const rd = f1.ready();
    assert.equal(rd.status, 0, rd.stdout + rd.stderr);
    assert.match(rd.stdout, /^\| loop \| ok \(1 round\(s\), 1 reconsider\(s\); change superseded by verify-2\.md\) \|$/m);
  } finally {
    f1.done();
  }

  // Scenario B: git revert back to verify-1.md + git merge main when main moves on unrelated file.
  const f2 = makeFixture();
  try {
    const c1 = commitFile(f2.api.path, 'src/index.js', 'export const a = 2;\n', 'feat');
    write(f2.ev('verify-1.md'), `Commit: api@${c1}\nVerdict: clean\n`);
    const c2 = commitFile(f2.api.path, 'src/extra.js', 'export const extra = 1;\n', 'triage extra');
    write(f2.ev('confirm-1.md'), `Confirms: triage-1\nCommit: api@${c2}\nVerdict: open: 1\n\n- triage-1 T1: not closed — open\n`);
    write(f2.ev('reconsider-1.md'), 'Ruling: take out\nRound: 1\n\nRevert extra.\n');
    git(f2.api.path, 'revert', '--no-edit', 'HEAD');

    git(f2.api.path, 'checkout', '-q', 'main');
    commitFile(f2.api.path, 'docs/other.md', 'unrelated\n', 'main moves');
    git(f2.api.path, 'checkout', '-q', 'fix/T-1');
    git(f2.api.path, 'merge', '-q', '--no-edit', 'main');

    const chk = f2.runScript('loop', 'check', f2.t, '--json');
    assert.equal(chk.status, 0, chk.stdout + chk.stderr);
    assert.equal(JSON.parse(chk.stdout).superseded_by_verify, 'verify-1.md', 'revert + merge of unrelated base move must still recognize verify-1.md via patch-id');

    f2.passGate();
    const rd = f2.ready();
    assert.equal(rd.status, 0, rd.stdout + rd.stderr);
    assert.match(rd.stdout, /^\| loop \| ok \(1 round\(s\), 1 reconsider\(s\); take out superseded by verify-1\.md\) \|$/m);
  } finally {
    f2.done();
  }
});

test('loop: record rejects empty --base "" and --head "" with exit 2 without writing rounds.json', () => {
  const f = makeFixture();
  try {
    const h1 = commitFile(f.api.path, 'src/index.js', 'export const a = 2;\n', 'fix');
    write(f.ev('verify-1.md'), `Commit: api@${h1}\nVerdict: fix: 1\n\n## Findings\n- F1: a\n`);
    write(f.ev('confirm-1.md'), `Confirms: verify-1\nCommit: api@${h1}\nVerdict: closed\n\n- verify-1 F1: closed — ok\n`);

    for (const flag of ['--base', '--head']) {
      for (const val of ['', ' , ']) {
        const r = f.runScript('loop', 'record', f.t, flag, val);
        assert.equal(r.status, 2, `${flag} ${JSON.stringify(val)} must exit 2`);
        assert.equal(existsSync(f.ev('rounds.json')), false, `${flag} ${JSON.stringify(val)} must not write rounds.json`);
      }
    }
  } finally {
    f.done();
  }
});

test('ready & loop: pre-confirm verify-1.md does NOT falsely supersede open confirm-1.md after rebase onto moved base or commit-message amend with zero code changes', () => {
  // Scenario 1: rebase onto moved base before open confirm-1.md + Ruling: change.
  const f1 = makeFixture();
  try {
    const c1 = commitFile(f1.api.path, 'src/index.js', 'export const a = 2;\n', 'feat');
    write(f1.ev('verify-1.md'), `Commit: api@${c1}\nVerdict: clean\n`);

    git(f1.api.path, 'checkout', '-q', 'main');
    commitFile(f1.api.path, 'docs/other.md', 'unrelated\n', 'main moves');
    git(f1.api.path, 'checkout', '-q', 'fix/T-1');
    git(f1.api.path, 'rebase', '-q', 'main');
    const c1Rebased = git(f1.api.path, 'rev-parse', 'HEAD');
    assert.notEqual(c1Rebased, c1);

    write(f1.ev('confirm-1.md'), `Confirms: triage-1\nCommit: api@${c1Rebased}\nVerdict: open: 1\n\n- triage-1 T1: not closed — open\n`);
    write(f1.ev('reconsider-1.md'), 'Ruling: change\nRound: 1\n\nChange.\n');

    const chk = f1.runScript('loop', 'check', f1.t, '--json');
    assert.equal(chk.status, 0, chk.stdout + chk.stderr);
    assert.equal(JSON.parse(chk.stdout).superseded_by_verify, null, 'pre-confirm verify-1.md with same patch-id as rebased confirm commit must NOT supersede');

    f1.passGate();
    const rd = f1.ready();
    assert.equal(rd.status, 1, 'ready must fail loop row when zero code changed after confirm-1.md');
    assert.match(rd.stdout, /^\| loop \| fail: latest confirming round still has 1 open finding\(s\) — close findings before delivery \|$/m);
  } finally {
    f1.done();
  }

  // Scenario 2: commit-message amend on c1 before open confirm-1.md + Ruling: take out.
  const f2 = makeFixture();
  try {
    const c1 = commitFile(f2.api.path, 'src/index.js', 'export const a = 2;\n', 'feat');
    write(f2.ev('verify-1.md'), `Commit: api@${c1}\nVerdict: clean\n`);

    git(f2.api.path, 'commit', '-q', '--amend', '-m', 'feat (reworded)');
    const c1Amended = git(f2.api.path, 'rev-parse', 'HEAD');
    assert.notEqual(c1Amended, c1);

    write(f2.ev('confirm-1.md'), `Confirms: triage-1\nCommit: api@${c1Amended}\nVerdict: open: 1\n\n- triage-1 T1: not closed — open\n`);
    write(f2.ev('reconsider-1.md'), 'Ruling: take out\nRound: 1\n\nTake out.\n');

    const chk = f2.runScript('loop', 'check', f2.t, '--json');
    assert.equal(chk.status, 0, chk.stdout + chk.stderr);
    assert.equal(JSON.parse(chk.stdout).superseded_by_verify, null, 'pre-confirm verify-1.md with same tree as message-amended confirm commit must NOT supersede');

    f2.passGate();
    const rd = f2.ready();
    assert.equal(rd.status, 1, 'ready must fail loop row when only commit message changed');
    assert.match(rd.stdout, /^\| loop \| fail: latest confirming round still has 1 open finding\(s\) — close findings before delivery \|$/m);
  } finally {
    f2.done();
  }
});
