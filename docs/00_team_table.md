# 팀 구성표

오케스트레이터(메인 세션) 1 + 서브에이전트 4. 정의 파일은 `.claude/agents/`, 오케스트레이터는 `.claude/skills/salesdesk/SKILL.md`.

| 이름 | 역할 | 모델 | 쓸 수 있는 도구 | 쓰기 권한 | 호출 시점 |
|---|---|---|---|---|---|
| 오케스트레이터 (메인 세션) | 단계 진행, 상태 기록, 승인 질문, 발행·발송함 저장 | 세션 모델 | `start_run`, `get_run_state`, `update_run_state`, `record_review`, `record_approval`, `get_quote_draft`, `get_reply_draft`, `list_issued`, **`issue_quote`**, **`save_to_outbox`**, **`cancel_quote`**, Agent, AskUserQuestion | 상태·승인 기록, 발행(사용자 확인 후) | `/salesdesk` |
| `request-analyst` | 요청 원문을 거래처·품목 코드·수량·납기로 해석 | sonnet | `find_customer`, `search_products`, `check_stock`, `save_request_analysis` | 요청 해석 1건 | 1단계, 승인 ①에서 수정 요청 시 |
| `quote-builder` | 견적 초안 작성. 재고 부족·여신 초과 대응안 결정 | sonnet | `get_policy`, `search_products`, `check_stock`, `price_quote`, `save_quote_draft`, `get_quote_draft` | 견적 초안(버전 추가) | 2단계, 검증 불합격 시 |
| `quote-checker` | 견적·회신을 요청 원문·발행 견적과 대조해 판정 | opus | `get_policy`, `get_quote_draft`, `get_reply_draft`, `find_customer`, `search_products`, `check_stock` | **없음 (읽기 전용)** | 견적·회신 초안이 저장될 때마다 |
| `reply-writer` | 거래처 회신 메일 초안 작성 | sonnet | `get_quote_draft`, `get_reply_draft`, `list_issued`, `save_reply_draft` | 회신 초안(버전 추가) | 5단계, 검증 불합격 시 |

## 권한을 이렇게 나눈 이유

- **만드는 쪽과 검사하는 쪽을 분리했다.** `quote-builder`가 자기 견적을 스스로 합격시킬 수 없고, `quote-checker`는 고칠 수 없으므로 문제를 숨길 방법이 없다.
- **위험 도구 3개는 서브에이전트 누구에게도 없다.** 발행과 발송함 저장은 사용자와 직접 대화하는 메인 세션만 한다.
- **`request-analyst`에게 가격 도구가 없다.** 해석 단계에서 금액을 보고 품목을 맞추는 일을 막는다.
- 서브에이전트는 `Read`, `Write`, `Bash`, 웹 도구가 없다. 파일을 직접 건드리거나 외부로 나갈 수 없다.
