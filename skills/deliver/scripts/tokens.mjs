#!/usr/bin/env node
// tokens: best-effort, harness-agnostic token accounting from exact recorded worker session IDs.
// Usage:
//   node tokens.mjs <ticket-folder> [--json]
//   node tokens.mjs record <ticket-folder> --role <role> --tool <tool> --session <session-id> [--instance <n>] [--model <id>] [--json]
// Discovers session IDs from (1) evidence/sessions.jsonl, (2) evidence/dispatch-*.json if present, and
// (3) inline `(session <tool>:<id>)` or `(session <id>)` tags on start/return lines of evidence/log.md.
// Reads exact session logs under ~/.claude, ~/.codex, and ~/.pi by session_id only — never guesses by time window,
// never reads or prints message contents or secrets, and never writes to evidence/log.md.
// Exit 0 on check (even when "not available") and on valid record; exit 2 on invalid args, invalid session ID, or missing STATE.md.
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { ticket, ticketDir, read } from './ticket.mjs';

const KNOWN_TOOLS = new Set(['claude', 'codex', 'pi', 'agy']);
const roundCost = (n) => Math.round(n * 1e6) / 1e6;

export function isValidSessionId(id) {
  if (typeof id !== 'string') return false;
  if (!/^[A-Za-z0-9._:-]{4,128}$/.test(id)) return false;
  if (id.includes('..')) return false;
  return true;
}

function walkJsonlFiles(rootDir, predicate) {
  const results = [];
  if (!rootDir || !existsSync(rootDir)) return results;
  const visited = new Set();
  const stack = [rootDir];
  while (stack.length) {
    const dir = stack.pop();
    let real;
    try { real = realpathSync(dir); } catch { continue; }
    if (visited.has(real)) continue;
    visited.add(real);
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
        if (predicate(full, ent.name)) results.push(full);
      }
    }
  }
  return results.sort();
}

