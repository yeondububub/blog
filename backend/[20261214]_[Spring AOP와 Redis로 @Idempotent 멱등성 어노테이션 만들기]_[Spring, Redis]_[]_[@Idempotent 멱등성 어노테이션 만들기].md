# Spring AOP와 Redis로 @Idempotent 멱등성 어노테이션 만들기

앞선 글에서 `@DistributedLock`으로 동시 요청을 직렬화하는 방법을 다뤘습니다. 다만 분산 락만 걸어둔다고 모든 중복 요청 문제가 해결되지는 않습니다.

사용자가 결제 버튼을 두 번 눌렀을 때 첫 번째 요청이 빠르게 끝나 락을 반납한 뒤 두 번째 요청이 도착하면 두 번째 요청도 정상적으로 락을 얻고 결제를 한 번 더 실행해 버립니다. 네트워크 타임아웃으로 클라이언트가 같은 요청을 자동 재시도할 때도 마찬가지입니다.

분산 락은 동시에 실행되지 않게 막아줄 뿐 이미 처리된 요청을 다시 실행하지 않게 막아주지는 못합니다. 이를 해결하기 위해 HTTP 헤더의 `Idempotency-Key`와 Redis를 결합한 `@Idempotent` 어노테이션을 구현했습니다.

---

## 분산 락과 멱등성의 역할 분리

이 프로젝트에서는 두 장치를 계층별로 나누어 배치했습니다.

- **컨트롤러 진입 시점 (`@Idempotent`)**: 클라이언트가 보낸 `Idempotency-Key`를 확인해 이미 처리 중이거나 완료된 요청을 가장 먼저 걸러냅니다.
- **퍼사드 진입 시점 (`@DistributedLock`)**: 서로 다른 요청이 같은 주문(`orderId`)을 동시에 건드리지 못하도록 임계 영역을 직렬화합니다.

`@Idempotent`가 앞단에서 중복 재시도를 차단하므로 불필요한 락 경합이나 DB 트랜잭션 진입 자체를 줄일 수 있습니다. AOP 우선순위 역시 `IdempotencyAop`를 `Ordered.HIGHEST_PRECEDENCE`로, `DistributedLockAop`를 `Ordered.HIGHEST_PRECEDENCE + 1`로 두어 멱등성 검사가 항상 먼저 실행되게 맞췄습니다.

<div class="diagram-container">
<svg role="img" aria-labelledby="idempotent-flow-title idempotent-flow-desc" viewBox="0 0 960 220" xmlns="http://www.w3.org/2000/svg">
  <title id="idempotent-flow-title">IdempotencyAop와 DistributedLockAop 계층 실행 순서</title>
  <desc id="idempotent-flow-desc">HTTP 요청이 IdempotencyAop에서 Redis RBucket의 PROCESSING/DONE 상태를 먼저 검사한 뒤 DistributedLockAop를 거쳐 비즈니스 로직으로 진입하는 흐름</desc>
  <defs>
    <marker id="arr-idem-muted" viewBox="0 0 10 7" refX="9" refY="3.5" markerWidth="7" markerHeight="5" orient="auto">
      <polygon points="0 0, 10 3.5, 0 7" fill="#4f5d75"/>
    </marker>
    <marker id="arr-idem-accent" viewBox="0 0 10 7" refX="9" refY="3.5" markerWidth="7" markerHeight="5" orient="auto">
      <polygon points="0 0, 10 3.5, 0 7" fill="#bf4520"/>
    </marker>
  </defs>

  <rect width="960" height="220" fill="#f5f5f5" rx="8"/>

  <!-- Arrows -->
  <line x1="216" y1="112" x2="292" y2="112" stroke="#4f5d75" stroke-width="1.5" marker-end="url(#arr-idem-muted)"/>
  <line x1="540" y1="112" x2="616" y2="112" stroke="#bf4520" stroke-width="1.75" marker-end="url(#arr-idem-accent)"/>
  <rect x="546" y="84" width="64" height="20" rx="2" fill="#f5f5f5"/>
  <text x="578" y="98" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#bf4520">PASS</text>

  <!-- Nodes -->
  <rect x="40" y="68" width="176" height="88" rx="6" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="128" y="102" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">HTTP 요청 진입</text>
  <text x="128" y="124" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">Idempotency-Key 헤더</text>

  <rect x="292" y="56" width="248" height="112" rx="6" fill="rgba(191,69,32,0.08)" stroke="#bf4520" stroke-width="1.75"/>
  <text x="416" y="90" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#bf4520">IdempotencyAop (@Order 0)</text>
  <text x="416" y="114" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#bf4520">trySet("PROCESSING")</text>
  <text x="416" y="134" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#2d3142">성공 시 DONE 저장 / 예외 시 삭제</text>

  <rect x="616" y="68" width="304" height="88" rx="6" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="768" y="102" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">DistributedLockAop (@Order 1)</text>
  <text x="768" y="124" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">PaymentFacade -&gt; DB Transaction</text>
