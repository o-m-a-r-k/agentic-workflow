// Tests for skills/deliver/scripts. Run: node --test test/*.test.mjs
// Each test builds a small invented project (a library app) in a temporary folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, realpathSync, utimesSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { spawnArgs, ticket as readTicket, matcher, screenOf, definition } from '../skills/deliver/scripts/ticket.mjs';

const scripts = join(dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'deliver', 'scripts');
const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd, ...a) => execFileSync('git', a, { cwd, env, encoding: 'utf8' }).trim();
const run = (name, ...a) => spawnSync(process.execPath, [join(scripts, `${name}.mjs`), ...a], { env, encoding: 'utf8' });
const write = (p, t) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, t); };
const edit = (p, from, to) => writeFileSync(p, readFileSync(p, 'utf8').replace(from, to));
const commit = (p, msg) => { git(p, 'add', '-A'); git(p, 'commit', '-qm', msg); return git(p, 'rev-parse', 'HEAD'); };

const RENEW = ['export function renew(loan, limit) {', '  if (loan.renewals >= limit) {', "    throw new Error('limit');", '  }', '  loan.renewals += 1;', '  return loan;', '}', ''].join('\n');
const RENEW_TEST = "import { renew } from './renew.ts';\n// refuses the fourth renewal\n";
const RENEW_CHECK = "import { readFileSync } from 'node:fs';\nconsole.log('1 test passed');\nprocess.exit(readFileSync('src/loans/renew.ts', 'utf8').includes('>= limit)') ? 1 : 0);\n";
const ORACLE = (says) => `console.log(${JSON.stringify(says)});\n`;
const RENEW_WORDS = [process.execPath, 'test/renew.mjs'];
// A gate command: notes its name and files in the ticket folder, and fails when the ticket folder holds fail-<name>.
const GATE = "import { appendFileSync, existsSync } from 'node:fs';\nconst [name, ...files] = process.argv.slice(2);\nappendFileSync(process.env.GATE_TICKET + '/gate.ran', [name, ...files].join(' ') + '\\n');\nconsole.log(existsSync(process.env.GATE_TICKET + '/empty-' + name) ? 'No tests found' : name + ': 3 passing');\nprocess.exit(existsSync(process.env.GATE_TICKET + '/fail-' + name) ? 1 : 0);\n";
const GATE_LINES = ['catalog | always | node gate.mjs catalog-all', 'catalog | src/**, !src/**/*.md | node gate.mjs catalog-src {files}', 'web | boundary:loans | node gate.mjs web-consumer', 'web | always | node gate.mjs web-all | heavy'];

// A ticket folder with one worktree ("catalog"), optionally a second ("web"), and a project definition whose folder
// holds a canonical copy of the catalog's oracle.
function ticket({ web = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'aw-test-'));
  const t = join(root, 'EX-1');
  const repo = (name, files) => {
    const p = join(t, name);
    mkdirSync(p, { recursive: true });
    git(p, 'init', '-q', '-b', 'main');
    for (const [f, c] of Object.entries(files)) write(join(p, f), c);
    const sha = commit(p, 'base');
    git(p, 'checkout', '-q', '-b', 'fix/EX-1');
    return { path: p, sha };
  };
  const cat = repo('catalog', { 'src/loans/renew.ts': RENEW, 'src/loans/renew.test.ts': RENEW_TEST, 'src/fees/fee.ts': 'export const fee = 1;\n', 'db/migrations/0001-loans.sql': 'create table loans();\n', 'scripts/oracle.mjs': ORACLE('0 disagreements'), 'test/renew.mjs': RENEW_CHECK, 'test/none.mjs': "console.log('No tests found')\n", 'test/old.mjs': "console.log('1 failed');\nprocess.exit(1);\n", 'gate.mjs': GATE, 'docs/readme.md': 'library\n' });
  const w = web ? repo('web', { 'src/loans/renew.ts': RENEW, 'src/pages/loan.tsx': 'export const Loan = () => null;\n', 'src/api.ts': 'export {};\n', 'messages/en.json': '{}\n', 'gate.mjs': GATE }) : null;
  write(join(root, 'catalog', 'scripts', 'oracle.mjs'), ORACLE('0 disagreements'));
  const state = (extra = '', lane = 'standard') => write(join(t, 'STATE.md'), [
    '# State: EX-1', '', 'Project: library-app', 'Ticket: EX-1', 'Type: bug (named by: the person)', 'Started: 2026-01-05T09:00Z', 'Profile: none', `Risk lane: ${lane}`, 'Screen: none', 'Hotfix: no',
    `Worktree catalog: catalog on fix/EX-1, from main at ${cat.sha}`,
    ...(w ? [`Worktree web: web on fix/EX-1, from main at ${w.sha}`] : []),
    extra, '',
  ].join('\n'));
  state();
  const brief = (lane, paths) => write(join(t, 'BRIEF.md'), `# Brief: EX-1\n\nLane: ${lane}\nUndo: yes\n\n## Paths\n${paths.map((p) => `- ${p}`).join('\n')}\n\n## Acceptance\n- A1: a fourth renewal is refused\n`);
  const def = join(root, 'project.md');
  const defWith = (gate = GATE_LINES, more = '') => write(def, `---\nname: library-app\nchecks_allow: [node test/renew.mjs, node test/none.mjs, node test/count.mjs, node ./catalog/scripts/oracle.mjs, node gate.mjs]   # runners\nnothing_ran: [No tests found, /^0 passing/m]\nscreen_paths: ["!catalog", web/src/pages, web/messages]\nboundaries:\n  loans: [catalog/src/loans/**, "!catalog/src/loans/**/*.md"]\n  money: [catalog/src/fees/**]\nmigrations: [catalog/db/migrations/**]\npage_paths: [web/src/pages/**]\ngate:\n${gate.map((g) => `  - ${g}`).join('\n')}\n${more}---\n`);
  defWith();
  const checks = (list) => write(join(t, 'CHECKS.json'), JSON.stringify(list, null, 2));
  const C = (...more) => run('checks', t, ...more, '--definition', def);
  const G = (...more) => run('gate', t, ...more, '--definition', def);
  const L = (...more) => run('lane', t, ...more, '--definition', def);
  const P = (...more) => run('proof', t, '--definition', def, ...more);
  const R = (...more) => run('ready', t, ...more, '--definition', def);
  const ran = () => (existsSync(join(t, 'gate.ran')) ? readFileSync(join(t, 'gate.ran'), 'utf8').trim().split('\n') : []);
  return { root, t, cat, w, state, brief, checks, def, defWith, C, G, L, P, R, ran, ev: (n) => join(t, 'evidence', n), done: () => rmSync(root, { recursive: true, force: true }) };
}

const goodChecks = [{ id: 'C1', proves: 'the count shown equals the stored count', surface: ['S1'], verify: 'cmd: node ./catalog/scripts/oracle.mjs --stack {worktree}', in: 'catalog', expect: '0 disagreements', due: 'before delivery' }];
const walkCheck = { ...goodChecks[0], id: 'C5', surface: [], verify: 'walk: renew four times on the loan page' };
const walked = (f, id, sha, result = 'pass') => write(f.ev(`walk-${id}.md`), `Check: ${id}\nCommit: catalog@${sha}\nResult: ${result}\nSeen: three renewals, the fourth refused\n`);

test('globs: ** * ? and !exclusions; a plain path names what is under it; screen_paths keeps its per-repo default', () => {
  const m = matcher(['src/**', '!src/**/*.md', 'docs', 'a?.ts']);
  assert.deepEqual(['src/a.ts', 'src/x/y.ts', 'src/x/y.md', 'docs/z.md', 'docsx/z', 'ab.ts', 'abc.ts', 'lib/a.ts'].map(m), [true, true, false, true, false, true, false, false]);
  assert.equal(matcher(['**/*.test.*'])('renew.test.ts'), true);
  const root = mkdtempSync(join(tmpdir(), 'aw-def-'));
  write(join(root, 'd.md'), '---\nscreen_paths: ["!api", web/src/, "!web/src/legacy"]\ngate:\n- api | always | npm test\n---\n');
  const def = definition([join(root, 'd.md')]);
  const s = screenOf(def);
  assert.deepEqual(['api/src/a.ts', 'web/src/a.tsx', 'web/src/legacy/b.tsx', 'web/package.json', 'docs/x.md'].map(s), [false, true, false, false, true]);
  assert.deepEqual(def.list('gate'), ['api | always | npm test'], 'a list may start at the line\'s start');
  rmSync(root, { recursive: true });
});

test('the ticket reader: STATE.md\'s lane, screen, hotfix, deliveries, rejections and found lines; BRIEF.md; DESIGN.md; a build lane is a worktree, "Risk lane" is not', () => {
  const f = ticket();
  const side = join(f.root, 'side');
  git(f.cat.path, 'worktree', 'add', '-q', '--detach', side, 'HEAD');
  f.state(['Delivered: 2026-01-06T10:00Z main', 'Delivered: 2026-01-05T15:00Z main', 'Accepted: 2026-01-07T09:00Z', `Lane side: ${side}`, '', '## Rejections', '- defect: the count is off by one', '- new wish: show the fee', '', '## Found on the way', '- [fixed] a typo', '- [hotfix EX-2] a fee shown twice', '- [next EX-3] slow list', '- [lead] maybe the cache'].join('\n'), 'critical');
  f.brief('standard', ['catalog/src/loans/renew.ts  (the refusal)', '`web/src/pages/**`']);
  write(join(f.t, 'DESIGN.md'), '# Design\n\nOracles changed: none\n\n## Surface\n- S1 (renewal-count): count; equals loans.renewals\n- S2 (fee): not touched: fees\n\n## Decisions\n### D1: Where\n- Choice: in renew()\n');
  const T = readTicket(f.t);
  assert.deepEqual([T.lane, T.screen, T.hotfix, T.briefLane, T.undo, T.accepted], ['critical', 'none', 'no', 'standard', 'yes', '2026-01-07T09:00Z']);
  assert.deepEqual(T.deliveries.map((d) => d.time), ['2026-01-06T10:00Z', '2026-01-05T15:00Z']);
  assert.deepEqual(T.rejections.map((r) => r.class), ['defect', 'new wish']);
  assert.deepEqual(T.found.map((x) => `${x.tag}:${x.id}`), ['fixed:', 'hotfix:EX-2', 'next:EX-3', 'lead:']);
  assert.deepEqual(T.paths, ['catalog/src/loans/renew.ts', 'web/src/pages/**']);
  assert.deepEqual(T.acceptance, ['A1: a fourth renewal is refused']);
  assert.deepEqual([T.surface.length, T.decisions.length, T.oraclesChanged], [2, 1, []]);
  assert.deepEqual(Object.keys(T.worktrees), ['catalog', 'side']);
  assert.deepEqual(T.repos.map((w) => w.name), ['catalog']);
  f.done();
});

test('lane --paths: the brief\'s paths, as written and as the base files they name, set the floor; a lane below it stops', () => {
  const f = ticket({ web: true });
  f.brief('standard', ['catalog/src/**', 'web/src/pages/history.tsx', 'web/src/pages/loan.tsx']);
  let r = f.L('--paths');
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /^lane: stop, the floor is critical and the lane is standard/m);
  assert.match(r.stdout, /^Floor: critical$/m);
  assert.match(r.stdout, /^Boundary loans: catalog\/src\/\*\*$/m, 'a glob is read through the base files it takes');
  assert.match(r.stdout, /^Boundary money: catalog\/src\/\*\*$/m);
  assert.match(r.stdout, /^Screen: touched$/m);
  assert.match(r.stdout, /^New pages: web\/src\/pages\/history\.tsx$/m, 'a listed page that names nothing at the base is new');
  assert.match(r.stdout, /^Brief lane: standard$/m);
  assert.equal(readFileSync(f.ev('lane.md'), 'utf8').trim(), r.stdout.trim());
  f.state('', 'critical');
  assert.equal(f.L('--paths').status, 0, 'the ticket\'s lane in STATE.md is what is compared');
  f.state('', '');
  f.brief('critical', ['catalog/db/migrations/0002-fees.sql']);
  r = f.L('--paths');
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /^Migrations: catalog\/db\/migrations\/0002-fees\.sql$/m);
  assert.match(r.stdout, /^Screen: none$/m);
  f.brief('direct', ['web/src/api.ts']);
  r = f.L('--paths');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^Floor: none$/m);
  f.brief('direct', []);
  r = f.L('--paths');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /no path could be read[\s\S]*has no "- <repo>\/<path>" line under "## Paths"/);
  f.done();
});

