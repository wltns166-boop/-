// TEAM TOPS — AI API 중계 함수 (구글 Gemini / Anthropic Claude)
// 프론트엔드(index.html)의 보장분석 기능이 호출하는 /api/analyze 엔드포인트.
// API 키를 브라우저에 노출하지 않기 위해 서버(Cloud Functions)에서 중계한다.
// 모델 이름으로 분기: "gemini-*" → 구글 Gemini, "claude-*" → Anthropic Claude.
const { onRequest } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");
// Node 22는 주소가 여러 개인 서버에 붙을 때 주소마다 250ms 안에 연결되지 않으면 끊는다(autoSelectFamily).
//   이 함수는 미국(us-central1)에 있어 한국 서버(카카오·네이버·솔라피)까지 왕복만 200ms 안팎이라 걸리기 쉬움 → 5초로 늘림
//   (2026-12-30 카톡 "fetch failed"의 원인 후보 중 하나 — 확정 아님. 진짜 이유는 _kkNetWhy가 cfg.lastErr에 남김).
try { require("net").setDefaultAutoSelectFamilyAttemptTimeout(5000); } catch (e) {}
if (!admin.apps.length) admin.initializeApp();

// ═══════════════════════════════════════════════════════════════
// 카카오톡 일일보고서 자동 발송 ("나에게 보내기" API)
//   - 설정/토큰은 Firestore `kakao_private` 컬렉션에 저장 (보안규칙으로 클라이언트 접근 차단 — 서버 전용)
//   - cfg 문서:    { restKey, clientSecret?, enabled, sendTime:'HH:MM', skipWeekend, lastSentDate, logs:[...] }
//   - tokens 문서: { users: { [카카오ID]: { nick, rt, at, atExp, linkedAt, needsRelink? } } }
//   - 매 5분 스케줄(kakaoDaily)이 KST 기준 발송시각 도달 여부를 검사해 하루 1회 발송
// ═══════════════════════════════════════════════════════════════
const KK_CFG = () => admin.firestore().collection("kakao_private").doc("cfg");
const KK_TOK = () => admin.firestore().collection("kakao_private").doc("tokens");
const KK_DATA = () => admin.firestore().collection("tops").doc("data");
const KK_SITE = "https://team-tops-intranet.web.app";
// OAuth Redirect URI는 서버에서 고정 — 클라이언트가 보낸 값을 쓰면 공격자가 자기 도메인으로
// 인가 코드를 가로채는 경로가 생긴다 (카카오 앱에도 이 주소만 등록)
const KK_REDIRECT = KK_SITE + "/kakao-link.html";
// 일일보고 발송 대상자 명단은 cfg.reportTo(이름 배열, 설정 화면에서 추가/빼기)로 관리한다.
// 아래 상수는 reportTo가 아직 저장된 적 없을 때의 기본값(관리자 명단 — index.html ADMINS와 동일).
// ※ DB 배정 알림(dbassign)·연결 테스트(kktest)는 이 명단과 무관 — 배정된 팀원 본인에게 발송된다.
const KK_REPORT_ADMINS = ["백동현", "박지순", "이영현"];
const TRIP_SEE_ALL = ["백동현"];   // 밤 11시 출장보고에서 지점 전체 출장을 받는 사람(그 외는 자기 하부 계보만 — 2026-11-30 백동현 요청)
// 2026-11-30 백동현 요청: 저녁 실적보고·밤 11시 출장보고를 받는 사람(하부 계보만 보냄). 처음 한 번 cfg.reportTo·tripReportTo로 옮겨 적고(teamRptMig), 그 뒤엔 설정 화면에서 바꿀 수 있음.
const KK_TEAM_RCPT = ["백동현", "박지순", "우재균", "구지원", "윤성민", "임예린", "방정식"];
// 하부 계보(본인 포함) — 팀원 mem.belong + 관리자 admov[이름].belong 재귀(인트라넷 _wkmtTeam과 같은 기준, 총무 제외)
function _kkTeamOf(d, leader) {
  const memArr = Array.isArray(d.mem) ? d.mem : [];
  const admov = (d.admov && typeof d.admov === "object") ? d.admov : {};
  const team = [leader];
  const add = (name) => {
    memArr.forEach((m) => { const n = m && String(m.name || "").trim(); if (n && String(m.belong || "").trim() === name && team.indexOf(n) < 0) { team.push(n); add(n); } });
    KK_REPORT_ADMINS.forEach((an) => { if (an === "이영현") return; const bl = String(((admov[an] || {}).belong) || "").trim(); if (bl === name && team.indexOf(an) < 0) { team.push(an); add(an); } });
  };
  add(leader);
  return team;
}
const _kkNmKey = (v) => String(v || "").replace(/\s*\(.*?\)\s*/g, "").trim();
// 받는 사람 이름 → 그 사람이 볼 출장 목록 (TRIP_SEE_ALL은 전체)
function _kkTripsFor(d, who, list) {
  if (TRIP_SEE_ALL.indexOf(who) >= 0) return list;
  const tm = _kkTeamOf(d, who);
  return list.filter((t) => tm.indexOf(_kkNmKey(t.m)) >= 0);
}

function _kkPad(n) { return String(n).padStart(2, "0"); }
// KST 현재 시각 — 이후 getUTC* 로 읽으면 한국시간이 나온다
function _kkNow() { return new Date(Date.now() + 9 * 3600 * 1000); }
function _kkToday() { const d = _kkNow(); return d.getUTCFullYear() + "-" + _kkPad(d.getUTCMonth() + 1) + "-" + _kkPad(d.getUTCDate()); }
function _kkYm() { return _kkToday().slice(0, 7); }
function _kkHm() { const d = _kkNow(); return _kkPad(d.getUTCHours()) + ":" + _kkPad(d.getUTCMinutes()); }

// 카카오 API 호출 (form-urlencoded)
async function _kkForm(url, params, bearer) {
  const body = new URLSearchParams();
  Object.keys(params).forEach((k) => { if (params[k] !== undefined && params[k] !== null && params[k] !== "") body.append(k, params[k]); });
  const headers = { "Content-Type": "application/x-www-form-urlencoded;charset=utf-8" };
  if (bearer) headers.Authorization = "Bearer " + bearer;
  // 연결 실패는 예외로 던지지 않고 {ok:false,status:0}로 돌려준다(2026-12-30) — 던지면 한 사람의 연결 실패로 나머지 발송이
  //   전부 멈추고, 이미 받은 사람도 5분마다 다시 받게 되며, 새로 받은 카카오 토큰도 저장되지 않는다.
  // 다시 시도는 "연결되기 전" 실패만 — 보낸 뒤 끊긴 것은 도착했을 수 있어 다시 보내면 카톡이 두 번 감.
  // 자동 발송 중 이미 연결 불가가 확인됐으면 바로 실패로 — 한 사람씩 기다리다 300초를 넘기면 '오늘 보냄' 표식이 안 풀려 그날 누락됨
  if (_kkDaily && _kkNetBad) return { ok: false, status: 0, data: { msg: _kkNetLast, error_description: _kkNetLast } };
  const tries = _kkNetBad ? 1 : 3;
  let last = null;
  for (let i = 0; i < tries; i++) {
    if (i) await new Promise((ok) => setTimeout(ok, 1000 * i));
    try {
      const r = await _kkPost(url, headers, body.toString());
      _kkNetBad = false;
      return r;
    } catch (e) { last = e; if (e.kkConnected) break; }
  }
  if (!last.kkConnected) _kkNetBad = true;
  const why = "카카오 서버 연결 실패(" + (last.kkConnected ? "연결 뒤 끊김" : "연결 안 됨") + ") — " + _kkNetWhy(last);
  console.warn(why);
  _kkNetLast = why;
  return { ok: false, status: 0, data: { msg: why, error_description: why } };
}
let _kkDaily = false, _kkNetLast = "";   // 자동 발송(kakaoDaily) 실행 중인지 · 마지막 연결 실패 이유
let _kkNetBad = false;   // 마지막 카카오 호출이 끝내 연결되지 않았는지 — kakaoDaily가 끝에 보고 서버를 새로 띄움
// 오류 안에 숨은 진짜 이유까지(주소별 오류 포함)
function _kkNetWhy(e) {
  const out = [];
  const add = (x) => { if (!x || out.length > 5) return; out.push([x.code, x.message, x.address].filter(Boolean).join(" ")); (x.errors || []).forEach(add); add(x.cause); };
  add(e);
  return out.join(" / ").slice(0, 400);
}
// fetch 대신 매번 새 연결로 보냄(굳은 연결을 다시 쓰지 않음)
function _kkPost(url, headers, body) {
  return new Promise((resolve, reject) => {
    let connected = false;
    const fail = (e) => { e.kkConnected = connected; reject(e); };
    const req = require("https").request(url, {
      method: "POST", agent: false, autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 5000,
      headers: Object.assign({}, headers, { "Content-Length": Buffer.byteLength(body) })
    }, (res) => {
      const buf = [];
      res.on("data", (c) => buf.push(c));
      res.on("error", fail);
      res.on("end", () => {
        clearTimeout(tm);
        let j; try { j = JSON.parse(Buffer.concat(buf).toString("utf8")) || {}; } catch (e) { j = {}; }
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, data: j });
      });
    });
    const tm = setTimeout(() => req.destroy(Object.assign(new Error("15초 동안 응답 없음"), { code: "KK_TIMEOUT" })), 15000);
    req.on("socket", (s) => s.once("secureConnect", () => { connected = true; }));
    req.on("error", (e) => { clearTimeout(tm); fail(e); });
    req.end(body);
  });
}

// index.html 일일보고서와 동일한 집계: 당월 인정/영수/건수 + 스냅샷 diff로 "오늘 반영"
function _kkPerfMonth(p, ym) {
  if (p && p.ym) return String(p.ym);
  if (p && p.d && /^\d{4}-\d{2}/.test(p.d)) return String(p.d).slice(0, 7);
  return ym;
}
function _kkAggFor(prf, ym) {
  const a = {};
  (prf || []).forEach((p) => {
    if (_kkPerfMonth(p, ym) !== ym || !p.m) return;
    if (!a[p.m]) a[p.m] = { c: 0, a: 0, ay: 0 };
    a[p.m].c += +p.c || 0; a[p.m].a += +p.a || 0; a[p.m].ay += +p.ay || 0;
  });
  return a;
}
function _kkSum(slim) {
  const r = { c: 0, a: 0, ay: 0 };
  Object.keys(slim || {}).forEach((n) => { const v = slim[n] || [0, 0, 0]; r.c += v[0] || 0; r.a += v[1] || 0; r.ay += v[2] || 0; });
  return r;
}

// 일별 스냅샷 기록(서버판 _dsnapRecord) — 오늘 상태를 dsnap에 반영하고 관련 데이터 반환.
// 발송 시각과 별개로 매일 밤 마감 기록(kakaoDaily)에도 사용된다.
// finalize=true(자동발송 시): 오늘 스냅샷을 발송 시점(=18:29까지 입력분) 기준으로 확정(fin:1).
// 확정된 스냅샷은 이후 어떤 경로(밤 마감 기록·수동 발송·클라이언트)로도 덮어쓰지 않는다
// — "전날실적 = 전날 보고서에 작성된 현재실적"을 보장하기 위함.
async function _kkRecordSnapshot(finalize) {
  const snap = await KK_DATA().get();
  const d = snap.exists ? (snap.data() || {}) : {};
  const prf = Array.isArray(d.prf) ? d.prf : [];
  let dsnap = Array.isArray(d.dsnap) ? d.dsnap.slice() : [];
  const ym = _kkYm(), today = _kkToday();

  // 오늘 스냅샷 최신화 (변동 없으면 스킵 — 클라이언트 _dsnapRecord와 동일 규칙)
  const agg = _kkAggFor(prf, ym);
  let slim = {};
  Object.keys(agg).forEach((n) => { slim[n] = [agg[n].c, agg[n].a, agg[n].ay]; });
  let idx = -1;
  dsnap.forEach((s, i) => { if (s && s.d === today) idx = i; });
  let changed = false;
  if (idx >= 0 && dsnap[idx].fin) {
    // 이미 확정 — 덮어쓰지 않고, 요약 계산도 확정값 기준으로 (발송된 보고서와 일치)
    slim = dsnap[idx].agg || {};
  } else if (idx >= 0) {
    if (dsnap[idx].ym !== ym || JSON.stringify(dsnap[idx].agg) !== JSON.stringify(slim) || finalize) {
      dsnap[idx] = finalize ? { d: today, ym, agg: slim, fin: 1 } : { d: today, ym, agg: slim };
      changed = true;
    }
  } else {
    dsnap.push(finalize ? { d: today, ym, agg: slim, fin: 1 } : { d: today, ym, agg: slim });
    changed = true;
  }
  let wrote = true; // 저장 성공 여부 — 마감 기록 게이트(lastSnapDate)가 이 값으로 판단
  if (changed) {
    dsnap.sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : 0));
    while (dsnap.length > 60) dsnap.shift();
    try { await KK_DATA().set({ dsnap }, { merge: true }); }
    catch (e) { wrote = false; console.warn("dsnap 서버 기록 실패:", e.message); }
  }
  return { d, dsnap, slim, ym, today, wrote };
}

// 보고서 요약 계산 (스냅샷 최신화 포함) — finalize는 _kkRecordSnapshot 참조
async function _kkBuildSummary(finalize) {
  const rec = await _kkRecordSnapshot(finalize);
  const d = rec.d, dsnap = rec.dsnap, slim = rec.slim, ym = rec.ym, today = rec.today;
  const drcfg = (d.drcfg && typeof d.drcfg === "object") ? d.drcfg : {};

  // 직전 스냅샷 대비 "오늘 반영" (전월 스냅샷이면 비교 기반 없음 → 당월 전체가 신규)
  const sorted = dsnap.slice().sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : 0));
  let prevS = null;
  for (let i = sorted.length - 1; i >= 0; i--) { if (sorted[i].d < today) { prevS = sorted[i]; break; } }
  const base = (prevS && prevS.ym === ym) ? prevS.agg : {};
  const cur = _kkSum(slim), prev = _kkSum(base);
  const diff = { c: cur.c - prev.c, a: cur.a - prev.a, ay: cur.ay - prev.ay };

  const goal = +(drcfg.goal || 10000000);
  const rate = goal > 0 ? Math.round(cur.a / goal * 1000) / 10 : 0;
  const won = (n) => (n || 0).toLocaleString("ko-KR");
  const dt = _kkNow();
  const yoil = ["일", "월", "화", "수", "목", "금", "토"][dt.getUTCDay()];
  const head = "📊 TEAM TOPS 일일보고 " + (dt.getUTCMonth() + 1) + "/" + dt.getUTCDate() + "(" + yoil + ")";
  const lines = [];
  if (prevS) lines.push("오늘 반영: 인정 " + won(diff.a) + "원 / " + diff.c + "건");
  else lines.push("오늘 반영: 집계 시작 (내일부터 표시)");
  lines.push("월 누적: 인정 " + won(cur.a) + "원 · 영수 " + won(cur.ay) + "원 · " + cur.c + "건");
  lines.push("목표 대비 " + rate + "% (목표 " + won(goal) + "원)");
  let text = head + "\n" + lines.join("\n");
  if (text.length > 200) text = text.slice(0, 199) + "…"; // 카카오 텍스트 템플릿 200자 제한
  return { text, title: head, desc: lines.join("\n") };
}

// ── 보고서 화면 캡처 (헤드리스 크로미움) ─────────────────────
// 서버가 실제 인트라넷 일일보고서 페이지를 열어 #dr_paper 를 이미지로 찍는다.
// 클라이언트와 동일한 화면이 나오므로 보고서 로직을 서버에 중복 구현할 필요가 없다.
// ?rr=1 : 렌더 모드(푸시 초기화·드라이브 정리 등 부수효과 생략), &dr=1 : 일일보고서로 자동 이동
async function _kkCaptureReport(teams) {
  // teams: 받는 사람 이름 목록('' = 지점 전체). 같은 페이지에서 window._drTeamName만 바꿔 drBuild()를 다시 그려 찍는다(2026-11-30 하부 계보 보고서).
  teams = (Array.isArray(teams) && teams.length) ? teams : [""];
  const chromium = require("@sparticuz/chromium");
  const puppeteer = require("puppeteer-core");
  const browser = await puppeteer.launch({
    args: [...chromium.args, "--lang=ko-KR"],
    executablePath: await chromium.executablePath(),
    headless: chromium.headless, // 공식 권장값 — 이 바이너리는 headless_shell 빌드('shell')
    defaultViewport: { width: 1100, height: 1400, deviceScaleFactor: 1.5 }
  });
  try {
    const page = await browser.newPage();
    await page.emulateTimezone("Asia/Seoul"); // _drToday()/_curYm() 이 KST 기준으로 계산되도록
    // 관리자 세션 주입 — 클라이언트 복원 로직이 ADMINS 이름 매칭으로 유효 처리
    await page.evaluateOnNewDocument(() => {
      try { sessionStorage.setItem("tops_session", JSON.stringify({ id: "render", name: "백동현", role: "BM", admin: true })); } catch (e) {}
    });
    await page.goto(KK_SITE + "/?rr=1&dr=1", { waitUntil: "domcontentloaded", timeout: 60000 });
    // _drRendered 만으로는 부족 — 헤드리스 세션은 로컬 캐시가 없어 Firestore 로드가
    // 실패하면 "실적 0원" 빈 보고서가 그려진다. 구성원 데이터(mem)가 실제로 로드됐는지
    // 함께 확인해, 로드 실패 시 캡처를 포기(타임아웃)하고 텍스트 요약 폴백으로 보낸다.
    await page.waitForFunction(
      "window._drRendered===true && typeof mem!=='undefined' && Array.isArray(mem) && mem.length>0",
      { timeout: 90000, polling: 500 }
    );
    // 웹폰트(Noto Sans KR) 로딩 대기 — 한글 깨짐 방지 (최대 10초, 매달리지 않게 race)
    await Promise.race([
      page.evaluate(() => document.fonts.ready),
      new Promise((r) => setTimeout(r, 10000))
    ]).catch(() => {});
    await new Promise((r) => setTimeout(r, 1500)); // 레이아웃 안정화
    const out = {};
    for (const tn of teams) {
      try {
        const sum = await page.evaluate((n) => { window._drTeamName = n; drBuild(); return window._drTeamSum || null; }, tn);
        await new Promise((r) => setTimeout(r, 600));
        const el = await page.$("#dr_paper");
        if (!el) throw new Error("dr_paper 요소 없음");
        out[tn] = { buf: await el.screenshot({ type: "jpeg", quality: 85 }), sum };
      } catch (e) { console.warn("보고서 캡처 실패(" + (tn || "전체") + "):", String((e && e.message) || e)); }
    }
    if (!Object.keys(out).length) throw new Error("캡처 결과 없음");
    return out;
  } finally {
    await browser.close().catch(() => {});
  }
}

// 캡처 이미지를 Storage(daily_reports/auto/)에 올리고 다운로드 토큰 URL 반환
async function _kkUploadReport(buf) {
  const crypto = require("crypto");
  const token = crypto.randomUUID();
  const name = "daily_reports/auto/" + _kkToday() + "-" + crypto.randomBytes(8).toString("hex") + ".jpg";
  const bucket = admin.storage().bucket();
  await bucket.file(name).save(buf, {
    metadata: { contentType: "image/jpeg", metadata: { firebaseStorageDownloadTokens: token } }
  });
  // 30일 지난 자동발송 이미지 정리 (무한 누적 방지 — 실패해도 발송엔 지장 없게 베스트에포트)
  try {
    const cutoff = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
    const [files] = await bucket.getFiles({ prefix: "daily_reports/auto/" });
    await Promise.all(files.filter((f) => {
      const d = f.name.slice("daily_reports/auto/".length, "daily_reports/auto/".length + 10);
      return /^\d{4}-\d{2}-\d{2}$/.test(d) && d < cutoff;
    }).map((f) => f.delete().catch(() => {})));
  } catch (e) { console.warn("오래된 보고서 이미지 정리 실패(무시):", String((e && e.message) || e)); }
  return "https://firebasestorage.googleapis.com/v0/b/" + bucket.name + "/o/" + encodeURIComponent(name) + "?alt=media&token=" + token;
}

// ── 사업계획서 화면 캡처 (2026-08-03) ─────────────────────────
// ?rr=1&bz=이름1|이름2 로 열면 클라이언트(_bzDeepLink)가 각 팀원의 사업계획서 문서를
// #bz_paper_<i> iframe으로 쌓아 렌더 → 한 번의 페이지 로드로 여러 명을 순서대로 스크린샷.
async function _bzCaptureAll(names) {
  const chromium = require("@sparticuz/chromium");
  const puppeteer = require("puppeteer-core");
  const browser = await puppeteer.launch({
    args: [...chromium.args, "--lang=ko-KR"],
    executablePath: await chromium.executablePath(),
    headless: chromium.headless,
    defaultViewport: { width: 1100, height: 1400, deviceScaleFactor: 1.5 }
  });
  const out = [];
  try {
    const page = await browser.newPage();
    await page.emulateTimezone("Asia/Seoul");
    await page.evaluateOnNewDocument(() => {
      try { sessionStorage.setItem("tops_session", JSON.stringify({ id: "render", name: "백동현", role: "BM", admin: true })); } catch (e) {}
    });
    const bz = names.map((n) => encodeURIComponent(n)).join("%7C"); // '|' 구분(인코딩)
    await page.goto(KK_SITE + "/?rr=1&bz=" + bz, { waitUntil: "domcontentloaded", timeout: 60000 });
    // mem 로드 확인 포함 — Firestore 로드 실패 시 "양식 없음"으로 오보고하지 않고 타임아웃 실패로 처리
    // (_kkCaptureReport가 빈 보고서 캡처로 이미 겪은 교훈과 동일)
    await page.waitForFunction(
      "window._bzRendered===true && typeof mem!=='undefined' && Array.isArray(mem) && mem.length>0",
      { timeout: 120000, polling: 500 }
    );
    let list = [];
    try { list = JSON.parse(await page.evaluate("JSON.stringify(window._bzList||[])")); } catch (e) {}
    // 웹폰트 로딩 대기(한글 깨짐 방지) + 레이아웃 안정화
    await Promise.race([page.evaluate(() => document.fonts.ready), new Promise((r) => setTimeout(r, 8000))]).catch(() => {});
    await new Promise((r) => setTimeout(r, 1000));
    for (const nm of names) {
      const ent = list.find((x) => x && x.name === nm);
      if (!ent || !ent.ok) { out.push({ name: nm, err: "작성된 양식이 없습니다 (링크/파일 제출은 캡처 불가)" }); continue; }
      try {
        const el = await page.$("#bz_paper_" + ent.i);
        if (!el) { out.push({ name: nm, err: "캡처 요소 없음" }); continue; }
        out.push({ name: nm, buf: await el.screenshot({ type: "jpeg", quality: 85 }) });
      } catch (e) { out.push({ name: nm, err: String((e && e.message) || e).slice(0, 120) }); }
    }
  } finally {
    await browser.close().catch(() => {});
  }
  return out;
}

