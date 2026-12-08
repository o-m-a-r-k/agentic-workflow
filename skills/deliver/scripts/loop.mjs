#!/usr/bin/env node
// loop: measures fix-round churn after confirming checks, so loops end by facts rather than memory.
// Usage:
//   node loop.mjs record <ticket-folder> [--round <n>] [--base <sha|repo@sha[,...]>] [--head <sha|repo@sha[,...]>]
//                        [--confirm <file[,...]>] [--open <id[,...]>] [--found <id[,...]>]
//                        [--diff-threshold <lines>] [--json]
//   node loop.mjs check <ticket-folder> [--diff-threshold <lines>] [--json]
//   node loop.mjs <ticket-folder> [--diff-threshold <lines>] [--json]
//   node loop.mjs ack <ticket-folder> --note "<person's answer>" [--round <n>] [--json]
// Reads STATE.md (deliveries, repos, profile), post-build evidence/confirm-<n>.md (skipping Confirms: challenge-<m>),
// evidence/verify-<n>.md (fallback entered open count), evidence/reconsider-<n>.md, evidence/rounds.json,
// evidence/loop.json, ~/.agents/workflow.yaml (loop_diff_threshold, with active profile), and git diff --numstat.
// Signals on an open round:
//   second_round_due  round 1 left open findings (rule 3 requires reconsider before round 2)
//   open_not_shrunk   open_count >= previous round's open_count (or entered_open_count on round 1)
//   diff_bloat        net lines added across repos > threshold (default 300)
//   repeated_again    a finding marked "not closed again" or a file-scoped open ID already open in an earlier round
// Never writes to evidence/log.md. Writes evidence/rounds.json (on record) and evidence/loop.json (on record/ack).
// Exit 0 when clear/proceed, 1 when a blocking loop signal requires reconsider or pause-for-person (or reconsider was
// bypassed), 2 on invalid arguments, missing STATE.md, challenge confirm passed to record, or bad commit SHA.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, writeFileSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { ticket, ticketDir, git, read, field, fields, sections } from './ticket.mjs';

const DEFAULT_DIFF_THRESHOLD = 300;
const CONFIRM_RX = /^confirm-(\d+)\.md$/;
const RECONSIDER_RX = /^reconsider-(\d+)\.md$/;
const VERIFY_RX = /^verify-(\d+)\.md$/;

const homeDir = (override) => override || process.env.HOME || homedir();

function writeJsonAtomic(path, data) {
  mkdirSync(join(path, '..'), { recursive: true });
  const tmp = `${path}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  renameSync(tmp, path);
}

function readJson(path) {
  try { return JSON.parse(read(path)); } catch { return null; }
}

// Parse loop_diff_threshold from ~/.agents/workflow.yaml, applying active profile override if present.
export function readWorkflowDiffThreshold(T, { home } = {}) {
  const yamlPath = join(homeDir(home), '.agents', 'workflow.yaml');
  const raw = read(yamlPath);
  if (!raw) return null;
  const rawProfile = field(T.state, 'Profile');
  const stateProfile = rawProfile && !/^(none|<)/i.test(rawProfile) ? rawProfile.split(/\s/)[0] : '';
  const activeProfile = stateProfile || process.env.AGENTS_WORKFLOW_PROFILE || '';

  let topVal = null;
  let profileVal = null;
  let inProfiles = false;
  let profileIndent = -1;
  let currentProfile = null;

  for (const rawLine of raw.split('\n')) {
    const line = rawLine.replace(/(^|\s+)#.*$/, '');
    if (!line.trim()) continue;
    const indent = line.match(/^(\s*)/)[1].length;

    if (indent === 0) {
      inProfiles = /^profiles\s*:\s*$/.test(line.trim());
      currentProfile = null;
      profileIndent = -1;
      const m = line.match(/^loop_diff_threshold\s*:\s*(\d+)\s*$/);
      if (m) topVal = Number(m[1]);
      continue;
    }

    if (!inProfiles) continue;

    if (profileIndent === -1 || indent <= profileIndent) {
      const mFlow = line.match(/^\s+([\w.-]+)\s*:\s*\{([^}]*)\}\s*$/);
      if (mFlow) {
        profileIndent = indent;
        currentProfile = null;
        if (activeProfile && mFlow[1] === activeProfile) {
          const kv = mFlow[2].match(/\bloop_diff_threshold\s*:\s*(\d+)\b/);
          if (kv) profileVal = Number(kv[1]);
        }
        continue;
      }
      const mBlock = line.match(/^\s+([\w.-]+)\s*:\s*$/);
      if (mBlock) {
        profileIndent = indent;
        currentProfile = mBlock[1];
        continue;
      }
    }

    if (activeProfile && currentProfile === activeProfile && indent > profileIndent) {
      const m = line.match(/^\s+loop_diff_threshold\s*:\s*(\d+)\s*$/);
      if (m) profileVal = Number(m[1]);
    }
  }

  return profileVal !== null ? profileVal : topVal;
}

export function resolveThreshold(T, { threshold, home } = {}) {
  if (threshold !== undefined && threshold !== null) return threshold;
  const configured = readWorkflowDiffThreshold(T, { home });
  return configured !== null ? configured : DEFAULT_DIFF_THRESHOLD;
}

const cleanToken = (s) => String(s || '').replace(/[`*_]/g, '').trim();

const commitsOf = (t) => fields(t, 'Commit').flatMap((v) => [...v.matchAll(/([\w.-]+)@([0-9a-f]{7,40})/g)].map((m) => ({ repo: m[1], sha: m[2] })));

function isPlaceholderBullet(text) {
  const s = String(text || '').replace(/[*_`]/g, '').trim();
  return /^(?:\(\s*none\s*\)|none(?=$|[\s:—–\-.,;(])|n\/a(?=$|[\s:—–\-.,;(]))/i.test(s);
}

function normalizeFindingToken(raw) {
  const s = String(raw || '').replace(/[*_`]/g, '').trim();
  if (!s) return '';
  if (s.includes(':')) {
    const parts = s.split(':').map((p) => p.trim()).filter(Boolean);
    if (parts.length >= 2) return `${parts[0].replace(/\.md$/i, '')}:${parts.slice(1).join(':')}`;
    return parts[0] || '';
  }
  const ws = s.split(/\s+/).filter(Boolean);
  if (ws.length === 2) return `${ws[0].replace(/\.md$/i, '')}:${ws[1]}`;
  return s;
}

function resolveConfirmCommitMap(T, commits) {
  const map = {};
  for (const cm of commits || []) {
    const w = T.repos.find((x) => x.name === cm.repo);
    if (w) {
      const full = git(w.path, 'rev-parse', `${cm.sha}^{commit}`);
      map[cm.repo] = full || cm.sha;
    } else {
      map[cm.repo] = cm.sha;
    }
  }
  return map;
}

function resolveHeadMap(T, map) {
  const out = {};
  for (const [repo, sha] of Object.entries(map || {})) {
    if (!sha) continue;
    const w = T.repos.find((x) => x.name === repo);
    out[repo] = (w && git(w.path, 'rev-parse', `${sha}^{commit}`)) || sha;
  }
  return out;
}

function minConfirmNumber(rounds) {
  let min = Infinity;
  for (const r of rounds || []) {
    for (const f of r.confirms || []) {
      const m = basename(f).match(CONFIRM_RX);
      if (m) min = Math.min(min, Number(m[1]));
    }
  }
  return min;
}

function sortDeliveryKeys(roundsByDelivery) {
  const minByDelivery = new Map();
  for (const [d, rounds] of roundsByDelivery.entries()) {
    minByDelivery.set(d, minConfirmNumber(rounds));
  }
  return [...roundsByDelivery.keys()].sort((a, b) => {
    const ma = minByDelivery.get(a);
    const mb = minByDelivery.get(b);
    if (Number.isFinite(ma) && Number.isFinite(mb) && ma !== mb) return ma - mb;
    if (a <= 0 && b <= 0) return b - a;
    if (a <= 0) return -1;
    if (b <= 0) return 1;
    return a - b;
  });
}

function verifyBoundaryOf(text) {
  const vHead = String(text || '').split('\n').slice(0, 12).join('\n');
  return cleanToken(field(vHead, 'Boundary')).toLowerCase().split(/\s+/)[0] || '';
}

