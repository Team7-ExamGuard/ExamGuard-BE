// ExamGuard 시험 한 회를 실제처럼 치르는 부하 시나리오
//
//   setup   관리자 로그인 → 시험 생성(문항 QUESTIONS개) → 공개(시험 코드 발급)
//   학생    JOIN_SEC 안에 흩어져 로그인 → 코드 입장 → 대기(30초마다 시험 정보) → 시작 시각에 문항 조회
//           → 답을 바꿀 때마다 저장 → 종료 시각에 자동 제출 → 서버에 남은 답안과 대조
//   관리자  시험 중 응시 현황 5초 폴링
//
// 저장·재시도·제출은 FE(useExamAnswers.js, ExamWaitPage.jsx, ExamTakePage.jsx)와 같은 규칙을 따른다.
// 실행 방법과 결과 읽는 법은 k6/README.md

import http from 'k6/http';
import { sleep } from 'k6';
import exec from 'k6/execution';
import { Counter, Rate, Trend } from 'k6/metrics';

// ---------- 설정 (k6 run -e 이름=값, 또는 환경 변수) ----------
const BASE_URL = (__ENV.BASE_URL || 'http://192.168.1.200').replace(/\/$/, '');
const STUDENTS = intEnv('STUDENTS', 10); // 응시 학생 수 = VU 수 (student1 ~ studentN, 최대 300)
const EXAM_MIN = numEnv('EXAM_MIN', 5); // 시험 시간(분)
const JOIN_SEC = intEnv('JOIN_SEC', 60); // 학생들이 이 시간 안에 흩어져 로그인·입장
const QUESTIONS = intEnv('QUESTIONS', 20); // 문항 수 (홀수 번 객관식, 짝수 번 단답형)
const THINK_SEC = numEnv('THINK_SEC', 10); // 답을 바꾸는 평균 간격(초). 작을수록 저장 요청이 많다
const PASSWORD = __ENV.PASSWORD || '1234'; // 학생 비밀번호 (시드: 전부 1234)
const ADMIN_ID = __ENV.ADMIN_ID || 'admin';
const ADMIN_PASSWORD = __ENV.ADMIN_PASSWORD || '1234';
const TIMEOUT = __ENV.TIMEOUT || '30s'; // 요청 하나를 기다리는 최대 시간

if (STUDENTS < 1 || STUDENTS > 300) throw new Error('STUDENTS는 1~300 (시드 계정 student1~student300)');

// FE와 같은 시간 규칙
const SAVE_DELAY_MS = 2000; // 단답형: 마지막 입력 후 2초 뒤 저장 (객관식은 바로)
const RESYNC_MS = 30000; // 대기 화면: 30초마다 시험 정보 다시 받기
const NOT_STARTED_RETRY_MS = 1500; // 시작 시각인데 아직 403이면 1.5초 뒤 다시
const SUBMIT_GRACE_MS = 30000; // 서버는 종료 후 30초까지 제출을 받음
const STOP_BEFORE_END_MS = 5000; // 종료 5초 전부터는 답을 바꾸지 않음 (시계 오차로 종료 뒤 저장되면 EXAM_CLOSED라서)
const LEAD_SEC = JOIN_SEC + 20; // 시험 공개 ~ 시작. 마지막 학생도 입장해서 대기 화면을 볼 여유
const retryDelay = (failCount) => Math.min(1000 * 2 ** (failCount - 1), 30000); // 1, 2, 4, 8, 16, 30, 30...초