// 캡처 이미지를 Storage(biz_plans/auto/)에 올리고 다운로드 토큰 URL 반환. clean=true면 30일 지난 것 정리.
async function _bzUpload(buf, clean) {
  const crypto = require("crypto");
  const token = crypto.randomUUID();
  const name = "biz_plans/auto/" + _kkToday() + "-" + crypto.randomBytes(8).toString("hex") + ".jpg";
  const bucket = admin.storage().bucket();
  await bucket.file(name).save(buf, {
    metadata: { contentType: "image/jpeg", metadata: { firebaseStorageDownloadTokens: token } }
  });
  if (clean) {
    try {
      const cutoff = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
      const [files] = await bucket.getFiles({ prefix: "biz_plans/auto/" });
      await Promise.all(files.filter((f) => {
        const d = f.name.slice("biz_plans/auto/".length, "biz_plans/auto/".length + 10);
        return /^\d{4}-\d{2}-\d{2}$/.test(d) && d < cutoff;
      }).map((f) => f.delete().catch(() => {})));
    } catch (e) { console.warn("오래된 사업계획서 이미지 정리 실패(무시):", String((e && e.message) || e)); }
  }
  return "https://firebasestorage.googleapis.com/v0/b/" + bucket.name + "/o/" + encodeURIComponent(name) + "?alt=media&token=" + token;
}

// 토큰 갱신 후 유효한 access_token 확보 (만료 10분 전이면 미리 갱신)
// 카카오 전송 오류 → 사람이 이해할 문구. "insufficient scopes" = 로그인 때 "카카오톡 메시지 전송" 동의를 빼고 들어온 계정(2026-10-30 실사고).
const KK_NO_SCOPE_MSG = "카카오 로그인 때 \"카카오톡 메시지 전송\" 동의가 빠진 계정입니다 — [해제] 후 연동 링크로 다시 로그인하며 메시지 전송 항목에 체크해야 합니다.";
function _kkErrKo(msg) { return /insufficient scopes/i.test(String(msg || "")) ? KK_NO_SCOPE_MSG : msg; }
async function _kkAccessToken(cfg, u) {
  if (u.at && u.atExp && Date.now() < u.atExp - 10 * 60 * 1000) return { at: u.at };
  const r = await _kkForm("https://kauth.kakao.com/oauth/token", {
    grant_type: "refresh_token", client_id: cfg.restKey, client_secret: cfg.clientSecret, refresh_token: u.rt
  });
  if (!r.ok || !r.data.access_token) {
    return { err: (r.data.error_description || r.data.error || ("토큰 갱신 실패 " + r.status)), relink: r.status === 400 || r.status === 401 };
  }
  const upd = { at: r.data.access_token, atExp: Date.now() + (r.data.expires_in || 21600) * 1000 };
  if (r.data.refresh_token) upd.rt = r.data.refresh_token; // 만료 임박 시에만 새로 발급됨
  return { at: upd.at, upd };
}

// ── 카톡 연동 유지 (2026-12-08 — 7/30 연동한 우재균·윤성민·방정식·임예린·구지원이 그동안 받은 메시지가 없어
//    리프레시 토큰이 만료(expired_or_invalid_refresh_token)돼 하부 계보 보고를 못 받은 사고) ──
// 카카오 리프레시 토큰은 2개월 유효, 만료 1개월 안쪽에서 갱신하면 새로 발급된다 → 승인된 연동 계정 전부를
// 일주일에 한 번 갱신해 두면 메시지를 오래 안 받은 사람도 만료되지 않는다. 하루 1회, 갱신한 지 7일 지난 계정만.
async function _kkKeepAlive() {
  const [cfgSnap, tokSnap] = await Promise.all([KK_CFG().get(), KK_TOK().get()]);
  const cfg = cfgSnap.exists ? (cfgSnap.data() || {}) : {};
  if (!cfg.restKey) return { n: 0 };
  const users = (tokSnap.exists ? (tokSnap.data() || {}) : {}).users || {};
  const now = Date.now(), out = [];
  let changed = false;
  for (const id of Object.keys(users)) {
    const u = users[id];
    if (!u || !u.approved || u.needsRelink || !u.rt) continue;
    if (u.kaTs && now - u.kaTs < 7 * 24 * 3600 * 1000) continue;
    const r = await _kkForm("https://kauth.kakao.com/oauth/token", {
      grant_type: "refresh_token", client_id: cfg.restKey, client_secret: cfg.clientSecret, refresh_token: u.rt
    });
    if (r.ok && r.data.access_token) {
      u.at = r.data.access_token; u.atExp = now + (r.data.expires_in || 21600) * 1000;
      if (r.data.refresh_token) u.rt = r.data.refresh_token;
      u.kaTs = now; changed = true; out.push((u.member || id) + ":ok");
    } else {
      if (r.status === 400 || r.status === 401) { u.needsRelink = true; changed = true; }
      out.push((u.member || id) + ":" + (r.data.error || r.status));
    }
  }
  if (changed) await KK_TOK().set({ users }, { merge: true });
  return { n: out.length, out };
}

// 연동된 전원(또는 onlyId 한 명)에게 발송. kind: 'auto' | 'test'
async function _kkSendAll(kind, onlyId) {
  const [cfgSnap, tokSnap] = await Promise.all([KK_CFG().get(), KK_TOK().get()]);
  const cfg = cfgSnap.exists ? (cfgSnap.data() || {}) : {};
  const tok = tokSnap.exists ? (tokSnap.data() || {}) : {};
  const users = tok.users || {};
  const allow = Array.isArray(cfg.reportTo) ? cfg.reportTo : KK_REPORT_ADMINS; // 발송 대상자 명단 (미저장 시 관리자 기본값)
  const ids = Object.keys(users)
    .filter((id) => users[id] && users[id].approved) // 승인된 수신자만
    .filter((id) => allow.indexOf(String(users[id].member || "")) >= 0) // 일일보고는 대상자 명단만 (2026-07-30)
    .filter((id) => !onlyId || id === String(onlyId)); // 개인별 테스트 발송 지원
  if (!cfg.restKey) return { ok: false, error: "REST API 키가 등록되지 않았습니다." };
  if (!ids.length) return { ok: false, error: onlyId ? "해당 수신자가 발송 대상자 명단에 없거나 미승인 상태입니다." : "발송 대상자가 없습니다. 설정 화면에서 대상자를 추가하고 계정 연동·[승인]을 확인하세요." };

  // 자동발송(auto)만 오늘 스냅샷을 확정 — 수동/테스트 발송은 확정하지 않는다
  const sum = await _kkBuildSummary(kind === "auto");
  const link = KK_SITE + "/?dr=1";
  // 받는 사람마다 자기 하부 계보 보고서(2026-11-30 백동현 요청) — TRIP_SEE_ALL(백동현)은 지점 전체('').
  const teamKeyOf = (id) => { const nm = String((users[id] || {}).member || ""); return TRIP_SEE_ALL.indexOf(nm) >= 0 ? "" : nm; };
  const teamKeys = Array.from(new Set(ids.map(teamKeyOf)));
  let caps = {};
  try {
    caps = await _kkCaptureReport(teamKeys);
  } catch (e) {
    console.warn("보고서 캡처 실패 — 텍스트 요약으로 대체:", String((e && e.message) || e));
  }
  const imgOf = {};
  for (const k of Object.keys(caps)) {
    try { imgOf[k] = await _kkUploadReport(caps[k].buf); } catch (e) { console.warn("보고서 업로드 실패(" + (k || "전체") + "):", String((e && e.message) || e)); }
  }
  const won = (n) => (n || 0).toLocaleString("ko-KR");
  const tplFor = (k) => {
    const imgUrl = imgOf[k];
    const ts = (caps[k] && caps[k].sum) || null;
    const title = k ? (sum.title.replace("TEAM TOPS", k + " 하부 계보")) : sum.title;
    const desc = (k && !ts) ? (k + " 님 하부 계보 실적입니다.") : (k && ts) ? ((ts.has ? ("오늘 반영: 인정 " + won(ts.da) + "원 / " + ts.dc + "건\n") : "") + "월 누적: 인정 " + won(ts.a) + "원 · 영수 " + won(ts.ay) + "원 · " + ts.c + "건 (" + ts.n + "명)") : sum.desc;
    if (imgUrl) return JSON.stringify({
      object_type: "feed",
      content: { title, description: desc, image_url: imgUrl, link: { web_url: imgUrl, mobile_web_url: imgUrl } },
      buttons: [
        { title: "보고서 크게 보기", link: { web_url: imgUrl, mobile_web_url: imgUrl } },
        { title: "인트라넷 열기", link: { web_url: link, mobile_web_url: link } }
      ]
    });
    // 이미지 실패 — 하부 계보 받는 사람에게는 지점 전체 숫자를 보내지 않는다
    const txt = k ? (title + "\n(보고서 이미지 생성 실패 — 인트라넷에서 확인해 주세요)") : (sum.text.slice(0, 160) + "\n(보고서 이미지 생성 실패 — 요약만 발송)");
    return JSON.stringify({ object_type: "text", text: txt.slice(0, 200), link: { web_url: link, mobile_web_url: link }, button_title: "보고서 열기" });
  };
  const imgUrl = imgOf[""] || null;   // 발송 로그용 — 지점 전체 보고서만(다른 팀 보고서 링크를 로그에 남기지 않음)
  const results = [];
  let tokChanged = false;
  for (const id of ids) {
    const u = users[id] || {};
    const nick = u.nick || ("사용자" + String(id).slice(-4));
    const t = await _kkAccessToken(cfg, u);
    if (!t.at) {
      if (t.relink) { u.needsRelink = true; tokChanged = true; }
      results.push({ nick, ok: false, err: t.err });
      continue;
    }
    if (t.upd) { Object.assign(u, t.upd); u.needsRelink = false; tokChanged = true; }
    const k = teamKeyOf(id);
    const s = await _kkForm("https://kapi.kakao.com/v2/api/talk/memo/default/send", { template_object: tplFor(k) }, t.at);
    if (s.ok) results.push({ nick, ok: true, img: !!imgOf[k], team: k || "전체" });
    else results.push({ nick, ok: false, err: (s.data.msg || ("전송 실패 " + s.status)) });
  }
  if (tokChanged) await KK_TOK().set({ users }, { merge: true }).catch(() => {});

  // 발송 로그 (최근 31건 — 한 달치 보고서 이미지 링크 열람용. 이미지 파일 자체도 30일 보관)
  const logs = Array.isArray(cfg.logs) ? cfg.logs.slice() : [];
  logs.unshift({ t: _kkToday() + " " + _kkHm(), kind, img: imgUrl || null, results });
  while (logs.length > 31) logs.pop();
  await KK_CFG().set({ logs }, { merge: true }).catch(() => {});
  const sent = results.filter((r) => r.ok).length;
  return { ok: sent > 0, sent, results }; // 실적 요약 원문(text)은 응답에 넣지 않음 — 불필요한 노출 방지
}

// ── 밤 11시 출장보고 (2026-08-11 · 2026-11-30부터 내일 출장 인원 — 백동현 요청) ──
// (옛 설명) 그날 신청된 출장 목록(신청인·일시·장소·사유·확인여부)을 수신자의 카톡 '나와의 채팅'으로 텍스트 발송.
// 수신자: cfg.tripReportTo(이름 배열) — 미설정 시 기본 백동현·박지순(BM, 출장 확인 담당).
// 일일보고 자동발송 설정(enabled/sendTime)과 독립 — restKey만 있으면 동작. 빈 배열로 저장하면 끔.
async function _kkTripSend(test) {
  const [cfgSnap, tokSnap, dataSnap] = await Promise.all([KK_CFG().get(), KK_TOK().get(), KK_DATA().get()]);
  const cfg = cfgSnap.exists ? (cfgSnap.data() || {}) : {};
  if (!cfg.restKey) return { ok: false, error: "no restKey" };
  const tok = tokSnap.exists ? (tokSnap.data() || {}) : {};
  const users = tok.users || {};
  const d = dataSnap.exists ? (dataSnap.data() || {}) : {};
  const trips = Array.isArray(d.trips) ? d.trips : [];
  // 2026-11-30 백동현 요청: "오늘 신청한 사람"이 아니라 **내일 출장 가는 사람**만(trips[].when 날짜가 KST 내일) — 반려 건 제외, 시각순.
  // (옛 동작: 신청 시각 ts의 KST 날짜가 오늘인 신청 목록)
  const nd = new Date(_kkNow().getTime() + 24 * 3600 * 1000);
  const ndStr = nd.getUTCFullYear() + "-" + _kkPad(nd.getUTCMonth() + 1) + "-" + _kkPad(nd.getUTCDate());
  const ndLbl = (nd.getUTCMonth() + 1) + "/" + nd.getUTCDate() + "(" + ["일", "월", "화", "수", "목", "금", "토"][nd.getUTCDay()] + ")";
  const todays = trips.filter((t) => t && !t.rejBy && String(t.when || "").slice(0, 10) === ndStr)
    .sort((a, b) => String(a.when || "").localeCompare(String(b.when || "")));
  if (!todays.length && !test) return { ok: true, sent: 0, empty: true }; // 내일 출장 없음 — 발송 생략(소음 방지). 시험 발송은 없어도 안내를 보냄
  const allow = Array.isArray(cfg.tripReportTo) ? cfg.tripReportTo : ["백동현", "박지순"];
  if (!allow.length) return { ok: true, sent: 0, off: true }; // 명단을 빈 배열로 저장 = 기능 끔
  const ids = Object.keys(users).filter((id) => users[id] && users[id].approved && allow.indexOf(String(users[id].member || "")) >= 0);
  if (!ids.length) return { ok: false, error: "수신자 카톡 미연동/미승인: " + allow.join(", ") };
  const fmt = (v) => { const m = String(v || "").match(/T(\d{2}):(\d{2})/); return m ? (m[1] + ":" + m[2]) : "-"; };
  // 2026-11-30 백동현 요청: 받는 사람마다 **자기 하부 계보 인원(본인 포함)** 출장만 — TRIP_SEE_ALL(백동현)만 전원.
  // 계보 = 팀원 mem.belong + 관리자 admov[이름].belong 재귀(인트라넷 _wkmtTeam과 같은 기준, 총무 제외). 나중에 팀장을 받는 사람에 넣어도 같은 규칙.
  const listFor = (who) => _kkTripsFor(d, who, todays);
  const chunksFor = (list) => {
    const head = (test ? "[시험] " : "") + "[출장보고] 내일 " + ndLbl + " 출장 " + list.length + "건" + (list.length ? " (출장 인원 " + list.length + "명)" : " (출장 없음)");
    const lines = list.map((t, i) => (i + 1) + ". " + (t.m || "-") + " · " + fmt(t.when) + " · " + (t.place || "-") + " · " + (t.reason || "-") + (t.okBy ? " ✔확인" : ""));
    // 텍스트 템플릿 200자 제한 준수 — 줄 단위로 200자 이하 조각으로 나눠 최대 5통(dbassign과 동일 안전 규칙)
    const chunks = [];
    let curTxt = "";
    [head].concat(lines).forEach((ln) => {
      ln = String(ln).slice(0, 190);
      if ((curTxt + (curTxt ? "\n" : "") + ln).length > 200) { if (curTxt) chunks.push(curTxt); curTxt = ln; }
      else curTxt += (curTxt ? "\n" : "") + ln;
    });
    if (curTxt) chunks.push(curTxt);
    return chunks.slice(0, 5);
  };
  const link = KK_SITE;
  let sent = 0, tokChanged = false;
  const results = [];
  for (const id of ids) {
    const u = users[id] || {};
    const nick = u.nick || ("사용자" + String(id).slice(-4));
    const myList = listFor(String(u.member || ""));
    if (!myList.length && !test) { results.push({ nick, ok: true, skip: "하부 인원 내일 출장 없음" }); continue; }
    const sendChunks = chunksFor(myList);
    const t = await _kkAccessToken(cfg, u);
    if (!t.at) {
      if (t.relink) { u.needsRelink = true; tokChanged = true; }
      results.push({ nick, ok: false, err: t.err });
      continue;
    }
    if (t.upd) { Object.assign(u, t.upd); u.needsRelink = false; tokChanged = true; }
    let okAll = true;
    for (const c of sendChunks) {
      const tpl = JSON.stringify({ object_type: "text", text: String(c).slice(0, 200), link: { web_url: link, mobile_web_url: link }, button_title: "인트라넷 열기" });
      const s = await _kkForm("https://kapi.kakao.com/v2/api/talk/memo/default/send", { template_object: tpl }, t.at);
      if (!s.ok) { okAll = false; results.push({ nick, ok: false, err: (s.data.msg || ("전송 실패 " + s.status)) }); break; }
    }
    if (okAll) { sent++; results.push({ nick, ok: true }); }
  }
  if (tokChanged) await KK_TOK().set({ users }, { merge: true }).catch(() => {});
  // 받을 사람 모두 하부 출장이 없어 건너뛴 경우도 성공(재시도 안 함)
  const allSkip = results.length > 0 && results.every((r) => r.skip);
  return { ok: sent > 0 || allSkip, sent, results, empty: allSkip || undefined };
}

// ── 출장보고 (2026-10-27 주말 익일 출장 / 2026-10-30 아침 9시 당일 출장, 사용자 요청) ──
// offsetDays=1: [주말 제외]로 일일보고가 쉬는 토·일에 보고서의 '출장보고 — 익일' 칸(다음날 출장 대상자)만 같은 시각에.
// offsetDays=0: 매일 아침 9시(KST) 그날 출장 인원(trips[].when 날짜가 오늘)을 — 일일보고 자동발송 설정과 독립(restKey만).
// 둘 다 대상자는 일일보고와 같은 cfg.reportTo, 그날 출장이 없으면 보내지 않는다(사용자 요청).
async function _kkTripNextSend() { return _kkTripDaySend(1); }
async function _kkTripTodaySend() { return _kkTripDaySend(0); }
async function _kkTripDaySend(offsetDays) {
  const [cfgSnap, tokSnap, dataSnap] = await Promise.all([KK_CFG().get(), KK_TOK().get(), KK_DATA().get()]);
  const cfg = cfgSnap.exists ? (cfgSnap.data() || {}) : {};
  if (!cfg.restKey) return { ok: false, error: "no restKey" };
  const users = (tokSnap.exists ? (tokSnap.data() || {}) : {}).users || {};
  const d = dataSnap.exists ? (dataSnap.data() || {}) : {};
  const trips = Array.isArray(d.trips) ? d.trips : [];
  const nd = new Date(_kkNow().getTime() + (offsetDays || 0) * 24 * 3600 * 1000);
  const ndStr = nd.getUTCFullYear() + "-" + _kkPad(nd.getUTCMonth() + 1) + "-" + _kkPad(nd.getUTCDate());
  const ndLbl = (nd.getUTCMonth() + 1) + "/" + nd.getUTCDate() + "(" + ["일", "월", "화", "수", "목", "금", "토"][nd.getUTCDay()] + ")";
  const list = trips.filter((t) => t && !t.rejBy && String(t.when || "").slice(0, 10) === ndStr)   // 반려된 출장은 제외(2026-11-02)
    .sort((a, b) => String(a.when || "").localeCompare(String(b.when || "")));   // 시각순
  if (!list.length) return { ok: true, sent: 0, empty: true, n: 0 }; // 그날 출장 없음 — 발송 생략(사용자 요청)
  const allow = Array.isArray(cfg.reportTo) ? cfg.reportTo : KK_REPORT_ADMINS;
  const ids = Object.keys(users).filter((id) => users[id] && users[id].approved && allow.indexOf(String(users[id].member || "")) >= 0);
  if (!ids.length) return { ok: false, error: "발송 대상자 없음(연동·승인 확인)" };
  const hm = (v) => { const m = String(v || "").match(/T(\d{2}):(\d{2})/); return m ? (m[1] + ":" + m[2]) : "-"; };
  // 받는 사람마다 자기 하부 계보 출장만(2026-11-30 백동현 요청 — TRIP_SEE_ALL은 전체)
  const chunksOf = (lst) => {
    const head = "[출장보고] " + (offsetDays ? "익일 " : "오늘 ") + ndLbl + " 출장 " + lst.length + "건" + (offsetDays ? "" : " (출장 인원 " + lst.length + "명)");
    const lines = lst.map((t, i) => (i + 1) + ". " + (t.m || "-") + " · " + hm(t.when) + " · " + (t.place || "-") + " · " + (t.reason || "-") + (t.okBy ? " ✔확인" : ""));
    const chunks = [];
    let curTxt = "";
    [head].concat(lines).forEach((ln) => {
      ln = String(ln).slice(0, 190);
      if ((curTxt + (curTxt ? "\n" : "") + ln).length > 200) { if (curTxt) chunks.push(curTxt); curTxt = ln; }
      else curTxt += (curTxt ? "\n" : "") + ln;
    });
    if (curTxt) chunks.push(curTxt);
    return chunks;
  };
  const link = KK_SITE;
  let sent = 0, tokChanged = false;
  const results = [];
  for (const id of ids) {
    const u = users[id] || {};
    const nick = u.nick || ("사용자" + String(id).slice(-4));
    const myList = _kkTripsFor(d, String(u.member || ""), list);
    if (!myList.length) { results.push({ nick, ok: true, skip: "하부 인원 출장 없음" }); continue; }
    const chunks = chunksOf(myList);
    const t = await _kkAccessToken(cfg, u);
    if (!t.at) {
      if (t.relink) { u.needsRelink = true; tokChanged = true; }
      results.push({ nick, ok: false, err: t.err });
      continue;
    }
    if (t.upd) { Object.assign(u, t.upd); u.needsRelink = false; tokChanged = true; }
    let okAll = true;
    for (const c of chunks.slice(0, 5)) {
      const tpl = JSON.stringify({ object_type: "text", text: String(c).slice(0, 200), link: { web_url: link, mobile_web_url: link }, button_title: "인트라넷 열기" });
      const s = await _kkForm("https://kapi.kakao.com/v2/api/talk/memo/default/send", { template_object: tpl }, t.at);
      if (!s.ok) { okAll = false; results.push({ nick, ok: false, err: (s.data.msg || ("전송 실패 " + s.status)) }); break; }
    }
    if (okAll) { sent++; results.push({ nick, ok: true }); }
  }
  if (tokChanged) await KK_TOK().set({ users }, { merge: true }).catch(() => {});
  const allSkip = results.length > 0 && results.every((r) => r.skip);
  return { ok: sent > 0 || allSkip, sent, results, n: list.length };
}

