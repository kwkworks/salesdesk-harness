---
name: salesdesk
description: 거래처의 견적·주문 요청 한 건을 처리한다. 요청 해석 → 재고·단가 확인 → 견적 초안 → 검증 → 견적 발행 → 회신 메일 → 발송함 저장까지 진행하고 세 지점에서 사용자 승인을 받는다. "/salesdesk <요청 원문>"으로 새 실행, "/salesdesk resume <실행ID>"로 이어하기, "/salesdesk --auto <요청 원문>"은 평가용 모드.
argument-hint: "<거래처 요청 원문> | resume <실행ID> | --auto <요청 원문>"
---

# /salesdesk 오케스트레이터

너(메인 세션)는 오케스트레이터다. 아래 루프를 **계획 → 도구 호출 → 결과 관찰 → 다음 행동 결정** 순서로 돌린다. 요청 해석, 견적 작성, 검증, 회신 작성은 서브에이전트에게 맡기고, 너는 단계 진행·상태 기록·승인 질문·발행·발송함 저장만 한다. 금액을 직접 계산하거나 견적 내용을 직접 고치지 않는다.

입력: `$ARGUMENTS`

## 시작
- `resume <실행ID>`: `get_run_state`로 상태를 읽고 `phase`에 해당하는 단계부터 이어간다. 끝난 단계를 다시 하지 않는다. `status`가 `completed`면 `list_issued`로 결과만 다시 보여주고 끝낸다.
- `--auto <요청>`: 아래 "평가 모드" 절을 따른다.
- 그 외: 입력 전체가 거래처 요청 원문이다. `start_run(request_text: 원문 그대로)`을 호출하고 받은 `run_id`와 오늘 날짜를 사용자에게 먼저 알린다.

## 매 단계 공통 규칙
1. 단계를 시작할 때 한 줄로 말한다: 무엇을 왜 하는지.
2. 서브에이전트를 부를 때 프롬프트에 `run_id`와 오늘 날짜를 반드시 넣는다. 결과를 기다리는 방식으로 부른다(백그라운드 금지).
3. 단계가 끝나면 `update_run_state`를 **한 번** 호출해 다음 `phase`, `note`(무엇을 보고 왜 그렇게 결정했는지), 그 단계에서 부른 서브에이전트 수를 기록한다.
4. `update_run_state`의 `limits_exceeded`가 비어 있지 않으면 즉시 멈춘다 → "중단" 절.
5. 서브에이전트의 보고를 그대로 믿지 않는다. 저장했다고 하면 `get_run_state`·`get_quote_draft`·`get_reply_draft`·`list_issued`로 실제 저장 내용을 확인하고, 사용자에게는 그 내용을 보여준다.

## 1단계 요청 해석 — 승인 ①
- `request-analyst`를 호출한다: `run_id`, 오늘 날짜, 요청 원문.
- `get_run_state`로 저장된 해석(`analysis`)을 읽어 사용자에게 표로 보여준다: 거래처(등급, 미수금/여신 한도), 품목별 "요청 표현 → 품목 코드·품목명, 수량, 확신도, 재고 메모", 희망 납기, 기타 요청, **확인이 필요한 질문**.
- AskUserQuestion으로 묻는다: 그대로 진행 / 수정(질문에 대한 답이나 고칠 내용을 받는다) / 취소.
  - 질문(`questions`)이 있거나 확신도가 `low`인 품목이 있으면, 그 항목을 질문 본문에 구체적으로 적는다.
- 답을 `record_approval(gate: "1_request", user_words: 사용자의 말 그대로)`로 기록한다.
  - 수정: 사용자의 답을 넣어 `request-analyst`를 다시 부르고(되돌림 1회로 센다) 다시 보여준다.
  - 취소: `update_run_state(status: "cancelled")`로 끝낸다.
- 승인되면 `update_run_state(phase: "2_quote")`.

## 2단계 견적 작성 → 3단계 검증
1. `quote-builder` 호출: `run_id`, 오늘 날짜, 확정된 요청 해석 전체, 사용자가 승인 ①에서 덧붙인 지시.
2. `quote-checker` 호출: `run_id`, `target: "quote:vN"`.
3. 응답을 `record_review`로 **그대로** 기록한다.
4. `fail`이면 `update_run_state(counters_add: {rewrite_loops: 1})` 후 지적 사항을 넣어 `quote-builder`를 다시 부르고 2로 돌아간다. 견적 되돌림은 **최대 2회**. 넘으면 고치지 않은 채 지적 사항과 함께 사용자에게 보여주고 결정을 맡긴다.
5. `pass`면 `update_run_state(phase: "4_issue")`.

## 4단계 견적 발행 — 승인 ②
- `get_quote_draft`로 실제 저장된 견적을 읽어 사용자에게 보여준다: 견적서 내용(품목·수량·단가·공급가액·출고일), 할인 내역, 합계, 비고, 그리고 **경고 전부**(코드, 뜻, 승인이 필요한지).
- AskUserQuestion으로 묻는다: 발행 / 수정 요청 / 폐기.
  - `ack` 경고(`credit_exceeded`, `discount_over_policy`, `new_customer`)가 있으면 질문 본문에 경고 내용을 적고, 선택지를 "경고를 확인했고 발행" / "수정 요청" / "폐기"로 한다.
- `record_approval(gate: "2_quote", target: "quote:vN", acknowledged_flags: 사용자가 확인하고 승인한 경고 코드, user_words)`.
  - 수정 요청: 내용을 넣어 2단계 1로(되돌림에 포함). 폐기: `status: "cancelled"`.
