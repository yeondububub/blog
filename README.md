# 개발 BLOG

## 1. 블로그 포스트 작성법

### 1.1 폴더 저장 위치 및 명명 규칙
각 카테고리 폴더(`backend`, `ai`, `development`, `blog`, `ios`, `security`) 내에 **글별 폴더**를 생성하고, 그 안에 메인 글 파일인 `index.md`를 작성합니다.

- **폴더 및 파일 구조 (5개 블록)**:
  ```text
  [YYYYMMDD]_[제목]_[태그]_[썸네일]_[요약설명]/
   ├── index.md
   └── explain.png   (본문용 이미지, 마크다운에서 ./explain.png 로 참조)
  ```

| 영역 | 설명 | 작성 예시 |
| :--- | :--- | :--- |
| **`[YYYYMMDD]`** | 8자리 작성 일자 | `[20260816]` |
| **`[제목]`** | 포스트 제목 | `[Transactional Outbox 패턴]` |
| **`[태그]`** | 단일 또는 쉼표(`,`)로 구분된 다중 태그 | `[Spring]` 또는 `[Spring, Kafka]` |
| **`[썸네일]`** | `img/` 폴더 내 썸네일 파일명 (미사용 시 빈 괄호 `[]`) | `[spring.png]` 또는 `[]` |
| **`[요약설명]`** | 목록 카드에 표시될 1~2줄 요약 설명 | `[분산 시스템 환경에서 정합성을 보장하는 아웃박스 패턴 구현]` |

- **작성 예시**:
  ```text
  backend/[20260815]_[Transactional Outbox 패턴]_[Spring, Kafka]_[spring.png]_[분산 시스템 환경에서 이중 쓰기 문제를 해결하는 트랜잭셔널 아웃박스 패턴 구현]/index.md
  ```
- **이미지 관리**:
  - **썸네일**: 루트 `img/` 폴더에서 관리합니다.
  - **본문 이미지**: 해당 글 폴더 안에 함께 저장하고 `![설명](./explain.png)`처럼 상대 경로로 참조합니다.

### 1.2 블로그 목록 등록
새 글을 작성하거나 수정한 후에는 루트 경로에서 `update_blog_list.py` 스크립트를 실행해 `data/local_blogList.json` 및 `data/local_blogMenu.json`을 갱신합니다.

```bash
python3 update_blog_list.py
```

---

## 2. 메뉴 및 카테고리 관리

- **통합 카테고리 설정**: `config.js`의 `categoriesConfig` 배열 한 곳에서 메뉴 파일명(`menu`), 실제 포스트 폴더(`folder`), 상단 배너 설명(`description`), 네비게이션 노출 순서를 통합 관리합니다.
- **새 카테고리 추가 방법**:
  1. 루트에 새 카테고리 폴더를 생성하고 `menu/` 폴더에 `[메뉴이름].md` 파일을 추가합니다.
  2. `config.js`의 `categoriesConfig` 배열에 항목을 추가한 뒤 `python3 update_blog_list.py`를 실행합니다.

---

## 3. 스타일 및 디자인

- **스타일 시트**: `style/style.css`에서 다크모드, Mermaid 다이어그램 카드 스타일, 스크롤바 등을 관리합니다.
- **테마 토큰**: `style/globalStyle.js`에서 Tailwind CSS 기반의 폰트, 카드, 버튼 공통 스타일을 커스텀할 수 있습니다.
