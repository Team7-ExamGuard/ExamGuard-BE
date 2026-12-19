# k6 부하 테스트

`exam.js`는 시험 한 회를 실제처럼 치르는 시나리오다. 실행할 때마다 관리자 계정으로 새 시험(제목 `[k6] …`)을 만들어 공개하고, 학생 N명(student1~N)이 아래 순서로 응시한다.

1. `JOIN_SEC` 안에 흩어져 로그인하고 시험 코드로 입장한다.
2. 대기 화면에서 30초마다 시험 정보를 다시 받는다.
3. 시작 시각에 문항을 받는다.
4. 답을 바꿀 때마다 저장한다.
5. 종료 시각에 자동 제출한다.

관리자 1명은 시험 중 응시 현황을 5초마다 조회한다. 답안 저장·재시도·제출 규칙은 FE(`useExamAnswers.js`, `ExamTakePage.jsx`)와 같다.

- **저장:** 객관식은 바로, 단답형은 입력 2초 뒤에 저장한다. 답을 바꿀 때마다 version을 1씩 올린다.
- **재시도:** 연결 실패나 5xx가 나면 1·2·4·8·16·30초 간격으로 다시 보낸다. 실패 횟수는 다음 요청의 `saveFailCount`로 넘긴다. 그 사이에 새로 답을 바꾸면 기다리지 않고 바로 저장한다.
- **409 STALE_VERSION:** 저장된 답안을 다시 받아 서버 version 다음 번호로 다시 저장한다.
- **제출:** 마지막 답안과 version을 보낸다. 제출이 끝나면 서버에 남은 답안이 학생이 마지막으로 낸 답안과 같은지 대조한다.

## 실행

맥북에서 실행한다. 처음 한 번만 `brew install k6`.

```bash
# 클러스터 (기본 주소 http://192.168.1.200), 10명·5분 시험
k6 run -e STUDENTS=10 k6/exam.js

# 기준선: 10 → 50 → 100 → 300명을 차례로, 결과는 k6/results/<날짜-시각>/
k6/run-stages.sh

# 로컬 BE로 빠르게 확인 (3명·1분)
k6 run -e BASE_URL=http://localhost:8080 -e STUDENTS=3 -e EXAM_MIN=1 -e JOIN_SEC=5 k6/exam.js
```

한 번 실행하는 데 걸리는 시간은 대략 `JOIN_SEC + 20초 + EXAM_MIN분 + 40초`다. 기본값이면 약 7분.

## 설정

`-e 이름=값`이나 환경 변수로 바꾼다.

| 이름 | 기본값 | 뜻 |
| --- | --- | --- |
| `BASE_URL` | `http://192.168.1.200` | Gateway 주소 |
| `STUDENTS` | 10 | 응시 학생 수 (1~300) |
| `EXAM_MIN` | 5 | 시험 시간(분). 장애 실험은 10~15로 늘려 중간에 장애를 낸다 |
| `JOIN_SEC` | 60 | 학생들이 이 시간 안에 흩어져 로그인·입장 |
| `QUESTIONS` | 20 | 문항 수 (홀수 번 객관식, 짝수 번 단답형) |
| `THINK_SEC` | 10 | 학생이 답을 바꾸는 평균 간격(초) |
| `ADMIN_PASSWORD` | 1234 | 시연 전에 admin 비밀번호를 바꿨다면 넘긴다 |
| `TIMEOUT` | 30s | 요청 하나를 기다리는 최대 시간 |

- **저장 요청 수:** 초당 약 `STUDENTS / THINK_SEC`건이다 (300명·10초 → 초당 30건).
- **HPA 확장을 보려면:** `THINK_SEC`를 낮추거나(예: 2), `JOIN_SEC`를 줄여 로그인을 몰리게 한다. 로그인은 BCrypt라 CPU를 많이 쓴다.

## 결과 읽기

