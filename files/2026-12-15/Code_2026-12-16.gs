var NOTION_TOKEN = PropertiesService.getScriptProperties().getProperty('NOTION_TOKEN');
var DATABASE_ID  = PropertiesService.getScriptProperties().getProperty('DATABASE_ID');

// ============================================
// [개인 ROAS용] 소재/채널 CPL 가중 + 소재키 정규화 (2026-08 개편)
// 받은 DB 전체의 획득원가(CPL 합) 대비 매출 = 담당자 개인 ROAS
// ── 2026-08-04 메타 CPL 8월 실측 갱신 (MCP ads_get_ad_entities, 8/1~8/4 MTD) ──
//   위너 하드코딩이 실측의 절반이었음(노트릴스 16,591→26,363 / 노필릴스 13,512→24,922).
//   투입원가 과소평가 → 개인ROAS 과대평가 문제 교정.
//   신규 소재 3종(원톱·5단계루틴·기초부족) 추가. 표본 2~3건이라 잠정값(리드 쌓이면 갱신).
//   너만본다는 8월 1건에 270,649(노이즈)라 과거값 30,946 유지(정지 소재).
// ============================================
// [2026-09-19] 대쉬보드 매일 갱신 — getLeadStats → 순위 → Firestore 순서.
// ★ [2026-10-17 분리] 한 통에 3개(getLeadStats+순위+Firestore) 넣어 6분 초과 → 2개 트리거로 분리.
//   dashPush = getLeadStats만 / dashFirestorePush = 순위+Firestore. 각자 6분 예산.
//   ▸ 트리거: dashPush 매시 1회, dashFirestorePush 매시 1회(아무 분, 시트 현재상태를 읽으므로 타이밍 무관).
function dashPush(){
  var log=[];
  try{ getLeadStats();        log.push('✅ getLeadStats'); }catch(e){ log.push('❌ getLeadStats: '+e); }
  Logger.log('===== dashPush(getLeadStats) 완료 =====\n'+log.join('\n'));
}

function dashFirestorePush(){
  var log=[];
  try{ saveDailyRank();       log.push('✅ 순위'); }catch(e){ log.push('❌ 순위: '+e); }
  try{ saveDashToFirestore(); log.push('✅ dash'); }catch(e){ log.push('❌ dash: '+e); }
  Logger.log('===== dashFirestorePush 완료 =====\n'+log.join('\n'));
}

function cplOf(campaign, isMeta){
  var c = campaign || '';
  if(isMeta){
    if(/권한이 부족/.test(c))           return 37212;  // 삭제된 정지소재 단일5종(악플사건) — 노션엔 에러문자열로 유입. 595,397/16
    if(/방으로가세요/.test(c))          return 36052;  // 박은영PM 8월 실측 (27건) 973,391/27
    if(/다른처방|같은점수/.test(c))     return 97034;  // 박은영PM 맞춤처방 8월 실측 (1건, 노이즈) 97,034/1
    if(/원톱/.test(c))                  return 44731;  // 박은영PM 중간고사훅 8월 실측 (43건) 1,923,445/43
    if(/5단계루틴/.test(c))             return 65861;  // 8월 실측 (6건, 표본 적음) 395,167/6
    if(/기초부족/.test(c))              return 89023;  // 8월 실측 (3건, 표본 적음) 267,069/3
    if(/너만본다/.test(c))              return 30946;  // 정지·8월 1건(270k)은 노이즈라 과거값 유지
    if(/노트릴스.*(영상|2505)/.test(c)) return 34631;  // 8월 실측 (186건) 6,441,442/186
    if(/노트릴스_채리|_채리_|채리_260/.test(c)) return 57055;  // 8월 실측 (25건) 1,426,365/25
    if(/노트필기릴스|노트필기캐러셀/.test(c)) return 29008;  // 8월 실측 (87건) 2,523,660/87
    if(/GT노트피드백/.test(c))          return 55326;  // 8월 실측 (29건) 1,604,444/29
    if(/MLST캐러셀/.test(c))            return 19247;  // 정지 (과거값)
    if(/MLST/.test(c))                 return 12314;  // 정지 (V1~V4 전부, 과거값)
    if(/노트공부법|오답노트/.test(c))    return 17964;  // 정지 (과거값)
    return 38303; // 메타 평균(캠페인 불명) — 8/14 blended (17,198,251 / 449)
  }
  return ({'CPA(텐핑)':29822,'카카오':54511,'네이버브랜드':41000,'네이버GFA':151368,'Organic':0,'당근':0,'기타':0})[campaign] || 0;
}
// ============================================
// [2026-09] 소재 그룹핑 — 위너테스트 세트(캠페인) 하위 소재들을 그룹으로 묶음.
//   메타 캠페인 = "위너테스트 세트" 하나인데, 그 안에 소재(광고)가 여러 그룹.
//   노션 캠페인필드 = 메타 ad_name(소재명). 이걸 그룹키로 치환해 DB·광고비·CPL을 그룹 단위로.
//   ▸ 새 소재 추가 시: 메타 ad_name을 규칙대로 짓고, CAMPAIGN_SPEND에 그룹 광고비만 갱신하면 자동 매칭.
// ============================================
function campaignGroupOf(campaign){
  var c = campaign || '';
  // 위너테스트 세트 하위 그룹
  if (/노트필기_(시간압박|관리부재|방법제시|학원무용)/.test(c)) return '위너노트필기';
  if (/^MLST_|_MLST_/.test(c))          return '위너MLST';       // MLST_성향테스트_2609 등
  if (/노트릴스_재편집/.test(c))         return '위너노트릴스';
  // 그 외는 원래 캠페인명 그대로 (노트릴스_영상_2505, 방학점검 등은 기존 캠페인 매칭 유지)
  return c;
}

function sojKeyOf(campaign, isMeta){
  var c = campaign || '';
  if(isMeta){
    if(/^위너노트릴스$/.test(c)) return '위너노트릴스';   // [2026-09] 위너 그룹명 그대로 (campaignGroupOf 치환분) — MLST 규칙보다 먼저
    if(/^위너노트필기$/.test(c)) return '위너노트필기';
    if(/^위너MLST$/.test(c))     return '위너MLST';       // ★ /MLST/ 규칙보다 먼저 (안 그러면 MLST공부로 샘)
    if(/권한이 부족/.test(c))           return '정지소재단일';  // 삭제된 단일5종(악플사건) — 캐러셀과 분리
    if(/방으로가세요/.test(c))          return '방으로';      // 박은영PM ★ 원톱보다 먼저
    if(/다른처방|같은점수/.test(c))     return '맞춤처방';    // 박은영PM ★ 원톱보다 먼저
    if(/원톱/.test(c))                  return '원톱';        // 박은영PM 중간고사훅
    if(/5단계루틴/.test(c))             return '5단계루틴';    // 신규
    if(/기초부족/.test(c))              return '기초부족';    // 신규
    if(/너만본다/.test(c))              return '너만본다';  // ★ 채리보다 먼저 (유"채리" 오분류 방지)
    if(/노트릴스.*(영상|2505)/.test(c)) return '노트릴스';
    if(/노트릴스_채리|_채리_|채리_260/.test(c)) return '채리';  // ★ 진짜 채리만
    if(/노트필기릴스|노트필기캐러셀/.test(c)) return '노필릴스';
    if(/GT노트피드백/.test(c))          return 'GT';
    if(/MLST캐러셀/.test(c))            return 'MLST캐러셀';
    if(/MLST/.test(c))                 return 'MLST공부';  // ★ V1~V4 전부
    if(/노트공부법|오답노트/.test(c))    return '노트공부법';
    return '메타기타';
  }
  return ({'CPA(텐핑)':'CPA(텐핑)','카카오':'카카오','Organic':'Organic','네이버브랜드':'네이버브랜드'})[campaign] || '기타';
}

// ============================================
// [담당자 이름 정규화] 노션 담당자_P(People)의 표시이름 → 실제 담당자명
// ============================================
var NAMEMAP = {
  'sunrim':'우혜림',
  'changgun08@naver.com':'박창건',
  'kingsy0616@naver.com':'김성윤',
  'araon_school@naver.com':'노영호',
  'skfkr4@gmail.com':'김우진',
  '김성윤대리':'김성윤',
  'kjhmp874@gmail.com':'김주환',
  'kimjuhwan':'김주환',
  '김슬기ᄈ':'김슬기',
  'niceguy2685@gmail.com':'김슬기',
  '의운':'서경윤',                  // [2026-11-17] 서경윤 노션 표시이름
  'tj9694@gmail.com':'서경윤'       // [2026-11-17] 서경윤 노션 계정
};
// [2026-12-15] 노션 상태 「취소」는 방문 일정이 적힌 건만 「방문취소」로 본다. 방문 일정 없는 「취소」(상담 단계에서 그만둔 리드)까지 방문·방취로 세서 방문수가 부풀던 것 수정
function _statusOf(props){ var v = (props['상태'] && props['상태'].select && props['상태'].select.name) || ''; if (v !== '취소') return v; var vd = props['방문 일정'] && props['방문 일정'].date && props['방문 일정'].date.start; return vd ? '방문취소' : v; }
function resolveAssignee(props){
  var p  = props['담당자_P'] && props['담당자_P'].people ? props['담당자_P'].people[0] : null;
  var nm = (p && p.name) ? p.name : '';
  var em = (p && p.person && p.person.email) ? p.person.email : '';
  return NAMEMAP[nm] || NAMEMAP[em] || nm || (props['담당자'] && props['담당자'].select ? props['담당자'].select.name : '') || '';
}


function campaignGroupOf2(){}

var _META_SHEET_CAMPS = null;   // [메타광고비 자동] 이번달 메타 캠페인별 시트값 임시 보관
var _META_SHEET_CAMPS_L = null; // ★ [2026-11-01] 지난달 메타 캠페인별 시트값(_캠페인L_) — CAMPAIGN_SPEND 하드코딩 대체
var AD_SPEND = {
  '2605': { 메타광고: 8171263,  Organic: 0, 당근: 1038120, 네이버GFA: 573376, CPA: 0, 기타: 0 },
  '2606': { 메타광고: 21260805, Organic: 0, 당근: 1961880, 네이버GFA: 314411, CPA: 0, 기타: 0 },
  '2607': { 메타광고: 28248342, Organic: 0, 당근: 0,       네이버GFA: 21015,  CPA: 0, 기타: 0 },
  '2608': { 메타광고: 43154790, Organic: 0, 당근: 0,       네이버GFA: 411531, CPA: 0, 기타: 0 },
  '2609': { 메타광고: 39637358, Organic: 0, 당근: 0, 네이버GFA: 0, CPA: 0, 기타: 0 },  // [09-30] 9/1~30 실집행(results, MCP)
  '2610': { 메타광고: 5793849,  Organic: 0, 당근: 0, 네이버GFA: 0, CPA: 0, 기타: 0 }  // [10-05] 10/1~4 누적 실집행(results, MCP)
};
 
var MONTH_SPEND_TOTAL = {
  '2605': 12646141, '2606': 34693402, '2607': 34370000, '2608': 63564071, '2609': 39637358
};
 
var CAMPAIGN_SPEND = {
  'ARA_노트릴스_영상_2505':        { '2607': 11829381, '2608': 20061375, '2609': 14025260, '2610': 1942353, status: 'ON' },
  'AD_노트필기릴스_방학점검_2607':  { '2607': 4066995,  '2608': 9906436,  '2609': 10276367, '2610': 1452715, status: 'ON' },
  '위너노트필기':                  { '2607': 0,        '2608': 731552,   '2609': 4354025, '2610': 938636,  status: 'ON' },
  '위너MLST':                     { '2607': 0,        '2608': 0,        '2609': 1405254, '2610': 262535,  status: 'ON' },
  '위너노트릴스':                  { '2607': 0,        '2608': 0,        '2609': 9571183, '2610': 1053822, status: 'ON' },
  '캐러셀_국세청첨삭':             { '2607': 0,        '2608': 0,        '2609': 5269,    '2610': 143788,  status: 'ON' },
  'ARA_노트릴스_채리_2606':                                   { '2607': 5282806,  '2608': 1426365,  '2609': 0, status: 'OFF' },
  'ARA_GT노트피드백_영상_2605':                               { '2607': 2879191,  '2608': 2185983,  '2609': 0, status: 'OFF' },
  'ARA_원톱_박은영_중간고사훅_2608':                          { '2607': 0,        '2608': 3023160,  '2609': 0, status: 'OFF' },
  '[소재01] 릴스_너만본다_유채리_수학81→100_영어83→96':        { '2607': 835557,   '2608': 270649,   '2609': 0, status: 'OFF' },
  '캐러셀_01_중간고사전략_4장':                                { '2607': 0,        '2608': 680188,   '2609': 0, status: 'OFF' },
  '아라온스쿨_잠재고객_5단계루틴_2606W19':                     { '2607': 0,        '2608': 395167,   '2609': 0, status: 'OFF' },
  'ARA_기초부족_단일이미지_2505':                             { '2607': 0,        '2608': 267069,   '2609': 0, status: 'OFF' },
  'ARA_MLST캐러셀_2606_광고01':                              { '2607': 1212531,  '2608': 0,        '2609': 0, status: 'OFF' },
  '지금 당장 방으로가세요_AD':                                { '2607': 0,        '2608': 2476686,  '2609': 0, status: 'OFF' },
  'ARA_MLST_V3_무료점검':                                    { '2607': 1219103,  '2608': 0,        '2609': 0, status: 'OFF' },
  '원톱_같은점수다른처방_릴스_2608':                          { '2607': 0,        '2608': 960700,   '2609': 0, status: 'OFF' },
  '정지_단일5종(삭제-학생들악플바이럴)':                       { '2607': 0,        '2608': 595397,   '2609': 0, status: 'OFF' },
  'ARA_노트필기_중간고사_전환_2608':                          { '2607': 0,        '2608': 219299,   '2609': 0, status: 'OFF' }
};

// [2026-09-14] ★ 투입원가 배분용 헬퍼 (신규)
//   metaSpendOfYYMM = 그달 메타광고비 (AD_SPEND). blended CPL 분자.
function metaSpendOfYYMM(yymm){
  return (AD_SPEND[yymm] && AD_SPEND[yymm].메타광고) ? AD_SPEND[yymm].메타광고 : 0;
}
//   텐핑 = TENPING_DEPOSIT(VAT포함 입금액) 누적. 충전월≠유입월이라 코호트 균일 CPL.
function tenpingTotalDeposit(){
  var t = 0; for (var k in TENPING_DEPOSIT) t += TENPING_DEPOSIT[k]; return t;
}

var AD_SPEND_SS_ID = '1K0UYFSJK4QycxYvzRNsitlKKY3YB9KeZ1mRdctGPLFg';

function ymd(v) {
  if (v && typeof v.getTime === 'function' && !isNaN(v.getTime())) {
    return Utilities.formatDate(v, 'GMT+9', 'yyyy-MM-dd');
  }
  var s = String(v || '').trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.substring(0, 10);
  var d = new Date(s);
  if (!isNaN(d.getTime())) return Utilities.formatDate(d, 'GMT+9', 'yyyy-MM-dd');
  return '';
}

function sumSpendFromSheet(sheetName, since, until, opts) {
  opts = opts || {};
  try {
    var ss = SpreadsheetApp.openById(AD_SPEND_SS_ID);
    var sh = ss.getSheetByName(sheetName);
    if (!sh || sh.getLastRow() < 2) return 0;
    var last = sh.getLastRow();
    var data = sh.getRange(2, 1, last - 1, 10).getValues();
    var total = 0;
    data.forEach(function(r) {
      var d = ymd(r[0]);
      if (!d || d < since || d > until) return;
      var type = String(r[2] || '').trim();
      var cost = Number(r[5] || 0);
      if (!cost) return;
      if (opts.onlyTypes && opts.onlyTypes.indexOf(type) < 0) return;
      var free = Number(r[9] || 0);
      if (free > 0) { cost = cost - free; if (cost < 0) cost = 0; }
      total += cost;
    });
    return total;
  } catch (e) {
    Logger.log('⚠️ ' + sheetName + ' 광고비 합산 실패 (0 처리): ' + e);
    return 0;
  }
}

var TENPING_DEPOSIT = {
  '2603': 1100000, '2606': 9031000, '2608': 13200000
};
var CPA_COHORT = {
  monthSpend: 364000,
  monthDb:    13,
  monthInvalid: 2,
  allSpend:   9364000,
  allDb:      314,
  allInvalid: 21,
  active:     true
};

function toKSTDateStr(d) {
  if (!d) return '';
  return new Date(d.getTime() + 9*60*60*1000).toISOString().slice(0,10);
}

function queryNotionAll(filter) {
  var all = [];
  var cursor = null;
  do {
    var body = { page_size: 100 };
    if (filter) body.filter = filter;
    if (cursor) body.start_cursor = cursor;
    var data = null;
    for (var attempt = 0; attempt < 3; attempt++) {
      var res = UrlFetchApp.fetch(
        'https://api.notion.com/v1/databases/' + DATABASE_ID + '/query',
        {
          method: 'post', contentType: 'application/json',
          headers: { 'Authorization': 'Bearer ' + NOTION_TOKEN, 'Notion-Version': '2022-06-28' },
          payload: JSON.stringify(body), muteHttpExceptions: true
        }
      );
      var code = res.getResponseCode();
      if (code === 200) { data = JSON.parse(res.getContentText()); break; }
      if (code === 429 || code >= 500) {
        Logger.log('노션 ' + code + ' — 재시도 ' + (attempt + 1) + '/3');
        Utilities.sleep(1500 * (attempt + 1));
        continue;
      }
      throw new Error('노션 응답 오류 ' + code + ': ' + res.getContentText().substring(0, 200));
    }
    if (!data || !data.results) throw new Error('노션 결과 없음 (rate limit 재시도 실패 가능)');
    all = all.concat(data.results);
    cursor = data.has_more ? data.next_cursor : null;
    Utilities.sleep(350);
  } while (cursor);
  return all;
}

function collectLeadResults() {
  var now = new Date();
  var sevenMonthsAgo = new Date(now.getFullYear(), now.getMonth() - 7, 1);
  var twoMonthsAgo   = new Date(now.getFullYear(), now.getMonth() - 2, 1);
  // ★ [성능] 신청일·결제일 2회 전수스캔 → or 필터 1회로 통합 (노션이 합집합·중복제거 반환 → 결과 동일)
  return queryNotionAll({ or: [
    { property: '신청일', date: { on_or_after: sevenMonthsAgo.toISOString() } },
    { property: '결제일', date: { on_or_after: twoMonthsAgo.toISOString() } }
  ]});
}