// ---------- 지표 ----------
// 성공 = 2xx + 409 STALE_VERSION (더 최신 답안이 이미 저장돼 이전 요청을 막은 것). Grafana 답안 저장 성공률과 같은 기준
const saveOk = new Rate('save_ok');
const saveStale = new Counter('save_stale'); // STALE_VERSION 응답 수 (재시도한 요청이 이미 반영돼 있던 경우 등)
const saveRecovery = new Trend('save_recovery', true); // 저장 실패가 시작돼서 다시 성공하기까지 걸린 시간
const submitOk = new Rate('submit_ok'); // 제출 성공 (200, 또는 이미 제출됨)
const answersMatch = new Rate('answers_match'); // 제출 후 서버 답안 = 학생이 마지막으로 낸 답안
const startDelay = new Trend('start_delay', true); // 시작 시각 → 문항을 받기까지
// 저장 성공(200) 응답을 받은 version. 학생·시험 태그와 함께 CSV(--out csv)에 남아 loss.sh가 DB 기록과 대조한다 (요약에 나오는 평균은 의미 없음)
const ackedVersion = new Trend('acked_version');

const totalSec = LEAD_SEC + EXAM_MIN * 60 + SUBMIT_GRACE_MS / 1000 + 120;

export const options = {
  setupTimeout: '60s',
  scenarios: {
    students: {
      executor: 'per-vu-iterations',
      exec: 'student',
      vus: STUDENTS,
      iterations: 1,
      maxDuration: `${Math.ceil(totalSec)}s`,
    },
    admin: {
      executor: 'per-vu-iterations',
      exec: 'admin',
      vus: 1,
      iterations: 1,
      maxDuration: `${Math.ceil(totalSec)}s`,
    },
  },
  thresholds: {
    save_ok: ['rate>0.99'],
    submit_ok: ['rate==1'],
    answers_match: ['rate==1'],
    'http_req_duration{name:answers_save}': ['p(95)<1000'], // 알림 규칙 API P95 1초와 같은 기준
    'http_req_duration{name:submit}': ['p(95)<2000'],
    'http_req_duration{name:login}': ['p(95)<2000'],
    'http_req_duration{name:questions}': ['p(95)<2000'],
  },
  summaryTrendStats: ['avg', 'med', 'p(95)', 'p(99)', 'max'],
};

// ---------- setup: 관리자가 시험을 만들고 공개 ----------
export function setup() {
  const login = api('POST', '/api/auth/login', { loginId: ADMIN_ID, password: ADMIN_PASSWORD }, null, 'login');
  if (login.status !== 200) fail(`관리자 로그인 실패 (${login.status} ${login.code}) — ADMIN_PASSWORD 확인`);
  const token = login.result.accessToken;

  // 서버 시각 보정: 응답 Date 헤더 기준 (FE 대기 화면과 같은 방식, 초 단위라 0.5초를 더해 평균을 맞춤)
  const offsetMs = Date.parse(login.res.headers.Date) + 500 - Date.now();
  const startAtMs = Math.ceil((Date.now() + offsetMs + LEAD_SEC * 1000) / 1000) * 1000;
  const endAtMs = startAtMs + EXAM_MIN * 60 * 1000;

  const title = `[k6] 부하 테스트 · ${STUDENTS}명 · ${kst(startAtMs).slice(5, 16).replace('T', ' ')}`;
  const created = api('POST', '/api/admin/exams', {
    title,
    startAt: kst(startAtMs),
    endAt: kst(endAtMs),
    questions: makeQuestions(),
  }, token, 'admin_create');
  if (created.status !== 200 && created.status !== 201) fail(`시험 생성 실패 (${created.status} ${created.code})`);
  const examId = created.result.id;

  const published = api('POST', `/api/admin/exams/${examId}/publish`, null, token, 'admin_publish');
  if (published.status !== 200) fail(`시험 공개 실패 (${published.status} ${published.code} ${published.message})`);
  const code = published.result.code;

  console.log(`시험 "${title}" (id ${examId}, 코드 ${code}) · 시작 ${kst(startAtMs).slice(11, 19)} · `
    + `종료 ${kst(endAtMs).slice(11, 19)} · 학생 ${STUDENTS}명 · 서버 시각 차 ${offsetMs}ms`);
  return { examId, code, startAtMs, endAtMs, offsetMs, adminToken: token };
}

