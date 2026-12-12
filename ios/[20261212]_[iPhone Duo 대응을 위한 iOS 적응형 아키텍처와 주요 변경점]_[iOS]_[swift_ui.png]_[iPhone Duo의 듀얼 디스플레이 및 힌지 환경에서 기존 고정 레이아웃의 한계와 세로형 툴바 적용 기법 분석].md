# iPhone Duo 대응을 위한 iOS 27.1 적응형 아키텍처와 주요 변경점

애플의 폴더블 기기인 iPhone Duo는 접었을 때 5.4인치(1398 x 2034) 외부 디스플레이로, 펼쳤을 때 7.6인치(1878 x 2670) 내부 디스플레이로 동작합니다. 단일 화면 비율과 고정된 기기 방향을 전제로 작성한 기존 iOS 애플리케이션은 iPhone Duo 환경에서 화면 잘림, 레터박싱, 힌지 영역 침범 같은 레이아웃 결함을 발생시킵니다.

본 문서에서는 기존 iOS 레이아웃 작성 방식이 폴더블 환경에서 가지는 구조적 한계를 짚어보고, iOS 27.1 SDK와 Xcode 27.1에 도입된 `ArrangementView`, `ReservedRegion`, 세로형 바(Vertical Bar) 제어 API를 중심으로 기존과 달라진 코드 작성 방식을 분석합니다.

---

## 1. 기술적 배경 및 문제 제기 (기존 방식의 한계점)

기존의 바(Bar) 형태 iPhone 기기를 대상으로 개발된 코드베이스에는 단일 화면과 정적 해상도를 가정한 패턴이 다수 존재합니다. iPhone Duo에서는 사용자가 앱을 실행하는 도중에 기기를 접거나 펼치고, 내부 화면에서 Split View 멀티태스킹으로 창 크기를 수시로 조절하므로 다음 네 가지 기존 패턴이 모두 문제를 일으킵니다.

### 1.1 `UIScreen.main.bounds` 기반의 고정 좌표 계산
기존 코드에서는 뷰의 너비나 윈도우 프레임을 계산할 때 `UIScreen.main.bounds`를 직접 참조하거나, 앱 시작 시점에 화면 크기를 캐싱하는 경우가 많았습니다. iPhone Duo에서는 외부 디스플레이에서 내부 디스플레이로 전환될 때 활성 디스플레이와 윈도우 씬(Window Scene)의 기하학적 크기가 런타임에 즉시 변경됩니다. `UIScreen.main`을 참조하거나 초기 프레임 값을 캐싱하면 화면 전환 직후 뷰가 화면 밖으로 넘치거나 축소된 상태로 고정됩니다.

### 1.2 기기 모델 및 방향(`UIDeviceOrientation`) 분기 로직
기존에는 `UIDevice.current.userInterfaceIdiom == .phone` 조건으로 단일 컬럼 UI를 강제하거나, 세로/가로 방향 값에 따라 고정 여백을 분기했습니다. iPhone Duo의 내부 디스플레이는 기기 유형이 여전히 iPhone이지만 Size Class가 `가로 regular`, `세로 regular`로 보고됩니다. 기기 모델이나 물리적 회전 방향을 기준으로 분기하면 7.6인치 화면을 활용하지 못하거나 멀티태스킹 절반 창에서 레이아웃이 깨집니다.

### 1.3 대칭형 Safe Area 가정과 커스텀 바(Custom Bar) 구현
기존 iPhone에서는 상단(노치 또는 Dynamic Island)과 하단(홈 인디케이터)에만 시스템 인셋이 집중되었고, 좌우 Safe Area는 대칭이었습니다. iPhone Duo에서는 화면 비율 확보를 위해 시스템 내비게이션 바, 탭 바, 툴바가 측면의 세로형 레일(Vertical Bar)로 이동합니다. 좌우 인셋이 비대칭으로 변하므로 양쪽 여백을 동일 값으로 덮어쓰는 코드는 UI 충돌을 유발합니다. 또한 시스템 컴포넌트 대신 `UIView`나 `HStack`으로 직접 만든 커스텀 바는 운영체제가 세로형 바로 자동 변환하지 못해 콘텐츠 영역을 과도하게 점유합니다.