function getLeadStats() {
  try {
    const now = new Date();
    const monthStart     = new Date(now.getFullYear(), now.getMonth(), 1);
    const lastMonthStart = new Date(now.getFullYear(), now.getMonth()-1, 1);
    const lastMonthEnd   = new Date(now.getFullYear(), now.getMonth(), 1);

    function startOfWeek(d) {
      const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
      const dow = x.getDay();
      x.setDate(x.getDate() - (dow === 0 ? 6 : dow - 1));
      return x;
    }
    const weekStart     = startOfWeek(now);
    const lastWeekStart = new Date(weekStart);
    lastWeekStart.setDate(weekStart.getDate() - 7);
    const lastWeekEnd   = weekStart;

    const monthDayNo = now.getDate();
    const weekDayNo  = Math.floor((now - weekStart) / 86400000) + 1;

    let allResults = collectLeadResults();

    const _cx = fetchLedgerCancel_(monthStart, lastMonthStart, lastMonthEnd, weekStart, lastWeekStart);

    let todayInflow=0, yesterdayInflow=0;
    let todayVisitDone=0, todayVisitPlan=0, todayOrderStatus=0, todayKulbo=0;
    let monthVisitAll=0, lastMonthVisitAll=0, allVisitAll=0;
    let monthVisitStatus=0, lastMonthVisitStatus=0, allVisitStatus=0;
    let monthOrder=0, lastMonthOrder=0, allOrder=0;
    let monthVisitDone=0, lastMonthVisitDone=0, allVisitDone=0;
    let monthVisitPlan=0, lastMonthVisitPlan=0, allVisitPlan=0;
    let monthOrderStatus=0, lastMonthOrderStatus=0, allOrderStatus=0;
    let monthKulbo=0, lastMonthKulbo=0, allKulbo=0;
    let monthTotal=0, monthDrop=0, monthPayOrder=0, monthSales=0;
    let lastMonthTotal=0, lastMonthDrop=0, lastMonthPayOrder=0, lastMonthSales=0;
    let allTotal=0, allDrop=0, allPayOrder=0, allSales=0;

    let weekSales = 0, lastWeekSales = 0;

    let sourceMonth = { arawiki: 0, odiplaan: 0, brand: 0 };
    let sourceLast  = { arawiki: 0, odiplaan: 0, brand: 0 };
    let sourceAll   = { arawiki: 0, odiplaan: 0, brand: 0 };
    let gradeMonth = { 초: 0, 중: 0, 고: 0, 미기재: 0 };
    let gradeLast  = { 초: 0, 중: 0, 고: 0, 미기재: 0 };
    let gradeAll   = { 초: 0, 중: 0, 고: 0, 미기재: 0 };
    const emptyGrade = () => ({ 초: 0, 중: 0, 고: 0, 미기재: 0 });
    let gradeVisitMonth = emptyGrade(), gradeVisitLast = emptyGrade(), gradeVisitAll = emptyGrade();
    let gradeOrderMonth = emptyGrade(), gradeOrderLast = emptyGrade(), gradeOrderAll = emptyGrade();
    let gradeKulboMonth = emptyGrade(), gradeKulboLast = emptyGrade(), gradeKulboAll = emptyGrade();

    const ROUTE_KEYS = ['메타광고','Organic','당근','카카오','네이버브랜드','네이버GFA','CPA','기타'];
    const emptyRoute = () => ROUTE_KEYS.reduce((o, k) => { o[k] = 0; return o; }, {});
    let routeMonth = emptyRoute();
    let routeLast  = emptyRoute();
    let routeAll   = emptyRoute();
    let routeVisit = emptyRoute();
    let routeSetting = emptyRoute();
    let routeCancel = emptyRoute();
    let routeOrder = emptyRoute();
    let routeVisitMonth = emptyRoute(),   routeVisitLast = emptyRoute();
    let routeSettingMonth = emptyRoute(), routeSettingLast = emptyRoute();
    let routeOrderMonth = emptyRoute(),   routeOrderLast = emptyRoute();
    let routeSalesLast  = emptyRoute();
    let routeSalesMonth = emptyRoute();
    let routeSalesAll   = emptyRoute();
    let cpaMonthSpendAuto = 0;
    let cpaMonthDbValid   = 0;
    let cpaMonthInvalid   = 0;

    // [2026-10-15] 담당자별 성과분석 로스터.
    //   · 김성윤: 전부 0 → 로스터에서 완전 제거(총계 영향 없음)
    //   · 김윤호: 방문 집계가 합계에 들어가야 하므로 ASSIGNEES엔 남김. 단 화면 행은 프론트에서 숨김(HIDE_ASSIGNEE)
    //   · 김주환 추가
    //   · [2026-11-17] 서경윤 추가 — ⚠️ 맨 끝에 붙임(dashboard.html ASSIGNEES와 순서 동일해야 순위 인덱스 안 어긋남)
    //   · [2026-12-07] 김인태·김현식(전담 사업부) 추가 — ⚠️ 맨 끝에 붙임(dashboard.html ASSIGNEES와 순서 동일)
    const ASSIGNEES = ['우혜림','김윤호','장윤호','박창건','김태석','노영호','김원득','김우진','안준섭','김주환','김슬기','서경윤','김인태','김현식'];
    const emptyAssignee = () => ({ db: 0, visit: 0, setting: 0, cancel: 0, order: 0, sales: 0, cost: 0, soj: {}, camps: [] });
    let monthSetting=0, lastMonthSetting=0, allSetting=0;
    let monthCancelAll=0, lastMonthCancelAll=0, allCancelAll=0;
    let monthVisitFull=0, lastMonthVisitFull=0, allVisitFull=0;
    let assigneeMonth = {};
    let assigneeLast  = {};
    let assigneeAll   = {};
    let assigneeWeek  = {};
    ASSIGNEES.forEach(a => {
      assigneeMonth[a] = emptyAssignee();
      assigneeLast[a]  = emptyAssignee();
      assigneeAll[a]   = emptyAssignee();
      assigneeWeek[a]  = { db:0, visit:0, setting:0, order:0, sales:0, cancel:0, hold:0, drop:0, recover:0, recoverOff:0, soj:{} };
    });

    // [2026-09-14] ★ 원가배분용: 채널×유입월 유효DB (결번·중복 제외). blended CPL 분모.
    var validDbByCh = { '메타광고':{}, '카카오':{}, '네이버브랜드':{}, 'CPA':{} };
    var cpaValidTotal = 0;   // 텐핑 누적 유효DB (코호트 CPL 분모)

    let campaignMonth = {};
    let campaignLast  = {};
    let campaignAll   = {};
    let campaignVisitMonth = {}, campaignVisitLast = {}, campaignVisitAll = {};
    let campaignOrderMonth = {}, campaignOrderLast = {}, campaignOrderAll = {};
    let campaignSettingMonth = {}, campaignSettingLast = {}, campaignSettingAll = {};
    let campaignIsMeta = {};
    let campaignSalesMonth = {}, campaignSalesLast = {}, campaignSalesAll = {};
    let campaignVisitCohortM = {};
    let assigneeVisitCohortM = {};
    let _nameIdx = {}, _pidIdx = {}, _dayIdx = {};
    const _gShort = function(g){ g = String(g||''); var m = g.match(/\d+/), h = g.indexOf('초')>=0?'초':g.indexOf('중')>=0?'중':g.indexOf('고')>=0?'고':''; return h ? h + (m ? m[0] : '') : g; };
    let assigneeSalesCohortM = {};   // [2026-12-09] 담당자별 이번달 결제 매출(노션)을 리드 유입월(YYMM)로 분해 — 코호트 ROAS·회수 내역용

    const todayStr = toKSTDateStr(now);
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    const yesterdayStr = toKSTDateStr(yesterday);

    allResults.forEach(page => {
      const props = page.properties;
      const nameCheck   = props['이름']?.title?.[0]?.plain_text || '';
      const sourceCheck = props['리드출처']?.select?.name || '';
      const salesCheck  = props['매출']?.number || 0;
      if (!nameCheck && !sourceCheck && !salesCheck) return;

      const dateStr      = props['신청일']?.date?.start || page.created_time;
      const date         = new Date(dateStr);
      const _recYYMM     = (function(){ var _k=new Date(date.getTime()+32400000); return (''+_k.getUTCFullYear()).slice(2)+('0'+(_k.getUTCMonth()+1)).slice(-2); })();  // ★[성능] 루프당 formatDate 반복 제거 (KST yyMM, 값 동일)
      const payDateStr   = props['결제일']?.date?.start || null;
      const payDate      = payDateStr ? new Date(payDateStr) : null;
      const visitDateStr = props['방문 일정']?.date?.start || null;
      const visitDate    = visitDateStr ? new Date(visitDateStr) : null;
      const status       = _statusOf(props);
      const isRecover    = props['홀딩회수']?.checkbox === true;
      const isRecoverOff = props['부재회수']?.checkbox === true;
      const salesRaw     = props['매출']?.number || 0;
      const sales        = salesRaw > 0 ? salesRaw * 1000 : 0;
      const source       = props['리드출처']?.select?.name || '';
      const srcRaw = (props['소스']?.select?.name
                   || (props['소스']?.rich_text || []).map(rt => rt.plain_text).join('')
                   || '').trim().toLowerCase();
      function srcToChannel(s) {
        if (['meta_ad','ig','inbody','fb','og'].includes(s)) return '메타광고';
        if (['insta','ad','reviews','blog','cafe','event','promotion3'].includes(s)) return 'Organic';
        if (s === 'daangn' || s === 'carrot') return '당근';
        if (s === '모먼트' || s === 'kakao_bizform' || s.indexOf('kakao') >= 0) return '카카오';
        if (s === 'tenping' || s === 'adlix') return 'CPA';
        if (s === 'naver_gfa')   return '네이버GFA';
        if (s === 'naver_brand') return '네이버브랜드';
        if (s === 'naver')       return '네이버브랜드';
        return '기타';
      }
      const assignee = resolveAssignee(props);

      const isToday     = toKSTDateStr(date) === todayStr;
      const isYesterday = toKSTDateStr(date) === yesterdayStr;
      const isMonth     = date >= monthStart;
      const isRecent30  = date >= new Date(now.getTime() - 30*86400000);
      const isLastMonth = date >= lastMonthStart && date < lastMonthEnd;

      const visitDateKST         = toKSTDateStr(visitDate);
      const isVisitDateMonth     = visitDate ? visitDate >= monthStart : false;
      const isVisitDateLastMonth = visitDate ? (visitDate >= lastMonthStart && visitDate < lastMonthEnd) : false;
      const isPayMonth           = payDate ? payDate >= monthStart : false;
      const isPayLastMonth       = payDate ? (payDate >= lastMonthStart && payDate < lastMonthEnd) : false;

      const isKulbo       = status === '결보';
      const isOrder       = status === '오더';
      const isDrop        = ['방문취소','결번/대상아님','니즈없음'].includes(status);
      const isWeekSignup  = date >= weekStart;
      const isWeekVisit   = visitDate ? visitDate >= weekStart : false;
      const isWeekPay     = payDate ? payDate >= weekStart : false;
      const isHold        = status.includes('홀딩');
      const isDropNum     = status === '결번/대상아님';
      const isVisitStatus = status === '방문';
      const isVisitDone   = (isVisitStatus && visitDate && visitDateKST < todayStr) || isKulbo || isOrder;
      const isVisitPlan   = isVisitStatus && visitDate && visitDateKST >= todayStr;

      allTotal++;
      if (isDrop)      allDrop++;
      if (isToday)     todayInflow++;
      if (isYesterday) yesterdayInflow++;

      if (source.includes('아라위키'))      sourceAll.arawiki++;
      else if (source.includes('오디플랜')) sourceAll.odiplaan++;
      else if (source.includes('브랜드'))   sourceAll.brand++;

      const gradeRaw = props['학년']?.select?.name || '';
      const gradeKey = gradeRaw.includes('초') ? '초' : gradeRaw.includes('중') ? '중' : gradeRaw.includes('고') ? '고' : '미기재';
      gradeAll[gradeKey]++;

      const routeKey = srcToChannel(srcRaw);
      routeAll[routeKey]++;
      if (routeKey === 'CPA' && srcRaw === 'tenping' && isMonth) {
        const validity = props['유효성']?.select?.name || '승인 대기';
        const price = props['단가']?.number || 0;
        if (validity === '무효') { cpaMonthInvalid++; }
        else { cpaMonthSpendAuto += price; cpaMonthDbValid++; }
      }
      {
        const isCancelR = status === '방문취소';
        const isVisitR = isVisitStatus || isCancelR || isKulbo || isOrder;
        const isSettingR = isKulbo || isOrder;
        const vM = visitDate ? isVisitDateMonth : isMonth;
        const vL = visitDate ? isVisitDateLastMonth : isLastMonth;
        if (isVisitR)   { routeVisit[routeKey]++;   if (vM) routeVisitMonth[routeKey]++;   if (vL) routeVisitLast[routeKey]++; }
        if (isSettingR) {
          routeSetting[routeKey]++;
          var _sM = isKulbo ? vM : isPayMonth;
          var _sL = isKulbo ? vL : isPayLastMonth;
          if (_sM) routeSettingMonth[routeKey]++;
          if (_sL) routeSettingLast[routeKey]++;
        }
        if (isOrder)    { routeOrder[routeKey]++;   if (isPayMonth) routeOrderMonth[routeKey]++; if (isPayLastMonth) routeOrderLast[routeKey]++; }
        if (isCancelR)  routeCancel[routeKey]++;
      }

      {
        const gVisit = isVisitStatus || (status === '방문취소') || isKulbo || isOrder;
        const gvM = visitDate ? isVisitDateMonth : isMonth;
        const gvL = visitDate ? isVisitDateLastMonth : isLastMonth;
        if (gVisit)  { gradeVisitAll[gradeKey]++; if (gvM) gradeVisitMonth[gradeKey]++; if (gvL) gradeVisitLast[gradeKey]++; }
        if (isOrder) { gradeOrderAll[gradeKey]++; if (isPayMonth) gradeOrderMonth[gradeKey]++; if (isPayLastMonth) gradeOrderLast[gradeKey]++; }
        if (isKulbo) { gradeKulboAll[gradeKey]++; if (isVisitDateMonth) gradeKulboMonth[gradeKey]++; if (isVisitDateLastMonth) gradeKulboLast[gradeKey]++; }
      }

      var campaignRaw = ((props['캠페인']?.rich_text || [])
                        .map(rt => rt.plain_text).join('')
                        || props['캠페인']?.title?.[0]?.plain_text
                        || '').trim();
      if (/권한이 부족/.test(campaignRaw)) campaignRaw = '정지_단일5종(삭제-학생들악플바이럴)';

      const isMetaSrc = ['meta_ad','ig','inbody','fb'].includes(srcRaw);
      const channelLabel = { 'CPA':'CPA(텐핑)','카카오':'카카오','네이버브랜드':'네이버브랜드','네이버GFA':'네이버GFA','당근':'당근','Organic':'Organic','기타':'기타' }[routeKey] || routeKey;
      var campaign = isMetaSrc ? (campaignRaw || 'ARA_기타(메타 미표기)') : (campaignRaw || channelLabel);
      if (isMetaSrc) campaign = campaignGroupOf(campaign);
      const campIsMeta = isMetaSrc;
      // [2026-12-09] 이름 → (유입월·담당자·경로·캠페인) 색인. 매출 금액은 원장(데일리 실적)에서만 가져오고, 노션은 그 학생이 어느 DB인지만 알려준다
      { var _nmK = ((props['이름'] && props['이름'].title) || []).map(function(t){ return t.plain_text; }).join('').replace(/\(.*?\)|\[.*?\]/g,'').replace(/\s+/g,'');
        var _ent = { ck: _recYYMM, a: assignee, t: date.getTime(), rk: routeKey, cp: campaign, g: _gShort(props['학년']?.select?.name || ''), ord: isOrder ? 1 : 0, pd: payDate ? payDate.getTime() : 0 };
        if (_nmK) (_nameIdx[_nmK] || (_nameIdx[_nmK] = [])).push(_ent);
        _pidIdx[String(page.id||'').replace(/-/g,'')] = _ent;
        // 이름이 노션에 없거나 다르게 적힌 건 대비: 담당자 + 날짜(방문 일정·결제일)로도 찾을 수 있게
        var _dk = {}; [toKSTDateStr(visitDate), toKSTDateStr(payDate)].forEach(function(d){ if (d && !_dk[d]) { _dk[d] = 1; var k = assignee + '|' + d; (_dayIdx[k] || (_dayIdx[k] = [])).push(_ent); } }); }
      if (campaign) { campaignAll[campaign] = (campaignAll[campaign] || 0) + 1; campaignIsMeta[campaign] = campIsMeta; }

      if (campaign) {
        const cVisit = isVisitStatus || (status === '방문취소') || isKulbo || isOrder;
        const cvM = visitDate ? isVisitDateMonth : isMonth;
        const cvL = visitDate ? isVisitDateLastMonth : isLastMonth;
        const inc = (o, k) => { o[k] = (o[k] || 0) + 1; };
        if (cVisit) { inc(campaignVisitAll, campaign); if (cvM) inc(campaignVisitMonth, campaign); if (cvL) inc(campaignVisitLast, campaign); }
        if (cVisit && cvM) {
          var _sm = (date.getMonth()+1) + '';
          if (!campaignVisitCohortM[campaign]) campaignVisitCohortM[campaign] = {};
          campaignVisitCohortM[campaign][_sm] = (campaignVisitCohortM[campaign][_sm]||0) + 1;
        }
        if (isOrder) { inc(campaignOrderAll, campaign); if (isPayMonth) inc(campaignOrderMonth, campaign); if (isPayLastMonth) inc(campaignOrderLast, campaign); }
        if (isKulbo || isOrder) {
          inc(campaignSettingAll, campaign);
          if (isKulbo ? cvM : isPayMonth)     inc(campaignSettingMonth, campaign);
          if (isKulbo ? cvL : isPayLastMonth) inc(campaignSettingLast, campaign);
        }
      }

      if (isMonth) {
        monthTotal++;
        if (isDrop) monthDrop++;
        if (source.includes('아라위키'))      sourceMonth.arawiki++;
        else if (source.includes('오디플랜')) sourceMonth.odiplaan++;
        else if (source.includes('브랜드'))   sourceMonth.brand++;
        gradeMonth[gradeKey]++;
        routeMonth[routeKey]++;
        if (campaign) campaignMonth[campaign] = (campaignMonth[campaign] || 0) + 1;
      }
      if (isLastMonth) {
        lastMonthTotal++;
        if (isDrop) lastMonthDrop++;
        if (source.includes('아라위키'))      sourceLast.arawiki++;
        else if (source.includes('오디플랜')) sourceLast.odiplaan++;
        else if (source.includes('브랜드'))   sourceLast.brand++;
        gradeLast[gradeKey]++;
        routeLast[routeKey]++;
        if (campaign) campaignLast[campaign] = (campaignLast[campaign] || 0) + 1;
      }

      if (isVisitStatus) {
        allVisitAll++;
        if (isVisitDateMonth)     monthVisitAll++;
        if (isVisitDateLastMonth) lastMonthVisitAll++;
      }
      if (isKulbo) {
        allVisitAll++;
        if (isVisitDateMonth)     monthVisitAll++;
        if (isVisitDateLastMonth) lastMonthVisitAll++;
      }
      if (isOrder) {
        allVisitAll++;
        if (isPayMonth)     monthVisitAll++;
        if (isPayLastMonth) lastMonthVisitAll++;
      }

      if (isVisitStatus && isVisitDone) {
        allVisitDone++; allVisitStatus++;
        if (isVisitDateMonth)     { monthVisitDone++; monthVisitStatus++; }
        if (isVisitDateLastMonth) { lastMonthVisitDone++; lastMonthVisitStatus++; }
      }
      if (isKulbo) {
        allVisitDone++; allVisitStatus++; allKulbo++;
        if (isVisitDateMonth)     { monthVisitDone++; monthVisitStatus++; monthKulbo++; }
        if (isVisitDateLastMonth) { lastMonthVisitDone++; lastMonthVisitStatus++; lastMonthKulbo++; }
      }
      if (isOrder) {
        allVisitDone++; allVisitStatus++; allOrder++; allOrderStatus++;
        if (isPayMonth)     { monthVisitDone++; monthVisitStatus++; monthOrder++; monthOrderStatus++; }
        if (isPayLastMonth) { lastMonthVisitDone++; lastMonthVisitStatus++; lastMonthOrder++; lastMonthOrderStatus++; }
      }

      {
        const isCancelS = status === '방문취소';
        const isVisitFullS = isVisitStatus || isCancelS || isKulbo || isOrder;
        const isSettingS = isKulbo || isOrder;
        const vM = visitDate ? isVisitDateMonth : isMonth;
        const vL = visitDate ? isVisitDateLastMonth : isLastMonth;
        if (isVisitFullS) { allVisitFull++; if (vM) monthVisitFull++; if (vL) lastMonthVisitFull++; }
        if (isSettingS)   { allSetting++;   if (isKulbo?vM:(isOrder?isPayMonth:vM)) monthSetting++; if (isKulbo?vL:(isOrder?isPayLastMonth:vL)) lastMonthSetting++; }
        // [2026-12-09] 방취도 방문수와 같은 기준(방문일, 없으면 유입일) — 지난달 리드가 이번달 방문을 취소한 건이 빠지던 것
        if (isCancelS)    { allCancelAll++; if (vM) monthCancelAll++; if (vL) lastMonthCancelAll++; }
      }

      if (isVisitPlan) {
        allVisitPlan++;
        if (isVisitDateMonth)     monthVisitPlan++;
        if (isVisitDateLastMonth) lastMonthVisitPlan++;
      }

      if (isVisitStatus && isVisitDone && visitDateKST === todayStr) todayVisitDone++;
      if (isVisitPlan && visitDateKST === todayStr)                  todayVisitPlan++;
      if (isOrder && isToday)                                        todayOrderStatus++;
      if (isKulbo && visitDateKST === todayStr)                      todayKulbo++;

      if (payDate) {
        allPayOrder++;
        if (isPayMonth)     monthPayOrder++;
        if (isPayLastMonth) lastMonthPayOrder++;
        if (sales > 0) {
          allSales += sales;
          if (isPayMonth)     monthSales += sales;
          if (isPayLastMonth) lastMonthSales += sales;
          // [2026-12-09] 경로·캠페인 매출은 노션 금액을 쓰지 않는다 — 루프 뒤에서 원장 금액으로 채움(_ledgerAttr)
          if (payDate >= weekStart)                              weekSales += sales;
          if (payDate >= lastWeekStart && payDate < lastWeekEnd) lastWeekSales += sales;
        }
      }

      var _excludeFromAssignee = (status === '결번/대상아님') || (status === '중복' && isRecent30);

      // [2026-09-14] ★ 채널×유입월 유효DB 집계 (담당자 무관, 원가 분모용).
      //   유효 = 결번·중복(30일) 제외 = _excludeFromAssignee false.
      if (!_excludeFromAssignee) {
        var _inYYMM0 = _recYYMM;
        if (validDbByCh[routeKey]) {
          validDbByCh[routeKey][_inYYMM0] = (validDbByCh[routeKey][_inYYMM0]||0) + 1;
        }
        if (routeKey === 'CPA') cpaValidTotal++;
      }

      if (ASSIGNEES.includes(assignee) && !_excludeFromAssignee) {
        if (isMonth)     assigneeMonth[assignee].db++;
        if (isLastMonth) assigneeLast[assignee].db++;
        assigneeAll[assignee].db++;

        var __sk  = sojKeyOf(campaign, campIsMeta);
        // [2026-09-14] 유입월 YYMM 태그 (신청일 기준). 원가배분 월매칭용.
        var __inYYMM = _recYYMM;
        var __campObj = { campaign: campaign, isMeta: campIsMeta, route: routeKey, inYYMM: __inYYMM };
        if (isMonth)     { assigneeMonth[assignee].soj[__sk] = (assigneeMonth[assignee].soj[__sk]||0)+1;
                           assigneeMonth[assignee].camps.push(__campObj); }
        if (isLastMonth) { assigneeLast[assignee].soj[__sk] = (assigneeLast[assignee].soj[__sk]||0)+1;
                           assigneeLast[assignee].camps.push(__campObj); }
        assigneeAll[assignee].soj[__sk] = (assigneeAll[assignee].soj[__sk]||0)+1;
        // ★ 전체(A) camps = 전 기간 유입분(5~9월). 이게 없어서 A원가가 M+L만 잡히던 버그.
        assigneeAll[assignee].camps.push(__campObj);

        const isCancel   = status === '방문취소';
        const isVisitAll = isVisitStatus || isCancel || isKulbo || isOrder;
        const isSetting  = isKulbo || isOrder;

        const inMonth = visitDate ? isVisitDateMonth : (isOrder && isPayMonth);
        const inLast  = visitDate ? isVisitDateLastMonth : (isOrder && isPayLastMonth);

        if (isVisitAll) {
          const vMonth = visitDate ? inMonth : isMonth;
          const vLast  = visitDate ? inLast  : isLastMonth;
          if (vMonth) assigneeMonth[assignee].visit++;
          if (vLast)  assigneeLast[assignee].visit++;
          assigneeAll[assignee].visit++;
          if (vMonth) {
            var _asm = (date.getMonth()+1) + '';
            if (!assigneeVisitCohortM[assignee]) assigneeVisitCohortM[assignee] = {};
            assigneeVisitCohortM[assignee][_asm] = (assigneeVisitCohortM[assignee][_asm]||0) + 1;
          }
        }
        if (isSetting) {
          if (inMonth) assigneeMonth[assignee].setting++;
          if (inLast)  assigneeLast[assignee].setting++;
          assigneeAll[assignee].setting++;
        }
        if (isCancel) {
          // [2026-12-09] 방문수와 같은 기준(방문일, 없으면 유입일)
          if (visitDate ? isVisitDateMonth : isMonth)         assigneeMonth[assignee].cancel++;
          if (visitDate ? isVisitDateLastMonth : isLastMonth) assigneeLast[assignee].cancel++;
          assigneeAll[assignee].cancel++;
        }

        if (isOrder && isPayMonth)     { assigneeMonth[assignee].order++; assigneeMonth[assignee].sales += sales; }
        if (isOrder && isPayLastMonth) { assigneeLast[assignee].order++;  assigneeLast[assignee].sales += sales; }
        if (isOrder)                   { assigneeAll[assignee].order++;   assigneeAll[assignee].sales += sales; }

        const w = assigneeWeek[assignee];
        const wVisit = visitDate ? isWeekVisit : isWeekSignup;
        if (isWeekSignup) { w.db++; w.soj[__sk] = (w.soj[__sk]||0)+1; }
        if (isVisitAll && wVisit)        w.visit++;
        if (isKulbo && isWeekVisit)      w.setting++;
        if (isOrder && isWeekPay)        { w.setting++; w.order++; w.sales += sales; }
        if (isCancel && wVisit)          w.cancel++;   // [2026-12-09] 방문수와 같은 기준
        if (isHold && isWeekSignup)      w.hold++;
        if (isDropNum && isWeekSignup)   w.drop++;
        if (isRecover && isWeekVisit)    w.recover++;
        if (isRecoverOff && isWeekVisit) w.recoverOff++;
      }
    });

    // [2026-12-09] 모든 매출 = 원장(데일리 실적) 금액. 원장 줄의 학생 이름을 노션과 맞춰 유입월·경로·캠페인을 찾는다
    //   찾는 순서: ① 이름+학년(같은 담당자 우선, 여럿이면 가장 최근 유입) ② 이름만(학년이 바뀌었거나 다르게 적힌 건)
    //             ③ 이름이 노션에 없거나 다를 때 — 같은 담당자·같은 날짜(방문 일정 또는 결제일)인 건(여럿이면 학년 같은 것, 그래도 여럿이면 붙이지 않음)
    //   못 찾으면 유입월 0000 / 경로 '기타' / 캠페인 없음 — 어느 줄인지 로그에 한 줄씩 남김(노션 이름·학년을 고치면 다음 실행부터 붙음)
    (function _ledgerAttr(){
      var miss = 0, missAmt = 0, byNG = 0, byN = 0, byDay = 0, missLog = [], _g = _gShort;
      var _nk = function(v){ return String(v||'').replace(/\(.*?\)|\[.*?\]/g,'').replace(/\s+/g,''); };
      // 같은 이름의 노션 건이 여럿일 때(재문의·형제·동명이인): 실제로 그 계약이 적힌 건을 고른다
      //   결제일이 원장 날짜와 45일 안쪽인 건 > 상태가 오더인 건(결제일이 먼 옛 계약은 제외) > 같은 담당자 > 같은 학년. 그래도 같으면 결제일이 가까운 건, 그다음 최근 유입
      var _pick = function(list, o, og){
        var od = new Date(o.d + 'T00:00:00+09:00').getTime();
        var sc = function(x){ var near = (x.pd && Math.abs(x.pd - od) <= 45*86400000) ? 8 : 0; return near + ((x.ord && (!x.pd || near)) ? 4 : 0) + (x.a === o.mgr ? 2 : 0) + (x.g && og && x.g === og ? 1 : 0); };
        return list.slice().sort(function(x,y){
          var d = sc(y) - sc(x); if (d) return d;
          var dx = x.pd ? Math.abs(x.pd - od) : 9e15, dy = y.pd ? Math.abs(y.pd - od) : 9e15; if (dx !== dy) return dx - dy;
          return y.t - x.t;
        })[0] || null;
      };
      (_cx.ord || []).forEach(function(o){
        var hit = null, c = _nameIdx[_nk(o.name)] || [], og = _g(o.g);
        if (c.length) { hit = _pick(c, o, og); if (hit.g && og && hit.g === og) byNG++; else byN++; }
        if (!hit && o.mgr && o.d) {
          var dc = _dayIdx[o.mgr + '|' + o.d] || [];
          if (dc.length > 1) { var gg = dc.filter(function(x){ return x.g && x.g === og; }); if (gg.length) dc = gg; }
          if (dc.length === 1) { hit = dc[0]; byDay++; }
        }
        if (!hit) missLog.push(o.d + ' ' + o.name + ' ' + o.g + ' ' + o.mgr + ' ' + Math.round(o.amt/10000) + '만');
        if (!hit) { miss++; missAmt += o.amt; }
        var rk = (hit && routeSalesAll[hit.rk] !== undefined) ? hit.rk : '기타', cp = hit ? hit.cp : '';
        routeSalesAll[rk] += o.amt;
        if (o.b === 'm') routeSalesMonth[rk] += o.amt;
        if (o.b === 'l') routeSalesLast[rk]  += o.amt;
        if (cp) {
          campaignSalesAll[cp] = (campaignSalesAll[cp] || 0) + o.amt;
          if (o.b === 'm') campaignSalesMonth[cp] = (campaignSalesMonth[cp] || 0) + o.amt;
          if (o.b === 'l') campaignSalesLast[cp]  = (campaignSalesLast[cp]  || 0) + o.amt;
        }
        if (o.b === 'm' && o.mgr && !o.nf) {
          var k = hit ? hit.ck : '0000';
          if (!assigneeSalesCohortM[o.mgr]) assigneeSalesCohortM[o.mgr] = {};
          assigneeSalesCohortM[o.mgr][k] = (assigneeSalesCohortM[o.mgr][k] || 0) + o.amt;
        }
      });
      Logger.log('[원장→노션 매칭] 원장 order ' + (_cx.ord || []).length + '줄 · 이름+학년 ' + byNG + ' · 이름만 ' + byN + ' · 담당자+날짜 ' + byDay + ' · 못 찾음 ' + miss + '줄 / ' + Math.round(missAmt/10000) + '만원 (경로 기타로 들어감)');
      if (missLog.length) Logger.log('[원장→노션 매칭] 못 찾은 줄(최근 것부터 60줄): ' + missLog.slice().reverse().slice(0,60).join(' / '));
    })();

    function won(n) {
      if (!n) return '0원';
      if (n >= 10000) return (Math.round(n/1000)/10) + '만원';
      return n + '원';
    }
    function cohortStr(m){
      if(!m) return '';
      return Object.keys(m).map(Number).sort(function(a,b){return b-a;})
        .map(function(mo){ return mo+'월:'+m[mo]; }).join(';');
    }
    function convStr(visit, total) {
      return total+'→'+visit+' ('+(total ? Math.round(visit/total*100) : 0)+'%)';
    }
    function convOrderStr(order, visit) {
      return visit+'→'+order+' ('+(visit ? Math.round(order/visit*100) : 0)+'%)';
    }

    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sheet = ss.getSheetByName('요약') || ss.insertSheet('요약');
    sheet.clearContents();

    sheet.getRange('A1:E1').setValues([['유입 현황','오늘','이번달','지난달','전체']]);
    sheet.getRange('A2:E3').setValues([
      ['총 유입',   todayInflow,     monthTotal,     lastMonthTotal,     allTotal],
      ['어제 유입', yesterdayInflow, 0,              0,                  0]
    ]);

    sheet.getRange('A5:E5').setValues([['방문/오더','오늘','이번달','지난달','전체']]);
    sheet.getRange('A6:E9').setValues([
      ['방문완료', todayVisitDone,   monthVisitDone,   lastMonthVisitDone,   allVisitDone],
      ['방문예정', todayVisitPlan,   monthVisitPlan,   lastMonthVisitPlan,   allVisitPlan],
      ['오더',     todayOrderStatus, monthOrderStatus, lastMonthOrderStatus, allOrderStatus],
      ['결보',     todayKulbo,       monthKulbo,       lastMonthKulbo,       allKulbo]
    ]);

    monthSales     = (_cx.sMonth || 0);
    lastMonthSales = (_cx.sLast  || 0);
    allSales       = (_cx.sAll   || 0);
    weekSales      = (_cx.sWeek     || 0);
    lastWeekSales  = (_cx.sLastWeek || 0);
    sheet.getRange('A11:D11').setValues([['매출 항목','금액','매출 항목','금액']]);
    sheet.getRange('A12:D13').setValues([
      ['이번 달 매출 (' + monthDayNo + '일차)', won(monthSales),     '이번 주 매출 (' + weekDayNo + '일차)', won(weekSales)],
      ['지난 달 매출',                          won(lastMonthSales), '지난 주 매출',                        won(lastWeekSales)]
    ]);

    function rate(a, b) { return b + '→' + a + ' (' + (b ? Math.round(a/b*100) : 0) + '%)'; }
    sheet.getRange('A16:D16').setValues([['전환','이번달','지난달','전체']]);
    sheet.getRange('A17:D20').setValues([
      ['신청→방문', rate(monthVisitFull, monthTotal),       rate(lastMonthVisitFull, lastMonthTotal),       rate(allVisitFull, allTotal)],
      ['방문→세팅', rate(monthSetting, monthVisitFull),     rate(lastMonthSetting, lastMonthVisitFull),     rate(allSetting, allVisitFull)],
      ['세팅→오더', rate(monthOrderStatus, monthSetting),   rate(lastMonthOrderStatus, lastMonthSetting),   rate(allOrderStatus, allSetting)],
      ['방문취소',  rate(monthCancelAll, monthVisitFull),   rate(lastMonthCancelAll, lastMonthVisitFull),   rate(allCancelAll, allVisitFull)]
    ]);

    sheet.getRange('A22:D22').setValues([['리드출처','이번달','지난달','전체']]);
    sheet.getRange('A23:D26').setValues([
      ['아라위키', sourceMonth.arawiki,  sourceLast.arawiki,  sourceAll.arawiki],
      ['오디플랜', sourceMonth.odiplaan, sourceLast.odiplaan, sourceAll.odiplaan],
      ['브랜드',   sourceMonth.brand,    sourceLast.brand,    sourceAll.brand],
      ['합계', sourceMonth.arawiki+sourceMonth.odiplaan+sourceMonth.brand, sourceLast.arawiki+sourceLast.odiplaan+sourceLast.brand, sourceAll.arawiki+sourceAll.odiplaan+sourceAll.brand]
    ]);

    sheet.getRange('A28:M28').setValues([['학년별','이번달DB','지난달DB','전체DB','이번달방문','지난달방문','전체방문','이번달오더','지난달오더','전체오더','이번달결보','지난달결보','전체결보']]);
    const gradeKeysArr = ['초','중','고','미기재'];
    const gradeLabelMap = { '초':'초등', '중':'중학', '고':'고등', '미기재':'미기재' };
    const gSum = (o) => gradeKeysArr.reduce((s,k)=>s+o[k],0);
    const gradeRows = gradeKeysArr.map(k => [
      gradeLabelMap[k],
      gradeMonth[k], gradeLast[k], gradeAll[k],
      gradeVisitMonth[k], gradeVisitLast[k], gradeVisitAll[k],
      gradeOrderMonth[k], gradeOrderLast[k], gradeOrderAll[k],
      gradeKulboMonth[k], gradeKulboLast[k], gradeKulboAll[k]
    ]);
    gradeRows.push([
      '합계',
      gSum(gradeMonth), gSum(gradeLast), gSum(gradeAll),
      gSum(gradeVisitMonth), gSum(gradeVisitLast), gSum(gradeVisitAll),
      gSum(gradeOrderMonth), gSum(gradeOrderLast), gSum(gradeOrderAll),
      gSum(gradeKulboMonth), gSum(gradeKulboLast), gSum(gradeKulboAll)
    ]);
    sheet.getRange(29, 1, gradeRows.length, 13).setValues(gradeRows);
    sheet.getRange(29, 2, gradeRows.length, 12).setNumberFormat('0');

    function pct(a,b){ return b ? Math.round(a/b*100)+'%' : '0%'; }
    const lastYYMM = Utilities.formatDate(lastMonthStart, 'GMT+9', 'yyMM');
    const thisYYMM = Utilities.formatDate(monthStart, 'GMT+9', 'yyMM');
    const spendLast = Object.assign({}, AD_SPEND[lastYYMM] || {});
    const spendThis = Object.assign({}, AD_SPEND[thisYYMM] || {});
        // ── [메타광고비 자동] 이번달 메타광고비를 '메타광고비' 탭에서 읽어 덮어씀 ──
    var _metaSheet = (typeof loadMetaSpend_ === 'function') ? loadMetaSpend_(thisYYMM) : null;
    if (_metaSheet && _metaSheet.total > 0) {
      var _codeMeta = spendThis['메타광고'] || 0;
      spendThis['메타광고'] = _metaSheet.total;
      // ★ [버그수정] CPL 분자(metaSpendOfYYMM)는 AD_SPEND[thisYYMM].메타광고를 읽는데
      //   여기(spendThis)만 덮어쓰면 투입원가가 스테일 코드값으로 과소계산됨 → AD_SPEND 원본도 갱신.
      if (!AD_SPEND[thisYYMM]) AD_SPEND[thisYYMM] = {};
      AD_SPEND[thisYYMM].메타광고 = _metaSheet.total;
      Logger.log('[메타광고비 자동] 이번달 메타광고 ' + _codeMeta.toLocaleString() +
                 ' → 시트 ' + _metaSheet.total.toLocaleString() +
                 ' (캠페인 ' + Object.keys(_metaSheet.camps).length + '개)');
      _META_SHEET_CAMPS = _metaSheet.camps;
    } else {
      _META_SHEET_CAMPS = null;
      Logger.log('[메타광고비 자동] 시트 미사용 → 코드값 유지');
    }
    // ── ★ [2026-11-01 버그수정] 지난달도 시트에서 자동 갱신 ──
    //   기존엔 thisYYMM만 갱신 → 월이 바뀌는 순간 직전달이 자동갱신 대상에서 빠져
    //   AD_SPEND 하드코딩(스테일, 예 '2610'=10/1~4분)으로 추락 → 지난달 투입원가·CPL이 틀어짐.
    //   매달 1일마다 재발하던 버그. lastYYMM도 갱신해 하드코딩 의존 제거.
    //   '메타광고비' 탭을 한 번 읽어 두 가지를 모두 자동화한다.
    //     (1) _본사일별_YYYY-MM-DD 합 → AD_SPEND[lastYYMM].메타광고  (투입원가 CPL 분자)
    //         ※ 본사분만! 담당자별 성과분석엔 분리퍼널 DB가 안 들어가므로
    //           분리퍼널 광고비(_일별_)까지 더하면 분자만 커져 투입원가가 과대해진다.
    //     (2) _캠페인L_<캠페인> → _META_SHEET_CAMPS_L  (캠페인 성과 지난달 광고비)
    try {
      var _msh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('메타광고비');
      if (_msh) {
        var _mv  = _msh.getDataRange().getValues();
        var _pre = Utilities.formatDate(lastMonthStart, 'GMT+9', 'yyyy-MM');   // 예: "2026-10"
        var _sumMetaL = 0;
        _META_SHEET_CAMPS_L = {};
        for (var _mi = 0; _mi < _mv.length; _mi++) {
          var _mk = String(_mv[_mi][0] || '').trim();
          if (_mk.indexOf('_본사일별_' + _pre) === 0) {
            _sumMetaL += Number(_mv[_mi][1]) || 0;
          } else if (_mk.indexOf('_캠페인L_') === 0) {
            _META_SHEET_CAMPS_L[_mk.replace('_캠페인L_','')] = Number(_mv[_mi][1]) || 0;
          }
        }
        if (_sumMetaL > 0) {
          var _codeMetaL = spendLast['메타광고'] || 0;
          spendLast['메타광고'] = _sumMetaL;
          if (!AD_SPEND[lastYYMM]) AD_SPEND[lastYYMM] = {};
          AD_SPEND[lastYYMM].메타광고 = _sumMetaL;   // metaSpendOfYYMM = 지난달 CPL 분자
          Logger.log('[지난달 광고비 자동] 본사 메타 ' + _codeMetaL.toLocaleString()
                   + ' → ' + _sumMetaL.toLocaleString());
        } else {
          Logger.log('[지난달 광고비 자동] _본사일별 값 없음 → 코드값 유지');
        }
        Logger.log('[지난달 캠페인별 로드] ' + Object.keys(_META_SHEET_CAMPS_L).length + '개'
                 + (Object.keys(_META_SHEET_CAMPS_L).length ? '' : ' (saveMetaSpendToSheet 1회 실행 필요)'));
      }
    } catch(e3) { Logger.log('[지난달 광고비 자동] 예외: ' + e3); }
    const lastSince = Utilities.formatDate(lastMonthStart, 'GMT+9', 'yyyy-MM-dd');
    const lastUntil = Utilities.formatDate(new Date(lastMonthEnd.getTime() - 86400000), 'GMT+9', 'yyyy-MM-dd');
    const thisSince = Utilities.formatDate(monthStart, 'GMT+9', 'yyyy-MM-dd');
    const _yestForSpend = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    const thisUntil = (_yestForSpend >= monthStart)
      ? Utilities.formatDate(_yestForSpend, 'GMT+9', 'yyyy-MM-dd')
      : thisSince;

    const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    const _spendDayNo = Math.max(1, monthDayNo - 1);
    const prorate = _spendDayNo / daysInMonth;

    spendLast['카카오'] = sumSpendFromSheet('카카오모먼트', lastSince, lastUntil);
    spendThis['카카오'] = sumSpendFromSheet('카카오모먼트', thisSince, thisUntil);
    var _BS = ['BRAND_SEARCH', 'BRAND_SEARCH_FEE'];
    var NAVER_BRAND_MONTHLY = { '2605':1400000, '2606':1540000, '2607':1650000, '2608':1650000, '2609':1650000 };
    spendThis['네이버브랜드'] = sumSpendFromSheet('네이버SA', thisSince, thisUntil, { onlyTypes: _BS });
    spendLast['네이버브랜드'] = NAVER_BRAND_MONTHLY[lastYYMM] || sumSpendFromSheet('네이버SA', lastSince, lastUntil, { onlyTypes: _BS });
    var _pcLast = sumSpendFromSheet('네이버SA', lastSince, lastUntil, { onlyTypes: ['POWER_CONTENTS'] });
    var _pcThis = sumSpendFromSheet('네이버SA', thisSince, thisUntil, { onlyTypes: ['POWER_CONTENTS'] });

    Logger.log('광고비 자동합산 — 지난달(' + lastSince + '~' + lastUntil + ') 카카오 ' +
               spendLast['카카오'].toLocaleString() + ' / 네이버브랜드 ' + spendLast['네이버브랜드'].toLocaleString());
    Logger.log('광고비 자동합산 — 이번달(' + thisSince + '~' + thisUntil + ', 브검 일할 ' +
               monthDayNo + '/' + daysInMonth + '=' + prorate.toFixed(3) + ') 카카오 ' +
               spendThis['카카오'].toLocaleString() + ' / 네이버브랜드 ' + spendThis['네이버브랜드'].toLocaleString());

    // ============================================================
    // [2026-09-14] 투입원가 = 유입월별 blended 배분 (전면 재작성)
    //   ▸ 취지: 광고비 총액에서 중복(30일)·결번 제외한 유효 DB 비율로 개인 배분.
    //   ▸ 메타 = 유입월 blended CPL (그달 메타광고비 ÷ 그달 메타 유효DB).
    //   ▸ 텐핑 = 누적입금(VAT포함) ÷ 누적 유효DB (코호트 균일. 충전월≠유입월).
    //   ▸ 카카오·네이버 = 그달 실집행 ÷ 그달 유효DB.
    //   ▸ camps에 유입월(inYYMM) 태그. M/L/A 전부 동일 로직. A는 전 기간 camps.
    //   ▸ 개별 합 = Σ(월blended × 월유효DB) = 전사 광고비 → 정합.
    // ============================================================
    var _metaCplCache = {};
    function metaCplByMonth(yymm){
      if (_metaCplCache[yymm] !== undefined) return _metaCplCache[yymm];
      var spend = metaSpendOfYYMM(yymm);
      var db    = (validDbByCh['메타광고'][yymm] || 0);
      var cpl   = (spend > 0 && db > 0) ? Math.round(spend / db) : 0;
      _metaCplCache[yymm] = cpl;
      return cpl;
    }
    var _tenpingCpl = (cpaValidTotal > 0) ? Math.round(tenpingTotalDeposit() / cpaValidTotal) : 0;

    var _chSpendCache = {};
    function channelSpendByMonth(route, yymm){
      var key = route + '|' + yymm;
      if (_chSpendCache[key] !== undefined) return _chSpendCache[key];
      var val = 0;
      if (yymm === thisYYMM)      val = (spendThis[route] || 0);
      else if (yymm === lastYYMM) val = (spendLast[route] || 0);
      else {
        var y = 2000 + parseInt(yymm.substring(0,2),10);
        var m = parseInt(yymm.substring(2,4),10);
        var s = Utilities.formatDate(new Date(y, m-1, 1), 'GMT+9', 'yyyy-MM-dd');
        var e = Utilities.formatDate(new Date(y, m, 0),   'GMT+9', 'yyyy-MM-dd');
        if (route === '카카오')          val = sumSpendFromSheet('카카오모먼트', s, e);
        else if (route === '네이버브랜드') {
          val = NAVER_BRAND_MONTHLY[yymm] || sumSpendFromSheet('네이버SA', s, e, { onlyTypes: _BS });
        }
      }
      _chSpendCache[key] = val;
      return val;
    }
    function channelCplByMonth(route, yymm){
      if (route === 'CPA') return _tenpingCpl;
      if (route === '메타광고') return metaCplByMonth(yymm);
      if (route === 'Organic' || route === '당근' || route === '기타' || route === '네이버GFA') return 0;
      var sp = channelSpendByMonth(route, yymm);
      var db = (validDbByCh[route] && validDbByCh[route][yymm]) ? validDbByCh[route][yymm] : 0;
      return (sp > 0 && db > 0) ? Math.round(sp / db) : 0;
    }
    function calcCostV2(camps){
      if (!camps || !camps.length) return 0;
      var sum = 0;
      camps.forEach(function(c){
        var yymm = c.inYYMM || thisYYMM;
        if (c.isMeta) sum += metaCplByMonth(yymm);
        else          sum += channelCplByMonth(c.route, yymm);
      });
      return sum;
    }
    ASSIGNEES.forEach(function(a){
      assigneeMonth[a].cost = calcCostV2(assigneeMonth[a].camps);
      assigneeLast[a].cost  = calcCostV2(assigneeLast[a].camps);
      assigneeAll[a].cost   = calcCostV2(assigneeAll[a].camps);   // ★ 전 기간 camps → 정상
    });
    Logger.log('[투입원가 v2] 메타CPL(월별) ' +
      Object.keys(_metaCplCache).sort().map(function(k){return k+':'+_metaCplCache[k];}).join(' ') +
      ' / 텐핑코호트CPL ' + _tenpingCpl +
      ' / 담당자원가A ' + ASSIGNEES.map(function(a){return a+':'+Math.round(assigneeAll[a].cost/10000)+'만';}).join(' '));
    // ★ [정합 점검] 이번달 Σ투입원가 vs 실집행(메타+카카오+네이버). 차이 = 미배정·비랭킹·결번 리드 몫.
    var _sumCostM = ASSIGNEES.reduce(function(s,a){return s+(assigneeMonth[a].cost||0);},0);
    var _realSpendM = (spendThis['메타광고']||0)+(spendThis['카카오']||0)+(spendThis['네이버브랜드']||0)+(_pcThis||0);
    Logger.log('[투입원가 정합] 이번달 Σ투입원가 '+Math.round(_sumCostM/10000)+'만 vs 실집행(메타+카카오+네이버) '+Math.round(_realSpendM/10000)+'만 / 메타분모 유효DB '+(validDbByCh['메타광고'][thisYYMM]||0)+'건');

    sheet.getRange('A35:S35').setValues([['유입경로별',
      '이번달DB','지난달DB','전체DB',
      '이번달방문','지난달방문','전체방문',
      '이번달세팅','지난달세팅','전체세팅',
      '이번달오더','지난달오더','전체오더',
      '지난달광고비','지난달CPL','지난달ROAS',
      '이번달광고비','이번달CPL','이번달ROAS']]);
    const routeRows = ROUTE_KEYS.map(k => {
      const spL   = spendLast[k] || 0;
      const cplL  = (spL && routeLast[k]) ? Math.round(spL / routeLast[k]) : 0;
      const roasL = spL ? (routeSalesLast[k] / spL) : 0;
      const spM   = spendThis[k] || 0;
      const cplM  = (spM && routeMonth[k]) ? Math.round(spM / routeMonth[k]) : 0;
      const roasM = spM ? (routeSalesMonth[k] / spM) : 0;
      const isCohort = (k === 'CPA');
      const roasLStr = isCohort ? '코호트' : (spL ? roasL.toFixed(2) : '');
      const roasMStr = isCohort ? '코호트' : (spM ? roasM.toFixed(2) : '');
      return [
        k,
        routeMonth[k], routeLast[k], routeAll[k],
        routeVisitMonth[k], routeVisitLast[k], routeVisit[k],
        routeSettingMonth[k], routeSettingLast[k], routeSetting[k],
        routeOrderMonth[k], routeOrderLast[k], routeOrder[k],
        spL, cplL, roasLStr,
        spM, cplM, roasMStr
      ];
    });
    sheet.getRange(36, 1, routeRows.length, 19).setValues(routeRows);
    sheet.getRange(36, 2, routeRows.length, 12).setNumberFormat('0');
    const sumRow = 36 + routeRows.length;
    const sumOf = (o) => Object.values(o).reduce((a,b)=>a+b,0);
    const tDb = sumOf(routeAll), tDbLast = sumOf(routeLast), tDbMon = sumOf(routeMonth);
    const tSpendL = sumOf(spendLast), tRvLast = sumOf(routeSalesLast);
    const tSpendM = sumOf(spendThis), tRvMon = sumOf(routeSalesMonth);
    sheet.getRange(sumRow, 1, 1, 19).setValues([[
      '합계', tDbMon, tDbLast, tDb,
      sumOf(routeVisitMonth), sumOf(routeVisitLast), sumOf(routeVisit),
      sumOf(routeSettingMonth), sumOf(routeSettingLast), sumOf(routeSetting),
      sumOf(routeOrderMonth), sumOf(routeOrderLast), sumOf(routeOrder),
      tSpendL, (tSpendL && tDbLast) ? Math.round(tSpendL/tDbLast) : 0, tSpendL ? (tRvLast/tSpendL).toFixed(2) : '',
      tSpendM, (tSpendM && tDbMon) ? Math.round(tSpendM/tDbMon) : 0, tSpendM ? (tRvMon/tSpendM).toFixed(2) : ''
    ]]);
    sheet.getRange(sumRow, 2, 1, 12).setNumberFormat('0');

    const assigneeStartRow = sumRow + 2;
    sheet.getRange(assigneeStartRow, 1, 1, 31).setValues([[
      '담당자',
      '이번달 DB','이번달 방문','이번달 세팅','이번달 방취','이번달 오더','이번달 매출',
      '지난달 DB','지난달 방문','지난달 세팅','지난달 방취','지난달 오더','지난달 매출',
      '전체 DB','전체 방문','전체 세팅','전체 방취','전체 오더','전체 매출',
      '원가M','ROASM','효율M','원가L','ROASL','효율L','원가A','ROASA','효율A',
      '소재분포M','소재분포L','소재분포A'
    ]]);
    ASSIGNEES.forEach(function(a){
     var c = _cx.mgr[a];
     // [2026-12-16] 오더 수도 매출과 같은 원장 기준(원장 order 줄 수). 노션 상태·결제일 누락으로 적게 잡히던 것 수정
     if (!c) { assigneeMonth[a].sales = 0; assigneeLast[a].sales = 0; assigneeAll[a].sales = 0; assigneeMonth[a].order = 0; assigneeLast[a].order = 0; assigneeAll[a].order = 0; return; }
     assigneeMonth[a].sales = (c.sm || 0);
     assigneeLast[a].sales  = (c.sl || 0);
     assigneeAll[a].sales   = (c.sa || 0);
     assigneeMonth[a].order = (c.om || 0);
     assigneeLast[a].order  = (c.ol || 0);
     assigneeAll[a].order   = (c.oa || 0);
    });

    const assigneeRows = ASSIGNEES.map(a => [
      a,
      assigneeMonth[a].db, assigneeMonth[a].visit, assigneeMonth[a].setting, assigneeMonth[a].cancel, assigneeMonth[a].order, won(assigneeMonth[a].sales),
      assigneeLast[a].db,  assigneeLast[a].visit,  assigneeLast[a].setting,  assigneeLast[a].cancel,  assigneeLast[a].order,  won(assigneeLast[a].sales),
      assigneeAll[a].db,   assigneeAll[a].visit,   assigneeAll[a].setting,   assigneeAll[a].cancel,   assigneeAll[a].order,   won(assigneeAll[a].sales),
      Math.round(assigneeMonth[a].cost/10000),
      assigneeMonth[a].cost ? +(assigneeMonth[a].sales/assigneeMonth[a].cost).toFixed(2) : 0,
      assigneeMonth[a].db   ? +(assigneeMonth[a].sales/assigneeMonth[a].db/10000).toFixed(1) : 0,
      Math.round(assigneeLast[a].cost/10000),
      assigneeLast[a].cost ? +(assigneeLast[a].sales/assigneeLast[a].cost).toFixed(2) : 0,
      assigneeLast[a].db   ? +(assigneeLast[a].sales/assigneeLast[a].db/10000).toFixed(1) : 0,
      Math.round(assigneeAll[a].cost/10000),
      assigneeAll[a].cost ? +(assigneeAll[a].sales/assigneeAll[a].cost).toFixed(2) : 0,
      assigneeAll[a].db   ? +(assigneeAll[a].sales/assigneeAll[a].db/10000).toFixed(1) : 0,
      Object.keys(assigneeMonth[a].soj).map(function(k){return k+":"+assigneeMonth[a].soj[k];}).join(";"),
      Object.keys(assigneeLast[a].soj).map(function(k){return k+":"+assigneeLast[a].soj[k];}).join(";"),
      Object.keys(assigneeAll[a].soj).map(function(k){return k+":"+assigneeAll[a].soj[k];}).join(";")
    ]);
    sheet.getRange(assigneeStartRow + 1, 1, assigneeRows.length, 31).setValues(assigneeRows);

    sheet.getRange(assigneeStartRow, 33).setValue('방문코호트M');
    ASSIGNEES.forEach(function(a, i){
      sheet.getRange(assigneeStartRow + 1 + i, 33).setValue(cohortStr(assigneeVisitCohortM[a]));
    });
    // [2026-12-09] 34열: 이번달 매출(원장 금액, 원)을 리드 유입월별로 — "2612:0;2611:3468000;0000:500000". 이번달 키는 0이어도 항상 넣는다.
    //   금액 = 원장(데일리 실적)만. 유입월 = 원장 이름을 노션 이름과 맞춰 찾는다(같은 담당자 우선, 여럿이면 가장 최근 유입). 못 찾으면 0000(유입월 미확인)
    sheet.getRange(assigneeStartRow, 34).setValue('매출코호트M');
    var _curCk = String(now.getFullYear()).slice(2) + ('0' + (now.getMonth()+1)).slice(-2);
    ASSIGNEES.forEach(function(a, i){
      var m = assigneeSalesCohortM[a] || {}; if (m[_curCk] === undefined) m[_curCk] = 0;
      sheet.getRange(assigneeStartRow + 1 + i, 34).setValue(Object.keys(m).sort().reverse().map(function(k){ return k + ':' + m[k]; }).join(';'));
    });

    const campaignStartRow = assigneeStartRow + 1 + ASSIGNEES.length + 1;
    sheet.getRange(campaignStartRow, 1, 1, 20).setValues([['캠페인','채널','이번달DB','지난달DB','전체DB','이번달방문','지난달방문','전체방문','이번달세팅','지난달세팅','전체세팅','이번달오더','지난달오더','전체오더','지난달광고비','지난달매출','지난달ROAS','이번달광고비','이번달매출','이번달ROAS']]);
    const campaignSorted = Object.entries(campaignAll).sort((a,b) => {
      const sa = (CAMPAIGN_SPEND[a[0]] && CAMPAIGN_SPEND[a[0]].status === 'ON') ? 0 : 1;
      const sb = (CAMPAIGN_SPEND[b[0]] && CAMPAIGN_SPEND[b[0]].status === 'ON') ? 0 : 1;
      if (sa !== sb) return sa - sb;
      return (campaignOrderAll[b[0]]||0)-(campaignOrderAll[a[0]]||0) || b[1]-a[1];
    }).slice(0, 50);
    Logger.log('[진단] 비메타캠 = ' + campaignSorted
      .filter(function(e){return !campaignIsMeta[e[0]];})
      .map(function(e){return '「'+e[0]+'」';}).join(' ') +
      ' / isMeta카카오=' + campaignIsMeta['카카오'] +
      ' / spendThis카카오=' + (spendThis['카카오']||0));
    if (campaignSorted.length > 0) {
      const campaignRows = campaignSorted.map(([name]) => {
        const cs   = CAMPAIGN_SPEND[name] || {};
        var spL  = cs[lastYYMM] || 0;
        var spM  = cs[thisYYMM] || 0;
                if (_META_SHEET_CAMPS && campaignIsMeta[name] && _META_SHEET_CAMPS[name] != null) {
          spM = _META_SHEET_CAMPS[name];
        }
        // ★ [2026-11-01] 지난달도 시트값 우선 — 하드코딩(CAMPAIGN_SPEND[lastYYMM])은 폴백으로만.
        if (_META_SHEET_CAMPS_L && campaignIsMeta[name] && _META_SHEET_CAMPS_L[name] != null) {
          spL = _META_SHEET_CAMPS_L[name];
        }
        // [2026-09] 비메타 채널(카카오·네이버·텐핑)은 CAMPAIGN_SPEND에 없어
        //   캠페인별 광고비가 0으로 뜨던 버그 → 경로별과 동일하게 채널 실집행에서 채움.
        //   이름 포함매칭(메타 캠페인명엔 카카오/네이버가 없어 오매칭 없음). isMeta 조건 안 씀
        //   (카카오 행에 메타 리드가 섞여 isMeta=true로 찍혀도 광고비는 채워지게).
        var _nm = (name || '').trim();
        if (_nm.indexOf('카카오') >= 0) {
          spM = spendThis['카카오'] || 0;  spL = spendLast['카카오'] || 0;
        } else if (_nm.indexOf('네이버') >= 0 && _nm.indexOf('GFA') < 0) {
          spM = spendThis['네이버브랜드'] || 0;  spL = spendLast['네이버브랜드'] || 0;
        } else if (_nm.indexOf('텐핑') >= 0 || _nm.indexOf('CPA') >= 0) {
          spM = TENPING_DEPOSIT[thisYYMM] || 0;  spL = TENPING_DEPOSIT[lastYYMM] || 0;
        }
        const rvL  = campaignSalesLast[name]  || 0;
        const rvM  = campaignSalesMonth[name] || 0;
        const roasL = spL ? +(rvL / spL).toFixed(2) : 0;
        const roasM = spM ? +(rvM / spM).toFixed(2) : 0;
        return [
          name,
          campaignIsMeta[name] ? '메타' : name,
          campaignMonth[name] || 0, campaignLast[name] || 0, campaignAll[name] || 0,
          campaignVisitMonth[name] || 0, campaignVisitLast[name] || 0, campaignVisitAll[name] || 0,
          campaignSettingMonth[name] || 0, campaignSettingLast[name] || 0, campaignSettingAll[name] || 0,
          campaignOrderMonth[name] || 0, campaignOrderLast[name] || 0, campaignOrderAll[name] || 0,
          spL, rvL, roasL,
          spM, rvM, roasM
        ];
      });
      sheet.getRange(campaignStartRow + 1, 1, campaignRows.length, 20).setValues(campaignRows);
      sheet.getRange(campaignStartRow, 21).setValue('방문코호트M');
      campaignSorted.forEach(function(entry, i){
        sheet.getRange(campaignStartRow + 1 + i, 21).setValue(cohortStr(campaignVisitCohortM[entry[0]]));
      });
    }

    const cohortStartRow = campaignStartRow + 1 + (campaignSorted.length || 0) + 2;
    const cpaOrder = routeOrder['CPA'] || 0;
    const cpaDb    = routeAll['CPA'] || 0;
    const cpaMonthSpend = TENPING_DEPOSIT[thisYYMM] || 0;
    const cpaMonthDb    = cpaMonthDbValid;
    const cpaSalesM = routeSalesMonth['CPA'] || 0;
    const cpaRoasM  = cpaMonthSpend ? (cpaSalesM / cpaMonthSpend) : 0;
    const cpaCplM   = cpaMonthDb ? Math.round(cpaMonthSpend / cpaMonthDb) : 0;
    const cpaAllSpend = Object.keys(TENPING_DEPOSIT).reduce(function(a,k){ return a + TENPING_DEPOSIT[k]; }, 0);
    const cpaAllDb    = CPA_COHORT.allDb;
    const cpaSalesA = routeSalesAll['CPA'] || 0;
    const cpaRoasA  = cpaAllSpend ? (cpaSalesA / cpaAllSpend) : 0;
    const cpaCplA   = cpaAllDb ? Math.round(cpaAllSpend / cpaAllDb) : 0;
    const cpaSales = cpaSalesA, cpaRoas = cpaRoasA;

    sheet.getRange(cohortStartRow, 1, 1, 2).setValues([['텐핑코호트','값']]);
    const cohortRows = [
      ['누적 투자',   cpaAllSpend],
      ['유효 DB',     cpaAllDb],
      ['노션 DB',     cpaDb],
      ['실질 CPL',    cpaCplA],
      ['누적 오더',   cpaOrder],
      ['누적 회수',   cpaSalesA],
      ['누적 ROAS',   cpaRoasA.toFixed(2)],
      ['회수율(%)',   cpaAllSpend ? Math.round(cpaSalesA / cpaAllSpend * 100) : 0],
      ['무효 DB',     CPA_COHORT.allInvalid || 0],
      ['이번달 투자', cpaMonthSpend],
      ['이번달 유효DB', cpaMonthDb],
      ['이번달 무효', cpaMonthInvalid],
      ['이번달 CPL',  cpaCplM],
      ['이번달 회수', cpaSalesM],
      ['이번달 ROAS', cpaRoasM.toFixed(2)],
      ['집행상태',    CPA_COHORT.active ? '집행중' : '중단(잔액 0)']
    ];
    sheet.getRange(cohortStartRow + 1, 1, cohortRows.length, 2).setValues(cohortRows);
    sheet.getRange(cohortStartRow + 1, 2, cohortRows.length, 1).setNumberFormat('0');
    Logger.log('텐핑 코호트 — [전체] 투자 ' + cpaAllSpend.toLocaleString() +
               ' / 회수 ' + cpaSalesA.toLocaleString() + ' / ROAS ' + cpaRoasA.toFixed(2) +
               ' · [이번달] 투자 ' + cpaMonthSpend.toLocaleString() +
               ' (유효' + cpaMonthDb + '/무효' + cpaMonthInvalid + ')' +
               ' / 회수 ' + cpaSalesM.toLocaleString() + ' / ROAS ' + cpaRoasM.toFixed(2) +
               ' / 오더 ' + cpaOrder + '건');

    function topBy(fn, minVisit) {
      var best = null, bestV = -1;
      ASSIGNEES.forEach(function(a) {
        var w = assigneeWeek[a];
        if (minVisit && w.visit < minVisit) return;
        var v = fn(w);
        if (v > bestV) { bestV = v; best = a; }
      });
      return { name: best, val: bestV };
    }
    var hlSales = topBy(function(w){ return w.sales; });
    var hlVisit = topBy(function(w){ return w.visit; });
    var hlConv  = topBy(function(w){ return w.visit ? w.order / w.visit : 0; }, 3);
    var hlRecover    = topBy(function(w){ return w.recover; });
    var hlRecoverOff = topBy(function(w){ return w.recoverOff; });
    var hlDrop  = topBy(function(w){ return w.cancel + w.drop; });
    var hlConvName = (hlConv.name && hlConv.val > 0) ? hlConv.name : '';
    var convDetail = hlConvName ? ('방문' + assigneeWeek[hlConvName].visit + '→오더' + assigneeWeek[hlConvName].order) : '';
    var hlDropName = (hlDrop.val > 0) ? hlDrop.name : '';
    var hlDropSoj  = hlDropName
      ? Object.keys(assigneeWeek[hlDropName].soj).map(function(k){ return k + ':' + assigneeWeek[hlDropName].soj[k]; }).join(';')
      : '';

    const hlStartRow = cohortStartRow + 1 + cohortRows.length + 2;
    sheet.getRange(hlStartRow, 1, 1, 4).setValues([['주간하이라이트','이름','값','부가']]);
    const hlRows = [
      ['매출왕',   hlSales.val > 0 ? hlSales.name : '-', hlSales.val > 0 ? won(hlSales.val) : '', ''],
      ['방문왕',   hlVisit.val > 0 ? hlVisit.name : '-', hlVisit.val > 0 ? hlVisit.val : '', ''],
      ['전환왕',   hlConvName || '-', hlConvName ? Math.round(hlConv.val * 100) + '%' : '', convDetail],
      ['홀딩회수', hlRecover.val > 0 ? hlRecover.name : '-', hlRecover.val > 0 ? hlRecover.val : '', ''],
      ['부재회수', hlRecoverOff.val > 0 ? hlRecoverOff.name : '-', hlRecoverOff.val > 0 ? hlRecoverOff.val : '', ''],
      ['결번진단', hlDropName || '-', hlDrop.val > 0 ? hlDrop.val : '', hlDropSoj]
    ];
    sheet.getRange(hlStartRow + 1, 1, hlRows.length, 4).setValues(hlRows);
    Logger.log('주간 하이라이트 — 매출왕 ' + hlSales.name + ' / 방문왕 ' + hlVisit.name +
               ' / 전환왕 ' + (hlConvName || '없음') + ' / 홀딩회수 ' + hlRecover.name + ' / 결번 ' + (hlDropName || '없음'));

    var _spendAllFixed = 0;
    for (var _mk in MONTH_SPEND_TOTAL) { _spendAllFixed += MONTH_SPEND_TOTAL[_mk]; }
    var _spendThisSum = 0;
    for (var _ck in spendThis) { if (_ck !== 'CPA') _spendThisSum += (spendThis[_ck] || 0); }
    _spendThisSum += (TENPING_DEPOSIT[thisYYMM] || 0);
    var _spendAll = _spendAllFixed + _spendThisSum;
    var _roasAll = _spendAll ? +(allSales / _spendAll).toFixed(2) : 0;
    var spendStartRow = hlStartRow + 1 + hlRows.length + 2;
    sheet.getRange(spendStartRow, 1, 1, 2).setValues([['전체광고비','값']]);
    sheet.getRange(spendStartRow + 1, 1, 4, 2).setValues([
      ['전체 광고비',   _spendAll],
      ['종결월 확정(5~8월)', _spendAllFixed],
      ['이번달 라이브',  _spendThisSum],
      ['전체 ROAS',     _roasAll]
    ]);
    sheet.getRange(spendStartRow + 1, 2, 3, 1).setNumberFormat('0');
    Logger.log('[전체광고비] 확정(5~8) ' + _spendAllFixed.toLocaleString() +
               ' + 이번달 ' + _spendThisSum.toLocaleString() +
               ' = ' + _spendAll.toLocaleString() + ' / 전체ROAS ' + _roasAll);

    // ════════════════════════════════════════════════════════════
// [캘린더뷰] 기존 노션 날짜별 유입 — getLeadStats 맨 끝에 추가
//
//   위치: getLeadStats 함수 안, "exportSchedule(allResults);" 바로 윗줄에 붙여넣기.
//   ⚠️ 기존 로직·숫자 0 수정. 요약 시트 맨 끝에 '일자별유입' 블록만 추가.
//      dashboard가 라벨('일자별유입')로 찾으므로 뒤에 붙여도 기존 블록 안 밀림.
//
//   집계: 신청일(date) 기준 날짜별 유입 건수. 이번달 + 지난달치.
//        allResults 루프를 또 돌지 않고, 이미 파싱된 값 재활용용으로 가볍게 재집계.
// ════════════════════════════════════════════════════════════

    // ── [캘린더뷰] 일자별 유입 집계 (신청일 기준, 최근 60일) ──
    var _dailyInflow = {};   // 'yyyy-MM-dd' → 건수
    var _calSince = new Date(now.getTime() - 62*86400000);
    allResults.forEach(function(page){
      var props = page.properties;
      var nameC = (props['이름'] && props['이름'].title && props['이름'].title[0]) ? props['이름'].title[0].plain_text : '';
      var srcC  = (props['리드출처'] && props['리드출처'].select) ? props['리드출처'].select.name : '';
      var salC  = (props['매출'] && props['매출'].number) ? props['매출'].number : 0;
      if (!nameC && !srcC && !salC) return;
      var dstr = (props['신청일'] && props['신청일'].date) ? props['신청일'].date.start : page.created_time;
      var d = new Date(dstr);
      if (isNaN(d.getTime()) || d < _calSince) return;
      var key = Utilities.formatDate(d, 'GMT+9', 'yyyy-MM-dd');
      _dailyInflow[key] = (_dailyInflow[key] || 0) + 1;
    });
    // 요약 시트 맨 끝에 '일자별유입' 블록 기록 (A=날짜, B=건수)
    var _calStartRow = sheet.getLastRow() + 2;
    sheet.getRange(_calStartRow, 1, 1, 2).setValues([['일자별유입','건수']]);
    var _calRows = Object.keys(_dailyInflow).sort().map(function(k){ return [k, _dailyInflow[k]]; });
    if (_calRows.length > 0) {
      sheet.getRange(_calStartRow + 1, 1, _calRows.length, 2).setValues(_calRows);
      sheet.getRange(_calStartRow + 1, 2, _calRows.length, 1).setNumberFormat('0');
    }
    Logger.log('[캘린더뷰] 기존노션 일자별유입 ' + _calRows.length + '일치 기록');
    // ── 캘린더뷰 블록 끝 ──

    exportSchedule(allResults);
    exportSituation(allResults);
    Logger.log('완료! (모수 ' + allResults.length + '건)');
  } catch (err) {
    Logger.log('getLeadStats 에러 (시트 유지): ' + err.toString());
  }
}

