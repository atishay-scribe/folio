// Finds the coding-agent conversation running in each tab (Claude Code,
// Codex, Cursor's agent CLI, Antigravity's agy) so a restart can resume it.
//
// Each agent saves its conversations under ~, keyed by an id that its CLI
// accepts to resume. We find the agent's process under the tab's shell, then
// the id, most precise source first:
//   1. a per-process record (Claude Code writes ~/.claude/sessions/<pid>.json)
//   2. the session file the process holds open (Codex's rollout, Cursor's store.db)
//   3. the newest session file for its directory written since it started
// When none of those works, the tab still resumes the agent's most recent
// conversation in that directory (`claude --continue`, `codex resume --last`…).

const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = os.homedir();
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const SAFE_ID = /^[\w.-]{1,128}$/; // ids go into a shell command
const NEW = { new: true }; // the agent was open but no conversation had started

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

const mtime = (file) => {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
};

const listDir = (dir) => {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
};

// Newest of `files` written since `since` (ms) that no other tab has claimed.
function newest(files, since, claimed) {
  let best = null;
  let bestTime = since - 5000; // a little slack for clock rounding
  for (const file of files) {
    const t = mtime(file);
    if (t > bestTime && !claimed.has(file)) [best, bestTime] = [file, t];
  }
  return best;
}

// Days a session started on, as Codex's sessions/YYYY/MM/DD folders: today back to `since`.
function dayDirs(root, since) {
  const dirs = [];
  const pad = (n) => String(n).padStart(2, '0');
  for (let t = Date.now(), n = 0; n < 31 && t >= since - 86_400_000; t -= 86_400_000, n++) {
    const d = new Date(t);
    dirs.push(path.join(root, String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate())));
  }
  return dirs;
}

// args: the process's full command line. Matching it, not node-pty's process
// name, matters: macOS reports a symlinked binary's target, so Claude Code
// shows up as "2.1.339", and Cursor's agent as "node".
const AGENTS = {
  claude: {
    match: (args) => /(^|\/)claude(\s|$)|\/claude\/versions\/|@anthropic-ai\/claude-code/.test(args),
    resume: (id) => (id ? `claude --resume ${id}` : 'claude --continue'),
    start: 'claude',
    find(proc, claimed) {
      // Transcripts live in ~/.claude/projects/<cwd, every non-alphanumeric as "-">/<id>.jsonl.
      const projects = path.join(HOME, '.claude', 'projects');
      for (const pid of proc.pids) {
        const record = readJson(path.join(HOME, '.claude', 'sessions', `${pid}.json`));
        if (record?.pid !== pid || !UUID.test(record.sessionId || '')) continue;
        const file = listDir(projects)
          .map((dir) => path.join(projects, dir, `${record.sessionId}.jsonl`))
          .find((f) => mtime(f));
        // No transcript yet: nothing was said in it, so a fresh `claude` is the faithful restore.
        return file ? { id: record.sessionId, file } : NEW;
      }
      if (!proc.cwd) return null;
      const dir = path.join(projects, proc.cwd.replace(/[^a-zA-Z0-9]/g, '-'));
      const files = listDir(dir)
        .filter((f) => f.endsWith('.jsonl'))
        .map((f) => path.join(dir, f));
      const file = newest(files, proc.start, claimed);
      return file && { id: path.basename(file, '.jsonl'), file };
    },
  },

  codex: {
    match: (args) => /(^|\/)codex(\s|$)|@openai\/codex/.test(args),
    resume: (id) => (id ? `codex resume ${id}` : 'codex resume --last'),
    start: 'codex',
    find(proc, claimed) {
      // ~/.codex/sessions/YYYY/MM/DD/rollout-<timestamp>-<uuid>.jsonl, held open while it runs.
      const open = proc.files.find((f) => /\/\.codex\/sessions\/.*rollout-.*\.jsonl$/.test(f));
      if (open) return { id: path.basename(open).match(new RegExp(UUID.source + '(?=\\.jsonl$)', 'i'))?.[0], file: open };
      const root = path.join(process.env.CODEX_HOME || path.join(HOME, '.codex'), 'sessions');
      const files = dayDirs(root, proc.start).flatMap((dir) =>
        listDir(dir)
          .filter((f) => f.startsWith('rollout-') && f.endsWith('.jsonl'))
          .map((f) => path.join(dir, f)),
      );
      // Only rollouts for this directory: their first line is session_meta with the cwd.
      const mine = files.filter((f) => {
        try {
          const fd = fs.openSync(f, 'r');
          const buf = Buffer.alloc(4096);
          fs.readSync(fd, buf, 0, buf.length, 0);
          fs.closeSync(fd);
          return buf.toString('utf8').includes(JSON.stringify(proc.cwd));
        } catch {
          return false;
        }
      });
      const file = newest(mine, proc.start, claimed);
      return file && { id: path.basename(file).match(UUID)?.[0], file };
    },
  },

  cursor: {
    // Installed as ~/.local/share/cursor-agent/versions/<v>/, run by its bundled node.
    match: (args) => /(^|\/)(cursor-agent)(\s|$)|\/cursor-agent\//.test(args),
    resume: (id) => (id ? `cursor-agent --resume ${id}` : 'cursor-agent resume'),
    start: 'cursor-agent',
    find(proc, claimed) {
      // ~/.cursor/chats/<workspace hash>/<chat id>/store.db, an SQLite file kept open.
      const re = /\/\.cursor\/chats\/[^/]+\/([^/]+)\/store\.db$/;
      const open = proc.files.find((f) => re.test(f));
      if (open) return { id: open.match(re)[1], file: open };
      const root = path.join(HOME, '.cursor', 'chats');
      const files = listDir(root).flatMap((ws) =>
        listDir(path.join(root, ws)).map((chat) => path.join(root, ws, chat, 'store.db')),
      );
      const file = newest(files, proc.start, claimed);
      return file && { id: file.match(re)?.[1], file };
    },
  },

  agy: {
    match: (args) => /(^|\/)agy(\s|$)/.test(args),
    resume: (id) => (id ? `agy --conversation ${id}` : 'agy --continue'),
    start: 'agy',
    find(proc) {
      // Maps each workspace to its most recently active conversation.
      const last = readJson(path.join(HOME, '.gemini', 'antigravity-cli', 'cache', 'last_conversations.json'));
      return (proc.cwd && last?.[proc.cwd]) || null;
    },
  },
};