### 1.4 정적 Safe Area만으로 대응할 수 없는 물리적 힌지와 카메라 영역
기존 `safeAreaInsets`는 화면 가장자리의 직사각형 여백만 표현합니다. 폴더블 기기에서는 화면 중앙을 가로지르는 힌지(Hinge) 영역과 디스플레이별로 위치가 달라지는 전면 카메라(내부 언더디스플레이 카메라 포함)가 화면 내부에 동적으로 나타납니다. 기존 Safe Area만으로는 기기가 반쯤 접힌 상태에서 핵심 버튼이 접힘선 위에 놓이는 현상을 제어할 수 없습니다.

---

## 2. 핵심 개념 설명

iOS 27.1 SDK는 특정 접힘 각도(포즈)마다 개발자가 별도의 화면을 일일이 하드코딩하지 않도록, 시스템 컨테이너와 기하학적 예약 영역을 중심으로 적응형 모델을 재설계했습니다.

<div class="diagram-container">
<svg role="img" aria-labelledby="duo-transition-title duo-transition-desc" viewBox="0 0 960 280" xmlns="http://www.w3.org/2000/svg">
  <title id="duo-transition-title">iPhone Duo 디스플레이 전환 및 iOS 27.1 레이아웃 적응 구조</title>
  <desc id="duo-transition-desc">외부 디스플레이의 Compact x Regular 환경에서 기기를 펼치면 WindowScene과 TraitCollection이 갱신되어 내부 디스플레이의 Regular x Regular 환경과 세로형 툴바 및 힌지 예약 영역으로 자동 전환되는 흐름</desc>
  <defs>
    <marker id="arr-duo-muted" viewBox="0 0 10 7" refX="9" refY="3.5" markerWidth="7" markerHeight="5" orient="auto">
      <polygon points="0 0, 10 3.5, 0 7" fill="#4f5d75"/>
    </marker>
    <marker id="arr-duo-accent" viewBox="0 0 10 7" refX="9" refY="3.5" markerWidth="7" markerHeight="5" orient="auto">
      <polygon points="0 0, 10 3.5, 0 7" fill="#bf4520"/>
    </marker>
  </defs>

  <!-- Canvas Background -->
  <rect width="960" height="280" fill="#f5f5f5" rx="8"/>

  <!-- 1. ARROWS (Drawn before boxes) -->
  <line x1="264" y1="140" x2="360" y2="140" stroke="#4f5d75" stroke-width="1.5" marker-end="url(#arr-duo-muted)"/>
  <rect x="272" y="112" width="80" height="20" rx="2" fill="#f5f5f5"/>
  <text x="312" y="126" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#4f5d75">UNFOLD</text>

  <line x1="596" y1="140" x2="692" y2="140" stroke="#bf4520" stroke-width="1.75" marker-end="url(#arr-duo-accent)"/>
  <rect x="604" y="112" width="80" height="20" rx="2" fill="#f5f5f5"/>
  <text x="644" y="126" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#bf4520">REFLOW</text>

  <!-- 2. NODES -->
  <!-- Node 1: Outer Display -->
  <rect x="40" y="64" width="224" height="152" rx="6" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <rect x="56" y="80" width="96" height="18" rx="2" fill="#ececec"/>
  <text x="104" y="92" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="8" font-weight="500" fill="#4f5d75">OUTER DISPLAY</text>
  <text x="56" y="122" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="13" font-weight="600" fill="#2d3142">5.4인치 커버 화면</text>
  <text x="56" y="144" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">1398 x 2034 (460 ppi)</text>
  <text x="56" y="164" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">H: Compact / V: Regular</text>
  <text x="56" y="192" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="10" fill="#4f5d75">단일 컬럼 / 세로형 측면 바</text>

  <!-- Node 2: Runtime Transition Engine (Focal) -->
  <rect x="360" y="64" width="236" height="152" rx="6" fill="rgba(191,69,32,0.08)" stroke="#bf4520" stroke-width="1.75"/>
  <rect x="376" y="80" width="112" height="18" rx="2" fill="rgba(191,69,32,0.14)"/>
  <text x="432" y="92" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="8" font-weight="500" fill="#bf4520">IOS 27.1 RUNTIME</text>
  <text x="376" y="122" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="13" font-weight="600" fill="#bf4520">동적 레이아웃 재계산</text>
  <text x="376" y="144" font-family="'Geist Mono', monospace" font-size="9" fill="#bf4520">WindowScene Bounds 갱신</text>
  <text x="376" y="164" font-family="'Geist Mono', monospace" font-size="9" fill="#bf4520">ReservedRegion (Hinge/Cam)</text>
  <text x="376" y="192" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="10" fill="#2d3142">비대칭 Safe Area 및 바 재배치</text>

  <!-- Node 3: Inner Display -->
  <rect x="692" y="64" width="228" height="152" rx="6" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <rect x="708" y="80" width="96" height="18" rx="2" fill="#ececec"/>
  <text x="756" y="92" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="8" font-weight="500" fill="#4f5d75">INNER DISPLAY</text>
  <text x="708" y="122" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="13" font-weight="600" fill="#2d3142">7.6인치 내부 폴더블</text>
  <text x="708" y="144" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">1878 x 2670 (430 ppi)</text>
  <text x="708" y="164" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">H: Regular / V: Regular</text>
  <text x="708" y="192" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="10" fill="#4f5d75">ArrangementView / Split View</text>