// ---------- 학생 한 명 ----------
export function student(data) {
  const loginId = `student${exec.scenario.iterationInTest + 1}`;
  const now = () => Date.now() + data.offsetMs; // 서버 기준 현재 시각
  const deadline = data.endAtMs + SUBMIT_GRACE_MS; // 이 뒤로는 무엇을 해도 소용없음

  sleep(Math.random() * JOIN_SEC); // 학생마다 들어오는 시각이 다름

  // 로그인·입장: 실패하면 학생이 다시 누르는 것처럼 간격을 늘려 가며 재시도
  const login = untilDone(() => api('POST', '/api/auth/login', { loginId, password: PASSWORD }, null, 'login'), now, deadline);
  if (login.status !== 200) return giveUp(loginId, '로그인', login);
  const token = login.result.accessToken;

  const join = untilDone(() => api('POST', '/api/student/exams/join', { code: data.code }, token, 'join'), now, deadline);
  if (join.status !== 200) return giveUp(loginId, '입장', join);
  const examId = join.result.examId;
  const base = `/api/student/exams/${examId}`;

  // 대기 화면: 들어오자마자 한 번, 이후 30초마다 시험 정보 (실패해도 화면만 그대로)
  api('GET', base, null, token, 'exam');
  while (now() + RESYNC_MS < data.startAtMs) {
    sleep(RESYNC_MS / 1000);
    api('GET', base, null, token, 'exam');
  }

  // 시작 시각(화면 1초 틱이라 학생마다 0~1초 차이)에 문항 요청. 아직 403이면 1.5초 뒤 다시
  sleepUntil(data.startAtMs + Math.random() * 1000, now);
  let questions = null;
  let failCount = 0;
  while (now() < data.endAtMs) {
    const r = api('GET', `${base}/questions`, null, token, 'questions', [200, 403]);
    if (r.status === 200) {
      questions = r.result;
      break;
    }
    if (r.code !== 'EXAM_NOT_STARTED' && !retryable(r)) return giveUp(loginId, '문항 조회', r);
    sleep(r.code === 'EXAM_NOT_STARTED' ? NOT_STARTED_RETRY_MS / 1000 : retryDelay(++failCount) / 1000);
  }
  if (!questions) return giveUp(loginId, '문항 조회', { status: 0, code: 'TIMEOUT' });
  startDelay.add(now() - data.startAtMs);

  // 응시 화면 진입: 시험 정보·문항·저장된 답안을 동시에 받음 (FE Promise.all)
  const restored = untilDone(() => {
    const [, , answers] = batch([['GET', base, 'exam'], ['GET', `${base}/questions`, 'questions'], ['GET', `${base}/answers`, 'answers_get']], token);
    return answers;
  }, now, data.endAtMs);
  const st = {
    tags: { login: loginId, exam: String(examId) }, // acked_version에 붙일 태그
    version: restored.status === 200 ? restored.result.version : 0, // 마지막으로 바꾼 답안의 version
    answers: restored.status === 200 ? { ...restored.result.answers } : {},
    savedVersion: restored.status === 200 ? restored.result.version : 0, // 서버에 저장된 version
    failCount: 0, // 지난 성공 이후 연속 실패 (다음 저장 요청의 saveFailCount)
    failSince: 0,
    retry: false, // 마지막 실패가 다시 보내면 될 수도 있는 실패인지 (아니면 다음 입력 때까지 기다림)
  };

  // 답 바꾸기: 처음엔 1번부터 차례로, 다 풀면 아무 문항이나 고침. 실패한 저장은 백오프로 재시도
  // (새로 답을 바꾸면 재시도를 기다리지 않고 바로 저장 — FE setAnswer와 같음)
  const stopAt = data.endAtMs - STOP_BEFORE_END_MS;
  let next = 0;
  let nextChangeAt = now() + think();
  let nextRetryAt = Infinity;
  while (Math.min(nextChangeAt, nextRetryAt) < stopAt) {
    if (nextRetryAt < nextChangeAt) {
      sleepUntil(nextRetryAt, now);
    } else {
      sleepUntil(nextChangeAt, now);
      const q = next < questions.length ? questions[next++] : questions[Math.floor(Math.random() * questions.length)];
      st.version += 1;
      st.answers[String(q.id)] = randomAnswer(q);
      if (q.type === 'SHORT_ANSWER') sleep(SAVE_DELAY_MS / 1000); // 단답형은 입력이 끝나고 2초 뒤 저장
      nextChangeAt = now() + think();
    }
    save(st, base, token, now);
    nextRetryAt = st.failCount > 0 && st.retry ? now() + retryDelay(st.failCount) : Infinity;
  }

  // 종료 시각: 입력 잠그고 마지막 답안으로 자동 제출. 실패하면 백오프 재시도 (이미 제출됨·마감이면 끝)
  sleepUntil(data.endAtMs + Math.random() * 1000, now);
  let submit;
  failCount = 0;
  for (;;) {
    submit = api('POST', `${base}/submit`, { version: st.version, answers: st.answers }, token, 'submit', [200, 409]);
    if (submit.status === 200 || submit.code === 'ALREADY_SUBMITTED' || submit.code === 'EXAM_CLOSED') break;
    if (!retryable(submit) || now() > deadline + 30000) break;
    sleep(retryDelay(++failCount) / 1000);
  }
  const submitted = submit.status === 200 || submit.code === 'ALREADY_SUBMITTED';
  submitOk.add(submitted);
  if (!submitted) console.warn(`${loginId} 제출 실패: ${submit.status} ${submit.code || ''}`);

  // 정합성: 서버에 남은 답안이 학생이 마지막으로 낸 답안과 같은지 (늦은 제출이면 마지막 저장본으로 마감됨)
  const final = untilDone(() => api('GET', `${base}/answers`, null, token, 'answers_get'), now, deadline + 120000);
  const match = final.status === 200 && sameAnswers(final.result.answers, st.answers);
  answersMatch.add(match);
  if (!match) console.warn(`${loginId} 답안 불일치: 서버 v${final.result ? final.result.version : '?'} / 학생 v${st.version}`);
}

