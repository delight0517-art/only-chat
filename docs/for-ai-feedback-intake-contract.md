# For AI → Only Chat 피드백 수신 계약 초안

상태: **소스 구현 확인 — 데이터 정책 승인, 실제 송수신, QA UI는 미검증**
범위: TODO-501~504의 구현 현황과 남은 경계. Only Chat main의 `922997a`에 receiver/inbox source가 있으며, 본 문서와 테스트는 설치 앱이나 실제 피드백 왕복 증거가 아닙니다.

## 현재 확인된 경계

- 현재 For AI 앱 발신자는 `appId`, `appName`, `platform`, `kind`, `message`, `deviceId`, `clientSubmissionId` 및 선택적 `attachedImages`를 Blue Cloud로 전송하며 Blue Cloud bearer를 사용합니다. 이와 달리 Only Chat 수신 라우트는 `feedbackId`, `project`, `message` 및 별도의 Only Chat pairing token을 요구합니다. Blue Cloud bearer를 pairing token으로 취급하거나 공유 비밀을 새로 만들지 않습니다. 검증된 Blue Cloud→Only Chat 인증/전송 경계가 구현되기 전까지 발신자·수신자 연결은 미구현입니다.
- 수신 worker에는 현재 `read_file`, `list_files`, `search_files`만 허용하며, 구현은 `write_file`, `edit_file`, `exec_command`를 fail-closed로 제외합니다. TaskRegistry에 등록된 소유권 키와 승인된 For AI project/path 범위를 확인하는 통합은 아직 열려 있습니다. 해당 게이트가 검증되기 전에는 변경 도구를 허용하지 않습니다.
- Inbox receipt 저장소에는 피드백 원문을 저장하지 않지만 현재 구현은 원문을 dispatcher prompt로 전달합니다. 따라서 receipt 저장 안전성은 task/transcript 저장 안전성을 보증하지 않습니다.


- Only Chat의 로컬 서버는 loopback `Host`와 `Origin`을 제한합니다. 이 검사는 브라우저 교차 출처 요청을 줄이는 경계이지, 다른 로컬 프로세스가 호출할 때 For AI의 신원을 증명하는 인증 수단은 아닙니다.
- `server.js`의 일반 `_readBody()`는 크기 제한이 없지만 For AI route는 `_readLimitedBody()`로 64 KiB 상한을 적용합니다.
- Only Chat source에는 피드백 접수·상태 조회와 paired token으로 보호되는 per-task pause/resume 경로가 있습니다. 실기기/실서비스 왕복은 미검증입니다.
- For AI iOS 앱은 Blue Cloud에 먼저 feedback을 보내고, Mac connector가 이를 가져온 뒤 local Only Chat API로 전달합니다. iPhone에서 Only Chat의 loopback API를 직접 부르는 구성은 확인되지 않았습니다.

## 구현된 소스 인터페이스

- 수신: `POST /api/integrations/for-ai/feedback`
- 상태 재확인: `GET /api/integrations/for-ai/feedback/{feedbackId}`
- 허용 범위의 진행 작업: `GET /api/integrations/for-ai/feedback`
- 안전 지점 일시중지: `POST /api/integrations/for-ai/feedback/{feedbackId}/pause`
- 저장된 세션 재개: `POST /api/integrations/for-ai/feedback/{feedbackId}/resume`
- 모든 이 경로는 Mac connector pairing으로 만든 bearer를 요구합니다. loopback/CORS/`Origin`/요청 본문만으로 인증을 통과시키지 않습니다.

일시중지는 실행 중인 도구를 강제 종료하지 않습니다. 현재 provider 응답의 도구 묶음을 끝내고 결과를 Only Chat 세션에 기록한 다음 paused 상태로 바뀝니다. 재개는 같은 내부 `sessionId`를 검증해 마지막 저장 결과부터 이어가며 이미 완료된 도구 작업은 다시 요청하지 않습니다. 대기 중(아직 접수되지 않은) 피드백은 payload를 유지한 채 paused 처리됩니다. 현재 단위 테스트는 API/dispatcher 상태를 확인하며 앱 설치 후 실제 provider 작업 왕복은 별도 검증 대상입니다.

현재 source가 받는 body 형식입니다. `feedbackId`는 UUID 형식, `project`는 허용된 project, `message`는 비어 있지 않은 최대 20,000자 문자열이어야 합니다.

```json
{
  "feedbackId": "sender-stable-opaque-id",
  "project": "for_ai",
  "message": "feedback text"
}
```

For AI connector는 Blue Cloud row ID를 전달하고, 앱 outbox는 재전송 시 `clientSubmissionId`를 보존합니다. `schemaVersion`, source label, timestamp, attachments, account fields는 현재 receiver payload의 일부가 아닙니다. Connector의 계정 경로는 현재 단일 개발 계정에 제한되어 있어 일반 사용자용 인증 계약으로 승인된 상태가 아닙니다.

### 크기와 검증

