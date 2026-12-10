# WEB_2021A_Medium

[문제 링크](https://dreamhack.io/wargame/challenges/115)

## 문제 분석

`admin` 계정의 이메일 인증(`auth = True`)을 완료한 뒤 `/flag`에 접근해 플래그를 획득하는 문제입니다.


```python
from flask import (
    Flask,
    request,
    render_template,
    make_response,
    redirect,
    url_for,
    session,
    g,
)
from flask_sqlalchemy import SQLAlchemy
import hashlib, redis, random, os, json
from utils import send_mail, FLAG, SECRET

app = Flask(__name__)
app.secret_key = os.urandom(32)

REDIS_HOST = "127.0.0.1"
conn = redis.Redis(host=REDIS_HOST, charset="utf-8", decode_responses=True)

app.config["SQLALCHEMY_DATABASE_URI"] = "sqlite:///db.db"
db = SQLAlchemy(app)

class User(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    userid = db.Column(db.String(80), unique=True)
    password = db.Column(db.String(80))
    email = db.Column(db.String(80))
    auth = db.Column(db.Boolean())

    def __init__(self, userid, password, email):
        self.userid = userid
        self.password = password
        self.email = email
        self.auth = False

    def to_json(self):
        return {
            "userid": self.userid.lower(),
            "password": self.password.lower(),
            "email": self.email.lower(),
            "auth": self.auth,
        }

db.create_all()

# usr = User(userid='admin', password=hashlib.md5(util.SECRET).hexdigest(), email=f'admin@ctfprob.dreamhack.io')
# db.session.add(usr)
# db.session.commit()


class Auth:
    def __init__(self, email):
        self.email = email
        self.emailauth_key = f"auth:{self.email}"
        self.getcount_key = f"auth_count:{self.email}"

    def set(self):
        setcount = conn.get(self.email)
        if setcount:
            setcount = int(setcount) + 1
        else:
            setcount = 1
        if setcount < 5:
            self.random_key = f"{random.randint(111111, 999999):04d}"
            conn.set(self.emailauth_key, self.random_key)
            conn.set(self.getcount_key, "0")
            conn.set(self.email, setcount)
            return True
        else:
            return False

    def get(self):
        getcount = conn.get(self.getcount_key)
        if getcount:
            getcount = int(getcount) + 1
        else:
            getcount = 1
        if getcount < 5:
            conn.set(self.getcount_key, getcount)
            return conn.get(self.emailauth_key)
        else:
            return None


def is_login():
    return session.get("info")


def get_userid():
    return session.get("info")["userid"]


def get_useremail():
    return session.get("info")["email"]


def alert(msg, loc=None):
    if loc:
        return f'<script>alert("{msg}");location.href="{loc}";</script>'
    else:
        return f'<script>alert("{msg}");history.back(1);</script>'


def verify_uid(userid):
    for banword in ["@", " "]:
        if banword in userid:
            return False
    return True


@app.route("/", methods=["GET", "POST"])
def index():
    if is_login():
        info = json.dumps(session["info"], indent=4)
    else:
        info = "No Info"
    return render_template("index.html", info=info)


@app.route("/flag")
def flag():
    if not is_login():
        return alert("No Signin!")
    myusr = User.query.filter_by(userid=get_userid()).first()
    if myusr.userid == "admin" and myusr.auth:
        return render_template("flag.html", flag=FLAG)
    return alert("No Flag")


@app.route("/signup", methods=["GET", "POST"])
def signup():
    if is_login():
        return alert("Already Signin!", "/")
    if request.method == "GET":
        return render_template("signup.html")
    elif request.method == "POST":
        userid = request.form.get("userid", "")
        userpw = request.form.get("userpw", "")
        if not verify_uid(userid):
            return alert("Check userid")
        try:
            usr = User(
                userid=userid,
                password=hashlib.md5(userpw.encode()).hexdigest(),
                email=f"{userid}@ctfprob.dreamhack.io",
            )
            db.session.add(usr)
            db.session.commit()
        except:
            return alert("Already Signup")
        session["info"] = usr.to_json()
        return alert("Signup!", "/")


@app.route("/signin", methods=["GET", "POST"])
def signin():
    if is_login():
        return alert("Already Signin!", "/")
    if request.method == "GET":
        return render_template("signin.html")
    elif request.method == "POST":
        userid = request.form.get("userid", "")
        userpw = request.form.get("userpw", "")
        usr = User.query.filter_by(
            userid=userid, password=hashlib.md5(userpw.encode()).hexdigest()
        ).first()
        if not hasattr(usr, "userid"):
            return alert("Check userid or userpw")
        session["info"] = usr.to_json()
        return alert("Signin!", "/")


@app.route("/signout", methods=["GET", "POST"])
def signout():
    if not is_login():
        return alert("No Signin!", "/")
    del session["info"]
    return alert("Signout!", "/")


@app.route("/email_verify", methods=["GET", "POST"])
def email_verify():
    if not is_login():
        return alert("No Signin!", "/")
    email = get_useremail()
    if request.method == "GET":
        return render_template("email_verify.html", email=email)
    elif request.method == "POST":
        auth = Auth(email)
        if not auth.set():
            return alert("Too many Auth")
        if send_mail(email, auth.random_key):
            return alert(f"Send Email To {email}", "/email_verify_chk")
        else:
            return alert("Send Email Err")


@app.route("/email_verify_chk", methods=["GET", "POST"])
def email_verify_chk():
    if not is_login():
        return alert("No Signin!", "/")
    email = get_useremail()
    if request.method == "GET":
        return render_template("email_verify_chk.html", email=email)
    elif request.method == "POST":
        auth = Auth(email)
        authcode = auth.get()
        if not authcode:
            return alert("Too many Auth or No Code Generated")
        else:
            code = request.form.get("code", "")
            if code == authcode:
                usr = User.query.filter_by(userid=get_userid()).first()
                usr.auth = True
                db.session.commit()
                session["info"] = usr.to_json()
                return alert("AUTH!")
            else:
                return alert("Check Code")


app.run(host="0.0.0.0", port=5000, threaded=True)
```

## 취약점 분석

### 로그인과 세션

`/signup` 요청이 성공하면 사용자 정보는 `to_json()`을 거쳐 세션에 저장됩니다.

```python
def to_json(self):
    return {
        "userid": self.userid.lower(),
        "password": self.password.lower(),
        "email": self.email.lower(),
        "auth": self.auth,
    }
```

SQLite의 `userid` 컬럼(`unique=True`)은 대소문자를 구분하므로 기존 `admin` 계정이 존재해도 `ADMIN`으로 회원가입할 수 있습니다. 가입 직후 `to_json()`이 모든 필드를 소문자로 변환하기 때문에 세션(`session["info"]`)에는 `userid`가 `admin`, `email`이 `admin@ctfprob.dreamhack.io`로 저장됩니다. 이후 `/email_verify_chk`와 `/flag`에서 `User.query.filter_by(userid=get_userid()).first()`를 호출하면 세션의 소문자 `admin`을 기준으로 조회하므로 실제 관리자 계정의 레코드를 참조하게 됩니다.

### 이메일 인증과 Redis

이메일 인증에서 Redis에 키를 저장하는 `Auth` 클래스와 `/email_verify` 라우트는 다음과 같습니다.

```python
class Auth:
    def __init__(self, email):
        self.email = email
        self.emailauth_key = f"auth:{self.email}"
        self.getcount_key = f"auth_count:{self.email}"

    def set(self):
        setcount = conn.get(self.email)
        if setcount:
            setcount = int(setcount) + 1
        else:
            setcount = 1
        if setcount < 5:
            self.random_key = f"{random.randint(111111, 999999):04d}"
            conn.set(self.emailauth_key, self.random_key)
            conn.set(self.getcount_key, "0")
            conn.set(self.email, setcount)
            return True
        else:
            return False

    def get(self):
        getcount = conn.get(self.getcount_key)
        if getcount:
            getcount = int(getcount) + 1
        else:
            getcount = 1
        if getcount < 5:
            conn.set(self.getcount_key, getcount)
            return conn.get(self.emailauth_key)
        else:
            return None

@app.route("/email_verify", methods=["GET", "POST"])
def email_verify():
    if not is_login():
        return alert("No Signin!", "/")
    email = get_useremail()
    if request.method == "GET":
        return render_template("email_verify.html", email=email)
    elif request.method == "POST":
        auth = Auth(email)
        if not auth.set():
            return alert("Too many Auth")
        if send_mail(email, auth.random_key):
            return alert(f"Send Email To {email}", "/email_verify_chk")
        else:
            return alert("Send Email Err")
```

모든 사용자의 이메일은 `{userid}@ctfprob.dreamhack.io` 형식으로 생성되며 Redis에는 세 종류의 키가 저장됩니다.

- `{email}`: 해당 이메일의 인증 요청 횟수
- `auth:{email}`: 발급된 이메일 인증번호
- `auth_count:{email}`: 인증번호 입력 시도 횟수

`verify_uid()`는 `@`와 공백만 차단할 뿐 콜론(`:`)을 막지 않습니다. 아이디를 `auth:admin`으로 가입하면 이메일이 `auth:admin@ctfprob.dreamhack.io`로 등록됩니다. 이 계정으로 `/email_verify`를 한 번 요청하면 `conn.set(self.email, setcount)`가 실행되면서 Redis 키 `auth:admin@ctfprob.dreamhack.io`에 값 `1`이 기록됩니다. 이 키 이름은 `admin` 계정의 인증번호 키(`auth:admin@ctfprob.dreamhack.io`)와 완전히 동일하므로 `admin` 계정의 인증번호를 `1`로 덮어쓸 수 있습니다.

## 익스플로잇 과정

1. `auth:admin` 아이디로 회원가입합니다.
2. `auth:admin` 계정으로 `/email_verify`에 이메일 인증을 1회 요청해 Redis의 `auth:admin@ctfprob.dreamhack.io` 값을 `1`로 설정합니다.
3. 로그아웃한 뒤 `ADMIN` 아이디로 회원가입해 `session["info"]["userid"]`가 `admin`인 세션을 획득합니다.
4. `/email_verify`를 다시 요청하지 않고 곧바로 `/email_verify_chk`에 접속해 인증번호 `1`을 제출합니다.
5. `admin` 계정의 `auth` 값이 `True`로 갱신된 뒤 `/flag`에 접속해 플래그를 획득합니다.