function exportSchedule(allResults) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const schedule = [];

  allResults.forEach(page => {
    const props    = page.properties;
    const name     = props['이름']?.title?.[0]?.plain_text || '';
    const grade    = props['학년']?.select?.name || '';
    const assignee = resolveAssignee(props);
    const status   = _statusOf(props);

    const _signStr = props['신청일']?.date?.start || page.created_time;
    const _signMon = _signStr ? (new Date(_signStr).getMonth() + 1) + '월' : '';
    const _srcRaw = (props['소스']?.select?.name
                  || (props['소스']?.rich_text || []).map(rt => rt.plain_text).join('')
                  || '').trim().toLowerCase();
    let _ch = '';
    if (['meta_ad','ig','inbody','fb','og'].includes(_srcRaw)) _ch = '메타';
    else if (_srcRaw === 'tenping' || _srcRaw === 'adlix') _ch = '텐핑';
    else if (_srcRaw.indexOf('kakao') >= 0 || _srcRaw === '모먼트') _ch = '카카오';
    else if (_srcRaw.indexOf('naver') >= 0) _ch = '네이버';
    else if (['insta','ad','reviews','blog','cafe','event','promotion3'].includes(_srcRaw)) _ch = '무료';
    else if (_srcRaw === 'daangn' || _srcRaw === 'carrot') _ch = '당근';
    const cohort = _signMon ? (_ch ? _signMon + '·' + _ch : _signMon) : '';

    const visitDateStr = props['방문 일정']?.date?.start || null;
    if (visitDateStr) {
      const visitDate = new Date(visitDateStr);
      visitDate.setHours(0, 0, 0, 0);
      if (visitDate >= today && status !== '방문취소') {   // [2026-12-08] 오더·결보·미납으로 바뀐 방문도 세팅이라 일정에 남긴다(상태 값을 같이 내보냄). 방문취소만 제외 — [2026-12-07] 이찬혁 건
        const timeStr = visitDateStr.length > 10 ? visitDateStr.substring(11, 16) : '';
        schedule.push({ date: visitDate, time: timeStr, name, grade, type: 'visit', sales: '', assignee, pageId: page.id, cohort: cohort, status: status });
      }
    }

    const isOrder = status === '오더' || status === '미납';
    if (isOrder) {
      const payDateStr = props['결제일']?.date?.start || null;
      if (payDateStr) {
        const payDate  = new Date(payDateStr);
        payDate.setHours(0, 0, 0, 0);
        const salesRaw = props['매출']?.number || 0;
        if (salesRaw > 0) {
          schedule.push({ date: payDate, time: '', name, grade, type: 'order', sales: String(salesRaw), assignee, pageId: page.id, cohort: cohort });
        }
      }
    }
  });

  schedule.sort((a, b) => {
    if (a.date.getTime() !== b.date.getTime()) return a.date - b.date;
    if (a.time !== b.time) return (a.time || '99:99').localeCompare(b.time || '99:99');
    return a.type.localeCompare(b.type);
  });

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName('schedule') || ss.insertSheet('schedule');
  sheet.clear();

  const rows = [['날짜','시간','이름','학년','타입','매출','담당자','pageId','코호트','상태']];
  schedule.forEach(s => {
    const dateStr = Utilities.formatDate(s.date, Session.getScriptTimeZone(), 'yyyy-MM-dd');
    rows.push([dateStr, s.time, s.name, s.grade, s.type, s.sales, s.assignee, s.pageId || '', s.cohort || '', s.status || '']);
  });
  sheet.getRange(1, 1, rows.length, 10).setValues(rows);
  Logger.log('일정 export: 방문 ' + schedule.filter(s=>s.type==='visit').length + '건 / 오더 ' + schedule.filter(s=>s.type==='order').length + '건');
}

