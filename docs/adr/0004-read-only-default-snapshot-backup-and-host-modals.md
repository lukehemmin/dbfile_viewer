---
Status: accepted
---

# 기본 읽기 전용, Snapshot Backup, Host 네이티브 안전 확인 정책

"조회하려고 열었는데 데이터가 바뀌는 사고"와 불완전 백업·예측 불가능한 Undo 부작용을 구조적으로 막기 위해, 안전 경계를 **기본 읽기 전용 + WAL 안전 Snapshot Backup + Host 네이티브 모달 확인**으로 통일한다.

## Considered Options

- **편집 기본 활성화**: 클릭 수가 줄지만 테스트/운영 DB를 실수로 변조할 위험이 가장 높다.
- **원본 옆 `fs.copyFile` 백업**: git 저장소를 `.bak` 파일로 오염시키고, 읽기 전용 디렉터리에서 실패하며, WAL 모드 DB의 `-wal` 미체크포인트 변경분이 누락된 반쪽 백업을 만든다.
- **트리거/`ON DELETE CASCADE`까지 역 SQL로 Undo 허용**: 연쇄 삭제된 자식 행이나 트리거 부수 효과를 복구하지 못해 조용한 데이터 불일치를 유발한다.

## Decision

1. **기본 `read-only` + 설정 허용**: 세션 시작 시 기본 `Working Mode`는 `read-only`이며(설정에 따라 기본 편집 모드 선택 가능), 잠금 해제 시 Host 확인을 거친다. `WITHOUT ROWID` 테이블은 복합 PK로 1차부터 편집을 지원한다. 뷰·가상 테이블·행 식별자 없는 테이블만 읽기 전용으로 둔다.
2. **일관된 외래키**: 모든 SQLite 드라이버가 연결·재시작 시 `PRAGMA foreign_keys = ON`을 명시적으로 통일한다(`node-sqlite3-wasm`의 기본 `ON`과 표준 SQLite 기본 `OFF` 간 불일치 제거, 설정 변경 가능).
3. **`globalStorageUri` WAL 안전 Snapshot Backup**: 기본 백업 저장소를 VS Code `globalStorageUri` 하위 전용 폴더로 분리하고(원본 옆 저장은 설정 옵션), `node:sqlite` `backup()` / `VACUUM INTO` / 웹 `Uint8Array` 내보내기로 WAL까지 포함한 스냅샷을 생성한다. `100MB` 초과 DB는 첫 쓰기 전 `백업 후 계속 / 백업 건너뛰기 / 취소` 3지선다 확인을 띄운다.
4. **Host 네이티브 모달 및 제한된 Undo**: 편집 해제, 대용량 백업, `WHERE` 없는 DML, `DROP`(테이블명 입력 확인), >1,000행 영향, Undo 실행 확인은 모두 Webview가 아닌 Extension Host의 VS Code 네이티브 모달(`showWarningMessage({ modal: true })`, `showInputBox`)로 처리한다. 트리거가 있거나 `ON DELETE CASCADE` 대상인 테이블·직접 실행 SQL·DDL은 실행 전 안내 후 Undo 스택에서 제외한다.

## Consequences

- 실수로 데이터를 손상시킬 확률과 git 워킹트리 오염이 크게 줄며, 웹뷰 탈취 시에도 확인 절차를 우회할 수 없다.
- 대용량 DB 첫 편집이나 트리거·CASCADE 테이블 편집 시 사용자가 추가 확인이나 백업 복구를 선택해야 하는 마찰이 의도적으로 존재한다.