</svg>
</div>

### 2.1 기존 iOS 개발 방식과 iPhone Duo 대응 방식의 비교

| 구분 | 기존 iOS 개발 방식 (iOS 26 이하) | iPhone Duo 대응 방식 (iOS 27.1 SDK) |
| :--- | :--- | :--- |
| **화면 크기 참조** | `UIScreen.main.bounds` 기반 정적 계산 | `WindowScene` 기하 정보 및 `GeometryReader` 기반 상대 계산 |
| **레이아웃 분기 기준** | `UIDevice.userInterfaceIdiom`, 기기 회전 방향 | `horizontalSizeClass`, `verticalSizeClass`, 컨테이너 가용 공간 |
| **다중 패널 구성** | `HStack` / `VStack` 수동 분기 또는 `NavigationSplitView` | `ArrangementView` / `UIArrangementViewController`로 Split과 Overlay 자동 전환 |
| **네비게이션 및 툴바** | 상단/하단 고정 가로 바, 커스텀 바 허용 | 시스템 컴포넌트 기반 세로형 측면 바 자동 전환, `toolbarVerticalBehavior`로 제어 |
| **하드웨어 영역 회피** | `safeAreaInsets` 단일 참조 | `safeAreaInsets` + `reservedRegions(kind:)`로 `.occlusion`과 `.division` 개별 추적 |

### 2.2 SDK 빌드에 따른 3단계 실행 동작 차이
iPhone Duo에서 앱이 내부 7.6인치 화면을 채우는 방식은 컴파일에 사용한 SDK 버전에 따라 결정됩니다.

1. **iOS 26 SDK 이하**: 내부 디스플레이 중앙에 기존 iPhone 비율로 축소 배치되며 주변에 검은색 레터박스가 생깁니다. 외부 디스플레이에서도 카메라 및 상태 바 인접 영역에서 여백 정렬이 어긋납니다.
2. **iOS 27 SDK**: 기기를 접거나 펼칠 때 내부 디스플레이 대부분을 채우도록 동적 리사이징을 지원합니다. 다만 일부 시스템 바 영역과의 경계 확장은 제한됩니다.
3. **iOS 27.1 SDK 이상**: 7.6인치 내부 디스플레이 전체에 Edge-to-Edge로 확장됩니다. 표준 시스템 바가 세로형 측면 레일로 자동 재배치되며, `ArrangementView`와 `ReservedRegion` API를 사용할 수 있습니다.

### 2.3 핵심 신규 API 3가지

**`ArrangementView` (SwiftUI) / `UIArrangementViewController` (UIKit)**
주 뷰(Primary)와 보조 뷰(Secondary)를 하나의 컨테이너에 담아 화면 크기, 방향, 힌지 예약 영역에 따라 분할(Split) 또는 겹침(Overlay) 형태로 자동 배치하는 컨테이너입니다. 개발자가 접힘 상태를 직접 판별해 뷰 계층을 교체할 필요가 없습니다.

**`ReservedRegion` (`GeometryProxy.reservedRegions` / `UIView.reservedRegions`)**
물리적 하드웨어로 인해 콘텐츠가 가려지거나 분할되는 영역을 좌표로 제공합니다. 카메라나 Dynamic Island처럼 화면을 가리는 영역은 `.occlusion`으로, 폴더블 기기의 중앙 힌지처럼 화면을 둘로 나누는 경계는 `.division`으로 구분합니다.