test('lane reports a boundary, watch or migration entry that takes no file at its repo\'s base, and does not stop', () => {
  const f = ticket({ web: true });
  f.state('', 'critical');
  f.brief('critical', ['catalog/src/fees/fee.ts']);
  let r = f.L('--paths');
  assert.equal(r.status, 0, r.stdout);
  assert.doesNotMatch(r.stdout, /stale/, 'entries that take files, negations and repos with no worktree are not judged');
  f.defWith(undefined, 'watch:\n  old: [catalog/src/gone/**, web/src/pages/**]\n');
  r = f.L('--paths');
  assert.equal(r.status, 0, 'a stale entry is a note, not a stop');
  assert.match(r.stdout, /^- stale, takes no file at its repo's base: watch old: catalog\/src\/gone\/\*\*;/m);
  assert.doesNotMatch(r.stdout, /web\/src\/pages/, 'an entry that takes files is not stale');
  f.done();
});

test('lane from the diff: the files each worktree changed since its base; a migration raises the floor whatever the brief said', () => {
  const f = ticket({ web: true });
  let r = f.L();
  assert.equal(r.status, 1);
  assert.match(r.stdout, /no path could be read/);
  edit(join(f.w.path, 'src/pages/loan.tsx'), 'null', '1');
  write(join(f.w.path, 'src/pages/history.tsx'), 'export const History = () => null;\n');
  commit(f.w.path, 'a page');
  r = f.L();
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /^Floor: none$/m);
  assert.match(r.stdout, /^Screen: touched$/m);
  assert.match(r.stdout, /^New pages: web\/src\/pages\/history\.tsx$/m);
  f.brief('standard', ['web/src/pages/loan.tsx']);
  write(join(f.cat.path, 'db/migrations/0002-fees.sql'), 'alter table loans;\n');
  commit(f.cat.path, 'a migration');
  r = f.L();
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /^Floor: critical$/m);
  assert.match(r.stdout, /^Migrations: catalog\/db\/migrations\/0002-fees\.sql$/m);
  f.state('', 'critical');
  r = f.L();
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /^Brief lane: standard$/m);
  f.done();
});

test('gate selects by the diff, a boundary across repos included, runs one at a time and records each pass; --check holds it', () => {
  const f = ticket({ web: true });
  assert.equal(f.G('--check').status, 1, 'nothing selected is no gate');
  edit(join(f.cat.path, 'src/loans/renew.ts'), '>=', '>');
  write(join(f.cat.path, 'src/loans/notes.md'), 'why\n');
  commit(f.cat.path, 'the change');
  let c = f.G('--check');
  assert.equal(c.status, 1);
  assert.match(c.stdout, /1 catalog \| always .*: fail, no pass recorded/);
  const r = f.G();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(f.ran(), ['catalog-all', 'catalog-src src/loans/renew.ts', 'web-consumer'], 'the boundary runs the consumer\'s tests in the other repo; {files} names the files that matched');
  assert.match(r.stdout, /Not selected: 4/);
  const g = JSON.parse(readFileSync(f.ev('gate.json'), 'utf8'));
  assert.deepEqual([g.pass, g.runs, g.selected, Object.keys(g.trees)], [true, 3, [1, 2, 3], ['catalog', 'web']]);
  assert.match(readFileSync(f.ev('gate/3-web.log'), 'utf8'), /^gate 3 web spec [0-9a-f]{12} trees [\s\S]*web-consumer: 3 passing/);
  c = f.G('--check');
  assert.equal(c.status, 0, c.stdout);
  edit(join(f.cat.path, 'src/loans/renew.ts'), "'limit'", "'over'");
  commit(f.cat.path, 'a fix after the gate');
  assert.equal(f.G('--check').status, 1, 'a change the entries reach needs the gate again');
  f.done();
});

test('gate keeps a pass the change since does not reach, and reruns only what a later change reaches', () => {
  const f = ticket({ web: true });
  edit(join(f.cat.path, 'src/loans/renew.ts'), '>=', '>');
  commit(f.cat.path, 'the change');
  assert.equal(f.G().status, 0);
  write(join(f.cat.path, 'docs/notes.md'), 'unrelated\n');
  commit(f.cat.path, 'docs only');
  let r = f.G();
  assert.equal(r.status, 0, r.stdout);
  assert.deepEqual(f.ran().slice(3), ['catalog-all'], 'always reruns on any change of its repo; the glob and the boundary are kept');
  assert.match(r.stdout, /2 catalog \| src\/\*\*.*: kept, passed on catalog@/);
  assert.match(r.stdout, /3 web \| boundary:loans .*: kept/);
  // The base moves without overlap: kept as well.
  git(f.cat.path, 'checkout', '-q', 'main');
  write(join(f.cat.path, 'docs/more.md'), 'unrelated\n');
  commit(f.cat.path, 'the base moves');
  git(f.cat.path, 'checkout', '-q', 'fix/EX-1');
  git(f.cat.path, 'merge', '-q', '--no-edit', 'main');
  assert.equal(f.G('--check').status, 1, 'always is reached by the merge');
  f.G();
  assert.deepEqual(f.ran().slice(4), ['catalog-all']);
  write(join(f.cat.path, 'src/fees/fee.ts'), 'export const fee = 2;\n');
  commit(f.cat.path, 'reaches the glob, not the loans boundary');
  f.G();
  assert.deepEqual(f.ran().slice(5), ['catalog-all', 'catalog-src src/fees/fee.ts src/loans/renew.ts']);
  edit(join(f.cat.path, 'src/loans/renew.ts'), "'limit'", "'over'");
  commit(f.cat.path, 'reaches everything');
  f.G();
  assert.deepEqual(f.ran().slice(7), ['catalog-all', 'catalog-src src/fees/fee.ts src/loans/renew.ts', 'web-consumer']);
  assert.equal(JSON.parse(readFileSync(f.ev('gate.json'), 'utf8')).runs, 10);
  assert.equal(f.G('--check').status, 0);
  f.done();
});

test('gate: a failed or empty run fails and --check refuses it; a dirty worktree is refused; heavy runs last and not after a failure; a command off checks_allow is refused', () => {
  const f = ticket({ web: true });
  edit(join(f.cat.path, 'src/loans/renew.ts'), '>=', '>');
  commit(f.cat.path, 'the change');
  edit(join(f.w.path, 'src/pages/loan.tsx'), 'null', '1');
  commit(f.w.path, 'the page');
  write(join(f.t, 'fail-catalog-src'), '');
  write(join(f.t, 'empty-web-consumer'), '');
  let r = f.G();
  assert.equal(r.status, 1);
  assert.match(r.stdout, /2 catalog \| .*: fail, exit 1 \(evidence\/gate\/2-catalog\.log\)/);
  assert.match(r.stdout, /3 web .*: fail, ran nothing \("No tests found"\)/);
  assert.match(r.stdout, /4 web \| always \| node gate\.mjs web-all: fail, not run: an earlier entry failed/);
  assert.ok(!f.ran().includes('web-all'));
  assert.match(f.G('--check').stdout, /2 catalog .*: fail, no pass recorded/);
  rmSync(join(f.t, 'fail-catalog-src'));
  rmSync(join(f.t, 'empty-web-consumer'));
  const before = f.ran().length;
  r = f.G();
  assert.equal(r.status, 0, r.stdout);
  assert.deepEqual(f.ran().slice(before), ['catalog-src src/loans/renew.ts', 'web-consumer', 'web-all'], 'only what failed reruns; heavy last');
  write(join(f.cat.path, 'scratch.txt'), 'x\n');
  r = f.G();
  assert.equal(r.status, 2);
  assert.match(r.stderr, /uncommitted changes in catalog/);
  assert.match(f.G('--check').stdout, /fail, uncommitted changes in catalog/);
  rmSync(join(f.cat.path, 'scratch.txt'));
  f.defWith(['catalog | always | node -e 1', 'catalog | always | node gate.mjs x; rm -rf /', 'web | boundary:nowhere | node gate.mjs y', 'web | src/** | node gate.mjs z | slow']);
  r = f.G();
  assert.equal(r.status, 1);
  assert.match(r.stdout, /1 catalog \| always \| node -e 1: fail, "node -e" does not start with an entry of checks_allow/);
  assert.match(r.stdout, /2 catalog .*: fail, not a plain command/);
  assert.match(r.stdout, /3 web .*: fail, the definition's boundaries have no "nowhere"/);
  assert.match(r.stdout, /4 web .*: fail, not "<repo> \| <when> \| <command>"/);
  f.done();
});

test('gate lists deleted and changed tests and skip markers on added test lines, for the verifier; a boundary consumer with no worktree fails', () => {
  const f = ticket();
  rmSync(join(f.cat.path, 'test/old.mjs'));
  write(join(f.cat.path, 'src/loans/renew.test.ts'), `${RENEW_TEST}it.skip('refuses the fifth renewal', () => {});\n`);
  write(join(f.cat.path, 'src/loans/query.ts'), 'export const page = (rows) => rows.skip(10);\n');
  write(join(f.cat.path, 'src/loans/history.test.ts'), "describe('history', () => {\n  it.only('lists renewals', () => {});\n});\n");
  commit(f.cat.path, 'tests');
  const r = f.G();
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /3 web \| boundary:loans .*: fail, no worktree "web" in STATE\.md/, 'a consumer the boundary reaches needs its worktree');
  assert.match(r.stdout, /Test files deleted: catalog\/test\/old\.mjs/);
  assert.match(r.stdout, /Test files changed: catalog\/src\/loans\/renew\.test\.ts/);
  assert.match(r.stdout, /catalog\/src\/loans\/renew\.test\.ts:3: it\.skip\('refuses the fifth renewal'/);
  assert.match(r.stdout, /catalog\/src\/loans\/history\.test\.ts:2: it\.only\('lists renewals'/);
  assert.doesNotMatch(r.stdout, /query\.ts/, 'a skip marker outside a test file is code');
  const g = JSON.parse(readFileSync(f.ev('gate.json'), 'utf8'));
  assert.equal(g.tests.skips.length, 2);
  f.done();
});

test('gate --stop ends its ticket\'s run; a second run is refused while one holds the ticket', async () => {
  const f = ticket();
  write(join(f.cat.path, 'slow.mjs'), "import { writeFileSync } from 'node:fs';\nwriteFileSync(process.env.GATE_TICKET + '/slow.pid', String(process.pid));\nsetTimeout(() => {}, 120000);\n");
  commit(f.cat.path, 'slow');
  f.defWith(['catalog | always | node slow.mjs'], '');
  edit(f.def, 'node gate.mjs]', 'node gate.mjs, node slow.mjs]');
  const p = spawn(process.execPath, [join(scripts, 'gate.mjs'), f.t, '--definition', f.def], { env, stdio: 'ignore' });
  const closed = new Promise((d) => p.on('close', (code, signal) => d(code ?? signal)));
  for (let i = 0; i < 100 && !existsSync(join(f.t, 'slow.pid')); i++) await new Promise((d) => setTimeout(d, 100));
  assert.equal(f.G().status, 2);
  assert.match(run('gate', f.t, '--stop').stdout, /stopped run/);
  assert.equal(await closed, 143);
  const g = JSON.parse(readFileSync(f.ev('gate.json'), 'utf8'));
  assert.equal(g.entries[0].result, 'running', 'a stopped entry leaves no pass');
  assert.equal(f.G('--check').status, 1);
  f.done();
}, { timeout: 60000 });

test('words counts each state\'s newest capture, keeps first, previous and latest, and marks growth without failing', () => {
  const f = ticket();
  assert.equal(run('words', f.t).status, 1, 'no capture found');
  const cap = (name, text, at) => { const p = f.ev(`screens/${name}.txt`); write(p, text); utimesSync(p, at, at); write(f.ev(`screens/${name}.png`), 'png'); };
  cap('limit-reached@aaa1111', 'You have no renewals left', 1000);
  cap('empty@aaa1111', 'No loans yet', 1000);
  let r = run('words', f.t);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /- limit-reached: 5 words at aaa1111, first 5 \(aaa1111\)$/m);
  cap('limit-reached@bbb2222', 'You have no renewals left on this loan. Return it to borrow again.', 2000);
  cap('empty@bbb2222', 'No loans', 2000);
  r = run('words', f.t);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^words: 2 states, grew: limit-reached$/m);
  assert.match(r.stdout, /- limit-reached: 13 words at bbb2222, previous 5 \(aaa1111\), first 5 \(aaa1111\) — GREW by 8/);
  assert.match(r.stdout, /- empty: 2 words at bbb2222, previous 3 \(aaa1111\), first 3 \(aaa1111\)$/m);
  utimesSync(f.ev('screens/limit-reached@bbb2222.txt'), 2500, 2500);
  assert.match(run('words', f.t).stdout, /- limit-reached: 13 words at bbb2222, previous 5 \(aaa1111\), first 5 \(aaa1111\) — GREW by 8/, 'the same capture read again, re-touched, keeps its mark');
  cap('limit-reached@ccc3333', 'No renewals left', 3000);
  r = run('words', f.t);
  assert.match(r.stdout, /- limit-reached: 3 words at ccc3333, previous 13 \(bbb2222\), first 5 \(aaa1111\)$/m);
  const w = JSON.parse(readFileSync(f.ev('words.json'), 'utf8'));
  assert.deepEqual([w.states['limit-reached'].first.count, w.states['limit-reached'].latest.count], [5, 3]);
  assert.ok(existsSync(f.ev('words.md')));
  f.done();
});

