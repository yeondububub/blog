# youth-Case

[문제 링크](https://dreamhack.io/wargame/challenges/1402)

## 문제 분석

이 문제는 리버스 프록시로 동작하는 Nginx(`1.22.0`)와 백엔드 Node.js Express 애플리케이션으로 구성된 웹 서비스에서 접근 제어를 우회하여 플래그를 획득하는 구조입니다.

제공된 `docker-compose.yml`, `nginx.conf`, 그리고 Express 서버 코드(`app.js`)는 다음과 같습니다.

```yaml
services:
  nginx:
    image: nginx:1.22.0
    ports:
      - "8000:80"
    volumes:
      - ./deploy/nginx/nginx.conf:/etc/nginx/nginx.conf:ro
    depends_on:
      - app
  app:
    build:
      context: ./deploy/app
```

```nginx
events {
    worker_connections  1024;
}

http {
    server {
        listen 80;
        listen [::]:80;
        server_name  _;
        
        location = /shop {
            deny all;
        }

        location = /shop/ {
            deny all;
        }

        location / {
            proxy_pass http://app:3000/;
        }

    }

}
```

```javascript
const words = require("./ag")
const express = require("express")

const PORT = 3000
const app = express()
app.set('case sensitive routing', true)
app.use(express.urlencoded({ extended: true }))

function search(words, leg) {
    return words.find(word => word.name === leg.toUpperCase())
}

app.get("/",(req, res)=>{
    return res.send("hi guest")
})

app.post("/shop",(req, res)=>{
    const leg = req.body.leg.toLowerCase()

    if (leg == 'flag'){
        return res.status(403).send("Access Denied")
    }

    const obj = search(words,leg)

    if (obj){
        return res.send(JSON.stringify(obj))
    }

    return res.status(404).send("Nothing")
})

app.listen(PORT,()=>{
    console.log(`[+] Started on ${PORT}`)
})
```

전체 요청 흐름은 두 단계의 검증으로 나뉩니다.

1. **Nginx 경로 차단**: `nginx.conf`에서 정확히 일치(`=`)하는 `/shop` 및 `/shop/` 경로에 대해 `deny all;`로 접근을 차단하고, 나머지 경로는 `http://app:3000/`으로 프록시합니다.
2. **Express 라우팅 및 키워드 검증**: `app.js`는 `case sensitive routing` 옵션을 켜 두어 대소문자를 구분하며, `POST /shop` 핸들러에서 `req.body.leg`를 소문자(`toLowerCase()`)로 바꾼 뒤 `'flag'`와 같으면 `403 Access Denied`를 반환합니다. 검사를 통과하면 `search()` 함수 내부에서 다시 `leg.toUpperCase()`로 대문자 변환을 수행해 `words` 목록에서 `word.name`과 일치하는 항목을 반환합니다.

---

## 취약점 분석

### 1. Nginx와 Node.js 간의 경로 정규화 차이 (`\xa0` / `%A0`)

Express에서 `app.set('case sensitive routing', true)`가 활성화되어 있으므로 `/SHOP`처럼 대소문자를 바꾸는 방식으로는 `/shop` 라우트에 접근할 수 없습니다. 대신 앞단의 Nginx(`1.22.0`)와 뒷단의 Node.js HTTP 파서 간에 특수 공백 문자를 해석하는 차이를 이용할 수 있습니다.

* **Nginx 측 처리**: `location = /shop`과 `location = /shop/`은 요청 URI가 문자열과 정확히 일치할 때만 적용됩니다. 경로 뒤에 Non-Breaking Space 문자인 `\xa0`(URL 인코딩 `%a0`)을 붙여 `/shop\xa0` 형태로 요청하면 정확 일치 조건에 해당하지 않으므로 차단을 건너뛰고 `location /` 블록을 통해 백엔드로 전달됩니다.
* **Node.js / Express 측 처리**: 프록시로부터 전달된 요청 경로 끝의 공백 제어 문자가 백엔드 라우팅 과정에서 정규화되면서 `app.post("/shop")` 핸들러로 연결됩니다.

### 2. 유니코드 대소문자 변환 불일치 (`toLowerCase()` vs `toUpperCase()`)

`app.post("/shop")` 핸들러는 입력값을 검증할 때 `toLowerCase()`를 사용하고, 실제 데이터를 조회하는 `search()` 함수에서는 `toUpperCase()`를 호출합니다.

```javascript
const leg = req.body.leg.toLowerCase() // 1. 소문자 변환 후 'flag'와 비교

if (leg == 'flag'){
    return res.status(403).send("Access Denied")
}

const obj = search(words, leg)         // 2. words.find(word => word.name === leg.toUpperCase())
```

유니코드 표준의 SpecialCasing 규칙에서는 일부 합자(Ligature) 문자를 대문자로 변환할 때 두 개의 기본 영문자로 분해합니다. 대표적으로 소문자 합자 `ﬂ`(`U+FB02`)을 포함한 문자열 `ﬂag`(`\uFB02ag`)을 전달하면 다음과 같이 동작합니다.

```javascript
"ﬂag".toLowerCase() === "flag"  // false ("ﬂag" 그대로 유지됨)
"ﬂag".toUpperCase() === "FLAG"  // true  ("ﬂ"이 "FL"로 확장되어 "FLAG"가 됨)
```

따라서 `leg` 값에 `ﬂag`를 전달하면 `toLowerCase()` 단계에서는 `'flag'` 문자열과 일치하지 않아 `Access Denied` 검사를 통과하고, 이어지는 `search()` 함수의 `leg.toUpperCase()` 단계에서는 `"FLAG"`로 변환되어 플래그 객체를 조회할 수 있습니다.

---

## 익스플로잇


1. `POST` 요청의 대상 경로를 `/shop%a0`(또는 raw 바이트 `0xa0`을 포함한 `/shop\xa0`)로 지정하여 Nginx의 `location = /shop` 차단을 우회합니다.
2. 요청 본문(`application/x-www-form-urlencoded`)의 `leg` 파라미터에 유니코드 합자 `ﬂ`(`\uFB02`)이 포함된 `ﬂag`를 담아 전송합니다.
3. 응답 본문으로 반환된 JSON 객체에서 플래그를 확인합니다.

---

## 결론

이 문제는 리버스 프록시(Nginx)와 백엔드 애플리케이션(Express) 간의 URI 경로 해석 불일치와 유니코드 문자열 정규화 비대칭성을 결합해 인가 및 키워드 필터링을 우회하는 취약점을 다룹니다.

이와 같은 취약점을 방지하기 위한 대응 방안은 다음과 같습니다.

1. **프록시와 백엔드 간 경로 제어 일원화**: Nginx의 단순 `location = /path` 차단에 의존하지 않고, 백엔드 애플리케이션 내부 미들웨어에서 인증 및 접근 제어 로직을 직접 수행하거나 비표준 바이트가 포함된 URI를 프록시 단에서 정규 표현식으로 거부해야 합니다.
2. **비교 전 유니코드 정규화 및 단일 기준 적용**: 문자열 검증과 실제 비즈니스 조회에 서로 다른 대소문자 변환(`toLowerCase()` 후 `toUpperCase()`)을 섞어 쓰지 않아야 합니다. 입력값을 먼저 `normalize('NFKC')`로 정규화한 뒤 ASCII 범위 허용 문자만 통과시키고, 검증에 사용한 문자열 값을 그대로 조회 로직에 전달해야 합니다.