**세로형 바 제어 API (`toolbarVerticalBehavior` / `preferredVerticalBarBehavior`)**
iOS 27.1은 넓은 콘텐츠 영역을 확보하기 위해 `NavigationStack`, `TabView`, `UINavigationController`, `UITabBarController`의 바를 화면 측면의 세로형 레일로 자동 전환합니다. 계산기나 드로잉 캔버스처럼 가로 하단 바를 유지해야 하는 화면에서는 `.disabled` 옵션을 명시해 세로 전환을 비활성화할 수 있습니다.

---

## 3. 코드 구현 및 라인별 상세 분석

실제 애플리케이션에서 iPhone Duo를 지원하기 위한 구현 흐름은 다음과 같습니다.

<div class="diagram-container">
<svg role="img" aria-labelledby="duo-api-pipeline-title duo-api-pipeline-desc" viewBox="0 0 960 220" xmlns="http://www.w3.org/2000/svg">
  <title id="duo-api-pipeline-title">iOS 27.1 적응형 UI 구성 파이프라인</title>
  <desc id="duo-api-pipeline-desc">시스템 컨테이너와 ArrangementView가 Size Class 및 ReservedRegion을 참조하여 세로형 툴바와 힌지 회피 레이아웃을 렌더링하는 구조</desc>
  <defs>
    <marker id="arr-pipe-muted" viewBox="0 0 10 7" refX="9" refY="3.5" markerWidth="7" markerHeight="5" orient="auto">
      <polygon points="0 0, 10 3.5, 0 7" fill="#4f5d75"/>
    </marker>
    <marker id="arr-pipe-accent" viewBox="0 0 10 7" refX="9" refY="3.5" markerWidth="7" markerHeight="5" orient="auto">
      <polygon points="0 0, 10 3.5, 0 7" fill="#bf4520"/>
    </marker>
  </defs>

  <rect width="960" height="220" fill="#f5f5f5" rx="8"/>

  <!-- 1. ARROWS -->
  <line x1="232" y1="112" x2="316" y2="112" stroke="#4f5d75" stroke-width="1.5" marker-end="url(#arr-pipe-muted)"/>
  <line x1="564" y1="88" x2="648" y2="88" stroke="#bf4520" stroke-width="1.75" marker-end="url(#arr-pipe-accent)"/>
  <line x1="564" y1="136" x2="648" y2="136" stroke="#4f5d75" stroke-width="1.5" marker-end="url(#arr-pipe-muted)"/>

  <!-- 2. NODES -->
  <rect x="40" y="64" width="192" height="96" rx="6" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="136" y="102" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">환경 및 기하 정보</text>
  <text x="136" y="124" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">SizeClass / GeometryProxy</text>
  <text x="136" y="140" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">reservedRegions(kind:)</text>

  <rect x="316" y="56" width="248" height="112" rx="6" fill="rgba(191,69,32,0.08)" stroke="#bf4520" stroke-width="1.75"/>
  <text x="440" y="96" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#bf4520">ArrangementView 컨테이너</text>
  <text x="440" y="118" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#bf4520">.arrangementViewStyle(.split)</text>
  <text x="440" y="136" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#bf4520">.splitArrangementLayoutRatio(0.4)</text>

  <rect x="648" y="48" width="272" height="56" rx="6" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="784" y="72" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="11" font-weight="600" fill="#2d3142">주/보조 뷰 분할 및 힌지 회피</text>
  <text x="784" y="90" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">.division / .occlusion 오프셋 적용</text>

  <rect x="648" y="116" width="272" height="56" rx="6" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="784" y="140" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="11" font-weight="600" fill="#2d3142">세로형 바 자동 배치 제어</text>
  <text x="784" y="158" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">.toolbarVerticalBehavior(_:)</text>
</svg>
</div>

### 3.1 `ArrangementView`와 세로형 툴바 적용 (SwiftUI)
외부 화면에서는 단일 세로 스택으로, 내부 화면에서는 좌우 분할(40:60) 형태로 자동 전환되는 SwiftUI 코드입니다. 표준 `NavigationStack`과 `.toolbar`를 사용해 시스템이 세로형 바를 자동 생성하도록 위임합니다.

