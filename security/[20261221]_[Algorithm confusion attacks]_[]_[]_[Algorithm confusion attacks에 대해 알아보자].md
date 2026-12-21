# Algorithm confusion attacks

## 개요

**Algorithm confusion(알고리즘 혼동, Key confusion)** 취약점은 서버가 JWT(JSON Web Token)의 서명을 검증할 때, 본래 의도한 비대칭키 알고리즘(`RS256`, `ES256`, `EdDSA` 등) 대신 대칭키 알고리즘(`HS256` 등)으로 검증하도록 유도할 수 있는 구현 결함입니다.

정상적인 비대칭 서명 구조에서는 서버만 보유한 개인키(Private Key)로 토큰에 서명하고, 외부에 공개되어도 무방한 공개키(Public Key)로 서명을 검증합니다. 그러나 검증 로직이 토큰 헤더의 `alg` 값을 제한 없이 신뢰하면, 외부 입력이 `alg`를 `HS256`으로 변경했을 때 서버가 **공개키를 HMAC 비밀키로 오인**해 검증을 통과시키는 문제가 발생합니다. 그 결과 개인키 없이도 임의의 클레임이 담긴 유효한 JWT를 생성할 수 있게 됩니다.

본 문서에서는 PortSwigger Web Security Academy의 [Algorithm confusion attacks](https://portswigger.net/web-security/jwt/algorithm-confusion) 내용을 바탕으로 취약점의 기술적 배경, 발생 원인, 검증 분기 흐름, 그리고 실제 Dreamhack 워게임 사례인 [[MemoVault]]와 연결한 시큐어 코딩 대응 방안을 정리합니다.

---

## 기술적 배경

### 1. JWT 구조와 `alg` 헤더의 역할

JWT는 마침표(`.`)로 구분된 세 영역(`Header.Payload.Signature`)으로 구성됩니다. 이 중 `Header`는 Base64URL로 인코딩된 JSON 객체이며, 서명 생성과 검증에 어떤 암호 알고리즘을 사용하는지 나타내는 `alg` 필드를 포함합니다.

```json
{
  "alg": "RS256",
  "typ": "JWT"
}
```

문제는 `Header` 역시 클라이언트가 전달하는 비신뢰 입력(Untrusted Input)이라는 점입니다. 서명 검증이 끝나기 전에는 `Header` 내부의 `alg` 값을 신뢰할 수 없지만, 일부 검증 로직은 어떤 알고리즘으로 검증할지 결정할 때 이 `alg` 값을 그대로 참조합니다.

### 2. 대칭키 알고리즘과 비대칭키 알고리즘의 차이

JWT 서명 알고리즘은 크게 대칭키 방식과 비대칭키 방식으로 나뉩니다.

| 구분 | 대표 알고리즘 | 서명 시 사용하는 키 | 검증 시 사용하는 키 | 검증 키 공개 여부 |
| :--- | :--- | :--- | :--- | :--- |
| **대칭키 (HMAC)** | `HS256`, `HS384`, `HS512` | 비밀키 (Secret) | 동일한 비밀키 (Secret) | 외부 노출 금지 |
| **비대칭키 (RSA / ECDSA / EdDSA)** | `RS256`, `ES256`, `EdDSA` | 개인키 (Private Key) | 공개키 (Public Key) | 외부 공개 가능 (JWKS 등) |

대칭키 방식은 서명과 검증에 같은 비밀키를 사용하므로 키가 외부에 유출되면 누구나 유효한 서명을 만들 수 있습니다. 반면 비대칭키 방식은 공개키가 외부에 배포되더라도 개인키가 없는 한 서명을 생성할 수 없다는 전제 위에서 동작합니다.

### 3. 단일 검증 인터페이스의 설계 배경

대부분의 JWT 라이브러리는 개발 편의를 위해 대칭·비대칭 알고리즘을 하나의 `verify(token, key)` 함수로 통합해 제공합니다. 호출자가 전달하는 `key` 매개변수는 알고리즘에 따라 의미가 달라집니다.

* `RS256`이나 `EdDSA`로 검증할 때 `key`는 **공개키**로 해석됩니다.
* `HS256`으로 검증할 때 동일한 `key`는 **HMAC 비밀키(바이트열)**로 해석됩니다.

이처럼 단일 인터페이스가 키의 용도를 `alg` 값에 따라 동적으로 해석할 때, 알고리즘 제한이 빠지면 알고리즘 혼동 취약점이 발생합니다.

---

## 취약점 발생 원인

Algorithm confusion 취약점은 다음 세 가지 조건이 맞물릴 때 성립합니다.

### 1. 검증 시 허용 알고리즘 화이트리스트 누락

서버가 JWT를 검증하면서 허용할 알고리즘을 고정하지 않고, 토큰 헤더의 `alg`를 그대로 사용하거나 라이브러리의 기본 알고리즘 전체를 허용하는 경우입니다.

```javascript
// [취약한 패턴] 토큰 헤더의 alg를 신뢰하고 단일 publicKey로 검증 분기
function verify(token, secretOrPublicKey) {
  const algorithm = token.getAlgHeader();

  if (algorithm === "RS256") {
    // 비대칭 검증: publicKey를 RSA 공개키로 사용
    return verifyRsa(token, secretOrPublicKey);
  } else if (algorithm === "HS256") {
    // 대칭 검증: 동일한 인자를 HMAC-SHA256 비밀키로 사용
    return verifyHmac(token, secretOrPublicKey);
  }
}
```

서버 개발자는 `secretOrPublicKey` 자리에 RSA 공개키를 넘겼으므로 `RS256`만 실행될 것이라 가정하지만, 함수 내부에 허용 알고리즘 제한이 없으면 외부 요청의 `alg: "HS256"`에 의해 대칭 검증 분기가 실행됩니다.

### 2. 공개키를 HMAC 비밀키로 수락하는 키 타입 검증 부재

최신 JWT 라이브러리들은 PEM(`-----BEGIN PUBLIC KEY-----`)이나 OpenSSH 형식의 문자열이 `HS256` 키로 전달되면 예외를 발생시키는 보호 로직을 내장하고 있습니다. 그러나 구버전 라이브러리나 특정 키 포맷에 대한 필터링이 누락된 버전에서는 공개키 바이트열이 그대로 HMAC 키로 수락됩니다.

대표적으로 Python의 `PyJWT` 2.3 이하 버전(`CVE-2022-29217`)에서는 `HMACAlgorithm.prepare_key()`의 공개키 차단 목록에 `ssh-ed25519` 접두사가 빠져 있어, OpenSSH 형식의 Ed25519 공개키가 HMAC 비밀키로 통과하는 문제가 존재했습니다.

### 3. 서버의 공개키 확보 가능성

비대칭 검증용 공개키는 애초에 비밀로 유지해야 하는 값이 아니므로 여러 경로로 외부에 노출될 수 있습니다.

* **표준 엔드포인트 노출**: `/jwks.json`, `/.well-known/jwks.json` 등 JWK Set 엔드포인트를 통해 공개키 파라미터(`n`, `e` 등)가 공개되는 경우입니다.
* **정적 파일 또는 설정 노출**: 공개키 파일(`.pem`, `.pub`)이 웹 서버의 정적 디렉터리에 배치되어 직접 다운로드할 수 있는 경우입니다.
* **기존 JWT로부터 RSA 공개키 수학적 역산**: 공개키 엔드포인트가 외부에 노출되어 있지 않더라도, 동일한 RSA 개인키로 서명된 유효한 JWT 2개 이상을 확보할 수 있다면 공개 지수($e$, 통상 `65537`)와 서명값의 합동 관계에 최대공약수(GCD) 연산을 적용해 모듈러스($n$) 후보를 계산하고 공개키를 복원할 수 있습니다.

또한 HMAC-SHA256은 입력 키의 바이트열이 단 1바이트만 달라도 전혀 다른 해시값을 생성합니다. 따라서 공개키를 확보했더라도 서버가 실제로 `verify()`에 넘기는 **정확한 바이트 형식**(PEM 헤더·푸터 유무, X.509/PKCS#1 포맷, 줄바꿈 문자 `\n` 포함 여부, OpenSSH 한 줄 형식 등)이 일치해야 서명 검증을 통과합니다.

---

## 취약점 동작 흐름 및 코드 추적

### 1. 정상 검증과 알고리즘 혼동 검증의 분기 비교

서버가 공개키(`publicKey`)를 검증 함수에 전달했을 때, 정상 `RS256` 요청과 `alg`를 `HS256`으로 변경한 요청이 어떻게 서로 다른 경로로 처리되는지 흐름도로 정리하면 다음과 같습니다.

<div class="diagram-container">
<svg role="img" aria-labelledby="alg-confusion-flow-title alg-confusion-flow-desc" viewBox="0 0 960 328" xmlns="http://www.w3.org/2000/svg">
  <title id="alg-confusion-flow-title">JWT Algorithm Confusion 검증 분기 흐름</title>
  <desc id="alg-confusion-flow-desc">정상 RS256 요청은 공개키로 RSA 서명을 검증하지만, alg를 HS256으로 변경한 요청은 알고리즘 화이트리스트 누락으로 인해 동일한 공개키를 HMAC 비밀키로 해석해 검증을 통과하는 흐름</desc>
  <defs>
    <marker id="arr-ac-muted" viewBox="0 0 10 7" refX="9" refY="3.5" markerWidth="7" markerHeight="5" orient="auto">
      <polygon points="0 0, 10 3.5, 0 7" fill="#4f5d75"/>
    </marker>
    <marker id="arr-ac-accent" viewBox="0 0 10 7" refX="9" refY="3.5" markerWidth="7" markerHeight="5" orient="auto">
      <polygon points="0 0, 10 3.5, 0 7" fill="#bf4520"/>
    </marker>
  </defs>

  <rect width="960" height="328" fill="#f5f5f5" rx="8"/>

  <!-- Zone 1: Normal RS256 Flow -->
  <rect x="24" y="20" width="912" height="132" rx="6" fill="#ececec" stroke="#bfc0c0" stroke-width="1" stroke-dasharray="5 3"/>
  <text x="44" y="44" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#4f5d75">1. 정상 검증 흐름 (alg: RS256)</text>

  <!-- Zone 2: Algorithm Confusion Flow -->
  <rect x="24" y="172" width="912" height="136" rx="6" fill="#ececec" stroke="#bfc0c0" stroke-width="1" stroke-dasharray="5 3"/>
  <text x="44" y="196" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#bf4520">2. 알고리즘 혼동 흐름 (alg: HS256 전환 + 알고리즘 제한 누락)</text>

  <!-- Arrows (drawn before boxes) -->
  <line x1="240" y1="96" x2="300" y2="96" stroke="#4f5d75" stroke-width="1.5" marker-end="url(#arr-ac-muted)"/>
  <line x1="516" y1="96" x2="576" y2="96" stroke="#4f5d75" stroke-width="1.5" marker-end="url(#arr-ac-muted)"/>
  <line x1="772" y1="96" x2="812" y2="96" stroke="#4f5d75" stroke-width="1.5" marker-end="url(#arr-ac-muted)"/>

  <line x1="240" y1="248" x2="300" y2="248" stroke="#bf4520" stroke-width="1.75" marker-end="url(#arr-ac-accent)"/>
  <line x1="516" y1="248" x2="576" y2="248" stroke="#bf4520" stroke-width="1.75" marker-end="url(#arr-ac-accent)"/>
  <line x1="772" y1="248" x2="812" y2="248" stroke="#bf4520" stroke-width="1.75" marker-end="url(#arr-ac-accent)"/>

  <!-- Top Nodes -->
  <rect x="44" y="64" width="196" height="64" rx="6" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="142" y="90" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">정상 JWT 수신</text>
  <text x="142" y="110" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">alg: RS256 (개인키 서명)</text>

  <rect x="300" y="64" width="216" height="64" rx="6" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="408" y="90" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">verify(token, publicKey)</text>
  <text x="408" y="110" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">헤더 alg=RS256 분기 선택</text>

  <rect x="576" y="64" width="196" height="64" rx="6" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="674" y="90" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">RSA 공개키 서명 검증</text>
  <text x="674" y="110" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">개인키 없으면 위조 불가</text>

  <rect x="812" y="64" width="104" height="64" rx="6" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="864" y="90" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">정상 인증</text>
  <text x="864" y="110" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">유효 토큰만 허용</text>

  <!-- Bottom Nodes -->
  <rect x="44" y="216" width="196" height="64" rx="6" fill="#ffffff" stroke="#bf4520" stroke-width="1.25"/>
  <text x="142" y="242" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">변조 JWT 수신</text>
  <text x="142" y="262" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#bf4520">alg: HS256 (공개키로 HMAC)</text>

  <rect x="300" y="216" width="216" height="64" rx="6" fill="rgba(191,69,32,0.08)" stroke="#bf4520" stroke-width="1.75"/>
  <text x="408" y="242" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#bf4520">verify(token, publicKey)</text>
  <text x="408" y="262" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#bf4520">헤더 alg=HS256 그대로 수락</text>

  <rect x="576" y="216" width="196" height="64" rx="6" fill="rgba(191,69,32,0.08)" stroke="#bf4520" stroke-width="1.75"/>
  <text x="674" y="242" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#bf4520">공개키를 HMAC 키로 사용</text>
  <text x="674" y="262" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#bf4520">HMAC-SHA256(publicKey, data)</text>

  <rect x="812" y="216" width="104" height="64" rx="6" fill="#ffffff" stroke="#bf4520" stroke-width="1.25"/>
  <text x="864" y="242" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#bf4520">검증 통과</text>
  <text x="864" y="262" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#bf4520">임의 클레임 신뢰</text>
</svg>
</div>

### 2. 단계별 검증 흐름 정리

일반적인 Algorithm confusion 검증 과정은 다음 4단계로 요약됩니다.

1. **공개키 확보 및 형식 정렬**: 서버가 사용하는 공개키를 JWK 엔드포인트나 공개 경로에서 확인하고, 서버 검증 코드가 읽어들이는 바이트 형식(PEM, OpenSSH 등)과 동일하게 맞춥니다.
2. **토큰 헤더 및 페이로드 구성**: Header의 `alg`를 비대칭 알고리즘(`RS256`, `EdDSA`)에서 대칭 알고리즘(`HS256`)으로 바꾸고, Payload의 권한·식별 클레임(`sub`, `role`, `uid` 등)을 수정합니다.
3. **공개키 기반 HMAC 서명 생성**: `Base64URL(Header) + "." + Base64URL(Payload)` 문자열에 대해 확보한 공개키 바이트열을 비밀키로 사용하여 `HMAC-SHA256` 서명을 계산합니다.
4. **서버 검증 통과**: 서버의 `verify()` 함수가 `alg: "HS256"`을 허용하면 동일한 공개키 바이트열로 `HMAC-SHA256`을 계산해 서명이 일치한다고 판정하고, 변조된 클레임을 정상 인증 정보로 처리합니다.

### 3. 실제 사례 연계: Dreamhack `MemoVault` (`EdDSA` → `HS256`, `CVE-2022-29217`)

앞서 정리한 이론이 실제 코드에서 어떻게 결합되는지는 Dreamhack 워게임 풀이 문서인 [[MemoVault]]에서 구체적으로 확인할 수 있습니다.

[[MemoVault]]

[[MemoVault]] 서버는 본래 `EdDSA`(Ed25519) 비대칭 서명을 사용하도록 설계되었지만, 다음 두 가지 요인이 겹치면서 Algorithm confusion이 성립했습니다.

| 구분 | `MemoVault` 내부 구현 | Algorithm Confusion 성립 이유 |
| :--- | :--- | :--- |
| **공개키 노출** | `static/ed25519_public.pub`에 OpenSSH 형식으로 저장 | Flask 정적 디렉터리에서 인증 없이 `ssh-ed25519 AAAA...` 원문 바이트열을 그대로 조회 가능 |
| **알고리즘 제한 누락** | `jwt.decode(token, key=pubkey, algorithms=jwt.algorithms.get_default_algorithms())` | 함수명은 `_verify_and_decode_eddsa()`이나 `HS256`을 포함한 전체 기본 알고리즘을 허용 |
| **라이브러리 키 검사 우회** | `PyJWT==2.3` (`CVE-2022-29217`) | `HMACAlgorithm.prepare_key()`가 `ssh-ed25519` 접두사를 공개키로 차단하지 않아 HMAC 키로 수락 |

이 세 조건이 맞물리면서 [[MemoVault]]에서는 `alg`를 `HS256`으로 바꾸고 `static/ed25519_public.pub`의 바이트열로 `HMAC-SHA256` 서명을 계산하는 것만으로 서명 검증을 통과할 수 있었으며, 신뢰된 `uid` 클레임이 `/profile`의 f-string SQL 쿼리에 들어가면서 2차 취약점(SQL Injection)까지 이어졌습니다.

---

## 취약점 패치 및 완화 방안

Algorithm confusion은 암호 알고리즘 자체의 약점이 아니라 **검증 API 호출 방식과 키 관리 정책의 결함**에서 비롯되므로, 아래의 시큐어 코딩 원칙으로 근본적으로 차단할 수 있습니다.

### 1. 허용 알고리즘 화이트리스트 명시적 고정

JWT 검증 함수 호출 시 `get_default_algorithms()`나 빈 허용 목록 대신, 서버가 서명에 사용하는 단일 알고리즘만 배열로 고정해야 합니다.

```python
# [취약한 코드] 대칭·비대칭 알고리즘 전체를 허용
claims = jwt.decode(
    token,
    key=pubkey,
    algorithms=jwt.algorithms.get_default_algorithms(),
)

# [패치된 코드] 비대칭 알고리즘만 명시적으로 허용
claims = jwt.decode(
    token,
    key=pubkey,
    algorithms=["EdDSA"],  # RSA 환경이라면 ["RS256"]
)
```

Node.js(`jsonwebtoken`) 환경에서도 동일하게 `algorithms` 옵션을 명시합니다.

```javascript
// verify 옵션에 허용 알고리즘 화이트리스트를 고정
const payload = jwt.verify(token, publicKey, {
  algorithms: ["RS256"],
});
```

### 2. 키 타입과 알고리즘의 엄격한 분리

문자열이나 원시 바이트열을 그대로 `verify()`에 넘기기보다, 암호 라이브러리의 타입화된 키 객체(예: `cryptography`의 `Ed25519PublicKey`, `RSAPublicKey` 또는 JWK의 `kty`·`alg`·`use` 속성이 바인딩된 객체)를 사용하면 대칭키 분기에서 공개키가 오용되는 상황을 타입 수준에서 방지할 수 있습니다.

### 3. JWT 라이브러리 최신 버전 유지

구버전 JWT 라이브러리는 특정 공개키 형식(`ssh-ed25519`, PKCS#1 등)에 대한 키 혼동 방어가 빠져 있을 수 있습니다.

* **PyJWT**: `CVE-2022-29217` 패치가 반영된 `2.4.0` 이상으로 업그레이드합니다.
* **jsonwebtoken (Node.js)**: 비대칭 키 객체와 HMAC 알고리즘의 혼용을 차단하는 `9.0.0` 이상을 유지합니다.

### 4. 토큰 헤더 기반 동적 검증 금지

검증 이전의 JWT Header(`alg`, `kid`, `jku` 등)는 신뢰할 수 없는 외부 입력입니다. 헤더의 `alg` 값에 따라 검증 알고리즘을 분기하거나 키를 선택하는 로직을 두지 않고, 서버 설정에 정의된 고정 정책으로만 서명을 검증해야 합니다.

---

## 결론

Algorithm confusion 취약점은 비대칭키의 공개키와 대칭키의 비밀키가 가진 보안 전제가 정반대임에도, 검증 로직이 토큰 헤더의 `alg` 값을 제한 없이 수용하면서 발생합니다. 공개키가 표준 엔드포인트나 정적 경로에 노출된 환경은 물론, RSA 서명 2개 이상으로 공개키를 복원할 수 있는 환경에서도 동일한 위험이 성립합니다.

실제 [[MemoVault]] 사례에서 확인했듯 JWT 서명 검증이 무력화되면 서버가 토큰 내부 클레임을 신뢰하는 모든 후속 로직(권한 검사, DB 조회 등)이 함께 노출됩니다. 따라서 JWT 검증 구간에서는 허용 알고리즘을 단일 화이트리스트로 고정하고, 키 타입 검증이 반영된 최신 라이브러리를 유지하며, 헤더 값을 신뢰 경계 밖의 입력으로 다루는 원칙을 지켜야 합니다.