function readJsonlLines(filePath) {
  try {
    return readFileSync(filePath, 'utf8').replace(/\r\n?/g, '\n').split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

const HEADER_READ_BYTES = 16384;

function firstJsonLine(filePath) {
  let fd = null;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(HEADER_READ_BYTES);
    const bytesRead = readSync(fd, buf, 0, HEADER_READ_BYTES, 0);
    if (bytesRead <= 0) return null;
    const chunk = buf.subarray(0, bytesRead).toString('utf8').replace(/\r\n?/g, '\n');
    let pos = 0;
    while (pos < chunk.length) {
      const nl = chunk.indexOf('\n', pos);
      const line = (nl === -1 ? chunk.slice(pos) : chunk.slice(pos, nl)).trim();
      if (line) {
        try { return JSON.parse(line); } catch { return null; }
      }
      if (nl === -1) break;
      pos = nl + 1;
    }
  } catch {} finally {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
  }
  return null;
}

function findClaudeFiles(home, sessionId) {
  const roots = [join(home, '.claude', 'projects'), join(home, '.claude', 'sessions')];
  const want = new Set([`${sessionId}.jsonl`, `agent-${sessionId}.jsonl`]);
  return roots.flatMap((r) => walkJsonlFiles(r, (_full, name) => want.has(name)));
}

function parseClaudeSession(home, sessionId, files = findClaudeFiles(home, sessionId)) {
  if (!files.length) return { status: 'not available', reason: 'no claude session log found' };
  const keyed = new Map();
  const unkeyed = [];
  let hasCost = false;
  let unkeyedCost = 0;

  // Track type === "result" summary records separately: use resultUsage only when no per-message
  // usage records exist, and use resultCost only as a fallback when no per-message cost exists.
  let resultUsage = null;
  let resultCost = null;

  for (const file of files) {
    for (const raw of readJsonlLines(file)) {
      let entry;
      try { entry = JSON.parse(raw); } catch { continue; }
      const u = entry?.message?.usage || entry?.usage;
      const rawCost = entry?.costUSD ?? entry?.total_cost_usd;
      const cost = typeof rawCost === 'number' && Number.isFinite(rawCost) ? rawCost : null;

      if (entry?.type === 'result') {
        if (u && typeof u === 'object') {
          resultUsage = {
            uncached_input: Number(u.input_tokens) || 0,
            cache_read: Number(u.cache_read_input_tokens) || 0,
            cache_write: Number(u.cache_creation_input_tokens) || 0,
            output: Number(u.output_tokens) || 0,
          };
        }
        if (cost !== null) resultCost = cost;
        continue;
      }

      if (!u || typeof u !== 'object') continue;
      const rec = {
        uncached_input: Number(u.input_tokens) || 0,
        cache_read: Number(u.cache_read_input_tokens) || 0,
        cache_write: Number(u.cache_creation_input_tokens) || 0,
        output: Number(u.output_tokens) || 0,
      };
      const key = entry?.message?.id || entry?.requestId || null;
      if (key) {
        const prev = keyed.get(key);
        if (!prev) {
          keyed.set(key, { ...rec, cost });
        } else {
          keyed.set(key, {
            uncached_input: Math.max(prev.uncached_input, rec.uncached_input),
            cache_read: Math.max(prev.cache_read, rec.cache_read),
            cache_write: Math.max(prev.cache_write, rec.cache_write),
            output: Math.max(prev.output, rec.output),
            cost: cost !== null ? (prev.cost !== null ? Math.max(prev.cost, cost) : cost) : prev.cost,
          });
        }
      } else {
        unkeyed.push(rec);
        if (cost !== null) {
          hasCost = true;
          unkeyedCost += cost;
        }
      }
    }
  }

  const all = [...keyed.values(), ...unkeyed];
  if (!all.length) {
    if (!resultUsage) return { status: 'not available', reason: 'no usage records in claude session log' };
    const uncached = resultUsage.uncached_input;
    const cached = resultUsage.cache_read + resultUsage.cache_write;
    const output = resultUsage.output;
    const input = uncached + cached;
    return {
      status: 'ok',
      input_tokens: input,
      uncached_input_tokens: uncached,
      cached_input_tokens: cached,
      output_tokens: output,
      total_tokens: input + output,
      cost_usd: resultCost !== null ? roundCost(resultCost) : null,
    };
  }

  let uncached = 0;
  let cached = 0;
  let output = 0;
  let costTotal = unkeyedCost;
  for (const r of keyed.values()) {
    if (r.cost !== null) {
      hasCost = true;
      costTotal += r.cost;
    }
  }
  for (const r of all) {
    uncached += r.uncached_input;
    cached += r.cache_read + r.cache_write;
    output += r.output;
  }
  const input = uncached + cached;
  return {
    status: 'ok',
    input_tokens: input,
    uncached_input_tokens: uncached,
    cached_input_tokens: cached,
    output_tokens: output,
    total_tokens: input + output,
    cost_usd: hasCost ? roundCost(costTotal) : (resultCost !== null ? roundCost(resultCost) : null),
  };
}

function findCodexFiles(home, sessionId) {
  const root = join(home, '.codex', 'sessions');
  const candidates = walkJsonlFiles(root, (_full, name) => name === `${sessionId}.jsonl` || name.endsWith(`-${sessionId}.jsonl`));
  return candidates.filter((file) => {
    for (const raw of readJsonlLines(file)) {
      let entry;
      try { entry = JSON.parse(raw); } catch { continue; }
      if (entry?.type === 'session_meta' && entry?.payload?.id) {
        return entry.payload.id === sessionId;
      }
    }
    return true;
  });
}

function parseCodexSession(home, sessionId, files = findCodexFiles(home, sessionId)) {
  if (!files.length) return { status: 'not available', reason: 'no codex session log found' };
  let lastTotal = null;
  let fallbackCount = 0;
  let fbInput = 0;
  let fbCached = 0;
  let fbOutput = 0;
  let cumulativeCost = null;
  let hasIncCost = false;
  let incCostTotal = 0;

  for (const file of files) {
    let fileCumulativeCost = null;
    for (const raw of readJsonlLines(file)) {
      let entry;
      try { entry = JSON.parse(raw); } catch { continue; }

      // Treat total_cost_usd fields as cumulative last-value (overwrite, never +=),
      // separate from incremental per-turn cost_usd fields.
      const cumCost = entry?.total_cost_usd ?? entry?.payload?.info?.total_cost_usd ?? entry?.payload?.total_cost_usd;
      if (typeof cumCost === 'number' && Number.isFinite(cumCost)) {
        fileCumulativeCost = cumCost;
      } else {
        const incCost = entry?.cost_usd ?? entry?.costUSD ?? entry?.payload?.cost_usd ?? entry?.payload?.info?.last_cost_usd;
        if (typeof incCost === 'number' && Number.isFinite(incCost)) {
          hasIncCost = true;
          incCostTotal += incCost;
        }
      }

      if (entry?.type === 'event_msg' && entry?.payload?.type === 'token_count') {
        const info = entry?.payload?.info;
        if (info?.total_token_usage && typeof info.total_token_usage === 'object') {
          lastTotal = info.total_token_usage;
        } else if (info?.last_token_usage && typeof info.last_token_usage === 'object') {
          const u = info.last_token_usage;
          fallbackCount++;
          fbInput += Number(u.input_tokens) || 0;
          fbCached += Number(u.cached_input_tokens) || 0;
          fbOutput += Number(u.output_tokens) || 0;
        }
      } else if (entry?.usage && typeof entry.usage === 'object') {
        const u = entry.usage;
        fallbackCount++;
        fbInput += Number(u.input_tokens) || 0;
        fbCached += Number(u.cached_input_tokens) || 0;
        fbOutput += Number(u.output_tokens) || 0;
      }
    }
    if (fileCumulativeCost !== null) {
      cumulativeCost = (cumulativeCost ?? 0) + fileCumulativeCost;
    }
  }

  const resolvedCost = cumulativeCost !== null
    ? roundCost(cumulativeCost)
    : (hasIncCost ? roundCost(incCostTotal) : null);

  if (lastTotal) {
    const input = Number(lastTotal.input_tokens) || 0;
    const cached = Number(lastTotal.cached_input_tokens) || 0;
    const uncached = Math.max(0, input - cached);
    const output = Number(lastTotal.output_tokens) || 0;
    const total = Number(lastTotal.total_tokens) || (input + output);
    return {
      status: 'ok',
      input_tokens: input,
      uncached_input_tokens: uncached,
      cached_input_tokens: cached,
      output_tokens: output,
      total_tokens: total,
      cost_usd: resolvedCost,
    };
  }

  if (fallbackCount > 0) {
    const uncached = Math.max(0, fbInput - fbCached);
    return {
      status: 'ok',
      input_tokens: fbInput,
      uncached_input_tokens: uncached,
      cached_input_tokens: fbCached,
      output_tokens: fbOutput,
      total_tokens: fbInput + fbOutput,
      cost_usd: resolvedCost,
    };
  }

  return { status: 'not available', reason: 'no usage records in codex session log' };
}

function buildPiIndex(home) {
  const roots = [join(home, '.pi', 'agent', 'sessions'), join(home, '.pi', 'sessions')];
  const byHeaderId = new Map();
  const noHeaderFiles = [];
  for (const root of roots) {
    const all = walkJsonlFiles(root, () => true);
    for (const file of all) {
      const first = firstJsonLine(file);
      const headerIsSession = first && first.type === 'session' && typeof first.id === 'string';
      if (headerIsSession) {
        if (!byHeaderId.has(first.id)) byHeaderId.set(first.id, []);
        byHeaderId.get(first.id).push(file);
      } else {
        noHeaderFiles.push({ file, name: basename(file) });
      }
    }
  }
  return { byHeaderId, noHeaderFiles };
}

function findPiFiles(home, sessionId, piIndex = null) {
  const idx = piIndex || buildPiIndex(home);
  const matched = [...(idx.byHeaderId.get(sessionId) || [])];
  for (const entry of idx.noHeaderFiles) {
    const { file, name } = entry;
    if (name === `${sessionId}.jsonl` || name.endsWith(`-${sessionId}.jsonl`) || name.endsWith(`_${sessionId}.jsonl`)) {
      matched.push(file);
    }
  }
  return matched;
}

function parsePiSession(home, sessionId, files = findPiFiles(home, sessionId)) {
  if (!files.length) return { status: 'not available', reason: 'no pi session log found' };
  let count = 0;
  let uncached = 0;
  let cached = 0;
  let output = 0;
  let hasCost = false;
  let costTotal = 0;

  for (const file of files) {
    for (const raw of readJsonlLines(file)) {
      let entry;
      try { entry = JSON.parse(raw); } catch { continue; }
      let u = null;
      if (entry?.type === 'message' && entry?.message?.usage && typeof entry.message.usage === 'object') {
        if (entry.message.role && entry.message.role !== 'assistant') continue;
        u = entry.message.usage;
      } else if (entry?.usage && typeof entry.usage === 'object') {
        u = entry.usage;
      }
      if (!u) continue;
      count++;
      const uIn = Number(u.input ?? u.input_tokens ?? u.inputTokens ?? 0) || 0;
      const cRead = Number(u.cacheRead ?? u.cache_read_input_tokens ?? 0) || 0;
      const cWrite = Number(u.cacheWrite ?? u.cache_creation_input_tokens ?? 0) || 0;
      const uOut = Number(u.output ?? u.output_tokens ?? u.outputTokens ?? 0) || 0;
      uncached += uIn;
      cached += cRead + cWrite;
      output += uOut;
      const rawCost = u.cost?.total ?? (typeof u.cost === 'number' ? u.cost : null);
      if (typeof rawCost === 'number' && Number.isFinite(rawCost)) {
        hasCost = true;
        costTotal += rawCost;
      }
    }
  }

  if (!count) return { status: 'not available', reason: 'no usage records in pi session log' };
  const input = uncached + cached;
  return {
    status: 'ok',
    input_tokens: input,
    uncached_input_tokens: uncached,
    cached_input_tokens: cached,
    output_tokens: output,
    total_tokens: input + output,
    cost_usd: hasCost ? roundCost(costTotal) : null,
  };
}

function discoverSessions(T) {
  const entries = [];
  const seenToolId = new Set();
  const seenIds = new Set();
  const seenUntyped = new Set();

  const pushEntry = (raw, source) => {
    const tool = String(raw.tool || '').trim().toLowerCase();
    const sessionId = typeof raw.session_id === 'string' ? raw.session_id.trim() : '';
    const role = String(raw.role || '').trim() || null;
    const instance = raw.instance !== undefined && raw.instance !== null && raw.instance !== '' ? raw.instance : null;
    const model = String(raw.model || '').trim() || null;

    if (sessionId) {
      if (tool) {
        const key = `${tool}:${sessionId}`;
        if (seenToolId.has(key) || seenUntyped.has(sessionId)) return;
        seenToolId.add(key);
        seenIds.add(sessionId);
      } else {
        if (seenIds.has(sessionId)) return;
        seenUntyped.add(sessionId);
        seenIds.add(sessionId);
      }
    }

    entries.push({ role, instance, tool: tool || null, model, session_id: sessionId || null, source });
  };

  // 1. evidence/sessions.jsonl
  const sessionsPath = join(T.ev, 'sessions.jsonl');
  if (existsSync(sessionsPath)) {
    for (const line of read(sessionsPath).split('\n').filter(Boolean)) {
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === 'object') pushEntry(obj, 'sessions.jsonl');
      } catch {}
    }
  }

  // 2. evidence/dispatch-*.json (optional)
  const dispatches = T.names
    .filter((f) => !f.includes('/') && /^dispatch-.*\.json$/.test(f))
    .sort();
  for (const fname of dispatches) {
    try {
      const obj = JSON.parse(read(join(T.ev, fname)));
      if (obj && typeof obj === 'object') {
        pushEntry({ ...obj, session_id: obj.session_id ?? obj.sessionId ?? '' }, fname);
      }
    } catch {}
  }

  // 3. evidence/log.md inline `(session <tool>:<id>)` or `(session <id>)` tags on start/return lines
  const logText = read(join(T.ev, 'log.md'));
  if (logText) {
    for (const line of logText.split('\n')) {
      const lm = line.trim().match(/^\S+\s+(?:start|return)\s+([^\s:(]+)/);
      if (!lm) continue;
      const role = lm[1];
      for (const sm of line.matchAll(/\(\s*session\s+([^)\s]+)\s*\)/gi)) {
        const token = sm[1].trim();
        const colon = token.indexOf(':');
        let tool = '';
        let sid = token;
        if (colon > 0) {
          const maybeTool = token.slice(0, colon).toLowerCase();
          if (KNOWN_TOOLS.has(maybeTool) || /^[a-z][a-z0-9_-]{1,15}$/.test(maybeTool)) {
            tool = maybeTool;
            sid = token.slice(colon + 1);
          }
        }
        pushEntry({ role, tool, session_id: sid }, 'log.md');
      }
    }
  }

  return entries;
}