```swift
import SwiftUI

struct DocumentWorkspaceView: View {
    @State private var selectedDocumentID: String? = "doc-01"
    @State private var isInspectorPinned: Bool = true

    var body: some View {
        NavigationStack {
            // 1. 주 콘텐츠와 보조 콘텐츠를 ArrangementView로 묶어 화면 전환에 자동 대응합니다.
            ArrangementView {
                DocumentEditorView(documentID: selectedDocumentID)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } secondary: {
                DocumentInspectorView(documentID: selectedDocumentID)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            // 2. 공간이 충분한 내부 디스플레이에서는 분할 배치, 좁은 외부 화면에서는 수직 배치로 자동 전환합니다.
            .arrangementViewStyle(.split)
            // 3. 주 뷰와 보조 뷰의 기본 분할 비율을 4:6으로 지정합니다.
            .splitArrangementLayoutRatio(0.4)
            .navigationTitle("문서 편집기")
            .toolbar {
                // 4. 세로형 바에서 항목이 정상 렌더링되도록 텍스트와 시스템 아이콘을 함께 제공합니다.
                ToolbarItem(placement: .primaryAction) {
                    Button {
                        isInspectorPinned.toggle()
                    } label: {
                        Label("속성 패널", systemImage: "sidebar.right")
                    }
                }
                ToolbarItem(placement: .secondaryAction) {
                    Button {
                        // 공유 액션 처리
                    } label: {
                        Label("공유", systemImage: "square.and.arrow.up")
                    }
                }
            }
            // 5. 기본값(.automatic)을 유지하면 iPhone Duo에서 측면 세로형 바로 자동 전환됩니다.
            // 가로 하단 바를 강제해야 하는 특수 화면(예: 계산기)에서만 .disabled를 지정합니다.
            .toolbarVerticalBehavior(.automatic)
        }
    }
}
```

- **유지보수 효율성**: `horizontalSizeClass`를 매 뷰마다 읽고 `if/else`로 `VStack`과 `HStack`을 교체하는 기존 방식은 상태(`@State`)가 뷰 트리 재생성 시 초기화되는 버그를 유발하기 쉽습니다. `ArrangementView`는 동일한 뷰 식별자(Identity)를 유지하면서 레이아웃 배치만 바꾸므로, 기기를 접고 펼치는 순간에도 편집 중인 텍스트 커서와 스크롤 위치가 유지됩니다.
- **툴바 항목 구성 규칙**: 세로형 레일로 변환될 때 아이콘 없이 문자열만 지정한 버튼은 공간 제약으로 인해 정상 표시되지 않습니다. `Label(_:systemImage:)`를 사용해 아이콘과 텍스트를 모두 제공해야 합니다.

### 3.2 `ReservedRegion`을 활용한 힌지 및 카메라 회피 (SwiftUI)
전체 화면 지도, 미디어 플레이어, 캔버스처럼 화면 끝까지 콘텐츠를 확장하는 뷰에서는 `GeometryProxy.reservedRegions(kind:options:)`를 사용해 물리적 힌지(`.division`)와 카메라(`.occlusion`) 영역을 피하도록 좌표를 보정합니다.

```swift
import SwiftUI

struct MediaCanvasView: View {
    var body: some View {
        GeometryReader { proxy in
            // 1. 현재 활성화된 카메라 및 시스템 가림 영역(.occlusion)을 조회합니다.
            let occlusions = proxy.reservedRegions(kind: .occlusion)
            // 2. 화면을 분할하는 힌지 영역(.division)을 조회합니다.
            // 완전히 펼쳐진 평면 상태에서도 힌지 좌표를 참조하려면 .includeInactive 옵션을 포함합니다.
            let divisions = proxy.reservedRegions(kind: .division, options: .includeInactive)

            // 3. 힌지가 활성화된(반쯤 접힌) 상태인지 판별합니다.
            let activeHinge = divisions.first(where: { $0.isActive })

            ZStack(alignment: .bottom) {
                Color.black.ignoresSafeArea()

                // 4. 힌지가 활성화된 경우 상단 영역에 미디어를, 하단 영역에 컨트롤을 분리 배치합니다.
                if let hinge = activeHinge {
                    VStack(spacing: 0) {
                        VideoSurfaceView()
                            .frame(height: hinge.frame.minY)

                        // 힌지 영역의 높이만큼 여백을 확보하여 버튼이 접힘선에 걸치지 않게 방지합니다.
                        Spacer()
                            .frame(height: hinge.frame.height)

                        PlaybackControlBar()
                            .frame(maxHeight: .infinity)
                    }
                } else {
                    VideoSurfaceView()
                        .ignoresSafeArea()

                    // 5. 카메라 등 가림 영역과 겹치지 않도록 상단 오프셋을 동적으로 계산합니다.
                    let topObstructionHeight = occlusions.map(\.frame.maxY).max() ?? 0
                    PlaybackControlBar()
                        .padding(.top, topObstructionHeight)
                }
            }
        }
    }
}
```

