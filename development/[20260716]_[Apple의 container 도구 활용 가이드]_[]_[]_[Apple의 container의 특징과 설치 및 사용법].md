# Apple의 container 도구란 무엇인가: Docker 대신 사용하는 이유와 사용법

macOS에서 로컬 개발이나 테스트를 위해 Linux 컨테이너를 띄울 때 대부분 Docker Desktop을 먼저 떠올립니다. 하지만 Docker Desktop은 컨테이너를 하나도 실행하지 않는 상태에서도 거대한 Linux 가상 머신(VM) 하나를 백그라운드에 계속 띄워 두기 때문에 메모리와 배터리를 상시 점유합니다. 기업 환경에서는 Docker Desktop 유료 라이선스 문제도 함께 따라옵니다.

Apple이 오픈소스로 공개한 `apple/container`는 이런 macOS 컨테이너 환경의 구조적 비효율을 해결하기 위해 만든 네이티브 CLI 도구입니다. Swift로 작성된 `Containerization` 패키지와 macOS의 `Virtualization.framework`를 기반으로 동작하며 표준 OCI 이미지를 그대로 실행합니다.

이 글에서는 Apple `container`의 동작 구조와 설치·사용법을 정리하고 실제 개발 환경에서 Docker 대신 `container`를 선택하는 이유와 반대로 Docker를 유지해야 하는 기준을 함께 짚어봅니다.

---

## 1. Apple `container`의 아키텍처

Docker Desktop과 Apple `container`의 가장 큰 차이는 **가상 머신을 컨테이너와 어떻게 매핑하는가**에 있습니다.

<div class="diagram-container">
<svg role="img" aria-labelledby="apple-container-arch-title apple-container-arch-desc" viewBox="0 0 960 320" xmlns="http://www.w3.org/2000/svg">
  <title id="apple-container-arch-title">전통적 Docker Desktop 방식과 Apple container 아키텍처 비교</title>
  <desc id="apple-container-arch-desc">단일 대형 Linux VM 내부에서 다수의 컨테이너가 커널을 공유하는 전통적 방식과 컨테이너마다 독립된 초경량 마이크로 VM을 구동하는 Apple container 아키텍처를 비교하는 다이어그램</desc>
  <defs>
    <marker id="arr-container-ink" viewBox="0 0 10 7" refX="9" refY="3.5" markerWidth="7" markerHeight="5" orient="auto">
      <polygon points="0 0, 10 3.5, 0 7" fill="#4f5d75"/>
    </marker>
    <marker id="arr-container-accent" viewBox="0 0 10 7" refX="9" refY="3.5" markerWidth="7" markerHeight="5" orient="auto">
      <polygon points="0 0, 10 3.5, 0 7" fill="#bf4520"/>
    </marker>
  </defs>

  <!-- Canvas Background -->
  <rect width="960" height="320" fill="#f5f5f5" rx="8"/>

  <!-- Left Zone: 전통적 Docker Desktop 방식 -->
  <rect x="24" y="24" width="444" height="272" rx="6" fill="#ececec" stroke="#bfc0c0" stroke-width="1" stroke-dasharray="5 3"/>
  <text x="44" y="48" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#4f5d75">1. Docker Desktop 방식 (단일 VM 공유)</text>

  <!-- Right Zone: Apple container 아키텍처 -->
  <rect x="492" y="24" width="444" height="272" rx="6" fill="#ececec" stroke="#bfc0c0" stroke-width="1" stroke-dasharray="5 3"/>
  <text x="512" y="48" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#4f5d75">2. Apple container 방식 (컨테이너별 독립 Micro VM)</text>

  <!-- 1. ARROWS (Drawn before boxes) -->
  <!-- Left Zone Arrows -->
  <line x1="246" y1="116" x2="246" y2="148" stroke="#4f5d75" stroke-width="1.25" marker-end="url(#arr-container-ink)"/>
  <path d="M 196 204 L 196 212 Q 196 220 188 220 L 112 220 Q 104 220 104 228 L 104 236" fill="none" stroke="#4f5d75" stroke-width="1.25" marker-end="url(#arr-container-ink)"/>
  <line x1="246" y1="204" x2="246" y2="236" stroke="#4f5d75" stroke-width="1.25" marker-end="url(#arr-container-ink)"/>
  <path d="M 296 204 L 296 212 Q 296 220 304 220 L 380 220 Q 388 220 388 228 L 388 236" fill="none" stroke="#4f5d75" stroke-width="1.25" marker-end="url(#arr-container-ink)"/>

  <!-- Right Zone Arrows -->
  <path d="M 656 124 L 656 156 Q 656 164 648 164 L 580 164 Q 572 164 572 172 L 572 204" fill="none" stroke="#bf4520" stroke-width="1.5" marker-end="url(#arr-container-accent)"/>
  <line x1="714" y1="124" x2="714" y2="204" stroke="#bf4520" stroke-width="1.5" marker-end="url(#arr-container-accent)"/>
  <path d="M 772 124 L 772 156 Q 772 164 780 164 L 848 164 Q 856 164 856 172 L 856 204" fill="none" stroke="#bf4520" stroke-width="1.5" marker-end="url(#arr-container-accent)"/>

  <!-- 2. NODES -->
  <!-- Left Zone Nodes -->
  <rect x="136" y="64" width="220" height="52" rx="4" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="246" y="86" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">macOS Host</text>
  <text x="246" y="104" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">Hypervisor Layer</text>

  <rect x="116" y="148" width="260" height="56" rx="4" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="246" y="172" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">단일 대형 Linux VM</text>
  <text x="246" y="190" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">Shared Kernel / Fixed RAM</text>

  <rect x="44" y="236" width="120" height="44" rx="4" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="104" y="262" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">Container A</text>

  <rect x="186" y="236" width="120" height="44" rx="4" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="246" y="262" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">Container B</text>

  <rect x="328" y="236" width="120" height="44" rx="4" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="388" y="262" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">Container C</text>

  <!-- Right Zone Nodes -->
  <rect x="574" y="68" width="280" height="56" rx="4" fill="rgba(191,69,32,0.08)" stroke="#bf4520" stroke-width="1.75"/>
  <text x="714" y="92" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#bf4520">macOS Host</text>
  <text x="714" y="110" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#bf4520">Virtualization.framework</text>

  <rect x="508" y="204" width="128" height="60" rx="4" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="572" y="228" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">Micro VM 1</text>
  <text x="572" y="248" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">Container A</text>

  <rect x="650" y="204" width="128" height="60" rx="4" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="714" y="228" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">Micro VM 2</text>
  <text x="714" y="248" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">Container B</text>

  <rect x="792" y="204" width="128" height="60" rx="4" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="856" y="228" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">Micro VM 3</text>
  <text x="856" y="248" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">Container C</text>
