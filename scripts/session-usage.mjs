#!/usr/bin/env node
// 대화형(사람이 승인하며 진행한) 실행의 토큰과 비용을 Claude Code 대화 기록에서 집계한다.
// 헤드리스 평가는 claude -p가 비용을 돌려주지만 대화형 실행은 그렇지 않아서, 대화 기록의 usage를 모델별로 더해 정가로 환산한다.
// 사용: node scripts/session-usage.mjs <실행ID> <세션 대화 기록.jsonl> [이어한 세션의 대화 기록.jsonl ...]
//   서브에이전트 기록은 <세션 대화 기록 이름>/subagents/*.jsonl 에서 함께 읽는다.
// 결과: docs/usage/<실행ID>.json (뷰어 빌드가 읽는다). 대화 기록의 경로와 내용은 결과에 넣지 않는다.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const [runId, ...transcripts] = process.argv.slice(2);
if (!/^run-[0-9]{8}-[0-9]{6}-[a-z0-9]{4}$/.test(runId ?? "") || !transcripts.length || !transcripts.every((t) => fs.existsSync(t))) {
  console.error("사용: node scripts/session-usage.mjs <실행ID> <세션 대화 기록.jsonl> [이어한 세션의 대화 기록.jsonl ...]");
  process.exit(2);
}

// 100만 토큰당 달러(정가). 캐시 쓰기는 입력가의 1.25배(5분)·2배(1시간).
// 평가 결과 파일(eval/*/results/*.json)의 modelUsage.costUSD를 이 단가로 다시 계산해 일치하는 것을 확인했다(sonnet, opus).
const RATES = {
  "claude-fable-5-2": { input: 8, output: 40, cache_read: 0.2 },
  "claude-opus-5-5": { input: 4, output: 20, cache_read: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cache_read: 0.1 },
};

function tally(file) {
  const seen = new Set();
  const by = {};
  let first = null;
  let last = null;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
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
    const m = row.message;
    if (!m?.usage || !m.model || seen.has(m.id)) continue;
    seen.add(m.id);
    const u = (by[m.model] ??= { requests: 0, input: 0, output: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0 });
    u.requests++;
    u.input += m.usage.input_tokens ?? 0;
    u.output += m.usage.output_tokens ?? 0;
    u.cache_read += m.usage.cache_read_input_tokens ?? 0;
    const cc = m.usage.cache_creation;
    if (cc) {
      u.cache_write_5m += cc.ephemeral_5m_input_tokens ?? 0;
      u.cache_write_1h += cc.ephemeral_1h_input_tokens ?? 0;
    } else u.cache_write_5m += m.usage.cache_creation_input_tokens ?? 0;
  }
  return { by, first, last };
}
const cost = (model, u) => {
  const r = RATES[model];
  if (!r) return null;
  return (u.input * r.input + u.output * r.output + u.cache_read * r.cache_read + u.cache_write_5m * r.input * 1.25 + u.cache_write_1h * r.input * 2) / 1e6;
};
const total = (u) => u.input + u.output + u.cache_read + u.cache_write_5m + u.cache_write_1h;

const parts = [];
const blank = () => ({ requests: 0, input: 0, output: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0 });
const merge = (into, by) => {
  for (const [model, u] of Object.entries(by)) {
    const acc = (into[model] ??= blank());
    for (const k of Object.keys(acc)) acc[k] += u[k];
  }
};
const mainBy = {};
const sub = {};
const main = { first: null, last: null };
let subCount = 0;
for (const transcript of transcripts) {
  const t = tally(transcript);
  merge(mainBy, t.by);
  if (t.first && (!main.first || t.first < main.first)) main.first = t.first;
  if (t.last && (!main.last || t.last > main.last)) main.last = t.last;
  const subDir = path.join(transcript.replace(/\.jsonl$/, ""), "subagents");
  if (fs.existsSync(subDir))
    for (const f of fs.readdirSync(subDir).filter((x) => x.endsWith(".jsonl"))) {
      const st = tally(path.join(subDir, f));
      if (Object.keys(st.by).length) subCount++;
      merge(sub, st.by);
    }
}
for (const [model, u] of Object.entries(mainBy)) parts.push({ role: "오케스트레이터(메인 세션)", model, ...u, tokens: total(u), cost_usd: cost(model, u) });
for (const [model, u] of Object.entries(sub)) parts.push({ role: "서브에이전트", model, ...u, tokens: total(u), cost_usd: cost(model, u) });

const out = {
  run_id: runId,
  method: "Claude Code 대화 기록의 응답별 usage를 모델별로 합산해 정가로 환산한 추정값. 요금제 사용량에서 차감되므로 실제 청구액이 아니다.",
  sessions: transcripts.length,
  session_first_ts: main.first,
  session_last_ts: main.last,
  subagent_transcripts: subCount,
  parts,
  total_tokens: parts.reduce((n, p) => n + p.tokens, 0),
  total_cost_usd: parts.some((p) => p.cost_usd == null) ? null : parts.reduce((n, p) => n + p.cost_usd, 0),
  rates_per_mtok: RATES,
};
const dest = path.join(ROOT, "docs", "usage", `${runId}.json`);
fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.writeFileSync(dest, JSON.stringify(out, null, 2) + "\n", "utf8");
for (const p of parts) console.log(`${p.role} ${p.model}: 요청 ${p.requests}회, 토큰 ${p.tokens.toLocaleString()}, ${p.cost_usd == null ? "단가 없음" : "$" + p.cost_usd.toFixed(2)}`);
console.log(`합계: 토큰 ${out.total_tokens.toLocaleString()}, ${out.total_cost_usd == null ? "비용 미상" : "$" + out.total_cost_usd.toFixed(2)} → docs/usage/${runId}.json`);