</svg>
</div>

---

## 1. `@Idempotent` 어노테이션 정의

어노테이션에는 멱등성 키를 읽어올 HTTP 헤더 이름과 Redis에 상태를 보관할 TTL 두 가지 속성만 담았습니다.

```kotlin
@Target(AnnotationTarget.FUNCTION)
@Retention(AnnotationRetention.RUNTIME)
annotation class Idempotent(
    val headerName: String = "Idempotency-Key",
    val ttlSeconds: Long = 86400L // 24시간
)
```

- `headerName`: 멱등성 키를 읽어올 HTTP 헤더 이름입니다. 업계에서 널리 쓰이는 `Idempotency-Key`를 기본값으로 두었습니다.
- `ttlSeconds`: Redis에 요청 상태를 유지할 유효 기간입니다. 기본값은 24시간(`86400L`)입니다.

---

## 2. AOP 구현 (`IdempotencyAop`)

컨트롤러 메서드에 `@Idempotent`가 붙어 있으면 요청 진입 시 Redis의 `RBucket`을 이용해 요청 상태를 `PROCESSING`과 `DONE`으로 관리합니다.

```kotlin
@Aspect
@Component
@Order(Ordered.HIGHEST_PRECEDENCE)
class IdempotencyAop(
    private val redissonClient: RedissonClient
) {
    @Around("@annotation(com.bank.system.common.Idempotent)")
    fun checkIdempotency(joinPoint: ProceedingJoinPoint): Any? {
        val signature = joinPoint.signature as MethodSignature
        val method = signature.method
        val idempotent = method.getAnnotation(Idempotent::class.java)
            ?: throw IllegalStateException("Idempotent annotation not found on method ${method.name}")

        val requestAttributes = RequestContextHolder.getRequestAttributes() as? ServletRequestAttributes
        val request = requestAttributes?.request ?: return joinPoint.proceed()

        val idempotencyKey = request.getHeader(idempotent.headerName)
        if (idempotencyKey.isNullOrBlank()) {
            throw IllegalArgumentException("${idempotent.headerName} 헤더가 누락되었습니다.")
        }

        val redisKey = "IDEMPOTENCY:${request.requestURI}:$idempotencyKey"
        val bucket = redissonClient.getBucket<String>(redisKey)

        val isFirstRequest = bucket.trySet("PROCESSING", idempotent.ttlSeconds, TimeUnit.SECONDS)
        if (!isFirstRequest) {
            val status = bucket.get()
            if (status == "PROCESSING") {
                throw IdempotencyException("요청이 이미 처리 중입니다. 잠시 후 다시 시도해주세요.")
            } else if (status == "DONE") {
                throw IdempotencyException("이미 성공적으로 처리 완료된 요청입니다.")
            } else {
                throw IdempotencyException("요청 처리 상태를 알 수 없습니다.")
            }
        }

        return try {
            val result = joinPoint.proceed()
            bucket.set("DONE", idempotent.ttlSeconds, TimeUnit.SECONDS)
            result
        } catch (ex: Exception) {
            bucket.delete()
            throw ex
        }
    }
}
```

