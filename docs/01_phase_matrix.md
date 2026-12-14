# 단계 매트릭스

| 단계 (`phase`) | 담당 | 입력 | 도구 | 산출물 | 다음으로 가는 조건 | 실패·분기 |
|---|---|---|---|---|---|---|
| `0_intake` 접수 | 오케스트레이터 | 요청 원문 | `start_run` | `run_id`, `state.json` | 실행 생성됨 | — |
| `1_analyze` 요청 해석 | `request-analyst` | 요청 원문, 오늘 날짜 | `find_customer`, `search_products`, `check_stock`, `save_request_analysis` | `state.analysis` (거래처, 품목 코드, 수량, 확신도, 질문) | **승인 ①** 통과 | 수정 → 다시 해석 / 취소 → `cancelled` |
| `2_quote` 견적 작성 | `quote-builder` | 확정된 해석, 사용자 지시 | `get_policy`, `price_quote`, `save_quote_draft` | `quotes.jsonl`의 새 버전, `quote-vN.md` | `block` 경고 없이 저장됨 | 2회 연속 거부 → 중단 |
| `3_check` 검증 | `quote-checker` | `quote:vN` | `get_quote_draft` 등 읽기 도구 | 판정 JSON → `record_review` | `pass` | `fail` → 2단계로 (최대 2회), 넘으면 사용자에게 |
| `4_issue` 발행 | 오케스트레이터 | 검증 합격한 견적 | `get_quote_draft`, `record_approval`, `issue_quote`, `list_issued` | 견적 번호, `data/issued/<번호>.md`, 재고 예약 | **승인 ②** + 서버 조건 통과 | 수정 요청 → 2단계 / 폐기 → `cancelled` / 서버 거부 → 재시도 없이 보고 |
| `5_reply` 회신 | `reply-writer` → `quote-checker` → 오케스트레이터 | 발행된 견적 | `save_reply_draft`, `get_reply_draft`, `record_review`, `record_approval`, `save_to_outbox` | `replies.jsonl`의 버전, `data/outbox.jsonl` 1건 | 검증 `pass` + **승인 ③** | `fail` → 다시 쓰기 (최대 2회) / 넣지 않기 → 저장 없이 종료 |
| `done` | 오케스트레이터 | — | `list_issued`, `update_run_state` | 최종 보고 | — | — |

## 루프 한 바퀴

오케스트레이터는 단계마다 같은 순서를 밟는다.

1. **계획** — 지금 단계와 할 일을 한 줄로 말한다.
2. **도구 호출** — 서브에이전트를 부르거나 직접 도구를 호출한다.
3. **관찰** — 서브에이전트의 보고가 아니라 저장된 내용을 읽는다(`get_run_state`, `get_quote_draft`, `get_reply_draft`, `list_issued`).
4. **결정** — 다음 단계로 / 되돌림 / 사람에게 질문 / 중단. `update_run_state`에 이유를 적는다.

## 상태(`status`)

| 값 | 뜻 | 이어하기 |
|---|---|---|
| `running` | 진행 중 | `resume`으로 현재 단계부터 |
| `waiting_approval` | 사람의 답을 기다리며 멈춤 | `resume`으로 그 승인 질문부터 |
| `completed` | 끝까지 완료 | 결과만 다시 보여줌 |
| `cancelled` | 사용자가 취소·폐기 | — |
| `stopped_limit` | 한도 초과로 중단 | `resume` 가능 (사용자가 판단) |
| `failed` | 도구 연속 실패 등 | 원인 해결 후 `resume` |

## 한도

| 항목 | 한도 | 세는 곳 |
|---|---|---|
| 서브에이전트 호출 | 10회 | 오케스트레이터가 `counters_add`로 보고, 서버가 합산 |
| 도구 호출 | 80회 | 서버가 `trace.jsonl` 줄 수로 직접 셈 |
| 견적 되돌림 | 2회 | 오케스트레이터 (`rewrite_loops`) |
| 회신 되돌림 | 2회 | 오케스트레이터 (`rewrite_loops`) |
| 같은 입력 연속 실패 | 2회 | 오케스트레이터 |

정상 경로의 서브에이전트 호출은 5회다(해석 1, 견적 1, 견적 검증 1, 회신 1, 회신 검증 1).

## 실제로 돌려 본 경로

| 경로 | 어디서 확인했나 |
|---|---|
| 정상 경로 끝까지 (승인 3회, 발행, 발송함) | 사람이 승인하며 실행한 1회 — [04_run_record.md](04_run_record.md) |
| 승인 ① 질문에서 세션을 멈춤 → 새 세션에서 `resume` → 승인 3회 → 발행·발송함 | 사람이 실행한 두 번째 실행 — [04_run_record.md](04_run_record.md) |
| 승인 ①에서 사람 확인으로 멈춤 | 평가 s06·s07·s08 |
| 검증 불합격 → 견적 다시 작성 → 재검증 합격 | 동작 시험 f01~f04 (틀린 견적을 심음) |
| 한도 초과로 중단(`stopped_limit`) → `resume`으로 이어서 진행 | 동작 시험 r01 (서브에이전트 한도를 0으로 낮춤) |
| 위험 도구의 서버 거부 (검증·승인·경고 확인 없음, 중복 발행) | 서버 테스트 `test.js` |

결과는 [eval/results.md](../eval/results.md) 3절. 되돌림이 2회를 넘어 사람에게 넘기는 경로와 같은 입력 연속 실패로 멈추는 경로는 아직 일으켜 보지 않았다.