function findSupersedingVerify(T, latest, parsedConfirms) {
  if (!latest || latest.open_count <= 0) return null;

  let maxTargetedVerify = 0;
  const openBoundaries = new Set();
  for (const f of latest.confirms || []) {
    const fname = basename(f);
    const c = parsedConfirms.find((x) => x.file === fname)
      || (existsSync(join(T.ev, fname)) ? parseConfirmFile(T.ev, fname) : null);
    if (!c) continue;
    for (const tgt of c.confirms || []) {
      const m = tgt.match(/^verify-(\d+)$/i);
      if (!m) continue;
      maxTargetedVerify = Math.max(maxTargetedVerify, Number(m[1]));
      if (c.open_count > 0) {
        const b = verifyBoundaryOf(read(join(T.ev, `${tgt.toLowerCase()}.md`)));
        if (b) openBoundaries.add(b);
      }
    }
  }

  const latestHeadMap = resolveHeadMap(T, latest.head);
  const latestHeadKey = commitMapKey(latestHeadMap);
  const earlierCtx = T.deliveries.length > 0 ? buildEarlierDeliveryContext(T) : null;
  const repoByName = new Map(T.repos.map((w) => [w.name, w]));
  const isAncestor = (w, anc, desc) => Boolean(anc && desc && git(w.path, 'merge-base', '--is-ancestor', anc, desc) !== null);
  const isEarlierVerifyCommit = (repoName, sha, shaTree) => {
    if (!earlierCtx) return false;
    const info = earlierCtx.repoInfo.get(repoName);
    if (!info) return false;
    const { w, tipRef, tipTree, readyTrees, readyHeads } = info;
    if (tipRef && isAncestor(w, sha, tipRef)) return true;
    if (readyHeads.some((rh) => isAncestor(w, sha, rh))) return true;
    const lSha = latestHeadMap[repoName];
    const strictlyAfterLatest = Boolean(lSha && sha !== lSha && isAncestor(w, lSha, sha));
    if (!strictlyAfterLatest) {
      if (shaTree && readyTrees.includes(shaTree)) return true;
      if (tipTree && shaTree && shaTree === tipTree) return true;
    }
    return false;
  };

  const verifyFiles = listFilesSorted(T, VERIFY_RX);
  const coveredBoundaries = new Set();
  let newestAnySuperseding = null;
  let newestBoundarySuperseding = null;

  for (const vFile of verifyFiles) {
    const vNum = Number(vFile.match(VERIFY_RX)[1]);
    if (vNum <= maxTargetedVerify) continue;

    const vBase = vFile.replace(/\.md$/i, '').toLowerCase();
    const vText = read(join(T.ev, vFile));
    const vHead = vText.split('\n').slice(0, 20).join('\n');
    const rawVerdict = cleanToken(field(vHead, 'Verdict') || field(vText, 'Verdict')).replace(/\.+$/, '').trim();
    if (!/^clean(?=$|[\s:,;.—–-])/i.test(rawVerdict)) continue;

    const hasOpenConfirm = parsedConfirms.some((c) => targetsOfConfirm(c).includes(vBase) && c.open_count > 0);
    if (hasOpenConfirm) continue;

    const vCommitMap = resolveConfirmCommitMap(T, commitsOf(vText));
    const vCommitKey = commitMapKey(vCommitMap);
    const vEntries = Object.entries(vCommitMap);
    if (!vCommitKey || !vEntries.length) continue;
    if (latestHeadKey && vCommitKey === latestHeadKey) continue;

    let allValid = true;
    let allEarlier = true;
    let anyMovedPastLatest = !latestHeadKey;
    const patchCache = new Map();
    const patchOf = (w, rev) => {
      const key = `${w.name}:${rev}`;
      if (patchCache.has(key)) return patchCache.get(key);
      const base = rev === 'HEAD'
        ? w.base
        : ((w.baseRef && git(w.path, 'merge-base', rev, w.baseRef)) || w.base);
      if (!base) { patchCache.set(key, ''); return ''; }
      const diff = git(w.path, 'diff', base, rev);
      let id = '';
      if (diff) {
        try {
          id = execFileSync('git', ['patch-id', '--stable'], { cwd: w.path, input: `${diff}\n`, encoding: 'utf8' }).split(' ')[0] || '';
        } catch {
          id = '';
        }
      }
      patchCache.set(key, id);
      return id;
    };
    for (const [repoName, sha] of vEntries) {
      const w = repoByName.get(repoName);
      if (!w) { allValid = false; break; }
      const shaTree = git(w.path, 'rev-parse', `${sha}^{tree}`);
      if (!shaTree) { allValid = false; break; }
      const headPatch = patchOf(w, 'HEAD');
      const shaPatch = patchOf(w, sha);
      const rebasedOntoBase = Boolean(w.tree && w.tree !== w.baseTree && headPatch && shaPatch && headPatch === shaPatch);
      const matchesCurrentOrAncestor = Boolean((w.tree && shaTree === w.tree) || isAncestor(w, sha, w.head) || rebasedOntoBase);
      if (!matchesCurrentOrAncestor) { allValid = false; break; }
      if (!isEarlierVerifyCommit(repoName, sha, shaTree)) allEarlier = false;
      if (latestHeadKey) {
        const lSha = latestHeadMap[repoName];
        if (!lSha) {
          anyMovedPastLatest = true;
        } else {
          const lTree = git(w.path, 'rev-parse', `${lSha}^{tree}`);
          const lPatch = patchOf(w, lSha);
          const sameAsLatest = Boolean(
            sha === lSha
            || (shaTree && lTree && shaTree === lTree)
            || (shaPatch && lPatch && shaPatch === lPatch),
          );
          const exactTreeRevert = Boolean(w.tree && shaTree === w.tree && (!lTree || w.tree !== lTree));
          const movedBasePatchRevert = Boolean(headPatch && shaPatch && headPatch === shaPatch && (!lPatch || headPatch !== lPatch));
          const revertedToVerifyTree = exactTreeRevert || movedBasePatchRevert;
          if (!sameAsLatest && isAncestor(w, sha, lSha) && !revertedToVerifyTree) {
            allValid = false;
            break;
          }
          if (!sameAsLatest) anyMovedPastLatest = true;
        }
      }
    }
    if (!allValid || (T.deliveries.length > 0 && allEarlier) || !anyMovedPastLatest) continue;

    if (openBoundaries.size > 0) {
      const vBoundary = verifyBoundaryOf(vText);
      if (vBoundary && openBoundaries.has(vBoundary)) {
        coveredBoundaries.add(vBoundary);
        newestBoundarySuperseding = vFile;
      }
    } else {
      newestAnySuperseding = vFile;
    }
  }

  if (openBoundaries.size > 0) {
    return [...openBoundaries].every((b) => coveredBoundaries.has(b)) ? newestBoundarySuperseding : null;
  }
  return newestAnySuperseding;
}

function commitMapKey(map) {
  const entries = Object.entries(map || {})
    .filter(([, v]) => Boolean(v))
    .sort((a, b) => a[0].localeCompare(b[0]));
  if (!entries.length) return '';
  return entries.map(([k, v]) => `${k}@${v}`).join(',');
}

const CANONICAL_TARGET_RX = /^(?:verify|challenge|triage|read|conform|train)-\d+$/i;