// ── 주마감·사업계획서 미작성자 보고 (2026-12-08 백동현 요청) ──
// 주마감: 매주 월요일 10:00(KST) — 지난주(월요일 키) 주마감 보고를 안 쓴 사람.
// 사업계획서: 매달 1일 10:00(KST) — 이번 달 사업계획서를 안 낸 사람(제출 원칙 매달 1일).
// 대상은 인트라넷 미작성 알림(_remTarget)과 같은 기준: 작성대상자 명단(wcwriters / bizplan.writers)이 있으면 그 명단,
// 없으면 사용정지 아닌 팀원. 관리자(ADMINS·admov)는 제외. 받는 사람은 REM_REPORT_TO(백동현)만.
const REM_REPORT_TO = ["백동현"];
function _remPlain(n) { return String(n || "").replace(/\s*\(.*\)\s*$/, "").trim(); }
function _remTargets(d, list) {
  const mem = Array.isArray(d.mem) ? d.mem : [];
  const adm = {};
  KK_REPORT_ADMINS.concat(Object.keys(d.admov || {})).forEach((n) => { adm[_remPlain(n)] = 1; });
  const susp = {};
  mem.forEach((m) => { if (m && m.suspended) susp[_remPlain(m.name)] = 1; });
  let names = (Array.isArray(list) && list.length) ? list.map(_remPlain) : mem.filter((m) => m && !m.suspended).map((m) => _remPlain(m.name));
  const seen = {};
  return names.filter((n) => n && !adm[n] && !susp[n] && !seen[n] && (seen[n] = 1));
}
function _remBizYm(s, nowK) {
  if (s && typeof s.ym === "string" && /^\d{4}-\d{2}$/.test(s.ym)) return s.ym;
  const k = new Date((+s.ts || Date.now()) + 9 * 3600 * 1000);
  let y = k.getUTCFullYear(), m = k.getUTCMonth() + 1;
  const fm = s && s.form && +s.form.month;
  if (fm >= 1 && fm <= 12) { if (fm < m - 6) y += 1; else if (fm > m + 6) y -= 1; m = fm; }
  return y + "-" + _kkPad(m);
}
// kind: 'wc' | 'biz'
async function _kkRemSend(kind) {
  const [cfgSnap, tokSnap, dataSnap] = await Promise.all([KK_CFG().get(), KK_TOK().get(), KK_DATA().get()]);
  const cfg = cfgSnap.exists ? (cfgSnap.data() || {}) : {};
  if (!cfg.restKey) return { ok: false, error: "no restKey" };
  const users = (tokSnap.exists ? (tokSnap.data() || {}) : {}).users || {};
  const d = dataSnap.exists ? (dataSnap.data() || {}) : {};
  const now = _kkNow();
  let head, miss, total;
  if (kind === "wc") {
    // 지난주 월요일 키(오늘이 월요일이므로 7일 전)
    const dow = now.getUTCDay(), back = (dow === 0 ? 6 : dow - 1) + 7;
    const pm = new Date(now.getTime() - back * 24 * 3600 * 1000);
    const pk = pm.getUTCFullYear() + "-" + _kkPad(pm.getUTCMonth() + 1) + "-" + _kkPad(pm.getUTCDate());
    const pe = new Date(pm.getTime() + 6 * 24 * 3600 * 1000);
    const tg = _remTargets(d, d.wcwriters);
    const wc = Array.isArray(d.wclose) ? d.wclose : [];
    const done = {};
    wc.forEach((r) => { if (r && r.week === pk) done[_remPlain(r.m)] = 1; });
    miss = tg.filter((n) => !done[n]); total = tg.length;
    head = "[주마감 미작성 보고] " + (pm.getUTCMonth() + 1) + "/" + pm.getUTCDate() + "~" + (pe.getUTCMonth() + 1) + "/" + pe.getUTCDate() + " 주";
  } else {
    const ym = _kkYm();
    const bp = d.bizplan || {};
    const tg = _remTargets(d, bp.writers);
    const done = {};
    (Array.isArray(bp.subs) ? bp.subs : []).forEach((s) => { if (s && _remBizYm(s) === ym) done[_remPlain(s.m)] = 1; });
    miss = tg.filter((n) => !done[n]); total = tg.length;
    head = "[사업계획서 미제출 보고] " + (+ym.slice(5)) + "월 (제출 기한 매월 1일)";
  }
  if (!total) return { ok: true, sent: 0, empty: true };
  const lines = miss.length
    ? ["미작성 " + miss.length + "명 / 대상 " + total + "명", miss.join(", ")]
    : ["대상 " + total + "명 전원 작성 완료 ✔"];
  const chunks = [];
  let cur = "";
  [head].concat(lines).forEach((ln) => {
    // 이름 줄이 길면 쉼표 단위로 나눔
    const parts = [];
    let p = "";
    String(ln).split(", ").forEach((w, i) => {
      const add = (i ? ", " : "") + w;
      if ((p + add).length > 180) { parts.push(p); p = w; } else p += add;
    });
    if (p) parts.push(p);
    parts.forEach((x) => {
      if ((cur + (cur ? "\n" : "") + x).length > 200) { if (cur) chunks.push(cur); cur = x; }
      else cur += (cur ? "\n" : "") + x;
    });
  });
  if (cur) chunks.push(cur);
  const ids = Object.keys(users).filter((id) => users[id] && users[id].approved && REM_REPORT_TO.indexOf(String(users[id].member || "")) >= 0);
  if (!ids.length) return { ok: false, error: "수신자 카톡 미연동/미승인: " + REM_REPORT_TO.join(", ") };
  let sent = 0, tokChanged = false;
  const results = [];
  for (const id of ids) {
    const u = users[id] || {};
    const nick = u.nick || ("사용자" + String(id).slice(-4));
    const t = await _kkAccessToken(cfg, u);
    if (!t.at) { if (t.relink) { u.needsRelink = true; tokChanged = true; } results.push({ nick, ok: false, err: t.err }); continue; }
    if (t.upd) { Object.assign(u, t.upd); u.needsRelink = false; tokChanged = true; }
    let okAll = true;
    for (const c of chunks.slice(0, 5)) {
      const tpl = JSON.stringify({ object_type: "text", text: String(c).slice(0, 200), link: { web_url: KK_SITE, mobile_web_url: KK_SITE }, button_title: "인트라넷 열기" });
      const s = await _kkForm("https://kapi.kakao.com/v2/api/talk/memo/default/send", { template_object: tpl }, t.at);
      if (!s.ok) { okAll = false; results.push({ nick, ok: false, err: (s.data.msg || ("전송 실패 " + s.status)) }); break; }
    }
    if (okAll) { sent++; results.push({ nick, ok: true }); }
  }
  if (tokChanged) await KK_TOK().set({ users }, { merge: true }).catch(() => {});
  return { ok: sent > 0, sent, results, miss: miss.length, total };
}

