# web-HTTP-CLI

[문제 링크](https://dreamhack.io/wargame/challenges/76)

## 문제 분석

이 문제는 TCP 소켓(`8000`번 포트)으로 사용자로부터 URL 문자열을 입력받아 호스트와 포트를 검증한 뒤, Python의 `urllib.request.urlopen()`으로 해당 주소를 요청해 응답을 반환하는 서비스입니다.

제공된 서버 소스코드는 다음과 같습니다.

```python
#!/usr/bin/python3
import urllib.request
import socket

try:
    FLAG = open('./flag.txt', 'r').read()
except:
    FLAG = '[**FLAG**]'

def get_host_port(url):
    return url.split('://')[1].split('/')[0].lower().split(':')


with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
    s.bind(('', 8000))
    s.listen()

    while True:
        try:
            cs, ca = s.accept()
            cs.sendall('[Input Example]\n'.encode())
            cs.sendall('> https://dreamhack.io:443/\n'.encode())
        except:
            continue
        while True:
            cs.sendall('> '.encode())
            url = cs.recv(1024).decode().strip()
            print(url)
            if len(url) == 0:
                break
            try:
                (host, port) = get_host_port(url)
                if 'localhost' == host:
                    cs.sendall('cant use localhost\n'.encode())
                    continue
                if 'dreamhack.io' != host:
                    if '.' in host:
                        cs.sendall('cant use .\n'.encode())
                        continue
                cs.sendall('result: '.encode() + urllib.request.urlopen(url).read())
            except:
                cs.sendall('error\n'.encode())
        cs.close()
```

서버는 입력된 `url`을 `get_host_port(url)`로 분해하여 `(host, port)` 튜플로 언패킹합니다. 이후 `host`가 `'localhost'`인지 검사하고, `'dreamhack.io'`가 아닌 경우 호스트 문자열에 마침표(`.`)가 포함되면 요청을 거부합니다. 모든 검증을 통과하면 `urllib.request.urlopen(url).read()`의 결과를 클라이언트에게 출력합니다.

---

## 취약점 분석

### 1. `urllib.request.urlopen()`의 `file://` 스킴 허용

`urllib.request.urlopen()`은 `http://`와 `https://`뿐만 아니라 로컬 파일 시스템에 접근하는 `file://` 스킴도 기본으로 처리합니다. 코드상 허용된 스킴 목록(Allowlist)을 검사하는 로직이 없으므로, 호스트 검증만 통과하면 `file://` URL을 이용해 서버 내부 파일을 읽어올 수 있습니다.

### 2. `get_host_port(url)` 파싱 규칙과 빈 호스트(`:0`) 우회

`get_host_port(url)` 함수는 입력 문자열을 다음과 같이 세 단계로 분할합니다.

```python
def get_host_port(url):
    return url.split('://')[1].split('/')[0].lower().split(':')
```

예시 입력 `https://dreamhack.io:443/`을 기준으로 보면 다음과 같이 동작합니다.

1. `split('://')[1]`: 스킴 뒤쪽 문자열(`dreamhack.io:443/`)을 추출합니다.
2. `split('/')[0]`: 첫 번째 `/` 앞부분인 호스트 및 포트 구간(`dreamhack.io:443`)을 추출합니다.
3. `lower().split(':')`: 소문자로 변환한 뒤 `:` 기준으로 분할하여 `['dreamhack.io', '443']` 리스트를 반환합니다.

반환된 리스트를 `(host, port) = get_host_port(url)`로 언패킹하므로, 예외(`error`)가 발생하지 않으려면 호스트 및 포트 구간에 콜론(`:`)이 정확히 1개 포함되어 2개 요소로 나뉘어야 합니다. 또한 다음 조건을 만족해야 합니다.

* `host`가 `'localhost'`가 아니어야 합니다.
* `host`가 `'dreamhack.io'`가 아닐 경우 `host`에 `'.'`이 포함되지 않아야 합니다.

일반적인 `file:///app/flag.txt` 형식은 `split('/')[0]` 결과가 빈 문자열(`''`)이 되어 `:` 기준 분할 시 요소가 1개만 남으므로 언패킹 에러가 발생합니다. 반면 호스트를 비우고 포트만 `:0`으로 채운 `file://:0/...` 형식을 사용하면 다음과 같이 모든 조건을 통과합니다.

```python
# ':0'.split(':') -> ['', '0']
host = ''
port = '0'
```

* 리스트 길이가 2이므로 `(host, port)` 언패킹을 통과합니다.
* `host`가 `''`이므로 `'localhost'`와 일치하지 않으며, `'.'`도 포함되지 않습니다.
* `urllib.request.urlopen()`의 `FileHandler`는 `file://` 스킴에서 호스트가 비어 있거나 `'localhost'`일 때 로컬 호스트의 파일 요청으로 처리하므로, 결과적으로 서버 자신의 파일 시스템을 읽게 됩니다.

### 3. `/proc/self/cwd`를 이용한 절대 경로 지정

소스코드 상단에서는 `open('./flag.txt', 'r')`처럼 상대 경로로 `flag.txt`를 열지만, `file://` URL에는 절대 경로를 전달해야 합니다.

Linux의 `/proc/self/cwd`는 현재 실행 중인 프로세스의 작업 디렉터리(Current Working Directory)를 가리키는 심볼릭 링크입니다. 따라서 서버 프로세스가 어느 디렉터리에서 실행 중이든 `/proc/self/cwd/flag.txt` 경로를 지정하면 현재 작업 디렉터리의 `flag.txt` 파일을 정확히 참조할 수 있습니다.

---

## 익스플로잇

### 페이로드 구성 및 실행

호스트 검증 우회(`:0`)와 프로세스 작업 디렉터리 심볼릭 링크(`/proc/self/cwd`)를 조합한 최종 페이로드는 다음과 같습니다.

```text
file://:0/proc/self/cwd/flag.txt
```

문제 서버의 TCP `8000`번 포트에 `nc` 등으로 접속한 뒤 위 URL을 입력합니다.

```bash
nc host3.dreamhack.games 포트번호
# [Input Example]
# > https://dreamhack.io:443/
# > file://:0/proc/self/cwd/flag.txt
```

서버가 `urllib.request.urlopen('file://:0/proc/self/cwd/flag.txt').read()`를 실행하면 `result: ` 접두어와 함께 `flag.txt`의 내용이 출력됩니다.

---

## 결론

이 문제는 `urllib.request.urlopen()`에 대한 URL 스킴 제한 누락과 단순 문자열 분할(`split`) 기반의 호스트 검증이 결합될 때 발생하는 로컬 파일 읽기(Arbitrary File Read) 취약점을 다룹니다.

이와 같은 취약점을 방지하기 위한 대응 방안은 다음과 같습니다.

1. **URL 스킴 화이트리스트 검증**: `urllib.parse.urlparse()`로 URL을 파싱한 뒤 `scheme`이 `'http'` 또는 `'https'`인 경우만 허용하고, `file://`, `ftp://` 등의 스킴은 명시적으로 차단해야 합니다.
2. **파싱된 호스트 기반 DNS/IP 검증**: 문자열 분할 대신 표준 URL 파서로 추출한 `hostname`이 비어 있는지 확인하고, 실제 DNS 조회 결과 IP가 루프백(`127.0.0.0/8`, `::1`)이나 사설 IP 대역에 속하는지 검증하여 SSRF 및 로컬 파일 접근을 차단해야 합니다.