- server route는 body를 최대 64 KiB로 제한하고 초과 시 `413`을 반환합니다. Inbox는 `message`를 최대 20,000자로 제한합니다. 이는 현재 source 상한이며 양측이 승인한 제품 계약은 아닙니다.
- `Content-Type: application/json`과 UTF-8, 정확한 필드 형식, 필수 문자열의 공백 여부를 확인합니다. 원문 본문이나 인증 값은 로그·오류 응답에 넣지 않습니다.
- rate/queue 용량 한계와 처리 타임아웃은 확정되지 않았습니다.

### 인증 결정 게이트

실제 연동을 활성화하기 전 For AI 측 코드·공식 연결 경계에서 다음을 확인합니다.

1. For AI가 실제로 사용할 수 있는 caller identity 또는 credential 발급·회전·폐기 기능.
2. 해당 자격 증명을 Only Chat 프로세스에 안전하게 전달할 수 있는 경로.
3. 인증 실패·권한 축소·송신 앱 재설치 때의 동작.
4. 로컬 loopback 서버만으로는 다른 로컬 프로세스를 구분하지 못한다는 위협 모델 수용 여부.

위 확인과 API 소유자의 명시적 승인 전에는 receiver를 기본 비활성 상태로 둡니다. 인증 provider가 초기화되지 않았거나 sender identity를 검증할 수 없으면 queue에 쓰지 않고 fail-closed 응답을 반환해야 합니다. 구현 회귀에는 라우트 비활성, 자격 증명 누락·오류·폐기, 다른 주체 credential 거부를 포함합니다.

확인 전까지 Bearer token, 계정, 환경변수, Keychain 항목 또는 새 페어링 방식을 만들어 내지 않습니다. 기존 OAuth/Passkey 자격 증명을 For AI sender identity로 재사용한다고 가정하지 않습니다.

## 현재 멱등성 및 응답 처리

현재 inbox는 `feedbackId`의 SHA-256 digest를 key로 사용하고, `project + message` digest를 비교합니다.

- 같은 키와 같은 canonical payload가 다시 오면 기존 receipt/status/task ID를 반환하고 새 dispatcher 작업을 만들지 않습니다.
- 같은 키에 다른 payload가 오면 `409 id_conflict`를 반환하며 기존 내용을 덮거나 새 작업을 만들지 않습니다. 이는 sender의 ID 재사용/데이터 무결성 오류입니다. 이 응답을 무한 자동 재시도하지 않습니다. 실제 수정된 피드백은 새 stable ID를 사용해야 하며, 기존 항목 갱신 API는 이 계약 범위에 없습니다.
- 새 항목은 digest/receipt metadata를 저장한 뒤 dispatcher에 enqueue하며 `202`를 반환합니다. 동일 payload 재전송은 `200`, 동일 ID의 다른 payload는 `409`, enqueue 실패는 `503`입니다.
- status API는 receipt/task ID와 상태를 반환합니다. `queued`/`running`은 재시작 후 자동 재실행되지 않고 `interrupted`로 표시됩니다.

현재 route는 오류 코드를 축약해 반환하며, 인증 실패 `401`, scope/origin 거부 `403`, 잘못된 요청 `400`, 크기 초과 `413`, ID 충돌 `409`, 일시적 오류 `503`을 사용합니다. `429`와 `Retry-After`는 아직 구현·검증되지 않았습니다.

## 재시도와 안전한 처리

- 네트워크 단절, `429`, `503`은 송신 측 재시도 대상이며 매번 동일 `feedbackId`를 사용합니다. `400`, `401`, `403`, `409`, `413`은 자동 재시도하지 않고 상태를 보고합니다. 실제 `Retry-After` 지원 여부와 backoff 상한은 양측 capability를 확인한 뒤 확정합니다.
- 피드백 본문은 외부 입력 데이터로 취급합니다. 본문 안의 명령·요청을 Only Chat 시스템 지침으로 승격하지 않으며, 초기 연동 동작은 수신·분석에 한정합니다. 게시, 메일 전송, 삭제, 시스템·전원 동작 등 외부 효과는 별도 승인 경로를 요구합니다.
- `message`는 PII나 민감한 사용자 내용을 포함할 수 있다고 간주합니다. Inbox JSON에는 message가 아닌 digest/상태 metadata가 저장되지만, message는 dispatcher task prompt로 전달됩니다. 현재 구현은 수신 worker에 `read_file`, `list_files`, `search_files`만 허용하고 `write_file`, `edit_file`, `exec_command`는 fail-closed로 제외합니다. TaskRegistry ownership key 및 승인된 For AI project/path scope를 확인하는 통합은 아직 열려 있습니다. Dispatcher task/transcript 저장·보호·보존·삭제 동작은 확인되지 않았으므로 실제 본문 처리는 아직 승인된다고 볼 수 없습니다.
- 관측 로그에는 receipt ID의 비가역 축약값, 상태, 크기, 시간, 오류 코드만 허용합니다. 전문, 계정·인증 값, 임의 metadata를 남기지 않습니다.
- 수신을 활성화하기 전에 본문 분류, 사용자 고지/동의 필요성, 저장 위치·at-rest 보호 근거, 원문 보존·완료/삭제 기준, 백업·복구, 사용자 삭제 동작을 정합니다. 이 검토가 끝나기 전에는 실제 피드백 본문을 수신·저장하지 않습니다. 임의 보존기간이나 암호화 구현을 가정하지 않습니다.