### 2.1 `RequestContextHolder`로 HTTP 헤더 접근
`@Idempotent`는 컨트롤러 메서드에 붙지만 AOP 시그니처에 `HttpServletRequest`를 강제하고 싶지 않았습니다. `RequestContextHolder.getRequestAttributes()`로 현재 스레드에 바인딩된 `ServletRequestAttributes`를 꺼내 헤더를 읽도록 구현했습니다. 배치나 내부 호출처럼 웹 요청 컨텍스트가 아닌 곳에서 호출되면 `request`가 `null`이 되므로 검증 없이 그대로 메서드를 실행합니다.

### 2.2 URI를 포함한 Redis 키 구성
Redis 키는 `IDEMPOTENCY:${request.requestURI}:$idempotencyKey` 형태로 조립합니다. 클라이언트가 실수로 같은 `Idempotency-Key`를 결제 생성 API와 결제 취소 API에 재사용하더라도 URI가 다르면 서로 간섭하지 않도록 분리하기 위해서입니다.

### 2.3 `trySet`을 이용한 원자적 선점과 상태 머신
먼저 `get()`으로 확인한 뒤 `set()`으로 값을 넣으면 동시에 들어온 두 요청이 둘 다 키가 없다고 판단하고 통과하는 경쟁 상태(Race Condition)가 생깁니다. Redisson `RBucket`의 `trySet`(Redis의 `SET NX EX`)을 사용하면 키가 없을 때만 원자적으로 `"PROCESSING"` 상태를 선점할 수 있습니다. 선점에 실패한 중복 요청은 현재 상태를 조회해 `PROCESSING`인지 `DONE`인지 구분해서 예외를 던집니다.

### 2.4 예외 발생 시 키 삭제 (`bucket.delete()`)
비즈니스 로직 실행 중 예외가 발생했을 때 `"PROCESSING"` 상태가 TTL 동안 그대로 남아 있으면 클라이언트는 일시적인 오류를 복구한 뒤에도 같은 키로 재시도할 수 없게 됩니다. `catch` 블록에서 `bucket.delete()`로 키를 지워 실패한 요청은 동일 키로 다시 시도할 수 있게 열어두었습니다.

---

## 3. 컨트롤러에 적용하기 (`PaymentController`)

실제 결제 API에서는 조회(`GET`)를 제외한 상태 변경 엔드포인트(`POST`)에만 `@Idempotent`를 붙였습니다.

```kotlin
@RestController
@RequestMapping("/api/v1/payments")
class PaymentController(
    private val paymentFacade: PaymentFacade
) {
    @Idempotent
    @PostMapping
    fun createPayment(
        @Valid @RequestBody request: PaymentRequest,
        @LoginUser loginUser: AuthenticatedUser
    ): ResponseEntity<PaymentResponse> {
        ...
    }

    @Idempotent
    @PostMapping("/confirm")
    fun confirmPayment(
        @Valid @RequestBody request: PaymentConfirmRequest,
        @LoginUser loginUser: AuthenticatedUser
    ): ResponseEntity<PaymentResponse> {
        ...
    }

    @GetMapping("/{paymentKey}")
    fun getPaymentByKey(...): ResponseEntity<PaymentResponse> {
        ...
    }

    @Idempotent
    @PostMapping("/{orderId}/approve")
    fun approvePayment(...): ResponseEntity<PaymentResponse> {
        ...
    }

    @Idempotent
    @PostMapping("/{orderId}/cancel")
    fun cancelPayment(...): ResponseEntity<PaymentResponse> {
        ...
    }
}
```

컨트롤러 메서드에 어노테이션 한 줄만 추가하면 헤더 검증부터 중복 차단까지 동일한 정책이 적용됩니다.

---

## 4. 테스트 작성하기 (`IdempotencyAopTest`)

`IdempotencyAop`는 `RequestContextHolder`에서 HTTP 요청 정보를 꺼내므로 테스트에서는 `MockHttpServletRequest`를 만들어 `RequestContextHolder.setRequestAttributes(...)`에 넣어주는 방식으로 검증합니다.

