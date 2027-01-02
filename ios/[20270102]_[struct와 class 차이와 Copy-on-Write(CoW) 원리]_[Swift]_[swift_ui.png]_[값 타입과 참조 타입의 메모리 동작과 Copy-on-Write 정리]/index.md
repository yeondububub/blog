# struct와 class 차이와 Copy-on-Write(CoW) 원리

## 1. struct와 class의 동작 원리

- `struct`는 **값 타입(Value Type)**입니다. 변수에 대입하거나 함수 인자로 넘길 때 값 자체가 복사되므로 서로 독립적인 인스턴스를 가집니다.
- `class`는 **참조 타입(Reference Type)**입니다. 인스턴스는 Heap에 저장되고 변수에는 참조 주소만 복사되므로, 여러 변수가 같은 인스턴스를 가리킵니다.
- `struct`는 기본적으로 Stack에 저장되며, ARC(Automatic Reference Counting) 오버헤드가 없습니다.
- `class`는 Heap에 할당되어 ARC로 참조 횟수를 관리하며, 상속과 `deinit`, 동일 인스턴스 비교(`===`)를 지원합니다.

| 구분 | `struct` | `class` |
| :--- | :--- | :--- |
| **타입** | 값 타입 (Value Type) | 참조 타입 (Reference Type) |
| **기본 메모리 영역** | Stack | Heap (참조 변수는 Stack) |
| **대입 시 동작** | 값 복사 | 메모리 주소 복사 |
| **메모리 관리** | 스코프 종료 시 해제 | ARC로 참조 횟수 관리 |
| **상속 / `deinit` / `===`** | 미지원 | 지원 |
| **메서드 내 프로퍼티 수정** | `mutating` 필요 | 별도 키워드 불필요 |

<div class="diagram-container">
<svg role="img" aria-labelledby="swift-mem-title swift-mem-desc" viewBox="0 0 960 280" xmlns="http://www.w3.org/2000/svg">
  <title id="swift-mem-title">Swift struct와 class의 Stack/Heap 메모리 구조 비교</title>
  <desc id="swift-mem-desc">struct는 대입 시 Stack에 값이 독립 복사되고, class는 Stack의 두 변수가 Heap의 동일 인스턴스를 가리키는 메모리 구조</desc>
  <defs>
    <marker id="arr-mem-muted" viewBox="0 0 10 7" refX="9" refY="3.5" markerWidth="7" markerHeight="5" orient="auto">
      <polygon points="0 0, 10 3.5, 0 7" fill="#4f5d75"/>
    </marker>
    <marker id="arr-mem-accent" viewBox="0 0 10 7" refX="9" refY="3.5" markerWidth="7" markerHeight="5" orient="auto">
      <polygon points="0 0, 10 3.5, 0 7" fill="#bf4520"/>
    </marker>
  </defs>

  <rect width="960" height="280" fill="#f5f5f5" rx="8"/>

  <!-- Left Zone: struct -->
  <rect x="24" y="24" width="444" height="232" rx="6" fill="#ececec" stroke="#bfc0c0" stroke-width="1" stroke-dasharray="5 3"/>
  <text x="44" y="48" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#4f5d75">1. struct (값 타입 - Stack 독립 복사)</text>

  <rect x="64" y="84" width="160" height="128" rx="4" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="144" y="112" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="10" font-weight="600" fill="#2d3142">Stack: a</text>
  <line x1="80" y1="126" x2="208" y2="126" stroke="#bfc0c0" stroke-width="1"/>
  <text x="144" y="156" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="11" fill="#4f5d75">count = 10</text>
  <text x="144" y="184" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="10" fill="#5a6580">원본 유지</text>

  <rect x="268" y="84" width="160" height="128" rx="4" fill="rgba(191,69,32,0.08)" stroke="#bf4520" stroke-width="1.5"/>
  <text x="348" y="112" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="10" font-weight="600" fill="#bf4520">Stack: b = a</text>
  <line x1="284" y1="126" x2="412" y2="126" stroke="#bf4520" stroke-width="1" stroke-opacity="0.4"/>
  <text x="348" y="156" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="11" fill="#bf4520">count = 20</text>
  <text x="348" y="184" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="10" fill="#2d3142">별도 메모리 변경</text>

  <!-- Right Zone: class -->
  <rect x="492" y="24" width="444" height="232" rx="6" fill="#ececec" stroke="#bfc0c0" stroke-width="1" stroke-dasharray="5 3"/>
  <text x="512" y="48" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#4f5d75">2. class (참조 타입 - Heap 인스턴스 공유)</text>

  <!-- Arrows -->
  <path d="M 672 112 L 732 112 Q 740 112 740 120 L 740 132 L 752 132" fill="none" stroke="#4f5d75" stroke-width="1.5" marker-end="url(#arr-mem-muted)"/>
  <path d="M 672 184 L 732 184 Q 740 184 740 176 L 740 164 L 752 164" fill="none" stroke="#bf4520" stroke-width="1.5" marker-end="url(#arr-mem-accent)"/>

  <rect x="528" y="84" width="144" height="56" rx="4" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="600" y="108" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="10" font-weight="600" fill="#2d3142">Stack: x</text>
  <text x="600" y="126" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">0x600001...</text>

  <rect x="528" y="156" width="144" height="56" rx="4" fill="#ffffff" stroke="#bf4520" stroke-width="1.5"/>
  <text x="600" y="180" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="10" font-weight="600" fill="#bf4520">Stack: y = x</text>
  <text x="600" y="198" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#bf4520">0x600001...</text>

  <rect x="752" y="96" width="152" height="104" rx="4" fill="#ffffff" stroke="#2d3142" stroke-width="1.5"/>
  <text x="828" y="122" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="10" font-weight="600" fill="#2d3142">Heap (0x600001...)</text>
  <line x1="768" y1="134" x2="888" y2="134" stroke="#bfc0c0" stroke-width="1"/>
  <text x="828" y="160" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="11" fill="#bf4520">count = 20</text>
  <text x="828" y="184" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="9" fill="#5a6580">RC = 2 (동시 참조)</text>