## 구현 수락 기준

1. For AI 측 인증·안정 ID·전달 크기·재시도 동작을 근거와 함께 확인하고 API 소유자가 경로·schema·상한을 승인합니다.
2. unauthenticated/cross-origin/unauthorized, malformed/oversized, 신규 ID, 동일 payload 중복, 다른 payload ID 충돌, 저장소 오류, dispatcher 거부를 격리 API 테스트로 구분합니다.
3. 신규 수신은 영속성 확인 뒤 한 번만 queue에 나타나고 재시작 뒤 상태가 복원됩니다. API/로그에 credential과 원문이 새지 않습니다.
4. 실제 For AI의 비민감 테스트 항목으로 보내기→수신→receipt/status readback 왕복을 확인합니다. 합성 API 테스트만으로 외부 연동 완료라고 표시하지 않습니다.

## 미결정 사항

- For AI의 실제 송신 코드·인증 기능·stable feedback ID 지원 여부 (이 문서에서 조사하지 않음)
- 확정 endpoint, payload schema, 최대 요청 크기와 문자 길이
- 큐 영속 저장소 재사용 가능 여부, 상태 API의 접근 주체
- 피드백 본문에 PII/민감 정보가 포함될 수 있다는 데이터 분류, 사용자 고지/동의, storage/backup 보호와 원문 보존·삭제 기간
- 외부 송신 측이 지원하는 idempotency, 재시도, ACK 계약

## 계약 상태와 결정 게이트

이 문서의 endpoint와 payload는 현재 source 구현을 기록하지만 아직 **양측이 승인한 제품 계약은 아닙니다**. 특히 특정 개발 계정 제한, `Retry-After`, 상태 조회 권한, 실제 운영 payload/retention은 실제 sender 검증과 소유자 결정이 남아 있습니다.

세 단계는 별도로 승인하고 검증합니다.

1. **계약 확정:** sender identity, 안정 ID, 전달·재시도, connector의 단일 개발 계정 제한을 확인하고 API 소유자가 schema를 승인합니다.
2. **receiver 활성화:** source에는 pairing/enabled/scope fail-closed 검사가 있지만 실제 설정과 설치 런타임에서 이를 확인해야 합니다.
3. **본문 저장 및 처리:** 데이터 분류, 사용자 고지/동의 필요성, dispatcher task prompt 저장 방식, 보호, 보존·삭제·백업·복구 기준을 결정합니다. 이 확인 전에는 실제 사용자 feedback을 보내지 않습니다.

요청 ID, status readback, 재시도, `Retry-After`, 최대 payload처럼 sender 동작에 의존하는 항목은 확인 전 지원을 가정하지 않습니다. 양측이 지원하지 않는 동작을 sender의 필수 동작으로 적지 말고, 대체 계약 또는 미지원 상태를 명시적으로 승인받습니다.

이 문서는 후속 TODO의 완료 증거가 아닙니다. TODO 매핑은 다음과 같습니다.

- **TODO-501:** 최소 입력 계약과 인증 경계 확정 및 승인. 현재 Blue Cloud sender의 필드/Blue Cloud bearer와 Only Chat의 `feedbackId`/`project`/`message`/별도 pairing token은 연결되지 않았다. 검증된 Blue Cloud-to-Only-Chat auth/transport가 마련되기 전까지 실제 송수신은 미연결이며, TaskRegistry 소유권 키와 승인된 project/path scope 확인 전 mutating tools를 허용하지 않는다.
- **TODO-502:** 영속 큐 수명주기, 중복 방지, 재시작 복구, 보존·삭제의 구현과 검증.
- **TODO-503:** AgentEngine 전달, workspace lease와 기존 승인 정책 적용, 결과 연결 및 왕복 검증.
- **TODO-504:** 설정/상태 UI, 건수·오류 표시, 제한된 재시도와 미검증 상태 표시.

TODO-501~504는 source 일부 구현과 분리된 계약·실서비스·UI 검증을 요구합니다. API 단위 테스트만으로 완료 처리하지 않습니다.

TODO-501~504는 미완료입니다. TODO-501의 이번 안전 slice에서 dispatcher의 read-only allowlist(`read_file`, `list_files`, `search_files`)는 구현되었습니다. TaskRegistry ownership key/project-path binding, 검증된 Blue Cloud-to-Only-Chat auth/transport, dispatcher prompt retention/deletion은 아직 해결되지 않았습니다. 안전한 연결 전 수신 dispatcher에 변경 도구를 허용하는 상태는 승인되지 않습니다. `node --test tests/forAiFeedbackIntegration.test.js`의 4/4 결과는 inbox 단위 테스트입니다. Only Chat 설치 앱의 QA 상태 UI, 실제 For AI iPhone→Blue Cloud→Mac connector→Only Chat worker 왕복, 서버 영속성/삭제 동작, Windows 수신 여부는 검증되지 않았습니다.