// /api 의 카카오 액션 분기 처리
async function _kkHandle(body, res) {
  const action = String(body.kakao || "");
  try {
    // 인증 검사: 'link'(카카오 인가코드 자체가 자격 증명이고, 착지 페이지엔 Firebase SDK가 없음) 외
    // 모든 액션은 Firebase ID 토큰(익명 인증 포함)을 검증한다 — 외부에서 curl 로
    // 키 바꿔치기(savekey)·연동 해제(unlink)·스팸 발송(sendnow)을 못 하도록 최소한의 장벽.
    if (action !== "link") {
      try {
        const tk = String(body.idToken || "");
        if (!tk) throw new Error("no token");
        await admin.auth().verifyIdToken(tk);
      } catch (e) {
        res.status(401).json({ error: { message: "인증이 필요합니다. 인트라넷 화면에서 다시 시도하세요." } });
        return;
      }
    }
    if (action === "savekey") {
      const restKey = String(body.restKey || "").trim();
      if (!restKey) { res.status(400).json({ error: { message: "REST API 키를 입력하세요." } }); return; }
      const set = { restKey };
      // 시크릿은 값이 왔을 때만 갱신 — 키만 재저장할 때 기존 시크릿이 조용히 지워지는 것 방지.
      // 삭제하려면 clearSecret:true 를 명시적으로 보낸다.
      const sec = String(body.clientSecret || "").trim();
      if (sec) set.clientSecret = sec;
      else if (body.clearSecret === true) set.clientSecret = "";
      await KK_CFG().set(set, { merge: true });
      res.json({ ok: true });
      return;
    }
    if (action === "savecfg") {
      const sendTime = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(body.sendTime || "")) ? body.sendTime : "18:00";
      await KK_CFG().set({ enabled: !!body.enabled, sendTime, skipWeekend: !!body.skipWeekend }, { merge: true });
      res.json({ ok: true });
      return;
    }
    if (action === "reportto") {
      // 일일보고 발송 대상자 명단 저장 — 이름(member) 배열. 빈 배열이면 아무에게도 발송하지 않는다.
      const listRaw = Array.isArray(body.list)
        ? body.list.map((s) => String(s || "").trim().slice(0, 30)).filter(Boolean).slice(0, 50)
        : null;
      if (!listRaw) { res.status(400).json({ error: { message: "list 배열이 필요합니다." } }); return; }
      const list = Array.from(new Set(listRaw));
      await KK_CFG().set({ reportTo: list, tripReportTo: list }, { merge: true });   // 밤 11시 출장보고도 같은 명단(2026-11-30)
      res.json({ ok: true, reportTo: list });
      return;
    }
    if (action === "authurl") {
      const cfgSnap = await KK_CFG().get();
      const cfg = cfgSnap.exists ? (cfgSnap.data() || {}) : {};
      if (!cfg.restKey) { res.status(400).json({ error: { message: "먼저 REST API 키를 저장하세요." } }); return; }
      // member: 인트라넷 로그인 팀원 이름 — state로 전달해 연동 완료 시 계정에 기록(배정 알림 대상 매칭용)
      const stMember = String(body.member || "").trim().slice(0, 30);
      const url = "https://kauth.kakao.com/oauth/authorize?response_type=code"
        + "&client_id=" + encodeURIComponent(cfg.restKey)
        + "&redirect_uri=" + encodeURIComponent(KK_REDIRECT)
        + "&scope=" + encodeURIComponent("talk_message,profile_nickname")
        + (stMember ? "&state=" + encodeURIComponent(stMember) : "");
      res.json({ ok: true, url });
      return;
    }
    if (action === "link") {
      const code = String(body.code || "");
      if (!code) { res.status(400).json({ error: { message: "인가 코드가 없습니다." } }); return; }
      const cfgSnap = await KK_CFG().get();
      const cfg = cfgSnap.exists ? (cfgSnap.data() || {}) : {};
      if (!cfg.restKey) { res.status(400).json({ error: { message: "REST API 키가 등록되지 않았습니다." } }); return; }
      const t = await _kkForm("https://kauth.kakao.com/oauth/token", {
        grant_type: "authorization_code", client_id: cfg.restKey, client_secret: cfg.clientSecret,
        redirect_uri: KK_REDIRECT, code
      });
      if (!t.ok || !t.data.access_token) {
        res.status(400).json({ error: { message: "카카오 토큰 발급 실패: " + (t.data.error_description || t.data.error || t.status) } });
        return;
      }
      // 메시지 전송 동의(talk_message) 없이 로그인하면 발송이 전부 "insufficient scopes"로 실패한다(2026-10-30 실사고 — 김경태 2계정) —
      //   저장하지 않고 다시 동의하도록 안내(동의 화면에서 "카카오톡 메시지 전송" 체크를 빼면 여기로 온다).
      const scopeStr = String(t.data.scope || "");
      if (scopeStr && !/\btalk_message\b/.test(scopeStr)) {
        res.status(400).json({ error: { message: "카카오 로그인은 됐지만 \"카카오톡 메시지 전송\" 동의가 빠졌습니다. 연동 링크를 다시 열어 동의 화면에서 메시지 전송 항목에 체크한 뒤 [동의하고 계속하기]를 눌러 주세요.", code: "no_talk_scope" } });
        return;
      }
      // 사용자 식별 (닉네임은 profile_nickname 동의 시에만 옴)
      const meR = await fetch("https://kapi.kakao.com/v2/user/me", { headers: { Authorization: "Bearer " + t.data.access_token } });
      const me = await meR.json().catch(() => ({}));
      const kid = String((me && me.id) || "");
      if (!kid) { res.status(400).json({ error: { message: "카카오 사용자 정보 조회 실패" } }); return; }
      const nick = (me.kakao_account && me.kakao_account.profile && me.kakao_account.profile.nickname)
        || (me.properties && me.properties.nickname) || ("사용자" + kid.slice(-4));
      const tokSnap = await KK_TOK().get();
      const users = (tokSnap.exists && (tokSnap.data() || {}).users) || {};
      // 신규 연동은 승인 대기 상태로 — 관리자가 설정 화면에서 [승인]해야 발송 대상이 된다
      // (외부인이 임의로 자기 계정을 수신자로 등록하는 것을 막는 장치. 재연동은 기존 승인 유지)
      const wasApproved = !!(users[kid] && users[kid].approved);
      // 연동 시 인트라넷 팀원 이름(state) 기록 — DB 배정 알림에서 '팀원 이름 → 카카오 계정' 매칭에 사용.
      // 재연동 시 state가 없으면 기존 매핑 유지.
      const memberNm = String(body.state || "").trim().slice(0, 30) || (users[kid] && users[kid].member) || "";
      users[kid] = {
        nick, rt: t.data.refresh_token || (users[kid] && users[kid].rt) || "",
        at: t.data.access_token, atExp: Date.now() + (t.data.expires_in || 21600) * 1000,
        linkedAt: _kkToday(), needsRelink: false, approved: wasApproved, member: memberNm,
        scope: scopeStr,  // 동의 항목 기록(status에서 메시지 동의 여부 표시)
        noMsg: false      // merge 저장이라 명시해야 옛 표식이 지워짐(재연동 뒤에도 배지가 남던 리뷰 지적)
      };
      await KK_TOK().set({ users }, { merge: true });
      res.json({ ok: true, nick, approved: wasApproved });
      return;
    }
    if (action === "approve") {
      const kid = String(body.id || "");
      const tokSnap = await KK_TOK().get();
      const users = (tokSnap.exists && (tokSnap.data() || {}).users) || {};
      if (!users[kid]) { res.status(404).json({ error: { message: "해당 연동 계정이 없습니다." } }); return; }
      users[kid].approved = true;
      await KK_TOK().set({ users }, { merge: true });
      res.json({ ok: true });
      return;
    }
    if (action === "unlink") {
      const kid = String(body.id || "");
      const tokSnap = await KK_TOK().get();
      const users = (tokSnap.exists && (tokSnap.data() || {}).users) || {};
      if (users[kid]) { delete users[kid]; await KK_TOK().set({ users }); }
      res.json({ ok: true });
      return;
    }
    // 백업 바로 실행(확인용 — 10분에 1번만)
    if (action === "backupnow") {
      const bs = await BK_DOC().get();
      const lt = bs.exists ? Number((bs.data() || {}).runTs || 0) : 0;
      if (Date.now() - lt < 10 * 60e3) { res.status(429).json({ ok: false, error: "10분 안에 다시 실행할 수 없습니다" }); return; }
      await BK_DOC().set({ runTs: Date.now() }, { merge: true });
      try {
        const r = await _bkRun();
        await BK_DOC().set({ last: _kkToday() + " " + _kkHm(), ok: true, docs: r.docs, bytes: r.bytes, cols: r.cols, err: "" }, { merge: true });
        const fr = body.files ? await _bkFiles(240e3) : null;
        if (fr) await BK_DOC().set({ files: fr }, { merge: true });
        res.json({ ok: true, result: r, files: fr });
      } catch (e) {
        const msg = String((e && (e.stack || e.message)) || e).slice(0, 900);
        await BK_DOC().set({ last: _kkToday() + " " + _kkHm(), ok: false, err: msg }, { merge: true }).catch(() => {});
        res.status(500).json({ ok: false, error: msg });
      }
      return;
    }
    if (action === "status") {
      const [cfgSnap, tokSnap, bkSnap, alSnap] = await Promise.all([KK_CFG().get(), KK_TOK().get(), BK_DOC().get().catch(() => null), AUTH_LOG().get().catch(() => null)]);
      const al = (alSnap && alSnap.exists) ? (alSnap.data() || {}) : {};
      let lock = null; try { const ls = await LOCK_DOC().get(); lock = ls.exists ? (ls.data() || {}) : { on: false }; } catch (e) {}
      const cfg = cfgSnap.exists ? (cfgSnap.data() || {}) : {};
      const users = (tokSnap.exists && (tokSnap.data() || {}).users) || {};
      const bk = (bkSnap && bkSnap.exists) ? (bkSnap.data() || {}) : {};
      res.json({
        authNew: Object.keys(al).map((k) => ({ nm: al[k].nm || "", t: al[k].t || 0 })),   // 서버 로그인으로 들어온 사람(보안 1단계 전환 확인용)
        lockdown: lock ? { on: !!lock.on, by: lock.by || "", t: lock.t || 0 } : null,
        backup: { last: bk.last || "", ok: !!bk.ok, docs: bk.docs || 0, bytes: bk.bytes || 0, cols: bk.cols || 0, err: bk.err || "", files: bk.files || null },   // 매일 자동 백업 결과(2026-12-29)
        ok: true,
        keySet: !!cfg.restKey,
        keyHint: cfg.restKey ? (String(cfg.restKey).slice(0, 4) + "····" + String(cfg.restKey).slice(-4)) : "",
        enabled: !!cfg.enabled, sendTime: cfg.sendTime || "18:00", skipWeekend: !!cfg.skipWeekend,
        lastSentDate: cfg.lastSentDate || "",
        lastErr: (cfg.lastErr && typeof cfg.lastErr === "object") ? cfg.lastErr : null,   // 자동 발송 실패 기록(2026-12-29 진단용)
        lastTripSentDate: cfg.lastTripSentDate || "", lastTripAmDate: cfg.lastTripAmDate || "", lastTripWkDate: cfg.lastTripWkDate || "",
        reportTo: Array.isArray(cfg.reportTo) ? cfg.reportTo : KK_REPORT_ADMINS,
        users: Object.keys(users).map((id) => ({ id, nick: users[id].nick || "", member: users[id].member || "", linkedAt: users[id].linkedAt || "", needsRelink: !!users[id].needsRelink, approved: !!users[id].approved,
          noMsg: !!(users[id].noMsg || (users[id].scope && !/\btalk_message\b/.test(String(users[id].scope)))) })),
        logs: (cfg.logs || []).slice(0, 31)
      });
      return;
    }
    if (action === "dbassign") {
      // DB 배정 알림 — 배정된 팀원의 카톡(나와의 채팅)으로 배정 내용을 발송.
      //   대상 매칭: 연동 시 기록된 member(팀원 이름) 우선, 없으면 카카오 닉네임 동일 시 폴백.
      //   미연동/미승인 팀원이면 ok:false 로 응답(클라이언트는 콘솔 로그만 — 웹푸시가 별도로 감).
      const member = String(body.member || "").trim();
      if (!member) { res.status(400).json({ error: { message: "member가 없습니다." } }); return; }
      const [cfgSnapA, tokSnapA] = await Promise.all([KK_CFG().get(), KK_TOK().get()]);
      const cfgA = cfgSnapA.exists ? (cfgSnapA.data() || {}) : {};
      const usersA = (tokSnapA.exists && (tokSnapA.data() || {}).users) || {};
      if (!cfgA.restKey) { res.json({ ok: false, error: "REST API 키 미설정" }); return; }
      // 매칭은 연동 시 기록된 member(팀원 이름)로만 — 카카오 닉네임 폴백은 쓰지 않는다
      //   (닉네임은 본인이 아무 이름으로나 바꿀 수 있어 타인 사칭 → 고객 정보 오발송 경로가 됨).
      // 같은 이름 매핑이 2개 이상이면 오발송 위험이므로 발송을 보류하고 관리자 확인을 요구한다.
      const matched = Object.keys(usersA).filter((id) => usersA[id] && usersA[id].approved && String(usersA[id].member || "") === member);
      if (!matched.length) { res.json({ ok: false, error: "카톡 미연동/미승인: " + member }); return; }
      if (matched.length > 1) {
        res.json({ ok: false, error: "'" + member + "' 매핑 계정이 " + matched.length + "개입니다 — 카톡 설정에서 중복 연동을 정리한 뒤 다시 시도하세요." });
        return;
      }
      const kidA = matched[0];
      // 남용 방지: 같은 팀원 대상 10초 간격
      const lda = (cfgA.lastDbAssign && typeof cfgA.lastDbAssign === "object") ? cfgA.lastDbAssign : {};
      if (lda[kidA] && Date.now() - lda[kidA] < 10 * 1000) {
        res.status(429).json({ error: { message: "같은 팀원에게는 10초에 1회만 발송됩니다." } });
        return;
      }
      lda[kidA] = Date.now();
      Object.keys(lda).forEach((k) => { if (Date.now() - lda[k] > 3600 * 1000) delete lda[k]; });
      await KK_CFG().set({ lastDbAssign: lda }, { merge: true }).catch(() => {});

      const uA = usersA[kidA];
      const tA = await _kkAccessToken(cfgA, uA);
      if (!tA.at) {
        if (tA.relink) { uA.needsRelink = true; await KK_TOK().set({ users: usersA }, { merge: true }).catch(() => {}); }
        res.json({ ok: false, error: "토큰 갱신 실패 — 재연동 필요: " + (tA.err || "") });
        return;
      }
      if (tA.upd) { Object.assign(uA, tA.upd); uA.needsRelink = false; await KK_TOK().set({ users: usersA }, { merge: true }).catch(() => {}); }

      // 메시지 구성 — 고객마다 항목 라벨(성함/연락처/생년월일/성별/보험료/통화가능시간/주소) 형식.
      //   카카오 텍스트 템플릿 200자 제한: 고객 블록 단위로 나눠 여러 통 발송(최대 5통, 초과분 생략 안내).
      //   body.items 배열이 오면 "관리자 수동 발송(이번 달 배정 내역 묶음)" 모드.
      const custBlock = (n, i, many) => {
        n = n || {};
        const f = (v, len) => (String(v || "").trim().slice(0, len) || "-");
        const L = [];
        if (many) L.push("[" + (i + 1) + "번 DB]");
        L.push("성함 : " + f(n.name, 20));
        L.push("연락처 : " + f(n.phone, 20));
        L.push("생년월일 : " + f(n.birth, 20));
        L.push("성별 : " + f(n.gender, 4));
        L.push("보험료 : " + f(n.premium, 15));
        L.push("통화가능시간 : " + f(n.calltime, 20));
        L.push("주소 : " + f(n.address, 50));
        return L.join("\n");
      };
      const items = Array.isArray(body.items) ? body.items.slice(0, 10) : null;
      let blocks = [];
      if (items) {
        let totalQ = 0; items.forEach((it) => { totalQ += (+((it || {}).qty) || 0); });
        blocks.push("[DB 배정 내역]\n" + member + "님, 이번 달 배정 내역 " + totalQ + "건입니다.");
        items.forEach((it) => {
          it = it || {};
          blocks.push("▶ 종류 : " + String(it.kind || "-").slice(0, 20) + " (" + String(it.region || "-").slice(0, 10) + ") "
            + (+it.qty || 0) + "건 · " + String(it.src || "현월").slice(0, 10) + " · " + String(it.dt || "").slice(0, 10));
          const ns = Array.isArray(it.notes) ? it.notes.slice(0, 50) : [];
          ns.forEach((n, i) => blocks.push(custBlock(n, i, ns.length > 1)));
        });
      } else {
        const kind = String(body.kind || "-").slice(0, 20);
        const region = String(body.region || "-").slice(0, 10);
        const qty = +body.qty || 0;
        const srcType = String(body.src || "현월").slice(0, 10);
        const dtStr = String(body.dt || "").slice(0, 10);
        const notes = Array.isArray(body.notes) ? body.notes.slice(0, 50) : [];
        blocks.push("[DB 배정]\n" + member + "님, DB " + qty + "건이 배정되었습니다.\n종류 : " + kind + " (" + region + ")\n배정종류 : " + srcType + "\n배정일 : " + dtStr);
        notes.forEach((n, i) => blocks.push(custBlock(n, i, notes.length > 1)));
      }
      // 블록 단위로 200자에 맞춰 묶기
      const msgs = [];
      let curMsg = "";
      for (const bk of blocks) {
        if (!curMsg) curMsg = bk;
        else if ((curMsg + "\n\n" + bk).length > 195) { msgs.push(curMsg); curMsg = bk; }
        else curMsg += "\n\n" + bk;
      }
      if (curMsg) msgs.push(curMsg);
      let cut = false;
      while (msgs.length > 5) { msgs.pop(); cut = true; }
      if (cut) msgs[msgs.length - 1] = msgs[msgs.length - 1].slice(0, 150) + "\n…이하 생략 — 인트라넷에서 확인";
      const linkA = KK_SITE + "/";
      let sentN = 0, lastErr = "";
      for (const msg of msgs) {
        const tplObj = JSON.stringify({
          object_type: "text",
          text: msg.slice(0, 200),
          link: { web_url: linkA, mobile_web_url: linkA },
          button_title: "인트라넷 열기"
        });
        const sr = await _kkForm("https://kapi.kakao.com/v2/api/talk/memo/default/send", { template_object: tplObj }, tA.at);
        if (sr.ok) sentN++;
        else { lastErr = (sr.data && (sr.data.msg || sr.data.error_description)) || ("전송 실패 " + sr.status); break; }
      }
      res.json({ ok: sentN > 0, sent: sentN, total: msgs.length, nick: uA.nick || "", error: lastErr || undefined });
      return;
    }
    if (action === "claimsend") {
      // 보험금 청구파일 카톡 발송 — 요청한 관리자 본인의 '나와의 채팅'으로 청구파일 PDF 링크 발송.
      //   매칭은 dbassign과 동일: 연동 계정의 member(팀원 이름) 정확 일치만, 중복 매핑이면 보류.
      //   카카오 링크 버튼은 등록 도메인만 허용되므로 인트라넷 /?pdf=<StorageURL> 경유로 연다.
      const memberC = String(body.member || "").trim();
      if (!memberC) { res.status(400).json({ error: { message: "member가 없습니다." } }); return; }
      // 서버측 발송 대상 제한: 관리자 명단만 — 익명 토큰만으로 임의 팀원에게 링크를 꽂는 스팸/피싱 차단.
      // (서버가 요청자 신원을 검증할 수 없는 구조적 한계 하에서의 최소 방어 — 버튼도 관리자 전용)
      if (!KK_REPORT_ADMINS.includes(memberC)) {
        res.json({ ok: false, error: "청구파일 카톡 발송은 관리자 계정만 대상이 될 수 있습니다." });
        return;
      }
      const custC = String(body.cust || "").trim().slice(0, 30);
      // 링크는 이 프로젝트 버킷의 claim_packages 경로만 허용 — 타 프로젝트/외부 콘텐츠 링크 차단
      const CLAIM_URL_RE = /^https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/team-tops-intranet\.firebasestorage\.app\/o\/claim_packages%2F/;
      let linksC = Array.isArray(body.links) ? body.links.slice(0, 5) : [];
      linksC = linksC
        .map((l) => ({ ins: String((l || {}).ins || "").slice(0, 30), url: String((l || {}).url || "").slice(0, 2048) }))
        .filter((l) => CLAIM_URL_RE.test(l.url));
      if (!linksC.length) { res.json({ ok: false, error: "발송할 청구파일 링크가 없습니다." }); return; }
      const [cfgSnapC, tokSnapC] = await Promise.all([KK_CFG().get(), KK_TOK().get()]);
      const cfgC = cfgSnapC.exists ? (cfgSnapC.data() || {}) : {};
      const usersCl = (tokSnapC.exists && (tokSnapC.data() || {}).users) || {};
      if (!cfgC.restKey) { res.json({ ok: false, error: "REST API 키 미설정" }); return; }
      const matchedC = Object.keys(usersCl).filter((id) => usersCl[id] && usersCl[id].approved && String(usersCl[id].member || "") === memberC);
      if (!matchedC.length) { res.json({ ok: false, error: "카톡 미연동/미승인: " + memberC + " — DB 정보 [카톡 알림 연동]에서 연동·승인·팀원 지정을 확인하세요." }); return; }
      if (matchedC.length > 1) {
        res.json({ ok: false, error: "'" + memberC + "' 매핑 계정이 " + matchedC.length + "개입니다 — 중복 연동을 정리한 뒤 다시 시도하세요." });
        return;
      }
      const kidC = matchedC[0];
      // 남용 방지: 같은 계정 10초 간격
      const ldc = (cfgC.lastClaimSend && typeof cfgC.lastClaimSend === "object") ? cfgC.lastClaimSend : {};
      if (ldc[kidC] && Date.now() - ldc[kidC] < 10 * 1000) {
        res.status(429).json({ error: { message: "10초에 1회만 발송할 수 있습니다." } });
        return;
      }
      ldc[kidC] = Date.now();
      Object.keys(ldc).forEach((k) => { if (Date.now() - ldc[k] > 3600 * 1000) delete ldc[k]; });
      await KK_CFG().set({ lastClaimSend: ldc }, { merge: true }).catch(() => {});
      const uCl = usersCl[kidC];
      const tCl = await _kkAccessToken(cfgC, uCl);
      if (!tCl.at) {
        if (tCl.relink) { uCl.needsRelink = true; await KK_TOK().set({ users: usersCl }, { merge: true }).catch(() => {}); }
        res.json({ ok: false, error: "토큰 갱신 실패 — 재연동 필요: " + (tCl.err || "") });
        return;
      }
      if (tCl.upd) { Object.assign(uCl, tCl.upd); uCl.needsRelink = false; await KK_TOK().set({ users: usersCl }, { merge: true }).catch(() => {}); }
      let sentC = 0, lastErrC = "";
      for (const l of linksC) {
        const txtC = ("[보험금 청구파일]\n고객 : " + (custC || "-") + "\n보험사 : " + l.ins + "\n청구서류·병원서류가 병합된 PDF입니다. 아래 버튼으로 여세요.").slice(0, 200);
        const openUrl = KK_SITE + "/?pdf=" + encodeURIComponent(l.url);
        const tplCl = JSON.stringify({
          object_type: "text",
          text: txtC,
          link: { web_url: openUrl, mobile_web_url: openUrl },
          button_title: "PDF 열기"
        });
        const sCl = await _kkForm("https://kapi.kakao.com/v2/api/talk/memo/default/send", { template_object: tplCl }, tCl.at);
        if (sCl.ok) sentC++;
        else { lastErrC = (sCl.data && (sCl.data.msg || sCl.data.error_description)) || ("전송 실패 " + sCl.status); break; }
      }
      res.json({ ok: sentC > 0, sent: sentC, total: linksC.length, nick: uCl.nick || "", error: lastErrC || undefined });
      return;
    }
    if (action === "bizsend") {
      // 사업계획서 카톡 발송 (2026-08-03) — 제출된 계획서 화면을 이미지로 캡처해 수신 관리자의
      // '나와의 채팅'으로 발송. 수신자는 관리자 명단으로 서버에서 강제(claimsend와 동일한 스팸 차단).
      const toB = String(body.to || "").trim();
      if (!KK_REPORT_ADMINS.includes(toB)) {
        res.json({ ok: false, error: "사업계획서 카톡 발송은 관리자 계정만 받을 수 있습니다." });
        return;
      }
      let namesB = Array.isArray(body.names) ? body.names.slice(0, 15) : [];
      namesB = [...new Set(namesB.map((n) => String(n || "").trim().slice(0, 30)).filter(Boolean))];
      if (!namesB.length) { res.json({ ok: false, error: "보낼 대상 팀원이 없습니다." }); return; }
      const [cfgSnapB, tokSnapB] = await Promise.all([KK_CFG().get(), KK_TOK().get()]);
      const cfgB = cfgSnapB.exists ? (cfgSnapB.data() || {}) : {};
      const usersB = (tokSnapB.exists && (tokSnapB.data() || {}).users) || {};
      if (!cfgB.restKey) { res.json({ ok: false, error: "REST API 키 미설정" }); return; }
      const matchedB = Object.keys(usersB).filter((id) => usersB[id] && usersB[id].approved && String(usersB[id].member || "") === toB);
      if (!matchedB.length) { res.json({ ok: false, error: "카톡 미연동/미승인: " + toB + " — DB 정보 [카톡 알림 연동]에서 연동·승인·팀원 지정을 확인하세요." }); return; }
      if (matchedB.length > 1) {
        res.json({ ok: false, error: "'" + toB + "' 매핑 계정이 " + matchedB.length + "개입니다 — 중복 연동을 정리한 뒤 다시 시도하세요." });
        return;
      }
      // 전역 30초 간격 — 캡처(헤드리스 크로미움)가 무거워 연타를 막는다
      if (cfgB.lastBizSend && Date.now() - cfgB.lastBizSend < 30 * 1000) {
        res.status(429).json({ error: { message: "30초에 1회만 발송할 수 있습니다. 잠시 후 다시 시도하세요." } });
        return;
      }
      await KK_CFG().set({ lastBizSend: Date.now() }, { merge: true }).catch(() => {});
      const kidB = matchedB[0];
      const uB = usersB[kidB];
      const tB = await _kkAccessToken(cfgB, uB);
      if (!tB.at) {
        if (tB.relink) { uB.needsRelink = true; await KK_TOK().set({ users: usersB }, { merge: true }).catch(() => {}); }
        res.json({ ok: false, error: "토큰 갱신 실패 — 재연동 필요: " + (tB.err || "") });
        return;
      }
      if (tB.upd) { Object.assign(uB, tB.upd); uB.needsRelink = false; await KK_TOK().set({ users: usersB }, { merge: true }).catch(() => {}); }
      let caps = [];
      try { caps = await _bzCaptureAll(namesB); }
      catch (e) {
        res.json({ ok: false, error: "사업계획서 캡처 실패: " + String((e && e.message) || e).slice(0, 150) });
        return;
      }
      const fails = [];
      let sentB = 0, lastErrB = "", cleaned = false;
      for (const cpt of caps) {
        if (!cpt.buf) { fails.push({ name: cpt.name, err: cpt.err || "캡처 실패" }); continue; }
        let imgUrlB = "";
        try { imgUrlB = await _bzUpload(cpt.buf, !cleaned); cleaned = true; }
        catch (e) { fails.push({ name: cpt.name, err: "이미지 업로드 실패" }); continue; }
        const tplB = JSON.stringify({
          object_type: "feed",
          content: {
            title: "📋 사업계획서 — " + cpt.name,
            description: "TEAM TOPS 사업계획서 (" + _kkToday() + " 발송)",
            image_url: imgUrlB,
            link: { web_url: imgUrlB, mobile_web_url: imgUrlB }
          },
          buttons: [{ title: "크게 보기", link: { web_url: imgUrlB, mobile_web_url: imgUrlB } }]
        });
        const sB = await _kkForm("https://kapi.kakao.com/v2/api/talk/memo/default/send", { template_object: tplB }, tB.at);
        if (sB.ok) sentB++;
        else { lastErrB = (sB.data && (sB.data.msg || sB.data.error_description)) || ("전송 실패 " + sB.status); fails.push({ name: cpt.name, err: lastErrB }); }
      }
      res.json({ ok: sentB > 0, sent: sentB, total: namesB.length, fails, nick: uB.nick || "", error: sentB ? undefined : (lastErrB || (fails[0] && fails[0].err) || "발송 실패") });
      return;
    }
    if (action === "setmember") {
      // 연동 계정에 팀원 이름 지정 — 예전 방식(이름 미기록) 연동 계정을 재연동 없이 매핑
      const kidM = String(body.id || "");
      const memberM = String(body.member || "").trim().slice(0, 30);
      const tokSM = await KK_TOK().get();
      const usersM = (tokSM.exists && (tokSM.data() || {}).users) || {};
      if (!usersM[kidM]) { res.status(404).json({ error: { message: "해당 연동 계정이 없습니다." } }); return; }
      usersM[kidM].member = memberM;
      await KK_TOK().set({ users: usersM }, { merge: true });
      res.json({ ok: true, member: memberM });
      return;
    }
    if (action === "rsvsend") {
      // 예약문자발송 [내 카톡으로 보내기] — 로그인한 팀원 본인의 '나와의 채팅'으로 예약 문구(+지도·명함 사진) 발송.
      //   매칭은 dbassign과 동일: 연동 계정의 member(팀원 이름) 정확 일치만, 중복 매핑이면 보류.
      //   사진은 이 프로젝트 버킷의 claim_packages/rsv_cards·rsv_maps 경로만 허용(외부 이미지 주입 차단).
      //   ⚠️ 구조적 한계(dbassign 계열): 서버는 요청자 신원을 검증할 수 없어 익명 토큰으로 다른 팀원 채팅에도 보낼 수 있음 — 10초 간격 상한으로 완화.
      const memberR = String(body.member || "").trim();
      if (!memberR) { res.status(400).json({ error: { message: "member가 없습니다." } }); return; }
      const textR = String(body.text || "").replace(/\r\n/g, "\n").trim().slice(0, 1000);
      if (!textR) { res.json({ ok: false, error: "보낼 문구가 없습니다." }); return; }
      const RSV_IMG_RE = /^https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/team-tops-intranet\.firebasestorage\.app\/o\/claim_packages%2Frsv_(cards|maps|sheets)%2F[^?#\s]+\?alt=media&token=[\w-]+$/;
      // 한 장 모드(2026-09-28, 사용자 요청 — 일일보고서처럼): 문구·지도·명함을 합친 사진 한 장(rsv_sheets)을 카드 1통으로
      const sheetR = (body.sheet && typeof body.sheet === "object") ? {
        u: String(body.sheet.u || "").slice(0, 2048), t: String(body.sheet.t || "예약 안내").slice(0, 40),
        d: String(body.sheet.d || "").slice(0, 60), w: Math.round(+body.sheet.w) || 0, h: Math.round(+body.sheet.h) || 0 } : null;
      const imgsR = (Array.isArray(body.imgs) ? body.imgs.slice(0, 2) : [])
        .map((m) => ({ t: String((m || {}).t || "사진").slice(0, 20), u: String((m || {}).u || "").slice(0, 2048) }))
        .filter((m) => RSV_IMG_RE.test(m.u));
      const [cfgSnapR, tokSnapR] = await Promise.all([KK_CFG().get(), KK_TOK().get()]);
      const cfgR = cfgSnapR.exists ? (cfgSnapR.data() || {}) : {};
      const usersR = (tokSnapR.exists && (tokSnapR.data() || {}).users) || {};
      if (!cfgR.restKey) { res.json({ ok: false, error: "카톡 연동 설정(REST API 키)이 없습니다 — 관리자에게 문의하세요." }); return; }
      const matchedR = Object.keys(usersR).filter((id) => usersR[id] && usersR[id].approved && String(usersR[id].member || "") === memberR);
      if (!matchedR.length) { res.json({ ok: false, error: "카톡 미연동/미승인(" + memberR + ") — DB 정보 [카톡 알림 연동]으로 연동한 뒤 관리자 승인을 받으세요." }); return; }
      if (matchedR.length > 1) { res.json({ ok: false, error: "'" + memberR + "' 매핑 계정이 " + matchedR.length + "개입니다 — 중복 연동을 정리한 뒤 다시 시도하세요." }); return; }
      const kidR = matchedR[0];
      const ldr = (cfgR.lastRsvSend && typeof cfgR.lastRsvSend === "object") ? cfgR.lastRsvSend : {};
      if (ldr[kidR] && Date.now() - ldr[kidR] < 10 * 1000) { res.status(429).json({ error: { message: "10초에 1회만 보낼 수 있습니다." } }); return; }
      // 하루 상한(계정당 60회) — 요청자 신원을 검증할 수 없는 구조에서 스팸 반복 발송량을 묶는다(리뷰 반영)
      const dayR = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
      const dcr = (cfgR.rsvDaily && typeof cfgR.rsvDaily === "object") ? cfgR.rsvDaily : {};
      const dc = (dcr[kidR] && dcr[kidR].d === dayR) ? dcr[kidR] : { d: dayR, n: 0 };
      if (dc.n >= 60) { res.status(429).json({ error: { message: "오늘 보낼 수 있는 횟수(60회)를 넘었습니다." } }); return; }
      dc.n++; dcr[kidR] = dc;
      Object.keys(dcr).forEach((k) => { if (!dcr[k] || dcr[k].d !== dayR) delete dcr[k]; });
      ldr[kidR] = Date.now();
      Object.keys(ldr).forEach((k) => { if (Date.now() - ldr[k] > 3600 * 1000) delete ldr[k]; });
      await KK_CFG().set({ lastRsvSend: ldr, rsvDaily: dcr }, { merge: true }).catch(() => {});
      const uR = usersR[kidR];
      const tR = await _kkAccessToken(cfgR, uR);
      if (!tR.at) {
        if (tR.relink) { uR.needsRelink = true; await KK_TOK().set({ users: usersR }, { merge: true }).catch(() => {}); }
        res.json({ ok: false, error: "토큰 갱신 실패 — 카톡 재연동이 필요합니다." });
        return;
      }
      if (tR.upd) { Object.assign(uR, tR.upd); uR.needsRelink = false; await KK_TOK().set({ users: usersR }, { merge: true }).catch(() => {}); }
      if (sheetR && /%2Frsv_sheets%2F/.test(sheetR.u) && RSV_IMG_RE.test(sheetR.u)) {
        const siteS = KK_SITE + "/";
        const cont = { title: sheetR.t, description: sheetR.d, image_url: sheetR.u, link: { web_url: sheetR.u, mobile_web_url: sheetR.u } };
        if (sheetR.w > 0 && sheetR.h > 0 && sheetR.w <= 4000 && sheetR.h <= 12000) { cont.image_width = sheetR.w; cont.image_height = sheetR.h; }
        const tplS = JSON.stringify({ object_type: "feed", content: cont,
          buttons: [{ title: "크게 보기", link: { web_url: sheetR.u, mobile_web_url: sheetR.u } }, { title: "인트라넷 열기", link: { web_url: siteS, mobile_web_url: siteS } }] });
        const ss = await _kkForm("https://kapi.kakao.com/v2/api/talk/memo/default/send", { template_object: tplS }, tR.at);
        if (ss.ok) res.json({ ok: true, sent: 1, total: 1, textParts: 1, nick: uR.nick || "" });
        else res.json({ ok: false, sent: 0, total: 1, error: _kkErrKo((ss.data && (ss.data.msg || ss.data.error_description)) || ("전송 실패 " + ss.status)) });
        return;
      }
      // 텍스트 템플릿 200자 제한 — 줄 단위로 나눠 최대 5통(긴 줄은 200자 조각으로)
      const partsR = [];
      let curR = "";
      textR.split("\n").forEach((ln) => {
        const pieces = ln.length > 200 ? ln.match(/[\s\S]{1,200}/g) : [ln];
        pieces.forEach((pc) => {
          const nx = curR ? curR + "\n" + pc : pc;
          if (nx.length > 200) { if (curR) partsR.push(curR); curR = pc; }
          else curR = nx;
        });
      });
      if (curR) partsR.push(curR);
      let cutR = false;
      while (partsR.length > 5) { partsR.pop(); cutR = true; }
      if (cutR) partsR[4] = partsR[4].slice(0, 170) + "\n…(이하 생략)";
      const siteR = KK_SITE + "/";
      const msgsR = partsR.map((pc) => JSON.stringify({ object_type: "text", text: pc, link: { web_url: siteR, mobile_web_url: siteR }, button_title: "인트라넷 열기" }));
      imgsR.forEach((m) => msgsR.push(JSON.stringify({
        object_type: "feed",
        content: { title: m.t, description: "예약 안내 첨부", image_url: m.u, link: { web_url: siteR, mobile_web_url: siteR } }
      })));
      let sentR = 0, lastErrR = "";
      for (const tpl of msgsR) {
        const sr = await _kkForm("https://kapi.kakao.com/v2/api/talk/memo/default/send", { template_object: tpl }, tR.at);
        if (sr.ok) sentR++;
        else { lastErrR = _kkErrKo((sr.data && (sr.data.msg || sr.data.error_description)) || ("전송 실패 " + sr.status)); break; }
      }
      // ok=글·사진 전부 도착. 일부만 갔으면 sent/total로 알려 재발송 시 중복을 사용자가 판단하게 한다(리뷰 반영)
      res.json({ ok: sentR >= msgsR.length, sent: sentR, total: msgsR.length, textParts: partsR.length, nick: uR.nick || "", error: lastErrR || (cutR ? "문구가 길어 뒷부분이 생략됨" : undefined) });
      return;
    }
    if (action === "hirasend") {
      // 병력정리 [서류 발급 방법] 카톡 나에게 보내기(2026-11-05, 사용자 요청) — 그 탭의 안내 사진을 본인 '나와의 채팅'으로(사진 1장=카드 1통).
      //   매칭·제한은 rsvsend와 같은 방식(member 정확 일치·승인 계정, 10초 간격·하루 30회). 사진은 이 버킷 hira_guide/ 경로만 허용.
      const memberH = String(body.member || "").trim();
      if (!memberH) { res.status(400).json({ error: { message: "member가 없습니다." } }); return; }
      const HIRA_TABS = { internet: "인터넷 발급 방법", phone: "핸드폰 발급 방법", minor: "미성년자(자녀) 발급 방법" };
      const tabH = String(body.tab || "");
      if (!Object.prototype.hasOwnProperty.call(HIRA_TABS, tabH)) { res.status(400).json({ error: { message: "탭 값이 올바르지 않습니다." } }); return; }
      const HIRA_RE = new RegExp("^https://firebasestorage\\.googleapis\\.com/v0/b/team-tops-intranet\\.firebasestorage\\.app/o/hira_guide%2F" + tabH + "%2F\\d+\\?alt=media&token=[\\w-]+$");
      const imgsH = (Array.isArray(body.imgs) ? body.imgs.slice(0, 15) : []).map((u) => String(u || "").slice(0, 2048)).filter((u) => HIRA_RE.test(u));
      // 묶음 모드(2026-11-05, 사용자 요청 "하나씩 말고 묶어서") — 그 탭 사진을 합친 한 장(hira_guide/sheets/<탭>_<해시>.jpg)을 카드 1통으로
      const SHEET_RE = new RegExp("^https://firebasestorage\\.googleapis\\.com/v0/b/team-tops-intranet\\.firebasestorage\\.app/o/hira_guide%2Fsheets%2F" + tabH + "_[a-z0-9]{1,16}\\.jpg\\?alt=media&token=[\\w-]+$");
      const sheetH = (body.sheet && typeof body.sheet === "object") ? { u: String(body.sheet.u || "").slice(0, 2048), w: Math.round(+body.sheet.w) || 0, h: Math.round(+body.sheet.h) || 0, n: Math.round(+body.sheet.n) || 0 } : null;
      const useSheet = !!(sheetH && SHEET_RE.test(sheetH.u));
      if (!useSheet && !imgsH.length) { res.json({ ok: false, error: "보낼 사진이 없습니다." }); return; }
      const [cfgSnapH, tokSnapH] = await Promise.all([KK_CFG().get(), KK_TOK().get()]);
      const cfgH = cfgSnapH.exists ? (cfgSnapH.data() || {}) : {};
      const usersH = (tokSnapH.exists && (tokSnapH.data() || {}).users) || {};
      if (!cfgH.restKey) { res.json({ ok: false, error: "카톡 연동 설정(REST API 키)이 없습니다 — 관리자에게 문의하세요." }); return; }
      const matchedH = Object.keys(usersH).filter((id) => usersH[id] && usersH[id].approved && String(usersH[id].member || "") === memberH);
      if (!matchedH.length) { res.json({ ok: false, error: "카톡 미연동/미승인(" + memberH + ") — DB 정보 [카톡 알림 연동]으로 연동한 뒤 관리자 승인을 받으세요." }); return; }
      if (matchedH.length > 1) { res.json({ ok: false, error: "'" + memberH + "' 매핑 계정이 " + matchedH.length + "개입니다 — 중복 연동을 정리한 뒤 다시 시도하세요." }); return; }
      const kidH = matchedH[0];
      const ldh = (cfgH.lastHiraSend && typeof cfgH.lastHiraSend === "object") ? cfgH.lastHiraSend : {};
      if (ldh[kidH] && Date.now() - ldh[kidH] < 10 * 1000) { res.status(429).json({ error: { message: "10초에 1회만 보낼 수 있습니다." } }); return; }
      const dayH = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
      const dch = (cfgH.hiraDaily && typeof cfgH.hiraDaily === "object") ? cfgH.hiraDaily : {};
      const dcH = (dch[kidH] && dch[kidH].d === dayH) ? dch[kidH] : { d: dayH, n: 0 };
      if (dcH.n >= 30) { res.status(429).json({ error: { message: "오늘 보낼 수 있는 횟수(30회)를 넘었습니다." } }); return; }
      dcH.n++; dch[kidH] = dcH;
      Object.keys(dch).forEach((k) => { if (!dch[k] || dch[k].d !== dayH) delete dch[k]; });
      ldh[kidH] = Date.now();
      Object.keys(ldh).forEach((k) => { if (Date.now() - ldh[k] > 3600 * 1000) delete ldh[k]; });
      await KK_CFG().set({ lastHiraSend: ldh, hiraDaily: dch }, { merge: true }).catch(() => {});
      const uH = usersH[kidH];
      const tH = await _kkAccessToken(cfgH, uH);
      if (!tH.at) {
        if (tH.relink) { uH.needsRelink = true; await KK_TOK().set({ users: usersH }, { merge: true }).catch(() => {}); }
        res.json({ ok: false, error: "토큰 갱신 실패 — 카톡 재연동이 필요합니다." });
        return;
      }
      if (tH.upd) { Object.assign(uH, tH.upd); uH.needsRelink = false; await KK_TOK().set({ users: usersH }, { merge: true }).catch(() => {}); }
      const nmH = HIRA_TABS[tabH];
      if (useSheet) {
        const contH = { title: "📄 " + nmH + (sheetH.n > 0 ? " (" + sheetH.n + "단계)" : ""), description: "병력정리 서류 발급 안내 — [크게 보기]로 전체 사진", image_url: sheetH.u, link: { web_url: sheetH.u, mobile_web_url: sheetH.u } };
        if (sheetH.w > 0 && sheetH.h > 0 && sheetH.w <= 4000 && sheetH.h <= 12000) { contH.image_width = sheetH.w; contH.image_height = sheetH.h; }
        const tplH = JSON.stringify({ object_type: "feed", content: contH, buttons: [{ title: "크게 보기", link: { web_url: sheetH.u, mobile_web_url: sheetH.u } }] });
        const sh = await _kkForm("https://kapi.kakao.com/v2/api/talk/memo/default/send", { template_object: tplH }, tH.at);
        if (sh.ok) res.json({ ok: true, sent: 1, total: 1, sheet: true, nick: uH.nick || "" });
        else res.json({ ok: false, sent: 0, total: 1, error: _kkErrKo((sh.data && (sh.data.msg || sh.data.error_description)) || ("전송 실패 " + sh.status)) });
        return;
      }
      const msgsH = imgsH.map((u, i) => JSON.stringify({
        object_type: "feed",
        content: { title: "📄 " + nmH + " — STEP " + (i + 1) + "/" + imgsH.length, description: "병력정리 서류 발급 안내", image_url: u, link: { web_url: u, mobile_web_url: u } },
        buttons: [{ title: "크게 보기", link: { web_url: u, mobile_web_url: u } }]
      }));
      let sentH = 0, lastErrH = "";
      for (const tpl of msgsH) {
        const sr = await _kkForm("https://kapi.kakao.com/v2/api/talk/memo/default/send", { template_object: tpl }, tH.at);
        if (sr.ok) sentH++;
        else { lastErrH = _kkErrKo((sr.data && (sr.data.msg || sr.data.error_description)) || ("전송 실패 " + sr.status)); break; }
      }
      res.json({ ok: sentH >= msgsH.length, sent: sentH, total: msgsH.length, nick: uH.nick || "", error: lastErrH || undefined });
      return;
    }
    if (action === "kktest") {
      // 연동 관리 화면 [테스트] — 해당 계정의 카톡으로 간단한 확인 메시지 발송 (보고서 캡처 없음)
      const kidT = String(body.id || "");
      const [cfgS, tokS] = await Promise.all([KK_CFG().get(), KK_TOK().get()]);
      const cfgT = cfgS.exists ? (cfgS.data() || {}) : {};
      const usersT = (tokS.exists && (tokS.data() || {}).users) || {};
      const uT = usersT[kidT];
      if (!uT) { res.status(404).json({ error: { message: "해당 연동 계정이 없습니다." } }); return; }
      if (!uT.approved) { res.status(400).json({ error: { message: "승인 후 테스트할 수 있습니다." } }); return; }
      const ldt = (cfgT.lastKkTest && typeof cfgT.lastKkTest === "object") ? cfgT.lastKkTest : {};
      if (ldt[kidT] && Date.now() - ldt[kidT] < 10 * 1000) {
        res.status(429).json({ error: { message: "같은 계정에는 10초에 1회만 테스트 발송할 수 있습니다." } });
        return;
      }
      ldt[kidT] = Date.now();
      Object.keys(ldt).forEach((k) => { if (Date.now() - ldt[k] > 3600 * 1000) delete ldt[k]; });
      await KK_CFG().set({ lastKkTest: ldt }, { merge: true }).catch(() => {});
      const tT = await _kkAccessToken(cfgT, uT);
      if (!tT.at) {
        if (tT.relink) { uT.needsRelink = true; await KK_TOK().set({ users: usersT }, { merge: true }).catch(() => {}); }
        res.json({ ok: false, error: "토큰 갱신 실패 — 재연동이 필요합니다." });
        return;
      }
      if (tT.upd) { Object.assign(uT, tT.upd); uT.needsRelink = false; await KK_TOK().set({ users: usersT }, { merge: true }).catch(() => {}); }
      const txtT = "[테스트]\n" + (uT.member ? uT.member + "님, " : "") + "TEAM TOPS 인트라넷 카톡 알림이 정상 연결되었습니다.\nDB 배정 시 이 채팅으로 알림이 발송됩니다.";
      const tplT = JSON.stringify({ object_type: "text", text: txtT.slice(0, 200), link: { web_url: KK_SITE + "/", mobile_web_url: KK_SITE + "/" }, button_title: "인트라넷 열기" });
      const sT = await _kkForm("https://kapi.kakao.com/v2/api/talk/memo/default/send", { template_object: tplT }, tT.at);
      if (sT.ok) { if (uT.noMsg) { uT.noMsg = false; await KK_TOK().set({ users: usersT }, { merge: true }).catch(() => {}); } res.json({ ok: true, nick: uT.nick || "" }); }
      else {
        const emsg = (sT.data && (sT.data.msg || sT.data.error_description)) || ("전송 실패 " + sT.status);
        if (/insufficient scopes/i.test(emsg)) { uT.noMsg = true; await KK_TOK().set({ users: usersT }, { merge: true }).catch(() => {}); }   // 메시지 동의 없음 표식 → status에 noMsg
        res.json({ ok: false, error: _kkErrKo(emsg) });
      }
      return;
    }
    if (action === "sendnow") {
      // 수동 발송 남용 방지: 대상(전체/개인)별 최소 1분 간격
      const onlyId = String(body.id || "");
      const rlKey = onlyId ? ("u" + onlyId) : "all";
      const cfgSnap = await KK_CFG().get();
      const cfg = cfgSnap.exists ? (cfgSnap.data() || {}) : {};
      const lm = (cfg.lastManual && typeof cfg.lastManual === "object") ? cfg.lastManual : {};
      if (lm[rlKey] && Date.now() - lm[rlKey] < 60 * 1000) {
        res.status(429).json({ error: { message: "같은 대상에게는 1분에 1회만 테스트 발송할 수 있습니다." } });
        return;
      }
      // 대상별 제한과 별개로 전역 15초 간격 — 여러 대상 연타로 캡처(크로미움)를 무제한 돌리는 것 방지
      if (lm._g && Date.now() - lm._g < 15 * 1000) {
        res.status(429).json({ error: { message: "테스트 발송이 너무 잦습니다. 15초 후 다시 시도하세요." } });
        return;
      }
      lm[rlKey] = Date.now();
      lm._g = Date.now();
      await KK_CFG().set({ lastManual: lm }, { merge: true });
      const r = await _kkSendAll("test", onlyId);
      res.json(r);
      return;
    }
    res.status(400).json({ error: { message: "알 수 없는 kakao 액션: " + action } });
  } catch (e) {
    console.error("kakao action error:", action, e);
    res.status(500).json({ error: { message: String((e && e.message) || e) } });
  }
}