function _pad2(n) { return String(n).padStart(2, '0'); }

function exportScheduleStandalone() {
  try {
    const allResults = collectLeadResults();
    exportSchedule(allResults);
  } catch (err) {
    Logger.log('exportScheduleStandalone 에러 (시트 유지): ' + err.toString());
  }
}

function exportSituation(allResults) {
  const todayStr = toKSTDateStr(new Date());
  const rows = [['pageId','이름','학년','담당자','상태','방문일','방문시간','우선','중간관리']];

  function shortGrade(g) {
    if (!g) return '';
    if (g.indexOf('초') >= 0) { var m = g.match(/\d+/); return m ? '초'+m[0] : '초'; }
    if (g.indexOf('중') >= 0) { var m = g.match(/\d+/); return m ? '중'+m[0] : '중'; }
    if (g.indexOf('고') >= 0) { var m = g.match(/\d+/); return m ? '고'+m[0] : '고'; }
    return g;
  }
  function safe(s) { return String(s || '').replace(/,/g, ' ').trim(); }

  allResults.forEach(function(page) {
    const props = page.properties;
    const name = props['이름']?.title?.[0]?.plain_text || '';
    if (!name) return;

    const status = _statusOf(props);
    if (status === '오더' || status === '결보' || status === '미납') return;

    const assignee = resolveAssignee(props);
    const visitStr = props['방문 일정']?.date?.start || '';
    const visitDate = visitStr ? visitStr.substring(0, 10) : '';
    const visitTime = (visitStr && visitStr.length > 10) ? visitStr.substring(11, 16) : '';
    const prioProp = props['📌 우선'] || props['우선'] || props['📌우선'];
    const priority  = (prioProp && prioProp.checkbox) ? 1 : 0;
    const midDone   = props['중간관리']?.checkbox ? 1 : 0;
    const isHold    = status.indexOf('홀딩') >= 0;

    const hasFutureVisit = visitDate && (visitDate >= todayStr);
    if (!(hasFutureVisit || isHold || priority)) return;

    rows.push([
      page.id, safe(name), shortGrade(props['학년']?.select?.name || ''),
      safe(assignee), safe(status), visitDate, visitTime, priority, midDone
    ]);
  });

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName('situation') || ss.insertSheet('situation');
  sheet.clear();
  sheet.getRange(1, 1, rows.length, 9).setValues(rows);
  Logger.log('상황판 export: ' + (rows.length - 1) + '건');
}