| 지표 | 뜻 |
| --- | --- |
| `save_ok` | 답안 저장 성공률. 성공 = 2xx + 409 STALE_VERSION (Grafana 답안 저장 성공률과 같은 기준). 학생 쪽에서 센 값이라 서버까지 못 간 요청(연결 실패)도 실패로 들어간다 |
| `save_recovery` | 저장이 실패하기 시작해서 다시 성공하기까지 걸린 시간. 장애 실험에서 학생이 겪은 복구 시간 |
| `save_stale` | STALE_VERSION 응답 수 (재시도한 요청이 이미 반영돼 있던 경우 등) |
| `submit_ok` | 제출 성공률. 로그인·입장을 끝내 못 한 학생도 실패로 센다 |
| `answers_match` | 제출 후 서버 답안이 학생이 마지막으로 낸 답안과 같은 비율 (답안 정합성). 시험 중간의 유실은 다음 저장·제출이 덮어써서 여기에 안 보이므로 장애 실험은 아래 [답안 유실 검사](#답안-유실-검사-장애-실험)를 함께 한다 |
| `acked_version` | 유실 검사용 기록 (저장 성공 응답을 받은 version). 요약에 나오는 값은 의미 없음 |
| `start_delay` | 시작 시각부터 문항을 받기까지 걸린 시간. 화면 1초 틱과 서버 시각 보정 오차(Date 헤더가 초 단위)로 1~2초는 기본으로 생긴다 |
| `http_req_duration{name:…}` | API별 응답 시간: `login`, `join`, `exam`, `questions`, `answers_get`, `answers_save`, `submit`, `admin_status` |
| `http_req_failed` | 예상하지 못한 응답 비율 (대기 중 403, STALE·이미 제출 409는 정상 흐름이라 빼고 센다) |

마지막 로그 `응시 현황(서버)`는 관리자 현황 API로 본 제출·저장 실패 학생 수다.

**통과 기준:** 아래 중 하나라도 못 넘으면 ✗가 표시되고 종료 코드가 99가 된다.

- 저장 성공률 99% 초과
- 제출 성공률·답안 정합성 100%
- 저장 P95 1초 미만 (알림 규칙과 같은 기준)
- 로그인·문항 조회·제출 P95 2초 미만

## 답안 유실 검사 (장애 실험)

저장 성공(200) 응답을 받은 답안이 DB에 모두 남아 있는지 저장 한 건씩 대조한다. DB에 트리거를 걸어 저장될 때마다 (시험, 학생, version)을 같은 트랜잭션으로 기록하고, k6가 성공 응답을 받은 version 중 그 기록에 없는 것을 유실로 센다.

`loss.sh`는 맥북에서 CP 노드에 SSH로 접속해 지금 Primary에 SQL을 실행한다. CP 노드는 기본이 cp2이고, cp2가 있는 장비를 끄는 실험이면 `CP=ubuntu@192.168.1.11`처럼 바꾼다.

```bash
# 1. 시험 전: 저장 기록 켜기 (실험하는 날 한 번)
k6/loss.sh on

# 2. 부하: CSV로 기록한다. 파일 이름은 회차마다 다르게
K6_CSV_TIME_FORMAT=unix_milli k6 run -e STUDENTS=300 -e EXAM_MIN=15 -e JOIN_SEC=180 \
  -e PASSWORD=<학생 비밀번호> -e ADMIN_PASSWORD=<admin 비밀번호> \
  --out csv=k6/results/fault-1.csv k6/exam.js

# 3. 시험 후: 유실 건수와 저장 재개까지 걸린 시간 (--cut은 맥북 시계로 잰 전원 차단 시각)
k6/loss.sh check k6/results/fault-1.csv --cut 14:03:10.5

# 4. 실험이 모두 끝나면: 트리거와 기록 삭제
k6/loss.sh off
```

- **답안 유실:** 성공 응답을 받았는데 DB에 없는 저장 수. 1건이라도 있으면 학생과 version을 보여주고 종료 코드 1
- **저장 실패:** `save_ok`의 실패 건수와 같다. 학생 화면에서는 재시도로 이어지므로 유실과 다르다
- **저장 재개:** 차단 뒤 저장 성공이 가장 오래 끊겼다가 다시 나온 첫 성공 응답까지의 시간

## 배포·롤백 시간 측정

`rollout-watch.py`는 ArgoCD Application과 BE Deployment 상태를 약 1초마다 조회해, 바뀔 때마다 시각과 함께 화면과 CSV에 남긴다(조회만 한다). push한 시각과 비교하면 ArgoCD 감지와 복구까지 걸린 시간을 알 수 있다.

```bash
# push하기 전에 다른 터미널에서 켠다 (끝나면 Ctrl+C). 파일 이름은 회차마다 다르게
k6/rollout-watch.py k6/results/rollback-2.watch.csv
```

- **롤백 실험:** 시험이 없을 때 한다. GitOps 저장소 `charts/examguard/values.yaml`의 BE 이미지 태그를 없는 값으로 바꿔 push하고, 새 Pod가 이미지를 받지 못하는 것을 확인한 뒤 `git revert`를 push한다
- **측정 중에는 ArgoCD의 SYNC·REFRESH를 누르지 않는다.** 감지가 빨라져 실제보다 짧게 나온다
- **접속:** 맥북 `~/.ssh/config`의 `laptop1`을 거쳐 cp2에 접속한다. 다른 경로는 `CP_SSH="ssh desktop ssh ubuntu@192.168.1.11"`처럼 지정한다

## 테스트 시험 지우기

실행할 때마다 `[k6]` 시험이 관리자 시험 목록에 남는다. 시연 전에 CP 노드에서 지운다 (Primary Pod를 찾아 psql 실행).

```bash
kubectl -n examguard exec -i \
  "$(kubectl -n examguard get pod -l cnpg.io/cluster=examguard-db,cnpg.io/instanceRole=primary -o name)" \
  -- psql -d examguard <<'SQL'
BEGIN;
DELETE FROM attempts  WHERE exam_id IN (SELECT id FROM exams WHERE title LIKE '[k6]%');
DELETE FROM questions WHERE exam_id IN (SELECT id FROM exams WHERE title LIKE '[k6]%');
DELETE FROM exams WHERE title LIKE '[k6]%';
COMMIT;
SQL
```

로컬은 `docker compose exec -T postgres psql -U examguard -d examguard`에 같은 SQL을 넣는다.