</svg>
</div>

- **VM-per-Container 구조**: 컨테이너를 실행할 때마다 1초 미만으로 부팅되는 전용 마이크로 VM을 생성합니다. 컨테이너가 종료되면 해당 VM과 메모리도 함께 회수됩니다.
- **macOS 네이티브 스택 직접 활용**: 별도 써드파티 하이퍼바이저 대신 macOS의 `Virtualization.framework`와 `vmnet` 네트워크 프레임워크, `launchd` 서비스를 직접 호출합니다.
- **OCI(Open Container Initiative) 표준 호환**: Docker Hub나 `ghcr.io` 같은 기존 레지스트리의 표준 이미지를 수정 없이 그대로 내려받아 실행하고 `Dockerfile`로 빌드한 이미지도 타 플랫폼에 그대로 푸시할 수 있습니다.

---

## 2. 왜 Docker 대신 Apple `container`를 사용할까

두 도구는 모두 OCI 이미지를 실행하지만 설계 목적이 다릅니다. 핵심 차이를 비교하면 다음과 같습니다.

| 비교 항목 | Docker Desktop (macOS) | Apple `container` |
| :--- | :--- | :--- |
| **가상화 구조** | 단일 대형 Linux VM 내부에서 여러 컨테이너가 커널 공유 | 컨테이너마다 독립된 초경량 마이크로 VM 생성 |
| **유휴 시 자원 점유** | 컨테이너가 없어도 사전 할당한 RAM·CPU 상시 점유 | 실행 중인 컨테이너가 없으면 자원 점유 거의 0 |
| **보안 격리 수준** | 프로세스·네임스페이스 격리 (단일 커널 공유) | 하드웨어 가상화 레벨의 독립 커널 격리 |
| **네트워크 및 실행** | Docker 가상 브리지 및 상시 데몬 | `vmnet` 기반 컨테이너별 IP 할당, `launchd` On-Demand |
| **멀티 컨테이너 오케스트레이션** | `docker compose`, 내장 Kubernetes, 확장 생태계 지원 | 단일 컨테이너 실행·빌드 중심 (Compose 기본 미지원) |
| **지원 환경 및 라이선스** | macOS·Windows·Linux 지원 / 일정 규모 이상 기업 유료 | Apple Silicon + macOS 26 이상 전용 / 무료 오픈소스 |