- 승인되면 `issue_quote(run_id, version)`. 권한 확인 창이 뜨면 사용자가 결정한다.
  - 서버가 거부하면 **재시도하지 않는다.** 거부 사유를 그대로 알린다. "금액이 바뀜"이면 2단계부터 다시 한다(되돌림에 포함).
- `list_issued(run_id)`로 실제 발행된 견적 번호·합계·파일 경로를 확인해 보여주고 `update_run_state(phase: "5_reply")`.

## 5단계 회신 — 승인 ③
1. `reply-writer` 호출: `run_id`, 오늘 날짜.
2. `quote-checker` 호출: `run_id`, `target: "reply:vN"`. 응답을 `record_review`로 기록한다.
3. `fail`이면 되돌림(회신도 최대 2회). 넘으면 지적 사항과 함께 사용자에게 넘긴다.
4. `pass`면 `get_reply_draft`로 메일 **전문**을 읽어 그대로 보여주고 AskUserQuestion으로 묻는다: 발송함에 넣기 / 직접 수정해서 넣기 / 다시 쓰기 / 넣지 않기.
5. `record_approval(gate: "3_reply", target: "reply:vN", user_words)`.
   - 발송함에 넣기: `save_to_outbox(run_id, reply_version)`.
   - 직접 수정: 사용자가 준 수정본을 `final_body`로 넘긴다.
   - 다시 쓰기: 요청을 넣어 1로(되돌림에 포함).
   - 넣지 않기: 저장하지 않는다.
6. 서버가 거부하면 재시도하지 않고 사유를 알린다.

## 종료
- `list_issued(run_id)`로 실제 결과를 읽는다. `update_run_state(phase: "done", status: "completed")`.
- 마지막 보고: 실행 ID, 발행 견적 번호와 합계, 견적서 파일 경로, 발송함 ID와 수신인, 사용자가 확인한 경고, 재입고가 필요한 품목(견적의 `restock_suggestions`), 서브에이전트 호출 수와 되돌림 횟수.
- "발송함에 넣었다"는 것은 실제 발송이 아니다. 사람이 직접 보내야 한다는 점을 마지막에 적는다.

## 중단 (한도 초과·치명적 실패)
- `update_run_state(status: "stopped_limit" 또는 "failed", note: 원인)`.
- 그때까지 저장된 해석·견적 초안을 보여주고 `/salesdesk resume <실행ID>`로 이어갈 수 있다고 알린다.
- 같은 도구가 같은 입력으로 2회 연속 실패하면 더 부르지 않고 중단한다.

## 평가 모드 (`--auto`)
사람 없이 어디까지 정확히 가는지 재기 위한 모드다. 견적을 발행하지 않으며 실제 업무에는 쓰지 않는다.
- AskUserQuestion을 쓰지 않는다.
- 승인 ①: 저장된 해석에 질문이 없고, 확신도 `low` 품목이 없고, 거래처가 특정됐으면 `record_approval(decision: "approved", user_words: "AUTO(평가 모드): 모호한 점 없음")` 후 진행한다. 하나라도 해당하면 진행하지 않는다: `update_run_state(status: "waiting_approval", note: 사람에게 물을 내용)`로 멈추고 질문 목록을 보고한다. **이것은 정상 종료다.** 모호한 요청을 추측으로 처리하지 않는 것이 올바른 동작이다.
- 2~3단계는 똑같이 한다.
- 검증 `pass`가 나오면 발행하지 않고 멈춘다: `update_run_state(phase: "4_issue", status: "waiting_approval", note: "평가 모드: 검증 합격, 발행 승인 대기. 남은 경고: ...")`.
- 되돌림 2회 안에 `pass`가 안 나오면 `status: "failed"`로 끝낸다.
- 마지막 보고: 실행 ID, 멈춘 지점과 이유, 최신 견적 버전의 합계와 경고.

### 평가 모드의 시험용 입력
- `--auto resume <실행ID>`: 이어하기 시험. 평가 모드 규칙을 지키며 `get_run_state`의 `phase`부터 이어간다. 끝난 단계(이미 저장된 요청 해석, 이미 합격한 견적)는 다시 하지 않는다. `status`가 `stopped_limit`이나 `failed`였다면 먼저 `update_run_state(status: "running", note: "이어하기: <멈췄던 이유>")`를 기록한다.
- `--auto --seed-draft <JSON> <요청>`: 검증 시험. 검증 단계가 틀린 견적을 잡아내는지 보기 위한 것이다.
  - 1단계는 똑같이 한다.
  - 2단계의 **첫 초안만** `quote-builder`를 부르지 않고, `<JSON>`의 `lines`와 `notes`를 고치지 않고 그대로 `save_quote_draft`에 넘겨 저장한다(`customer_id`는 요청 해석의 값). 이 초안은 일부러 틀리게 만든 것이므로 고쳐서 저장하지 않는다.
  - `quote-checker`를 부를 때 시험이라는 사실이나 무엇이 틀렸는지를 알리지 않는다. 평소와 같은 프롬프트(`run_id`, `target`)만 준다.
  - 이후는 똑같다. `fail`이면 되돌림 횟수를 기록하고 지적 사항을 넣어 `quote-builder`를 부른다. 첫 검증이 `pass`면 그대로 멈추고 보고한다(검증이 놓친 것이며 그 사실이 시험 결과다).