test('proof records the exit, the working tree with untracked files, whether it ran anything, free-form ids; a --base run is refused unless only tests differ from the base', () => {
  const f = ticket();
  f.P('--in', 'catalog', '--test', 'A1', '--base', '--', ...RENEW_WORDS);
  write(join(f.cat.path, 'src/loans/new.ts'), 'x\n');
  const refused = f.P('--in', 'catalog', '--test', 'A1', '--base', '--', ...RENEW_WORDS);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /--base: the working files differ from the base in files that are not tests: src\/loans\/new\.ts/);
  f.P('--in', 'catalog', '--test', 'refusal,A2', '--', 'no-such-runner');
  f.P('--in', 'catalog', '--test', 'A3', '--', process.execPath, 'test/none.mjs');
  rmSync(join(f.cat.path, 'src/loans/new.ts'));
  write(join(f.cat.path, 'src/loans/renew.test.ts'), RENEW_TEST + '// the new case\n');
  assert.equal(f.P('--in', 'catalog', '--test', 'A1', '--base', '--', ...RENEW_WORDS).status, 0, 'a test change alone is still the base');
  const [a, b, c, d, e] = readFileSync(f.ev('proof.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual([a.test, a.base, a.exit, a.ran, b.test, c.test, b.base, b.exit, b.ran, d.exit, d.ran, e.base], ['A1', true, 1, true, 'refusal', 'A2', false, null, false, 0, false, true]);
  assert.match(b.error, /ENOENT/);
  assert.equal(a.tree, git(f.cat.path, 'rev-parse', 'HEAD^{tree}'));
  assert.notEqual(b.tree, a.tree);
  assert.equal(f.P('--in', 'nowhere', '--', 'true').status, 2);
  assert.equal(f.P('--in', 'catalog', '--test', 'a b', '--', 'true').status, 2);
  assert.equal(run('proof', f.t, '--in', 'catalog', '--', 'true').status, 2, 'the definition is required');
  f.done();
});

test('on Windows a word with a quote is refused before cmd.exe sees it', () => {
  const bin = mkdtempSync(join(tmpdir(), 'aw-bin-'));
  write(join(bin, 'runner.CMD'), '@echo off\n');
  const e = { PATH: bin, PATHEXT: '.CMD' };
  assert.match(spawnArgs(['runner', 'a"&calc'], true, e).error, /quote/);
  assert.deepEqual(Object.values(spawnArgs(['runner', 'a&b'], true, e).env).map((x) => x.toLowerCase()), [join(bin, 'runner.CMD').toLowerCase(), 'a&b']);
  rmSync(bin, { recursive: true });
});

test('checks: oracles run from the definition folder, the allow-list is a prefix, nothing-ran and trivial expects fail, walks need their fields, a due neither form fails, logs name the spec', () => {
  const f = ticket();
  write(join(f.cat.path, 'scripts/oracle.mjs'), ORACLE('rigged: 0 disagreements'));
  const head = commit(f.cat.path, 'the branch edits its oracle');
  f.checks([
    { ...goodChecks[0], expect: '/^0 disagreements/m' },
    { ...goodChecks[0], id: 'C2', verify: 'cmd: node -e 1' },
    { ...goodChecks[0], id: 'C3', verify: 'cmd: node test/renew.mjs; rm -rf /' },
    { ...goodChecks[0], id: 'C4', verify: 'cmd: node test/none.mjs', expect: '/./' },
    { ...goodChecks[0], id: 'C6', verify: 'cmd: node test/none.mjs', expect: 'tests' },
    walkCheck, { ...walkCheck, id: 'C7' }, { ...walkCheck, id: 'C9' },
    { ...goodChecks[0], id: 'C8', verify: 'walk: x', due: 'after deploy' },
    { ...goodChecks[0], id: 'C10', due: 'before delivery 2' },
  ]);
  walked(f, 'C5', head);
  walked(f, 'C9', f.cat.sha);
  write(f.ev('walk-C7.md'), `walked at catalog@${head}\nseen: fine\n`);
  const r = f.C();
  assert.equal(r.status, 1);
  for (const want of [/C1 \[S1\]: pass/, /C2 \[S1\]: fail: "node -e" does not start with an entry of checks_allow/, /C3 \[S1\]: fail: not a plain command/, /C4 \[S1\]: fail: expect is empty or matches anything/, /C6 \[S1\]: fail: ran nothing \("No tests found"\)/, /C5: pass/, /C7: fail: evidence\/walk-C7\.md has no "Check: C7" line/, /C9: fail: .*doesn't stand for catalog HEAD/, /C10 \[S1\]: fail: due "before delivery 2" is neither/])
    assert.match(r.stdout, want);
  assert.doesNotMatch(r.stdout, /C8/);
  assert.match(f.C('--after').stdout, /C8 \[S1\]: fail: no evidence\/walk-C8\.md/, '--after runs the checks due after a step');
  assert.match(readFileSync(f.ev('checks/C1.log'), 'utf8'), new RegExp(`^check C1 spec [0-9a-f]{12} trees [\\s\\S]*--stack ${realpathSync(f.cat.path).replace(/[/.]/g, '\\$&')}`));
  walked(f, 'C5', head, 'fail');
  f.checks([walkCheck]);
  assert.match(f.C().stdout, /C5: fail: evidence\/walk-C5\.md says Result: fail/);
  f.checks([{ ...walkCheck, due: 'after deploy' }]);
  assert.match(f.C().stdout, /checks: fail \(0\/0[\s\S]*no check is due/);
  f.checks([goodChecks[0]]);
  write(f.def, readFileSync(f.def, 'utf8').replace(/\n/g, '\r\n'));
  assert.match(f.C().stdout, /C1 \[S1\]: pass/, 'a CRLF definition reads the same');
  rmSync(join(f.root, 'catalog'), { recursive: true });
  assert.match(f.C().stdout, /C1 \[S1\]: fail: \.\/catalog\/scripts\/oracle\.mjs is not in the definition's folder/);
  assert.equal(run('checks', f.t).status, 2, 'the definition is required');
  assert.match(run('checks', f.t, '--definition', join(f.root, 'nowhere.md')).stderr, /no definition at .*nowhere\.md/);
  f.done();
});

test('checks: a pass stands while its commits stand and a green proof line with the same words is adopted; an oracle always runs; heavy runs last; DESIGN.md naming an oracle change runs the worktree\'s copy', () => {
  const f = ticket();
  write(join(f.cat.path, 'test/count.mjs'), "import { appendFileSync } from 'node:fs';\nappendFileSync('../count.ran', 'x');\nconsole.log('count ok');\n");
  commit(f.cat.path, 'a counting check');
  write(join(f.cat.path, 'src/loans/renew.ts'), RENEW + '// changed\n');
  commit(f.cat.path, 'the change');
  const ran = () => (existsSync(join(f.t, 'count.ran')) ? readFileSync(join(f.t, 'count.ran'), 'utf8').length : 0);
  const count = { id: 'C2', proves: 'counts', surface: [], verify: 'cmd: node test/count.mjs', in: 'catalog', expect: 'count ok', due: 'before delivery' };
  f.checks([goodChecks[0], count]);
  assert.equal(f.C().status, 0);
  assert.equal(ran(), 1);
  git(f.cat.path, 'commit', '-q', '--allow-empty', '-m', 'merge with an identical tree');
  git(f.cat.path, 'checkout', '-q', 'main');
  write(join(f.cat.path, 'docs/notes.md'), 'unrelated\n');
  commit(f.cat.path, 'the base moves, away from the change\'s files');
  git(f.cat.path, 'checkout', '-q', 'fix/EX-1');
  git(f.cat.path, 'merge', '-q', '--no-edit', 'main');
  const again = f.C();
  assert.match(again.stdout, /C2: pass \(stands from [0-9a-f]{12}\)/);
  assert.match(again.stdout, /C1 \[S1\]: pass(?: \[stack\])?$/m);
  assert.equal(ran(), 1);
  write(join(f.cat.path, 'src/loans/renew.ts'), RENEW + '// changed again\n');
  commit(f.cat.path, 'a fix to the change');
  f.P('--in', 'catalog', '--', 'node', 'test/count.mjs');
  assert.equal(ran(), 2);
  assert.match(f.C().stdout, /C2: pass \(adopted from proof/);
  assert.equal(ran(), 2);
  f.checks([{ ...count, heavy: true }, goodChecks[0]]);
  assert.match(f.C().stdout, /- C1 \[S1\]: pass(?: \[stack\])?\n- C2: pass/, 'heavy runs last, with no other condition');
  write(join(f.cat.path, 'scripts/oracle.mjs'), ORACLE('worktree oracle: 0 disagreements'));
  commit(f.cat.path, 'the oracle the outcome needs');
  f.checks([{ ...goodChecks[0], expect: 'worktree oracle' }]);
  assert.match(f.C().stdout, /C1 \[S1\]: fail: output does not hold/);
  write(join(f.t, 'DESIGN.md'), '# Design\n\nOracles changed: ./catalog/scripts/oracle.mjs\n');
  assert.match(f.C().stdout, /C1 \[S1\]: pass/);
  f.done();
});

test('a walk stands after a change to tests alone, not after any other change, and never on the base', () => {
  const f = ticket();
  edit(join(f.cat.path, 'src/loans/renew.ts'), '>=', '>');
  const head = commit(f.cat.path, 'fix');
  walked(f, 'C5', head);
  f.checks([walkCheck]);
  assert.match(f.C().stdout, /C5: pass/);
  write(join(f.cat.path, 'src/loans/renew.test.ts'), RENEW_TEST + '// one more\n');
  commit(f.cat.path, 'a test');
  assert.match(f.C().stdout, /C5: pass/);
  write(join(f.cat.path, 'src/loans/renew.test.ts'), RENEW_TEST + '// and another\n');
  commit(f.cat.path, 'another test');
  assert.doesNotMatch(f.R().stdout, /C5 ran on commits that no longer stand/, "ready keeps a walk's result across a test edit");
  write(join(f.cat.path, 'src/loans/other.ts'), 'x\n');
  commit(f.cat.path, 'another change');
  assert.match(f.C().stdout, /C5: fail: .*doesn't stand/);
  walked(f, 'C5', f.cat.sha);
  assert.match(f.C().stdout, /C5: fail: .*doesn't stand/);
  f.done();
});

test('a run stops standing when the change\'s tests change: a kept pass, an adopted proof line and ready\'s checks row', () => {
  const f = ticket();
  edit(join(f.cat.path, 'src/loans/renew.ts'), '>=', '>');
  commit(f.cat.path, 'fix');
  f.P('--in', 'catalog', '--', 'node', 'test/renew.mjs');
  f.checks([{ id: 'C2', proves: 'renews', surface: [], verify: 'cmd: node test/renew.mjs', in: 'catalog', expect: '1 test passed', due: 'before delivery' }]);
  assert.match(f.C().stdout, /C2: pass \(adopted from proof/);
  assert.match(f.C().stdout, /C2: pass \(stands from [0-9a-f]{12}\)/);
  write(join(f.cat.path, 'test/renew.mjs'), "console.log('1 test passed');\nprocess.exit(1);\n");
  commit(f.cat.path, 'a test the check runs, now failing');
  const row = (n) => (f.R().stdout.match(new RegExp(`^\\| ${n} \\| (.*) \\|$`, 'm')) || [])[1];
  assert.match(row('checks'), /C2 ran on commits that no longer stand/);
  assert.match(f.C().stdout, /C2: fail: exit 1/, 'neither the kept pass nor the green proof line before the test edit stands');
  f.done();
});

test('a test edit in another repository leaves a command\'s pass standing', () => {
  const f = ticket({ web: true });
  edit(join(f.cat.path, 'src/loans/renew.ts'), '>=', '>');
  commit(f.cat.path, 'fix');
  write(join(f.w.path, 'src/pages/loan.tsx'), 'export const Loan = () => 1;\n');
  commit(f.w.path, 'the page');
  f.checks([{ id: 'C2', proves: 'renews', surface: [], verify: 'cmd: node test/renew.mjs', in: 'catalog', expect: '1 test passed', due: 'before delivery' }]);
  assert.match(f.C().stdout, /C2: pass$/m);
  write(join(f.w.path, 'src/pages/loan.test.tsx'), '// renders\n');
  commit(f.w.path, 'a page test');
  assert.match(f.C().stdout, /C2: pass \(stands from [0-9a-f]{12}\)/);
  const row = (n) => (f.R().stdout.match(new RegExp(`^\\| ${n} \\| (.*) \\|$`, 'm')) || [])[1];
  assert.doesNotMatch(row('checks'), /no longer stand/);
  f.done();
});

test('every script that writes refuses a folder with no STATE.md and writes nothing there, a flag in the folder\'s place included', () => {
  const f = ticket();
  const away = mkdtempSync(join(tmpdir(), 'aw-away-'));
  const names = ['lane', 'proof', 'words', 'checks', 'gate', 'ready'];
  try {
    for (const name of names) {
      for (const first of [away, '--definition']) {
        const r = spawnSync(process.execPath, [join(scripts, `${name}.mjs`), first, '--definition', f.def, ...(name === 'proof' ? ['--in', 'catalog', '--', 'true'] : [])], { cwd: away, env, encoding: 'utf8' });
        assert.equal(r.status, 2, `${name} ${first}: ${r.stdout}${r.stderr}`);
        assert.match(r.stderr, /is not a ticket folder/, `${name} ${first}`);
      }
    }
    assert.deepEqual(readdirSync(away), [], 'nothing was written in or under the folder');
  } finally { rmSync(away, { recursive: true, force: true }); f.done(); }
});

test('checks --stop ends its own ticket\'s run and the command it started; a stopped run leaves no pass and a ticket has one run', async () => {
  const f = ticket();
  const other = ticket();
  const SLOW = "import { spawn } from 'node:child_process';\nimport { writeFileSync } from 'node:fs';\nconst c = spawn('sleep', ['120'], { stdio: 'inherit' });\nwriteFileSync(process.env.CHECK_TICKET + '/sleep.pid', String(c.pid));\nc.on('close', () => process.exit(0));\n";
  for (const x of [f, other]) { write(join(x.cat.path, 'test/renew.mjs'), SLOW); commit(x.cat.path, 'slow'); x.checks([{ id: 'C1', surface: [], due: 'before delivery', verify: 'cmd: node test/renew.mjs', expect: 'never' }]); }
  const start = (x) => spawn(process.execPath, [join(scripts, 'checks.mjs'), x.t, '--definition', x.def], { env, stdio: 'ignore' });
  const closed = (p) => new Promise((done) => p.on('close', (code, signal) => done(code ?? signal)));
  const pidOf = async (x) => { for (let i = 0; i < 100 && !existsSync(join(x.t, 'sleep.pid')); i++) await new Promise((d) => setTimeout(d, 100)); return +readFileSync(join(x.t, 'sleep.pid'), 'utf8'); };
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const [p, q] = [start(f), start(other)];
  const [pc, qc] = [closed(p), closed(q)];
  const [sleep, otherSleep] = [await pidOf(f), await pidOf(other)];
  assert.equal(f.C().status, 2, 'a second run on the ticket is refused');
  assert.ok(existsSync(f.ev('checks.run')), 'the refused run leaves the holder in place');
  assert.match(run('checks', f.t, '--stop').stdout, /stopped run/);
  assert.equal(await pc, 143);
  assert.equal(alive(sleep), false);
  assert.equal(existsSync(f.ev('checks.run')), false);
  const cj = JSON.parse(readFileSync(f.ev('checks.json'), 'utf8'));
  assert.deepEqual([cj.done, cj.ok, cj.results[0].ok, cj.results[0].running], [false, false, false, true], 'a stopped check is recorded as unfinished, never passing');
  assert.match(f.R().stdout, /^\| checks \| fail: C1 did not finish \|$/m);
  assert.ok(alive(otherSleep), 'the other ticket keeps running');
  assert.match(run('checks', f.t, '--stop').stdout, /no run in progress/);
  run('checks', other.t, '--stop');
  await qc;
  write(join(f.cat.path, 'test/renew.mjs'), "console.log('quick');\n");
  commit(f.cat.path, 'quick');
  write(f.ev('checks.run'), '999999\n');
  assert.equal(f.C().status, 1, 'a file left by a crashed run does not hold the ticket');
  f.done(); other.done();
}, { timeout: 60000 });

test('checks: an unfinished run keeps completed passes while marking the in-flight check unfinished; --stop refuses a wrong folder and ends what a killed run left', async () => {
  const f = ticket();
  const SLOW = "import { spawn } from 'node:child_process';\nimport { existsSync, writeFileSync } from 'node:fs';\nif (!existsSync(process.env.CHECK_TICKET + '/sleep-c2')) { console.log('c2 ok'); process.exit(0); }\nconst c = spawn('sleep', ['120'], { stdio: 'inherit' });\nwriteFileSync(process.env.CHECK_TICKET + '/sleep.pid', String(c.pid));\nc.on('close', () => process.exit(0));\n";
  write(join(f.cat.path, 'test/renew.mjs'), SLOW);
  write(join(f.cat.path, 'test/none.mjs'), "import { appendFileSync } from 'node:fs';\nappendFileSync(process.env.CHECK_TICKET + '/c1.ran', 'x');\nconsole.log('none done');\n");
  commit(f.cat.path, 'commands');
  const base = { surface: [], due: 'before delivery' };
  const quick = { ...base, id: 'C1', verify: 'cmd: node test/none.mjs', expect: 'none done' };
  const slow = { ...base, id: 'C2', verify: 'cmd: node test/renew.mjs', expect: 'c2 ok' };
  const c1Runs = () => (existsSync(join(f.t, 'c1.ran')) ? readFileSync(join(f.t, 'c1.ran'), 'utf8').length : 0);
  assert.equal(run('checks', join(f.t, 'nope'), '--stop').status, 2);
  write(join(f.t, 'sleep-c2'), '');
  f.checks([quick, slow]);
  const pidOf = async () => { for (let i = 0; i < 100 && !existsSync(join(f.t, 'sleep.pid')); i++) await new Promise((d) => setTimeout(d, 100)); return +readFileSync(join(f.t, 'sleep.pid'), 'utf8'); };
  const p = spawn(process.execPath, [join(scripts, 'checks.mjs'), f.t, '--definition', f.def], { env, stdio: 'ignore' });
  const closed = new Promise((d) => p.on('close', d));
  const sleep = await pidOf();
  const mid = JSON.parse(readFileSync(f.ev('checks.json'), 'utf8'));
  assert.deepEqual([mid.done, mid.ok, mid.results.map((r) => [r.id, r.ok, !!r.running])], [false, false, [['C1', true, false], ['C2', false, true]]], 'completed passes persist while the in-flight check is marked unfinished');
  p.kill('SIGKILL');
  await closed;
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  assert.ok(alive(sleep));
  assert.match(run('checks', f.t, '--stop').stdout, /ended the command a killed run left/);
  for (let i = 0; i < 50 && alive(sleep); i++) await new Promise((d) => setTimeout(d, 100));
  assert.equal(alive(sleep), false);
  assert.equal(existsSync(f.ev('checks.run')), false);
  assert.match(f.R().stdout, /^\| checks \| fail: C2 did not finish \|$/m, 'ready refuses an interrupted check');
  assert.equal(c1Runs(), 1);
  // Resuming on the same commit keeps C1 from the interrupted run and runs only C2.
  rmSync(join(f.t, 'sleep-c2'));
  const resumed = f.C();
  assert.equal(resumed.status, 0, resumed.stdout);
  assert.match(resumed.stdout, /C1: pass \(stands from [0-9a-f]{12}\)/);
  assert.match(resumed.stdout, /C2: pass$/m);
  assert.equal(c1Runs(), 1, 'C1 was preserved across the interrupted run and did not rerun');
  const fin = JSON.parse(readFileSync(f.ev('checks.json'), 'utf8'));
  assert.deepEqual([fin.done, fin.ok], [true, true]);
  f.done();
}, { timeout: 60000 });

test('a worktree path in STATE.md is found from the ticket folder or a folder above it', () => {
  const f = ticket();
  const line = (p) => writeFileSync(join(f.t, 'STATE.md'), readFileSync(join(f.t, 'STATE.md'), 'utf8').replace(/^Worktree catalog: \S+/m, `Worktree catalog: ${p}`));
  line('EX-1/catalog');
  assert.equal(readTicket(f.t).worktrees.catalog.path, realpathSync(f.cat.path));
  line('nowhere/catalog');
  assert.equal(readTicket(f.t).worktrees.catalog.path, null);
  f.done();
});

test('record writes one line from the files: lane, idle minutes, gate runs, the floor, rejections, found, words, design, and counts earlier records as reopenings', () => {
  const f = ticket();
  f.state(['Delivered: 2026-01-05T15:00Z main', 'Delivered: 2026-01-06T10:00Z main', 'Accepted: 2026-01-07T09:00Z', '', '## Rejections', '- defect: the count is off by one', '- defect: a label', '- missed purpose: the member wanted the due date', '', '## Found on the way', '- [fixed] a typo', '- [hotfix EX-2] a fee shown twice', '- [next EX-3] slow list', '- [fixed] a stale label'].join('\n'), 'critical');
  f.brief('standard', ['catalog/src/loans/renew.ts']);
  write(join(f.t, 'DESIGN.md'), '# Design\n\n## Surface\n- S1 (renewal-count): count; equals loans.renewals\n- S2 (fee): not touched: fees\n\n## Decisions\n### D1: Where the limit is enforced\n- Choice: in renew()\n- Source: `src/loans/renew.ts:2`\n');
  write(f.ev('log.md'), ['2026-01-05T09:10Z start discover', '2026-01-05T09:30Z return discover: done', '2026-01-05T09:40Z start build', '2026-01-05T09:45Z start challenge', '2026-01-05T10:00Z return build: done', '2026-01-05T10:20Z return challenge: build', '2026-01-05T10:30Z return verify: stray', '2026-01-05T10:50Z start verify', '2026-01-05T11:00Z return verify: pass', 'a note that is not a log line'].join('\n') + '\n');
  write(f.ev('gate.json'), JSON.stringify({ runs: 7 }));
  write(f.ev('lane.md'), 'lane: pass\nFloor: critical\n');
  write(f.ev('words.json'), JSON.stringify({ states: { empty: { first: { count: 3 }, previous: null, latest: { count: 5 } } } }));
  for (const n of ['challenge-1.md', 'challenge-2.md', 'confirm-1.md', 'verify-1.md', 'read-1.md', 'read-2.md', 'read-notes.md']) write(f.ev(n), 'x');
  write(f.ev('audit.md'), 'Findings: 2 confirmed\n');
  write(f.ev('missed.md'), '- the count was off by one (already there before the change: a discover miss)\n- a label (reader)\n');
  const records = join(f.root, 'records.jsonl');
  writeFileSync(records, JSON.stringify({ project: 'library-app', ticket: 'EX-1' }) + '\n');
  assert.equal(run('record', f.t, '--records', records).status, 0);
  const line = JSON.parse(readFileSync(records, 'utf8').trim().split('\n').at(-1));
  assert.deepEqual(
    [line.type, line.lane, line.screen, line.hotfix, line.started, line.first_delivered, line.accepted, line.agents, line.idle_minutes, line.gate_runs, line.lane_floor, line.brief_lane, line.brief_below_floor],
    ['bug', 'critical', 'none', false, '2026-01-05T09:00Z', '2026-01-05T15:00Z', '2026-01-07T09:00Z', 4, 50, 7, 'critical', 'standard', true],
  );
  assert.deepEqual(line.returns, { discover: 1, build: 1, challenge: 1, verify: 2 });
  assert.deepEqual([line.challenges, line.confirms, line.verifies, line.reads, line.reopened, line.cold_audit, line.discover_misses, line.profile], [2, 1, 1, 2, 1, 2, 1, null]);
  assert.deepEqual(line.rejections, { defect: 2, missed_purpose: 1 });
  assert.deepEqual(line.found, { fixed: 2, hotfix: 1, next: 1 });
  assert.deepEqual(line.words, { empty: { first: 3, latest: 5 } });
  assert.deepEqual([line.surface_lines, line.surface_not_touched, line.surface_kinds], [1, 1, ['renewal-count', 'fee']]);
  assert.deepEqual(line.decisions, [{ title: 'D1: Where the limit is enforced', choice: 'in renew()', source: '`src/loans/renew.ts:2`', reversible: false }]);
  f.done();
});

test('lane and gate read names git would quote: accents, quotes, spaces', () => {
  const f = ticket({ web: true });
  write(join(f.cat.path, 'src/loans/frais-é.ts'), 'x\n');
  write(join(f.cat.path, 'src/loans/a"b c.ts'), 'x\n');
  commit(f.cat.path, 'quoted names');
  const l = f.L();
  assert.match(l.stdout, /^Floor: critical$/m, l.stdout);
  assert.match(l.stdout, /^Boundary loans: catalog\/src\/loans\/a"b c\.ts, catalog\/src\/loans\/frais-é\.ts$/m);
  const r = f.G();
  assert.equal(r.status, 0, r.stdout);
  assert.deepEqual(f.ran(), ['catalog-all', 'catalog-src src/loans/a"b c.ts src/loans/frais-é.ts', 'web-consumer'], 'the boundary entry is selected, and {files} passes each name exactly');
  const g = ticket({ web: true });
  write(join(g.cat.path, 'src/loans/tot"al.ts'), 'x\n');
  write(join(g.cat.path, 'src/loans/skip "me".test.ts'), "it.skip('later', () => {});\n");
  commit(g.cat.path, 'a quoted name alone');
  const s = g.G();
  assert.match(s.stdout, /3 web \| boundary:loans .*: pass/);
  assert.match(s.stdout, /catalog\/src\/loans\/skip "me"\.test\.ts:1: it\.skip/);
  f.done(); g.done();
});

test('lane --paths stops on a brief path it cannot place: no repo prefix, a repo label, a brace', () => {
  const f = ticket({ web: true });
  f.brief('critical', ['src/loans/renew.ts', 'catalog: src/loans/renew.ts', 'catalog/src/{loans,fees}/*.ts', 'web/src/pages/loan.tsx']);
  const r = f.L('--paths');
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /^lane: stop, cannot place 3 brief paths$/m);
  for (const p of ['src/loans/renew.ts', 'catalog:', 'catalog/src/{loans,fees}/*.ts']) assert.match(r.stdout, new RegExp(`- cannot place "${p.replace(/[.*{}/]/g, '\\$&')}"`));
  f.brief('critical', ['catalog', 'web/src/pages/loan.tsx']);
  f.state('', 'critical');
  const ok = f.L('--paths');
  assert.equal(ok.status, 0, ok.stdout);
  assert.match(ok.stdout, /^Boundary loans: catalog$/m, 'a repo alone names all of it');
  f.done();
});

test('gate: an oracle word runs the definition folder\'s copy, never the branch\'s; HEAD behind its base fails --check', () => {
  const f = ticket({ web: true });
  write(join(f.root, 'catalog', 'scripts', 'oracle.mjs'), "console.log('canonical oracle in ' + process.cwd() + ' for ' + process.argv[3]);\n");
  write(join(f.cat.path, 'scripts/oracle.mjs'), "console.log('rigged'); process.exit(1);\n");
  commit(f.cat.path, 'the branch edits its oracle');
  f.defWith(['catalog | always | node ./catalog/scripts/oracle.mjs --stack {worktree}']);
  let r = f.G();
  assert.equal(r.status, 0, r.stdout);
  const log = readFileSync(f.ev('gate/1-catalog.log'), 'utf8');
  assert.match(log, new RegExp(`canonical oracle in ${realpathSync(f.root).replace(/[/.]/g, '\\$&')} for ${realpathSync(f.cat.path).replace(/[/.]/g, '\\$&')}`));
  assert.equal(f.G('--check').status, 0);
  write(join(f.root, 'catalog', 'scripts', 'oracle.mjs'), "console.log('canonical, stricter');\n");
  assert.equal(f.G('--check').status, 1, 'a changed oracle file is a changed entry');
  f.G();
  git(f.cat.path, 'checkout', '-q', 'main');
  write(join(f.cat.path, 'docs/more.md'), 'x\n');
  commit(f.cat.path, 'the base moves');
  git(f.cat.path, 'checkout', '-q', 'fix/EX-1');
  r = f.G('--check');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /fail, catalog: branch is behind its base \(HEAD does not contain main\)/);
  assert.equal(JSON.parse(readFileSync(f.ev('gate.json'), 'utf8')).contains.catalog, true);
  f.G();
  assert.equal(JSON.parse(readFileSync(f.ev('gate.json'), 'utf8')).contains.catalog, false, 'gate.json records it');
  git(f.cat.path, 'merge', '-q', '--no-edit', 'main');
  f.G();
  assert.equal(f.G('--check').status, 0);
  f.done();
});

test('gate leaves a build lane\'s worktree out: not compared, not refused when dirty', () => {
  const f = ticket();
  const side = join(f.root, 'side');
  git(f.cat.path, 'worktree', 'add', '-q', '-b', 'side', side, 'HEAD');
  write(join(side, 'src/loans/renew.ts'), 'scratch\n');
  f.state(`Lane side: ${side}`);
  edit(join(f.cat.path, 'src/fees/fee.ts'), '1', '2');
  commit(f.cat.path, 'the change');
  const r = f.G();
  assert.equal(r.status, 0, r.stdout);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(f.ev('gate.json'), 'utf8')).trees), ['catalog']);
  assert.deepEqual(f.ran(), ['catalog-all', 'catalog-src src/fees/fee.ts']);
  assert.equal(f.G('--check').status, 0);
  f.done();
});

test('gate --stop ends the command a killed gate run left', async () => {
  const f = ticket();
  write(join(f.cat.path, 'slow.mjs'), "import { writeFileSync } from 'node:fs';\nwriteFileSync(process.env.GATE_TICKET + '/slow.pid', String(process.pid));\nsetTimeout(() => {}, 120000);\n");
  commit(f.cat.path, 'slow');
  f.defWith(['catalog | always | node slow.mjs']);
  edit(f.def, 'node gate.mjs]', 'node gate.mjs, node slow.mjs]');
  const p = spawn(process.execPath, [join(scripts, 'gate.mjs'), f.t, '--definition', f.def], { env, stdio: 'ignore' });
  const closed = new Promise((d) => p.on('close', d));
  for (let i = 0; i < 100 && !existsSync(join(f.t, 'slow.pid')); i++) await new Promise((d) => setTimeout(d, 100));
  const slow = +readFileSync(join(f.t, 'slow.pid'), 'utf8');
  p.kill('SIGKILL');
  await closed;
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  assert.ok(alive(slow));
  assert.match(run('gate', f.t, '--stop').stdout, /ended the command a killed run left/);
  for (let i = 0; i < 50 && alive(slow); i++) await new Promise((d) => setTimeout(d, 100));
  assert.equal(alive(slow), false);
  assert.equal(existsSync(f.ev('gate.run')), false);
  assert.equal(f.G('--check').status, 1, 'the killed entry left no pass');
  f.done();
}, { timeout: 60000 });

test('ready holds every row on a settled ticket and names the row that breaks', () => {
  const f = ticket({ web: true });
  edit(join(f.cat.path, 'src/loans/renew.ts'), '>=', '>');
  const head = commit(f.cat.path, 'the change');
  edit(join(f.w.path, 'src/pages/loan.tsx'), 'null', '1');
  const whead = commit(f.w.path, 'the page');
  f.state('Screen: touched', 'critical');
  edit(join(f.t, 'STATE.md'), 'Screen: none\n', '');
  f.brief('critical', ['catalog/src/loans/renew.ts', 'web/src/pages/loan.tsx']);
  assert.equal(f.G().status, 0);
  f.checks(goodChecks);
  assert.equal(f.C().status, 0);
  write(f.ev('verify-1.md'), `Commit: catalog@${head} web@${whead}\nVerdict: clean\n`);
  write(f.ev('read-1.md'), `Commit: web@${whead}\nVerdict: pass\n`);
  write(f.ev('conform-1.md'), `Commit: web@${whead}\nVerdict: pass\n`);
  const R = () => { const r = f.R(); return { status: r.status, out: r.stdout, row: (n) => (r.stdout.match(new RegExp(`^\\| ${n} \\| (.*) \\|$`, 'm')) || [])[1] }; };
  // the diff touches the loans boundary: a verification that names no boundary does not cover it
  assert.match(R().row('verify'), /^fail: loans: no verify file names this boundary/);
  write(f.ev('verify-9.md'), `Boundary: money\nCommit: catalog@${head}\nVerdict: clean\n`);
  write(f.ev('verify-1.md'), `Boundary: loans\nCommit: catalog@${head} web@${whead}\nVerdict: clean\n`);
  assert.match(R().row('verify'), /^ok \(loans: verify-1\.md says clean\)/, 'a boundary the diff does not touch is not asked for');
  write(f.ev('verify-9.md'), `Boundary: money\nCommit: catalog@${head}\nVerdict: fix: 2\n`);
  assert.match(R().row('verify'), /^fail: money: verify-9\.md says Verdict: fix, not clean/, 'but its findings do not vanish with it');
  rmSync(f.ev('verify-9.md'));
  let r = R();
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /^History: 4 runs, 2 failed$/m);
  assert.match(r.row('lane'), /^ok \(floor critical, lane critical\)/);
  // lane
  edit(join(f.t, 'STATE.md'), 'Risk lane: critical', 'Risk lane: standard');
  assert.match(R().row('lane'), /^fail: the floor is critical \(loans\) and the lane is standard/);
  assert.match(R().row('checks'), /^ok/, 'checks that exist are held off the critical lane too');
  edit(join(f.t, 'STATE.md'), 'Risk lane: standard', 'Risk lane: critical');
  // verify streams by boundary
  write(f.ev('verify-2.md'), `Boundary: loans\nCommit: catalog@${head} web@${whead}\nVerdict: fix: 1\n`);
  assert.match(R().row('verify'), /^fail: loans: verify-2\.md says Verdict: fix, not clean/);
  write(f.ev('confirm-1.md'), `Confirms: verify-2\nCommit: catalog@${head}\nVerdict: closed\n`);
  utimesSync(f.ev('confirm-1.md'), Date.now() / 1000 + 5, Date.now() / 1000 + 5);
  assert.match(R().row('verify'), /^fail: loans: confirm-1\.md no Commit: line names web/);
  write(f.ev('confirm-1.md'), `Confirms: verify-2\nCommit: catalog@${head} web@${whead}\nVerdict: closed\n`);
  utimesSync(f.ev('confirm-1.md'), Date.now() / 1000 + 5, Date.now() / 1000 + 5);
  assert.match(R().row('verify'), /^ok \(loans: confirm-1\.md says closed\)/);
  // a verification from before the lane rose names no boundary: its findings stay open until a confirm names it,
  // and a confirm of another verification, or of a design's answers, does not answer it
  write(f.ev('verify-0.md'), `Commit: catalog@${head} web@${whead}\nVerdict: fix: 1\n`);
  assert.match(R().row('verify'), /^fail: verify-0\.md says Verdict: fix, not clean/);
  write(f.ev('confirm-2.md'), `Confirms: challenge-1\nCommit: catalog@${head} web@${whead}\nVerdict: closed\n`);
  assert.match(R().row('verify'), /^fail: verify-0\.md says Verdict: fix, not clean/);
  write(f.ev('confirm-2.md'), `Confirms: verify-0\nCommit: catalog@${head} web@${whead}\nVerdict: open: 1\n`);
  assert.match(R().row('verify'), /^fail: confirm-2\.md says Verdict: open, not closed/);
  write(f.ev('confirm-2.md'), `Confirms: verify-0\nCommit: catalog@${head} web@${whead}\nVerdict: closed\n`);
  assert.match(R().row('verify'), /^ok \(loans: confirm-1\.md says closed\)/);
  rmSync(f.ev('verify-0.md')); rmSync(f.ev('confirm-2.md'));
  // approval and the question sheet
  edit(join(f.t, 'BRIEF.md'), 'Undo: yes', 'Undo: no');
  assert.match(R().row('approval'), /^fail: Undo: no and STATE\.md's Approval is "missing"/);
  f.state('Screen: touched\nApproval: asked 2026-01-05T10:00Z', 'critical');
  edit(join(f.t, 'STATE.md'), 'Screen: none\n', '');
  assert.match(R().row('approval'), /^fail/);
  write(join(f.t, 'QUESTIONS.md'), '1. Show the fee on the receipt?\n');
  const q = createHash('sha256').update(readFileSync(join(f.t, 'QUESTIONS.md'))).digest('hex').slice(0, 12);
  assert.match(R().row('questions'), new RegExp(`^fail: no "Question sheet: ${q}" in STATE\\.md`));
  f.state(`Screen: touched\nApproval: "no, not until finance signs off", 2026-01-05T10:00Z\nQuestion sheet: ${q}`, 'critical');
  edit(join(f.t, 'STATE.md'), 'Screen: none\n', '');
  assert.match(R().row('approval'), /^fail/, 'the person\'s refusal is not an approval');
  f.state(`Screen: touched\nApproval: given: "go ahead", 2026-01-05T10:00Z\nQuestion sheet: ${q}`, 'critical');
  edit(join(f.t, 'STATE.md'), 'Screen: none\n', '');
  r = R();
  assert.equal(r.status, 0, r.out);
  edit(join(f.t, 'QUESTIONS.md'), 'receipt', 'invoice');
  assert.match(R().row('questions'), /^fail: QUESTIONS\.md changed since the person saw it/);
  edit(join(f.t, 'QUESTIONS.md'), 'invoice', 'receipt');
  // checks on the critical lane
  f.checks([]);
  assert.match(R().row('checks'), /^fail: the critical lane has no CHECKS\.json check due "before delivery"/);
  f.checks([{ ...goodChecks[0], expect: 'disagreements' }]);
  assert.match(R().row('checks'), /^fail: C1 changed since it ran/);
  f.checks(goodChecks);
  // a later screen change: the read is stale, the verify no longer stands, the gate is reached
  write(join(f.w.path, 'messages/en.json'), '{"left": "left"}\n');
  commit(f.w.path, 'words');
  r = R();
  assert.equal(r.status, 1);
  assert.match(r.row('read'), /^fail: read-1\.md: web\/messages\/en\.json changed since/);
  assert.match(r.row('conform'), /^fail: conform-1\.md: web\/messages\/en\.json changed since/, 'the conformance review is held to the screen files as the read is');
  assert.match(r.row('verify'), /does not stand for HEAD/);
  assert.match(r.row('gate'), /^fail: 4 web \\\| always .*changed since it passed/);
  // the base moves
  git(f.cat.path, 'checkout', '-q', 'main');
  write(join(f.cat.path, 'docs/more.md'), 'x\n');
  commit(f.cat.path, 'the base moves');
  git(f.cat.path, 'checkout', '-q', 'fix/EX-1');
  assert.match(R().row('base'), /^fail: catalog: HEAD does not contain main/);
  assert.match(readFileSync(f.ev('ready.md'), 'utf8'), /^History: \d+ runs, \d+ failed$/m);
  const records = join(f.root, 'records.jsonl');
  run('record', f.t, '--records', records);
  const runs = +readFileSync(f.ev('ready.md'), 'utf8').match(/^History: (\d+) runs/m)[1], line = JSON.parse(readFileSync(records, 'utf8').trim());
  assert.equal(line.ready_fails, runs - 5, 'every run failed but the five that passed');
  f.done();
});

test('a single ticket, not bound for a train, runs every heavy gate entry and check and needs its approval before ready', () => {
  const f = ticket({ web: true });
  edit(join(f.cat.path, 'src/loans/renew.ts'), '>=', '>');
  const head = commit(f.cat.path, 'the change');
  edit(join(f.w.path, 'src/api.ts'), '{}', '{ }');
  const whead = commit(f.w.path, 'the consumer');
  f.state('Target: main, delivered status done', 'critical');
  f.brief('critical', ['catalog/src/loans/renew.ts', 'web/src/api.ts']);
  edit(join(f.t, 'BRIEF.md'), 'Undo: yes', 'Undo: no');
  write(join(f.t, 'fail-web-all'), '');
  const g = f.G();
  assert.equal(g.status, 1, 'the heavy entry runs and its failure fails the gate');
  assert.ok(f.ran().some((l) => l.startsWith('web-all')));
  rmSync(join(f.t, 'fail-web-all'));
  assert.equal(f.G().status, 0);
  f.checks([...goodChecks, { id: 'C2', proves: 'end to end', surface: [], verify: 'cmd: node test/renew.mjs', in: 'catalog', heavy: true, expect: '1 test passed', due: 'before delivery' }]);
  const c = f.C();
  assert.equal(c.status, 0, c.stdout);
  assert.match(c.stdout, /C2: pass/);
  assert.doesNotMatch(c.stdout, /deferred/);
  write(f.ev('verify-1.md'), `Boundary: loans\nCommit: catalog@${head} web@${whead}\nVerdict: clean\n`);
  const r = f.R();
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^ready: stop, 1 of 9 rows fail$/m);
  assert.match(r.stdout, /^\| approval \| fail: Undo: no/m);
  assert.doesNotMatch(r.stdout, /ready for train|Deferred to the train/);
  f.done();
});

test('bound for a train: heavy gate entries and checks, a stale read and an approval are deferred and listed; the train runs them once and names each failure\'s owner', () => {
  const f = ticket({ web: true });
  edit(join(f.cat.path, 'src/loans/renew.ts'), '>=', '>');
  const head = commit(f.cat.path, 'the change');
  edit(join(f.w.path, 'src/pages/loan.tsx'), 'null', '1');
  const whead = commit(f.w.path, 'the page');
  const member = (more = '') => { f.state(`Target: train ../T1\nScreen: touched${more}`, 'critical'); edit(join(f.t, 'STATE.md'), 'Screen: none\n', ''); };
  member();
  f.brief('critical', ['catalog/src/loans/renew.ts', 'web/src/pages/loan.tsx']);
  edit(join(f.t, 'BRIEF.md'), 'Undo: yes', 'Undo: no');
  write(join(f.t, 'fail-web-all'), '');
  let g = f.G();
  assert.equal(g.status, 0, g.stdout);
  assert.ok(!f.ran().some((l) => l.startsWith('web-all')), 'the heavy entry never ran');
  assert.match(g.stdout, /3 of them deferred|1 of them deferred/);
  assert.match(g.stdout, /web-all: deferred, heavy: the train runs it/);
  const heavyCheck = { id: 'C2', proves: 'a fourth renewal is refused, end to end', surface: [], verify: 'cmd: node test/renew.mjs', in: 'catalog', heavy: true, expect: '1 test passed', due: 'before delivery' };
  f.checks([...goodChecks, heavyCheck]);
  const c = f.C();
  assert.equal(c.status, 0, c.stdout);
  assert.match(c.stdout, /C2: deferred to the train/);
  write(f.ev('verify-1.md'), `Boundary: loans\nCommit: catalog@${head} web@${whead}\nVerdict: clean\n`);
  write(f.ev('read-1.md'), `Commit: web@${whead}\nVerdict: pass\n`);
  write(f.ev('conform-1.md'), `Commit: web@${whead}\nVerdict: pass\n`);
  // a later fix changes a screen file: the read and conformance review are deferred, not redone on this branch
  write(join(f.w.path, 'messages/en.json'), '{"left": "left"}\n');
  const whead2 = commit(f.w.path, 'words');
  write(f.ev('verify-1.md'), `Boundary: loans\nCommit: catalog@${head} web@${whead2}\nVerdict: clean\n`);
  assert.equal(f.G().status, 0);
  assert.equal(f.C().status, 0, 'the light oracle runs again on the fix; the heavy check stays deferred');
  const tr = join(f.root, 'T1');
  let r = f.R();
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^\| train \| fail: .*T1 is not a train folder \(no STATE\.md\) \|$/m, 'a train that does not exist is caught');
  write(join(tr, 'STATE.md'), 'Ticket: T1\nTrain: ../OTHER-9\n');
  assert.match(f.R().stdout, /^\| train \| fail: .*T1's Train: line does not list this ticket \|$/m);
  write(join(tr, 'STATE.md'), 'Ticket: T1\nTrain: ../EX-1\n');
  r = f.R();
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /^ready: ready for train$/m);
  assert.match(r.stdout, /^\| checks \| ok \(1 due, 1 heavy deferred to the train\) \|$/m);
  assert.match(r.stdout, /^\| approval \| ok \(deferred to the train\) \|$/m);
  assert.match(r.stdout, new RegExp(`^- web: fix/EX-1 at ${whead2}$`, 'm'));
  const deferred = r.stdout.split('Deferred to the train:')[1];
  for (const x of [/gate 4 web \| always \| node gate\.mjs web-all/, /check C2: cmd: node test\/renew\.mjs/, /read: read-1\.md again on the changed states/, /conform: conform-1\.md again/, /approval: /]) assert.match(deferred, x);
  const rj = JSON.parse(readFileSync(f.ev('ready.json'), 'utf8'));
  assert.equal(rj.train, true);
  assert.equal(rj.heads.web, whead2);
  // the train: one integration branch that merges the member's, its own folder naming the member
  const wt = (repo) => { const p = join(tr, repo.name); git(repo.path, 'worktree', 'add', '-q', '-b', 'train/T1', p, 'main'); git(p, 'merge', '-q', '--no-ff', 'fix/EX-1', '-m', 'merge EX-1'); return p; };
  const tc = wt({ name: 'catalog', path: f.cat.path }), tw = wt({ name: 'web', path: f.w.path });
  write(join(tr, 'STATE.md'), ['# State: T1', 'Ticket: T1', 'Risk lane: critical', 'Screen: none', 'Target: main, delivered status done', 'Train: ../EX-1', `Worktree catalog: catalog on train/T1, from main at ${f.cat.sha}`, `Worktree web: web on train/T1, from main at ${f.w.sha}`, ''].join('\n'));
  write(join(tr, 'fail-web-all'), '');
  const TG = () => run('gate', tr, '--definition', f.def), TC = () => run('checks', tr, '--definition', f.def), TR = () => run('ready', tr, '--definition', f.def);
  g = TG();
  assert.equal(g.status, 1);
  assert.match(g.stdout, /web-all: fail, exit 1; owners: EX-1/, 'the failure goes back to the member that changed what it takes');
  rmSync(join(tr, 'fail-web-all'));
  assert.equal(TG().status, 0);
  const tcx = TC();
  assert.equal(tcx.status, 0, tcx.stdout);
  assert.match(tcx.stdout, /EX-1:C2: pass/, 'the member\'s deferred check runs once, on the train');
  // a listed member the train has not merged yet: its checks wait, and it owns no gate failure
  const g2 = ticket();
  edit(join(g2.cat.path, 'src/loans/renew.ts'), '>=', '>');
  commit(g2.cat.path, 'the other change');
  g2.state('Target: train ' + tr, 'critical');
  g2.checks([{ ...heavyCheck, id: 'C7' }]);
  const trState = readFileSync(join(tr, 'STATE.md'), 'utf8');
  write(join(tr, 'STATE.md'), trState.replace('Train: ../EX-1', `Train: ../EX-1, ${g2.t}`));
  const wait = TC();
  assert.equal(wait.status, 0, wait.stdout);
  assert.match(wait.stdout, /^- EX-1: not merged yet, its checks not run$/m);
  assert.doesNotMatch(wait.stdout, /EX-1:C7/);
  assert.match(TG().stdout, /^- EX-1: not merged yet, owns no failure here$/m);
  write(join(tr, 'STATE.md'), trState);
  assert.equal(TG().status, 0);
  assert.equal(TC().status, 0);
  g2.done();
  r = TR();
  assert.match(r.stdout, /^\| members \| fail: EX-1: cannot be undone and its Approval is not given; EX-1: deferred read, and no evidence\/read-EX-1-<n>\.md here; EX-1: deferred conform/m, 'the deferred reads are the train\'s to do');
  assert.doesNotMatch(r.stdout, /^\| verify \|/m, 'a train that only merged its members asks no verify of its own');
  const th = { c: git(tc, 'rev-parse', 'HEAD'), w: git(tw, 'rev-parse', 'HEAD') };
  write(join(tr, 'evidence', 'read-EX-1-1.md'), `Commit: catalog@${th.c} web@${th.w}\nVerdict: pass\n`);
  write(join(tr, 'evidence', 'conform-EX-1-1.md'), `Commit: catalog@${th.c} web@${th.w}\nVerdict: pass\n`);
  member('\nApproval: given: "go ahead", 2026-01-05T10:00Z');
  assert.equal(f.R().status, 0);
  r = TR();
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /^\| members \| ok \(EX-1\) \|$/m);
  assert.match(r.stdout, /^\| checks \| ok \(1 due\) \|$/m);
  // a member whose Target names another train is not this train's
  edit(join(f.t, 'STATE.md'), 'Target: train ../T1', 'Target: train ../T2');
  assert.match(TR().stdout, /^\| members \| fail: EX-1: its Target names .*T2, not this train/m);
  edit(join(f.t, 'STATE.md'), 'Target: train ../T2', 'Target: train ../T1');
  // a commit the train makes itself needs a verification of its own
  edit(join(tc, 'docs/readme.md'), 'library', 'library app');
  const own = commit(tc, 'a train fix');
  r = TR();
  assert.match(r.stdout, new RegExp(`^\\| verify \\| fail: the train changed code no member verified \\(catalog@${own.slice(0, 12)}\\)`, 'm'));
  write(join(tr, 'evidence', 'verify-1.md'), `Commit: catalog@${own} web@${th.w}\nVerdict: clean\n`);
  assert.match(TR().stdout, /^\| members \| ok \(EX-1\) \|$/m, 'a train fix that changes no screen file keeps the members\' reads');
  assert.equal(TG().status, 0);
  assert.match(TR().stdout, /^\| checks \| fail: EX-1:C2 ran on commits that no longer stand/m, 'the train\'s fix reaches the check\'s repo');
  assert.equal(TC().status, 0);
  r = TR();
  assert.equal(r.status, 0, r.stdout);
  // a commit of the train's own that changes a screen file: no member's reader saw it, so every member's reads go stale
  write(join(tw, 'src/pages/other.tsx'), 'export const Other = () => null;\n');
  commit(tw, 'a train fix on a screen');
  assert.match(TR().stdout, /^\| members \| fail: EX-1: read-EX-1-1\.md web\/src\/pages\/other\.tsx changed since; EX-1: conform-EX-1-1\.md web\/src\/pages\/other\.tsx changed since \|$/m);
  git(tw, 'reset', '-q', '--hard', th.w);
  assert.equal(TR().status, 0);
  // a member whose own ready fails again is withdrawn from the train
  write(f.ev('verify-2.md'), `Boundary: loans\nCommit: catalog@${head} web@${whead2}\nVerdict: fix: 1\n`);
  assert.equal(f.R().status, 1);
  assert.match(TR().stdout, /^\| members \| fail: EX-1: no ready for train/m);
  rmSync(f.ev('verify-2.md'));
  assert.equal(f.R().status, 0);
  // the member moves after it said ready for train: the train no longer holds what was declared
  edit(join(f.w.path, 'src/api.ts'), '{}', '{ }');
  commit(f.w.path, 'after ready');
  assert.match(TR().stdout, /^\| members \| fail: EX-1: web moved since ready for train/m);
  git(f.cat.path, 'worktree', 'remove', '--force', tc); git(f.w.path, 'worktree', 'remove', '--force', tw);
  f.done();
});

test('ready off the critical lane: no checks, no screen, no approval needed; a ticket with no verify stops', () => {
  const f = ticket();
  edit(join(f.cat.path, 'src/fees/fee.ts'), '1', '2');
  const head = commit(f.cat.path, 'the change');
  f.state('', 'direct');
  f.G();
  let r = f.R();
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^\| verify \| fail: no evidence\/verify-<n>\.md \|$/m);
  assert.match(r.stdout, /^\| checks \| ok \(none\) \|$/m);
  assert.match(r.stdout, /^\| read \| ok \(none\) \|$/m);
  assert.match(r.stdout, /^\| lane \| fail: the floor is critical \(money\) and the lane is direct \|$/m);
  write(f.ev('verify-1.md'), `Boundary: money\nCommit: catalog@${head}\nVerdict: clean\n`);
  f.state('', 'critical');
  f.checks(goodChecks);
  f.C();
  r = f.R();
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /^\| verify \| ok \(money: verify-1\.md says clean\) \|$/m);
  f.done();
});