</svg>
</div>

## 2. 대입 후 수정 시 동작 차이

```swift
struct ValueCounter {
    var count: Int
}

class RefCounter {
    var count: Int
    init(count: Int) { self.count = count }
}

var a = ValueCounter(count: 10)
var b = a
b.count = 20 // <- a와 b는 별도 메모리이므로 a는 10 유지

let x = RefCounter(count: 10)
let y = x
y.count = 20 // <- 같은 Heap 인스턴스를 가리키므로 x.count도 20으로 변경

print("struct -> a: \(a.count), b: \(b.count)")
print("class  -> x: \(x.count), y: \(y.count)")
print("same instance -> \(x === y)") // <- class는 참조 주소 비교 연산자(===) 사용 가능
```

- `let`으로 선언한 `class` 변수(`y`)여도 내부 `var` 프로퍼티는 수정할 수 있습니다. `let`이 고정하는 대상은 Heap 인스턴스 내부 값이 아니라 **Stack에 저장된 참조 주소**이기 때문입니다.
- 반대로 `let`으로 선언한 `struct` 변수는 값 자체가 고정되므로 `var` 프로퍼티라도 변경할 수 없습니다.

## 3. Copy-on-Write(CoW) 원리

값 타입은 대입할 때마다 데이터를 복사하므로, 원소가 수만 개인 `Array`를 복사하면 매번 메모리 낭비가 생깁니다. Swift 표준 라이브러리의 컬렉션(`Array`, `Dictionary`, `Set`, `String`)은 이 문제를 **Copy-on-Write(CoW)**로 해결합니다.

- `Array`는 겉으로는 `struct`(값 타입)이지만, 실제 원소 버퍼는 내부적으로 Heap에 저장됩니다.
- 대입(`var copy = origin`) 직후에는 버퍼를 복사하지 않고 **같은 메모리 주소**를 공유합니다.
- 둘 중 하나에서 값을 수정(write)하는 순간에만 버퍼를 새로 복제해 독립된 메모리로 분리합니다.

```swift
func bufferAddress(_ array: [Int]) -> String {
    array.withUnsafeBufferPointer { pointer in
        guard let baseAddress = pointer.baseAddress else { return "nil" }
        return String(describing: baseAddress)
    }
}

var origin = [1, 2, 3]
var copy = origin

print("복사 직후 origin: \(bufferAddress(origin))") // <- 두 배열의 주소가 동일
print("복사 직후 copy  : \(bufferAddress(copy))")

copy.append(4) // <- 수정(write) 발생 시점에만 새 버퍼 할당 및 복사

print("수정 이후 origin: \(bufferAddress(origin))")
print("수정 이후 copy  : \(bufferAddress(copy))")   // <- origin과 다른 주소로 분리
```