// 답안 저장 한 번 (FE flush와 같은 판단)
function save(st, base, token, now) {
  if (st.version <= st.savedVersion) return;
  let resynced = false;
  for (;;) {
    const version = st.version;
    const r = api('PUT', `${base}/answers`, { version, answers: st.answers, saveFailCount: st.failCount }, token, 'answers_save', [200, 409]);
    saveOk.add(r.status === 200 || r.code === 'STALE_VERSION');
    if (r.status === 200) {
      ackedVersion.add(version, st.tags);
      if (st.failCount > 0) saveRecovery.add(now() - st.failSince);
      st.savedVersion = version;
      st.failCount = 0;
      return;
    }
    if (r.code === 'STALE_VERSION' && !resynced) {
      // 서버에 더 큰(또는 같은) version이 있음 → 서버 version 다음 번호로 지금 답안을 다시 저장
      saveStale.add(1);
      resynced = true;
      const server = api('GET', `${base}/answers`, null, token, 'answers_get');
      if (server.status === 200) {
        st.savedVersion = server.result.version;
        st.version = Math.max(st.version, server.result.version + 1);
        continue;
      }
      return markFailed(st, server, now);
    }
    return markFailed(st, r, now);
  }
}

function markFailed(st, r, now) {
  if (st.failCount === 0) st.failSince = now();
  st.failCount += 1;
  st.retry = retryable(r); // 시험 종료·이미 제출 같은 실패는 다시 보내도 같아서 자동 재시도하지 않음
}

// ---------- 관리자: 응시 현황 5초 폴링 ----------
export function admin(data) {
  const now = () => Date.now() + data.offsetMs;
  const path = `/api/admin/exams/${data.examId}/status`;
  sleepUntil(data.startAtMs - 30000, now);
  let last = null;
  while (now() < data.endAtMs + SUBMIT_GRACE_MS + 10000) {
    const r = api('GET', path, null, data.adminToken, 'admin_status');
    if (r.status === 200) last = r.result.summary;
    sleep(5);
  }
  const r = api('GET', path, null, data.adminToken, 'admin_status');
  if (r.status === 200) last = r.result.summary;
  if (last) {
    console.log(`응시 현황(서버): 제출 ${last.submitted} · 응시 중 ${last.inProgress} · 대기 ${last.waiting} · `
      + `저장 실패 겪은 학생 ${last.saveFailed} / ${STUDENTS}명`);
  }
}