### Docker 대신 `container`를 선택할 이유

1. **메모리와 배터리 낭비 차단**: 로컬에서 Redis나 PostgreSQL, 테스트용 웹 서버를 잠깐씩 띄웠다 내리는 작업이 많다면 Docker Desktop의 상시 VM 유지 비용이 부담됩니다. `container`는 필요한 순간에만 마이크로 VM을 띄우고 컨테이너를 멈추고 삭제하면 할당된 메모리가 즉시 macOS로 돌아옵니다.
2. **하드웨어 수준의 보안 격리**: Docker Desktop은 모든 컨테이너가 하나의 Linux 커널을 공유하므로 신뢰할 수 없는 이미지나 외부 오픈소스 도구를 실행할 때 커널 취약점이 동일 VM 내 다른 컨테이너로 번질 위험이 있습니다. `container`는 각 컨테이너가 독립된 커널을 가지므로 격리 경계가 훨씬 단단합니다.
3. **Apple Silicon 네이티브 최적화**: Swift와 Apple의 시스템 프레임워크(`Virtualization.framework`, `vmnet`)만으로 구성되어 있어 무거운 GUI 앱이나 중간 변환 계층 없이 CLI로 빠르게 기동됩니다.
4. **라이선스 제약 해소**: 사내 보안 정책이나 Docker Desktop 유료 구독 정책 때문에 Colima, OrbStack 같은 대안을 찾던 macOS 개발자에게 Apple이 직접 유지보수하는 무료 오픈소스 선택지가 됩니다.

### 반대로 Docker를 유지해야 하는 경우

모든 상황에서 `container`가 Docker를 대체하지는 않습니다.

- **`docker compose` 기반 복합 스택이 필수인 경우**: 5~10개 이상의 마이크로서비스와 브로커를 `docker-compose.yml` 한 방으로 띄우고 네트워크 의존성을 관리해야 한다면 여전히 Docker 생태계가 훨씬 편리합니다.
- **크로스 플랫폼 팀 표준이 필요한 경우**: Windows·Linux·macOS 팀원이 동일한 Docker Desktop 확장이나 로컬 Kubernetes 구성을 공유해야 한다면 Docker를 유지하는 편이 협업 비용이 적습니다.
- **하드웨어·OS 제약**: Intel Mac이나 macOS 26 미만 환경에서는 사용할 수 없습니다.

정리하면 **복잡한 멀티 컨테이너 오케스트레이션은 Docker에 두고 macOS에서 가볍게 단일 서비스·빌드·테스트 컨테이너를 띄우는 일상 작업에 `container`를 쓰는 방식**이 가장 현실적입니다.

---

## 3. 설치 및 초기 설정

### 3.1 시스템 요구 사양
- **하드웨어**: Apple Silicon Mac (M1 이상)
- **운영체제**: macOS 26 이상

