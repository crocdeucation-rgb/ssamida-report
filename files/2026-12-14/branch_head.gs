// ============================================
// 지점 인원 월별 — branch_head.gs  (2026-12-09 · 12-14 개인별 달별 소속 저장 추가)
// ⚠️ "데일리 실적" 프로젝트에 새 파일로 추가 (datastore 스코프 있는 곳 — Ssamida dash.gs 와 같은 프로젝트)
//
// 하는 일:
//   execData/hr-sangdam (상담부 인사시트, 경영진 전용) 읽기
//   → hr.html 과 똑같은 규칙(소속 그룹·개명·발령·휴직·전출)으로 '월 종결 시점' 지점별 재직 인원 계산
//   + 월평균 재직 인원(avg: 재직일수 가중 평균 — total 의 '총원'이 이 값을 씀)
//   → dashData/branch-head 에 저장 (인원 숫자만 — 이름·개인정보 없음 → total.html 직원 화면도 읽을 수 있음)
//
// 기준: 각 월 말일 재직 인원 (hr.html 지점 카드 '시작 → 끝' 중 '끝'과 동일). 진행 중인 달은 오늘 기준.
// 조직개편이 생기면 hr.html 의 MOVES / BRANCH_RENAME / LEAVE_HIST / TRANSFER_OUT 와 여기 값을 같이 고칠 것.
//
// ★ [2026-12-09] 일평균 근무인원 — 같은 스프레드시트의 '근무인원' 탭 (매일 지점별 보고값 입력)
//   형식: 1행 = 날짜 | 가산연합센터 | 파인더마포 | 메이킷위드 부천 | 메이킷위드 수원 | 파인더루원 | 부평지점 | 스카이에듀 ...
//         2행부터 = 2026-12-01 | 10 | 9 | ...   (보고 안 한 날·지점은 빈칸 → 평균에서 빠짐)
//   월별 일평균 = 그 달 입력된 날들의 합 ÷ 입력된 날 수 → dashData/branch-head 의 work['YYYY-MM'][지점]
// 실행: saveBranchHead() 1회 → 로그 확인. 트리거: installBranchHeadTrigger() 1회 (매일 08:00)
// 진행 중인 달: 매 실행마다 '오늘' 기준으로 다시 셈 → 월중 입사·퇴사·발령이 인사시트에 반영되면 다음 실행 때 바로 반영.
//   달이 끝나면 그 달은 말일 기준으로 고정(종결).
// ============================================

var BH_FS_PROJECT = 'dashboard-88ba4';
var BH_START_YEAR = 2025;

// ── hr.html 과 동일 (2026-12-09 기준 복사) ──
var BH_MOVES = {
  '김윤호': { y: 2026, from: 11, to: '파인더마포',   was: '파인더루원' },
  '김원득': { y: 2026, from: 11, to: '파인더루원',   was: '마포연합센터' }
};
var BH_RENAME = [
  { old:'마포연합센터', nw:'파인더마포',      y:2026, m:11 },
  { old:'수원지점',     nw:'메이킷위드 수원', y:2026, m:11 },
  { old:'메이킷위드',   nw:'메이킷위드 부천', y:2026, m:11 }
];
var BH_LEAVE = { '김슬기': { rank:'본부장', from:'2026-02', to:'2026-10' } };
var BH_TRANSFER_OUT = { '노영호': { from:'2026-11', to:'오스페이스' } };