export function tokensOf(ticketFolder, { home = process.env.HOME || homedir() } = {}) {
  const T = ticket(ticketFolder);
  const discovered = discoverSessions(T);
  if (!discovered.length) return null;

  const workers = [];
  const byTool = new Map();
  let piIndex = null;
  const getPiFiles = (sessionId) => {
    if (!piIndex) piIndex = buildPiIndex(home);
    return findPiFiles(home, sessionId, piIndex);
  };
  let available = 0;
  let unavailable = 0;
  let inputTokens = 0;
  let uncachedInputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let hasAnyCost = false;
  let totalCost = 0;

  for (const item of discovered) {
    let resolvedTool = item.tool;
    let parsed;

    if (!item.session_id || !isValidSessionId(item.session_id)) {
      parsed = { status: 'not available', reason: item.session_id ? 'invalid session_id' : 'missing session_id' };
    } else if (!resolvedTool) {
      const candidates = [
        { tool: 'claude', files: findClaudeFiles(home, item.session_id), parse: parseClaudeSession },
        { tool: 'codex', files: findCodexFiles(home, item.session_id), parse: parseCodexSession },
        { tool: 'pi', files: getPiFiles(item.session_id), parse: parsePiSession },
      ].filter((c) => c.files.length > 0);
      if (candidates.length === 1) {
        resolvedTool = candidates[0].tool;
        parsed = candidates[0].parse(home, item.session_id, candidates[0].files);
      } else if (candidates.length > 1) {
        parsed = { status: 'not available', reason: 'ambiguous session_id across tools' };
      } else {
        parsed = { status: 'not available', reason: 'no session log found' };
      }
    } else if (resolvedTool === 'claude') {
      parsed = parseClaudeSession(home, item.session_id);
    } else if (resolvedTool === 'codex') {
      parsed = parseCodexSession(home, item.session_id);
    } else if (resolvedTool === 'pi') {
      parsed = parsePiSession(home, item.session_id, getPiFiles(item.session_id));
    } else {
      parsed = { status: 'not available', reason: `unsupported tool "${resolvedTool}"` };
    }

    const toolKey = resolvedTool || 'unknown';
    let toolAgg = byTool.get(toolKey);
    if (!toolAgg) {
      toolAgg = {
        workers: 0,
        available_workers: 0,
        input_tokens: 0,
        cached_input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
        cost_usd: null,
        _hasCost: false,
        _costSum: 0,
      };
      byTool.set(toolKey, toolAgg);
    }
    toolAgg.workers++;

    if (parsed.status === 'ok') {
      available++;
      inputTokens += parsed.input_tokens;
      uncachedInputTokens += parsed.uncached_input_tokens;
      cachedInputTokens += parsed.cached_input_tokens;
      outputTokens += parsed.output_tokens;
      totalTokens += parsed.total_tokens;
      if (parsed.cost_usd !== null) {
        hasAnyCost = true;
        totalCost += parsed.cost_usd;
        toolAgg._hasCost = true;
        toolAgg._costSum += parsed.cost_usd;
      }
      toolAgg.available_workers++;
      toolAgg.input_tokens += parsed.input_tokens;
      toolAgg.cached_input_tokens += parsed.cached_input_tokens;
      toolAgg.output_tokens += parsed.output_tokens;
      toolAgg.total_tokens += parsed.total_tokens;
      workers.push({
        role: item.role,
        instance: item.instance,
        tool: resolvedTool,
        model: item.model,
        session_id: item.session_id,
        source: item.source,
        status: 'ok',
        input_tokens: parsed.input_tokens,
        uncached_input_tokens: parsed.uncached_input_tokens,
        cached_input_tokens: parsed.cached_input_tokens,
        output_tokens: parsed.output_tokens,
        total_tokens: parsed.total_tokens,
        cost_usd: parsed.cost_usd,
      });
    } else {
      unavailable++;
      workers.push({
        role: item.role,
        instance: item.instance,
        tool: resolvedTool,
        model: item.model,
        session_id: item.session_id,
        source: item.source,
        status: 'not available',
        reason: parsed.reason,
      });
    }
  }

  const cleanByTool = Object.fromEntries(
    [...byTool.entries()].map(([k, v]) => [k, {
      workers: v.workers,
      available_workers: v.available_workers,
      input_tokens: v.input_tokens,
      cached_input_tokens: v.cached_input_tokens,
      output_tokens: v.output_tokens,
      total_tokens: v.total_tokens,
      cost_usd: v._hasCost ? roundCost(v._costSum) : null,
    }])
  );

  return {
    ticket: T.id,
    status: available > 0 && unavailable > 0 ? 'partial' : available > 0 ? 'ok' : 'not available',
    available_workers: available,
    unavailable_workers: unavailable,
    input_tokens: inputTokens,
    uncached_input_tokens: uncachedInputTokens,
    cached_input_tokens: cachedInputTokens,
    output_tokens: outputTokens,
    total_tokens: totalTokens,
    cost_usd: hasAnyCost ? roundCost(totalCost) : null,
    by_tool: cleanByTool,
    workers,
  };
}