- **성능 측면의 이점**: 기기 각도 센서(CoreMotion)를 직접 폴링하여 접힘 상태를 추정하면 CPU 점유율과 배터리 소모가 증가합니다. `GeometryProxy.reservedRegions`는 시스템 레이아웃 엔진이 상태 변경 시점에만 갱신 이벤트를 전달하므로 불필요한 프레임 재계산이 발생하지 않습니다.

### 3.3 UIKit 환경의 Scene 기반 윈도우 구성과 `reservedRegions` 적용
UIKit 기반 프로젝트에서는 `UIScreen.main` 참조를 제거하고 `UIWindowScene`과 `UIView.reservedRegions(kind:options:)`로 전환해야 합니다.

```swift
import UIKit

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(
        _ scene: UIScene,
        willConnectTo session: UISceneSession,
        options connectionOptions: UIScene.ConnectionOptions
    ) {
        guard let windowScene = scene as? UIWindowScene else { return }

        // 1. UIScreen.main.bounds 대신 반드시 windowScene 초기화자를 사용합니다.
        // 디스플레이 전환 시 윈도우 크기가 씬의 좌표계에 맞춰 자동으로 갱신됩니다.
        let window = UIWindow(windowScene: windowScene)
        let rootVC = AdaptiveCanvasViewController()
        window.rootViewController = UINavigationController(rootViewController: rootVC)
        self.window = window
        window.makeKeyAndVisible()
    }
}

final class AdaptiveCanvasViewController: UIViewController {
    private let floatingActionView = UIView()
    private var topConstraint: NSLayoutConstraint?

    // 2. UIKit에서 세로형 바 동작을 제어할 때 preferredVerticalBarBehavior를 재정의합니다.
    override var preferredVerticalBarBehavior: UIVerticalBarBehavior {
        return .automatic
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        setupFloatingActionView()
    }

    private func setupFloatingActionView() {
        floatingActionView.translatesAutoresizingMaskIntoConstraints = false
        floatingActionView.backgroundColor = .systemBlue
        view.addSubview(floatingActionView)

        let top = floatingActionView.topAnchor.constraint(
            equalTo: view.safeAreaLayoutGuide.topAnchor,
            constant: 16
        )
        topConstraint = top

        // 3. 좌우 인셋이 비대칭이므로 leading과 trailing을 각각 safeAreaLayoutGuide에 독립 제약합니다.
        NSLayoutConstraint.activate([
            top,
            floatingActionView.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor, constant: 16),
            floatingActionView.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor, constant: -16),
            floatingActionView.heightAnchor.constraint(equalToConstant: 56)
        ])
    }

    override func updateViewConstraints() {
        // 4. UIView.reservedRegions는 updateConstraints 주기 안에서 자동 추적됩니다.
        // 기기 포즈나 디스플레이가 바뀌면 UIKit이 제약을 자동으로 무효화하고 이 메서드를 다시 호출합니다.
        let occlusions = view.reservedRegions(kind: .occlusion)
        let activeOcclusion = occlusions.first(where: { $0.isActive })

        if let region = activeOcclusion {
            // 5. 가림 영역의 하단 좌표와 권장 마진을 합산해 뷰가 카메라 아래에 가려지지 않게 보정합니다.
            let requiredOffset = max(16, region.frame.maxY - view.safeAreaInsets.top + region.margins.bottom)
            topConstraint?.constant = requiredOffset
        } else {
            topConstraint?.constant = 16
        }

        super.updateViewConstraints()
    }
}
```

- **자동 무효화 메커니즘**: UIKit은 `updateConstraints()` 또는 `updateViewConstraints()` 내부에서 `reservedRegions(kind:options:)`를 호출한 뷰를 내부적으로 등록합니다. 이후 디스플레이 전환이나 접힘 상태 변경으로 예약 영역 프레임이 바뀌면 시스템이 자동으로 레이아웃을 무효화하므로, 별도의 NotificationCenter 옵저버를 등록할 필요가 없습니다.

---

## 4. 적용 시 고려해야 할 점 (주의사항 및 예외 처리)