### 3.2 설치하기
Homebrew로 바로 설치하거나, [apple/container GitHub Releases](https://github.com/apple/container/releases)에서 서명된 `.pkg` 설치 파일을 내려받아 설치합니다.

```bash
brew install container
```

### 3.3 시스템 서비스 시작과 초기 커널 설치
설치 직후 백그라운드 API 서비스를 시작합니다.

```bash
# container 런타임 서비스 시작
container system start

# 서비스 동작 상태 확인
container system status
```

최초로 `container system start`를 실행하면 기본 Linux 커널이 없다는 안내와 함께 Kata Containers 기반의 권장 커널을 다운로드할지 묻는 프롬프트가 나타납니다. `Y`를 입력해 기본 커널을 내려받으면 준비가 끝납니다.

정상 설치 여부는 일회성 Alpine 컨테이너 실행으로 바로 확인할 수 있습니다.

```bash
container run --rm alpine echo "hello from apple container"
```

---

## 4. 핵심 사용법 및 Docker CLI 비교

Docker CLI에 익숙하다면 명령어 구조가 거의 같아 빠르게 적응할 수 있습니다. 삭제 명령이 `rm`이 아니라 `delete`이고 목록 조회가 `list`(또는 `ps`)인 점만 주의하면 됩니다.

| 작업 | Apple `container` CLI | Docker CLI |
| :--- | :--- | :--- |
| **서비스 시작 / 중지** | `container system start` / `stop` | Docker Desktop 앱 실행 / 종료 |
| **컨테이너 실행** | `container run -d --name web -p 8080:80 nginx:alpine` | `docker run -d --name web -p 8080:80 nginx:alpine` |
| **일회성 실행 후 삭제** | `container run --rm alpine echo hello` | `docker run --rm alpine echo hello` |
| **컨테이너 목록 조회** | `container list --all` (또는 `container ps`) | `docker ps -a` |
| **로그 확인** | `container logs web` | `docker logs web` |
| **내부 명령 실행** | `container exec web ps aux` | `docker exec -it web ps aux` |
| **이미지 빌드** | `container build -t my-app:1.0.0 .` | `docker build -t my-app:1.0.0 .` |
| **컨테이너 중지 / 삭제** | `container stop web` / `container delete web` | `docker stop web` / `docker rm web` |

### 4.1 컨테이너 실행부터 정리까지 기본 흐름

```bash
# 1. 표준 OCI 이미지 다운로드
container image pull nginx:alpine

# 2. 독립 마이크로 VM에서 백그라운드 웹 서버 실행 (호스트 8080 -> 컨테이너 80)
container run -d \
  --name web-service \
  -p 8080:80 \
  nginx:alpine

# 3. 실행 중인 컨테이너 목록 및 로그 확인
container list
container logs web-service

# 4. 실행 중인 컨테이너 내부에서 프로세스 확인
container exec web-service ps aux

# 5. 컨테이너 중지 및 삭제 (할당된 마이크로 VM과 메모리 즉시 회수)
container stop web-service
container delete web-service
```

`container delete`를 실행하면 해당 컨테이너에 붙어 있던 마이크로 VM 인스턴스와 메모리가 즉시 해제됩니다.

### 4.2 로컬 `Dockerfile` 기반 OCI 이미지 빌드

```bash
# 현재 디렉터리의 Dockerfile로 OCI 규격 이미지 빌드
container build -t internal-api:1.0.0 .
```

기존 프로젝트의 `Dockerfile`을 수정 없이 그대로 사용할 수 있고 빌드된 결과물은 OCI 표준을 따르므로 AWS ECR이나 `ghcr.io` 같은 원격 레지스트리로 푸시해 운영 환경(Kubernetes 등)에 배포할 수 있습니다.

---

## 5. 사용 시 주의해야 할 점

1. **x86_64(`linux/amd64`) 이미지 실행 시 에뮬레이션 오버헤드**: Apple Silicon 환경에서 ARM64를 지원하지 않는 `linux/amd64` 전용 이미지를 실행하면 Rosetta 2 변환 비용이 발생합니다. 운영 서버가 x86_64 리눅스라면 배포용 이미지 빌드 시 멀티 아키텍처(`linux/arm64`, `linux/amd64`) 구성을 함께 검증해야 합니다.
2. **다수의 마이크로 VM 동시 실행 시 파일 디스크립터 한계**: 컨테이너마다 별도 VM을 띄우는 구조이므로 수십 개 이상의 컨테이너를 동시에 기동하면 macOS의 파일 디스크립터 한계에 닿을 수 있습니다. 필요 시 `launchctl limit maxfiles`로 상한을 확인하고 조정해야 합니다.
3. **작업 종료 후 런타임 정리**: 장시간 컨테이너를 사용하지 않을 때는 `container system stop`으로 백그라운드 API 서버까지 깔끔하게 내릴 수 있습니다.