function die(msg) {
  console.error(`tokens: ${msg}`);
  process.exit(2);
}

function main() {
  const args = process.argv.slice(2);
  let cmd = 'read';
  let ticketArg = '.';
  let rest = [];

  if (args[0] === 'record') {
    cmd = 'record';
    if (args[1] && !args[1].startsWith('-')) {
      ticketArg = args[1];
      rest = args.slice(2);
    } else {
      rest = args.slice(1);
    }
  } else if (args[0] && !args[0].startsWith('-') && args[1] === 'record') {
    cmd = 'record';
    ticketArg = args[0];
    rest = args.slice(2);
  } else if (args[0] && !args[0].startsWith('-')) {
    ticketArg = args[0];
    rest = args.slice(1);
  } else {
    rest = args;
  }

  const opts = { json: false, role: '', tool: '', session: '', instance: null, model: '' };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--json') { opts.json = true; continue; }
    if (cmd !== 'record') die(`unknown argument "${a}"`);
    const needVal = () => {
      if (i + 1 >= rest.length) die(`missing value for ${a}`);
      return rest[++i];
    };
    if (a === '--role') opts.role = needVal().trim();
    else if (a === '--tool') opts.tool = needVal().trim().toLowerCase();
    else if (a === '--session') opts.session = needVal().trim();
    else if (a === '--instance') {
      const v = needVal().trim();
      if (!/^[1-9]\d*$/.test(v)) die(`--instance must be a positive integer, got "${v}"`);
      opts.instance = Number(v);
    } else if (a === '--model') opts.model = needVal().trim();
    else die(`unknown argument "${a}"`);
  }

  const dir = ticketDir(ticketArg, 'tokens');
  const T = ticket(dir);

  if (cmd === 'record') {
    if (!opts.role) die('record requires --role <role>');
    if (!opts.tool) die('record requires --tool <tool>');
    if (!opts.session) die('record requires --session <session-id>');
    if (!isValidSessionId(opts.session)) die(`invalid --session "${opts.session}": must match /^[A-Za-z0-9._:-]{4,128}$/ without ".."`);
    const entry = {
      role: opts.role,
      instance: opts.instance,
      tool: opts.tool,
      model: opts.model || null,
      session_id: opts.session,
      recorded_at: new Date().toISOString(),
    };
    mkdirSync(T.ev, { recursive: true });
    appendFileSync(join(T.ev, 'sessions.jsonl'), JSON.stringify(entry) + '\n');
    if (opts.json) console.log(JSON.stringify(entry, null, 2));
    else console.log(`${T.id}: recorded session ${entry.tool}:${entry.session_id} for ${entry.role}`);
    process.exit(0);
  }

  const res = tokensOf(dir);
  if (!res) {
    if (opts.json) console.log(JSON.stringify({ ticket: T.id, status: 'not available', reason: 'no session IDs recorded' }, null, 2));
    else console.log(`${T.id}: tokens not available (no session IDs recorded)`);
    process.exit(0);
  }

  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
  } else if (res.status === 'not available') {
    console.log(`${res.ticket}: tokens not available (0/${res.unavailable_workers} sessions matched)`);
  } else {
    const costStr = res.cost_usd !== null ? `, $${res.cost_usd.toFixed(4)}` : '';
    console.log(`${res.ticket}: tokens ${res.status} — ${res.total_tokens} total (${res.input_tokens} in [${res.cached_input_tokens} cached], ${res.output_tokens} out${costStr}; ${res.available_workers}/${res.available_workers + res.unavailable_workers} sessions)`);
  }
  process.exit(0);
}

const invoked = process.argv[1] && (() => { try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; } })();
if (invoked) main();