function bhH2branch_(h){
  h = String(h||'').trim();
  if (h.replace(/\s/g,'').indexOf('메이킷위드수원')===0) return '수원지점';
  if (h.replace(/\s/g,'').indexOf('메이킷위드부천')===0) return '메이킷위드';
  if (['부평1팀','부평2팀','부평운영팀'].indexOf(h)>=0) return '부평지점';
  if (h.indexOf('부천')>=0) return '부평지점';
  if (['메이킷위드1과','메이킷위드2과','메이킷위드운영팀','메이킷위드1팀','메이킷위드2팀','메이킷위드3팀'].indexOf(h)>=0) return '메이킷위드';
  if (h.indexOf('가산연합')>=0) return '가산연합센터';
  if (h==='파인더루원') return '파인더루원';
  if (['마포연합센터','마포연합인투팀','마포연합파인더팀','마포지점','파인더마포'].indexOf(h)>=0) return '마포연합센터';
  if (['스카이에듀1팀','스카이에듀2팀','스카이에듀3팀','스카이에듀4팀'].indexOf(h)>=0) return '스카이에듀';
  if (h.indexOf('상암')>=0 || h.indexOf('삼암')>=0) return '파인더루원';
  if (h.indexOf('마곡')>=0) return '마곡지점';
  if (h.indexOf('대전')>=0) return '대전지점';
  if (h.indexOf('본사')>=0) return '본사';
  return h || '미구분';
}
function bhNameAt_(g, y, m){
  var mi = y*12 + (m-1);
  for (var i=0;i<BH_RENAME.length;i++){ var R=BH_RENAME[i];
    if (g===R.old || g===R.nw) return (mi >= R.y*12+(R.m-1)) ? R.nw : R.old; }
  return g;
}
// ★ [2026-12-09] 소속 판정 순서: ① BH_MOVES(수동 발령) ② 매출 원장의 그 달 팀구분(당시 소속이 행마다 박혀 있음)
//      (월별 박제 dashData/YYYY-MM 의 persons[].team 이 있으면 그 값이 원장보다 우선 — total 화면에 찍힌 그 달 소속)
//   ③ 그 달 매출이 없으면 가장 가까운 달(이전 우선)의 소속 ④ 인사시트 현재 부서.
//   인사시트는 현재 부서만 남아서, 부서 이동자(마곡→파인더마포 등)의 과거 달이 새 소속으로 세어지던 문제 해결.
var BH_ABSORB = [ { old:'마곡지점', to:'마포연합센터', y:2026, m:11 } ];   // to = 표준키(옛 이름) → bhNameAt_ 이 그 달 이름(파인더마포)으로 바꿈
var BH_LEDGER = null;   // { 이름: { 'YYYY-MM': 지점 } }
function bhGrpAt_(e, y, m){
  var mv = BH_MOVES[e.name], g = e.grp;
  if (mv){ var after = (y > mv.y) || (y === mv.y && m >= mv.from); g = after ? mv.to : (mv.was || e.grp); }
  else if (BH_LEDGER && BH_LEDGER[e.name]){
    var L = BH_LEDGER[e.name], mi = y*12 + (m-1), prev = null, prevI = -1, next = null, nextI = 1e9, exact = null;
    for (var k in L){ var p = k.split('-'), ki = (+p[0])*12 + (+p[1]-1);
      if (ki === mi) exact = L[k];
      else if (ki < mi && ki > prevI){ prevI = ki; prev = L[k]; }
      else if (ki > mi && ki < nextI){ nextI = ki; next = L[k]; } }
    // 그 달 기록 없음 → 가까운 달(이전 우선) 소속을 이어 씀. 단 '이번 달'은 인사시트 현재 부서가 기준.
    var _n = new Date(), _isCur = (mi === _n.getFullYear()*12 + _n.getMonth());
    if (exact) g = exact;
    else if (!_isCur && (prev || next)) g = prev || next;
  }
  // 통합돼 없어진 지점 — 통합월부터는 흡수한 지점으로 센다 (마곡지점 → 2026-11부터 파인더마포)
  for (var i = 0; i < BH_ABSORB.length; i++){ var A = BH_ABSORB[i];
    // 통합 때 흡수 지점으로 안 가고 본사로 옮긴 사람(인사시트 = 본사)은 통합월부터 본사
    if (g === A.old && (y*12 + (m-1)) >= A.y*12 + (A.m-1)) g = (e.grp === '본사') ? '본사' : A.to; }
  return bhNameAt_(g, y, m);
}
var BH_LEDGER_BRANCHES = ['부평지점','수원지점','메이킷위드','스카이에듀','가산연합센터','마포연합센터','파인더루원','마곡지점'];
function bhLedgerBranch_(h){   // total.html fdBranch 와 동일 규칙 (표준키 = 옛 이름)
  h = String(h||'').trim();
  if (h.indexOf('부평')===0) return '부평지점';
  if (h.replace(/\s/g,'').indexOf('메이킷위드수원')===0) return '수원지점';
  if (h.replace(/\s/g,'').indexOf('메이킷위드부천')===0) return '메이킷위드';
  if (h.indexOf('메이킷위드')===0) return '메이킷위드';
  if (h.indexOf('스카이에듀')===0) return '스카이에듀';
  if (h.indexOf('가산연합')===0) return '가산연합센터';
  if (h.indexOf('파인더마포')===0 || h.indexOf('마포연합')===0 || h==='마포지점') return '마포연합센터';
  if (h==='파인더' || h.indexOf('파인더상암')===0 || h.indexOf('파인더루원')===0) return '파인더루원';
  if (h.indexOf('마곡')===0) return '마곡지점';
  if (h.indexOf('수원')===0) return '수원지점';
  return '';
}
function bhFsVal_(v){   // Firestore REST 값 → JS
  if (!v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('arrayValue' in v) return (v.arrayValue.values||[]).map(bhFsVal_);
  if ('mapValue' in v){ var o = {}, f = v.mapValue.fields||{}; for (var k in f) o[k] = bhFsVal_(f[k]); return o; }
  return null;
}
function bhReadLedgerTeams_(){
  var cnt = {};   // 이름 → mk → 지점 → 건수
  var nowY = new Date().getFullYear();
  for (var y = BH_START_YEAR; y <= nowY; y++){
    try {
      var url = 'https://firestore.googleapis.com/v1/projects/' + BH_FS_PROJECT + '/databases/(default)/documents/dashData/ledger-' + y;
      var r = UrlFetchApp.fetch(url, { headers:{ Authorization:'Bearer ' + ScriptApp.getOAuthToken() }, muteHttpExceptions:true });
      if (r.getResponseCode() !== 200){ Logger.log('ledger-' + y + ' 읽기 실패 ' + r.getResponseCode()); continue; }
      var f = JSON.parse(r.getContentText()).fields || {};
      var rows = f.json ? (JSON.parse(f.json.stringValue).rows || []) : (bhFsVal_(f.rows) || []);
      var used = 0;
      rows.forEach(function(row){
        if (typeof row === 'string'){ try { row = JSON.parse(row); } catch(e){ row = row.split('\t'); } }
        if (!row) return;
        // 날짜 형식: '2026-10-05' 또는 '10월 05일'(연도 없음 → 문서 연도 ledger-YYYY 사용)
        var dt = String(row[0]||''), mm = dt.match(/(\d{4})-(\d{1,2})/);
        if (!mm){ var m2 = dt.match(/(\d{1,2})\s*월/); if (!m2) return; mm = [0, String(y), m2[1]]; }
        var nm = String(row[1]||'').trim(); if (!nm || nm === '웹마케팅팀') return;
        var br = bhLedgerBranch_(row[6]); if (!br) return;
        var mk = mm[1] + '-' + ('0'+mm[2]).slice(-2);
        var a = (cnt[nm] = cnt[nm] || {}), b = (a[mk] = a[mk] || {});
        b[br] = (b[br]||0) + 1; used++;
      });
      Logger.log('ledger-' + y + ': ' + rows.length + '행 중 ' + used + '행 사용');
    } catch(e){ Logger.log('ledger-' + y + ' 예외: ' + e); }
  }
  var out = {};
  Object.keys(cnt).forEach(function(nm){ out[nm] = {};
    Object.keys(cnt[nm]).forEach(function(mk){ var b = cnt[nm][mk], top = '', n = 0;
      for (var k in b) if (b[k] > n){ n = b[k]; top = k; }
      out[nm][mk] = top; }); });
  return out;
}
function bhYmd_(v){
  if (v instanceof Date && !isNaN(v.getTime())) return new Date(v.getFullYear(), v.getMonth(), v.getDate());
  var m = String(v||'').match(/(\d{4})[-.\/]\s*(\d{1,2})[-.\/]\s*(\d{1,2})/);
  return m ? new Date(+m[1], +m[2]-1, +m[3]) : null;
}
function bhMi_(ym){ var m=String(ym||'').match(/(\d{4})-(\d{1,2})/); return m ? (+m[1])*12+(+m[2]-1) : null; }
function bhActiveAt_(e, end){
  var mi = end.getFullYear()*12 + end.getMonth();
  var T = BH_TRANSFER_OUT[e.name]; if (T){ var f=bhMi_(T.from); if (f!=null && mi>=f) return false; }
  if (!e.inD || e.inD > end) return false;
  var L = BH_LEAVE[e.name];
  if (L && (!L.rank || L.rank===e.rank)){ var lf=bhMi_(L.from), lt=bhMi_(L.to);
    if (lf!=null && mi>=lf && !(lt!=null && mi>=lt)) return false; }
  if (e.isJae) return true;
  return e.outD===null || e.outD > end;
}

// ── 월별 박제 → { 이름: { 'YYYY-MM': 그 달 지점 } }  (dashData/2026-10 등 + 이번달은 dashData/current)
function bhReadSnapshotTeams_(){
  var out = {}, now = new Date(), tok = ScriptApp.getOAuthToken(), got = [];
  function load(docId, mk){
    var url = 'https://firestore.googleapis.com/v1/projects/' + BH_FS_PROJECT + '/databases/(default)/documents/dashData/' + docId;
    var r = UrlFetchApp.fetch(url, { headers:{ Authorization:'Bearer ' + tok }, muteHttpExceptions:true });
    if (r.getResponseCode() !== 200) return;
    var f = JSON.parse(r.getContentText()).fields || {}; if (!f.json) return;
    var D = JSON.parse(f.json.stringValue), n = 0;
    (D.persons || []).forEach(function(p){
      var nm = String(p.name||'').trim(), tm = String(p.team||'').trim();
      if (!nm || !tm || tm === '기타') return;
      (out[nm] = out[nm] || {})[mk] = tm; n++;
    });
    if (n) got.push(mk);
  }
  for (var y = BH_START_YEAR; y <= now.getFullYear(); y++){
    var lastM = (y < now.getFullYear()) ? 12 : now.getMonth();   // 종결월까지
    for (var m = 1; m <= lastM; m++){ var mk = y + '-' + ('0'+m).slice(-2); try { load(mk, mk); } catch(e){} }
  }
  try { load('current', now.getFullYear() + '-' + ('0'+(now.getMonth()+1)).slice(-2)); } catch(e){}
  Logger.log('월별 박제 읽음: ' + (got.join(', ') || '없음'));
  return out;
}

// ── 인사시트 읽기 (execData/hr-sangdam = {rows:[...]}, 1행=헤더 위 제목, 2행=헤더) ──
function bhReadSangdam_(){
  var url = 'https://firestore.googleapis.com/v1/projects/' + BH_FS_PROJECT + '/databases/(default)/documents/execData/hr-sangdam';
  var r = UrlFetchApp.fetch(url, { headers:{ Authorization:'Bearer ' + ScriptApp.getOAuthToken() }, muteHttpExceptions:true });
  if (r.getResponseCode() !== 200) throw new Error('hr-sangdam 읽기 실패 ' + r.getResponseCode() + ': ' + r.getContentText().substring(0,200));
  var f = JSON.parse(r.getContentText()).fields || {};
  var rows = f.json ? (JSON.parse(f.json.stringValue).rows || []) : [];
  var H = rows[1] || [], idx = {};
  H.forEach(function(h,i){ h=String(h||'').trim(); if (h) idx[h]=i; });
  var out = [];
  for (var i=2;i<rows.length;i++){
    var row = rows[i] || [];
    var nm = String(row[idx['이름']]||'').trim(); if (!nm) continue;
    var sub = ('부서명' in idx) ? String(row[idx['부서명']]||'').trim() : '';
    var rank = ('직급' in idx) ? String(row[idx['직급']]||'').trim() : '';
    var hasJae = ('재직' in idx), jae = hasJae ? String(row[idx['재직']]||'').trim() : '';
    var inD = bhYmd_(row[idx['입사일']]), outD = row[idx['퇴사일']] ? bhYmd_(row[idx['퇴사일']]) : null;
    var isJae = hasJae ? (jae==='재직') : (outD===null);
    if (isJae && inD===null) inD = new Date(2025,0,1);
    if (!isJae && outD===null) continue;   // hr.html 과 동일: 퇴사일 없는 비재직 행은 버림
    out.push({ name:nm, grp:bhH2branch_(sub), rank:rank, inD:inD, outD:outD, isJae:isJae });
  }
  return out;
}

function saveBranchHead(){
  var emps = bhReadSangdam_();
  try { BH_LEDGER = bhReadLedgerTeams_(); } catch(e){ BH_LEDGER = null; Logger.log('원장 소속 읽기 실패 — 인사시트 부서만 사용: ' + e); }
  // ★ 월별 박제(dashData/YYYY-MM)의 persons[].team = total 화면에 실제 찍힌 그 달 소속(발령이력·원장 팀구분 반영된 최종값). 이게 있으면 원장보다 우선.
  var _snapN = 0;
  try { var S = bhReadSnapshotTeams_(); BH_LEDGER = BH_LEDGER || {};
    Object.keys(S).forEach(function(nm){ var a = (BH_LEDGER[nm] = BH_LEDGER[nm] || {}); for (var k in S[nm]){ a[k] = S[nm][k]; _snapN++; } });
  } catch(e){ Logger.log('월별 박제 소속 읽기 실패: ' + e); }
  Logger.log('월별 박제 소속 ' + _snapN + '건 반영');
  var _ledN = BH_LEDGER ? Object.keys(BH_LEDGER).length : 0;
  var now = new Date(), today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  var months = {}, avg = {}, who = {};   // who = 달별 개인 소속 (hr.html 월별 명단용, 경영진 전용 문서에 저장)
  for (var y=BH_START_YEAR; y<=now.getFullYear(); y++){
    var lastM = (y < now.getFullYear()) ? 12 : now.getMonth()+1;
    for (var m=1; m<=lastM; m++){
      var end = new Date(y, m, 0);                 // 그 달 말일 (종결 시점)
      if (end > today) end = today;                // 진행 중인 달 = 오늘 기준
      var cnt = {};
      emps.forEach(function(e){
        if (!bhActiveAt_(e, end)) return;
        var g = bhGrpAt_(e, y, m);
        cnt[g] = (cnt[g]||0) + 1;
      });
      months[y + '-' + ('0'+m).slice(-2)] = cnt;
      // ★ [2026-12-14] 그 달 개인별 소속 — 그 달에 하루라도 재직한 사람(월중 퇴사자 포함). hr.html 이 월별 명단을 이 값으로 나눔
      var _ms = new Date(y, m-1, 1), _w = {};
      emps.forEach(function(e){
        if (!e.inD || e.inD > end) return;
        if (!e.isJae && e.outD && e.outD < _ms) return;
        _w[e.name] = bhGrpAt_(e, y, m);
      });
      who[y + '-' + ('0'+m).slice(-2)] = _w;
      // ★ 월평균 재직 인원 — 1일~말일(진행월=오늘)까지 매일 재직 인원을 세어 평균. 중도 입퇴사는 일한 날만큼만 반영.
      var sum = {}, days = end.getDate();
      for (var d=1; d<=days; d++){
        var day = new Date(y, m-1, d);
        emps.forEach(function(e){
          if (!bhActiveAt_(e, day)) return;
          var g = bhGrpAt_(e, y, m);
          sum[g] = (sum[g]||0) + 1;
        });
      }
      var av = {};
      Object.keys(sum).forEach(function(g){ av[g] = Math.round(sum[g] / days * 10) / 10; });
      avg[y + '-' + ('0'+m).slice(-2)] = av;
    }
  }
  var work = bhReadWork_();
  var out = { asof: Utilities.formatDate(now,'Asia/Seoul','yyyy-MM-dd HH:mm'), basis:'월말 재직(진행월=오늘)', months: months, avg: avg, work: work, ledgerBasis: _ledN > 0 };
  var url = 'https://firestore.googleapis.com/v1/projects/' + BH_FS_PROJECT + '/databases/(default)/documents/dashData/branch-head';
  var r = UrlFetchApp.fetch(url, {
    method:'patch', contentType:'application/json',
    headers:{ Authorization:'Bearer ' + ScriptApp.getOAuthToken() },
    payload: JSON.stringify({ fields:{ json:{ stringValue: JSON.stringify(out) }, updated:{ stringValue: out.asof } } }),
    muteHttpExceptions:true
  });
  if (r.getResponseCode() !== 200) throw new Error('branch-head 저장 실패 ' + r.getResponseCode() + ': ' + r.getContentText().substring(0,200));
  // ★ [2026-12-14] 개인별 달별 소속 → execData/hr-grp-sangdam (이름이 들어가므로 경영진 전용 컬렉션)
  var r2 = UrlFetchApp.fetch('https://firestore.googleapis.com/v1/projects/' + BH_FS_PROJECT + '/databases/(default)/documents/execData/hr-grp-sangdam', {
    method:'patch', contentType:'application/json',
    headers:{ Authorization:'Bearer ' + ScriptApp.getOAuthToken() },
    payload: JSON.stringify({ fields:{ json:{ stringValue: JSON.stringify({ asof: out.asof, who: who }) }, updated:{ stringValue: out.asof } } }),
    muteHttpExceptions:true
  });
  Logger.log(r2.getResponseCode() === 200 ? '개인별 달별 소속 저장(execData/hr-grp-sangdam) ' + Object.keys(who).length + '개월'
                                           : '⚠️ 개인별 소속 저장 실패 ' + r2.getResponseCode() + ': ' + r2.getContentText().substring(0,200));
  ['2026-09','2026-10','2026-11'].forEach(function(k){
    var W = who[k] || {}, moved = Object.keys(W).filter(function(nm){ var e = emps.filter(function(x){ return x.name === nm; })[0]; return e && bhNameAt_(e.grp, 2026, 12) !== bhNameAt_(W[nm], 2026, 12); });
    Logger.log('[' + k + ' 지금 소속과 다른 사람] ' + (moved.map(function(nm){ return nm + '=' + W[nm]; }).join(' / ') || '없음'));
  });
  var _mk = Utilities.formatDate(now,'Asia/Seoul','yyyy-MM');
  var cur = months[_mk] || {}, wk = work[_mk] || {}, ca = avg[_mk] || {};
  var _chk = ['2026-09','2026-10','2026-11'].map(function(k){ var A = avg[k]||{}; return k + ' → ' + Object.keys(A).map(function(b){ return b + ' ' + A[b]; }).join(' / '); }).join('\n');
  Logger.log('원장 소속 매칭 ' + _ledN + '명\n[월평균 재직 확인]\n' + _chk);
  Logger.log('saveBranchHead 완료 — 인사 ' + emps.length + '명 · ' + Object.keys(months).length + '개월\n이번달 재직: '
    + Object.keys(cur).map(function(k){ return k + ' ' + cur[k]; }).join(' / ')
    + '\n이번달 월평균 재직: ' + Object.keys(ca).map(function(k){ return k + ' ' + ca[k]; }).join(' / ')
    + '\n이번달 일평균 근무: ' + (Object.keys(wk).length ? Object.keys(wk).map(function(k){ return k + ' ' + wk[k]; }).join(' / ') : '입력 없음'));
}

// ── '근무인원' 탭 → { 'YYYY-MM': { 지점: 일평균(소수1자리) } } ──
function bhReadWork_(){
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('근무인원');
  if (!sh || sh.getLastRow() < 2) return {};
  var v = sh.getDataRange().getValues(), H = v[0].map(function(h){ return String(h||'').trim(); });
  var acc = {};   // mk → 지점 → {s,n}
  for (var r=1; r<v.length; r++){
    var d = bhYmd_(v[r][0]); if (!d) continue;
    var mk = d.getFullYear() + '-' + ('0'+(d.getMonth()+1)).slice(-2);
    for (var c=1; c<H.length; c++){
      if (!H[c]) continue;
      var x = v[r][c]; if (x === '' || x === null) continue;
      var n = Number(x); if (isNaN(n)) continue;
      var a = (acc[mk] = acc[mk] || {}), o = (a[H[c]] = a[H[c]] || { s:0, n:0 });
      o.s += n; o.n += 1;
    }
  }
  var out = {};
  Object.keys(acc).forEach(function(mk){ out[mk] = {};
    Object.keys(acc[mk]).forEach(function(b){ var o = acc[mk][b]; out[mk][b] = Math.round(o.s / o.n * 10) / 10; }); });
  return out;
}

// 1회 실행 — '근무인원' 탭이 없으면 헤더만 만들어 둠 (지점명은 total 표시 이름과 같아야 매칭됨)
function setupWorkSheet(){
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (ss.getSheetByName('근무인원')) { Logger.log('이미 있음'); return; }
  var sh = ss.insertSheet('근무인원');
  sh.getRange(1,1,1,8).setValues([['날짜','가산연합센터','파인더마포','메이킷위드 부천','메이킷위드 수원','파인더루원','부평지점','스카이에듀']]);
  sh.setFrozenRows(1); sh.getRange('A:A').setNumberFormat('yyyy-mm-dd');
  Logger.log("'근무인원' 탭 생성 — 2행부터 날짜·지점별 근무인원 입력");
}

function installBranchHeadTrigger(){
  ScriptApp.getProjectTriggers().forEach(function(t){ if (t.getHandlerFunction()==='saveBranchHead') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('saveBranchHead').timeBased().everyDays(1).atHour(8).inTimezone('Asia/Seoul').create();
  Logger.log('saveBranchHead 매일 08:00(KST) 트리거 설치 완료');
}