// [2026-09-05] 원장(리드요약_원장)에서 order매출 (전사 + 담당자별) 집계.
function fetchLedgerCancel_(monthStart, lastMonthStart, lastMonthEnd, weekStart, lastWeekStart) {
  var out = { month:0, last:0, all:0, sMonth:0, sLast:0, sAll:0, sWeek:0, sLastWeek:0, mgr:{}, ord:[] };   // ord = 원장 order 줄(이름·담당자·금액·기간) — 유입월·경로·캠페인 매출용
  try {
    var url = 'https://docs.google.com/spreadsheets/d/1lfvUHZcm58JX_dVEkj-5jGEf16W1__w90HUwSWd2IGU'
            + '/gviz/tq?tqx=out:csv&headers=0&gid=431762866';
    var res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) { Logger.log('[원장] fetch 실패 ' + res.getResponseCode()); return out; }
    var rows = res.getContentText().trim().split('\n').map(function(r){
      return r.split(',').map(function(c){ return c.trim().replace(/^"|"$/g,''); });
    });
    function ensureMgr(m){ if(!out.mgr[m]) out.mgr[m]={ m:0,l:0,a:0, sm:0,sl:0,sa:0, om:0,ol:0,oa:0 }; return out.mgr[m]; }
    rows.forEach(function(r){
      var dstr = String(r[0]||'').trim();
      if (!/^\d{4}-\d{2}-\d{2}/.test(dstr)) return;
      var d = new Date(dstr);
      if (isNaN(d.getTime())) return;
      var mgr   = (r[6] || '').trim();
      var state = (r[4] || '').trim();
      var _sang = (r[11] || '').trim();   // 상담칸(B열) — QUERY select에 Col13 추가 필요
      var isNF  = (_sang==='파인더웹마'||_sang==='메이킷웹마'||_sang==='우린웹마');   // 신규퍼널 → 담당자 순위 제외(전사엔 포함)
      var salesRaw = parseFloat(r[5]) || 0;
      var cxRaw    = parseFloat(r[8]) || 0;
      var bucket = null;
      if (d >= monthStart)                              bucket = 'm';
      else if (d >= lastMonthStart && d < lastMonthEnd) bucket = 'l';
      if (cxRaw > 0) {
        var camt = cxRaw * 1000;
        out.all += camt;
        if (bucket === 'm') out.month += camt;
        if (bucket === 'l') out.last  += camt;
        if (mgr && !isNF) { var mc = ensureMgr(mgr); mc.a += camt;
                   if (bucket==='m') mc.m += camt; if (bucket==='l') mc.l += camt; }
      }
      if (state === 'order' && salesRaw > 0) {
        var samt = salesRaw * 1000;
        out.sAll += samt;
        out.ord.push({ name: String(r[2]||'').trim(), mgr: mgr, amt: samt, b: bucket, nf: isNF, d: dstr.slice(0,10), g: String(r[3]||'').trim(), pid: String(r[7]||'').trim().replace(/-/g,'') });
        if (bucket === 'm') out.sMonth += samt;
        if (bucket === 'l') out.sLast  += samt;
        // ★ 주간 (원장 기준, 취소 반영)
        if (weekStart && d >= weekStart) out.sWeek += samt;
        else if (weekStart && lastWeekStart && d >= lastWeekStart && d < weekStart) out.sLastWeek += samt;
        if (mgr && !isNF) {
          var ms = ensureMgr(mgr); ms.sa += samt; ms.oa++;
          if (bucket === 'm') { ms.sm += samt; ms.om++; }
          if (bucket === 'l') { ms.sl += samt; ms.ol++; }
        }
      }
    });
    Logger.log('[원장] 전사 순매출 이번달 ' + Math.round(out.sMonth/10000) + '만 / 지난달 '
             + Math.round(out.sLast/10000) + '만 / 이번주 ' + Math.round(out.sWeek/10000) + '만 / 지난주 ' + Math.round(out.sLastWeek/10000) + '만');

    // ── ★ [2026-11-01 버그수정] 월종결 보강 ──
    //   월초에 지난달 실적을 '월종결' 탭으로 옮기면 원장(gid=431762866)에서 그 달이 통째로 빠져
    //   지난달 취소(·매출)가 0으로 뜨던 버그. 월종결에서 지난달분만 읽어 채운다.
    //   원장에서 이미 읽힌 항목(>0)은 건드리지 않으므로 이중 가산 없음.
    var _needCx    = (out.last  === 0);
    var _needSales = (out.sLast === 0);
    if (_needCx || _needSales) {
      try {
        var _mcUrl = 'https://docs.google.com/spreadsheets/d/e/2PACX-1vTBUBxnTPPn_AebCqxIC8Q2x-5V3VuvIY6MM6QlgKVUUA7Bbjh3jMO7q6i4sDgQse-UKsNGe5Hxt7QF'
                   + '/pub?gid=1739211827&single=true&output=csv';
        var _mcRes = UrlFetchApp.fetch(_mcUrl, { muteHttpExceptions: true });
        if (_mcRes.getResponseCode() === 200) {
          // ★ 월종결은 raw 시트라 특이사항 칸에 따옴표+콤마가 들어있다
          //   ("10/5장가영형제건(세팅,건수미포함)"). 단순 split(',')이면 컬럼이 밀려
          //   취소매출을 엉뚱한 칸에서 읽으므로 따옴표를 처리하는 파서를 쓴다.
          var _mcParse = function(t){
            var out2=[], row=[], cur='', q=false;
            for (var _p=0; _p<t.length; _p++){
              var ch=t.charAt(_p);
              if (q){
                if (ch==='"'){ if (t.charAt(_p+1)==='"'){ cur+='"'; _p++; } else q=false; }
                else cur+=ch;
              }
              else if (ch==='"'){ q=true; }
              else if (ch===','){ row.push(cur); cur=''; }
              else if (ch==='\n'){ row.push(cur); out2.push(row); row=[]; cur=''; }
              else if (ch!=='\r'){ cur+=ch; }
            }
            if (cur!=='' || row.length){ row.push(cur); out2.push(row); }
            return out2;
          };
          var _mcRows = _mcParse(_mcRes.getContentText().trim()).map(function(r){
            return r.map(function(c){ return String(c||'').trim(); });
          });
          var _mcH = _mcRows.shift() || [];
          var _mci = function(n){ for (var i=0;i<_mcH.length;i++){ if (_mcH[i]===n) return i; } return -1; };
          var _iD   = _mci('날짜'), _iS = _mci('매출'), _iCx = _mci('취소매출');
          var _iMgr = _mci('담당자'), _iSang = _mci('상담'), _iSt = _mci('상태');
          // 월종결은 여러 달이 누적돼 있으므로 '지난달'에 해당하는 행만 집계
          var _lastY = lastMonthStart.getFullYear(), _lastMo = lastMonthStart.getMonth() + 1;
          var _mcMonthOf = function(ds){
            var s = String(ds||'').trim(); if (!s) return null;
            var m = s.match(/^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})/);
            if (m) return { y:+m[1], mo:+m[2] };
            m = s.match(/(\d{1,2})\s*월\s*(\d{1,2})/);          // "10월 01일"
            if (m) return { y:null, mo:+m[1] };
            var d2 = new Date(s);
            if (!isNaN(d2.getTime())) return { y:d2.getFullYear(), mo:d2.getMonth()+1 };
            return null;
          };
          var _cxAdd = 0, _sAdd = 0, _rowN = 0;
          _mcRows.forEach(function(r){
            if (_iD < 0) return;
            var mm = _mcMonthOf(r[_iD]);
            if (!mm) return;
            if (mm.mo !== _lastMo) return;
            if (mm.y !== null && mm.y !== _lastY) return;
            _rowN++;
            var mgr2   = _iMgr  >= 0 ? (r[_iMgr]  || '').trim() : '';
            var sang2  = _iSang >= 0 ? (r[_iSang] || '').trim() : '';
            var state2 = _iSt   >= 0 ? (r[_iSt]   || '').trim() : '';
            var isNF2  = (sang2==='파인더웹마' || sang2==='메이킷웹마' || sang2==='우린웹마');
            if (_needCx && _iCx >= 0) {
              var cx2 = parseFloat(r[_iCx]) || 0;
              if (cx2 > 0) {
                var camt2 = cx2 * 1000;
                out.last += camt2; out.all += camt2; _cxAdd += camt2;
                if (mgr2 && !isNF2) { var mc2 = ensureMgr(mgr2); mc2.l += camt2; mc2.a += camt2; }
              }
            }
            if (_needSales && _iS >= 0) {
              var sv2 = parseFloat(r[_iS]) || 0;
              if (sv2 > 0 && (state2 === '' || state2 === 'order')) {
                var samt2 = sv2 * 1000;
                out.sLast += samt2; out.sAll += samt2; _sAdd += samt2;
                if (mgr2 && !isNF2) { var ms2 = ensureMgr(mgr2); ms2.sl += samt2; ms2.sa += samt2; ms2.ol++; ms2.oa++; }
              }
            }
          });
          Logger.log('[월종결 보강] ' + _lastY + '-' + _lastMo + ' 대상 ' + _rowN + '행 / 취소 +'
                   + Math.round(_cxAdd/10000) + '만 / 매출 +' + Math.round(_sAdd/10000) + '만'
                   + ' (needCx=' + _needCx + ', needSales=' + _needSales + ')');
        } else {
          Logger.log('[월종결 보강] fetch 실패 ' + _mcRes.getResponseCode());
        }
      } catch(e2) { Logger.log('[월종결 보강] 예외: ' + e2); }
    }
  } catch(e) { Logger.log('[원장] 예외: ' + e); }
  return out;
}