// ---------- 도우미 ----------
// 요청 하나. expected에 없는 상태 코드는 http_req_failed로 셈 (403 대기·409 STALE은 정상 흐름이라 제외)
function api(method, path, payload, token, name, expected = [200, 201]) {
  const res = http.request(method, BASE_URL + path, payload == null ? null : JSON.stringify(payload), params(token, name, expected));
  return parse(res);
}

function batch(requests, token) {
  return http.batch(requests.map(([method, path, name]) => ({
    method, url: BASE_URL + path, params: params(token, name, [200]),
  }))).map(parse);
}

function params(token, name, expected) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  return { headers, tags: { name }, timeout: TIMEOUT, responseCallback: http.expectedStatuses(...expected) };
}

function parse(res) {
  let body = null;
  try {
    body = res.json();
  } catch (e) {
    // 연결 실패(status 0)나 Gateway 오류 페이지는 JSON이 아님
  }
  return {
    status: res.status,
    code: body && body.code,
    message: body && body.message,
    result: body && body.result,
    res,
  };
}

// 다시 보내면 성공할 수도 있는 실패 (네트워크 끊김 = 0, 서버 일시 오류 = 5xx) — FE isRetryable과 같음
function retryable(r) {
  return r.status === 0 || r.status >= 500;
}

// 성공(200)하거나 다시 해도 안 되는 실패가 나올 때까지 백오프 재시도
function untilDone(call, now, deadline) {
  let r;
  let failCount = 0;
  for (;;) {
    r = call();
    if (r.status === 200 || !retryable(r) || now() > deadline) return r;
    sleep(retryDelay(++failCount) / 1000);
  }
}

function giveUp(loginId, step, r) {
  submitOk.add(false);
  console.warn(`${loginId} ${step} 실패로 응시 못 함: ${r.status} ${r.code || ''}`);
}

function sleepUntil(ms, now) {
  const wait = ms - now();
  if (wait > 0) sleep(wait / 1000);
}

function think() {
  return THINK_SEC * 1000 * (0.5 + Math.random()); // 평균 THINK_SEC, 0.5~1.5배
}

const SHORT_ANSWERS = ['12', '-3', 'x=2', '3/4', '25', '0.5', '√2', '정답'];

function randomAnswer(q) {
  if (q.type === 'MULTIPLE_CHOICE') return Math.floor(Math.random() * 4);
  return SHORT_ANSWERS[Math.floor(Math.random() * SHORT_ANSWERS.length)];
}

function sameAnswers(server, mine) {
  const a = server || {};
  const keys = Object.keys(mine);
  return Object.keys(a).length === keys.length && keys.every((k) => String(a[k]) === String(mine[k]));
}

function makeQuestions() {
  return Array.from({ length: QUESTIONS }, (_, i) => (i % 2 === 0
    ? { type: 'MULTIPLE_CHOICE', content: `부하 테스트 ${i + 1}번 (객관식)`, options: ['1', '2', '3', '4'], answer: i % 4 }
    : { type: 'SHORT_ANSWER', content: `부하 테스트 ${i + 1}번 (단답형)`, options: null, answer: '12' }));
}

// API 시간 형식: +09:00 오프셋 ISO 8601
function kst(ms) {
  return `${new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, 19)}+09:00`;
}

function fail(message) {
  exec.test.abort(message);
}

function intEnv(name, fallback) {
  return __ENV[name] ? parseInt(__ENV[name], 10) : fallback;
}

function numEnv(name, fallback) {
  return __ENV[name] ? parseFloat(__ENV[name]) : fallback;
}