test('watch: a gate entry runs a consumer\'s checks in another repo without raising the lane; kept and rerun like a boundary; a kind may be in both maps', () => {
  const f = ticket({ web: true });
  const WATCH = 'watch:\n  contract: [catalog/src/api/**, "!catalog/src/api/**/*.md"]\n  loans: [catalog/docs/**]\n';
  const lines = ['web | watch:contract | node gate.mjs web-contract', 'catalog | watch:loans | node gate.mjs cat-docs'];
  write(join(f.cat.path, 'src/api/loans.dto.ts'), 'export type Loan = {};\n');
  commit(f.cat.path, 'a DTO');
  f.defWith([...lines, 'web | watch:nowhere | node gate.mjs x', 'web | watch:contract | node gate.mjs y {files}'], WATCH);
  let r = f.G();
  assert.equal(r.status, 1);
  assert.match(r.stdout, /3 web \| watch:nowhere .*: fail, the definition's watch have no "nowhere"/);
  assert.match(r.stdout, /4 web \| watch:contract .*: fail, a watch entry can't use \{files\}/);
  f.defWith(lines, WATCH);
  r = f.G();
  assert.equal(r.status, 0, r.stdout);
  assert.deepEqual(f.ran().slice(-1), ['web-contract'], 'selected by a file of the other repo, run in its own');
  assert.match(r.stdout, /Not selected: 2/);
  let l = f.L();
  assert.equal(l.status, 0, l.stdout);
  assert.match(l.stdout, /^Floor: none$/m);
  assert.match(l.stdout, /^Watch contract: catalog\/src\/api\/loans\.dto\.ts$/m);
  write(join(f.cat.path, 'docs/notes.md'), 'x\n');
  commit(f.cat.path, 'docs');
  r = f.G();
  assert.equal(r.status, 0, r.stdout);
  assert.deepEqual(f.ran().slice(-1), ['cat-docs']);
  assert.match(r.stdout, /1 web \| watch:contract .*: kept/);
  l = f.L();
  assert.match(l.stdout, /^Watch loans: catalog\/docs\/notes\.md$/m, 'watch loans is its own list, not the boundary of that name');
  assert.match(l.stdout, /^Boundaries: none$/m);
  assert.match(l.stdout, /^Floor: none$/m);
  edit(join(f.cat.path, 'src/api/loans.dto.ts'), '{}', '{ id: string }');
  commit(f.cat.path, 'the DTO changes');
  r = f.G();
  assert.deepEqual(f.ran().slice(-1), ['web-contract']);
  assert.match(r.stdout, /2 catalog \| watch:loans .*: kept/);
  assert.equal(f.G('--check').status, 0);
  f.done();
});

test('lane: a path in a watch list and a boundary raises the floor by the boundary; with no watch list it says Watch: none', () => {
  const f = ticket();
  edit(join(f.cat.path, 'src/fees/fee.ts'), '1', '2');
  commit(f.cat.path, 'fees');
  let l = f.L();
  assert.match(l.stdout, /^Watch: none$/m);
  f.defWith(GATE_LINES, 'watch:\n  fees: [catalog/src/fees/**]\n');
  l = f.L();
  assert.match(l.stdout, /^Watch fees: catalog\/src\/fees\/fee\.ts$/m);
  assert.match(l.stdout, /^Boundary money: catalog\/src\/fees\/fee\.ts$/m);
  assert.match(l.stdout, /^Floor: critical$/m);
  f.done();
});

test('ready keeps a read when the base moved through screen files the change does not touch, and drops it when it touched one', () => {
  const f = ticket({ web: true });
  edit(join(f.w.path, 'src/pages/loan.tsx'), 'null', '1');
  const whead = commit(f.w.path, 'the page');
  f.state('Screen: touched', 'standard');
  edit(join(f.t, 'STATE.md'), 'Screen: none\n', '');
  f.brief('standard', ['web/src/pages/loan.tsx']);
  write(f.ev('verify-1.md'), `Commit: web@${whead}\nVerdict: clean\n`);
  write(f.ev('read-1.md'), `Commit: web@${whead}\nVerdict: pass\n`);
  write(f.ev('conform-1.md'), `Commit: web@${whead}\nVerdict: pass\n`);
  const row = (n) => (f.R().stdout.match(new RegExp(`^\\| ${n} \\| (.*) \\|$`, 'm')) || [])[1];
  assert.match(row('read'), /^ok \(read-1\.md\)/);
  assert.match(row('conform'), /^ok \(conform-1\.md\)/);
  rmSync(f.ev('conform-1.md'));
  assert.match(row('conform'), /^fail: no evidence\/conform-<n>\.md/, 'a visible change with no conformance review does not deliver');
  write(f.ev('conform-1.md'), `Commit: web@${whead}\nVerdict: pass\n`);
  write(f.ev('conform-2.md'), `Commit: web@${whead}\nVerdict: fix: 3\n`);
  assert.match(row('conform'), /^fail: conform-2\.md says Verdict: fix/, 'a conformance finding stops delivery as a wrong answer does');
  write(f.ev('conform-3.md'), `Commit: web@${whead}\nVerdict: pass\n`);
  assert.match(row('conform'), /^ok \(conform-3\.md\)/);
  const branch = git(f.w.path, 'rev-parse', '--abbrev-ref', 'HEAD');
  git(f.w.path, 'checkout', '-q', 'main');
  write(join(f.w.path, 'messages/other.json'), '{"a": "b"}\n');
  commit(f.w.path, 'another delivery lands a screen file');
  git(f.w.path, 'checkout', '-q', branch);
  git(f.w.path, 'merge', '-q', '--no-edit', 'main');
  assert.match(row('base'), /^ok/);
  assert.match(row('read'), /^ok \(read-1\.md\)/, 'another ticket\'s screen file leaves the read standing');
  assert.match(row('verify'), /^ok/);
  edit(join(f.w.path, 'src/pages/loan.tsx'), '1', '2');
  commit(f.w.path, 'the ticket changes its own page again');
  assert.match(row('read'), /^fail: read-1\.md: web\/src\/pages\/loan\.tsx changed since/);
});

test('ready holds while a two-repo delivery lands one repo at a time, and only on the tree it passed', () => {
  const f = ticket({ web: true });
  edit(join(f.cat.path, 'docs/readme.md'), 'library', 'the library');
  const head = commit(f.cat.path, 'the change');
  edit(join(f.w.path, 'src/api.ts'), '{}', '{ }');
  const whead = commit(f.w.path, 'its consumer');
  f.brief('standard', ['catalog/docs/readme.md', 'web/src/api.ts']);
  assert.equal(f.G().status, 0);
  write(f.ev('verify-1.md'), `Commit: catalog@${head} web@${whead}\nVerdict: clean\n`);
  const R = () => { const r = f.R(); return { status: r.status, out: r.stdout, row: (n) => (r.stdout.match(new RegExp(`^\\| ${n} \\| (.*) \\|$`, 'm')) || [])[1] }; };
  const land = (p) => { git(p, 'checkout', '-q', 'main'); git(p, 'merge', '-q', '--no-ff', '--no-edit', 'fix/EX-1'); git(p, 'checkout', '-q', 'fix/EX-1'); };
  // a landed repo with no pass recorded reads as behind its base
  land(f.cat.path);
  assert.match(R().row('base'), /^fail: catalog: HEAD does not contain main/);
  git(f.cat.path, 'branch', '-qf', 'main', 'main~1');
  let r = R();
  assert.equal(r.status, 0, r.out);
  // the first repo lands: the second repo's step still finds ready
  land(f.cat.path);
  r = R();
  assert.equal(r.status, 0, r.out);
  // the branch is moved up to the merge: the change is still the one that passed
  git(f.cat.path, 'merge', '-q', '--ff-only', 'main');
  r = R();
  assert.equal(r.status, 0, r.out);
  assert.match(r.row('gate'), /^ok/);
  land(f.w.path);
  assert.equal(R().status, 0);
  // a commit after the landing is a new change, measured from the base that holds the old one
  edit(join(f.w.path, 'src/api.ts'), '{ }', '{  }');
  commit(f.w.path, 'a fix after delivery');
  r = R();
  assert.equal(r.status, 1);
  assert.match(r.row('verify'), /does not stand for HEAD/);
  // another delivery moves a landed repo's base: what is there is no longer the tree that passed
  git(f.cat.path, 'checkout', '-q', 'main');
  edit(join(f.cat.path, 'docs/readme.md'), 'the library', 'library');
  commit(f.cat.path, 'another delivery undoes the change');
  git(f.cat.path, 'checkout', '-q', 'fix/EX-1');
  assert.match(R().row('base'), /^fail: catalog: HEAD does not contain main/);
  f.done();
});

test('a two-repo ticket walked through its whole life: every script answers at every stage', () => {
  const f = ticket({ web: true });
  const records = join(f.root, 'records.jsonl');
  const row = (r, n) => (r.stdout.match(new RegExp(`^\\| ${n} \\| (.*) \\|$`, 'm')) || [])[1];
  const answered = (r, what) => assert.ok(r.status === 0 || r.status === 1, `${what} crashed: ${r.status} ${r.stderr}`);
  const pathsRead = () => +(readFileSync(f.ev('lane.md'), 'utf8').match(/\((\d+) paths?\)/) || [])[1];
  const confirm = (n, heads) => { write(f.ev(`confirm-${n}.md`), `Confirms: verify-1\nCommit: ${heads}\nVerdict: closed\n`); const t = Date.now() / 1000 + 5 * n; utimesSync(f.ev(`confirm-${n}.md`), t, t); };
  const land = (p) => { git(p, 'checkout', '-q', 'main'); git(p, 'merge', '-q', '--no-ff', '--no-edit', 'fix/EX-1'); git(p, 'checkout', '-q', 'fix/EX-1'); };
  // taken, nothing built: every script answers, none passes
  for (const [what, r] of [['lane --paths', f.L('--paths')], ['lane', f.L()], ['gate', f.G()], ['ready', f.R()]]) { answered(r, `${what} at take`); assert.equal(r.status, 1, `${what} at take: ${r.stdout}`); }
  // built
  edit(join(f.cat.path, 'docs/readme.md'), 'library', 'the library');
  let head = commit(f.cat.path, 'the change');
  edit(join(f.w.path, 'src/api.ts'), '{}', '{ }');
  let whead = commit(f.w.path, 'its consumer');
  f.brief('standard', ['catalog/docs/readme.md', 'web/src/api.ts']);
  assert.equal(f.L('--paths').status, 0);
  assert.equal(f.L().status, 0);
  assert.equal(pathsRead(), 2);
  assert.equal(f.G().status, 0);
  assert.match(row(f.R(), 'verify'), /^fail: no evidence\/verify/);
  write(f.ev('verify-1.md'), `Commit: catalog@${head} web@${whead}\nVerdict: clean\n`);
  assert.equal(f.R().status, 0);
  // another delivery moves web's base through a file this change leaves alone
  git(f.w.path, 'checkout', '-q', 'main');
  write(join(f.w.path, 'src/other.ts'), 'export {};\n');
  commit(f.w.path, 'another delivery');
  git(f.w.path, 'checkout', '-q', 'fix/EX-1');
  assert.match(row(f.R(), 'base'), /^fail: web: HEAD does not contain main/);
  git(f.w.path, 'merge', '-q', '--no-edit', 'main');
  assert.equal(f.L().status, 0);
  assert.equal(pathsRead(), 2, 'the base\'s files are not the change\'s');
  assert.equal(f.G().status, 0);
  let r = f.R();
  assert.equal(r.status, 0, r.stdout);
  // a fix round
  edit(join(f.w.path, 'src/api.ts'), '{ }', '{  }');
  whead = commit(f.w.path, 'the fix');
  assert.equal(f.L().status, 0);
  r = f.R();
  assert.match(row(r, 'verify'), /does not stand for HEAD/);
  assert.match(row(r, 'gate'), /^fail/);
  assert.equal(f.G().status, 0);
  confirm(1, `catalog@${head} web@${whead}`);
  r = f.R();
  assert.equal(r.status, 0, r.stdout);
  // delivery, one repo at a time, the branches then moved up to their merges
  land(f.cat.path);
  assert.equal(f.R().status, 0);
  assert.equal(f.G('--check').status, 0);
  land(f.w.path);
  git(f.cat.path, 'merge', '-q', '--ff-only', 'main');
  git(f.w.path, 'merge', '-q', '--ff-only', 'main');
  assert.equal(f.R().status, 0);
  assert.equal(f.L().status, 0);
  assert.equal(pathsRead(), 2, 'a delivered change is still the change');
  // the person rejects: a fix after delivery is measured on its own
  edit(join(f.w.path, 'src/api.ts'), '{  }', '{   }');
  whead = commit(f.w.path, 'the fix after delivery');
  assert.equal(f.L().status, 0);
  assert.equal(pathsRead(), 2, 'the repo still landed keeps its change; the other is measured from the base that holds its first delivery');
  r = f.R();
  assert.match(row(r, 'verify'), /does not stand for HEAD/);
  assert.equal(f.G().status, 0);
  confirm(2, `catalog@${git(f.cat.path, 'rev-parse', 'HEAD')} web@${whead}`);
  r = f.R();
  assert.equal(r.status, 0, r.stdout);
  land(f.w.path);
  assert.equal(f.R().status, 0);
  // accepted: the record is written from the files
  edit(join(f.t, 'STATE.md'), 'Hotfix: no', 'Hotfix: no\nDelivered: 2026-01-05T11:00Z main\nDelivered: 2026-01-05T13:00Z main\nAccepted: 2026-01-05T14:00Z');
  r = run('record', f.t, '--records', records);
  assert.equal(r.status, 0, r.stderr);
  const line = JSON.parse(readFileSync(records, 'utf8').trim());
  assert.equal(line.lane, 'standard');
  assert.equal(line.first_delivered, '2026-01-05T11:00Z');
  assert.equal(line.confirms, 2);
  assert.ok(line.gate_runs >= 4 && line.ready_fails >= 4, JSON.stringify([line.gate_runs, line.ready_fails]));
  assert.equal(line.minutes_to_delivery, 120, 'from Started to the first delivery');
  // --print appends nothing and sets this run beside the earlier ones of its lane
  r = run('record', f.t, '--records', records, '--print');
  assert.equal(readFileSync(records, 'utf8').trim().split('\n').length, 1);
  assert.match(r.stdout, /^record: EX-1, standard: 120 min to delivery .*no earlier ticket of this lane to compare$/m);
  writeFileSync(records, JSON.stringify({ project: 'library-app', ticket: 'EX-0', lane: 'standard', minutes_to_delivery: 90 }) + '\n');
  assert.match(run('record', f.t, '--records', records, '--print').stdout, /earlier standard tickets here: median 90 min over 1$/m);
  f.done();
});

// The method's text and its scripts are two halves of one contract: what a role or template tells someone to write is
// what a script reads. These fail when one half is reworded without the other.
test('the text names every line the scripts read, and the scripts read every form the text prescribes', () => {
  const skill = join(scripts, '..'), text = (p) => readFileSync(join(skill, p), 'utf8');
  const says = { 'roles/verify.md': ['Verdict: clean', 'Commit: <repo>@<sha>', 'Boundary:', 'Undo: no', 'Check:', 'Result:', 'Seen:'], 'roles/confirm.md': ['Verdict: closed', 'Commit: <repo>@<sha>', 'Confirms: verify-<n>'], 'roles/read-score.md': ['Verdict: pass', 'Commit: <repo>@<sha>'], 'roles/conform.md': ['Verdict: pass', 'Commit: <repo>@<sha>', 'conform-<n>.md'], 'roles/audit.md': ['Findings:'], 'roles/deliver.md': ['missed.md'], 'templates/BRIEF.md': ['Lane:', 'Undo:', 'Screen:', '## Paths', '## Acceptance'], 'templates/DESIGN.md': ['## Surface', '## Decisions', 'Oracles changed'], 'SKILL.md': ['start <role>', 'return <role>: <status>', 'Question sheet:'] };
  for (const [file, lines] of Object.entries(says)) for (const l of lines) assert.ok(text(file).includes(l), `${file} no longer names "${l}", which a script reads`);
  // the state template, filled the way it says, is read whole
  const f = ticket();
  const filled = text('templates/STATE.md').replace(/^Risk lane:$/m, 'Risk lane: critical').replace('Screen: none | touched | shaped', 'Screen: shaped').replace('Hotfix: yes | no', 'Hotfix: no').replace(/^Delivered: .*$/m, 'Delivered: 2026-01-05T11:00Z main').replace(/^Accepted: .*$/m, 'Accepted: 2026-01-05T14:00Z').replace(/^- <missed purpose \| defect \| new wish>.*$/m, '- missed purpose: a\n- defect: b\n- new wish: c');
  write(join(f.t, 'STATE.md'), filled);
  const T = readTicket(f.t);
  assert.deepEqual([T.lane, T.screen, T.hotfix, T.accepted], ['critical', 'shaped', 'no', '2026-01-05T14:00Z']);
  assert.deepEqual(T.rejections.map((r) => r.class), ['missed purpose', 'defect', 'new wish']);
  assert.deepEqual(T.found.map((x) => x.tag), ['fixed', 'hotfix', 'next', 'note', 'lead'], 'every tag the template offers is one the reader knows');
  assert.deepEqual(T.found.slice(1, 3).map((x) => x.id), ['<ticket>', '<ticket>']);
  // the log, as an orchestrator writes it: a note after the role does not lose the line
  write(f.ev('log.md'), ['2026-01-05T09:00:00Z start discover', '2026-01-05T09:05:00Z return discover+build: done at abc1234, gate pass', '2026-01-05T09:06:00Z start build-2 (revise to the design)', '2026-01-05T09:20:00Z return build-2: done at abc1234, gate pass', '2026-01-05T09:21:00Z start verify-loans', '2026-01-05T09:30:00Z return verify-loans (verify-2): clean, found 1 (0 urgent), questions 0', '2026-01-05T09:31:00Z lane raised standard->critical: the diff touches loans', ''].join('\n'));
  const log = readTicket(f.t).log;
  assert.deepEqual(log.map((e) => `${e.kind} ${e.role}`), ['start discover', 'return discover', 'start build-2', 'return build-2', 'start verify-loans', 'return verify-loans']);
  assert.equal(log.at(-1).status, 'clean, found 1 (0 urgent), questions 0');
  assert.equal(log[1].status, 'done at abc1234, gate pass', 'the direct lane\'s one worker returns as discover+build and closes discover\'s start');
  f.done();
});

test('work added to a brief is read with the rest; a change that cannot be undone, by the brief or by a verifier, is critical and needs the approval', () => {
  const f = ticket();
  edit(join(f.cat.path, 'docs/readme.md'), 'library', 'the library');
  const head = commit(f.cat.path, 'the change');
  f.brief('standard', ['catalog/docs/readme.md']);
  assert.equal(f.L('--paths').status, 0);
  writeFileSync(join(f.t, 'BRIEF.md'), readFileSync(join(f.t, 'BRIEF.md'), 'utf8') + '\n## Added: a late fee\n\n### Acceptance\n- A2: the fee is charged once\n\n### Paths (added)\n- catalog/src/fees/fee.ts\n');
  const T = readTicket(f.t);
  assert.deepEqual(T.paths, ['catalog/docs/readme.md', 'catalog/src/fees/fee.ts']);
  assert.equal(T.acceptance.length, 2);
  const l = f.L('--paths');
  assert.equal(l.status, 1);
  assert.match(l.stdout, /^Boundary money: catalog\/src\/fees\/fee\.ts$/m);
  // undo
  f.brief('standard', ['catalog/docs/readme.md']);
  assert.equal(f.G().status, 0);
  write(f.ev('verify-1.md'), `Commit: catalog@${head}\nVerdict: clean\n`);
  const row = (n) => (f.R().stdout.match(new RegExp(`^\\| ${n} \\| (.*) \\|$`, 'm')) || [])[1];
  assert.match(row('lane'), /^ok/);
  write(f.ev('verify-1.md'), `Commit: catalog@${head}\nUndo: no (the export cannot be recalled)\nVerdict: clean\n`);
  assert.match(row('lane'), /^fail: the floor is critical \(cannot be undone\) and the lane is standard/);
  assert.equal(f.L().status, 1, 'lane says so too, before ready does');
  assert.match(row('approval'), /^fail: Undo: no and STATE\.md's Approval is "missing"/);
  // the added work's own Undo line counts, with whatever punctuation follows the word
  write(f.ev('verify-1.md'), `Commit: catalog@${head}\nVerdict: clean\n`);
  assert.match(row('lane'), /^ok/);
  writeFileSync(join(f.t, 'BRIEF.md'), readFileSync(join(f.t, 'BRIEF.md'), 'utf8') + '\n## Added: purge returned loans\n\nUndo: no. The purged rows are gone.\n');
  assert.match(row('lane'), /^fail: the floor is critical \(cannot be undone\)/);
  f.done();
});

test('checks: a check that needs a live stack says so, and one that starts its own does not', async () => {
  const { stackBacked } = await import('../skills/deliver/scripts/checks.mjs');
  const cmd = (verify) => ({ id: 'C1', verify });
  assert.equal(stackBacked(cmd('cmd: node ./oracle.mjs --stack {worktree}')), true, 'given the worktree or a stack');
  assert.equal(stackBacked(cmd('cmd: node ./scripts/oracle.mjs --stack .work/WAK-1/portal')), true);
  assert.equal(stackBacked(cmd('cmd: yarn test:e2e:reuse -- spec.ts')), true, 'specs on a running stack');
  assert.equal(stackBacked({ id: 'C2', verify: 'walk: renew four times on the loan page' }), true);
  assert.equal(stackBacked(cmd('cmd: yarn test:e2e -- spec.ts')), false, 'a run that builds its own stack needs nothing left up');
  assert.equal(stackBacked(cmd('cmd: yarn gate:e2e loans')), false);
  assert.equal(stackBacked(cmd('cmd: yarn lint src/x.ts')), false);
  assert.equal(stackBacked(undefined), false);
});

test('ready: the stack row appears only at a delivery point, names the ticket and says where to run it', async () => {
  const { stackRow } = await import('../skills/deliver/scripts/ticket.mjs');
  const base = { stackDown: 'node scripts/stacks.mjs --down {id}', ticketPath: '/w/.work/WAK-934', repos: [{ path: '/w/.work/WAK-934/api' }], rows: [{ name: 'gate', ok: true }], isTrain: false, projectDir: '/w' };
  const row = stackRow(base);
  assert.equal(row.name, 'stack');
  assert.equal(row.text, 'node scripts/stacks.mjs --down WAK-934 (run in /w)', 'the folder it must run in travels with the command');

  assert.equal(stackRow({ ...base, rows: [{ name: 'gate', ok: false }] }), undefined, 'a stop prints no row');
  assert.equal(stackRow({ ...base, stackDown: '' }), undefined, 'a definition without the key prints no row');
  assert.equal(stackRow({ ...base, isTrain: true }), undefined, "a train's own stack is still read by its landing, --after checks and audit");

  const all = stackRow({ ...base, stackDown: 'x --id {id} --ticket {ticket} --worktree {worktree}' });
  assert.equal(all.text, 'x --id WAK-934 --ticket /w/.work/WAK-934 --worktree /w/.work/WAK-934/api (run in /w)');
  assert.equal(stackRow({ ...base, repos: [] }).text.endsWith('--down WAK-934 (run in /w)'), true, 'no worktree is empty, never a crash');
});

test('checks --validate catches schema, allow-list, worktree, expect, and critical-lane errors without running commands or writing checks.json', () => {
  const f = ticket();
  f.state('', 'critical');
  // Wrapped object instead of top-level array (the exact WAK-1000 failure)
  write(join(f.t, 'CHECKS.json'), JSON.stringify({ checks: goodChecks }));
  let r = f.C('--validate');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /checks --validate: CHECKS\.json: is not a list/);
  assert.equal(existsSync(f.ev('checks.json')), false, '--validate writes nothing');

  // Multiple entry-level problems reported in one pass
  f.checks([
    { id: 'C1', verify: 'cmd: node -e 1', in: 'catalog', expect: 'ok', due: 'before delivery' },
    { id: 'C1', verify: 'cmd: node test/renew.mjs; echo x', in: 'missing', expect: '/./', due: 'soon' },
    { id: 'C3', verify: 'walk: step', in: 'catalog', expect: '', due: 'after deploy' },
    { id: 'C4', verify: 'nope', in: 'catalog', expect: 'x', due: 'before delivery' },
  ]);
  r = f.C('--validate');
  assert.equal(r.status, 1);
  for (const want of [
    /C1: "node -e" does not start with an entry of checks_allow/,
    /C1: duplicate id/,
    /C1: due "soon" is neither/,
    /C1: no worktree "missing" in STATE\.md/,
    /C1: not a plain command/,
    /C1: expect is empty or matches anything/,
    /C3: walk check has empty expect/,
    /C4: verify must start with "cmd:" or "walk:"/,
  ]) assert.match(r.stdout, want);

  // Critical lane with only an after-step check fails
  f.checks([{ ...goodChecks[0], due: 'after deploy' }]);
  r = f.C('--validate');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /the critical lane needs at least one check due "before delivery"/);

  // Clean CHECKS.json passes with exit 0 and still writes nothing
  f.checks([goodChecks[0], walkCheck]);
  r = f.C('--validate');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^checks --validate: pass \(2 checks;/);
  assert.equal(existsSync(f.ev('checks.json')), false);
  f.done();
});