// [2026-09-19] 방식 D — dashboard 산출물을 execData에 저장. dashboard.html이 읽음(경영진 전용).
//   요약·schedule·순위이력 시트 + 원장(취소gid). getLeadStats/saveDailyRank 실행 후 호출.
function saveDashToFirestore() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  // 대쉬보드 스프레드시트 내 탭들을 2차원 배열로 → execData
  var TABS = { 'dash-summary':'요약', 'dash-schedule':'schedule', 'dash-rank':'순위이력', 'dash-metaspend':'메타광고비' };
  Object.keys(TABS).forEach(function(key){
    try{
      var sh = ss.getSheetByName(TABS[key]);
      if(!sh){ Logger.log('❌ '+TABS[key]+' 시트 없음'); return; }
      var clean = sh.getDataRange().getDisplayValues();
      _saveToExecData(key, { rows:clean });
      Logger.log('🔐 execData/'+key+' 저장 ('+clean.length+'행)');
    }catch(e){ Logger.log('❌ '+key+' 예외: '+e); }
  });
  // 원장 취소(gid=431762866) — dashboard가 CANCEL_CSV로 읽던 것
  try{
    var url='https://docs.google.com/spreadsheets/d/1lfvUHZcm58JX_dVEkj-5jGEf16W1__w90HUwSWd2IGU/gviz/tq?tqx=out:csv&headers=0&gid=431762866';
    var res=UrlFetchApp.fetch(url,{muteHttpExceptions:true});
    if(res.getResponseCode()===200){
      var rows2=res.getContentText().trim().split('\n').map(function(r){
        return r.split(',').map(function(c){ return c.trim().replace(/^"|"$/g,''); });
      });
      _saveToExecData('dash-cancel', { rows:rows2 });
      Logger.log('🔐 execData/dash-cancel 저장 ('+rows2.length+'행)');
    }
  }catch(e){ Logger.log('❌ dash-cancel 예외: '+e); }
}

// execData 저장 (아라위키의 _saveToExecData와 동일 — 대쉬보드 프로젝트용 사본)
function _saveToExecData(docId, dataObj) {
  try {
    var token = ScriptApp.getOAuthToken();
    var url = 'https://firestore.googleapis.com/v1/projects/dashboard-88ba4/databases/(default)/documents/execData/' + encodeURIComponent(docId);
    var payload = { fields: {
      json:    { stringValue: JSON.stringify(dataObj) },
      updated: { stringValue: Utilities.formatDate(new Date(),'Asia/Seoul','yyyy-MM-dd HH:mm:ss') }
    } };
    var res = UrlFetchApp.fetch(url, {
      method:'patch', headers:{ Authorization:'Bearer '+token },
      contentType:'application/json', payload:JSON.stringify(payload), muteHttpExceptions:true
    });
    if(res.getResponseCode()!==200) Logger.log('❌ execData 저장 실패 '+res.getResponseCode()+': '+res.getContentText().slice(0,300));
  } catch(e){ Logger.log('❌ execData 저장 예외: '+e); }
}

function checkWeekSales(){
  var now=new Date();
  function startOfWeek(d){var x=new Date(d.getFullYear(),d.getMonth(),d.getDate());var dow=x.getDay();x.setDate(x.getDate()-(dow===0?6:dow-1));return x;}
  var weekStart=startOfWeek(now);
  var lastWeekStart=new Date(weekStart); lastWeekStart.setDate(weekStart.getDate()-7);
  var url='https://docs.google.com/spreadsheets/d/1lfvUHZcm58JX_dVEkj-5jGEf16W1__w90HUwSWd2IGU/gviz/tq?tqx=out:csv&headers=0&gid=431762866';
  var res=UrlFetchApp.fetch(url,{muteHttpExceptions:true});
  var rows=res.getContentText().trim().split('\n').map(function(r){return r.split(',').map(function(c){return c.trim().replace(/^"|"$/g,'');});});
  var wk=0,lwk=0,wkCnt=0,lwkCnt=0;
  rows.forEach(function(r){
    var dstr=String(r[0]||'').trim();
    if(!/^\d{4}-\d{2}-\d{2}/.test(dstr))return;
    var d=new Date(dstr); if(isNaN(d.getTime()))return;
    var state=(r[4]||'').trim(), sales=parseFloat(r[5])||0;
    if(state==='order'&&sales>0){
      if(d>=weekStart){wk+=sales;wkCnt++;}
      else if(d>=lastWeekStart&&d<weekStart){lwk+=sales;lwkCnt++;}
    }
  });
  Logger.log('주 시작일: '+Utilities.formatDate(weekStart,'GMT+9','yyyy-MM-dd (E)'));
  Logger.log('원장 이번주 order매출: '+Math.round(wk*1000/10000)+'만 ('+wkCnt+'건)');
  Logger.log('원장 지난주 order매출: '+Math.round(lwk*1000/10000)+'만 ('+lwkCnt+'건)');
}


// ════════════════════════════════════════════════════════════
// 메타 광고비 자동 조회 — [1단계: 검증용] 로그 출력만, AD_SPEND 자동수정 안 함
//   대쉬보드 프로젝트에 추가. META_ADS_TOKEN 필요.
//
//   매일 아침 실행 → 로그에 "AD_SPEND/CAMPAIGN_SPEND에 넣을 값" 출력.
//   네가 수동값이랑 대조 → 며칠 일치 확인되면 2단계(완전자동)로.
//
//   규칙 (state.md):
//   · spend(사용금액) 기준 — results/lead 아님
//   · 어제까지(확정구간) — 당일은 미확정이라 제외
//   · 위너테스트 세트 = ad레벨로 그룹 합산 (위너노트필기/MLST/노트릴스/캐러셀국세청첨삭)
//   · 분리 캠페인(우혜림/장윤호/김윤호) = 제외 (기존 AD_SPEND에 넣으면 중복)
//   · VAT 별도 (메타 spend는 원래 VAT 별도라 그대로)
// ════════════════════════════════════════════════════════════

var META_AD_ACCT = '1397954958746130';
var META_WINNER_CAMP_ID = '120254223415250667';   // 위너테스트 세트 캠페인 ID

// 분리 캠페인 — 기존 AD_SPEND에서 제외 (campaign_name 포함 매칭)
var META_SPLIT_CAMPAIGNS = ['우혜림', '장윤호', '김윤호'];

// 위너세트 하위 ad → 그룹키 (state.md campaignGroupOf/sojKeyOf 규칙)
function metaWinnerGroup(adName) {
  var c = adName || '';
  if (/노트필기_(시간압박|관리부재|방법제시|학원무용)/.test(c)) return '위너노트필기';
  if (/^MLST_|_MLST_/.test(c))     return '위너MLST';
  if (/노트릴스_재편집/.test(c))    return '위너노트릴스';
  if (/국세청첨삭/.test(c))         return '캐러셀_국세청첨삭';
  return '위너기타';   // 매칭 안 되면 별도 표시 (규칙 추가 필요 신호)
}

// 캠페인명 → CAMPAIGN_SPEND 키 (위너세트 외 기존 캠페인)
function metaCampKey(name) {
  var c = (name || '').trim();
  // 기존 CAMPAIGN_SPEND 키와 일치시킴 (필요시 여기 매핑 추가)
  return c;
}

function _metaFetch(url) {
  var res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) {
    throw new Error('HTTP ' + res.getResponseCode() + ': ' + res.getContentText().substring(0, 200));
  }
  return JSON.parse(res.getContentText());
}

function metaSpendCheck() {
  var token = PropertiesService.getScriptProperties().getProperty('META_ADS_TOKEN');
  if (!token) { Logger.log('❌ META_ADS_TOKEN 없음'); return; }

  // 어제까지 (확정 구간). 이번달 1일 ~ 어제.
  var now = new Date();
  var yymm = Utilities.formatDate(now, 'GMT+9', 'yyMM');
  var monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  var yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  // 어제가 이번달 1일보다 이전이면(월초 1일) 그냥 1일
  var since = Utilities.formatDate(monthStart, 'GMT+9', 'yyyy-MM-dd');
  var until = (yesterday >= monthStart)
    ? Utilities.formatDate(yesterday, 'GMT+9', 'yyyy-MM-dd')
    : since;

  Logger.log('════ 메타 광고비 자동조회 (검증) ════');
  Logger.log('기간: ' + since + ' ~ ' + until + ' (어제까지 확정)');
  Logger.log('기준월: ' + yymm);
  Logger.log('');

  // 1) 캠페인 레벨 조회
  var campUrl = 'https://graph.facebook.com/v18.0/act_' + META_AD_ACCT + '/insights'
    + '?level=campaign&fields=campaign_name,campaign_id,spend'
    + '&time_range=' + encodeURIComponent(JSON.stringify({since: since, until: until}))
    + '&limit=100&access_token=' + token;
  var campData = _metaFetch(campUrl);
  var camps = campData.data || [];

  var result = {};      // 키 → 광고비
  var splitSum = 0;     // 분리 캠페인 합 (제외 대상, 참고용)
  var winnerCampSpend = 0;
  var metaTotal = 0;    // AD_SPEND.메타광고 = 분리캠 제외 전체

  camps.forEach(function(r) {
    var name = r.campaign_name || '';
    var spend = Math.round(parseFloat(r.spend || 0));
    if (spend <= 0) return;

    // 분리 캠페인 제외
    var isSplit = META_SPLIT_CAMPAIGNS.some(function(k){ return name.indexOf(k) !== -1; });
    if (isSplit) { splitSum += spend; return; }

    // 위너세트는 ad레벨 재조회 (아래서 처리) — 여기선 합만 기록
    if (r.campaign_id === META_WINNER_CAMP_ID || name.indexOf('위너테스트') !== -1) {
      winnerCampSpend = spend;
      metaTotal += spend;
      return;
    }

    // 일반 캠페인
    var key = metaCampKey(name);
    result[key] = (result[key] || 0) + spend;
    metaTotal += spend;
  });

  // 2) 위너세트 ad레벨 조회 → 그룹 합산
  var winnerGroups = {};
  if (winnerCampSpend > 0) {
    var adUrl = 'https://graph.facebook.com/v18.0/act_' + META_AD_ACCT + '/insights'
      + '?level=ad&fields=ad_name,spend'
      + '&filtering=' + encodeURIComponent(JSON.stringify([{field:'campaign.id', operator:'IN', value:[META_WINNER_CAMP_ID]}]))
      + '&time_range=' + encodeURIComponent(JSON.stringify({since: since, until: until}))
      + '&limit=100&access_token=' + token;
    try {
      var adData = _metaFetch(adUrl);
      (adData.data || []).forEach(function(a) {
        var g = metaWinnerGroup(a.ad_name || '');
        var sp = Math.round(parseFloat(a.spend || 0));
        if (sp > 0) winnerGroups[g] = (winnerGroups[g] || 0) + sp;
      });
    } catch(e) {
      Logger.log('⚠️ 위너세트 ad레벨 조회 실패: ' + e);
    }
  }

  // ── 출력 ──
  Logger.log('─── AD_SPEND[\'' + yymm + '\'].메타광고 ───');
  Logger.log('  ' + metaTotal.toLocaleString() + '   ← 이 값으로 교체');
  Logger.log('');
  Logger.log('─── CAMPAIGN_SPEND (일반 캠페인) ───');
  Object.keys(result).sort(function(a,b){ return result[b]-result[a]; }).forEach(function(k) {
    Logger.log("  '" + k + "': { '" + yymm + "': " + result[k] + " }");
  });
  Logger.log('');
  Logger.log('─── CAMPAIGN_SPEND (위너세트 그룹) ───');
  var wSum = 0;
  Object.keys(winnerGroups).forEach(function(g) {
    Logger.log("  '" + g + "': { '" + yymm + "': " + winnerGroups[g] + " }");
    wSum += winnerGroups[g];
  });
  Logger.log('  (위너그룹 합 ' + wSum.toLocaleString() + ' vs 캠페인레벨 ' + winnerCampSpend.toLocaleString() + ' — 일치해야 정상)');
  Logger.log('');
  Logger.log('─── 참고 ───');
  Logger.log('  분리 캠페인(제외) 합: ' + splitSum.toLocaleString() + '원 (우혜림/장윤호/김윤호 — 별도 대시보드)');
  Logger.log('  메타광고 총합(분리제외): ' + metaTotal.toLocaleString() + '원');
  Logger.log('');
  Logger.log('⚠️ 위 값을 수동 CAMPAIGN_SPEND/AD_SPEND와 대조. 며칠 일치하면 완전자동 전환.');
  if (winnerGroups['위너기타']) {
    Logger.log('🔴 "위너기타" 발생 — 새 소재 그룹 규칙 추가 필요 (metaWinnerGroup 함수).');
  }
}

// ════════════════════════════════════════════════════════════
// 메타 광고비 → 시트 자동 저장 (대쉬보드 프로젝트)
//   매일 7시반 트리거. 메타 긁어서 '메타광고비' 탭에 기록.
//   getLeadStats가 이 탭에서 이번달 광고비를 읽음 (loadMetaSpend_).
//
//   · 이번달(현재 YYMM)만 자동. 과거월은 getLeadStats 코드값 유지.
//   · 위너세트 ad레벨 합산 / 분리캠 제외 / 노트필기릴스 매핑 반영.
//   · 탭 없으면 자동 생성.
// ════════════════════════════════════════════════════════════

var META_ADS_TOKEN2 = PropertiesService.getScriptProperties().getProperty('META_ADS_TOKEN');
var META_AD_ACCT2   = '1397954958746130';
var META_WINNER_ID2 = '120254223415250667';   // 위너테스트 세트
var META_SPEND_SHEET = '메타광고비';

// 분리 캠페인 (기존 AD_SPEND 제외)
var META_SPLIT2 = ['우혜림', '장윤호', '김윤호'];

// 메타 캠페인명 → 코드 CAMPAIGN_SPEND 키 매핑 (이름 바뀐 것만)
var META_NAME_MAP = {
  'ARA_노트필기릴스_전환_2607': 'AD_노트필기릴스_방학점검_2607'
  // 앞으로 메타에서 캠페인명 바뀌면 여기 추가
};
function metaMapKey2(name){ var c=(name||'').trim(); return META_NAME_MAP[c] || c; }

