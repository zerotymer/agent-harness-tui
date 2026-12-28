# 0030 — 콘텐츠 서비스 클라이언트: 연결, 동적 스킬 스텁, 동적 참조 문서

> Entity UUID: 01a2bcba-f597-777f-b672-fa1a17ed9b22   (로컬 생성, UUIDv7)
> Status: IN_PROGRESS (2026-12-28 착수)
> Branch: `feature/dynamic-content/01a2bcba`
> 근거: 상위 지시서 `0022_flow-redesign.md` 5번(dynamic skills), `STEP_2` §7, 서비스 명세 `zerotymer/harness-contents` `references/SPEC.md` v2
> 선행: 0028, 0029

## 목표
콘텐츠 서비스(harness-contents)에 연결해 동적 스킬 목록과 동적 참조 문서 목록을 읽고, 선택한 동적 스킬은 본문 없는 스텁으로, 동적 참조 문서는 지침 블록 안내로 배치한다. 본문은 저장하지 않는다.

## 서비스 규약 확인 (2026-12-28, harness-contents `SPEC_ko.md` v2, 커밋 9c738cf)
- 상태: `GET /health` → `{ "status": "ok", "version": "<package.json 버전>" }` (권한 없음, 소스 `src/http/app.ts`로 확인)
- 목록: `GET /v1/projects/{pid}/items?kind=&alias=&tag=&attr.<key>=` (read)
- 메타데이터: `GET /v1/repos/{repo}/items/{item}[@ref]` → 메타데이터, 파일 목록(`path`, `sha256`, `size`, `script_lang`)
- 본문: `GET /v1/repos/{repo}/items/{item}[@ref]/files/{path}` (`text/plain; charset=utf-8`)
- 주소: `<저장소 UUID>/<항목 UUID>[@<ref>]`, `@` 없으면 `latest`. 식별자는 UUID, 별칭은 검색 전용(중복 허용)
- MCP: `POST /mcp`(Streamable HTTP, 세션 없음). 읽기 도구 `list_items`, `get_item`, `get_item_file`, `list_revisions`
- 인증: `Authorization: Bearer <프로젝트 토큰>`(서버 발급, 만료일 있음). 토큰 없으면 `public` 저장소만. 권한 없음·없음은 REST에서 같은 `404`, 오류는 `application/problem+json`
- `skill`은 `SKILL.md` frontmatter에 `name`, `description` 필수. 종류는 `skill`, `reference`, `guidance`
- 기준은 영어판 `SPEC.md`다. 착수 시 다시 읽고 바뀐 점을 이 절에 기록한다

## 범위
- 포함:
  - 연결 화면: `harness.toml` `[service]`의 `url`, `project`(프로젝트 UUID), `token_env` 편집, 토큰은 `.harness/local.toml` `[service] token`(환경변수 우선). URL 규칙은 `STEP_2` §7(https, 루프백만 http)
  - 연결 시험: `/health` → 인증된 목록 요청. 연결됨·인증 실패·연결 불가·호환되지 않는 버전을 구분해 표시. 토큰은 화면·미리보기·로그에 표시하지 않음
  - 동적 스킬: `kind=skill` 목록에서 선택 → 선택한 에이전트마다 스킬 디렉터리에 스텁 `SKILL.md`(frontmatter `name`·`description` + 주소 + "서비스에서 현재 본문을 읽고, 실패하면 추측하지 말고 사용자에게 알린다"). 본문·부속 파일 없음. 배치로 기록
  - 추적 안 함 스텁: 사용자가 지정하면 관리 `.gitignore` 블록에 추가
  - 동적 참조 문서: `kind=reference` 목록에서 선택 → 지침 블록에 주소와 읽는 방법만 기록
  - 이름 충돌: 동적 스킬 `name`이 static·하네스 배치 스킬과 같으면(대소문자 무시) 둘 다 배치하지 않음
  - 연결 불가 시 목록 사용 불가 표시, 기존 스텁 무변경. 캐시 없음
  - `STEP_2` §7과 구성·상태 규약(영/한)을 서비스 명세 v2에 맞춰 수정(항목 식별자 UUID·주소, 참조 문서 목록의 "경로, 제목" → 주소·별칭)
- 제외:
  - 카탈로그 JSON을 서비스에서 읽기. 서비스 명세 v2가 카탈로그를 폐기했으므로 카탈로그는 로컬 `project.json`/`default.json`만 읽는다(2026-12-28 결정)
  - `guidance` 종류(동적 지침). 2단계 범위 밖(2026-12-28 결정)
  - 에이전트 MCP 설정 등록(`.mcp.json`, Codex 설정). 에이전트별 공식 문서 확인이 필요하므로 후속 지시서로 나눈다. 이번에는 수동 등록 안내만 표시
  - 쓰기 API(`POST`/`PUT`/`fork`/`DELETE`), 리비전 이력 화면, 토큰 발급(서비스 웹 UI가 담당)