### 4.1 `UIRequiresFullscreen` 설정 제거 및 멀티 씬 지원
`Info.plist`에 `UIRequiresFullscreen` 키가 `true`로 설정되어 있으면 iPhone Duo 내부 디스플레이에서 Split View 멀티태스킹 리사이징이 차단됩니다. 해당 키를 제거하고 `UIApplicationSceneManifest` 기반의 Scene 생명주기를 적용해야 합니다. 또한 `UIScreen.main`을 참조하는 레거시 코드나 서드파티 라이브러리를 전수 조사해 `view.window?.windowScene?.screen`으로 교체해야 합니다.

### 4.2 커스텀 내비게이션 바 및 탭 바 마이그레이션
직접 구현한 커스텀 탭 바나 플로팅 툴바는 iOS 27.1의 세로형 바 자동 배치 대상에서 제외됩니다. 이로 인해 5.4인치 외부 화면에서는 상하 높이가 좁아져 본문 영역이 축소되고, 7.6인치 내부 화면에서는 시스템 세로 바와 커스텀 가로 바가 동시에 노출되는 UI 충돌이 발생합니다. 표준 `TabView`, `NavigationStack`, `UITabBarController`, `UINavigationController`로 교체하는 작업이 우선되어야 합니다.

### 4.3 비대칭 Safe Area와 RTL(Right-to-Left) 언어 대응
세로형 바가 화면 우측(또는 좌측)에 배치되면 `safeAreaInsets.left`와 `safeAreaInsets.right` 값이 서로 달라집니다. 두 값 중 큰 값을 양쪽에 동일하게 적용하거나 고정 패딩을 빼는 계산식은 화면 불균형을 만듭니다. 아랍어나 히브리어 같은 RTL 환경을 지원할 때 SwiftUI의 `reservedRegions`는 기본값인 `layoutDirectionBehavior: .mirrors`를 통해 좌표를 자동 반전하므로, 물리적 하드웨어 좌표가 반드시 필요한 카메라 오버레이가 아니라면 `.fixed` 옵션을 임의로 지정하지 않는 것이 안전합니다.

### 4.4 Xcode 27.1 검증 절차와 App Store 제출 일정
코드 수정 후에는 Xcode 27.1의 iPhone Duo 시뮬레이터와 Device Hub를 사용해 다음 네 가지 시나리오를 반드시 검증해야 합니다.

1. **연속 접힘/펼침 전환**: 앱의 각 주요 화면에서 외부 디스플레이와 내부 디스플레이를 왕복할 때 입력 상태와 스크롤 오프셋이 유지되는지 확인합니다.
2. **부분 접힘(반접힘) 포즈**: 힌지 `.division` 영역이 활성화될 때 핵심 터치 타깃이 접힘선 위에 걸치지 않는지 확인합니다.
3. **Split View 멀티태스킹**: 내부 디스플레이 하단 홈 인디케이터를 드래그해 앱 창을 분할했을 때 Size Class 전환(`regular` -> `compact`)에 따라 레이아웃이 깨지지 않는지 확인합니다.
4. **App Store Connect 대응**: 애플은 2027년 4월부터 App Store에 신규 제출되는 앱과 게임에 대해 iPhone Duo 전용 스크린샷과 최적화 적용을 의무화했습니다. iOS 27.1 SDK 기준 빌드로 사전에 전환해 두어야 심사 반려를 방지할 수 있습니다.

---

## 5. 결론

iPhone Duo 대응의 핵심은 폴더블 전용 분기 코드를 늘리는 데 있지 않습니다. 고정 화면 좌표(`UIScreen.main`), 기기 모델 판별(`userInterfaceIdiom`), 커스텀 바 같은 경직된 관행을 제거하고 `WindowScene`, Size Class, 시스템 컨테이너 중심으로 아키텍처를 정렬하는 작업입니다.

iOS 27.1 SDK의 `ArrangementView`, `ReservedRegion`, `toolbarVerticalBehavior`를 적용하면 하나의 코드베이스로 5.4인치 외부 화면, 7.6인치 내부 화면, 반접힘 상태, Split View 멀티태스킹까지 일관된 사용자 인터페이스를 유지할 수 있습니다. 이는 향후 출시될 다양한 화면 비율의 iOS 기기에서도 추가 분기 비용을 최소화하는 구조적 기반이 됩니다.