function extractConfirmTargets(rawValues) {
  const cleaned = [];
  const canonical = [];
  const seenCanon = new Set();
  const seenClean = new Set();
  for (const val of rawValues || []) {
    for (const rawTok of String(val || '').split(/[\s,;()\[\]]+/)) {
      const tok = rawTok
        .replace(/^[`*_"'.,;:]+|[`*_"'.,;:]+$/g, '')
        .replace(/^evidence\//i, '')
        .replace(/\.md$/i, '')
        .trim();
      if (!tok) continue;
      const lower = tok.toLowerCase();
      if (CANONICAL_TARGET_RX.test(tok)) {
        if (!seenCanon.has(lower)) {
          seenCanon.add(lower);
          canonical.push(tok);
        }
      }
      if (!seenClean.has(lower)) {
        seenClean.add(lower);
        cleaned.push(tok);
      }
    }
  }
  return canonical.length ? canonical : cleaned;
}

function targetsOfConfirm(c) {
  return extractConfirmTargets(c.confirms || []).map((x) => x.toLowerCase());
}

function canGroupParallel(T, existingConfirms, incomingConfirm) {
  const inKey = commitMapKey(resolveConfirmCommitMap(T, incomingConfirm.commits));
  if (!inKey) return false;
  const inTargets = targetsOfConfirm(incomingConfirm);
  if (!inTargets.length) return false;

  const existingTargets = new Set();
  let groupKey = '';
  for (const c of existingConfirms) {
    const k = commitMapKey(resolveConfirmCommitMap(T, c.commits));
    if (!k) return false;
    if (!groupKey) groupKey = k;
    else if (groupKey !== k) return false;
    const ts = targetsOfConfirm(c);
    if (!ts.length) return false;
    for (const t of ts) existingTargets.add(t);
  }
  if (!groupKey || groupKey !== inKey) return false;
  return !inTargets.some((t) => existingTargets.has(t));
}

function groupConsecutiveConfirms(T, confirmObjs) {
  const groups = [];
  for (const c of confirmObjs) {
    const last = groups.at(-1);
    if (last && canGroupParallel(T, last, c)) {
      last.push(c);
    } else {
      groups.push([c]);
    }
  }
  return groups;
}

function aggregateConfirms(confirmObjs) {
  const openIds = [];
  const againIds = [];
  const foundIds = [];
  const addUnique = (arr, id) => { if (id && !arr.includes(id)) arr.push(id); };
  let checkedCount = 0;
  let enteredOpenCount = 0;
  let hasVerdictOpen = false;
  let verdictOpenSum = 0;
  let anyOpenNoNum = false;
  for (const c of confirmObjs) {
    checkedCount += c.checked_count;
    enteredOpenCount += c.entered_open_count;
    if (c.verdict_open !== null) {
      hasVerdictOpen = true;
      verdictOpenSum += c.verdict_open;
    } else if (c.verdict === 'open') {
      anyOpenNoNum = true;
    }
    for (const id of c.open_ids) addUnique(openIds, id);
    for (const id of c.again_ids) addUnique(againIds, id);
    for (const id of c.found_ids) addUnique(foundIds, id);
  }
  const verdictOpen = hasVerdictOpen ? verdictOpenSum : null;
  const openCount = Math.max(
    verdictOpen ?? 0,
    openIds.length,
    anyOpenNoNum && openIds.length === 0 ? 1 : 0
  );
  return {
    checked_count: checkedCount,
    entered_open_count: enteredOpenCount,
    verdict_open: verdictOpen,
    any_open_no_num: anyOpenNoNum,
    verdict: openCount === 0 ? 'closed' : 'open',
    open_ids: openIds,
    again_ids: againIds,
    found_ids: foundIds,
    open_count: openCount,
  };
}

function buildEarlierDeliveryContext(T) {
  const rawReadyJson = readJson(join(T.ev, 'ready.json'));
  const earlierSnapshotsByNum = new Map();
  if (rawReadyJson && typeof rawReadyJson === 'object') {
    if (rawReadyJson.deliveries && typeof rawReadyJson.deliveries === 'object') {
      for (const [k, snap] of Object.entries(rawReadyJson.deliveries)) {
        const dNum = Number(k);
        if (Number.isFinite(dNum) && dNum > 0 && dNum <= T.deliveries.length && snap && typeof snap === 'object') {
          earlierSnapshotsByNum.set(dNum, snap);
        }
      }
    }
    const topDelivery = Number(rawReadyJson.delivery ?? 1);
    if (Number.isFinite(topDelivery) && topDelivery > 0 && topDelivery <= T.deliveries.length && (rawReadyJson.repos || rawReadyJson.heads)) {
      if (!earlierSnapshotsByNum.has(topDelivery)) {
        earlierSnapshotsByNum.set(topDelivery, { repos: rawReadyJson.repos, heads: rawReadyJson.heads });
      }
    }
  }
  const sortedEarlierSnaps = [...earlierSnapshotsByNum.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([delivery, snap]) => ({ delivery, snap }));
  const earlierSnapshots = sortedEarlierSnaps.map((x) => x.snap);
  const repoInfo = new Map();
  for (const w of T.repos) {
    const tipRef = w.landed ? (w.base || null) : (w.baseRef || w.base || null);
    const tipTree = tipRef ? git(w.path, 'rev-parse', `${tipRef}^{tree}`) : null;
    const readyTrees = [...new Set(earlierSnapshots.map((s) => s.repos?.[w.name]?.tree).filter(Boolean))];
    const readyHeads = [...new Set(earlierSnapshots.map((s) => s.heads?.[w.name]).filter(Boolean))];
    repoInfo.set(w.name, { w, tipRef, tipTree, readyTrees, readyHeads });
  }

  const treeCache = new Map();
  const commitTree = (w, sha) => {
    const key = `${w.name}@${sha}`;
    if (!treeCache.has(key)) treeCache.set(key, git(w.path, 'rev-parse', `${sha}^{tree}`));
    return treeCache.get(key);
  };
  const isAncestor = (w, anc, desc) => Boolean(anc && desc && git(w.path, 'merge-base', '--is-ancestor', anc, desc) !== null);

  const isCommitDirectlyEarlier = (repoName, sha) => {
    const info = repoInfo.get(repoName);
    if (!info) return null;
    const { w, tipRef, tipTree, readyTrees, readyHeads } = info;
    // (a) sha is an ancestor of (or equal to) tipRef
    if (tipRef && isAncestor(w, sha, tipRef)) return true;
    // (b) tree of sha equals any earlier delivery snapshot's repos[repo].tree (squash merge / staging deploy even after main advances)
    const shaTree = (readyTrees.length || tipTree) ? commitTree(w, sha) : null;
    if (shaTree && readyTrees.includes(shaTree)) return true;
    // (c) tree of sha equals tipRef's tree (squash merge even without ready.json)
    if (tipTree && shaTree && shaTree === tipTree) return true;
    // (d) any earlier delivery snapshot's heads[repo] exists and sha is an ancestor of (or equal to) it (train or staging deliveries)
    if (readyHeads.some((rh) => isAncestor(w, sha, rh))) return true;
    return false;
  };

  return { sortedEarlierSnaps, repoInfo, commitTree, isAncestor, isCommitDirectlyEarlier };
}

function partitionUnrecordedConfirms(T, parsedConfirms, recordedConfirmSet, priorConfirmSet) {
  const unrecorded = parsedConfirms.filter((c) => !recordedConfirmSet.has(c.file));
  const earlierDeliveryHints = new Map();
  if (T.deliveries.length === 0) {
    const earlier = [];
    const current = [];
    for (const c of unrecorded) {
      if (priorConfirmSet.has(c.file)) earlier.push(c);
      else current.push(c);
    }
    return { earlier, current, earlierDeliveryHints };
  }

  const { sortedEarlierSnaps, repoInfo, commitTree, isAncestor, isCommitDirectlyEarlier } = buildEarlierDeliveryContext(T);

  // Pass 1: direct earlier-delivery classification by priorConfirmSet or (a)-(d).
  const earlierSet = new Set();
  const earlierCommitsByRepo = new Map();
  const addEarlierCommits = (c) => {
    for (const cm of c.commits) {
      if (!repoInfo.has(cm.repo)) continue;
      if (!earlierCommitsByRepo.has(cm.repo)) earlierCommitsByRepo.set(cm.repo, new Set());
      earlierCommitsByRepo.get(cm.repo).add(cm.sha);
    }
  };

  for (const c of unrecorded) {
    if (priorConfirmSet.has(c.file)) {
      earlierSet.add(c.file);
      addEarlierCommits(c);
      continue;
    }
    if (!c.commits.length) continue;
    let checked = 0;
    let allEarlier = true;
    for (const cm of c.commits) {
      const verdict = isCommitDirectlyEarlier(cm.repo, cm.sha);
      if (verdict === null) continue;
      checked++;
      if (!verdict) { allEarlier = false; break; }
    }
    if (checked > 0 && allEarlier) {
      earlierSet.add(c.file);
      addEarlierCommits(c);
    }
  }

  // Pass 2: ancestry closure — any other unrecorded confirm whose Commit: SHAs are all ancestors
  // of earlier-delivery confirms' commits (or directly earlier) is also earlier-delivery.
  let changed = true;
  while (changed) {
    changed = false;
    for (const c of unrecorded) {
      if (earlierSet.has(c.file) || !c.commits.length) continue;
      let checked = 0;
      let allEarlier = true;
      for (const cm of c.commits) {
        const info = repoInfo.get(cm.repo);
        if (!info) continue;
        checked++;
        if (isCommitDirectlyEarlier(cm.repo, cm.sha)) continue;
        const targets = earlierCommitsByRepo.get(cm.repo);
        const ancOfEarlier = targets ? [...targets].some((aSha) => isAncestor(info.w, cm.sha, aSha)) : false;
        if (!ancOfEarlier) { allEarlier = false; break; }
      }
      if (checked > 0 && allEarlier) {
        earlierSet.add(c.file);
        addEarlierCommits(c);
        changed = true;
      }
    }
  }

  const earlier = [];
  const current = [];
  for (const c of unrecorded) {
    if (earlierSet.has(c.file)) earlier.push(c);
    else current.push(c);
  }

  // Match earlier confirms to specific earlier delivery snapshot numbers in ready.json
  // (per ascending delivery: direct match + immediate ancestry closure so tree-only earlier
  // snapshots claim their ancestors before a later heads-bearing snapshot can).
  if (sortedEarlierSnaps.length > 0 && earlier.length > 0) {
    const commitsBySnapDelivery = new Map();
    const addSnapCommits = (dNum, c) => {
      if (!commitsBySnapDelivery.has(dNum)) commitsBySnapDelivery.set(dNum, new Map());
      const byRepo = commitsBySnapDelivery.get(dNum);
      for (const cm of c.commits) {
        if (!repoInfo.has(cm.repo)) continue;
        if (!byRepo.has(cm.repo)) byRepo.set(cm.repo, new Set());
        byRepo.get(cm.repo).add(cm.sha);
      }
    };

    for (const { delivery: dNum, snap } of sortedEarlierSnaps) {
      for (const c of earlier) {
        if (earlierDeliveryHints.has(c.file) || !c.commits.length) continue;
        let checked = 0;
        let allMatch = true;
        for (const cm of c.commits) {
          const info = repoInfo.get(cm.repo);
          if (!info) continue;
          checked++;
          const snapTree = snap.repos?.[cm.repo]?.tree;
          const snapHead = snap.heads?.[cm.repo];
          const treeMatch = Boolean(snapTree && commitTree(info.w, cm.sha) === snapTree);
          const headMatch = Boolean(snapHead && isAncestor(info.w, cm.sha, snapHead));
          if (!treeMatch && !headMatch) { allMatch = false; break; }
        }
        if (checked > 0 && allMatch) {
          earlierDeliveryHints.set(c.file, dNum);
          addSnapCommits(dNum, c);
        }
      }

      const byRepo = commitsBySnapDelivery.get(dNum);
      if (!byRepo) continue;
      let hintChanged = true;
      while (hintChanged) {
        hintChanged = false;
        for (const c of earlier) {
          if (earlierDeliveryHints.has(c.file) || !c.commits.length) continue;
          let checked = 0;
          let allAnc = true;
          for (const cm of c.commits) {
            const info = repoInfo.get(cm.repo);
            if (!info) continue;
            checked++;
            const targets = byRepo.get(cm.repo);
            const anc = targets ? [...targets].some((aSha) => isAncestor(info.w, cm.sha, aSha)) : false;
            if (!anc) { allAnc = false; break; }
          }
          if (checked > 0 && allAnc) {
            earlierDeliveryHints.set(c.file, dNum);
            addSnapCommits(dNum, c);
            hintChanged = true;
          }
        }
      }
    }
  }

  return { earlier, current, earlierDeliveryHints };
}

function countVerifyFindings(evDir, targets) {
  let total = 0;
  for (const tgt of targets) {
    if (!/^verify-\d+$/i.test(tgt)) continue;
    const text = read(join(evDir, `${tgt.toLowerCase()}.md`));
    if (!text) continue;
    const body = sections(text, 'Findings');
    for (const rawLine of body.split('\n')) {
      if (!/^- /.test(rawLine)) continue;
      const line = rawLine.trim();
      if (isPlaceholderBullet(line.slice(2))) continue;
      if (/^-\s+[*_`]*[A-Za-z0-9][\w.-]*[*_`]*\s*:/.test(line)) total++;
    }
  }
  return total;
}

export function parseConfirmFile(evDir, filename) {
  const file = basename(filename);
  const confirmBase = file.replace(/\.md$/, '');
  const text = read(join(evDir, file));
  const head = text.split('\n').slice(0, 20).join('\n');
  const rawConfirms = fields(head, 'Confirms');
  const rawConfirmsVals = rawConfirms.length ? rawConfirms : fields(text, 'Confirms');
  const confirmsList = extractConfirmTargets(rawConfirmsVals);

  const isChallenge = confirmsList.length > 0
    ? confirmsList.every((t) => /^challenge-\d+$/i.test(t))
    : /\bchallenge-\d+\b/i.test(rawConfirmsVals.join(' '));
  const commits = commitsOf(text);

  const rawVerdict = cleanToken(field(head, 'Verdict') || field(text, 'Verdict'));
  let verdict = '';
  let verdictOpen = null;
  if (/^closed\b/i.test(rawVerdict)) {
    verdict = 'closed';
    verdictOpen = 0;
  } else {
    const om = rawVerdict.match(/^open(?:\s*:\s*|\s+)(\d+)/i);
    if (om) {
      verdict = 'open';
      verdictOpen = Number(om[1]);
    } else if (/^open\b/i.test(rawVerdict)) {
      verdict = 'open';
      verdictOpen = null;
    }
  }

  let currentSection = '';
  let checkedCount = 0;
  const openIds = [];
  const againIds = [];
  const foundIds = [];
  const addUnique = (arr, id) => { if (id && !arr.includes(id)) arr.push(id); };

  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    const h = line.match(/^#{2,4}\s+(.*)$/);
    if (h) {
      currentSection = h[1].trim().replace(/[*_`]+/g, '').replace(/:+$/, '').trim().toLowerCase();
      continue;
    }
    if (!/^- /.test(rawLine)) continue;
    const bulletBody = rawLine.slice(2).trim();

    if (currentSection.startsWith('questions')) continue;
    if (currentSection.startsWith('found on the way')) {
      if (isPlaceholderBullet(bulletBody)) continue;
      const m = bulletBody.match(/^[*_`]*([A-Za-z0-9][\w.-]*)[*_`]*\s*:/);
      addUnique(foundIds, m ? m[1] : bulletBody);
      continue;
    }

    // Check explicit earlier-finding lines before new-finding section branch
    // so headings like "## Findings checked" or "## Findings reviewed" never drop them.
    const fm = bulletBody.match(
      /^[*_`]*([A-Za-z][\w.-]*)[*_`]*(?:\s+|:\s*)[*_`]*([A-Za-z0-9][\w.-]*)[*_`]*\s*:\s*(?:[*_`]+\s*)*(not\s+closed\s+again|not\s+closed|closed)[*_`]*(?=\s*(?:[—–\-.,;:(]|$))(.*)$/i
    );
    if (fm) {
      const source = fm[1].replace(/\.md$/i, '');
      const id = fm[2];
      const scoped = `${source}:${id}`;

      const statusRaw = fm[3].toLowerCase().replace(/\s+/g, ' ');
      const cleanTail = (fm[4] || '').replace(/[*_`]/g, '');
      const isAgain = statusRaw === 'not closed again'
        || (statusRaw === 'not closed' && /^\s*(?:\(\s*again\s*\)|,\s*again\b)/i.test(cleanTail));

      checkedCount++;
      if (statusRaw === 'closed') continue;
      addUnique(openIds, scoped);
      if (isAgain) addUnique(againIds, scoped);
      continue;
    }

    if (currentSection === 'findings' || currentSection === 'new findings') {
      if (isPlaceholderBullet(bulletBody)) continue;
      const m = bulletBody.match(/^[*_`]*([A-Za-z0-9][\w.-]*)[*_`]*\s*:/);
      if (m && !/^(?:none|n\/a)$/i.test(m[1])) addUnique(openIds, `${confirmBase}:${m[1]}`);
      continue;
    }
  }

  const enteredOpenCount = checkedCount > 0 ? checkedCount : countVerifyFindings(evDir, confirmsList);
  const openCount = Math.max(verdictOpen ?? 0, openIds.length, verdict === 'open' && verdictOpen === null && openIds.length === 0 ? 1 : 0);

  return {
    file,
    number: Number(file.match(CONFIRM_RX)?.[1] || 0),
    confirms: confirmsList,
    is_challenge: isChallenge,
    commits,
    verdict,
    verdict_open: verdictOpen,
    checked_count: checkedCount,
    entered_open_count: enteredOpenCount,
    open_ids: openIds,
    again_ids: againIds,
    found_ids: foundIds,
    open_count: openCount,
  };
}

function parseReconsiderFile(evDir, filename) {
  const file = basename(filename);
  const text = read(join(evDir, file));
  const head = text.split('\n').slice(0, 20).join('\n');
  const rawRuling = cleanToken(field(head, 'Ruling') || field(text, 'Ruling'));
  const rm = rawRuling.match(/^(carry on|change|take out|decide)\b/i);
  const ruling = rm ? rm[1].toLowerCase() : rawRuling.split(/[\n,;—–-]/)[0].trim().toLowerCase();
  const rawRound = cleanToken(field(head, 'Round'));
  const rawScope = cleanToken(field(head, 'Scope'));
  const isDesignOnly = /^(?:0|design|pre-?build|none)\b/i.test(rawRound) || /^design\b/i.test(rawScope);
  const round = isDesignOnly ? 0 : (/^\d+$/.test(rawRound) && Number(rawRound) > 0 ? Number(rawRound) : null);
  const rawDelivery = cleanToken(field(head, 'Delivery'));
  const delivery = /^\d+$/.test(rawDelivery) && Number(rawDelivery) > 0 ? Number(rawDelivery) : null;
  return {
    file,
    number: Number(file.match(RECONSIDER_RX)?.[1] || 0),
    ruling,
    round,
    delivery,
    is_design_only: isDesignOnly,
  };
}

function listFilesSorted(T, rx) {
  return T.names
    .filter((f) => !f.includes('/') && rx.test(f))
    .sort((a, b) => Number(a.match(rx)[1]) - Number(b.match(rx)[1]));
}

export function computeRepoDiff(T, baseMap, headMap) {
  const byRepo = {};
  let added = 0;
  let removed = 0;
  for (const w of T.repos) {
    const b = baseMap?.[w.name];
    const h = headMap?.[w.name];
    if (!b || !h) continue;
    const raw = git(w.path, 'diff', '--numstat', b, h);
    if (raw === null) continue;
    let rAdd = 0;
    let rRem = 0;
    for (const line of raw.split('\n')) {
      if (!line) continue;
      const parts = line.split('\t');
      if (parts.length < 3) continue;
      const a = parts[0] === '-' ? 0 : parseInt(parts[0], 10) || 0;
      const r = parts[1] === '-' ? 0 : parseInt(parts[1], 10) || 0;
      rAdd += a;
      rRem += r;
    }
    byRepo[w.name] = { added: rAdd, removed: rRem, net: rAdd - rRem };
    added += rAdd;
    removed += rRem;
  }
  return { added, removed, net: added - removed, by_repo: byRepo };
}

function computeSignalsForDelivery(rounds, threshold) {
  const seenOpen = new Set();
  return rounds.map((r, i) => {
    const signals = [];
    if (r.open_count > 0) {
      if (i === 0 || rounds[i - 1].open_count === 0) signals.push('second_round_due');
      const prevOpen = (i > 0 && rounds[i - 1].open_count > 0)
        ? rounds[i - 1].open_count
        : (r.entered_open_count > 0 ? r.entered_open_count : null);
      if (prevOpen !== null && r.open_count >= prevOpen) signals.push('open_not_shrunk');
      if ((r.repo_diff?.net ?? 0) > threshold) signals.push('diff_bloat');
      if ((r.again_ids || []).length > 0 || (r.open_ids || []).some((id) => seenOpen.has(id))) {
        signals.push('repeated_again');
      }
    }
    for (const id of r.open_ids || []) seenOpen.add(id);
    return { ...r, signals };
  });
}

// Pair reconsider files to rounds across deliveries, returning a Map<delivery, Map<round, reconsider>>.
function pairReconsiders(allRoundsByDelivery, reconsiders) {
  const fixReconsiders = reconsiders.filter((r) => !r.is_design_only);
  const claimed = new Set();
  const byDelivery = new Map();
  const seenBeforeEarlierDelivery = new Set();
  const seenBeforeByDelivery = new Map();
  const deliveries = sortDeliveryKeys(allRoundsByDelivery);

  const provenCreatedAfter = (dIdx, rIdx, recFile) => {
    const curRounds = allRoundsByDelivery.get(deliveries[dIdx]) || [];
    for (let j = rIdx + 1; j < curRounds.length; j++) {
      const later = curRounds[j];
      if (Array.isArray(later.reconsiders_before) && !later.reconsiders_before.includes(recFile)) {
        return true;
      }
    }
    for (let laterIdx = dIdx + 1; laterIdx < deliveries.length; laterIdx++) {
      const laterRounds = allRoundsByDelivery.get(deliveries[laterIdx]) || [];
      for (const later of laterRounds) {
        if (Array.isArray(later.reconsiders_before) && !later.reconsiders_before.includes(recFile)) {
          return true;
        }
      }
    }
    return false;
  };

  for (let dIdx = 0; dIdx < deliveries.length; dIdx++) {
    const d = deliveries[dIdx];
    const rounds = allRoundsByDelivery.get(d) || [];
    const paired = new Map();
    const firstBefore = Array.isArray(rounds[0]?.reconsiders_before) ? rounds[0].reconsiders_before : null;
    seenBeforeByDelivery.set(d, new Set(seenBeforeEarlierDelivery));

    // Pass 1: explicit Round: headers matching this delivery.
    for (const rec of fixReconsiders) {
      if (claimed.has(rec.file)) continue;
      if (rec.delivery !== null && rec.delivery !== d) continue;
      if (rec.round === null) continue;
      if (rec.delivery === null && seenBeforeEarlierDelivery.has(rec.file)) continue;
      const rIdx = rounds.findIndex((r) => r.round === rec.round);
      const target = rIdx >= 0 ? rounds[rIdx] : null;
      if (!target || paired.has(target.round)) continue;
      // If Delivery: was omitted, don't let a reconsider steal a closed round that had no loop signals.
      if (rec.delivery === null && target.open_count === 0 && target.signals.length === 0) continue;
      // If Delivery: was omitted, don't let a reconsider that already existed before this delivery started claim it.
      if (rec.delivery === null && firstBefore && firstBefore.includes(rec.file)) continue;
      // Do not let a reconsider already recorded as existing before target round claim target round.
      if (Array.isArray(target.reconsiders_before) && target.reconsiders_before.includes(rec.file)) continue;
      // If Delivery: was omitted and a strictly later recorded round's reconsiders_before lacks rec.file,
      // rec did not exist yet and cannot belong to this earlier round/delivery.
      if (rec.delivery === null && provenCreatedAfter(dIdx, rIdx, rec.file)) continue;
      paired.set(target.round, rec);
      claimed.add(rec.file);
    }

    // Pass 2: un-numbered reconsiders.
    for (const rec of fixReconsiders) {
      if (claimed.has(rec.file)) continue;
      if (rec.delivery !== null && rec.delivery !== d) continue;
      if (rec.round !== null) continue;
      if (rec.delivery === null && seenBeforeEarlierDelivery.has(rec.file)) continue;

      const hasRecorded = rounds.some((r) => r.recorded);
      let target = null;

      if (hasRecorded) {
        // First try strict interval match: not in r.reconsiders_before and present in next round's reconsiders_before.
        for (let i = 0; i < rounds.length; i++) {
          const r = rounds[i];
          if (paired.has(r.round)) continue;
          const before = Array.isArray(r.reconsiders_before) ? r.reconsiders_before : [];
          if (before.includes(rec.file)) continue;
          if (rec.delivery === null && provenCreatedAfter(dIdx, i, rec.file)) continue;
          const next = rounds[i + 1];
          if (next && Array.isArray(next.reconsiders_before) && next.reconsiders_before.includes(rec.file)) {
            target = r;
            break;
          }
        }
        // Otherwise pair to the earliest unpaired round whose reconsiders_before does NOT contain rec.file
        // AND where no later round has an array reconsiders_before lacking rec.file (which proves rec was created after it).
        if (!target) {
          const eligible = (r, i) => {
            if (paired.has(r.round)) return false;
            if (Array.isArray(r.reconsiders_before) && r.reconsiders_before.includes(rec.file)) return false;
            if (rec.delivery === null && provenCreatedAfter(dIdx, i, rec.file)) return false;
            for (let j = i + 1; j < rounds.length; j++) {
              const later = rounds[j];
              if (Array.isArray(later.reconsiders_before) && !later.reconsiders_before.includes(rec.file)) {
                return false;
              }
            }
            return true;
          };
          target = rounds.find((r, i) => eligible(r, i) && r.signals.length > 0)
            || rounds.find((r, i) => eligible(r, i) && r.open_count > 0);
        }
      } else {
        // Synthesized rounds without rounds.json: pair in ascending order to rounds that had signals.
        target = rounds.find((r, i) => !paired.has(r.round) && r.signals.length > 0
          && !(rec.delivery === null && provenCreatedAfter(dIdx, i, rec.file)));
      }

      if (target) {
        paired.set(target.round, rec);
        claimed.add(rec.file);
      }
    }

    byDelivery.set(d, paired);
    for (const r of rounds) {
      if (Array.isArray(r.reconsiders_before)) {
        for (const fname of r.reconsiders_before) seenBeforeEarlierDelivery.add(fname);
      }
    }
  }

  return { byDelivery, claimed, seenBeforeByDelivery, seenBeforeAll: seenBeforeEarlierDelivery };
}

function analyzeLoopInternal(T, { threshold, home } = {}) {
  const diffThreshold = resolveThreshold(T, { threshold, home });
  const roundsPath = join(T.ev, 'rounds.json');
  const loopPath = join(T.ev, 'loop.json');
  const hasRoundsFile = existsSync(roundsPath);
  const hasLoopFile = existsSync(loopPath);
  const roundsDoc = readJson(roundsPath);
  const loopDoc = readJson(loopPath);

  const recordedRounds = Array.isArray(roundsDoc?.rounds)
    ? roundsDoc.rounds
    : Array.isArray(roundsDoc) ? roundsDoc : [];
  const allAcks = Array.isArray(loopDoc?.acknowledgements) ? loopDoc.acknowledgements : [];
  const priorConfirmSet = new Set([
    ...(Array.isArray(roundsDoc?.prior_confirms) ? roundsDoc.prior_confirms : []),
    ...recordedRounds.flatMap((r) => (Array.isArray(r.prior_confirms) ? r.prior_confirms : [])),
  ].map((f) => basename(f)));

  const currentDelivery = T.deliveries.length + 1;

  // Discover all post-build confirm-<n>.md files (skipping challenge-* confirms).
  const confirmFiles = listFilesSorted(T, CONFIRM_RX);
  const parsedConfirms = confirmFiles
    .map((f) => parseConfirmFile(T.ev, f))
    .filter((c) => !c.is_challenge);

  const recordedConfirmSet = new Set(
    recordedRounds.flatMap((r) => (Array.isArray(r.confirms) ? r.confirms : []).map((f) => basename(f)))
  );

  const { earlier: earlierUnrecordedObjs, current: currentUnrecordedObjs, earlierDeliveryHints } = partitionUnrecordedConfirms(
    T,
    parsedConfirms,
    recordedConfirmSet,
    priorConfirmSet
  );
  const unrecordedConfirms = currentUnrecordedObjs.map((c) => c.file);

  // Build delivery -> rounds list combining recorded rounds and synthesized rounds for unrecorded confirms.
  const roundsByDelivery = new Map();
  const pushRound = (d, r) => {
    if (!roundsByDelivery.has(d)) roundsByDelivery.set(d, []);
    roundsByDelivery.get(d).push(r);
  };

  for (const r of recordedRounds) {
    const d = Number(r.delivery) || 1;
    pushRound(d, { ...r, delivery: d, recorded: true });
  }

  // Sort recorded rounds per delivery by round number.
  for (const [, list] of roundsByDelivery) {
    list.sort((a, b) => a.round - b.round);
  }

  const headMapForGroup = (group) => {
    const head = { ...Object.fromEntries(T.repos.map((w) => [w.name, w.head]).filter(([, v]) => v)) };
    for (const c of group) {
      const resolved = resolveConfirmCommitMap(T, c.commits);
      for (const [repo, sha] of Object.entries(resolved)) {
        if (T.repos.some((w) => w.name === repo)) head[repo] = sha;
      }
    }
    return head;
  };

  const synthesizeGroup = (deliveryNum, roundNum, group, prevHead) => {
    const head = headMapForGroup(group);
    const base = { ...prevHead };
    const repoDiff = computeRepoDiff(T, base, head);
    const agg = aggregateConfirms(group);
    return {
      delivery: deliveryNum,
      round: roundNum,
      recorded: false,
      confirms: group.map((c) => c.file),
      base,
      head,
      repo_diff: repoDiff,
      verdict: agg.verdict,
      verdict_open: agg.verdict_open,
      checked_count: agg.checked_count,
      entered_open_count: agg.entered_open_count,
      open_ids: agg.open_ids,
      again_ids: agg.again_ids,
      found_ids: agg.found_ids,
      open_count: agg.open_count,
      reconsiders_before: null,
    };
  };

  // Partition earlier-delivery unrecorded confirms into separate chronological episodes
  // (never dumped into one flat list or appended onto recorded rounds), starting a new episode
  // whenever the previous group closed (open_count === 0), matched a different earlier delivery
  // snapshot in ready.json, or had a recorded confirm number between them.
  if (earlierUnrecordedObjs.length > 0 && currentDelivery > 1) {
    const earlierGroups = groupConsecutiveConfirms(T, earlierUnrecordedObjs);
    const recordedConfirmNums = recordedRounds
      .flatMap((r) => (Array.isArray(r.confirms) ? r.confirms : []))
      .map((f) => Number(basename(f).match(CONFIRM_RX)?.[1] || 0))
      .filter((n) => n > 0);

    const groupDeliveryHint = (group) => {
      const hints = group.map((c) => earlierDeliveryHints.get(c.file)).filter((h) => h !== undefined);
      return hints.length ? Math.min(...hints) : null;
    };

    const episodes = [];
    let currentEpisode = [];
    let currentEpisodeHint = null;
    let prevClosed = false;
    let prevMaxNum = 0;

    for (const group of earlierGroups) {
      const agg = aggregateConfirms(group);
      const hint = groupDeliveryHint(group);
      const minNum = Math.min(...group.map((c) => c.number));
      const maxNum = Math.max(...group.map((c) => c.number));
      const hasRecordedBetween = currentEpisode.length > 0
        && recordedConfirmNums.some((n) => n > prevMaxNum && n < minNum);
      const differentDeliveryHint = currentEpisode.length > 0
        && currentEpisodeHint !== null
        && hint !== null
        && hint !== currentEpisodeHint;
      const sameKnownDelivery = currentEpisodeHint !== null
        && hint !== null
        && hint === currentEpisodeHint;

      if (currentEpisode.length > 0 && ((prevClosed && !sameKnownDelivery) || differentDeliveryHint || hasRecordedBetween)) {
        episodes.push(currentEpisode);
        currentEpisode = [];
        currentEpisodeHint = null;
      }

      currentEpisode.push(group);
      if (hint !== null) currentEpisodeHint = currentEpisodeHint === null ? hint : Math.min(currentEpisodeHint, hint);
      prevClosed = agg.open_count === 0;
      prevMaxNum = maxNum;
    }
    if (currentEpisode.length > 0) episodes.push(currentEpisode);

    let prevEarlierHead = Object.fromEntries(T.repos.map((w) => [w.name, w.at]).filter(([, v]) => v));
    episodes.forEach((epGroups, epIdx) => {
      const earlierDelivery = epIdx === 0 ? 0 : -epIdx;
      let nextEarlierRound = 1;
      for (const group of epGroups) {
        const synth = synthesizeGroup(earlierDelivery, nextEarlierRound++, group, prevEarlierHead);
        pushRound(earlierDelivery, synth);
        prevEarlierHead = synth.head;
      }
    });
  }

  // Synthesize rounds in currentDelivery for unrecorded post-build confirms (grouping parallel boundary confirms).
  const existingCur = roundsByDelivery.get(currentDelivery) || [];
  let nextRoundNum = existingCur.length ? Math.max(...existingCur.map((r) => r.round)) + 1 : 1;
  let prevHead = existingCur.length
    ? (existingCur.at(-1).head || {})
    : Object.fromEntries(T.repos.map((w) => [w.name, w.base]).filter(([, v]) => v));

  const currentGroups = groupConsecutiveConfirms(T, currentUnrecordedObjs);
  let startGroupIdx = 0;

  // If the first unrecorded group is a parallel boundary confirm for the latest recorded round, fold it in memory.
  if (existingCur.length > 0 && currentGroups.length > 0) {
    const lastRec = existingCur.at(-1);
    const prevConfirmObjs = (Array.isArray(lastRec.confirms) ? lastRec.confirms : [])
      .map((f) => basename(f))
      .filter((f) => existsSync(join(T.ev, f)))
      .map((f) => parseConfirmFile(T.ev, f));
    if (prevConfirmObjs.length > 0) {
      const combined = [...prevConfirmObjs];
      let canFold = true;
      for (const c of currentGroups[0]) {
        if (!canGroupParallel(T, combined, c)) { canFold = false; break; }
        combined.push(c);
      }
      if (canFold) {
        combined.sort((a, b) => a.number - b.number);
        const prevAgg = aggregateConfirms(prevConfirmObjs);
        const mergedAgg = aggregateConfirms(combined);
        const extraOpen = (lastRec.open_ids || []).filter((id) => !prevAgg.open_ids.includes(id));
        const openIds = [...mergedAgg.open_ids];
        for (const id of extraOpen) { if (!openIds.includes(id)) openIds.push(id); }
        const foundIds = [...mergedAgg.found_ids];
        for (const id of lastRec.found_ids || []) { if (!foundIds.includes(id)) foundIds.push(id); }
        const openCount = Math.max(
          mergedAgg.verdict_open ?? 0,
          openIds.length,
          mergedAgg.any_open_no_num && openIds.length === 0 ? 1 : 0
        );
        existingCur[existingCur.length - 1] = {
          ...lastRec,
          confirms: combined.map((c) => c.file),
          verdict: openCount === 0 ? 'closed' : 'open',
          verdict_open: mergedAgg.verdict_open,
          checked_count: mergedAgg.checked_count,
          entered_open_count: mergedAgg.entered_open_count,
          open_ids: openIds,
          again_ids: mergedAgg.again_ids,
          found_ids: foundIds,
          open_count: openCount,
        };
        startGroupIdx = 1;
      }
    }
  }

  for (let gi = startGroupIdx; gi < currentGroups.length; gi++) {
    const synth = synthesizeGroup(currentDelivery, nextRoundNum++, currentGroups[gi], prevHead);
    pushRound(currentDelivery, synth);
    prevHead = synth.head;
  }

  // Compute signals per delivery in chronological order.
  const orderedDeliveries = sortDeliveryKeys(roundsByDelivery);
  const deliveryRank = new Map(orderedDeliveries.map((d, idx) => [d, idx]));
  const isEarlierDelivery = (d) => {
    if (d === currentDelivery) return false;
    const dRank = deliveryRank.get(d);
    const curRank = deliveryRank.get(currentDelivery);
    if (dRank !== undefined && curRank !== undefined) return dRank < curRank;
    return d < currentDelivery;
  };
  const signaledByDelivery = new Map();
  let totalSignals = 0;
  const allRounds = [];
  for (const d of orderedDeliveries) {
    const withSignals = computeSignalsForDelivery(roundsByDelivery.get(d), diffThreshold);
    signaledByDelivery.set(d, withSignals);
    for (const r of withSignals) {
      totalSignals += r.signals.length;
      allRounds.push(r);
    }
  }

  // Load and pair post-build fix-round reconsiders (excluding pre-build design-only reconsiders).
  const reconsiders = listFilesSorted(T, RECONSIDER_RX)
    .map((f) => parseReconsiderFile(T.ev, f))
    .filter((r) => !r.is_design_only);
  const { byDelivery: pairedByDelivery, claimed: claimedReconsiders, seenBeforeByDelivery, seenBeforeAll } = pairReconsiders(signaledByDelivery, reconsiders);
  const seenBeforeCurrent = seenBeforeByDelivery.get(currentDelivery) || seenBeforeAll;

  const deliveryRounds = signaledByDelivery.get(currentDelivery) || [];
  const deliveryPaired = pairedByDelivery.get(currentDelivery) || new Map();
  const deliveryAcks = allAcks.filter((a) => Number(a.delivery) === currentDelivery);
  const hasAckFor = (roundNum) => deliveryAcks.some((a) => Number(a.round) === roundNum);
  const firstBefore = Array.isArray(deliveryRounds[0]?.reconsiders_before) ? deliveryRounds[0].reconsiders_before : [];

  // Prior reconsiders and pause-for-person evaluation for any round in currentDelivery.
  const evaluatePauseFor = (roundObj) => {
    const priorMap = new Map();
    for (const [rn, rec] of deliveryPaired.entries()) {
      if (rn < roundObj.round) priorMap.set(rec.file, { file: rec.file, round: rn, ruling: rec.ruling });
    }
    if (Array.isArray(roundObj.reconsiders_before)) {
      for (const fname of roundObj.reconsiders_before) {
        if (priorMap.has(fname)) continue;
        if (firstBefore.includes(fname)) continue;
        const rec = reconsiders.find((x) => x.file === fname);
        if (!rec) continue;
        if (rec.delivery !== null && rec.delivery !== currentDelivery) continue;
        if (rec.delivery === null && seenBeforeCurrent.has(fname)) continue;
        let inEarlier = false;
        for (const [d, m] of pairedByDelivery.entries()) {
          if (isEarlierDelivery(d) && [...m.values()].some((x) => x.file === fname)) inEarlier = true;
        }
        if (inEarlier) continue;
        priorMap.set(fname, { file: rec.file, round: rec.round, ruling: rec.ruling });
      }
    }
    const priorReconsiders = [...priorMap.values()];
    const measuredSignals = roundObj.signals.filter((s) => s !== 'second_round_due');
    const priorChange = priorReconsiders.some((pr) => pr.ruling === 'change');
    const pauseSecondChange = priorChange && measuredSignals.length > 0;
    const pauseRule3 = priorReconsiders.length >= 1 && (roundObj.signals.includes('open_not_shrunk') || roundObj.signals.includes('repeated_again'));
    const pauseCap = priorReconsiders.length >= 2 && measuredSignals.length > 0;
    return {
      priorReconsiders,
      measuredSignals,
      pauseSecondChange,
      pauseRule3,
      pauseCap,
      requiresPause: pauseSecondChange || pauseRule3 || pauseCap,
    };
  };

  // Detect bypassed stops (reconsider or pause-for-person) in currentDelivery.
  // When a historical round required pause-for-person, ONLY hasAckFor(r.round) satisfies it —
  // writing another reconsider-<n>.md never clears a pause-for-person stop.
  const bypassedRounds = [];
  const bypassedPauseRounds = [];
  for (let i = 0; i < deliveryRounds.length - 1; i++) {
    const r = deliveryRounds[i];
    const next = deliveryRounds[i + 1];
    if (r.open_count <= 0 || r.signals.length === 0) continue;
    if (hasAckFor(r.round)) continue;
    const { requiresPause } = evaluatePauseFor(r);
    if (requiresPause) {
      bypassedRounds.push(r.round);
      bypassedPauseRounds.push(r.round);
      continue;
    }
    const ans = deliveryPaired.get(r.round);
    const existedBeforeNext = ans && (!Array.isArray(next.reconsiders_before) || next.reconsiders_before.includes(ans.file));
    if (!existedBeforeNext) bypassedRounds.push(r.round);
  }
  const bypassedReconsider = bypassedRounds.length > 0;
  const formatBypassReason = () => {
    const parts = [];
    const recOnly = bypassedRounds.filter((rn) => !bypassedPauseRounds.includes(rn));
    if (recOnly.length) parts.push(`bypassed reconsider after round ${recOnly.join(', ')}`);
    if (bypassedPauseRounds.length) parts.push(`bypassed pause-for-person after round ${bypassedPauseRounds.join(', ')}`);
    return parts.join('; ');
  };

  // Build delivery reconsiders list (paired in currentDelivery, plus any unclaimed ones in currentDelivery).
  const deliveryReconsiders = [];
  for (const [roundNum, rec] of [...deliveryPaired.entries()].sort((a, b) => a[0] - b[0])) {
    deliveryReconsiders.push({ file: rec.file, round: roundNum, delivery: currentDelivery, ruling: rec.ruling });
  }
  for (const rec of reconsiders) {
    if (claimedReconsiders.has(rec.file)) continue;
    if (rec.delivery !== null && rec.delivery !== currentDelivery) continue;
    if (rec.delivery === null && (firstBefore.includes(rec.file) || seenBeforeCurrent.has(rec.file))) continue;
    deliveryReconsiders.push({ file: rec.file, round: rec.round, delivery: currentDelivery, ruling: rec.ruling });
  }

  const latest = deliveryRounds.at(-1) || null;
  let action = 'none';
  let ok = true;
  let ruling = null;
  let priorRulings = [];
  const reasons = [];

  if (!latest) {
    action = 'none';
    ok = true;
  } else if (latest.open_count === 0) {
    action = 'none';
    ok = !bypassedReconsider;
    if (bypassedReconsider) {
      reasons.push(formatBypassReason());
    }
  } else {
    const acked = hasAckFor(latest.round);
    const answeringReconsider = deliveryPaired.get(latest.round) || null;
    const {
      priorReconsiders,
      measuredSignals,
      pauseSecondChange,
      pauseRule3,
      pauseCap,
      requiresPause,
    } = evaluatePauseFor(latest);
    priorRulings = priorReconsiders;

    if (acked) {
      action = 'proceed';
      ok = !bypassedReconsider;
      if (bypassedReconsider) reasons.push(formatBypassReason());
    } else if (requiresPause) {
      action = 'pause-for-person';
      ok = false;
      if (pauseSecondChange) reasons.push(`loop signal (${measuredSignals.join(', ')}) after a prior change ruling`);
      if (pauseRule3) {
        const why = ['open_not_shrunk', 'repeated_again'].filter((s) => latest.signals.includes(s)).join(', ');
        reasons.push(`${why} after prior reconsider`);
      }
      if (pauseCap) reasons.push(`loop signal (${measuredSignals.join(', ')}) after ${priorReconsiders.length} reconsiders in this delivery`);
    } else if (latest.signals.length > 0) {
      if (answeringReconsider) {
        action = 'proceed';
        ruling = answeringReconsider.ruling;
        ok = !bypassedReconsider;
        if (bypassedReconsider) reasons.push(formatBypassReason());
      } else {
        action = 'reconsider';
        ok = false;
        reasons.push(...latest.signals);
      }
    } else {
      action = 'proceed';
      ok = !bypassedReconsider;
      if (bypassedReconsider) reasons.push(formatBypassReason());
    }
  }

  const supersededByVerify = (
    latest
    && latest.open_count > 0
    && action === 'proceed'
    && (ruling === 'change' || ruling === 'take out')
  ) ? findSupersedingVerify(T, latest, parsedConfirms) : null;

  const result = {
    ticket: T.id,
    delivery: currentDelivery,
    threshold: diffThreshold,
    has_rounds_file: hasRoundsFile,
    has_loop_file: hasLoopFile,
    ok,
    action,
    ruling,
    superseded_by_verify: supersededByVerify,
    reasons,
    signals: latest ? latest.signals : [],
    total_signals: totalSignals,
    bypassed_reconsider: bypassedReconsider,
    bypassed_rounds: bypassedRounds,
    bypassed_pause_rounds: bypassedPauseRounds,
    unrecorded_confirms: unrecordedConfirms,
    prior_rulings: priorRulings,
    reconsiders: deliveryReconsiders,
    acknowledgements: deliveryAcks,
    all_acknowledgements: allAcks,
    delivery_rounds: deliveryRounds,
    all_rounds: allRounds,
  };
  return { result, pairedByDelivery, deliveryOrder: orderedDeliveries };
}

export function analyzeLoop(T, opts = {}) {
  return analyzeLoopInternal(T, opts).result;
}

function parseRepoShaList(T, rawValues, flagName) {
  const out = {};
  const tokens = rawValues.flatMap((v) => String(v).split(',')).map((s) => s.trim()).filter(Boolean);
  if (tokens.length === 0) die(`${flagName} requires at least one <sha> or <repo>@<sha>`);
  for (const tok of tokens) {
    let repoName;
    let shaSpec;
    if (tok.includes('@')) {
      const idx = tok.indexOf('@');
      repoName = tok.slice(0, idx).trim();
      shaSpec = tok.slice(idx + 1).trim();
      if (!repoName || !shaSpec) die(`${flagName}: malformed repo@sha "${tok}"`);
    } else {
      if (T.repos.length !== 1) die(`${flagName}: bare SHA "${tok}" requires a single-repo ticket; use <repo>@<sha>`);
      repoName = T.repos[0].name;
      shaSpec = tok;
    }
    const w = T.repos.find((x) => x.name === repoName);
    if (!w) die(`${flagName}: unknown repo "${repoName}" (expected one of: ${T.repos.map((x) => x.name).join(', ') || 'none'})`);
    if (!/^[0-9a-f]{4,40}$/i.test(shaSpec) || git(w.path, 'cat-file', '-e', `${shaSpec}^{commit}`) === null) {
      die(`${flagName}: "${shaSpec}" is not a valid commit in ${repoName}`);
    }
    out[repoName] = git(w.path, 'rev-parse', `${shaSpec}^{commit}`);
  }
  return out;
}

function die(msg) {
  console.error(`loop: ${msg}`);
  process.exit(2);
}

const ALL_FLAGS = new Set(['--round', '--base', '--head', '--confirm', '--open', '--found', '--diff-threshold', '--note', '--json']);
const ALLOWED_FLAGS = {
  record: new Set(['--round', '--base', '--head', '--confirm', '--open', '--found', '--diff-threshold', '--json']),
  check: new Set(['--diff-threshold', '--json']),
  ack: new Set(['--note', '--round', '--json']),
};

function parseFlags(argv, cmd) {
  const allowed = ALLOWED_FLAGS[cmd] || ALLOWED_FLAGS.check;
  const opts = { base: [], head: [], confirm: [], open: [], found: [], json: false, round: null, note: null, diffThreshold: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (ALL_FLAGS.has(a) && !allowed.has(a)) {
      die(`${a} is not valid for "${cmd}"`);
    }
    if (a === '--json') { opts.json = true; continue; }
    const needVal = () => {
      if (i + 1 >= argv.length) die(`missing value for ${a}`);
      return argv[++i];
    };
    if (a === '--round') {
      const v = needVal();
      if (!/^[1-9]\d*$/.test(v)) die(`--round must be a positive integer, got "${v}"`);
      opts.round = Number(v);
    } else if (a === '--diff-threshold') {
      const v = needVal();
      if (!/^\d+$/.test(v)) die(`--diff-threshold must be a non-negative integer, got "${v}"`);
      opts.diffThreshold = Number(v);
    } else if (a === '--base') {
      opts.base.push(needVal());
    } else if (a === '--head') {
      opts.head.push(needVal());
    } else if (a === '--confirm') {
      opts.confirm.push(needVal());
    } else if (a === '--open') {
      opts.open.push(needVal());
    } else if (a === '--found') {
      opts.found.push(needVal());
    } else if (a === '--note') {
      opts.note = needVal();
    } else {
      die(`unknown argument "${a}"`);
    }
  }
  return opts;
}

function formatSummary(res, extra = {}) {
  const lines = [];
  const latest = res.delivery_rounds.at(-1);
  const bypassLabel = res.bypassed_pause_rounds?.length ? 'bypassed pause-for-person' : 'bypassed reconsider';
  const status = res.action === 'none'
    ? (res.bypassed_reconsider ? `stop (${bypassLabel})` : 'clear')
    : res.action === 'proceed'
      ? `proceed${res.ruling ? ` (${res.ruling})` : ''}${res.bypassed_reconsider ? ` — ${bypassLabel}` : ''}`
      : res.action;
  lines.push(`loop: ${res.ticket} delivery ${res.delivery} — ${status}`);
  if (latest) {
    lines.push(`Round ${latest.round}: open ${latest.open_count}, diff ${latest.repo_diff?.net >= 0 ? '+' : ''}${latest.repo_diff?.net ?? 0} lines (+${latest.repo_diff?.added ?? 0}/-${latest.repo_diff?.removed ?? 0}, threshold ${res.threshold}), signals: ${latest.signals.length ? latest.signals.join(', ') : 'none'}`);
  } else {
    lines.push(`Rounds: 0 (threshold ${res.threshold})`);
  }
  if (res.reasons.length) lines.push(`Reasons: ${res.reasons.join('; ')}`);
  if (res.prior_rulings.length) {
    lines.push('Prior rulings:');
    for (const pr of res.prior_rulings) {
      lines.push(`- ${pr.file} (round ${pr.round ?? '?'}): ${pr.ruling || '(unspecified)'}`);
    }
  }
  if (res.unrecorded_confirms.length) {
    lines.push(`Unrecorded confirms: ${res.unrecorded_confirms.join(', ')}`);
  }
  if (extra.mismatches?.length) {
    lines.push(`Warnings: ${extra.mismatches.join('; ')}`);
  }
  return lines.join('\n');
}

function writeLoopState(T, res) {
  const payload = {
    version: 1,
    ticket: res.ticket,
    delivery: res.delivery,
    threshold: res.threshold,
    ok: res.ok,
    action: res.action,
    ruling: res.ruling,
    superseded_by_verify: res.superseded_by_verify ?? null,
    reasons: res.reasons,
    signals: res.signals,
    total_signals: res.total_signals,
    bypassed_reconsider: res.bypassed_reconsider,
    bypassed_rounds: res.bypassed_rounds,
    bypassed_pause_rounds: res.bypassed_pause_rounds || [],
    unrecorded_confirms: res.unrecorded_confirms,
    prior_rulings: res.prior_rulings,
    reconsiders: res.reconsiders,
    acknowledgements: res.all_acknowledgements,
    updated_at: new Date().toISOString(),
  };
  writeJsonAtomic(join(T.ev, 'loop.json'), payload);
}

function main() {
  const args = process.argv.slice(2);
  const SUBS = new Set(['record', 'check', 'ack']);
  let cmd = 'check';
  let ticketArg = '.';
  let rest = [];

  if (SUBS.has(args[0])) {
    cmd = args[0];
    if (args[1] && !args[1].startsWith('-')) {
      ticketArg = args[1];
      rest = args.slice(2);
    } else {
      rest = args.slice(1);
    }
  } else if (args[0] && !args[0].startsWith('-') && SUBS.has(args[1])) {
    ticketArg = args[0];
    cmd = args[1];
    rest = args.slice(2);
  } else if (args[0] && !args[0].startsWith('-')) {
    ticketArg = args[0];
    rest = args.slice(1);
  } else {
    rest = args;
  }

  const opts = parseFlags(rest, cmd);
  const dir = ticketDir(ticketArg, 'loop');
  const T = ticket(dir);
  const threshold = resolveThreshold(T, { threshold: opts.diffThreshold });

  if (cmd === 'check') {
    const res = analyzeLoop(T, { threshold });
    if (opts.json) console.log(JSON.stringify(res, null, 2));
    else console.log(formatSummary(res));
    process.exit(res.ok ? 0 : 1);
  }

  if (cmd === 'ack') {
    const note = (opts.note || '').trim();
    if (!note) die('ack requires a non-empty --note "<person\'s answer>"');
    const before = analyzeLoop(T, { threshold });
    const rounds = before.delivery_rounds;
    if (!rounds.length) die('ack: no rounds exist in the current delivery');
    const latest = rounds.at(-1);
    const defaultRound = (latest.open_count === 0 && before.bypassed_rounds.length > 0)
      ? before.bypassed_rounds.at(-1)
      : latest.round;
    const roundNum = opts.round ?? defaultRound;
    if (!rounds.some((r) => r.round === roundNum)) die(`ack: round ${roundNum} does not exist in delivery ${before.delivery}`);

    const acks = [...before.all_acknowledgements, { delivery: before.delivery, round: roundNum, note, at: new Date().toISOString() }];
    writeLoopState(T, { ...before, all_acknowledgements: acks });
    const after = analyzeLoop(T, { threshold });
    writeLoopState(T, after);
    if (opts.json) console.log(JSON.stringify(after, null, 2));
    else console.log(formatSummary(after));
    process.exit(after.ok ? 0 : 1);
  }

  if (cmd === 'record') {
    const roundsPath = join(T.ev, 'rounds.json');
    const roundsDoc = readJson(roundsPath);
    const existingRounds = Array.isArray(roundsDoc?.rounds) ? [...roundsDoc.rounds] : [];
    const existingPriorConfirms = [
      ...(Array.isArray(roundsDoc?.prior_confirms) ? roundsDoc.prior_confirms : []),
      ...existingRounds.flatMap((r) => (Array.isArray(r.prior_confirms) ? r.prior_confirms : [])),
    ].map((f) => basename(f));
    const priorConfirmSet = new Set(existingPriorConfirms);

    const currentDelivery = T.deliveries.length + 1;
    const deliveryExisting = existingRounds
      .filter((r) => (Number(r.delivery) || 1) === currentDelivery)
      .sort((a, b) => a.round - b.round);
    const prevRound = deliveryExisting.at(-1) || null;

    const recordedConfirmSet = new Set(
      existingRounds.flatMap((r) => (Array.isArray(r.confirms) ? r.confirms : []).map((f) => basename(f)))
    );

    const allPostBuildConfirms = listFilesSorted(T, CONFIRM_RX)
      .map((f) => parseConfirmFile(T.ev, f))
      .filter((c) => !c.is_challenge);

    const { earlier: earlierUnrecorded, current: currentUnrecorded } = partitionUnrecordedConfirms(
      T,
      allPostBuildConfirms,
      recordedConfirmSet,
      priorConfirmSet
    );

    let confirmObjs = [];
    if (opts.confirm.length) {
      const names = opts.confirm.flatMap((v) => v.split(',')).map((s) => s.trim()).filter(Boolean);
      if (!names.length) die('--confirm requires at least one confirm-<n>.md file');
      const seen = new Set();
      const uniqueNames = [];
      for (const rawName of names) {
        const fname = basename(rawName);
        if (!CONFIRM_RX.test(fname)) die(`--confirm: "${fname}" is not a confirm-<n>.md file`);
        if (seen.has(fname)) continue;
        seen.add(fname);
        uniqueNames.push(fname);
      }
      const alreadyRecorded = uniqueNames.filter((fname) => recordedConfirmSet.has(fname));
      if (alreadyRecorded.length) {
        die(`confirm file(s) already recorded in rounds.json: ${alreadyRecorded.join(', ')}`);
      }
      for (const fname of uniqueNames) {
        if (!existsSync(join(T.ev, fname))) die(`--confirm: ${fname} does not exist in ${T.ev}`);
        const parsed = parseConfirmFile(T.ev, fname);
        if (parsed.is_challenge) die(`--confirm: ${fname} confirms a design challenge (${parsed.confirms.join(', ')}), not a post-build fix round`);
        confirmObjs.push(parsed);
      }
      if (confirmObjs.length > 1) {
        confirmObjs.sort((a, b) => a.number - b.number);
        const accepted = [confirmObjs[0]];
        for (let i = 1; i < confirmObjs.length; i++) {
          const item = confirmObjs[i];
          if (!canGroupParallel(T, accepted, item)) {
            die(`--confirm: ${item.file} cannot be grouped in parallel with ${accepted.map((c) => c.file).join(', ')} — confirms in one round must share identical Commit: SHAs and disjoint Confirms: targets`);
          }
          accepted.push(item);
        }
      }
      const selectedSet = new Set(confirmObjs.map((c) => c.file));
      const minSelectedNum = Math.min(...confirmObjs.map((c) => c.number));
      const earlierBlocking = currentUnrecorded.filter((u) => {
        if (u.number >= minSelectedNum || selectedSet.has(u.file)) return false;
        if (canGroupParallel(T, confirmObjs, u)) return false;
        return true;
      });
      if (earlierBlocking.length) {
        const selectedNames = confirmObjs.map((c) => c.file).join(', ');
        const earlierNames = earlierBlocking.map((u) => u.file).join(', ');
        die(`cannot record ${selectedNames} before earlier unrecorded confirm file(s): ${earlierNames} — record earlier rounds first (or pass them together if parallel on the same commits)`);
      }
    } else {
      if (!currentUnrecorded.length) die('no unrecorded post-build confirm-<n>.md found');
      const groups = groupConsecutiveConfirms(T, currentUnrecorded);
      confirmObjs = groups[0];
    }

    const explicitBase = opts.base.length ? parseRepoShaList(T, opts.base, '--base') : {};
    const explicitHead = opts.head.length ? parseRepoShaList(T, opts.head, '--head') : {};

    // Check if confirmObjs are parallel boundary confirms matching the latest recorded round in currentDelivery.
    let mergeIntoPrev = false;
    let prevConfirmObjs = [];
    if (prevRound && (opts.round === null || opts.round === prevRound.round)) {
      const prevFiles = (Array.isArray(prevRound.confirms) ? prevRound.confirms : []).map((f) => basename(f));
      prevConfirmObjs = prevFiles
        .filter((f) => existsSync(join(T.ev, f)))
        .map((f) => parseConfirmFile(T.ev, f));
      const noFileOverlap = !confirmObjs.some((c) => prevFiles.includes(c.file));
      const headCompatible = Object.entries(explicitHead).every(([repo, sha]) => prevRound.head?.[repo] === sha);
      const baseCompatible = Object.entries(explicitBase).every(([repo, sha]) => prevRound.base?.[repo] === sha);
      if (prevConfirmObjs.length > 0 && noFileOverlap && headCompatible && baseCompatible) {
        const running = [...prevConfirmObjs];
        let allParallel = true;
        for (const c of confirmObjs) {
          if (!canGroupParallel(T, running, c)) { allParallel = false; break; }
          running.push(c);
        }
        if (allParallel) mergeIntoPrev = true;
      }
    }

    let roundNum;
    if (mergeIntoPrev) {
      roundNum = prevRound.round;
    } else {
      roundNum = opts.round ?? (deliveryExisting.length ? Math.max(...deliveryExisting.map((r) => r.round)) + 1 : 1);
      if (deliveryExisting.some((r) => r.round === roundNum)) {
        die(`round ${roundNum} is already recorded in delivery ${currentDelivery}`);
      }
    }

    const effectiveConfirms = mergeIntoPrev
      ? [...prevConfirmObjs, ...confirmObjs].sort((a, b) => a.number - b.number)
      : confirmObjs;

    const confirmCommitsByRepo = {};
    for (const c of effectiveConfirms) {
      for (const cm of c.commits) confirmCommitsByRepo[cm.repo] = cm.sha;
    }

    const baseMap = {};
    const headMap = {};
    for (const w of T.repos) {
      if (explicitBase[w.name]) baseMap[w.name] = explicitBase[w.name];
      else if (mergeIntoPrev && prevRound?.base?.[w.name]) baseMap[w.name] = prevRound.base[w.name];
      else if (!mergeIntoPrev && prevRound?.head?.[w.name]) baseMap[w.name] = prevRound.head[w.name];
      else if (w.base) baseMap[w.name] = w.base;

      if (explicitHead[w.name]) headMap[w.name] = explicitHead[w.name];
      else if (confirmCommitsByRepo[w.name]) {
        const full = git(w.path, 'rev-parse', `${confirmCommitsByRepo[w.name]}^{commit}`);
        headMap[w.name] = full || confirmCommitsByRepo[w.name];
      } else if (mergeIntoPrev && prevRound?.head?.[w.name]) headMap[w.name] = prevRound.head[w.name];
      else if (w.head) headMap[w.name] = w.head;
    }

    const repoDiff = computeRepoDiff(T, baseMap, headMap);

    // Aggregate confirm data across all confirms in this round.
    const agg = aggregateConfirms(effectiveConfirms);
    const parsedOpenIds = [...agg.open_ids];
    const againIds = [...agg.again_ids];
    const foundIds = [...agg.found_ids];
    const addUnique = (arr, id) => { if (id && !arr.includes(id)) arr.push(id); };
    if (mergeIntoPrev && Array.isArray(prevRound.found_ids)) {
      for (const id of prevRound.found_ids) addUnique(foundIds, id);
    }

    // Merge --found if provided.
    const callerFound = opts.found.flatMap((v) => v.split(',')).map((s) => s.trim()).filter(Boolean);
    for (const id of callerFound) addUnique(foundIds, id);

    // Cross-check --open if provided (normalizing "<file> <id>" to "<file>:<id>" before deduplicating/matching).
    const mismatches = [];
    const mergedOpenIds = [...parsedOpenIds];
    if (mergeIntoPrev && Array.isArray(prevRound.open_ids)) {
      const prevAgg = aggregateConfirms(prevConfirmObjs);
      for (const id of prevRound.open_ids) {
        if (!prevAgg.open_ids.includes(id)) addUnique(mergedOpenIds, id);
      }
    }
    if (opts.open.length) {
      const callerOpen = [];
      for (const tok of opts.open.flatMap((v) => v.split(',')).map(normalizeFindingToken).filter(Boolean)) {
        addUnique(callerOpen, tok);
      }
      const matchesParsed = (cid, pid) => cid === pid || (!cid.includes(':') && pid.endsWith(`:${cid}`));

      if (agg.verdict_open !== null && callerOpen.length !== agg.verdict_open) {
        mismatches.push(`--open listed ${callerOpen.length} item(s) but confirm Verdict says open: ${agg.verdict_open}`);
      }
      const omitted = parsedOpenIds.filter((pid) => !callerOpen.some((cid) => matchesParsed(cid, pid)));
      if (omitted.length) {
        mismatches.push(`--open omitted confirm open ID(s): ${omitted.join(', ')}`);
      }
      const extra = callerOpen.filter((cid) => !parsedOpenIds.some((pid) => matchesParsed(cid, pid)));
      if (extra.length) {
        mismatches.push(`--open included ID(s) not parsed from confirm: ${extra.join(', ')}`);
        for (const id of extra) addUnique(mergedOpenIds, id);
      }
      if (mismatches.length) {
        for (const m of mismatches) console.error(`loop: warning: ${m}`);
      }
    }

    const openCount = Math.max(
      agg.verdict_open ?? 0,
      mergedOpenIds.length,
      agg.any_open_no_num && mergedOpenIds.length === 0 ? 1 : 0
    );

    // Snapshot reconsiders currently on disk EXCEPT any that belong to this round or a later round
    // in this delivery (explicit Round: >= roundNum, OR an un-numbered reconsider already paired to
    // (currentDelivery, rn) with rn >= roundNum) AND was NOT already in an earlier round's
    // reconsiders_before or already paired to an earlier delivery or strictly earlier round.
    let reconsidersBefore;
    if (mergeIntoPrev) {
      reconsidersBefore = Array.isArray(prevRound.reconsiders_before) ? prevRound.reconsiders_before : [];
    } else {
      const { result: beforeRes, pairedByDelivery, deliveryOrder } = analyzeLoopInternal(T, { threshold });
      const deliveryRank = new Map(deliveryOrder.map((d, idx) => [d, idx]));
      const isEarlierDelivery = (d) => {
        if (d === currentDelivery) return false;
        const dRank = deliveryRank.get(d);
        const curRank = deliveryRank.get(currentDelivery);
        if (dRank !== undefined && curRank !== undefined) return dRank < curRank;
        return d < currentDelivery;
      };
      const beforeRoundOpen = beforeRes.delivery_rounds.some((x) => x.round === roundNum && x.open_count > 0);
      const openLaterRounds = new Set(
        beforeRes.delivery_rounds.filter((x) => x.round > roundNum && x.open_count > 0).map((x) => x.round)
      );
      const pairedToThisOrLater = new Set();
      const earlierReconsidersBefore = new Set(
        existingRounds.flatMap((r) => (Array.isArray(r.reconsiders_before) ? r.reconsiders_before : []))
      );
      const alreadyPairedEarlier = new Set();
      for (const [d, m] of pairedByDelivery.entries()) {
        for (const [rn, rec] of m.entries()) {
          if (isEarlierDelivery(d) || (d === currentDelivery && rn < roundNum)) {
            alreadyPairedEarlier.add(rec.file);
          } else if (d === currentDelivery && (rn > roundNum || (rn === roundNum && (openCount > 0 || beforeRoundOpen)))) {
            pairedToThisOrLater.add(rec.file);
          }
        }
      }
      reconsidersBefore = listFilesSorted(T, RECONSIDER_RX)
        .map((f) => parseReconsiderFile(T.ev, f))
        .filter((r) => !r.is_design_only)
        .filter((r) => {
          const sameDeliveryScope = r.delivery === null || r.delivery === currentDelivery;
          const explicitThisOrLater = r.round !== null && sameDeliveryScope && (
            (r.round === roundNum && (openCount > 0 || beforeRoundOpen))
            || openLaterRounds.has(r.round)
          );
          const pairedUnnumberedThisOrLater = r.round === null && sameDeliveryScope && pairedToThisOrLater.has(r.file);
          if (!explicitThisOrLater && !pairedUnnumberedThisOrLater) return true;
          if (earlierReconsidersBefore.has(r.file)) return true;
          if (alreadyPairedEarlier.has(r.file)) return true;
          return false;
        })
        .map((r) => r.file);
    }

    // Track earlier-delivery confirms on disk so unrecorded_confirms never flags them in later deliveries.
    const nextPriorSet = new Set(existingPriorConfirms);
    if (currentDelivery > 1) {
      for (const c of earlierUnrecorded) nextPriorSet.add(c.file);
    }
    for (const c of effectiveConfirms) nextPriorSet.delete(c.file);
    const priorConfirms = [...nextPriorSet].sort((a, b) => Number(a.match(CONFIRM_RX)?.[1] || 0) - Number(b.match(CONFIRM_RX)?.[1] || 0));

    const recordObj = {
      delivery: currentDelivery,
      round: roundNum,
      recorded_at: new Date().toISOString(),
      confirms: effectiveConfirms.map((c) => c.file),
      base: baseMap,
      head: headMap,
      repo_diff: repoDiff,
      verdict_open: agg.verdict_open,
      checked_count: agg.checked_count,
      entered_open_count: agg.entered_open_count,
      open_ids: mergedOpenIds,
      again_ids: againIds,
      found_ids: foundIds,
      open_count: openCount,
      mismatches,
      reconsiders_before: reconsidersBefore,
    };

    if (mergeIntoPrev) {
      const idx = existingRounds.indexOf(prevRound);
      if (idx >= 0) existingRounds[idx] = recordObj;
      else existingRounds.push(recordObj);
    } else {
      existingRounds.push(recordObj);
    }
    writeJsonAtomic(roundsPath, {
      version: 1,
      ticket: T.id,
      ...(priorConfirms.length ? { prior_confirms: priorConfirms } : {}),
      rounds: existingRounds,
    });

    const res = analyzeLoop(T, { threshold });
    writeLoopState(T, res);

    if (opts.json) console.log(JSON.stringify({ ...res, recorded_round: recordObj, mismatches }, null, 2));
    else console.log(formatSummary(res, { mismatches }));
    process.exit(res.ok ? 0 : 1);
  }
}

const invoked = process.argv[1] && (() => { try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; } })();
if (invoked) main();