- 주의할 점은 **모든 커스텀 `struct`에 CoW가 자동 적용되지는 않는다는 점**입니다.
- CoW는 `Array`, `Dictionary`, `Set`, `String` 등 Swift 표준 라이브러리가 내부 구현으로 제공하는 최적화입니다.

## 4. 응용: 커스텀 `struct`에 CoW 직접 구현하기

직접 만든 `struct`가 큰 데이터를 보관하면서 값 타입 의미론과 지연 복사를 모두 원한다면, 참조 래퍼 클래스와 `isKnownUniquelyReferenced` 함수를 조합해 CoW를 구현할 수 있습니다.

- `isKnownUniquelyReferenced(&storage)`는 해당 참조 객체를 현재 변수 하나만 참조하고 있는지 확인합니다.
- 참조 횟수가 2 이상(공유 중)일 때만 `storage`를 새로 복제해 씁니다.

```swift
final class Storage<T> {
    var value: T
    init(_ value: T) { self.value = value }
}

struct CoWBox<T> {
    private var storage: Storage<T>

    init(_ value: T) {
        self.storage = Storage(value)
    }

    var value: T {
        get { storage.value }
        set {
            // <- 다른 변수가 같은 Storage를 참조 중일 때만 복제
            if !isKnownUniquelyReferenced(&storage) {
                storage = Storage(newValue)
                return
            }
            storage.value = newValue
        }
    }

    var address: String {
        String(describing: Unmanaged.passUnretained(storage).toOpaque())
    }
}
```

## 5. 전체 코드

Xcode Playground 또는 macOS 터미널(`swift main.swift`)에서 바로 실행해 주소 변화를 확인할 수 있습니다.

```swift
import Foundation

struct ValueCounter {
    var count: Int
}

class RefCounter {
    var count: Int
    init(count: Int) { self.count = count }
}

func bufferAddress(_ array: [Int]) -> String {
    array.withUnsafeBufferPointer { pointer in
        guard let baseAddress = pointer.baseAddress else { return "nil" }
        return String(describing: baseAddress)
    }
}

final class Storage<T> {
    var value: T
    init(_ value: T) { self.value = value }
}

struct CoWBox<T> {
    private var storage: Storage<T>

    init(_ value: T) {
        self.storage = Storage(value)
    }

    var value: T {
        get { storage.value }
        set {
            if !isKnownUniquelyReferenced(&storage) {
                storage = Storage(newValue)
                return
            }
            storage.value = newValue
        }
    }

    var address: String {
        String(describing: Unmanaged.passUnretained(storage).toOpaque())
    }
}

// 1. struct vs class 대입 비교
var a = ValueCounter(count: 10)
var b = a
b.count = 20

let x = RefCounter(count: 10)
let y = x
y.count = 20

print("struct -> a: \(a.count), b: \(b.count)")
print("class  -> x: \(x.count), y: \(y.count)")
print("same instance -> \(x === y)")

// 2. Array Copy-on-Write 확인
var origin = [1, 2, 3]
var copy = origin
print("Array 복사 직후: \(bufferAddress(origin)) / \(bufferAddress(copy))")

copy.append(4)
print("Array 수정 이후: \(bufferAddress(origin)) / \(bufferAddress(copy))")

// 3. 커스텀 CoWBox 확인
var box1 = CoWBox("hello")
var box2 = box1
print("CoWBox 복사 직후: \(box1.address) / \(box2.address)")

box2.value = "world"
print("CoWBox 수정 이후: \(box1.address) / \(box2.address)")
print("CoWBox 값 확인  : box1=\(box1.value), box2=\(box2.value)")
```

실행 결과 (Apple Swift 6.4, `arm64-apple-macosx27.3.0`):

```text
struct -> a: 10, b: 20
class  -> x: 20, y: 20
same instance -> true
Array 복사 직후: 0x00000076ba86c6a0 / 0x00000076ba86c6a0
Array 수정 이후: 0x00000076ba86c6a0 / 0x00000076bdf1ce30
CoWBox 복사 직후: 0x00000076c1950040 / 0x00000076c1950040
CoWBox 수정 이후: 0x00000076c1950040 / 0x00000076c1950020
CoWBox 값 확인  : box1=hello, box2=world
```