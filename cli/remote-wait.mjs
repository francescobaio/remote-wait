#!/usr/bin/env node
// Built by tools/build-cli.sh from cli/ and hooks/; do not edit.

// cli/bin.ts
import { spawn } from "node:child_process";
import { homedir } from "node:os";

// hooks/checks.ts
var MARK = "__RW__";
function quote(word) {
  return `'${word.replace(/'/g, `'\\''`)}'`;
}
function quotePath(path) {
  if (path === "~") return '"$HOME"';
  if (path.startsWith("~/")) return `"$HOME"/${quote(path.slice(2))}`;
  return quote(path);
}
var LOG_CHUNK = 1048576;
var TAIL_BYTES = 8192;
var TAIL_LINES = 20;
var SCAN_CHUNK = 262144;
function logLines(log, logOffset) {
  const lines = [
    `g=${quotePath(log.path)}`,
    `if [ -f "$g" ]; then`,
    `s=$(wc -c < "$g" | tr -d ' ')`,
    `echo "${MARK} lsize $s"`,
    `tail -c ${TAIL_BYTES} "$g" | tr '\r' '
' | sed 's/^/${MARK} lt /'; echo`
  ];
  if (log.error_regex !== void 0) {
    lines.push(
      `o=${Math.trunc(logOffset)}`,
      `if [ "$o" -lt 0 ]; then o=$s; elif [ "$s" -lt "$o" ]; then o=0; fi`,
      `n=$((s - o)); if [ "$n" -gt ${SCAN_CHUNK} ]; then n=${SCAN_CHUNK}; fi`,
      `echo "${MARK} lfrom $o $n"`,
      `if [ "$n" -gt 0 ]; then tail -c +$((o + 1)) "$g" | head -c "$n" | tr '\r' '
' | sed 's/^/${MARK} ln /'; echo; fi`
    );
  }
  lines.push(`else echo "${MARK} lsize -1"; fi`);
  return lines;
}
function script(condition, offset = 0, log, logOffset = -1) {
  const lines = [`echo "${MARK} now $(date -u +%Y-%m-%dT%H:%M:%SZ)"`];
  if (log) lines.push(...logLines(log, logOffset));
  switch (condition.kind) {
    case "process_exits":
      if (condition.pid !== void 0) {
        const pid = Math.trunc(condition.pid);
        lines.push(
          `a=$(ps -p ${pid} -o args= 2>/dev/null)`,
          `if [ -n "$a" ]; then echo "${MARK} alive 1"; printf '%s\\n' "$a" | sed 's/^/${MARK} proc ${pid} /'; else echo "${MARK} alive 0"; fi`
        );
      } else {
        lines.push(`echo "${MARK} self $$"`, `ps -eo pid=,ppid=,args= | sed 's/^ */${MARK} ps /'`);
      }
      break;
    case "file_exists":
      lines.push(`if [ -e ${quotePath(condition.path)} ]; then echo "${MARK} exists 1"; else echo "${MARK} exists 0"; fi`);
      break;
    case "log_matches":
      lines.push(
        `f=${quotePath(condition.path)}`,
        `if [ -f "$f" ]; then echo "${MARK} size $(wc -c < "$f" | tr -d ' ')"; else echo "${MARK} size -1"; fi`
      );
      if (offset >= 0) {
        lines.push(`if [ -f "$f" ]; then echo "${MARK} data"; tail -c +${offset + 1} "$f" | head -c ${LOG_CHUNK}; printf '\\n'; fi`);
      }
      break;
    case "gpu_free":
      lines.push(
        `o=$(nvidia-smi --query-gpu=index,memory.used --format=csv,noheader,nounits 2>&1); r=$?`,
        `echo "${MARK} smi $r"`,
        `printf '%s\\n' "$o" | sed 's/^/${MARK} gpu /'`
      );
      break;
    case "command_succeeds":
      lines.push(
        `o=$( (`,
        condition.command,
        `) 2>&1 </dev/null); r=$?`,
        `echo "${MARK} rc $r"`,
        `printf '%s\\n' "$o" | tail -n 15 | sed 's/^/${MARK} out /'`
      );
      break;
    case "slurm_job":
      lines.push(
        `j=${quote(condition.job_id)}`,
        `o=$(scontrol show job -o "$j" 2>&1); r=$?`,
        `echo "${MARK} src $r"`,
        `printf '%s\\n' "$o" | sed 's/^/${MARK} sc /'`,
        `if [ "$r" -ne 0 ]; then a=$(sacct -n -X -P -j "$j" -o JobID,State,ExitCode,Elapsed 2>&1); echo "${MARK} sar $?"; printf '%s\\n' "$a" | sed 's/^/${MARK} sa /'; fi`
      );
      break;
  }
  lines.push(`echo "${MARK} end"`);
  return `${lines.join("\n")}
`;
}
var PERMANENT = /Could not resolve hostname|Permission denied|Host key verification failed|No such file or directory.*ssh|Bad configuration option|Unsupported option/i;
function lastLine(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "" && !/^(WARNING|NumPy|To increase the performance|Learn more)/i.test(l));
  return (lines[lines.length - 1] ?? "").slice(0, 200);
}
function cut(text, max = 300) {
  return text.length > max ? `${text.slice(0, max - 1)}\u2026` : text;
}
var encoder = new TextEncoder();
function judge(condition, answer, offset = 0, log, logOffset = -1) {
  const marked = [];
  let data;
  const out = answer.stdout;
  const dataLine = out.startsWith(`${MARK} data
`) ? 0 : out.indexOf(`
${MARK} data
`);
  const dataAt = dataLine > 0 ? dataLine + 1 : dataLine;
  const head = dataAt >= 0 ? out.slice(0, dataAt) : out;
  for (const line of head.split("\n")) {
    if (!line.startsWith(`${MARK} `)) continue;
    const rest = line.slice(MARK.length + 1);
    const space = rest.indexOf(" ");
    marked.push(space < 0 ? [rest, ""] : [rest.slice(0, space), rest.slice(space + 1)]);
  }
  if (dataAt >= 0) {
    const body = out.slice(dataAt + MARK.length + 6);
    const endAt = body.lastIndexOf(`
${MARK} end`);
    if (endAt >= 0) {
      data = body.slice(0, endAt);
      marked.push(["end", ""]);
    }
  }
  if (!marked.some(([k]) => k === "end")) {
    const why = lastLine(answer.stderr) || `exit ${answer.exitCode}, no answer`;
    return { kind: "no_answer", note: why, isPermanent: PERMANENT.test(answer.stderr) };
  }
  const get = (key) => {
    var _a;
    return (_a = marked.find(([k]) => k === key)) == null ? void 0 : _a[1];
  };
  const all = (key) => marked.filter(([k]) => k === key).map(([, v2]) => v2);
  const v = judgeCondition(condition, get, all, data, offset);
  if (!log || v.kind === "no_answer") return v;
  const seen = seenLog(log, get, all, logOffset);
  if (seen.error !== void 0) {
    return { kind: "failed", detail: `${log.path} has the line: ${cut(seen.error.trim(), 300)}`, hostTime: get("now"), log: seen };
  }
  return { ...v, log: seen };
}
function seenLog(log, get, all, logOffset) {
  var _a;
  const size = Number(get("lsize") ?? "-1");
  if (size < 0) return { tail: [], isMissing: true, offset: Math.max(logOffset, 0) };
  const pieces = size > TAIL_BYTES ? all("lt").slice(1) : all("lt");
  const tail = pieces.map((l) => l.trimEnd()).filter((l) => l.trim() !== "").slice(-TAIL_LINES).map((l) => cut(l, 300));
  const seen = { tail };
  const from = (_a = get("lfrom")) == null ? void 0 : _a.split(" ").map(Number);
  if (log.error_regex !== void 0 && from && from.length === 2 && from.every(Number.isFinite)) {
    seen.offset = (from[0] ?? 0) + (from[1] ?? 0);
    const regex = new RegExp(log.error_regex);
    const hit = all("ln").find((l) => regex.test(l));
    if (hit !== void 0) seen.error = hit;
  }
  return seen;
}
function judgeCondition(condition, get, all, data, offset) {
  var _a;
  const hostTime = get("now");
  switch (condition.kind) {
    case "process_exits": {
      if (condition.pid !== void 0) {
        if (get("alive") === "0") return { kind: "met", detail: `process ${condition.pid} has ended`, hostTime };
        const args = ((_a = all("proc")[0]) == null ? void 0 : _a.replace(/^\d+ /, "")) ?? "";
        return { kind: "not_yet", note: cut(`pid ${condition.pid} running: ${args}`, 120), hostTime };
      }
      const self = get("self") ?? "";
      const pattern = new RegExp(condition.pattern ?? "");
      const rows = [];
      for (const row of all("ps")) {
        const m = /^(\d+)\s+(\d+)\s+(.*)$/.exec(row);
        if (m) rows.push({ pid: m[1] ?? "", ppid: m[2] ?? "", args: m[3] ?? "" });
      }
      const parent = new Map(rows.map((r) => [r.pid, r.ppid]));
      const own = /* @__PURE__ */ new Set([self]);
      for (let p = parent.get(self); p !== void 0 && p !== "0" && !own.has(p); p = parent.get(p)) own.add(p);
      const running = [];
      for (const r of rows) {
        if (own.has(r.pid) || r.ppid === self) continue;
        if (pattern.test(r.args)) running.push(`${r.pid} ${r.args}`);
      }
      if (running.length === 0) return { kind: "met", detail: `no process matches /${condition.pattern}/ any more`, hostTime };
      return {
        kind: "not_yet",
        note: cut(running.length === 1 ? `running: ${running[0]}` : `${running.length} matching processes, one is ${running[0]}`, 120),
        hostTime
      };
    }
    case "file_exists":
      return get("exists") === "1" ? { kind: "met", detail: `${condition.path} exists`, hostTime } : { kind: "not_yet", note: `${condition.path} not there yet`, hostTime };
    case "log_matches": {
      const size = Number(get("size") ?? "-1");
      if (size < 0) return { kind: "not_yet", note: `${condition.path} not there yet`, hostTime, offset: 0 };
      if (offset < 0) return { kind: "not_yet", note: "watching new lines", hostTime, offset: size };
      if (size < offset) return { kind: "not_yet", note: "the log was replaced; reading it again", hostTime, offset: 0 };
      const text = data ?? "";
      const lastBreak = Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r"));
      const whole = lastBreak >= 0 ? text.slice(0, lastBreak + 1) : "";
      const isFull = encoder.encode(text).length >= LOG_CHUNK;
      const consumed = whole === "" && isFull ? text : whole;
      const regex = new RegExp(condition.regex);
      for (const line of consumed.split(/[\r\n]/)) {
        if (regex.test(line)) return { kind: "met", detail: `the log has the line: ${cut(line.trim(), 300)}`, hostTime };
      }
      const last = consumed.split(/[\r\n]/).map((l) => l.trim()).filter((l) => l !== "").pop();
      return {
        kind: "not_yet",
        note: last ? `last line: ${cut(last, 100)}` : size === 0 ? "the log is empty" : "",
        hostTime,
        offset: offset + encoder.encode(consumed).length
      };
    }
    case "gpu_free": {
      const smi = get("smi");
      const rows = all("gpu");
      if (smi !== "0") return { kind: "problem", note: cut(`nvidia-smi failed: ${rows.join(" ").trim() || `exit ${smi}`}`, 160), hostTime };
      const limit = condition.max_memory_mb ?? 1e3;
      const used = /* @__PURE__ */ new Map();
      for (const row of rows) {
        const m = /^\s*(\d+)\s*,\s*(\d+)/.exec(row);
        if (m) used.set(Number(m[1]), Number(m[2]));
      }
      const wanted = condition.gpus && condition.gpus.length > 0 ? condition.gpus : [...used.keys()];
      const missing = wanted.filter((g) => !used.has(g));
      if (wanted.length === 0 || missing.length > 0) {
        return { kind: "problem", note: `no GPU ${missing.join(", ") || "found"} in nvidia-smi`, hostTime };
      }
      const busy = wanted.filter((g) => (used.get(g) ?? 0) > limit);
      const list = wanted.map((g) => `GPU ${g} ${used.get(g)} MB`).join(", ");
      if (busy.length === 0) return { kind: "met", detail: `free: ${list} (limit ${limit} MB)`, hostTime };
      return { kind: "not_yet", note: `busy: ${busy.map((g) => `GPU ${g} ${used.get(g)} MB`).join(", ")}`, hostTime };
    }
    case "slurm_job":
      return judgeSlurm(condition.job_id, get, all, hostTime);
    case "command_succeeds": {
      const rc = get("rc");
      const output = all("out").join("\n").trim();
      if (rc === "0") return { kind: "met", detail: output ? `the command succeeded; its output ends:
${cut(output, 1500)}` : "the command succeeded", hostTime };
      return { kind: "not_yet", note: cut(`exit ${rc}${output ? `: ${lastLine(output)}` : ""}`, 120), hostTime };
    }
  }
}
var SLURM_BAD = /* @__PURE__ */ new Set(["FAILED", "CANCELLED", "TIMEOUT", "OUT_OF_MEMORY", "NODE_FAIL", "BOOT_FAIL", "DEADLINE", "PREEMPTED", "REVOKED", "SPECIAL_EXIT"]);
function scontrolJob(line) {
  const field = (key) => {
    var _a;
    return (_a = new RegExp(`(?:^| )${key}=(\\S*)`).exec(line)) == null ? void 0 : _a[1];
  };
  const id = field("JobId");
  const state = field("JobState");
  if (!id || !state) return void 0;
  const arrayJob = field("ArrayJobId");
  const task = field("ArrayTaskId");
  return {
    id: arrayJob && task ? `${arrayJob}_${task}` : id,
    state,
    exit: field("ExitCode"),
    time: field("RunTime"),
    reason: field("Reason"),
    node: field("NodeList"),
    out: field("StdOut")
  };
}
function judgeSlurm(jobId, get, all, hostTime) {
  const fromScontrol = all("sc").map(scontrolJob).filter((j) => j !== void 0);
  if (fromScontrol.length > 0) return slurmVerdict(jobId, fromScontrol, hostTime);
  const said = lastLine(all("sc").join("\n"));
  if (get("src") === "127") return { kind: "problem", note: cut(`scontrol not found: is SLURM on the PATH of a non-interactive shell? (${said})`, 160), hostTime };
  const fromSacct = all("sa").map((l) => l.split("|")).filter((r) => r.length >= 4 && /^\d/.test(r[0] ?? "")).map(([id = "", state = "", exit, time]) => ({ id, state, exit, time }));
  if (get("sar") === "0" && fromSacct.length > 0) return slurmVerdict(jobId, fromSacct, hostTime);
  if (/invalid job id/i.test(said)) {
    const why = lastLine(all("sa").join("\n"));
    return {
      kind: "met",
      detail: `job ${jobId} is no longer known to the scheduler; its final state is unknown${why ? ` (sacct: ${cut(why, 100)})` : ""}`,
      hostTime
    };
  }
  return { kind: "problem", note: cut(`scontrol failed: ${said || `exit ${get("src")}`}`, 160), hostTime };
}
function slurmVerdict(jobId, jobs, hostTime) {
  const stateOf = (j) => j.state.split(/[ +]/)[0] ?? j.state;
  const isOver = (j) => stateOf(j) === "COMPLETED" || SLURM_BAD.has(stateOf(j));
  const one = jobs.length === 1 ? jobs[0] : void 0;
  const counts = () => {
    const n = /* @__PURE__ */ new Map();
    for (const j of jobs) n.set(stateOf(j), (n.get(stateOf(j)) ?? 0) + 1);
    return [...n].map(([state, k]) => `${k} ${state}`).join(", ");
  };
  const end = (j) => `job ${j.id} ${stateOf(j)}${j.exit ? `, exit code ${j.exit}` : ""}${j.time ? `, run time ${j.time}` : ""}`;
  if (jobs.every(isOver)) {
    const bad = jobs.filter((j) => stateOf(j) !== "COMPLETED");
    const detail = one ? end(one) : `job ${jobId}: ${counts()}${bad.length > 0 ? ` (${bad.slice(0, 5).map((j) => j.id).join(", ")}${bad.length > 5 ? ", \u2026" : ""})` : ""}`;
    return bad.length === 0 ? { kind: "met", detail, hostTime } : { kind: "failed", detail, hostTime };
  }
  const out = (one == null ? void 0 : one.out) && !one.out.includes("%") ? one.out : void 0;
  const note = one ? `${stateOf(one)}${stateOf(one) === "PENDING" && one.reason && one.reason !== "None" ? ` (${one.reason})` : ""}${stateOf(one) === "RUNNING" && one.time ? ` ${one.time}` : ""}${stateOf(one) === "RUNNING" && one.node && one.node !== "(null)" ? ` on ${one.node}` : ""}` : counts();
  return { kind: "not_yet", note, hostTime, ...out ? { followLog: out } : {} };
}
function duration(ms) {
  const s = Math.max(0, Math.round(ms / 1e3));
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 === 0 ? `${h} h` : `${h} h ${m % 60} min`;
}
function describe(condition) {
  var _a;
  switch (condition.kind) {
    case "process_exits":
      return condition.pid !== void 0 ? `process ${condition.pid} ends` : `no process matches /${condition.pattern}/`;
    case "file_exists":
      return `${condition.path} exists`;
    case "log_matches":
      return `${condition.path} has a line matching /${condition.regex}/`;
    case "gpu_free":
      return `${((_a = condition.gpus) == null ? void 0 : _a.length) ? `GPU ${condition.gpus.join(", ")}` : "every GPU"} under ${condition.max_memory_mb ?? 1e3} MB`;
    case "command_succeeds":
      return `\`${cut(condition.command.replace(/\s+/g, " "), 60)}\` succeeds`;
    case "slurm_job":
      return `SLURM job ${condition.job_id} ends`;
  }
}
var SSH = [
  "ssh",
  "-T",
  "-o",
  "BatchMode=yes",
  "-o",
  "ConnectTimeout=20",
  "-o",
  "ServerAliveInterval=15",
  "-o",
  "ServerAliveCountMax=2"
];
function argvFor(host) {
  return host === "local" ? ["sh", "-s"] : [...SSH, host, "sh -s"];
}
function tailLines(path, seen) {
  if (!seen) return "";
  if (seen.isMissing) return `
${path} is not there.`;
  if (seen.tail.length === 0) return `
${path} is empty.`;
  return `
Last lines of ${path}:
${seen.tail.map((l) => `  ${l}`).join("\n")}`;
}

