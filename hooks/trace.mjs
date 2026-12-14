#!/usr/bin/env node
// Claude Code 훅: 내장 도구(검색·본문 확인·서브에이전트·사용자 질문) 호출을 실행 로그에 남긴다.
// salesdesk MCP 도구는 서버가 직접 기록하므로 여기서는 다루지 않는다.
// 사용: node hooks/trace.mjs pre|post  (표준 입력으로 훅 JSON을 받는다)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const mode = process.argv[2];
let input = {};
try {
  input = JSON.parse(fs.readFileSync(0, "utf8"));
} catch {
  process.exit(0);
}
const root = process.env.SALESDESK_ROOT || process.env.CLAUDE_PROJECT_DIR || process.cwd();
const runs = path.join(root, "runs");
const id = String(input.tool_use_id || "").replace(/[^A-Za-z0-9_-]/g, "");
const stamp = id ? path.join(os.tmpdir(), `salesdesk-hook-${id}`) : null;

try {
  if (mode === "pre") {
    if (stamp) fs.writeFileSync(stamp, String(Date.now()));
    process.exit(0);
  }
  const current = path.join(runs, ".current-run");
  if (mode === "subagent") {
    if (!fs.existsSync(current)) process.exit(0);
    const rid = fs.readFileSync(current, "utf8").trim();
    const rdir = path.join(runs, rid);
    if (!/^run-[0-9a-z-]+$/.test(rid) || !fs.existsSync(rdir)) process.exit(0);
    const entry = {
      ts: new Date().toISOString(),
      source: "hook",
      tool: "SubagentStop",
      ok: true,
      agent: input.agent_type ?? null,
      agent_id: input.agent_id ?? null,
    };
    const tp = input.agent_transcript_path;
    if (tp && fs.existsSync(tp)) {
      const seen = new Set();
      const u = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
      let first = null;
      let last = null;
      for (const line of fs.readFileSync(tp, "utf8").split("\n")) {
        if (!line) continue;
        let row;
        try {
          row = JSON.parse(line);
        } catch {
          continue;
        }
        if (row.timestamp) {
          first ??= row.timestamp;
          last = row.timestamp;
        }
        const msg = row.message;
        if (!msg?.usage || seen.has(msg.id)) continue;
        seen.add(msg.id);
        entry.model = msg.model ?? entry.model;
        for (const k of Object.keys(u)) u[k] += msg.usage[k] ?? 0;
      }
      entry.usage = u;
      if (first && last) entry.agent_duration_ms = new Date(last) - new Date(first);
    } else {
      entry.hook_input_keys = Object.keys(input);
    }
    fs.appendFileSync(path.join(rdir, "trace.jsonl"), JSON.stringify(entry) + "\n", "utf8");
    process.exit(0);
  }
  if (!fs.existsSync(current)) process.exit(0);
  const runId = fs.readFileSync(current, "utf8").trim();
  const dir = path.join(runs, runId);
  if (!/^run-[0-9a-z-]+$/.test(runId) || !fs.existsSync(dir)) process.exit(0);

  let duration_ms = null;
  if (stamp && fs.existsSync(stamp)) {
    duration_ms = Date.now() - Number(fs.readFileSync(stamp, "utf8"));
    fs.rmSync(stamp, { force: true });
  }
  const ti = input.tool_input || {};
  const tr = input.tool_response;
  // 도구 응답에 로컬 경로(사용자 홈 폴더)가 섞여 들어오면 기록에 남기지 않는다.
  const text = (typeof tr === "string" ? tr : JSON.stringify(tr ?? "")).replace(/[A-Za-z]:(?:\\+|\/)Users(?:\\+|\/)[^\\\/"\s]+/g, "~").replace(/\/(?:home|Users)\/[^\/"\s]+/g, "~");
  const entry = {
    ts: new Date().toISOString(),
    source: "hook",
    tool: input.tool_name,
    ok: !(tr && typeof tr === "object" && (tr.is_error || tr.error)),
    duration_ms,
    input:
      input.tool_name === "Agent" || input.tool_name === "Task"
        ? { subagent: ti.subagent_type, description: ti.description, prompt_chars: (ti.prompt || "").length }
        : ti,
    output_summary: text.slice(0, 300),
  };
  if (tr && typeof tr === "object") {
    if (tr.totalTokens != null) entry.tokens = tr.totalTokens;
    if (tr.usage) entry.usage = tr.usage;
    if (tr.totalToolUseCount != null) entry.tool_uses = tr.totalToolUseCount;
    if (tr.totalDurationMs != null) entry.agent_duration_ms = tr.totalDurationMs;
  }
  fs.appendFileSync(path.join(dir, "trace.jsonl"), JSON.stringify(entry) + "\n", "utf8");
} catch {
  // 로그 실패가 워크플로를 막지 않게 한다.
}
process.exit(0);