## 작업 항목
1. 착수 시 서비스 `SPEC.md`(영어판)와 `/health` 응답 형식을 다시 확인한다. 확인하지 못한 응답 필드는 추측하지 않고 사용자에게 묻는다
2. 명세 수정(영/한 동시): `STEP_2_SETUP_FLOW*.md` §7, `HARNESS_CATALOG_CONTRACT*.md`의 `[service]`·상태 기록
3. 서비스 클라이언트(REST, 명시적 `User-Agent`, 시간 제한)와 토큰 해석
4. 연결 화면과 연결 시험
5. 동적 스킬 선택·스텁 배치·충돌 검사, 추적 안 함 스텁
6. 동적 참조 문서 선택·지침 블록 기록
7. 사용 문서 `docs/USAGE*.md` 갱신

## 결정 (2026-12-28)
- 스텁 주소는 `@` 없는 주소(= `latest`, 항상 최신)를 쓴다. 리비전 고정은 하지 않는다
- `service.project`는 서비스 프로젝트 UUID다. 구성·상태 규약(영/한) 예시와 규칙을 UUID로 바꿨다. 구현에서 `project.json`·`harness.toml` 읽기 검증을 UUID로 바꾼다(현재 코드는 형식 검사 없음)
- 지원 버전(2026-12-28 확정): `/health`의 `version`은 서비스 `package.json` 버전이다(별도 규약 버전 없음, REST는 `/v1` 경로로 구분). 현재 릴리스는 `v0.1.0` 하나다. 0.x semver는 minor가 깨지는 변경이므로 `>=0.1.0 <0.2.0`만 지원하고, 그 밖이나 `status`가 `ok`가 아니면 "호환되지 않는 버전"으로 표시한다. 범위는 코드 상수 하나로 두고 서비스 릴리스 때 확인해 올린다

## 테스트
- 대체 서비스(로컬 HTTP 서버)로: 연결 상태 네 가지 구분, 토큰이 화면·파일·로그에 없음, `http://` 비루프백 거부
- 스텁에 본문 없음, frontmatter와 주소 정확, 에이전트마다 배치
- 이름 충돌 시 둘 다 배치 안 함. 추적 안 함 스텁은 `.gitignore` 관리 블록에 있음
- 연결 불가 시 기존 스텁 무변경, 디스크에 본문 없음
- 참조 문서는 지침 블록에만 기록

## 진행 기록 (2026-12-28)
- 착수 시 영어판 `SPEC.md` 재확인: 한국어판과 차이 없음. 명세에 없는 응답 필드는 서비스 소스(`src/http/json.ts`, `rest.ts`, `app.ts`, v0.1.0)로 확인했다
  - 목록 항목에는 `description`이 없다. 스킬의 `name`·`description`은 항목 메타데이터의 `attributes`에서 읽는다(스킬마다 요청 1회)
  - 프로젝트 목록은 그 프로젝트의 토큰만 읽을 수 있다(토큰 없으면 항상 404). 잘못된 토큰과 없는 프로젝트는 구분되지 않아 "인증 실패" 하나로 표시한다
- 구현: `src/service.ts`(클라이언트·스텁), `contract.ts`(`[service]`·`dynamic_skills`·`dynamic_references`, 있을 때만 기록), `local.ts`(`[service] token`, 두 토큰 함께 보존), `init.ts`(이번 세션에 고른 스텁만 계획·배치 기록, 추적 안 함 스텁 `.gitignore`), `guidance.ts`(콘텐츠 서비스 절, 동적 스킬 이름은 적지 않음), `tui.ts`(스킬 단계 [동적 콘텐츠] 화면), `catalog.ts`(`service.project` UUID)
- 테스트: 169개 통과(새 11개, 대체 서비스 `src/fake-service.test.ts`). lint 통과
- 실제 서비스 확인: harness-contents v0.1.0을 로컬 Docker(127.0.0.1)로 띄워 프로젝트·토큰·스킬 2개·참조 문서 1개를 넣고 TUI를 끝까지 실행했다. 토큰 없음·틀린 토큰·맞는 토큰 상태, 스텁·`harness.toml`·`.gitignore` 내용, 본문·토큰 유출 없음, 스텁 안내대로 읽으면 실제 본문이 나오는 것을 확인했다. 컨테이너와 이미지는 지웠다

## 남은 확인 사항
- 추적 안 함 동적 스킬도 `id`(이름)는 추적 파일 `harness.toml`에 남는다(상태 규약대로). 이름까지 숨겨야 하면 로컬 파일로 옮기는 별도 결정이 필요하다. 현재는 설명·스텁만 Git에서 빠진다
- 에이전트 MCP 설정 등록은 후속 지시서

## 완료 기준 (DoD)
- [x] 테스트 포함 (build·lint·test 통과)
- [x] 영/한 문서 동시 수정 (`STEP_2_SETUP_FLOW*`, `HARNESS_STATE_CONTRACT*`, `USAGE*`)
- [x] 가드레일 준수 확인 (외부 계약은 명세·소스로 확인, 셸 없음, 관리 블록만 수정)
- [ ] 브랜치에서 작업 후 PR 준비 (main 직접 push 금지)