// 위너세트 하위 ad → 그룹키
function metaWinnerGroup2(adName){
  var c = adName || '';
  if (/노트필기_(시간압박|관리부재|방법제시|학원무용)/.test(c)) return '위너노트필기';
  if (/^MLST_|_MLST_/.test(c))     return '위너MLST';
  if (/노트릴스_재편집/.test(c))    return '위너노트릴스';
  if (/국세청첨삭/.test(c))         return '캐러셀_국세청첨삭';
  return '위너기타';
}

function _metaFetch2(url){
  var res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) throw new Error('HTTP '+res.getResponseCode()+': '+res.getContentText().substring(0,200));
  return JSON.parse(res.getContentText());
}

// ── 메인: 메타 긁어서 시트 저장 (★ 그로스별 광고비 = adset 레벨 쪼개기) ──
//   [2026-10-07] 그로스 3명 = "신규 퍼널 테스트" 캠페인의 광고세트(adset)로 분리됨.
//     광고세트명: "우혜림 소재" / "장윤호 소재" / "김윤호 소재"
//   총괄 = 메타(3명 adset 제외) + 카카오 + 네이버브랜드 + 네이버파워컨텐츠.
function saveMetaSpendToSheet(){
  try{
    var token = META_ADS_TOKEN2;
    if(!token){ Logger.log('❌ META_ADS_TOKEN 없음'); return; }

    // 로컬 헬퍼: 그로스 담당자 판별 — 캠페인/adset명에 우혜림·장윤호·김윤호 포함 여부
    function _growthWho(nm){
      var n=String(nm||''), G=['우혜림','장윤호','김윤호'];
      for(var i=0;i<G.length;i++){ if(n.indexOf(G[i])!==-1) return G[i]; }
      return null;
    }
    // 로컬 헬퍼: 그로스 소재(ad)별 연령 적합도 — 한 기간(since~until). {adn:{c:핵심리드,n:총리드}}
    //   (세그먼트 적합도 whMetaAgeBreakdown과 별개 — 이건 소재별 _적합_ 용)
    function _growthAgeFit_(acct, since, until){
      var out={};
      var url='https://graph.facebook.com/v18.0/act_'+acct+'/insights'
        +'?level=ad&breakdowns=age&fields=campaign_name,ad_name,actions'
        +'&time_range='+encodeURIComponent(JSON.stringify({since:since,until:until}))
        +'&limit=500&access_token='+token;
      (_metaFetch2(url).data||[]).forEach(function(a){
        if(!_growthWho(a.campaign_name||'')) return;
        var adn=(a.ad_name||'').trim(); if(!adn) return;
        var lead=0; (a.actions||[]).forEach(function(x){ if(x.action_type==='onsite_conversion.lead_grouped') lead+=parseInt(x.value||0); });
        if(lead<=0) return;
        var core=(a.age==='35-44'||a.age==='45-54')?lead:0;
        var o=out[adn]||(out[adn]={c:0,n:0});
        o.c+=core; o.n+=lead;
      });
      return out;
    }

    var now = new Date();
    var yymm = Utilities.formatDate(now, 'GMT+9', 'yyMM');
    var monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    var yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate()-1);
    var since = Utilities.formatDate(monthStart, 'GMT+9', 'yyyy-MM-dd');
    var until = (yesterday>=monthStart) ? Utilities.formatDate(yesterday,'GMT+9','yyyy-MM-dd') : since;

    var splitByName = { '우혜림':0, '장윤호':0, '김윤호':0 };

    // 1) 캠페인 레벨
    var campUrl = 'https://graph.facebook.com/v18.0/act_'+META_AD_ACCT2+'/insights'
      + '?level=campaign&fields=campaign_name,campaign_id,spend'
      + '&time_range='+encodeURIComponent(JSON.stringify({since:since,until:until}))
      + '&limit=100&access_token='+token;
    var camps = (_metaFetch2(campUrl).data) || [];

    var result = {};
    var metaTotal = 0, splitSum = 0, winnerCampSpend = 0, growthCampSpend = 0;

    camps.forEach(function(r){
      var name=r.campaign_name||'', spend=Math.round(parseFloat(r.spend||0));
      if(spend<=0) return;
      // ★ 그로스 캠페인: 사람분류는 adset에서(개명 대응) — 여기선 합만 + metaTotal 제외
      if(_growthWho(name)){ growthCampSpend+=spend; splitSum+=spend; return; }
      if(r.campaign_id===META_WINNER_ID2 || name.indexOf('위너테스트')!==-1){ winnerCampSpend=spend; metaTotal+=spend; return; }
      var key=metaMapKey2(name);
      result[key]=(result[key]||0)+spend;
      metaTotal+=spend;
    });

    // 2) 위너세트 ad레벨 → 그룹
    var winnerGroups={};
    if(winnerCampSpend>0){
      var adUrl='https://graph.facebook.com/v18.0/act_'+META_AD_ACCT2+'/insights'
        +'?level=ad&fields=ad_name,spend'
        +'&filtering='+encodeURIComponent(JSON.stringify([{field:'campaign.id',operator:'IN',value:[META_WINNER_ID2]}]))
        +'&time_range='+encodeURIComponent(JSON.stringify({since:since,until:until}))
        +'&limit=100&access_token='+token;
      try{
        (_metaFetch2(adUrl).data||[]).forEach(function(a){
          var g=metaWinnerGroup2(a.ad_name||''), sp=Math.round(parseFloat(a.spend||0));
          if(sp>0) winnerGroups[g]=(winnerGroups[g]||0)+sp;
        });
      }catch(e){ Logger.log('⚠️ 위너 ad레벨 실패: '+e); }
    }
    Object.keys(winnerGroups).forEach(function(g){ result[g]=(result[g]||0)+winnerGroups[g]; });

    // ★ 2-b) 그로스 사람분류 = adset 레벨. adset명(우혜림세트 등) 우선, 없으면 캠페인명.
    if(growthCampSpend>0){
      var gsUrl='https://graph.facebook.com/v18.0/act_'+META_AD_ACCT2+'/insights'
        +'?level=adset&fields=campaign_name,adset_name,spend'
        +'&time_range='+encodeURIComponent(JSON.stringify({since:since,until:until}))
        +'&limit=500&access_token='+token;
      try{
        (_metaFetch2(gsUrl).data||[]).forEach(function(a){
          if(!_growthWho(a.campaign_name||'')) return;
          var sp=Math.round(parseFloat(a.spend||0)); if(sp<=0) return;
          var who=_growthWho(a.adset_name||'') || _growthWho(a.campaign_name||'');
          if(who) splitByName[who]+=sp;
        });
      }catch(e){ Logger.log('⚠️ 그로스 adset 분류 실패: '+e); }
    }

    // ★ 2-c) 그로스 ad(소재) → _소재_<ad_name> (whBuildDashData가 매칭)
    var growthAds = {};
    if(growthCampSpend>0){
      var gaUrl='https://graph.facebook.com/v18.0/act_'+META_AD_ACCT2+'/insights'
        +'?level=ad&fields=campaign_name,ad_name,spend'
        +'&time_range='+encodeURIComponent(JSON.stringify({since:since,until:until}))
        +'&limit=200&access_token='+token;
      try{
        (_metaFetch2(gaUrl).data||[]).forEach(function(a){
          if(!_growthWho(a.campaign_name||'')) return;
          var sp=Math.round(parseFloat(a.spend||0)); if(sp<=0) return;
          var adn=(a.ad_name||'').trim();
          if(adn) growthAds[adn]=(growthAds[adn]||0)+sp;
        });
      }catch(e){ Logger.log('⚠️ 그로스 ad(소재) 조회 실패: '+e); }
    }

    // ★ 2-d) 그로스 소재 × 연령 → 기간별 타겟 적합도(핵심 35-54 %)
    //   오늘/주간(최근7일)/월간(이번달)/전체(~3개월) 각각 집계 호출(4회). time_increment 안 씀(빈응답 회피).
    //   growthFit[adn] = {t,w,m,a} (해당 기간 리드 없으면 null → HTML '집계 전')
    var growthFit = {};
    if(growthCampSpend>0){
      try{
        var _today  = Utilities.formatDate(now,'GMT+9','yyyy-MM-dd');
        var _wkFrom = Utilities.formatDate(new Date(now.getFullYear(),now.getMonth(),now.getDate()-6),'GMT+9','yyyy-MM-dd'); // 최근 7일
        var _allFrom= Utilities.formatDate(new Date(now.getFullYear(),now.getMonth()-2,1),'GMT+9','yyyy-MM-dd');           // 전체 = 최근 ~3개월
        // ★ [2026-11-02] 지난주/지난달 추가 — 월이 바뀌어도 직전 기간을 볼 수 있게
        var _lwFrom = Utilities.formatDate(new Date(now.getFullYear(),now.getMonth(),now.getDate()-13),'GMT+9','yyyy-MM-dd'); // 지난주 시작
        var _lwTo   = Utilities.formatDate(new Date(now.getFullYear(),now.getMonth(),now.getDate()-7), 'GMT+9','yyyy-MM-dd'); // 지난주 끝
        var _lmFrom = Utilities.formatDate(new Date(now.getFullYear(),now.getMonth()-1,1),'GMT+9','yyyy-MM-dd');              // 지난달 1일
        var _lmTo   = Utilities.formatDate(new Date(now.getFullYear(),now.getMonth(),0), 'GMT+9','yyyy-MM-dd');               // 지난달 말일
        var fT=_growthAgeFit_(META_AD_ACCT2, _today,  _today);  // 오늘
        var fW=_growthAgeFit_(META_AD_ACCT2, _wkFrom, _today);  // 이번주(최근7일)
        var fM=_growthAgeFit_(META_AD_ACCT2, since,   _today);  // 이번달(1일~)
        var fA=_growthAgeFit_(META_AD_ACCT2, _allFrom,_today);  // 전체
        var fLW=_growthAgeFit_(META_AD_ACCT2, _lwFrom, _lwTo);  // 지난주
        var fLM=_growthAgeFit_(META_AD_ACCT2, _lmFrom, _lmTo);  // 지난달
        var _pct=function(o){ return (o&&o.n>0)?Math.round(o.c/o.n*100):null; };
        var _names={}; [fT,fW,fM,fA,fLW,fLM].forEach(function(m){ Object.keys(m).forEach(function(k){ _names[k]=1; }); });
        Object.keys(_names).forEach(function(adn){
          growthFit[adn]={ t:_pct(fT[adn]), w:_pct(fW[adn]), m:_pct(fM[adn]), a:_pct(fA[adn]),
                           lw:_pct(fLW[adn]), lm:_pct(fLM[adn]) };
        });
        Logger.log('[적합도 기간] 오늘 '+_today+' / 이번주 '+_wkFrom+'~ / 지난주 '+_lwFrom+'~'+_lwTo+' / 이번달 '+since+'~ / 지난달 '+_lmFrom+'~'+_lmTo+' · 소재 '+Object.keys(growthFit).length+'개');
      }catch(e){ Logger.log('⚠️ 그로스 기간별 적합도 실패: '+e); }
    }

        // ★ 2-e) 그로스 소재 ON/OFF — /ads 엣지 (insights엔 effective_status 없음)
    //   ⚠️ fields의 campaign{name} 중괄호는 반드시 encodeURIComponent (안 하면 GAS "Invalid argument")
    //   [2026-10-21] 캠페인 분리로 동명 소재 2벌(구 PAUSED + 신 ACTIVE) 존재 →
    //   "같은 이름 중 하나라도 ACTIVE면 ON" 판정. (기존: PAUSED 복제본만 봐도 OFF 오판)
    //   그로스 판별도 캠페인명 외 세트명까지 확인 (다른 블록과 동일 기준).
    var growthOff = {};
    if(growthCampSpend>0){
      try{
        var stUrl='https://graph.facebook.com/v18.0/act_'+META_AD_ACCT2+'/ads'
          +'?fields='+encodeURIComponent('name,effective_status,campaign{name},adset{name}')
          +'&filtering='+encodeURIComponent(JSON.stringify([{field:'effective_status',operator:'IN',value:['ACTIVE','PAUSED','ADSET_PAUSED','CAMPAIGN_PAUSED']}]))
          +'&limit=500&access_token='+token;
        var _seen={}, _actv={};
        (_metaFetch2(stUrl).data||[]).forEach(function(a){
          var cn=(a.campaign&&a.campaign.name)||'', an=(a.adset&&a.adset.name)||'';
          if(!_growthWho(cn) && !_growthWho(an)) return;
          var nm=(a.name||'').trim(); if(!nm) return;
          var es=(a.effective_status||'').toUpperCase(); if(!es) return;
          _seen[nm]=true;
          if(es==='ACTIVE') _actv[nm]=true;
        });
        Object.keys(_seen).forEach(function(nm){ if(!_actv[nm]) growthOff[nm]=true; });
      }catch(e){ Logger.log('⚠️ 그로스 소재 상태 조회 실패: '+e); }
    }

    // ★ 2-f) 그로스 담당자별 일별 광고비 — adset 일별 spend(time_increment=1) → 세트명으로 사람 매칭.
    //   날짜별 유입(주간/월간 토글)처럼 보기 위함. until=어제까지(확정분). ds[date]={우,장,김}
    var growthDaily = {};
    if(growthCampSpend>0){
      try{
        // ★ [2026-11-11 FIX] 기존 31일 롤링 윈도우 버그.
        //   시트를 clearContents()로 매번 새로 쓰는데 _일별_ 행은 최근 31일만 수집 →
        //   월 중순이 되면 지난달 초순 일별 행이 통째로 사라지고, 대시보드 지난달 탭의
        //   3명 광고비(_growthMonthSpend = _일별 월별합)가 매일 줄어들었다.
        //   실측(11/10 시점): 파인더 588.1만 ← 실제 10월 638.2만 (10/1~10/9 50.1만 누락)
        //   → 31일 전 / 지난달 1일 중 더 이른 쪽부터 수집해 지난달을 항상 온전히 덮는다.
        var _roll   = new Date(now.getFullYear(), now.getMonth(), now.getDate()-31);
        var _lmFst  = new Date(now.getFullYear(), now.getMonth()-1, 1);
        var _dSince = Utilities.formatDate(_roll < _lmFst ? _roll : _lmFst,'GMT+9','yyyy-MM-dd'); // 주간+이번달+지난달 전체 커버
        var ddUrl='https://graph.facebook.com/v18.0/act_'+META_AD_ACCT2+'/insights'
          +'?level=adset&fields=campaign_name,adset_name,spend'
          +'&time_increment=1'
          +'&time_range='+encodeURIComponent(JSON.stringify({since:_dSince,until:until}))
          +'&limit=500&access_token='+token;
        (_metaFetch2(ddUrl).data||[]).forEach(function(a){
          if(!_growthWho(a.campaign_name||'')) return;
          var who=_growthWho(a.adset_name||'') || _growthWho(a.campaign_name||'');
          if(!who) return;
          var d=(a.date_start||'').trim(); if(!d) return;
          var sp=Math.round(parseFloat(a.spend||0)); if(sp<=0) return;
          var o=growthDaily[d]||(growthDaily[d]={'우혜림':0,'장윤호':0,'김윤호':0});
          o[who]+=sp;
        });
      }catch(e){ Logger.log('⚠️ 그로스 일별 광고비 실패: '+e); }
    }

    // ★ 2-g) 본사(메타) 일별 광고비 — 그로스 3명 제외 전체 메타 campaign, time_increment=1.
    //   그로스 일별(2-f)처럼 주간/월간 토글로 보기 위함. date_start별 spend 합.
    var mainDaily = {};   // date -> 메타 spend (그로스 제외, 본사·전체 메타)
    try{
      var _mdSince = Utilities.formatDate(new Date(now.getFullYear(),now.getMonth(),now.getDate()-31),'GMT+9','yyyy-MM-dd');
      var mdUrl='https://graph.facebook.com/v18.0/act_'+META_AD_ACCT2+'/insights'
        +'?level=campaign&fields=campaign_name,spend'
        +'&time_increment=1'
        +'&time_range='+encodeURIComponent(JSON.stringify({since:_mdSince,until:until}))
        +'&limit=800&access_token='+token;
      (_metaFetch2(mdUrl).data||[]).forEach(function(a){
        if(_growthWho(a.campaign_name||'')) return;   // 그로스 3명 제외 → 본사 몫
        var d=(a.date_start||'').trim(); if(!d) return;
        var sp=Math.round(parseFloat(a.spend||0)); if(sp<=0) return;
        mainDaily[d]=(mainDaily[d]||0)+sp;
      });
    }catch(e){ Logger.log('⚠️ 본사 일별 광고비 실패: '+e); }

    // ★ 3) 타채널(카카오·네이버) — 전부 "총괄"
    var _kakao=0, _naverBrand=0, _naverPC=0;
    try{ _kakao = sumSpendFromSheet('카카오모먼트', since, until); }catch(e){}
    try{ _naverBrand = sumSpendFromSheet('네이버SA', since, until, { onlyTypes:['BRAND_SEARCH','BRAND_SEARCH_FEE'] }); }catch(e){}
    try{ _naverPC = sumSpendFromSheet('네이버SA', since, until, { onlyTypes:['POWER_CONTENTS'] }); }catch(e){}
    var _otherCh = _kakao + _naverBrand + _naverPC;
    var _chongTotal = metaTotal + _otherCh;

    // ★ [지난달 총괄] 본사(총괄)만
    var lmStart = new Date(now.getFullYear(), now.getMonth()-1, 1);
    var lmEnd   = new Date(now.getFullYear(), now.getMonth(), 0);
    var sinceL  = Utilities.formatDate(lmStart,'GMT+9','yyyy-MM-dd');
    var untilL  = Utilities.formatDate(lmEnd,  'GMT+9','yyyy-MM-dd');

    // ★ [2026-11-11 FIX] 지난달 그로스 3명 광고비 = adset 레벨 확정 집계 → '_그로스_XXX_L'
    //   기존엔 지난달 값을 _일별_ 행 합산으로만 만들어서, 일별 행이 롤오프되면 금액이 줄었다.
    //   총괄(_그로스_총괄_L)과 동일하게 지난달 기간을 한 번에 조회해 고정값으로 박는다.
    //   분류 기준은 이번달(2-b)과 동일: adset명 우선, 없으면 캠페인명.
    //   (예: '김윤호 캠페인' 안의 '우혜림 소재' 광고세트는 우혜림 몫으로 간다)
    var splitByNameLast = {'우혜림':0,'장윤호':0,'김윤호':0};
    try{
      var gsLUrl='https://graph.facebook.com/v18.0/act_'+META_AD_ACCT2+'/insights'
        +'?level=adset&fields=campaign_name,adset_name,spend'
        +'&time_range='+encodeURIComponent(JSON.stringify({since:sinceL,until:untilL}))
        +'&limit=500&access_token='+token;
      (_metaFetch2(gsLUrl).data||[]).forEach(function(a){
        if(!_growthWho(a.campaign_name||'')) return;
        var sp=Math.round(parseFloat(a.spend||0)); if(sp<=0) return;
        var who=_growthWho(a.adset_name||'') || _growthWho(a.campaign_name||'');
        if(who) splitByNameLast[who]+=sp;
      });
      Logger.log('[지난달 그로스] '+sinceL+'~'+untilL
        +' 우 '+splitByNameLast['우혜림'].toLocaleString()
        +' / 장 '+splitByNameLast['장윤호'].toLocaleString()
        +' / 김 '+splitByNameLast['김윤호'].toLocaleString());
    }catch(e){ Logger.log('⚠️ 지난달 그로스 adset 분류 실패: '+e); }

    var metaTotalLast = 0;
    // ★ [2026-11-01] 지난달 캠페인별 광고비도 같이 수집 → 시트에 '_캠페인L_' 로 저장.
    //   기존엔 CAMPAIGN_SPEND 하드코딩만 보고 있어서, 월이 바뀌면 지난달 캠페인 광고비·CPL·ROAS가
    //   스테일 값(예: 10/1~4분)에 묶여 있었다. 이제 매달 자동 갱신된다.
    var resultLast = {}, winnerCampSpendL = 0;
    try{
      var campUrlL = 'https://graph.facebook.com/v18.0/act_'+META_AD_ACCT2+'/insights'
        + '?level=campaign&fields=campaign_name,campaign_id,spend'
        + '&time_range='+encodeURIComponent(JSON.stringify({since:sinceL,until:untilL}))
        + '&limit=100&access_token='+token;
      (_metaFetch2(campUrlL).data||[]).forEach(function(r){
        var name=r.campaign_name||'', spend=Math.round(parseFloat(r.spend||0));
        if(spend<=0) return;
        if(_growthWho(name)) return;
        metaTotalLast += spend;
        // 위너세트는 ad레벨에서 그룹별로 쪼개야 하므로 합만 보관
        if(r.campaign_id===META_WINNER_ID2 || name.indexOf('위너테스트')!==-1){ winnerCampSpendL = spend; return; }
        var _kL = metaMapKey2(name);
        resultLast[_kL] = (resultLast[_kL]||0) + spend;
      });
      if(winnerCampSpendL > 0){
        var adUrlL = 'https://graph.facebook.com/v18.0/act_'+META_AD_ACCT2+'/insights'
          + '?level=ad&fields=ad_name,spend'
          + '&filtering='+encodeURIComponent(JSON.stringify([{field:'campaign.id',operator:'IN',value:[META_WINNER_ID2]}]))
          + '&time_range='+encodeURIComponent(JSON.stringify({since:sinceL,until:untilL}))
          + '&limit=100&access_token='+token;
        try{
          (_metaFetch2(adUrlL).data||[]).forEach(function(a){
            var g=metaWinnerGroup2(a.ad_name||''), sp=Math.round(parseFloat(a.spend||0));
            if(sp>0) resultLast[g]=(resultLast[g]||0)+sp;
          });
        }catch(e){ Logger.log('⚠️ 지난달 위너 ad레벨 실패: '+e); }
      }
      Logger.log('[지난달 캠페인별] '+sinceL+'~'+untilL+' · '+Object.keys(resultLast).length+'개 / 메타합 '+metaTotalLast.toLocaleString());
    }catch(e){ Logger.log('⚠️ 지난달 메타 조회 실패: '+e); }

    // ★ [2026-11-02] 그로스(신규퍼널) 소재별 지난달 광고비 → '_소재L_'
    //   신규리드 대시보드(newlead_dashboard)가 지난달 뷰에서 소재별 광고비·CPL·ROAS를 쓰기 위함.
    //   이번달용 '_소재_'와 같은 형식, 기간만 지난달.
    var growthAdsL = {};
    try{
      var gaUrlL='https://graph.facebook.com/v18.0/act_'+META_AD_ACCT2+'/insights'
        +'?level=ad&fields=campaign_name,ad_name,spend'
        +'&time_range='+encodeURIComponent(JSON.stringify({since:sinceL,until:untilL}))
        +'&limit=200&access_token='+token;
      (_metaFetch2(gaUrlL).data||[]).forEach(function(a){
        if(!_growthWho(a.campaign_name||'')) return;
        var sp=Math.round(parseFloat(a.spend||0)); if(sp<=0) return;
        var adn=(a.ad_name||'').trim();
        if(adn) growthAdsL[adn]=(growthAdsL[adn]||0)+sp;
      });
      Logger.log('[지난달 그로스소재] '+Object.keys(growthAdsL).length+'개');
    }catch(e){ Logger.log('⚠️ 지난달 그로스 소재 조회 실패: '+e); }
    var _kakaoL=0, _naverBrandL=0, _naverPCL=0;
    try{ _kakaoL      = sumSpendFromSheet('카카오모먼트', sinceL, untilL); }catch(e){}
    try{ _naverBrandL = sumSpendFromSheet('네이버SA', sinceL, untilL, { onlyTypes:['BRAND_SEARCH','BRAND_SEARCH_FEE'] }); }catch(e){}
    try{ _naverPCL    = sumSpendFromSheet('네이버SA', sinceL, untilL, { onlyTypes:['POWER_CONTENTS'] }); }catch(e){}
    var _otherChLast   = _kakaoL + _naverBrandL + _naverPCL;
    var _chongTotalLast = metaTotalLast + _otherChLast;

    // ── 시트 기록 ──
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sh = ss.getSheetByName(META_SPEND_SHEET) || ss.insertSheet(META_SPEND_SHEET);
    sh.clearContents();

    var rows = [];
    rows.push(['_갱신', Utilities.formatDate(now,'GMT+9','yyyy-MM-dd HH:mm'), '_기간', since+'~'+until, '_월', yymm]);
    rows.push(['메타광고_총합', metaTotal, '', '', '', '']);
    rows.push(['_그로스_총괄', _chongTotal, '_메타', metaTotal, '_타채널', _otherCh]);
    rows.push(['_그로스_우혜림', splitByName['우혜림'], '', '', '', '']);
    rows.push(['_그로스_장윤호', splitByName['장윤호'], '', '', '', '']);
    rows.push(['_그로스_김윤호', splitByName['김윤호'], '', '', '', '']);
    rows.push(['_그로스_총괄_L', _chongTotalLast, '_메타', metaTotalLast, '_타채널', _otherChLast]);
    // ★ [2026-11-11 FIX] 지난달 3명 확정값 — 대시보드 지난달 탭이 _일별 합산 대신 이걸 우선 사용
    rows.push(['_그로스_우혜림_L', splitByNameLast['우혜림'], '', '', '', '']);
    rows.push(['_그로스_장윤호_L', splitByNameLast['장윤호'], '', '', '', '']);
    rows.push(['_그로스_김윤호_L', splitByNameLast['김윤호'], '', '', '', '']);
    // ★ 지난달 캠페인별 광고비 — getLeadStats가 읽어 CAMPAIGN_SPEND 하드코딩을 대체
    Object.keys(resultLast).sort(function(a,b){ return resultLast[b]-resultLast[a]; }).forEach(function(k){
      rows.push(['_캠페인L_'+k, resultLast[k], '', '', '', '']);
    });
    // ★ 그로스 소재별 지난달 — newlead_dashboard 지난달 뷰용
    Object.keys(growthAdsL).sort(function(a,b){ return growthAdsL[b]-growthAdsL[a]; }).forEach(function(adn){
      rows.push(['_소재L_'+adn, growthAdsL[adn], '', '', '', '']);
    });
    // ★ 적합도: [1]오늘 [2]이번주 [3]이번달 [4]전체 [5]지난주 [6]지난달 (빈값=해당기간 리드없음→'집계 전')
    Object.keys(growthFit).forEach(function(adn){
      var r=growthFit[adn];
      rows.push(['_적합_'+adn, (r.t==null?'':r.t), (r.w==null?'':r.w), (r.m==null?'':r.m), (r.a==null?'':r.a),
                 (r.lw==null?'':r.lw), (r.lm==null?'':r.lm)]);
    });
    // ★ 소재 상태: 꺼진 소재만 기록 (기본 = ON)
    Object.keys(growthOff).forEach(function(adn){
      if(growthOff[adn]) rows.push(['_상태_'+adn, 'OFF', '', '', '', '']);
    });
    Object.keys(growthAds).sort(function(a,b){return growthAds[b]-growthAds[a];}).forEach(function(adn){
      rows.push(['_소재_'+adn, growthAds[adn], '', '', '', '']);
    });
    // ★ 일별 광고비: [1]우혜림 [2]장윤호 [3]김윤호 [4]합계
    Object.keys(growthDaily).sort().forEach(function(d){
      var o=growthDaily[d];
      rows.push(['_일별_'+d, o['우혜림'], o['장윤호'], o['김윤호'], (o['우혜림']+o['장윤호']+o['김윤호']), '']);
    });
    // ★ 본사(메타) 일별 광고비: [1]메타 (그로스 제외)
    Object.keys(mainDaily).sort().forEach(function(d){
      rows.push(['_본사일별_'+d, mainDaily[d], '', '', '', '']);
    });
    rows.push(['_타채널_카카오', _kakao, '_네이버브랜드', _naverBrand, '_네이버파워컨텐츠', _naverPC]);
    Object.keys(result).sort(function(a,b){return result[b]-result[a];}).forEach(function(k){
      rows.push([k, result[k], '', '', '', '']);
    });

    // ★ [2026-11-02] 적합도에 지난주/지난달 컬럼이 붙어 폭 6 → 7. 모든 행 패딩.
    var _W7 = 7;
    rows = rows.map(function(r){ var x=r.slice(0,_W7); while(x.length<_W7) x.push(''); return x; });
    var _wr = sh.getRange(1,1,rows.length,_W7);
    // ★ [2026-10-15 버그수정] @포맷 + 모든 값 "문자열 변환".
    //   B열은 광고비(숫자)가 대부분 → gviz가 숫자형으로 추론 → _상태_행 'OFF'(텍스트)를 빈값으로 날림 → OFF 유실.
    //   @포맷만으론 부족(숫자값은 여전히 숫자 셀) → 셀을 진짜 텍스트로 만들려면 값 자체를 문자열로 넣어야 함.
    //   whLoadGrowthSpend_/loadMetaSpend_는 parseInt/parseFloat라 문자열 숫자여도 영향 없음.
    _wr.setNumberFormat('@');
    var _rowsStr = rows.map(function(r){ return r.map(function(c){ return (c==null)?'':(''+c); }); });
    _wr.setValues(_rowsStr);
    // 이전 실행이 더 길었을 경우 잔여 행 제거
    try{ var _lr=sh.getLastRow(); if(_lr>rows.length) sh.getRange(rows.length+1,1,_lr-rows.length,_W7).clearContent(); }catch(e){}

    Logger.log('✅ 메타광고비 시트 저장 완료');
    Logger.log('  기간: '+since+'~'+until+' / 월: '+yymm);
    Logger.log('  메타광고 총합(그로스3명 제외): '+metaTotal.toLocaleString()+'원');
    Logger.log('  그로스별 — 총괄 '+_chongTotal.toLocaleString()+' (메타'+metaTotal.toLocaleString()+'+타채널'+_otherCh.toLocaleString()+')');
    Logger.log('    우혜림 '+splitByName['우혜림'].toLocaleString()+' / 장윤호 '+splitByName['장윤호'].toLocaleString()+' / 김윤호 '+splitByName['김윤호'].toLocaleString()+' (그로스캠페인합 '+growthCampSpend.toLocaleString()+')');
    Logger.log('  소재 '+Object.keys(growthAds).length+'개 · 적합도 '+Object.keys(growthFit).length+'개 · OFF '+Object.keys(growthOff).length+'개 · 일별 '+Object.keys(growthDaily).length+'일 · 본사캠페인 '+Object.keys(result).length+'개 기록');
    if(winnerGroups['위너기타']) Logger.log('🔴 "위너기타" 발생 — metaWinnerGroup2 규칙 추가 필요');

    // ★ 캠페인 ON/OFF 라이브 상태(본사 대시보드용) — 기존대로 유지
    try{ whCampaignStatus(); }catch(e){ Logger.log('⚠️ whCampaignStatus 실패: '+e); }
  }catch(err){
    Logger.log('❌ saveMetaSpendToSheet 에러: '+err);
  }
}