// hooks/commands.ts
var WAIT_USAGE = [
  "/wait slurm <job id> [on <host>]",
  "/wait proc <name or pid> [on <host>]",
  "/wait log <path> <text> [on <host>]",
  "/wait file <path> [on <host>]",
  "/wait gpu [<index> ...] [on <host>]",
  "/wait cmd <command> [on <host>]",
  "Options: --log <path> (the job log to follow), --error <regex> (wake at once on a matching log line), --every <seconds>, --label <name>.",
  "Anything after a lone -- is a note for Claude, read when the wait ends: what to do next."
].join("\n");
var WHATS = ["slurm", "proc", "log", "file", "gpu", "cmd"];
function words(text) {
  const out = [];
  for (const m of text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) out.push(m[1] ?? m[2] ?? m[3] ?? "");
  return out;
}
function literal(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function base(path) {
  return path.split("/").filter(Boolean).pop() ?? path;
}
function parseWait(args, defaultHost) {
  var _a;
  const at = args.search(/(^|\s)--(\s|$)/);
  const note = at >= 0 ? args.slice(at).replace(/^\s*--/, "").trim() : "";
  const all = words(at >= 0 ? args.slice(0, at) : args);
  const options = {};
  const rest = [];
  for (let i = 0; i < all.length; i++) {
    const word = all[i] ?? "";
    const flag = (_a = /^--(log|error|every|label)$/.exec(word)) == null ? void 0 : _a[1];
    if (flag) {
      const value = all[i + 1];
      if (value === void 0) return `--${flag} needs a value.`;
      options[flag] = value;
      i++;
    } else rest.push(word);
  }
  let host = defaultHost.trim();
  if (rest.length >= 2 && rest[rest.length - 2] === "on") {
    host = rest[rest.length - 1] ?? "";
    rest.splice(-2);
  }
  const [what, ...target] = rest;
  if (!what || !WHATS.includes(what)) return `What should I wait for?
${WAIT_USAGE}`;
  if (!host) return `On which machine? Add "on <host>" (an ssh destination, or local), or set a default host in /config.
${WAIT_USAGE}`;
  let input;
  let label;
  switch (what) {
    case "slurm": {
      if (target.length !== 1) return `/wait slurm takes one job id, such as 48213.`;
      input = { kind: "slurm_job", job_id: target[0] };
      label = `SLURM ${target[0]}`;
      break;
    }
    case "proc": {
      if (target.length !== 1) return `/wait proc takes one process name or pid (quote a name with spaces).`;
      const t = target[0] ?? "";
      input = /^\d+$/.test(t) ? { kind: "process_exits", pid: Number(t) } : { kind: "process_exits", pattern: literal(t) };
      label = /^\d+$/.test(t) ? `pid ${t}` : t;
      break;
    }
    case "log": {
      if (target.length !== 2) return `/wait log takes a path and the text to wait for (quote a text with spaces).`;
      const [path = "", text = ""] = target;
      input = { kind: "log_matches", path, regex: literal(text) };
      label = `${base(path)}: ${text}`;
      break;
    }
    case "file": {
      if (target.length !== 1) return `/wait file takes one path.`;
      input = { kind: "file_exists", path: target[0] };
      label = base(target[0] ?? "");
      break;
    }
    case "gpu": {
      if (!target.every((t) => /^\d+$/.test(t))) return `/wait gpu takes GPU indices, such as 0 1, or none for every GPU.`;
      input = { kind: "gpu_free", ...target.length > 0 ? { gpus: target.map(Number) } : {} };
      label = target.length > 0 ? `GPU ${target.join(", ")} free` : "GPUs free";
      break;
    }
    default: {
      if (target.length === 0) return `/wait cmd takes a command (quote it).`;
      const command = target.join(" ");
      input = { kind: "command_succeeds", command };
      label = command.length > 30 ? `${command.slice(0, 29)}\u2026` : command;
    }
  }
  if (options.every !== void 0 && !/^\d+$/.test(options.every)) return "--every takes a number of seconds.";
  return {
    host,
    ...input,
    label: options.label ?? label,
    ...options.log !== void 0 ? { log: options.log } : {},
    ...options.error !== void 0 ? { error_regex: options.error } : {},
    ...options.every !== void 0 ? { every_seconds: Number(options.every) } : {},
    then: note || "The person started this wait with /wait. Tell them what happened, briefly, with what the message shows."
  };
}

// hooks/input.ts
var KINDS = ["process_exits", "file_exists", "log_matches", "gpu_free", "command_succeeds", "slurm_job"];
function str(v) {
  return typeof v === "string" && v.trim() !== "" ? v : void 0;
}
function regexError(source) {
  try {
    new RegExp(source);
    return void 0;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}
function conditionOf(i) {
  var _a;
  switch (i.kind) {
    case "process_exits": {
      const pattern = str(i.pattern);
      const pid = typeof i.pid === "number" && Number.isInteger(i.pid) && i.pid > 0 ? i.pid : void 0;
      if (!pattern && pid === void 0) return "process_exits needs `pattern` or `pid`.";
      if (pattern && pid !== void 0) return "process_exits takes `pattern` or `pid`, not both.";
      if (pattern) {
        const bad = regexError(pattern);
        return bad ? `\`pattern\` is not a valid regex: ${bad}` : { kind: "process_exits", pattern };
      }
      return { kind: "process_exits", pid };
    }
    case "file_exists": {
      const path = str(i.path);
      return path ? { kind: "file_exists", path } : "file_exists needs `path`.";
    }
    case "log_matches": {
      const path = str(i.path);
      const regex = str(i.regex);
      if (!path || !regex) return "log_matches needs `path` and `regex`.";
      const bad = regexError(regex);
      if (bad) return `\`regex\` is not a valid regex: ${bad}`;
      return i.only_new === true ? { kind: "log_matches", path, regex, only_new: true } : { kind: "log_matches", path, regex };
    }
    case "gpu_free": {
      const gpus = Array.isArray(i.gpus) ? i.gpus.filter((g) => Number.isInteger(g) && g >= 0) : void 0;
      const max = typeof i.max_memory_mb === "number" && i.max_memory_mb >= 0 ? Math.round(i.max_memory_mb) : void 0;
      return {
        kind: "gpu_free",
        ...gpus && gpus.length > 0 ? { gpus } : {},
        ...max !== void 0 ? { max_memory_mb: max } : {}
      };
    }
    case "command_succeeds": {
      const command = str(i.command);
      return command ? { kind: "command_succeeds", command } : "command_succeeds needs `command`.";
    }
    case "slurm_job": {
      const id = typeof i.job_id === "number" ? String(i.job_id) : (_a = str(i.job_id)) == null ? void 0 : _a.trim();
      if (!id || !/^\d+(_\d+)?$/.test(id)) return "slurm_job needs `job_id`, a SLURM job id such as 48213 or 48213_7.";
      return { kind: "slurm_job", job_id: id };
    }
    default:
      return `kind must be one of ${KINDS.join(", ")}.`;
  }
}
function logOf(i, condition) {
  const path = str(i.log) ?? (condition.kind === "log_matches" ? condition.path : void 0);
  const errorRegex = str(i.error_regex);
  if (errorRegex === void 0) return path ? { path } : void 0;
  if (!path) return "`error_regex` needs `log`: the file to look for errors in.";
  const bad = regexError(errorRegex);
  return bad ? `\`error_regex\` is not a valid regex: ${bad}` : { path, error_regex: errorRegex };
}

// cli/remote-wait.ts
var DONE = 0;
var FAILED = 1;
var GAVE_UP = 2;
var CANNOT_CHECK = 3;
var USAGE = [
  "remote-wait: wait for a job on another machine, and exit when it ends.",
  "",
  ...WAIT_USAGE.replaceAll("/wait ", "remote-wait ").replaceAll("for Claude", "for the agent").split("\n"),
  "Also: --hours <n> (give up after n hours, 12 by default, at most 72).",
  "Exit codes: 0 done, 1 failed, 2 gave up, 3 cannot check.",
  "Run it in the background (herdr: hc run --bg remote-wait ...)."
];
var MAX_HOURS = 72;
function joinArgs(args) {
  return args.map((a) => a === "" || /[\s"']/.test(a) ? a.includes("'") ? `"${a}"` : `'${a}'` : a).join(" ");
}
function remotePath(path, home) {
  if (!home) return path;
  if (path === home) return "~";
  return path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path;
}
async function main(args, world) {
  var _a, _b, _c, _d;
  const say = world.print;
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    USAGE.forEach((l) => say(l));
    return args.length === 0 ? CANNOT_CHECK : DONE;
  }
  let hours = 12;
  const words2 = [...args];
  const h = words2.indexOf("--hours");
  if (h >= 0 && h < (words2.includes("--") ? words2.indexOf("--") : words2.length)) {
    hours = Number(words2[h + 1]);
    if (!Number.isFinite(hours) || hours <= 0 || hours > MAX_HOURS) {
      say(`remote-wait: --hours takes a number of hours, more than 0 and at most ${MAX_HOURS}.`);
      return CANNOT_CHECK;
    }
    words2.splice(h, 2);
  }
  const at = words2.indexOf("--");
  const note = at >= 0 ? words2.slice(at + 1).join(" ").trim() : "";
  const input = parseWait(joinArgs(at >= 0 ? words2.slice(0, at) : words2), world.defaultHost);
  if (typeof input === "string") {
    say(input.replaceAll("/wait ", "remote-wait "));
    return CANNOT_CHECK;
  }
  const host = String(input.host);
  if (host !== "local") {
    for (const key of ["path", "log"]) {
      const given = str(input[key]);
      if (!given) continue;
      const back = remotePath(given, world.home);
      if (back !== given) {
        say(`remote-wait: reading ${given} as ${back} on ${host} (the local shell had turned ~ into this machine's home).`);
        input[key] = back;
      }
    }
  }
  const condition = conditionOf(input);
  if (typeof condition === "string") {
    say(`remote-wait: ${condition}`);
    return CANNOT_CHECK;
  }
  const logInput = logOf(input, condition);
  if (typeof logInput === "string") {
    say(`remote-wait: ${logInput}`);
    return CANNOT_CHECK;
  }
  let log = logInput;
  const label = str(input.label) ?? describe(condition);
  const everyMs = Math.max(15, Number(input.every_seconds ?? 60)) * 1e3;
  const started = world.now();
  const deadline = started + hours * 36e5;
  const noteText = note ? `
Note from when it started: ${note}` : "";
  let offset = condition.kind === "log_matches" ? condition.only_new ? -1 : 0 : 0;
  let logOffset = -1;
  let checks = 0;
  let failingSince;
  let lastSeen;
  const clock = () => new Date(world.now()).toISOString().slice(11, 19);
  const after = () => `after ${duration(world.now() - started)}, ${checks} ${checks === 1 ? "check" : "checks"}`;
  const tail = (seen) => log ? tailLines(log.path, seen ?? lastSeen) : "";
  const neverFound = (seen) => {
    var _a2;
    return (log == null ? void 0 : log.error_regex) && ((_a2 = seen ?? lastSeen) == null ? void 0 : _a2.isMissing) ? `
The log ${log.path} was never found on ${host}, so no error line could be seen in it: check the path before taking this as a success.` : "";
  };
  say(`remote-wait: "${label}" on ${host}: waiting until ${describe(condition)}, checking every ${everyMs / 1e3} s.`);
  for (; ; ) {
    const answer = await world.run(argvFor(host), script(condition, offset, log, logOffset));
    const v = judge(condition, answer, offset, log, logOffset);
    checks++;
    if ("log" in v && v.log) lastSeen = v.log;
    if (v.kind === "met") {
      const errorRe = (log == null ? void 0 : log.error_regex) !== void 0 ? new RegExp(log.error_regex) : void 0;
      const bad = errorRe ? [...((_a = v.log) == null ? void 0 : _a.tail) ?? []].reverse().find((l) => errorRe.test(l)) : void 0;
      if (bad !== void 0) {
        say(`FAILED: "${label}" on ${host}: ${v.detail}, and the end of ${log == null ? void 0 : log.path} has the line: ${bad} (${after()}).${tail(v.log)}${noteText}`);
        return FAILED;
      }
      say(`DONE: "${label}" on ${host}: ${v.detail} (${after()}).${tail(v.log)}${neverFound(v.log)}${noteText}`);
      return DONE;
    }
    if (v.kind === "failed") {
      say(`FAILED: "${label}" on ${host}: ${v.detail} (${after()}).${tail(v.log)}${noteText}`);
      return FAILED;
    }
    if (v.kind === "no_answer" && v.isPermanent) {
      say(`CANNOT CHECK: "${label}" on ${host} refused the check, and trying again will not help: ${v.note}${noteText}`);
      return CANNOT_CHECK;
    }
    if (v.kind === "not_yet") {
      failingSince = void 0;
      offset = v.offset ?? offset;
      if (!log && v.followLog) log = { path: v.followLog };
      if (((_b = v.log) == null ? void 0 : _b.offset) !== void 0) logOffset = v.log.offset;
      const last = ((_c = v.log) == null ? void 0 : _c.isMissing) ? `${log == null ? void 0 : log.path} not there yet` : (_d = v.log) == null ? void 0 : _d.tail.at(-1);
      const parts = [v.note, last && !v.note.includes(last) ? `last line: ${last}` : ""].filter(Boolean);
      say(`[${clock()}] ${parts.join(" \xB7 ")}`);
    } else {
      failingSince ??= world.now();
      const what = v.kind === "problem" ? `could not judge: ${v.note}` : `no answer from ${host}: ${v.note}`;
      say(`[${clock()}] ${what} (failing for ${duration(world.now() - failingSince)}; still trying)`);
    }
    if (world.now() + everyMs > deadline) {
      say(`GAVE UP: "${label}" on ${host}: ${describe(condition)} never held (${after()}).${tail(void 0)}${noteText}`);
      return GAVE_UP;
    }
    await world.sleep(everyMs);
  }
}

// cli/bin.ts
var CHECK_TIMEOUT_MS = 12e4;
function run(argv, stdin) {
  return new Promise((resolve) => {
    const child = spawn(argv[0] ?? "sh", argv.slice(1), { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), CHECK_TIMEOUT_MS);
    child.stdout.on("data", (d) => stdout += d);
    child.stderr.on("data", (d) => stderr += d);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ exitCode: 127, stdout, stderr: `${stderr}${err.message}
` });
    });
    child.on("close", (code2) => {
      clearTimeout(timer);
      resolve({ exitCode: code2 ?? 1, stdout, stderr });
    });
    child.stdin.on("error", () => void 0);
    child.stdin.end(stdin);
  });
}
var code = await main(process.argv.slice(2), {
  run,
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  print: (line) => console.log(line),
  home: homedir(),
  defaultHost: process.env.REMOTE_WAIT_HOST ?? ""
});
process.exit(code);
