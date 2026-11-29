---
Status: accepted
---

# CustomReadonlyEditorProvider 기반 즉시 커밋 모델 (1차)

`.db` 파일 열기·탭 관리·분할·복원을 VS Code 문서 수명주기에 자연스럽게 통합하되, 1차에서는 편집 변경을 즉시 트랜잭션 커밋하고 VS Code dirty(`●`) 상태를 만들지 않기 위해 **`CustomReadonlyEditorProvider`**를 사용한다.

## Considered Options

- **`CustomEditorProvider` (dirty 상태 미사용)**: 편집 시 `onDidChangeCustomDocument`를 발화하지 않고 `saveCustomDocument`를 no-op으로 두는 방식. 그러나 VS Code 계약상 `saveCustomDocument`, `saveCustomDocumentAs`, `revertCustomDocument`, `backupCustomDocument`, `onDidChangeCustomDocument` 5개 멤버 구현이 강제되어 빈 껍데기 메서드가 남고, 사용자가 Save/Revert 메뉴와 혼동할 여지가 크다.
- **`CustomEditorProvider` + 수동 트랜잭션 스테이징**: 변경을 메모리에 모아뒀다가 `Ctrl+S` 시 커밋하는 방식. 외부 변경 충돌 처리와 장시간 잠금 위험, 편집 유실 UX가 1차 복잡도를 크게 높인다.
- **`WebviewPanel` 단독 사용**: Explorer 더블클릭, `Open With...`, `workbench.editorAssociations` 기본 연결과 통합되지 않는다.

## Decision

1차에서는 **`CustomReadonlyEditorProvider`**를 채택한다. 이름의 `Readonly`는 파일 시스템 읽기 전용이 아니라 **VS Code 자체의 dirty 추적·Save/Revert/Hot-Exit 파이프라인을 사용하지 않음**을 뜻하며, Extension Host가 webview 메시지를 받아 SQLite 파일에 직접 트랜잭션 커밋을 수행하는 데 제약이 없다.

## Consequences

- `save`/`saveAs`/`revert`/`backup` 보일러플레이트 없이 `openCustomDocument` + `resolveCustomEditor`만으로 깔끔하게 구현되며 `vscode.dev` 호환성도 단순해진다.
- VS Code 기본 파일 단위 Undo/Redo 대신 자체 50건 세션 Undo 스택을 제공한다.
- 향후 2차에서 `BEGIN` → 다중 편집 → `Ctrl+S`(`COMMIT`) / `Revert`(`ROLLBACK`) 같은 **수동 트랜잭션 모드**나 `Save As` 내보내기를 도입할 때 `CustomEditorProvider`로 승격한다.