// ════════════════════════════════════════════════════════════
// ★ 캠페인 ON/OFF 라이브 상태 → execData/dash-campstatus
//   [2026-10-15] 본사 캠페인 표의 ON/OFF를 "수동 리스트"가 아니라
//   Meta effective_status로 자동 반영. 광고비 조회(saveMetaSpendToSheet)에
//   같이 태워 매일 갱신 + 단독 실행도 가능.
//
//   · /campaigns?fields=name,effective_status (object edge — insights엔 상태 없음)
//   · 위너테스트는 ad레벨로 그룹(위너노트필기 등)별 — 하나라도 ACTIVE면 ON
//   · 분리캠(신규 퍼널 테스트 = 그로스 3명)은 본사표 소관 아님 → 제외
//   · 키는 원문명 + metaMapKey2 + metaCampKey 모두 넣어 요약시트 어느 키로 와도 매칭
//   · 저장형식: { status:{ '캠페인명':'ON'|'OFF', ... }, asof:'...' }
//   · 대시보드는 이 맵에 있으면 라이브값, 없으면(비메타 버킷) 기존 수동리스트 폴백
// ════════════════════════════════════════════════════════════
function whCampaignStatus(){
  try{
    var token = META_ADS_TOKEN2;
    if(!token){ Logger.log('❌ META_ADS_TOKEN 없음'); return; }
    var acct = META_AD_ACCT2;
    var GROWTH = '신규 퍼널 테스트';   // 분리캠(그로스 3명) — 본사표 제외
    var statusMap = {};
    function setStat(k, on){ if(k==null) return; k=String(k).trim(); if(!k) return; statusMap[k]= on ? 'ON':'OFF'; }

    // 1) 캠페인 레벨 effective_status (DELETED 제외한 전체 — PAUSED도 반환됨 → 방금 끈 것 잡힘)
    var cUrl = 'https://graph.facebook.com/v18.0/act_'+acct+'/campaigns'
      + '?fields='+encodeURIComponent('name,effective_status')
      + '&limit=300&access_token='+token;
    var camps = (_metaFetch2(cUrl).data)||[];
    camps.forEach(function(c){
      var name=c.name||'', eff=(c.effective_status||'').toUpperCase();
      if(name.indexOf(GROWTH)!==-1) return;           // 분리캠 제외
      if(name.indexOf('위너테스트')!==-1) return;      // 위너테스트는 ad레벨로 (2단계)
      var on = (eff==='ACTIVE');
      setStat(name, on);
      setStat(metaMapKey2(name), on);
      setStat(metaCampKey(name), on);
    });

    // 2) 위너테스트 ad레벨 → 그룹(위너노트필기/MLST/노트릴스…)별. 하나라도 ACTIVE면 그룹 ON.
    try{
      var aUrl = 'https://graph.facebook.com/v18.0/act_'+acct+'/ads'
        + '?fields='+encodeURIComponent('name,effective_status')
        + '&filtering='+encodeURIComponent(JSON.stringify([{field:'campaign.id',operator:'IN',value:[META_WINNER_ID2]}]))
        + '&limit=300&access_token='+token;
      var grp = {};
      (_metaFetch2(aUrl).data||[]).forEach(function(a){
        var g=metaWinnerGroup2(a.name||''), on=((a.effective_status||'').toUpperCase()==='ACTIVE');
        grp[g] = grp[g] || false; if(on) grp[g]=true;
      });
      Object.keys(grp).forEach(function(g){ setStat(g, grp[g]); });
    }catch(e){ Logger.log('⚠️ 위너 ad 상태 조회 실패: '+e); }

    _saveToExecData('dash-campstatus', {
      status: statusMap,
      asof: Utilities.formatDate(new Date(),'Asia/Seoul','yyyy-MM-dd HH:mm')
    });
    var onN=0, offN=0;
    Object.keys(statusMap).forEach(function(k){ if(statusMap[k]==='ON') onN++; else offN++; });
    Logger.log('✅ execData/dash-campstatus 저장 — 키 '+Object.keys(statusMap).length+'개 (ON '+onN+' / OFF '+offN+')  campaigns '+camps.length+'개');
  }catch(err){ Logger.log('❌ whCampaignStatus 에러: '+err); }
}

// ════════════════════════════════════════════════════════════
// ★★ 복구: loadMetaSpend_ + installMetaSpendTrigger ★★
//   [2026-10-07] saveMetaSpendToSheet v2 교체 때 이 두 함수가 같이 날아감.
//   그래서 getLeadStats가 "시트 미사용 → 코드값 유지" → 유입경로별 579만 고정.
//   ⚠️ 반드시 getLeadStats와 "같은 파일" 맨 끝에 붙일 것.
//      (별도 파일에 넣으면 로드 타이밍 꼬여 또 "함수 없음" 날 수 있음)
//   ⚠️ 혹시 다른 파일에 loadMetaSpend_ 이미 붙였으면 그건 삭제 — 중복 금지.
// ════════════════════════════════════════════════════════════

// ── 읽기 헬퍼: getLeadStats가 호출. '메타광고비' 탭 → {총합, 캠페인맵} ──
//   이번달 YYMM이 시트 _월과 같을 때만 사용. 다르면 null(코드값 폴백).
function loadMetaSpend_(expectYYMM){
  try{
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sh = ss.getSheetByName(META_SPEND_SHEET);   // '메타광고비'
    if(!sh || sh.getLastRow()<2) return null;
    var vals = sh.getRange(1,1,sh.getLastRow(),6).getValues();
    var sheetYYMM = (vals[0] && vals[0][5]) ? String(vals[0][5]).trim() : '';
    if(expectYYMM && sheetYYMM && sheetYYMM !== expectYYMM) return null;  // 월 다르면 폴백
    var total = 0, map = {};
    for(var i=1;i<vals.length;i++){
      var k=String(vals[i][0]||'').trim(), v=parseFloat(vals[i][1])||0;
      if(!k) continue;
      if(k==='메타광고_총합'){ total=v; continue; }
      if(k.indexOf('_')===0) continue;   // _그로스_*, _타채널_* 행은 캠페인맵 제외
      map[k]=v;
    }
    return { total: total, camps: map, yymm: sheetYYMM };
  }catch(e){ Logger.log('loadMetaSpend_ 에러: '+e); return null; }
}

// ── 트리거 설치 (1회 실행) — 매일 저녁 7:30 (태평양시간 고려) ──
function installMetaSpendTrigger(){
  var triggers = ScriptApp.getProjectTriggers();
  for(var i=0;i<triggers.length;i++){
    if(triggers[i].getHandlerFunction()==='saveMetaSpendToSheet') ScriptApp.deleteTrigger(triggers[i]);
  }
  ScriptApp.newTrigger('saveMetaSpendToSheet')
    .timeBased().everyDays(1).atHour(19).nearMinute(30).create();
  Logger.log('saveMetaSpendToSheet 매일 19:30 트리거 설치 완료');
}
// [2026-12-15] 진단: whyVisits() — 한 담당자의 이번 달 방문수가 어떤 노션 건으로 채워졌는지 한 줄씩 찍는다(읽기만 함).
//   같은 이름+학년이 두 번 이상 세진 건은 ⚠️중복 으로 표시. 담당자 이름은 아래 WHO 를 바꿔서 실행.
function whyVisits() {
  var WHO = '안준섭';
  var now = new Date(), y = now.getFullYear(), m = now.getMonth();
  var inM = function(d){ return d && d.getFullYear() === y && d.getMonth() === m; };
  var rows = [], seen = {};
  collectLeadResults().forEach(function(page){
    var props = page.properties;
    if (resolveAssignee(props) !== WHO) return;
    var status = _statusOf(props), raw = (props['상태'] && props['상태'].select && props['상태'].select.name) || '';
    var isVisit = status === '방문' || status === '방문취소' || status === '결보' || status === '오더' || status === '미납';
    if (!isVisit) return;
    var dateStr = (props['신청일'] && props['신청일'].date && props['신청일'].date.start) || page.created_time;
    var sign = new Date(dateStr);
    var vs = props['방문 일정'] && props['방문 일정'].date && props['방문 일정'].date.start;
    var vd = vs ? new Date(vs) : null;
    var counted = vd ? inM(vd) : inM(sign);
    if (!counted) return;
    var name = ((props['이름'] && props['이름'].title) || []).map(function(t){ return t.plain_text; }).join('').replace(/\s+/g,'');
    var grade = (props['학년'] && props['학년'].select && props['학년'].select.name) || '';
    var k = name + '|' + grade; seen[k] = (seen[k] || 0) + 1;
    rows.push({ k: k, line: name + ' ' + grade + ' · 상태 ' + raw + (raw !== status ? '(→' + status + ')' : '') + ' · 방문일 ' + (vs ? vs.slice(0,10) : '없음(신청월로 셈)') + ' · 신청 ' + Utilities.formatDate(sign, 'Asia/Seoul', 'MM-dd') });
  });
  var dup = 0;
  rows.forEach(function(r){ if (seen[r.k] > 1) { r.line = '⚠️중복 ' + r.line; dup++; } });
  Logger.log('[' + WHO + ' 이번 달 방문 ' + rows.length + '건 · 같은 이름+학년 중복 ' + dup + '건]');
  var noVd = rows.filter(function(r){ return r.line.indexOf('없음(신청월로 셈)') >= 0; }).length;
  Logger.log('방문일 없이 신청월로 센 건 ' + noVd + '건');
  for (var i = 0; i < rows.length; i += 25) Logger.log(rows.slice(i, i + 25).map(function(r){ return r.line; }).join('\n'));
}