```kotlin
@SpringBootTest
class IdempotencyAopTest @Autowired constructor(
    private val testIdempotencyService: TestIdempotencyService,
    private val redissonClient: RedissonClient
) {
    @BeforeEach
    fun setUp() {
        val request = MockHttpServletRequest()
        request.requestURI = "/api/test"
        request.addHeader("Idempotency-Key", "test-idempotency-key-1")
        RequestContextHolder.setRequestAttributes(ServletRequestAttributes(request))
    }

    @Test
    @DisplayName("멱등성 키가 없는 최초 요청은 정상적으로 실행되고 Redis 상태가 DONE으로 변경된다.")
    fun successOnFirstRequest() {
        val redisKey = "IDEMPOTENCY:/api/test:test-idempotency-key-1"
        redissonClient.getBucket<String>(redisKey).delete()

        val result = testIdempotencyService.executeIdempotent("DATA")

        assertThat(result).isEqualTo("SUCCESS:DATA")
        val status = redissonClient.getBucket<String>(redisKey).get()
        assertThat(status).isEqualTo("DONE")
    }

    @Test
    @DisplayName("이미 처리 중이거나 처리 완료된 멱등성 키로 요청하면 예외가 발생한다.")
    fun failOnDuplicateRequest() {
        val redisKey = "IDEMPOTENCY:/api/test:test-idempotency-key-1"
        redissonClient.getBucket<String>(redisKey).delete()

        testIdempotencyService.executeIdempotent("DATA1")

        assertThatThrownBy {
            testIdempotencyService.executeIdempotent("DATA2")
        }.isInstanceOf(IdempotencyException::class.java)
         .hasMessageContaining("이미 성공적으로 처리 완료된 요청입니다.")
    }

    @Test
    @DisplayName("멱등성 헤더가 없으면 예외가 발생한다.")
    fun failOnMissingHeader() {
        val request = MockHttpServletRequest()
        request.requestURI = "/api/test"
        RequestContextHolder.setRequestAttributes(ServletRequestAttributes(request))

        assertThatThrownBy {
            testIdempotencyService.executeIdempotent("DATA")
        }.isInstanceOf(IllegalArgumentException::class.java)
         .hasMessageContaining("Idempotency-Key 헤더가 누락되었습니다.")
    }
}

@Component
class TestIdempotencyService {
    @Idempotent
    fun executeIdempotent(data: String): String {
        return "SUCCESS:$data"
    }
}
```

---

## 5. 트레이드오프와 확장 포인트

현재 구현은 중복 요청이 들어왔을 때 `IdempotencyException`(409 Conflict)을 반환해 재실행을 차단하는 방식입니다. 서비스 요건에 따라 세 가지 확장 지점을 함께 고려할 수 있습니다.

- **응답 본문 재전송(Response Replay) 필요 여부**: 클라이언트가 첫 번째 응답을 네트워크 끊김으로 못 받았을 때 예외 대신 첫 번째 요청의 HTTP 응답 본문을 그대로 돌려주길 원한다면 `DONE` 상태를 저장할 때 직렬화된 응답 JSON을 함께 캐싱하도록 확장할 수 있습니다.
- **요청 페이로드 불일치 검증**: 현재는 `URI + Idempotency-Key`만으로 중복을 판별합니다. 클라이언트가 같은 키에 다른 금액이나 다른 본문을 담아 보내는 실수까지 막으려면 요청 바디의 해시값을 함께 저장해 비교하는 방식을 추가할 수 있습니다.
- **Redis 장애 시 정책**: 모든 변경성 API 앞단에 Redis가 놓이므로 Redis가 중단되었을 때 요청을 모두 실패시킬지(Fail-Close) 통과시킬지(Fail-Open) 서비스 성격에 맞춰 정책을 정해두어야 합니다. 금융 및 결제 API에서는 중복 실행 방지가 중요하므로 Fail-Close가 기본입니다. 이를 위해 Redis 고가용성(Sentinel/Cluster) 구성이 뒷받침되어야 합니다.