// The shell command that resumes `agent` ({ kind, id, new }), or null.
function resumeCommand(agent) {
  const def = agent && AGENTS[agent.kind];
  if (!def) return null;
  if (agent.new) return def.start;
  return def.resume(typeof agent.id === 'string' && SAFE_ID.test(agent.id) ? agent.id : null);
}

function run(cmd, args) {
  return new Promise((resolve) => {
    // Non-zero exits still print what they can (e.g. lsof when a pid is gone).
    execFile(cmd, args, { maxBuffer: 32 * 1024 * 1024, timeout: 3000 }, (_err, stdout) => resolve(stdout || ''));
  });
}

// Every process: pid, ppid, pgid, tpgid (the tty's foreground group), start time, command line.
async function processTable() {
  const out = await run('/bin/ps', ['-axww', '-o', 'pid=,ppid=,pgid=,tpgid=,lstart=,args=']);
  const procs = new Map();
  for (const line of out.split('\n')) {
    // lstart is five fields, e.g. "Mon Dec 21 06:13:18 2026".
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$/);
    if (!m) continue;
    const [, pid, ppid, pgid, tpgid, lstart, args] = m;
    procs.set(Number(pid), {
      pid: Number(pid),
      ppid: Number(ppid),
      pgid: Number(pgid),
      tpgid: Number(tpgid),
      start: new Date(lstart).getTime() || 0,
      args,
    });
  }
  return procs;
}

// cwd and open files of each pid.
async function openFiles(pids) {
  const result = new Map(pids.map((pid) => [pid, { cwd: null, files: [] }]));
  if (!pids.length) return result;
  const out = await run('/usr/sbin/lsof', ['-a', '-p', pids.join(','), '-Fpfn']);
  let cur = null;
  let fd = null;
  for (const line of out.split('\n')) {
    const v = line.slice(1);
    if (line[0] === 'p') cur = result.get(Number(v));
    else if (line[0] === 'f') fd = v;
    else if (line[0] === 'n' && cur) {
      if (fd === 'cwd') cur.cwd = v;
      else if (v.startsWith(HOME + '/.')) cur.files.push(v);
    }
  }
  return result;
}

// The agent running under the shell `shellPid`: the shallowest matching
// descendant, preferring one in the terminal's foreground group.
function agentProcess(procs, shellPid) {
  const children = new Map();
  for (const p of procs.values()) {
    if (!children.has(p.ppid)) children.set(p.ppid, []);
    children.get(p.ppid).push(p);
  }
  // The agent and everything under it: npm's `codex` is a node wrapper whose
  // native child is the one holding the session open.
  const withDescendants = (pid) => {
    const pids = [pid];
    for (let i = 0; i < pids.length; i++) pids.push(...(children.get(pids[i]) || []).map((c) => c.pid));
    return pids;
  };
  let found = null;
  const queue = [...(children.get(shellPid) || [])];
  while (queue.length) {
    const p = queue.shift();
    const kind = Object.keys(AGENTS).find((k) => AGENTS[k].match(p.args));
    if (kind && (!found || p.pgid === p.tpgid)) {
      found = { ...p, kind, pids: withDescendants(p.pid) };
      if (p.pgid === p.tpgid) break;
    }
    queue.push(...(children.get(p.pid) || []));
  }
  return found;
}

// shellPids -> Map(shellPid -> { kind, id } | null). Never throws.
async function detectAgents(shellPids) {
  const found = new Map();
  try {
    const procs = await processTable();
    const agents = new Map();
    for (const pid of shellPids) {
      const a = agentProcess(procs, pid);
      if (a) agents.set(pid, a);
    }
    const files = await openFiles([...agents.values()].flatMap((a) => a.pids));
    const claimed = new Set();
    for (const [shellPid, a] of agents) {
      a.cwd = files.get(a.pid)?.cwd || null;
      a.files = a.pids.flatMap((pid) => files.get(pid)?.files || []);
      let r = null;
      try {
        r = AGENTS[a.kind].find(a, claimed);
      } catch {
        // fall back to resuming the latest conversation
      }
      if (r?.file) claimed.add(r.file);
      const id = typeof r === 'string' ? r : r?.id;
      found.set(shellPid, {
        kind: a.kind,
        id: id && SAFE_ID.test(id) ? id : null,
        ...(r === NEW && { new: true }),
      });
    }
  } catch {
    // no agents found is a fine answer
  }
  return found;
}

module.exports = { detectAgents, resumeCommand };