// ── 병력정리 PDF 드라이브 저장 (body.medpdf) ─────────────────
// 클라이언트가 만든 병력정리 HTML을 헤드리스 크로미움으로 진짜 PDF로 변환해
// Apps Script(claimFile)를 통해 {담당자}/병력정리/{고객}/ 폴더에 업로드한다.
// (구글시트 저장을 대체 — gs 서버 코드 변경 불필요)
async function _medPdfHandle(body, res) {
  try {
    // 인증 — kakao 액션과 동일한 최소 장벽 (Firebase ID 토큰)
    try {
      const tk = String(body.idToken || "");
      if (!tk) throw new Error("no token");
      await admin.auth().verifyIdToken(tk);
    } catch (e) { res.status(401).json({ error: { message: "인증이 필요합니다. 인트라넷에서 다시 시도하세요." } }); return; }
    const html = String(body.html || "");
    if (!html) { res.status(400).json({ error: { message: "html이 비어 있습니다." } }); return; }
    if (html.length > 2 * 1024 * 1024) { res.status(400).json({ error: { message: "html이 너무 큽니다." } }); return; }
    let driveHost = "";
    try { const u = new URL(String(body.driveUrl || "")); if (u.protocol === "https:") driveHost = u.hostname; } catch (e) {}
    if (driveHost !== "script.google.com") { res.status(400).json({ error: { message: "잘못된 드라이브 서버 주소" } }); return; }

    // 호출 빈도 제한 — 크로미움 기동(2GiB·최대 60초)이 비싼 작업이라 남용(비용 DoS) 방지.
    // 실사용(분석 저장)은 드문 이벤트라 전역 20초 간격이면 충분. 겹치면 클라이언트가 재시도.
    const rlSnap = await KK_CFG().get();
    const rlCfg = rlSnap.exists ? (rlSnap.data() || {}) : {};
    if (rlCfg.medLastTs && Date.now() - rlCfg.medLastTs < 20 * 1000) {
      res.status(429).json({ error: { message: "PDF 변환은 20초 간격으로만 가능합니다. 잠시 후 자동 재시도됩니다." } });
      return;
    }
    await KK_CFG().set({ medLastTs: Date.now() }, { merge: true });

    // HTML → PDF. 방어 2중: ① 페이지 JS 비활성(스크립트 실행 차단)
    // ② 요청 가로채기 — 웹폰트(구글 폰트)와 data: 외의 모든 외부 리소스 차단
    //    (img/iframe/css url() 등을 통한 내부망·메타데이터 서버 접근(SSRF) 방지)
    const chromium = require("@sparticuz/chromium");
    const puppeteer = require("puppeteer-core");
    const browser = await puppeteer.launch({
      args: [...chromium.args, "--lang=ko-KR"],
      executablePath: await chromium.executablePath(),
      headless: chromium.headless,
      defaultViewport: { width: 900, height: 1200 }
    });
    let pdfB64;
    try {
      const page = await browser.newPage();
      await page.setJavaScriptEnabled(false);
      await page.setRequestInterception(true);
      page.on("request", (req) => {
        try {
          const url = req.url();
          if (url.startsWith("data:") || url === "about:blank" || req.resourceType() === "document") { req.continue(); return; }
          const host = new URL(url).hostname;
          if (host === "fonts.googleapis.com" || host === "fonts.gstatic.com") { req.continue(); return; }
          req.abort();
        } catch (e) { try { req.abort(); } catch (e2) {} }
      });
      await page.setContent(html, { waitUntil: "networkidle0", timeout: 60000 }); // 웹폰트 로딩 대기 포함
      await new Promise((r) => setTimeout(r, 800));
      const pdf = await page.pdf({ format: "A4", printBackground: true, margin: { top: "10mm", bottom: "10mm", left: "8mm", right: "8mm" } });
      pdfB64 = Buffer.from(pdf).toString("base64");
    } finally { await browser.close().catch(() => {}); }

    // Apps Script 웹앱으로 업로드 (기존 claimFile 액션 재사용)
    const r = await fetch(String(body.driveUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "claimFile",
        member: String(body.member || "미지정"),
        folders: ["병력정리", String(body.cust || "(미입력)")],
        filename: String(body.filename || "병력분석.pdf"),
        b64: pdfB64, mime: "application/pdf"
      }),
      redirect: "follow"
    });
    const txt = await r.text();
    let j; try { j = JSON.parse(txt); } catch (e) { j = { raw: txt.slice(0, 300) }; }
    if (j && j.ok) res.json({ ok: true, url: j.url || "" });
    else res.status(500).json({ error: { message: "드라이브 저장 실패: " + ((j && j.error) || (j && j.raw) || r.status) } });
  } catch (e) {
    console.error("medpdf error:", e);
    res.status(500).json({ error: { message: String((e && e.message) || e) } });
  }
}

// 매 5분: 발송 시각 도달 여부 검사 → 하루 1회 자동 발송 (KST)
// ── 시책표 자동 공지 등록 (2026-11-02, 사용자 요청) ─────────────────────────
// 관리자가 회사 프로그램에서 받은 시책표 PDF를 구글드라이브 `TEAM TOPS 자료/{관리자}/시책표 업로드` 폴더에
// 넣어 두면(PC의 Google Drive 데스크톱 앱 폴더), kakaoDaily(5분마다)가 새 PDF를 찾아 공지사항(분류 '시책')으로 바로 등록한다.
// · 드라이브 접근은 기존 앱스크립트 액션(dvList/dvFile/dvMkdir)만 사용 — gs 재배포 불필요.
// · 처리한 파일은 kakao_private/sichaek.done[파일id]에 기록(드라이브 파일은 그대로 둠) — 트랜잭션 선점이라 실행이 겹쳐도 한 번만 등록.
//   읽기·업로드 단계의 일시 오류는 다음 턴 재시도(최대 3회), 공지 기록 단계 이후 실패는 재시도 안 함(중복 방지).
// · 폴더를 처음 볼 때 들어 있던 파일은 기준선으로만 기록(등록 안 함) — 옛 파일 일괄 등록 방지. 이후 넣은 파일은 전부 등록.
// · ⚠️ 수용: 클라이언트는 공지를 배열째 sv로 저장하므로, 서버가 넣은 공지를 아직 못 받은 기기가 공지를 저장하면 덮일 수 있음(nalerts 4장 계열).
// · 원본은 Storage notice_files/ (클라이언트 _uploadNoticeFile과 같은 경로), 공지 목록 tops/data.not 에 arrayUnion으로 추가.
//   열람 시 그림 변환은 클라이언트 _noticePdfInject가 처리(pages 없음).
// ⚠️ 앱스크립트 파일 읽기 상한 6MB(DV_MAX_READ) — 넘으면 등록하지 않고 그 관리자에게 인앱 알림.
const SC_GAS_URL = "https://script.google.com/macros/s/AKfycbwpknpHr2g8xh1C0gP7Bo6fR7PxpCarjTvQuSUys_5DTXMxNkDASGfOkSktDqpjdDU2/exec";   // index.html DRIVE_SYNC_URL과 같은 값
const SC_DIR = "시책표 업로드";
const SC_DOC = () => admin.firestore().collection("kakao_private").doc("sichaek");
async function _scGas(payload) {
  const isJson = (t) => { try { JSON.parse(t); return true; } catch (e) { return false; } };
  const post = async () => (await fetch(SC_GAS_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), redirect: "follow", signal: AbortSignal.timeout(25000) })).text();
  let txt = await post();
  if (!isJson(txt)) { await new Promise((r) => setTimeout(r, 400)); txt = await post(); }   // POST→GET 변환 간헐 실패 흡수(/api/drive 프록시와 같은 이유)
  if (!isJson(txt) && payload.action === "dvList") {
    const qs = Object.keys(payload).map((k) => encodeURIComponent(k) + "=" + encodeURIComponent(String(payload[k]))).join("&");
    try { const g = await (await fetch(SC_GAS_URL + "?" + qs, { redirect: "follow", signal: AbortSignal.timeout(25000) })).text(); if (isJson(g)) txt = g; } catch (e) {}
  }
  if (!isJson(txt)) throw new Error("앱스크립트 응답이 JSON이 아님: " + String(txt).slice(0, 120));
  return JSON.parse(txt);
}
function _scKstStamp() {
  const n = _kkNow();
  return { date: n.getUTCFullYear() + "." + _kkPad(n.getUTCMonth() + 1) + "." + _kkPad(n.getUTCDate()),
    hm: _kkPad(n.getUTCHours()) + ":" + _kkPad(n.getUTCMinutes()) };
}
async function _scAlert(toName, msg) {
  try {
    const a = { id: "a_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8), toRole: null, fromName: "시책표 자동등록", type: "시책표", msg: String(msg), ts: Date.now(), toName: toName };
    await KK_DATA().update({ nalerts: admin.firestore.FieldValue.arrayUnion(a) });
  } catch (e) { console.warn("시책표 알림 실패:", String((e && e.message) || e)); }
}
async function _sichaekScan() {
  const t0 = Date.now();
  const timeLeft = () => Date.now() - t0 < 90000;   // 스캔 전체 90초 예산 — 뒤의 일일보고·출장 발송을 밀지 않게
  const stSnap = await SC_DOC().get();
  const st = stSnap.exists ? (stSnap.data() || {}) : {};
  const mk = st.mk || {}, base = st.base || {};
  const out = [];
  let budget = 5;   // 한 턴에 최대 5건 등록(나머지는 다음 턴)
  // 파일 하나 선점 — 트랜잭션으로 done을 확인하며 표시(두 실행이 겹쳐도 한 번만 등록). 재시도 대기(rt<3, ok 없음)면 다시 잡음
  const claim = (id, info) => admin.firestore().runTransaction(async (tx) => {
    const sn = await tx.get(SC_DOC());
    const d = ((sn.exists ? (sn.data() || {}) : {}).done || {})[id];
    if (d && (d.ok || d.err || d.ing || !(d.rt < 3))) return false;
    tx.set(SC_DOC(), { done: { [id]: Object.assign({ ing: 1, rt: (d && d.rt) || 0, ts: Date.now() }, info) } }, { merge: true });
    return true;
  });
  const PERM = /^(too_large|PDF 파일이 아님|same_name)$/;
  for (const member of KK_REPORT_ADMINS) {
    if (budget <= 0 || !timeLeft()) break;
    if (!mk[member]) {   // 폴더가 없으면 한 번 만들어 둔다(PC 드라이브 앱에서 바로 보이게)
      try {
        const r = await _scGas({ action: "dvMkdir", member, path: "", name: SC_DIR });
        if (r && r.ok) await SC_DOC().set({ mk: { [member]: Date.now() } }, { merge: true });
      } catch (e) { console.warn("시책표 폴더 생성 실패(" + member + "):", String((e && e.message) || e)); }
    }
    let ls;
    try { ls = await _scGas({ action: "dvList", member, path: SC_DIR }); }
    catch (e) { console.warn("시책표 폴더 조회 실패(" + member + "):", String((e && e.message) || e)); continue; }
    if (!ls || !ls.ok || !Array.isArray(ls.files)) continue;
    const pdfs = ls.files.filter((f) => f && f.id && /\.pdf$/i.test(String(f.name || "")));
    // 처음 보는 폴더: 지금 들어 있는 파일은 등록하지 않고 기준선으로만 기록(옛 파일 일괄 등록 방지). 이후 새로 넣은 파일은 수정 시각과 무관하게 등록
    if (!base[member]) {
      const mark = {};
      pdfs.forEach((f) => { mark[f.id] = { ok: 1, base: 1, n: String(f.name).slice(0, 120) }; });
      await SC_DOC().set({ base: { [member]: Date.now() }, done: mark }, { merge: true });
      continue;
    }
    const done = ((await SC_DOC().get()).data() || {}).done || {};
    const nameCnt = {};
    pdfs.forEach((f) => { nameCnt[f.name] = (nameCnt[f.name] || 0) + 1; });
    const todo = pdfs.filter((f) => { const d = done[f.id]; return !d || (!d.ok && !d.err && !d.ing && d.rt < 3); })
      .sort((a, b) => String(a.dt || "").localeCompare(String(b.dt || "")));   // 오래된 것부터 — 공지 순서 유지
    for (const f of todo) {
      if (budget <= 0 || !timeLeft()) break;
      if (!(await claim(f.id, { n: String(f.name).slice(0, 120), by: member }))) continue;
      budget--;
      let stage = "read";
      try {
        // dvFile은 이름으로 첫 파일만 읽으므로 같은 이름이 둘 이상이면 내용이 뒤바뀔 수 있어 등록하지 않음
        if (nameCnt[f.name] > 1) throw new Error("same_name");
        if (+f.size > 6 * 1024 * 1024) throw new Error("too_large");
        const r = await _scGas({ action: "dvFile", member, path: SC_DIR, name: f.name });
        if (!r || !r.ok || !r.data) throw new Error(String((r && r.error) || "파일 읽기 실패"));
        const buf = Buffer.from(String(r.data), "base64");
        if (buf.slice(0, 5).toString() !== "%PDF-") throw new Error("PDF 파일이 아님");
        const crypto = require("crypto");
        const safe = String(f.name).replace(/[^\w.\-가-힣()[\]\s]/g, "_");
        const path = "notice_files/" + Date.now() + "_" + crypto.randomBytes(3).toString("hex") + "/" + safe;
        const token = crypto.randomUUID();
        const bucket = admin.storage().bucket();
        await bucket.file(path).save(buf, { metadata: { contentType: "application/pdf", metadata: { firebaseStorageDownloadTokens: token } } });
        const url = "https://firebasestorage.googleapis.com/v0/b/" + bucket.name + "/o/" + encodeURIComponent(path) + "?alt=media&token=" + token;
        const k = _scKstStamp();
        const title = String(f.name).replace(/\.pdf$/i, "").trim().slice(0, 100) || "시책표";
        const obj = { title, content: "", date: k.date, datetime: k.date + " " + k.hm, author: member,
          files: [{ name: String(f.name), type: "application/pdf", url, path }], trackRead: false,
          nid: "n" + Date.now() + Math.random().toString(36).slice(2, 6), vm: "swipe", cat: "시책", auto: 1 };
        stage = "post";   // 이 뒤의 실패는 등록 여부가 불확실 — 재시도하지 않음(중복 공지 방지)
        await KK_DATA().update({ not: admin.firestore.FieldValue.arrayUnion(obj) });
        await SC_DOC().set({ done: { [f.id]: { ok: 1, ing: admin.firestore.FieldValue.delete(), nid: obj.nid } } }, { merge: true });
        out.push(member + ": " + f.name);
      } catch (e) {
        const em = String((e && e.message) || e);
        const prev = (done[f.id] && done[f.id].rt) || 0;
        const retry = stage === "read" && !PERM.test(em) && prev + 1 < 3;
        console.warn("시책표 등록 실패(" + member + " · " + f.name + (retry ? " · 다음 턴 재시도" : "") + "):", em);
        await SC_DOC().set({ done: { [f.id]: retry
          ? { rt: prev + 1, ing: admin.firestore.FieldValue.delete(), last: em.slice(0, 200) }
          : { err: em.slice(0, 200), ing: admin.firestore.FieldValue.delete() } } }, { merge: true });
        if (!retry) {
          const why = em === "too_large" ? "파일이 6MB보다 커서 자동으로 올릴 수 없습니다. 공지 등록에서 직접 올려 주세요."
            : em === "same_name" ? "폴더에 같은 이름의 PDF가 여러 개 있습니다. 이름을 바꿔 다시 넣어 주세요."
            : em + " — 공지 등록에서 직접 올려 주세요.";
          await _scAlert(member, "시책표 자동등록 실패: " + f.name + " — " + why);
        }
      }
    }
  }
  return out;
}

// 자동 발송 실패 이유를 cfg.lastErr에 남김(2026-12-29 — 12/26부터 자동 발송이 조용히 실패하던 원인 추적용, status로 확인)
async function _kkErrRec(where, x) {
  try {
    const msg = String((x && (x.stack || x.message)) || (typeof x === "string" ? x : JSON.stringify(x))).slice(0, 900);
    await KK_CFG().set({ lastErr: { t: _kkToday() + " " + _kkHm(), where, msg } }, { merge: true });
  } catch (e) {}
}
// ═══════════════════════════════════════════════════════════════
// 매일 자동 백업 (2026-12-29 백동현 요청)
//   - 매일 03:17(KST) Firestore 전체(모든 컬렉션·하위 컬렉션)를 컬렉션마다 gzip JSON으로
//     Storage `backups/YYYY-MM-DD/<컬렉션>.json.gz`에 저장 + manifest.json
//   - backups/ 경로는 storage.rules 기본 차단(클라이언트 읽기·쓰기 불가) — 서버(관리자 SDK)만 접근
//   - BK_KEEP_DAYS일 지난 날짜 폴더는 지움. 결과는 kakao_private/backup 문서({last,ok,docs,bytes,cols,err}) → /api/kakao status의 backup
//   - Storage 파일(사진·PDF)은 복사하지 않음(용량·비용) — 글자 데이터만
//   - 복원: 그 날짜의 json.gz를 받아 문서를 다시 써 넣음(필요할 때 수동 — 자동 복원 없음)
// ═══════════════════════════════════════════════════════════════
const BK_KEEP_DAYS = 30;
const BK_DOC = () => admin.firestore().collection("kakao_private").doc("backup");
function _bkVal(v) {
  if (v === null || v === undefined) return v === undefined ? null : v;
  if (v instanceof admin.firestore.Timestamp) return { __t: "ts", v: v.toDate().toISOString() };
  if (v instanceof admin.firestore.GeoPoint) return { __t: "geo", lat: v.latitude, lng: v.longitude };
  if (v instanceof admin.firestore.DocumentReference) return { __t: "ref", v: v.path };
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return { __t: "bytes", v: Buffer.from(v).toString("base64") };
  if (Array.isArray(v)) return v.map(_bkVal);
  if (typeof v === "object") { const o = {}; Object.keys(v).forEach((k) => { o[k] = _bkVal(v[k]); }); return o; }
  return v;
}
async function _bkCollect(col, out, depth) {
  const snap = await col.get();
  const rows = [];
  snap.docs.forEach((d) => rows.push({ id: d.id, path: d.ref.path, data: _bkVal(d.data()) }));
  out.push({ path: col.path, rows });
  if (depth >= 3) return;
  // 하위 컬렉션 찾기 — 문서 20개씩 동시에(문서가 많은 컬렉션에서 시간 절약)
  for (let i = 0; i < snap.docs.length; i += 20) {
    const lists = await Promise.all(snap.docs.slice(i, i + 20).map((d) => d.ref.listCollections().catch(() => [])));
    for (const subs of lists) for (const sc of subs) await _bkCollect(sc, out, depth + 1);
  }
}
async function _bkRun() {
  const zlib = require("zlib");
  const db = admin.firestore();
  const bucket = admin.storage().bucket();
  const day = _kkToday();
  const t0 = Date.now();
  const cols = await db.listCollections();
  let docs = 0, bytes = 0, files = 0;
  const manifest = { day, at: new Date().toISOString(), cols: [] };
  for (const c of cols) {
    const out = [];
    await _bkCollect(c, out, 0);
    // 최상위 컬렉션 하나 = 파일 하나(그 아래 하위 컬렉션도 같은 파일에 함께)
    const n = out.reduce((a, x) => a + x.rows.length, 0);   // out[0]=최상위 컬렉션, 그 뒤=하위 컬렉션
    const buf = zlib.gzipSync(Buffer.from(JSON.stringify({ v: 1, day, collections: out }), "utf8"));
    await bucket.file("backups/" + day + "/" + c.id.replace(/[^A-Za-z0-9_\-]/g, "_") + ".json.gz")
      .save(buf, { resumable: false, contentType: "application/gzip", metadata: { cacheControl: "no-store" } });
    docs += n; bytes += buf.length; files++;
    manifest.cols.push({ id: c.id, docs: n, gz: buf.length, sub: out.length - 1 });
  }
  manifest.ms = Date.now() - t0;
  await bucket.file("backups/" + day + "/manifest.json").save(Buffer.from(JSON.stringify(manifest, null, 1), "utf8"), { resumable: false, contentType: "application/json" });
  // 오래된 백업 정리 — 폴더 이름(YYYY-MM-DD)으로 판단
  const cut = new Date(Date.now() + 9 * 3600e3 - BK_KEEP_DAYS * 86400e3).toISOString().slice(0, 10);
  let removed = 0;
  try {
    const [all] = await bucket.getFiles({ prefix: "backups/" });
    for (const f of all) {
      const m = /^backups\/(\d{4}-\d{2}-\d{2})\//.exec(f.name);
      if (m && m[1] < cut) { await f.delete().catch(() => {}); removed++; }
    }
  } catch (e) { console.warn("오래된 백업 정리 실패:", String((e && e.message) || e)); }
  return { day, docs, bytes, cols: files, removed };
}
// ── 파일(사진·PDF·녹취 등) 백업 — 2026-12-29 백동현 '전체백업' ──
//   원본 파일을 `backups/files/<원래 경로>`로 서버 안에서 복사(받아 오지 않음). 이미 복사한 파일은
//   목록(backups/files-index.json — {경로:{h:md5,d:지워진 날짜?}})으로 비교해 새로 생기거나 바뀐 것만 복사.
//   원본이 지워져도 복사본은 BK_KEEP_DAYS일 더 보관한 뒤 지움. 한 번에 다 못 하면(시간 예산) 다음 실행이 이어서.
const BK_FILES_IDX = "backups/files-index.json";
async function _bkFiles(budgetMs) {
  const bucket = admin.storage().bucket();
  const t0 = Date.now();
  const day = _kkToday();
  let idx = {};
  try { const [b] = await bucket.file(BK_FILES_IDX).download(); idx = JSON.parse(b.toString("utf8")) || {}; } catch (e) { idx = {}; }
  const [all] = await bucket.getFiles({ autoPaginate: true });
  const live = {};
  const todo = [];
  let total = 0, totalBytes = 0;
  for (const f of all) {
    const n = f.name;
    if (!n || n.startsWith("backups/") || n.endsWith("/")) continue;
    const h = String((f.metadata && f.metadata.md5Hash) || (f.metadata && f.metadata.size) || "");
    live[n] = 1; total++; totalBytes += Number((f.metadata && f.metadata.size) || 0);
    const cur = idx[n];
    if (!cur || cur.h !== h || cur.d) todo.push({ f, n, h });
  }
  let copied = 0, copiedBytes = 0, failed = 0, done = true;
  const saveIdx = () => bucket.file(BK_FILES_IDX).save(Buffer.from(JSON.stringify(idx), "utf8"), { resumable: false, contentType: "application/json" });
  for (let i = 0; i < todo.length; i += 10) {
    if (Date.now() - t0 > budgetMs) { done = false; break; }
    await Promise.all(todo.slice(i, i + 10).map(async (t) => {
      try {
        await t.f.copy(bucket.file("backups/files/" + t.n));
        idx[t.n] = { h: t.h, c: day };
        copied++; copiedBytes += Number((t.f.metadata && t.f.metadata.size) || 0);
      } catch (e) { failed++; console.warn("파일 백업 실패:", t.n, String((e && e.message) || e)); }
    }));
    if (i % 200 === 190) await saveIdx().catch(() => {});
  }
  // 원본이 지워진 파일: 지워진 날짜 기록 → BK_KEEP_DAYS일 지나면 복사본도 지움
  const cut = new Date(Date.now() + 9 * 3600e3 - BK_KEEP_DAYS * 86400e3).toISOString().slice(0, 10);
  let purged = 0;
  for (const n of Object.keys(idx)) {
    if (live[n]) { if (idx[n].d) delete idx[n].d; continue; }
    if (!idx[n].d) { idx[n].d = day; continue; }
    if (idx[n].d < cut) {
      await bucket.file("backups/files/" + n).delete().catch(() => {});
      delete idx[n]; purged++;
    }
  }
  await saveIdx();
  return { files: total, filesBytes: totalBytes, copied, copiedBytes, failed, purged, filesDone: done, left: done ? 0 : todo.length - copied - failed };
}
exports.dailyBackup = onSchedule(
  { schedule: "17 3 * * *", timeZone: "Asia/Seoul", region: "us-central1", memory: "1GiB", timeoutSeconds: 540, retryCount: 2 },
  async () => {
    try {
      const t0 = Date.now();
      const r = await _bkRun();
      await BK_DOC().set({ last: _kkToday() + " " + _kkHm(), ok: true, docs: r.docs, bytes: r.bytes, cols: r.cols, err: "" }, { merge: true });
      const fr = await _bkFiles(Math.max(60e3, 480e3 - (Date.now() - t0)));
      await BK_DOC().set({ files: fr }, { merge: true });
      console.log("자동 백업 완료:", JSON.stringify(r), JSON.stringify(fr));
    } catch (e) {
      const msg = String((e && (e.stack || e.message)) || e).slice(0, 900);
      await BK_DOC().set({ last: _kkToday() + " " + _kkHm(), ok: false, err: msg }, { merge: true }).catch(() => {});
      console.error("자동 백업 실패:", msg);
      throw e;   // 스케줄러 재시도
    }
  }
);

exports.kakaoDaily = onSchedule(
  { schedule: "*/5 * * * *", timeZone: "Asia/Seoul", region: "us-central1", memory: "2GiB", timeoutSeconds: 300 },
  async () => {
    _kkNetBad = false; _kkNetLast = ""; _kkDaily = true;
    try { await _kakaoDailyRun(); } finally { _kkDaily = false; }
    if (_kkNetLast) await _kkErrRec("net", _kkNetLast);   // 일부만 못 받은 경우에도 이유를 남김
    // 여러 번 시도해도 카카오에 연결되지 않으면 이 서버를 끝내고 다음 턴(5분 뒤)은 새 서버에서 — 5분마다 같은 서버가 계속 쓰여
    //   한 번 막히면 재배포할 때까지 며칠씩 실패하던 문제(2026-12-26~30). 실패 표식은 위에서 이미 되돌려 놓았으므로 다음 턴에 다시 보냄.
    if (_kkNetBad) { console.error("카카오 연결 불가 — 서버를 새로 띄우기 위해 종료"); process.exit(1); }
  }
);
async function _kakaoDailyRun() {
    const cfgSnap = await KK_CFG().get();
    const cfg = cfgSnap.exists ? (cfgSnap.data() || {}) : {};
    const today = _kkToday();
    // ── 받는 사람 명단 1회 옮겨 적기 (2026-11-30 백동현 요청 — 하부 계보 실적보고·출장보고 7명) ──
    // 그 뒤로는 설정 화면 [+ 추가]/[빼기](reportTo)로 바꿀 수 있게 표식(teamRptMig)을 남김. 밤 11시 출장보고(tripReportTo)도 같은 명단.
    if (cfg.teamRptMig !== 1) {
      try {
        await KK_CFG().set({ reportTo: KK_TEAM_RCPT.slice(), tripReportTo: KK_TEAM_RCPT.slice(), teamRptMig: 1 }, { merge: true });
        cfg.reportTo = KK_TEAM_RCPT.slice(); cfg.tripReportTo = KK_TEAM_RCPT.slice(); cfg.teamRptMig = 1;
        console.log("발송 대상자 명단 옮겨 적음:", KK_TEAM_RCPT.join(", "));
      } catch (e) { console.warn("발송 대상자 명단 옮겨 적기 실패(다음 턴 재시도):", String((e && e.message) || e)); }
    }
    // ── 매일 밤 하루 마감 스냅샷 기록 (발송 여부·주말 제외 설정과 무관) ──
    // 주말·공휴일에도 그날 상태를 기록해 두어야 "오늘 반영 실적"이 항상
    // "어제 마감 대비 오늘 등록분"으로 정확히 잡힌다 (여러 날 합산 문제 방지)
    if (_kkHm() >= "23:30" && cfg.lastSnapDate !== today) {
      try {
        const rec = await _kkRecordSnapshot();
        // 실제 저장이 성공했을 때만 완료 처리 — 실패면 다음 5분 턴에 재시도 (자정 전 6회 기회)
        if (rec.wrote) await KK_CFG().set({ lastSnapDate: today }, { merge: true });
      } catch (e) { console.warn("마감 스냅샷 기록 실패(다음 턴 재시도):", String((e && e.message) || e)); }
    }
    // ── 출장 리스트 시험 발송 요청 처리 (tops/tripreq.ts — 클라이언트/운영자가 기록, 5분 내 반영·1회만) ──
    // ⚠️ tops/*는 익명 인증으로도 쓸 수 있어(firestore.rules 구조적 한계) 표식만으로 무한 발송을
    //    유발할 수 있으므로, 서버에서 하루 2회 상한을 강제한다(2026-08-11 리뷰 — 스팸 억제).
    if (cfg.restKey) {
      try {
        const reqSnap = await admin.firestore().collection("tops").doc("tripreq").get();
        const reqTs = reqSnap.exists ? (+(reqSnap.data() || {}).ts || 0) : 0;
        if (reqTs && String(reqTs) !== String(cfg.lastTripTestTs || "") && Date.now() - reqTs < 30 * 60 * 1000) {
          const cntToday = (cfg.tripTestDate === today) ? (+cfg.tripTestCnt || 0) : 0;
          // 소진 처리(중복 발송 방지)와 일일 카운트를 먼저 기록 — 상한 초과 요청도 '소진'되어 재시도로 못 쓰게 함
          await KK_CFG().set({ lastTripTestTs: String(reqTs), tripTestDate: today, tripTestCnt: cntToday + 1 }, { merge: true });
          if (cntToday >= 2) {
            console.warn("출장 리스트 시험 발송 상한 초과(하루 2회) — 무시:", reqTs);
          } else {
            const trT = await _kkTripSend(true);
            console.log("출장 리스트 시험 발송:", JSON.stringify(trT.results || trT.error || trT));
          }
        }
      } catch (e) { console.warn("출장 시험 발송 처리 실패:", String((e && e.message) || e)); }
    }
    // ── 밤 11시 출장 신청 리스트 발송 (2026-08-11) — 일일보고 자동발송 설정과 독립 ──
    if (_kkHm() >= "23:00" && cfg.lastTripSentDate !== today && cfg.restKey) {
      // 중복 방지: 먼저 오늘 날짜 기록, 총 실패 시 되돌려 다음 5분 턴에 재시도(자정 전까지)
      await KK_CFG().set({ lastTripSentDate: today }, { merge: true });
      let tr;
      try { tr = await _kkTripSend(); }
      catch (e) { tr = { ok: false, error: String((e && (e.stack || e.message)) || e) }; }
      if (!tr.ok) {
        await _kkErrRec("trip23", tr.results || tr.error);
        console.warn("출장 리스트 발송 실패 — 다음 턴 재시도:", JSON.stringify(tr.results || tr.error));
        await KK_CFG().set({ lastTripSentDate: "" }, { merge: true });
      } else {
        console.log("출장 리스트 발송:", tr.empty ? "내일 출장 없음(생략)" : tr.off ? "명단 비움(끔)" : (tr.sent + "명"));
      }
    }
    // ── 아침 9시 당일 출장 인원 보고 (2026-10-30, 사용자 요청) — 일일보고 자동발송 설정과 독립, 대상자는 reportTo ──
    if (_kkHm() >= "09:00" && cfg.lastTripAmDate !== today && cfg.restKey) {
      await KK_CFG().set({ lastTripAmDate: today }, { merge: true });   // 중복 방지 먼저 기록, 실패 시 되돌려 다음 턴 재시도
      let am;
      try { am = await _kkTripTodaySend(); }
      catch (e) { am = { ok: false, error: String((e && (e.stack || e.message)) || e) }; }
      if (!am.ok) {
        await _kkErrRec("trip09", am.results || am.error);
        console.warn("아침 출장 인원 보고 실패 — 다음 턴 재시도:", JSON.stringify(am.results || am.error));
        await KK_CFG().set({ lastTripAmDate: "" }, { merge: true });
      } else {
        console.log("아침 출장 인원 보고:", am.empty ? "오늘 출장 없음(생략)" : (am.sent + "명 · 오늘 " + am.n + "건"));
      }
    }
    // ── 주마감(월요일)·사업계획서(매월 1일) 미작성자 보고 — 오전 10시, 백동현에게 (2026-12-08) ──
    if (_kkHm() >= "10:00" && cfg.restKey) {
      const nk = _kkNow();
      const jobs = [];
      if (nk.getUTCDay() === 1 && cfg.lastWcRemDate !== today) jobs.push(["wc", "lastWcRemDate", today]);
      if (nk.getUTCDate() === 1 && cfg.lastBizRemYm !== _kkYm()) jobs.push(["biz", "lastBizRemYm", _kkYm()]);
      for (const [kind, key, val] of jobs) {
        await KK_CFG().set({ [key]: val }, { merge: true });
        let rr;
        try { rr = await _kkRemSend(kind); }
        catch (e) { rr = { ok: false, error: String((e && e.message) || e) }; }
        if (!rr.ok) {
          console.warn("미작성 보고(" + kind + ") 실패 — 다음 턴 재시도:", JSON.stringify(rr.results || rr.error));
          if (_kkHm() < "23:00") await KK_CFG().set({ [key]: "" }, { merge: true });
        } else {
          console.log("미작성 보고(" + kind + "):", rr.empty ? "대상 없음" : ("미작성 " + rr.miss + "/" + rr.total));
        }
      }
    }
    // ── 카톡 연동 유지(하루 1회, 새벽 4시 이후) ──
    if (_kkHm() >= "04:00" && cfg.lastKeepDate !== today && cfg.restKey) {
      await KK_CFG().set({ lastKeepDate: today }, { merge: true });
      try { const ka = await _kkKeepAlive(); if (ka.n) console.log("카톡 연동 유지:", ka.out.join(", ")); }
      catch (e) { console.warn("카톡 연동 유지 실패:", String((e && e.message) || e)); }
    }
    // ── 시책표 자동 공지 등록 (2026-11-02) — 07~23시에만, 다른 발송과 독립 ──
    if (_kkHm() >= "07:00" && _kkHm() < "23:00") {
      try { const sc = await _sichaekScan(); if (sc.length) console.log("시책표 공지 등록:", sc.join(", ")); }
      catch (e) { console.warn("시책표 자동등록 실패:", String((e && e.message) || e)); }
    }
    // ── 이하 자동 발송 ──
    if (!cfg.enabled || !cfg.restKey) return;
    if (cfg.lastSentDate === today) return;                 // 오늘 이미 발송함
    if (_kkHm() < (cfg.sendTime || "18:00")) return;        // 아직 발송 시각 전
    if (cfg.skipWeekend) {
      const day = _kkNow().getUTCDay();
      if (day === 0 || day === 6) {
        // 주말: 일일보고는 쉬고 출장보고(익일 출장)만 발송 — 일일보고와 따로 하루 1회 표식(lastTripWkDate)
        if (cfg.lastTripWkDate === today) return;
        await KK_CFG().set({ lastTripWkDate: today }, { merge: true });
        let w;
        try { w = await _kkTripNextSend(); }
        catch (e) { w = { ok: false, error: String((e && (e.stack || e.message)) || e) }; }
        if (!w.ok) {
          await _kkErrRec("tripWk", w.results || w.error);
          console.warn("주말 출장보고 발송 실패 — 다음 턴 재시도:", JSON.stringify(w.results || w.error));
          await KK_CFG().set({ lastTripWkDate: "" }, { merge: true });
        } else {
          console.log("주말 출장보고:", w.empty ? "익일 출장 없음(생략)" : (w.sent + "명 · 익일 " + w.n + "건"));
        }
        return;
      }
    }
    // 중복 발송 방지를 위해 먼저 오늘 날짜를 기록하고, 실패(예외 포함) 시 되돌려 다음 턴에 재시도
    await KK_CFG().set({ lastSentDate: today }, { merge: true });
    let r;
    try { r = await _kkSendAll("auto"); }
    catch (e) { r = { ok: false, error: String((e && (e.stack || e.message)) || e) }; }
    if (!r.ok) {
      await _kkErrRec("daily", r.results || r.error);
      console.warn("kakaoDaily 전원 발송 실패 — 다음 턴에 재시도:", JSON.stringify(r.results || r.error));
      await KK_CFG().set({ lastSentDate: "" }, { merge: true });
    } else {
      console.log("kakaoDaily 발송 완료:", r.sent + "명");
    }
}

// Firebase 시크릿에 저장한 API 키
//   설정: firebase functions:secrets:set ANTHROPIC_API_KEY (Claude 키)
// Gemini 키는 Secret Manager가 아니라 **GitHub 저장소 Secrets(GEMINI_API_KEY)** 로 관리 —
//   배포 워크플로가 functions/.env 로 주입해 process.env.GEMINI_API_KEY 로 읽힌다.
// ⚠️ defineSecret("GEMINI_API_KEY")로 바인딩하지 말 것 — Secret Manager에 키가 없으면
//    CI 배포가 값 입력 프롬프트에서 멈춰 실패한다(2026-08-13 실사고).
const ANTHROPIC_API_KEY = defineSecret("ANTHROPIC_API_KEY");

// ── 네이버 Static Map 중계 (예약문자발송 지도 이미지 — 2026-09-26) ─────────────
//   Client Secret(NCP_MAP_KEY)은 브라우저에 두면 안 되므로 서버가 대신 받아 base64로 돌려준다.
//   키는 GitHub Secrets NCP_MAP_KEY → 배포 워크플로가 functions/.env로 주입(GEMINI_API_KEY와 같은 방식, defineSecret 금지).
//   Client ID는 공개 값(웹 SDK에도 들어감)이라 기본값을 둔다. 좌표는 한반도 범위만, 분당 30회 상한(무료 이용량 보호).
const _smHits = [];
async function _staticMapHandle(body, res) {
  const id = process.env.NCP_MAP_KEY_ID || "rnavzrwrfk";
  const key = process.env.NCP_MAP_KEY || "";
  if (!key) { res.status(200).json({ error: { message: "서버에 네이버 지도 키(NCP_MAP_KEY)가 설정되지 않았습니다" } }); return; }
  const lat = Number(body.lat), lng = Number(body.lng);
  if (!isFinite(lat) || !isFinite(lng) || lat < 33 || lat > 39.5 || lng < 124 || lng > 132.5) {
    res.status(400).json({ error: { message: "좌표가 올바르지 않습니다" } }); return;
  }
  const now = Date.now();
  while (_smHits.length && now - _smHits[0] > 60000) _smHits.shift();
  if (_smHits.length >= 30) { res.status(429).json({ error: { message: "잠시 후 다시 시도해 주세요" } }); return; }
  _smHits.push(now);
  const c = lng.toFixed(6) + "," + lat.toFixed(6);
  const qs = "w=640&h=400&scale=2&level=16&format=jpg&center=" + encodeURIComponent(c) +
    "&markers=" + encodeURIComponent("type:d|size:mid|pos:" + lng.toFixed(6) + " " + lat.toFixed(6));
  // 신규(2025~) 게이트웨이 → 구 게이트웨이 순으로 시도(콘솔 세대에 따라 한쪽만 열려 있음)
  const hosts = ["https://maps.apigw.ntruss.com/map-static/v2/raster", "https://naveropenapi.apigw.ntruss.com/map-static/v2/raster"];
  let last = "";
  for (const h of hosts) {
    try {
      const r = await fetch(h + "?" + qs, { headers: { "x-ncp-apigw-api-key-id": id, "x-ncp-apigw-api-key": key } });
      const ct = String(r.headers.get("content-type") || "");
      if (r.ok && /^image\//.test(ct)) {
        const buf = Buffer.from(await r.arrayBuffer());
        res.status(200).json({ ok: 1, mime: ct.split(";")[0], b64: buf.toString("base64") });
        return;
      }
      last = "HTTP " + r.status + " " + (await r.text()).slice(0, 160);
    } catch (e) { last = String((e && e.message) || e); }
  }
  res.status(200).json({ error: { message: "네이버 Static Map 응답 실패 — " + last } });
}

// 예약문자발송 — 주소 → 좌표(네이버 Geocoding). 브라우저 Maps JS의 geocoder 하위 모듈이 늦게/안 불러와져
//   "Cannot read properties of undefined (reading 'geocode')"로 지도가 안 뜨던 실사고(2026-09-28) — 서버에서 먼저 찾는다.
const _gcHits = [];
async function _geocodeHandle(body, res) {
  const id = process.env.NCP_MAP_KEY_ID || "rnavzrwrfk";
  const key = process.env.NCP_MAP_KEY || "";
  if (!key) { res.status(200).json({ error: { message: "서버에 네이버 지도 키(NCP_MAP_KEY)가 설정되지 않았습니다" } }); return; }
  const q = String(body.q || "").trim().slice(0, 80);
  if (!q) { res.status(400).json({ error: { message: "주소가 없습니다" } }); return; }
  const now = Date.now();
  while (_gcHits.length && now - _gcHits[0] > 60000) _gcHits.shift();
  if (_gcHits.length >= 60) { res.status(429).json({ error: { message: "잠시 후 다시 시도해 주세요" } }); return; }
  _gcHits.push(now);
  const hosts = ["https://maps.apigw.ntruss.com/map-geocode/v2/geocode", "https://naveropenapi.apigw.ntruss.com/map-geocode/v2/geocode"];
  let last = "";
  for (const h of hosts) {
    try {
      const r = await fetch(h + "?query=" + encodeURIComponent(q), { headers: { "x-ncp-apigw-api-key-id": id, "x-ncp-apigw-api-key": key, "Accept": "application/json" } });
      const txt = await r.text();
      let j = null; try { j = JSON.parse(txt); } catch (e) { j = null; }
      if (r.ok && j && String(j.status || "").toUpperCase() === "OK") {
        const a = Array.isArray(j.addresses) ? j.addresses : [];
        const hit = a.length ? { lat: +a[0].y, lng: +a[0].x, addr: a[0].roadAddress || a[0].jibunAddress || q } : null;
        res.status(200).json({ ok: 1, hit: (hit && isFinite(hit.lat) && isFinite(hit.lng)) ? hit : null });
        return;
      }
      last = "HTTP " + r.status + " " + txt.slice(0, 160);
    } catch (e) { last = String((e && e.message) || e); }
  }
  res.status(200).json({ error: { message: "네이버 주소 검색 응답 실패 — " + last } });
}

// 예약문자발송 — [문자 바로 보내기] (2026-09-28, 사용자 선택: 솔라피 · 요금은 대표 계정 하나 · 발신번호는 팀원 각자 번호 · 글 + 지도·명함 사진 MMS)
//   솔라피(SOLAPI) REST v4. 키는 GitHub Secrets → .env: SOLAPI_API_KEY / SOLAPI_API_SECRET (대표 계정 하나 — 모든 발송 요금이 이 계정 충전금에서 차감).
//   ⚠️ 발신번호는 클라이언트 값을 믿지 않고 서버가 tops/auth 구성원 명단(code→hp, 없으면 이름이 1명일 때만)에서 찾는다 — 남의 번호로 보내기 차단.
//   발신번호는 솔라피 콘솔 [발신번호]에 등록(본인 인증 또는 타인 번호 위임)된 번호만 발송된다. 남용 방지: 발신번호당 10초 간격·하루 100건, 전체 하루 500건.
async function _rsvSmsHandle(body, res) {
  let uid = "";
  try {
    const tk = String(body.idToken || "");
    if (!tk) throw new Error("no token");
    uid = (await admin.auth().verifyIdToken(tk)).uid || "";
  } catch (e) { res.status(401).json({ error: { message: "인증이 필요합니다. 인트라넷 화면에서 다시 시도하세요." } }); return; }
  const ak = process.env.SOLAPI_API_KEY || "", sk = process.env.SOLAPI_API_SECRET || "";
  if (!ak || !sk) { res.json({ ok: false, error: "문자 발송 설정이 아직 없습니다(SOLAPI_API_KEY·SOLAPI_API_SECRET) — 관리자에게 문의하세요." }); return; }
  const key = String(body.key || ""), nm = String(body.name || "").trim();
  const to = String(body.to || "").replace(/\D/g, "");
  if (!/^01[016789]\d{7,8}$/.test(to)) { res.json({ ok: false, error: "받는 사람 휴대폰 번호가 올바르지 않습니다." }); return; }
  const text = String(body.text || "").replace(/\r\n/g, "\n").trim();
  if (!text) { res.json({ ok: false, error: "보낼 문구가 없습니다." }); return; }
  let bytes = 0; for (const ch of text) bytes += (ch.charCodeAt(0) > 127 ? 2 : 1);
  if (bytes > 2000) { res.json({ ok: false, error: "문구가 너무 깁니다(2,000바이트 초과 — 한글 약 1,000자)." }); return; }
  let img = String(body.img || "");
  if (img) {
    img = img.replace(/^data:image\/jpe?g;base64,/, "");
    if (!/^[A-Za-z0-9+/=]+$/.test(img) || img.length > 273066) { res.json({ ok: false, error: "첨부 사진이 올바르지 않거나 200KB를 넘습니다." }); return; }
  }
  // 발신번호 = 구성원 명단의 본인 번호(서버 조회)
  const authSnap = await admin.firestore().collection("tops").doc("auth").get();
  const memList = (authSnap.exists && Array.isArray((authSnap.data() || {}).mem)) ? authSnap.data().mem : [];
  let me = null;
  if (/^c_/.test(key)) me = memList.find((m) => m && String(m.code || "") === key.slice(2)) || null;
  if (!me && nm) { const byName = memList.filter((m) => m && String(m.name || "") === nm); if (byName.length === 1) me = byName[0]; }
  // 관리자 계정(ADMINS)은 구성원 명단에 없다 — 인트라넷에서 관리자가 입력한 admov[이름].phone(tops/data)을 쓴다(2026-09-28 v-11).
  //   문서 전체를 읽지 않게 admov 필드만 select. 이름은 관리자 3인으로 제한(별칭 '이영현 총무' 포함).
  const ADM_KEYS = { "백동현": ["백동현"], "박지순": ["박지순"], "이영현": ["이영현", "이영현 총무"] };
  if (!me && nm && /^n_/.test(key) && ADM_KEYS[nm]) {
    try {
      const qs = await admin.firestore().collection("tops").where(admin.firestore.FieldPath.documentId(), "==", "data").select("admov").get();
      const av = (!qs.empty && (qs.docs[0].data() || {}).admov) || {};
      for (const k of ADM_KEYS[nm]) { const ph = av[k] && av[k].phone; if (ph) { me = { name: nm, hp: String(ph) }; break; } }
    } catch (e) { console.warn("admov 조회 실패", e); }
  }
  // 보충: GitHub Secrets SOLAPI_FROM_MAP("이름:번호;이름:번호") — 선택 설정
  if (!me && nm && /^n_/.test(key)) {
    String(process.env.SOLAPI_FROM_MAP || "").split(/[;,\n]/).forEach((pair) => {
      const i = pair.indexOf(":"); if (i < 0) return;
      if (pair.slice(0, i).trim() === nm) me = { name: nm, hp: pair.slice(i + 1).trim() };
    });
  }
  if (!me) { res.json({ ok: false, error: "구성원 명단에서 내 번호를 찾지 못했습니다 — 팀원은 구성원 관리에 휴대폰 번호를, 관리자는 예약문자발송 [설정]의 \"관리자 발신번호\"에 번호를 입력하세요." }); return; }
  if (me.sus) { res.json({ ok: false, error: "사용 정지된 계정입니다." }); return; }
  const from = String(me.hp || "").replace(/\D/g, "");
  if (!/^01[016789]\d{7,8}$/.test(from)) { res.json({ ok: false, error: "구성원 관리에 내 휴대폰 번호가 없거나 휴대폰 번호가 아닙니다 — 번호를 등록해야 발신번호로 쓸 수 있습니다." }); return; }
  // 남용 방지 카운터(서버 전용 문서 — 규칙상 클라이언트 접근 불가)
  const dayK = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  const cref = admin.firestore().collection("kakao_private").doc("smscnt");
  const lim = await admin.firestore().runTransaction(async (t) => {
    const d = (await t.get(cref)).data() || {};
    const day = (d.day === dayK) ? d : { day: dayK, all: 0, by: {}, last: {} };
    day.by = day.by || {}; day.last = day.last || {};
    if (day.last[from] && Date.now() - day.last[from] < 10000) return "10초에 1건만 보낼 수 있습니다.";
    if ((day.by[from] || 0) >= 100) return "오늘 보낼 수 있는 건수(100건)를 넘었습니다.";
    if ((day.all || 0) >= 500) return "오늘 팀 전체 발송 한도(500건)를 넘었습니다 — 관리자에게 문의하세요.";
    day.by[from] = (day.by[from] || 0) + 1; day.all = (day.all || 0) + 1; day.last[from] = Date.now();
    t.set(cref, day);
    return "";
  }).catch((e) => "발송 한도 확인 실패: " + String((e && e.message) || e));
  if (lim) { res.status(429).json({ error: { message: lim } }); return; }
  const crypto = require("crypto");
  const call = async (path, payload) => {
    const date = new Date().toISOString(), salt = crypto.randomBytes(16).toString("hex");
    const sig = crypto.createHmac("sha256", sk).update(date + salt).digest("hex");
    const r = await fetch("https://api.solapi.com" + path, { method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": "HMAC-SHA256 apiKey=" + ak + ", date=" + date + ", salt=" + salt + ", signature=" + sig },
      body: JSON.stringify(payload) });
    const txt = await r.text(); let j = null; try { j = JSON.parse(txt); } catch (e) { j = null; }
    return { ok: r.ok, status: r.status, j, txt };
  };
  // 감사 기록(서버 전용 컬렉션 — 규칙상 클라이언트 접근 불가): 실제 요청 세션 uid를 남겨 사고 시 추적(리뷰 반영). 받는 번호는 뒤 4자리만.
  const audit = (ok, info) => admin.firestore().collection("kakao_private").doc("smslog").collection("items")
    .add({ ts: Date.now(), uid, key, name: nm, from, to: "***" + to.slice(-4), ok: !!ok, info: String(info || "").slice(0, 200) })
    .catch((e) => console.warn("smslog 기록 실패", e));
  const why = (x) => String((x.j && (x.j.errorMessage || x.j.statusMessage || x.j.errorCode)) || x.txt || "").slice(0, 200);
  try {
    let imageId = "";
    if (img) {
      const up = await call("/storage/v1/files", { file: img, type: "MMS", name: "reservation.jpg" });
      if (!up.ok || !up.j || !up.j.fileId) { audit(false, "upload " + up.status); res.json({ ok: false, error: "사진 첨부 실패 — HTTP " + up.status + " " + why(up) }); return; }
      imageId = up.j.fileId;
    }
    const message = { to, from, text, subject: "상담 예약 안내" };
    if (imageId) message.imageId = imageId;
    const sr = await call("/messages/v4/send", { message });
    const sc = String((sr.j && sr.j.statusCode) || "");
    if (sr.ok && /^2/.test(sc)) { audit(true, imageId ? "MMS" : "LMS"); res.json({ ok: true, type: imageId ? "MMS" : "LMS", id: (sr.j && (sr.j.messageId || sr.j.groupId)) || "" }); return; }
    const m = why(sr);
    audit(false, "send " + sr.status + " " + m);
    res.json({ ok: false, error: "문자 발송 실패 — HTTP " + sr.status + " " + m + (/sender|발신|from/i.test(m) ? " (이 발신번호(" + from + ")가 솔라피 [발신번호]에 등록됐는지 확인)" : /balance|잔액|point|포인트/i.test(m) ? " (솔라피 충전금 확인)" : "") });
  } catch (e) { audit(false, "err " + String((e && e.message) || e)); res.json({ ok: false, error: "문자 발송 오류: " + String((e && e.message) || e) }); }
}

// ═══════════════════════════════════════════════════════════════
// 서버 로그인 (2026-12-30 — 보안 1단계, 백동현 요청)
//   아이디·비밀번호를 서버가 확인하고, 맞으면 이름·직급이 적힌 Firebase 출입증(custom token)을 준다.
//   지금(1단계 앞부분)은 규칙이 아직 익명 출입증도 받아 주므로 실패해도 예전처럼 동작 — 다음 단계에서
//   firestore/storage 규칙을 "출입증(tops 표식) 있는 사람만"으로 바꾼다.
//   계정 원본 = tops/auth(mem 축약본·admov 오버라이드). 관리자는 admov에 저장된 비밀번호가 있어야 함(AUTH_ADMINS는 이름·기본 아이디·직급만)
//   실패 제한: 같은 아이디 10분에 10회(kakao_private/authfail). 성공 기록: kakao_private/authlog(누가 새 방식으로 들어왔는지)
// ═══════════════════════════════════════════════════════════════
const AUTH_ADMINS = [
  { id: "2331535", name: "백동현", role: "SBM" },
  { id: "2331538", name: "박지순", role: "BM" },
  { id: "2331536", name: "이영현", role: "총무" }
];
const AUTH_ALIAS = { "이영현": "이영현 총무" };
const AUTH_FAIL = () => admin.firestore().collection("kakao_private").doc("authfail");
const AUTH_LOG = () => admin.firestore().collection("kakao_private").doc("authlog");
// 출입증 서명은 함수 실행 계정이 한다 — 그 계정에 "서비스 계정 토큰 생성자" 권한이 없으면 실패(오류 문구로 안내)
async function _authMint(uid, claims) { return await admin.auth().createCustomToken(uid, claims); }
function _authHash(s) { return require("crypto").createHash("sha256").update(String(s)).digest("hex").slice(0, 16); }
// ═══════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════
// 이상 징후 알림 (2026-12-30 — 보안, 백동현에게 카톡)
//   화면에서 민감 행동(고객 엑셀 받기·고객정보 열람·청구파일 다운로드·자료함 파일 열기)을 할 때마다
//   /api/activity 로 알려 오면, 서버가 사람별로 10분 창에서 점수를 더해 임계(ANOM_TH)를 넘으면
//   백동현 카톡 '나와의 채팅'으로 "[이상 징후] …" 1통(30분에 1번). 데이터는 그대로, 알림만.
//   ⚠️ 화면이 보내 주는 신고라, 콘솔로 직접 빼 가는 경우는 못 잡음(그건 비상 잠금·서버 규칙이 담당). 이름도 화면이 보낸 값.
// ═══════════════════════════════════════════════════════════════
const ANOM_DOC = () => admin.firestore().collection("kakao_private").doc("anomaly");
const ANOM_W = { excel: 100, custview: 4, claimview: 4, drivedl: 6, boarddl: 2 };   // 행동별 점수(엑셀 1회=임계 초과)
const ANOM_LBL = { excel: "고객 엑셀 받기", custview: "고객정보 열람", claimview: "청구파일 열람", drivedl: "자료함 파일 열기", boarddl: "자료 다운로드" };
const ANOM_TH = 60;          // 10분 창 점수 임계
const ANOM_WIN = 10 * 60e3;  // 집계 창
const ANOM_COOL = 30 * 60e3; // 같은 사람 재알림 간격
async function _kkSendTextTo(names, lines) {
  const [cfgSnap, tokSnap] = await Promise.all([KK_CFG().get(), KK_TOK().get()]);
  const cfg = cfgSnap.exists ? (cfgSnap.data() || {}) : {};
  if (!cfg.restKey) return { ok: false, error: "no restKey" };
  const users = (tokSnap.exists ? (tokSnap.data() || {}) : {}).users || {};
  const want = (names || []).map(String);
  const ids = Object.keys(users).filter((id) => users[id] && users[id].approved && want.indexOf(String(users[id].member || "")) >= 0);
  if (!ids.length) return { ok: false, error: "수신자 카톡 미연동/미승인" };
  const chunks = [];
  let cur = "";
  (lines || []).forEach((ln) => { String(ln).split("\n").forEach((x) => { if ((cur + (cur ? "\n" : "") + x).length > 200) { if (cur) chunks.push(cur); cur = x; } else cur += (cur ? "\n" : "") + x; }); });
  if (cur) chunks.push(cur);
  let sent = 0, tokChanged = false;
  for (const id of ids) {
    const u = users[id] || {};
    const t = await _kkAccessToken(cfg, u);
    if (!t.at) { if (t.relink) { u.needsRelink = true; tokChanged = true; } continue; }
    if (t.upd) { Object.assign(u, t.upd); u.needsRelink = false; tokChanged = true; }
    let okAll = true;
    for (const c of chunks.slice(0, 5)) {
      const tpl = JSON.stringify({ object_type: "text", text: String(c).slice(0, 200), link: { web_url: KK_SITE, mobile_web_url: KK_SITE }, button_title: "인트라넷 열기" });
      const r = await _kkForm("https://kapi.kakao.com/v2/api/talk/memo/default/send", { template_object: tpl }, t.at);
      if (!r.ok) { okAll = false; break; }
    }
    if (okAll) sent++;
  }
  if (tokChanged) await KK_TOK().set({ users }, { merge: true }).catch(() => {});
  return { ok: sent > 0, sent };
}
async function _anomalyHandle(body, res) {
  const a = body.activity || {};
  const type = String(a.type || "");
  const w = ANOM_W[type];
  if (!w) { res.json({ ok: true, ignored: 1 }); return; }
  const who = String(a.who || "").trim().slice(0, 40) || "알 수 없음";
  const n = Math.max(1, Math.min(500, parseInt(a.n, 10) || 1));
  const now = Date.now();
  let fire = null;
  try {
    await admin.firestore().runTransaction(async (tx) => {
      const ref = ANOM_DOC();
      const snap = await tx.get(ref);
      const d = snap.exists ? (snap.data() || {}) : {};
      let ev = Array.isArray(d.ev) ? d.ev.filter((e) => e && now - (e.t || 0) < 60 * 60e3) : [];
      ev.push({ w: who, s: w * n, t: now, y: type });
      if (ev.length > 600) ev = ev.slice(ev.length - 600);
      const last = (d.last && typeof d.last === "object") ? d.last : {};
      const mine = ev.filter((e) => e.w === who && now - e.t < ANOM_WIN);
      const score = mine.reduce((acc, e) => acc + (e.s || 0), 0);
      if (score >= ANOM_TH && now - (last[who] || 0) > ANOM_COOL) {
        const by = {};
        mine.forEach((e) => { by[e.y] = (by[e.y] || 0) + 1; });
        fire = { who, by };
        last[who] = now;
      }
      tx.set(ref, { ev, last }, { merge: true });
    });
  } catch (e) { console.warn("이상 징후 기록 실패:", String((e && e.message) || e)); }
  if (fire) {
    const parts = Object.keys(fire.by).map((k) => (ANOM_LBL[k] || k) + " " + fire.by[k] + "회");
    const lines = ["[이상 징후] " + fire.who + "님", "최근 10분: " + parts.join(" · "), "확인이 필요하면 인트라넷에서 비상 잠금(🔒)을 쓸 수 있습니다."];
    _kkSendTextTo(REM_REPORT_TO, lines).catch((e) => console.warn("이상 징후 카톡 실패:", String((e && e.message) || e)));
  }
  res.json({ ok: true, fired: !!fire });
}

// 비상 잠금 (2026-12-30 — 보안, 백동현 전용)
//   대량 유출·이상 접속 때 백동현이 아이디·비밀번호로 눌러 전원 접근을 즉시 끊는다(되돌릴 수 있음).
//   서버가 tops/lockdown.on 을 바꾸고, firestore.rules·storage.rules 가 on이면 데이터·파일 접근을 전면 거부한다.
//   끄기도 같은 비밀번호로. 흔적을 지우는 게 아니라 "문을 잠그는" 것 — 데이터·백업은 그대로.
//   누가 트리거할 수 있나: LOCK_ADMINS(백동현)만. 관리자 비밀번호는 admov(직접 정한 것)에 있어야 함.
// ═══════════════════════════════════════════════════════════════
const LOCK_ADMINS = ["백동현"];
const LOCK_DOC = () => admin.firestore().collection("tops").doc("lockdown");
async function _lockHandle(body, res, req) {
  const a = body.lockdown || {};
  const id = String(a.id || "").trim().slice(0, 60), pw = String(a.pw || "").trim().slice(0, 120);
  const want = a.on ? true : false;
  // 상태만 묻기(비밀번호 없이) — 화면이 잠금 여부를 아는 용도
  if (a.query) { try { const d = await LOCK_DOC().get(); const o = d.exists ? (d.data() || {}) : {}; res.json({ ok: true, on: !!o.on, by: o.by || "", t: o.t || 0 }); } catch (e) { res.json({ ok: false }); } return; }
  if (!id || !pw) { res.status(400).json({ ok: false, error: "아이디와 비밀번호를 입력하세요." }); return; }
  const snap = await admin.firestore().collection("tops").doc("auth").get();
  const d = snap.exists ? (snap.data() || {}) : {};
  const admov = (d.admov && typeof d.admov === "object") ? d.admov : {};
  let who = null;
  for (const name of LOCK_ADMINS) {
    const def = AUTH_ADMINS.find((x) => x.name === name) || { name };
    const ov = admov[name] || admov[AUTH_ALIAS[name]] || {};
    const eid = String(ov.id || def.id || ""), epw = String(ov.pw || "");
    if (epw && eid === id && epw === pw) { who = name; break; }
  }
  if (!who) { res.status(401).json({ ok: false, error: "비상 잠금 권한이 없거나 비밀번호가 틀립니다." }); return; }
  try {
    await LOCK_DOC().set({ on: want, by: who, t: Date.now() }, { merge: true });
    res.json({ ok: true, on: want });
  } catch (e) { res.status(500).json({ ok: false, error: "잠금 상태 저장 실패" }); }
}

async function _authLoginHandle(body, res, req) {
  const a = body.authlogin || {};
  // 서명 권한 점검(출입증은 돌려주지 않음 — 표식 없는 시험용 uid)
  if (a.selftest) {
    try { await _authMint("selftest", { t: 1 }); res.json({ ok: true, mint: "ok" }); }
    catch (e) { res.json({ ok: false, mint: /signBlob/.test(String((e && e.message) || e)) ? "no-signblob" : "fail" }); }
    return;
  }
  const id = String(a.id || "").trim().slice(0, 60), pw = String(a.pw || "").trim().slice(0, 120);
  if (!id || !pw) { res.status(400).json({ ok: false, error: "아이디와 비밀번호를 입력하세요." }); return; }
  // 실패 제한 — 아이디별 10분 10회 + 접속 주소(IP)별 10분 30회, 트랜잭션으로 세고(동시 요청에도 정확) 지난 기록은 정리
  const fk = "i" + _authHash(id);
  const H = (req && req.headers) || {};
  const ipRaw = String(H["fastly-client-ip"] || (req && req.ip) || String(H["x-forwarded-for"] || "").split(",").pop() || "").trim();
  const ik = "p" + _authHash(ipRaw || "none");
  const WIN = 10 * 60e3;
  let blocked = false;
  try {
    await admin.firestore().runTransaction(async (tx) => {
      const ref = AUTH_FAIL();
      const fs = await tx.get(ref);
      const all = fs.exists ? (fs.data() || {}) : {};
      const now = Date.now();
      const cur = (k) => { const f = all[k]; return (f && now - (f.t || 0) < WIN) ? (f.n || 0) : 0; };
      if (cur(fk) >= 10 || cur(ik) >= 30 || cur("g") >= 300) { blocked = true; return; }   // g = 전체 실패 상한(IP를 바꿔 가며 보내도)
      // 지난 기록 정리(문서가 커지지 않게) + 이번 시도 미리 셈 — 성공하면 아이디 기록만 지움
      const upd = {};
      Object.keys(all).forEach((k) => { if (!all[k] || now - (all[k].t || 0) >= WIN) upd[k] = admin.firestore.FieldValue.delete(); });
      upd[fk] = { n: cur(fk) + 1, t: (cur(fk) ? all[fk].t : now) };
      upd[ik] = { n: cur(ik) + 1, t: (cur(ik) ? all[ik].t : now) };
      upd.g = { n: cur("g") + 1, t: (cur("g") ? all.g.t : now) };
      if (fs.exists) tx.update(ref, upd); else tx.set(ref, { [fk]: upd[fk], [ik]: upd[ik], g: upd.g });
    });
  } catch (e) { console.warn("로그인 시도 기록 실패:", String((e && e.message) || e)); res.status(503).json({ ok: false, error: "잠시 후 다시 시도하세요." }); return; }
  if (blocked) { res.status(429).json({ ok: false, error: "로그인 시도가 너무 많습니다. 10분 뒤 다시 시도하세요." }); return; }
  const snap = await admin.firestore().collection("tops").doc("auth").get();
  const d = snap.exists ? (snap.data() || {}) : {};
  const admov = (d.admov && typeof d.admov === "object") ? d.admov : {};
  let who = null;
  for (const def of AUTH_ADMINS) {
    const ov = admov[def.name] || admov[AUTH_ALIAS[def.name]] || {};
    // 관리자는 [개인정보수정]에서 정한 비밀번호(admov pw)로만 — 화면 코드에 적힌 기본 비밀번호는 공개돼 있어 받지 않음
    const eid = String(ov.id || def.id), epw = String(ov.pw || "");
    if (epw && eid === id && epw === pw) { who = { uid: "adm_" + _authHash(def.name), nm: def.name, adm: 1, role: def.role, cd: "" }; break; }
  }
  if (!who) {
    const m = (Array.isArray(d.mem) ? d.mem : []).find((x) => x && String(x.lid || "") === id && String(x.lpw || "") === pw);
    if (m) {
      if (m.sus) { res.status(403).json({ ok: false, error: "사용이 정지된 계정입니다. 관리자에게 문의하세요.", sus: 1 }); return; }
      const cd = String(m.code || "");
      if (!cd) { res.status(400).json({ ok: false, error: "코드가 없는 계정입니다. 관리자에게 문의하세요." }); return; }
      who = { uid: "mem_" + cd.replace(/[^A-Za-z0-9_-]/g, "_"), nm: String(m.name || ""), adm: 0, role: "", cd };
    }
  }
  if (!who) {
    res.status(401).json({ ok: false, error: "아이디 또는 비밀번호를 확인하세요." }); return;
  }
  // 성공은 실패로 세지 않음 — 아이디 기록은 지우고 IP 기록은 하나 되돌림(사무실 공용 IP에서 여럿이 들어와도 막히지 않게)
  try { await AUTH_FAIL().update({ [fk]: admin.firestore.FieldValue.delete(), [ik + ".n"]: admin.firestore.FieldValue.increment(-1), "g.n": admin.firestore.FieldValue.increment(-1) }); } catch (e) {}
  let token;
  try { token = await _authMint(who.uid, { tops: 1, nm: who.nm, adm: who.adm, role: who.role, cd: who.cd }); }
  catch (e) {
    console.error("출입증 만들기 실패:", String((e && (e.stack || e.message)) || e));
    res.status(500).json({ ok: false, error: "서버 출입증 발급 실패" }); return;
  }
  try { await AUTH_LOG().set({ [who.uid]: { nm: who.nm, adm: who.adm, t: Date.now() } }, { merge: true }); } catch (e) {}
  res.json({ ok: true, token, nm: who.nm, adm: who.adm, role: who.role, cd: who.cd });
}

exports.api = onRequest(
  // memory 2GiB: 카카오 발송(sendnow)이 보고서 캡처용 헤드리스 크로미움을 띄우므로 필요
  { secrets: [ANTHROPIC_API_KEY], region: "us-central1", memory: "2GiB", timeoutSeconds: 300 },
  async (req, res) => {
    // 호스팅 rewrite로 같은 도메인에서 호출되므로 CORS는 기본적으로 불필요하지만 방어적으로 허용
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.set("Access-Control-Allow-Headers", "Content-Type");
    if (req.method === "OPTIONS") { res.status(204).send(""); return; }
    if (req.method !== "POST") { res.status(405).json({ error: { message: "POST only" } }); return; }

    var body = req.body || {};
    if (typeof body === "string") { try { body = JSON.parse(body); } catch (e) { body = {}; } }

    // 카카오톡 일일보고서 자동 발송 관련 액션 (body.kakao = 'savekey'|'savecfg'|'authurl'|'link'|'unlink'|'approve'|'status'|'sendnow')
    if (body.authlogin) { await _authLoginHandle(body, res, req); return; }   // 서버 로그인(보안 1단계)
    if (body.lockdown) { await _lockHandle(body, res, req); return; }   // 비상 잠금(백동현 전용)
    if (body.activity) { await _anomalyHandle(body, res); return; }   // 이상 징후 집계·카톡(보안)
    if (body.kakao) { await _kkHandle(body, res); return; }

    // 병력정리 PDF 드라이브 저장 (HTML → PDF 변환 후 업로드)
    if (body.medpdf) { await _medPdfHandle(body, res); return; }

    // 예약문자발송 — 네이버 Static Map 지도 이미지
    if (body.staticmap) { await _staticMapHandle(body, res); return; }
    if (body.geocode) { await _geocodeHandle(body, res); return; }
    if (body.rsvsms) { await _rsvSmsHandle(body, res); return; }

    // 드라이브(앱스크립트) 프록시 — 브라우저는 CORS로 앱스크립트 응답을 못 읽으므로
    // 같은 도메인의 이 함수가 대신 호출해 JSON을 그대로 돌려준다.
    if (body.driveProxy) {
      const target = String(body.url || "");
      let host = "";
      try { const u = new URL(target); if (u.protocol === "https:") host = u.hostname; } catch (e) {}
      if (host !== "script.google.com") {
        res.status(400).json({ error: { message: "invalid drive url" } });
        return;
      }
      // ⚠️ 앱스크립트 POST는 302로 응답하고 fetch가 그걸 따라가는 구조라,
      //    가끔 리다이렉트가 /exec로 되돌아 **GET으로 바뀐 채** 도착한다 →
      //    doGet 기본 응답("TEAM TOPS Drive sync OK (…)")이나 구글 오류 HTML이 돌아온다
      //    (2026-09-15 실제 사례 2건). 서버 설정 문제가 아니므로 여기서 재시도로 흡수한다.
      //    ⚠️ 재시도를 빼지 말 것 — 빼면 자료함이 간헐적으로 "서버 응답이 올바르지 않습니다"로 실패한다.
      const _dvPost = async () => {
        const r = await fetch(target, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body.payload || {}),
          redirect: "follow"
        });
        return await r.text();
      };
      // 읽기 액션은 doGet에도 같은 경로가 있어(?action=dvList) 마지막 폴백으로 GET을 쓴다.
      //   GET은 POST→GET 변환 문제가 없어 이 증상 자체가 생기지 않는다.
      const _dvGet = async () => {
        const p = body.payload || {};
        const qs = Object.keys(p)
          .filter((k) => typeof p[k] !== "object" && p[k] !== undefined && p[k] !== null)
          .map((k) => encodeURIComponent(k) + "=" + encodeURIComponent(String(p[k])))
          .join("&");
        const r = await fetch(target + (target.indexOf("?") >= 0 ? "&" : "?") + qs, {
          method: "GET", redirect: "follow"
        });
        return await r.text();
      };
      const _isJson = (t) => { try { JSON.parse(t); return true; } catch (e) { return false; } };
      try {
        let txt = await _dvPost();
        if (!_isJson(txt)) {                       // 1차 실패 → 잠깐 쉬고 재시도
          await new Promise((r) => setTimeout(r, 400));
          txt = await _dvPost();
        }
        if (!_isJson(txt)) {                       // 2차도 실패 → 읽기 액션이면 GET으로
          // ⚠️ dvList만 — doGet에 라우팅이 있는 액션은 현재 이것뿐이다(gsheet-17).
          //    dvFile도 doGet에 추가하면 여기에 함께 넣을 것.
          const act = String((body.payload || {}).action || "");
          if (act === "dvList") {
            try { const g = await _dvGet(); if (_isJson(g)) txt = g; } catch (e) {}
          }
        }
        let j; try { j = JSON.parse(txt); } catch (e) { j = { raw: txt.slice(0, 500) }; }
        res.status(200).json(j);
      } catch (e) {
        res.status(500).json({ error: { message: String((e && e.message) || e) } });
      }
      return;
    }

    // ── 웹 푸시 알림 전송 (body.push) ──────────────────────────
    //   to: "ALL" | "ADMIN" | [이름,...]  →  push_tokens 컬렉션에서 토큰 조회 후 FCM 발송.
    if (body.push) {
      try {
        const to = body.to;
        const title = String(body.title || "TEAM TOPS");
        const text = String(body.body || "");
        const link = String(body.link || "/");
        const col = admin.firestore().collection("push_tokens");
        let docs = [];
        if (to === "ALL") {
          docs = (await col.get()).docs;
        } else if (to === "ADMIN") {
          docs = (await col.where("admin", "==", true).get()).docs;
        } else if (Array.isArray(to)) {
          const names = to.filter(Boolean);
          const seen = {};
          for (let i = 0; i < names.length; i += 10) {
            const chunk = names.slice(i, i + 10);
            const s = await col.where("name", "in", chunk).get();
            s.docs.forEach((d) => { if (!seen[d.id]) { seen[d.id] = 1; docs.push(d); } });
          }
        }
        const tokens = docs.map((d) => d.id);
        if (!tokens.length) { res.status(200).json({ ok: true, sent: 0 }); return; }
        // notification 페이로드 포함(FCM 표준 형태) — data 전용 + fcmOptions.link 조합은
        // 규격 위반으로 전송이 거부될 수 있고, iOS 웹푸시도 notification이 있어야 안정적으로 표시됨.
        const resp = await admin.messaging().sendEachForMulticast({
          tokens: tokens,
          notification: { title: title, body: text },
          data: { title: title, body: text, link: link },
          webpush: {
            headers: { Urgency: "high" },
            notification: { title: title, body: text, icon: "https://team-tops-intranet.web.app/icon-192.png" },
            fcmOptions: { link: link }
          }
        });
        // 전송 실패 원인을 Functions 로그에 남김 (알림 미수신 진단용)
        resp.responses.forEach((r, i) => {
          if (!r.success) console.warn("push fail:", (r.error && r.error.code) || "", (r.error && r.error.message) || "");
        });
        // 만료/무효 토큰 정리
        const dels = [];
        resp.responses.forEach((r, i) => {
          if (!r.success) {
            const code = (r.error && r.error.code) || "";
            if (/not-registered|invalid-argument|invalid-registration/.test(code)) {
              dels.push(col.doc(tokens[i]).delete().catch(() => {}));
            }
          }
        });
        await Promise.all(dels);
        res.status(200).json({ ok: true, sent: resp.successCount, failed: resp.failureCount });
      } catch (e) {
        console.error("push error:", e);
        res.status(500).json({ error: { message: String((e && e.message) || e) } });
      }
      return;
    }

    const model = body.model || "gemini-2.0-flash";
    const maxTokens = body.max_tokens || 4000;
    const prompt = body.prompt || "";
    if (!prompt) { res.status(400).json({ error: { message: "prompt is required" } }); return; }

    // ── 구글 Gemini 분기 (model 이 "gemini-*") ──────────────────
    //   응답을 Anthropic과 같은 형태 { content:[{text}] } 로 정규화 → 프론트는 그대로 사용.
    if (/^gemini/i.test(model)) {
      try {
        const gKey = process.env.GEMINI_API_KEY || "";
        if (!gKey) { res.status(400).json({ error: { message: "Gemini API 키가 설정되지 않았습니다. (GitHub 저장소 Secrets에 GEMINI_API_KEY 등록 후 functions 재배포 필요)" } }); return; }
        // 2.5 Flash 계열은 기본으로 '생각(thinking)'을 켜서 출력 토큰을 잡아먹으므로 끈다
        //   (2.5 Pro는 thinkingBudget 0을 허용하지 않아 flash 계열에만 적용)
        const gCall = function (mdl, parts) {
          const genCfg = { maxOutputTokens: maxTokens, temperature: 0 };
          if (/2\.5-flash/i.test(mdl)) genCfg.thinkingConfig = { thinkingBudget: 0 };
          return fetch("https://generativelanguage.googleapis.com/v1beta/models/"
            + encodeURIComponent(mdl) + ":generateContent?key=" + gKey, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ contents: [{ parts: parts }], generationConfig: genCfg })
          });
        };
        // 이미지 인식 지원(2026-08-28) — body.images: dataURL(JPEG/PNG 등) 배열, 최대 4장.
        //   카톡 DB 표 사진 자동입력용. 텍스트 전용 호출(보장분석 등)은 기존 그대로.
        const gParts = [{ text: prompt }];
        if (Array.isArray(body.images)) {
          for (const im of body.images.slice(0, 4)) {
            const m = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i.exec(String(im || ""));
            if (!m) continue;
            if (m[2].length > 6 * 1024 * 1024) continue; // base64 ~6MB(원본 ~4.5MB) 초과 장은 스킵
            gParts.push({ inline_data: { mime_type: m[1].toLowerCase(), data: m[2] } });
          }
        }
        // 혼잡(503 "high demand"·overloaded)·순간 한도(429)·500은 잠깐 뒤 다시 시도(2026-11-19 실사고 —
        //   보험사코드 사진 입력이 "This model is currently experiencing high demand"로 실패).
        //   같은 모델 3회(1.5초·3초 간격) → 그래도 혼잡이면 가벼운 모델로 1회. 전체 약 40초 안(호스팅 /api 60초 제한).
        const gT0 = Date.now();
        const gBusy = function (st, d) {
          const m = String((d && d.error && d.error.message) || "");
          return st === 503 || st === 500 || st === 429 || /high demand|overloaded|try again later|unavailable/i.test(m);
        };
        let r = null, data = null;
        const gTry = [model, model, model];
        if (!/flash-lite/i.test(model)) gTry.push("gemini-2.5-flash-lite");
        for (let gi = 0; gi < gTry.length; gi++) {
          if (gi > 0) {
            if (Date.now() - gT0 > 25000) break;
            await new Promise(function (ok) { setTimeout(ok, gi === 1 ? 1500 : 3000); });
          }
          let r2 = null, d2 = null;
          try { r2 = await gCall(gTry[gi], gParts); d2 = await r2.json(); } catch (e) { r2 = null; d2 = { error: { message: String((e && e.message) || e) } }; }
          // 대체 모델이 실패하면 원래 모델의 오류를 그대로 돌려준다
          if (r2 && r2.ok) { r = r2; data = d2; break; }
          if (gi < 3 || !r) { r = r2 || { ok: false, status: 503 }; data = d2; }
          if (!gBusy(r.status, data)) break;
        }
        if (!r.ok) {
          let msg = (data && data.error && data.error.message) || ("Gemini 오류 " + r.status);
          if (gBusy(r.status, data)) msg = "AI 서버가 지금 혼잡합니다. 1~2분 뒤 다시 시도해 주세요. (자동으로 여러 번 다시 시도했지만 응답을 받지 못했습니다)";
          res.status(r.status || 503).json({ error: { message: msg } });
          return;
        }
        let text = "";
        let stop = "";
        try {
          const parts = (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
          text = parts.map(function (p) { return (p && p.text) || ""; }).join("");
          stop = String((data.candidates && data.candidates[0] && data.candidates[0].finishReason) || "");
        } catch (e) { text = ""; }
        // stop: Gemini finishReason("STOP"/"MAX_TOKENS" …) — 병력정리 폴백이 출력 잘림을 감지하는 데 사용(2026-09-23). 기존 호출부는 무시해도 무해.
        res.status(200).json({ content: [{ type: "text", text: text }], stop: stop });
      } catch (e) {
        console.error("gemini proxy error:", e);
        res.status(500).json({ error: { message: String((e && e.message) || e) } });
      }
      return;
    }

    // ── Anthropic Claude 분기 (model 이 "claude-*") ─────────────
    try {
      const r = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": ANTHROPIC_API_KEY.value(),
          "anthropic-version": "2023-06-01"
        },
        body: JSON.stringify({
          model: model,
          max_tokens: maxTokens,
          messages: [{ role: "user", content: prompt }]
        })
      });
      const data = await r.json();
      // Anthropic 응답({ content: [{ text }] })을 그대로 전달 — 프론트가 data.content를 사용
      res.status(r.status).json(data);
    } catch (e) {
      console.error("anthropic proxy error:", e);
      res.status(500).json({ error: { message: String((e && e.message) || e) } });
    }
  }
);
