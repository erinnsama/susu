import { api, ApiError } from "./api.js?v=20261130b";

var PALETTE = ["#DE5D83","#3E7FC4","#3F9A5D","#E0A23E","#8B7CC0","#3EA8A0","#C1432E","#8C93A6"];
var STATUSES = ["todo","doing","done"];
var PRIORITY_RANK = {high:0, normal:1, low:2};

var projects = [];
var allTasks = [];
var tasks = [];
var SCOPE_KEY = "boardScope";
var scope = readScope();
var activeFilter = null;
var activeStatFilter = null;
var editingTaskId = null;
var editingStatusPreset = "todo";
var taskStatusValue = "todo";
var taskPriorityValue = "normal";
var newProjColor = PALETTE[0];
var reportMode = "month";
var reportCustomStart = currentHalfStart();
var reportCustomEnd = todayStr();

var $ = function(id){ return document.getElementById(id); };

function dateStr(d){
  var y = d.getFullYear(), m = String(d.getMonth()+1).padStart(2,"0"), day = String(d.getDate()).padStart(2,"0");
  return y+"-"+m+"-"+day;
}
function todayStr(){ return dateStr(new Date()); }
function tomorrowStr(){
  var d = new Date();
  d.setDate(d.getDate()+1);
  return dateStr(d);
}
// completedAt/createdAt 是伺服器存的 UTC ISO 字串，拿來跟「今天」比對日期區間時
// 要先轉成使用者所在時區（她都在台北）的在地日期，不然晚上的紀錄會被歸到隔天的 UTC 日期去。
function localDateStr(iso){
  return iso ? dateStr(new Date(iso)) : null;
}
// 自訂區間第一次切換時的預設值：抓現在所在的那個半年（1-6月或7-12月）的第一天到今天，
// 對應她實際在用的「H1/H2 工作回顧」用途，不用每次都自己手動選日期。
function currentHalfStart(){
  var now = new Date();
  var startMonth = now.getMonth()<6 ? 0 : 6;
  return dateStr(new Date(now.getFullYear(), startMonth, 1));
}
function fmtToday(){
  var d = new Date();
  var wk = ["日","一","二","三","四","五","六"][d.getDay()];
  return todayStr().replace(/-/g,"/") + "（" + wk + "）";
}
function escapeHtml(s){
  return String(s==null?"":s).replace(/[&<>"']/g, function(c){
    return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c];
  });
}
function toast(msg){
  var t = $("toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(function(){ t.hidden = true; }, 2600);
}
function reduceMotion(){
  return window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/* ---------- data ---------- */
async function loadAll(){
  var results = await Promise.all([api.listProjects(), api.listTasks()]);
  projects = results[0];
  allTasks = results[1];
  applyScope();
  render();
}

/* ---------- 工作 / 私事 ---------- */
// 專案有 kind(work/personal);沒分專案的任務算工作。切換後整個畫面(看板、統計、今日任務、排程表)只看同一類。
function readScope(){
  try{ return localStorage.getItem(SCOPE_KEY)==="personal" ? "personal" : "work"; }catch(e){ return "work"; }
}
function taskKind(t){
  var p = t.projectId ? projectById(t.projectId) : null;
  return p && p.kind==="personal" ? "personal" : "work";
}
function applyScope(){
  tasks = allTasks.filter(function(t){ return taskKind(t)===scope; });
  if(activeFilter){
    var p = projectById(activeFilter);
    if(!p || (p.kind||"work")!==scope) activeFilter = null;
  }
}
function setScope(next){
  scope = next==="personal" ? "personal" : "work";
  try{ localStorage.setItem(SCOPE_KEY, scope); }catch(e){}
  applyScope();
  render();
}
function renderScopeSeg(){
  setSeg("scopeSeg", scope);
}

function handleError(err){
  if(err instanceof ApiError && (err.status===401 || err.status===403)){
    toast(err.message + "，正在帶妳回登入頁…");
    setTimeout(function(){ location.reload(); }, 1800);
    return;
  }
  toast(err && err.message ? err.message : "操作失敗，請再試一次");
}

// 每個寫入動作都吃掉例外並跳提示，否則失敗時畫面完全沒反應，會以為是當掉
function run(promise){
  return promise.then(loadAll).catch(function(err){ handleError(err); });
}

var store = {
  addProject: function(data){ return run(api.addProject(data)); },
  updateProject: function(id, patch){ return run(api.updateProject(id, patch)); },
  deleteProject: function(id){ return run(api.deleteProject(id)); },
  addTask: function(data){ return run(api.addTask(data)); },
  updateTask: function(id, patch){ return run(api.updateTask(id, patch)); },
  deleteTask: function(id){ return run(api.deleteTask(id)); }
};

/* ---------- boot ---------- */
function boot(){
  $("todayLabel").textContent = fmtToday();
  bindStaticHandlers();
  render();
  loadAll().catch(handleError);
  showWhoAmI();
  initPush();
  // 手機把應用程式放到背景很久再切回來時，記憶體裡的 tasks 可能是很久以前載入的舊資料；
  // 如果這時候編輯任務儲存，會把舊資料的截止日期整包送回去，把其他裝置後來改過的日期蓋回舊值。
  // 每次切回前景就重新抓一次，降低這個「日期又跳回去」的機率。
  document.addEventListener("visibilitychange", function(){
    if(!document.hidden) loadAll().catch(handleError);
  });
}

function showWhoAmI(){
  var chip = $("userChip");
  if(!chip) return;
  api.me().then(function(me){
    chip.hidden = false;
    $("userEmail").textContent = me.email || me.name || "";
  }).catch(function(){
    // 登入資訊拿不到就單純不顯示，loadAll 已經會報錯了
  });
}

/* ---------- 推播提醒 ---------- */
// VAPID 公鑰是 base64url，PushManager.subscribe 要吃 Uint8Array
function urlBase64ToUint8Array(base64String){
  var padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  var base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  var raw = atob(base64);
  var out = new Uint8Array(raw.length);
  for(var i=0;i<raw.length;i++) out[i] = raw.charCodeAt(i);
  return out;
}

function pushSupported(){
  return "serviceWorker" in navigator && "PushManager" in window && window.isSecureContext;
}
// iOS Safari 只有從「加到主畫面」的圖示打開時，推播 API 才真的能用；
// 直接開網頁分頁的話 PushManager 存在但 subscribe 會直接失敗。
function isStandalone(){
  return window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
}
// 只有 iOS Safari 規定「一定要從主畫面圖示開才能訂閱推播」，
// 桌機瀏覽器、Android 一般分頁就能訂閱，不該被這個限制擋到
function isIOS(){
  return /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}
// Service Worker 要在頁面一載入就註冊，不能等使用者先「安裝」才註冊——
// 瀏覽器判斷「這個網站可以安裝成應用程式」的條件之一就是要有已註冊的 Service Worker，
// 等安裝完才註冊就變成先有雞還是先有蛋，安裝按鈕永遠不會出現。
function registerServiceWorker(){
  if(!("serviceWorker" in navigator)) return Promise.resolve(null);
  return navigator.serviceWorker.register("/sw.js").catch(function(){ return null; });
}

function setPushUi(state, label){
  var btn = $("pushToggleBtn");
  var hint = $("pushHint");
  var testBtn = $("pushTestBtn");
  if(!btn) return;
  if(state==="hide"){
    btn.hidden = true;
    hint.hidden = true;
    testBtn.hidden = true;
    return;
  }
  if(state==="hint"){
    btn.hidden = true;
    hint.hidden = false;
    hint.textContent = label;
    testBtn.hidden = true;
    return;
  }
  btn.hidden = false;
  hint.hidden = true;
  btn.setAttribute("data-on", state==="on" ? "1" : "0");
  $("pushToggleLabel").textContent = label;
  testBtn.hidden = state!=="on";
}

function initPush(){
  registerServiceWorker();
  if(!pushSupported()){
    setPushUi("hide");
    return;
  }
  if(isIOS() && !isStandalone()){
    setPushUi("hint", "把這個網站加到主畫面，並從主畫面圖示打開，才能設定推播提醒");
    return;
  }
  if(Notification.permission === "denied"){
    setPushUi("hint", "推播權限已被封鎖，請到系統設定重新允許通知");
    return;
  }
  navigator.serviceWorker.ready.then(function(reg){
    return reg.pushManager.getSubscription();
  }).then(function(sub){
    setPushUi(sub ? "on" : "off", sub ? "推播提醒已開啟" : "開啟推播提醒");
  }).catch(function(){
    setPushUi("hide");
  });
}

function togglePush(){
  var btn = $("pushToggleBtn");
  var isOn = btn.getAttribute("data-on")==="1";
  if(isOn) return unsubscribePush();
  return subscribePush();
}

function subscribePush(){
  Notification.requestPermission().then(function(perm){
    if(perm!=="granted"){
      setPushUi("hint", "沒有允許通知，推播提醒無法開啟");
      return null;
    }
    return Promise.all([navigator.serviceWorker.ready, api.config()]).then(function(r){
      var reg = r[0], cfg = r[1];
      if(!cfg.vapidPublicKey) throw new Error("伺服器尚未設定推播金鑰");
      return reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(cfg.vapidPublicKey)
      });
    }).then(function(sub){
      return api.pushSubscribe(sub.toJSON());
    }).then(function(){
      setPushUi("on", "推播提醒已開啟");
      toast("推播提醒已開啟");
    });
  }).catch(function(err){
    handleError(err);
  });
}

function unsubscribePush(){
  navigator.serviceWorker.ready.then(function(reg){
    return reg.pushManager.getSubscription();
  }).then(function(sub){
    if(!sub) return;
    var endpoint = sub.endpoint;
    return sub.unsubscribe().then(function(){ return api.pushUnsubscribe(endpoint); });
  }).then(function(){
    setPushUi("off", "開啟推播提醒");
    toast("推播提醒已關閉");
  }).catch(function(err){
    handleError(err);
  });
}

function sendTestPush(){
  var btn = $("pushTestBtn");
  btn.disabled = true;
  api.pushTest().then(function(res){
    var outcomes = (res && res.outcomes) || [];
    var okCount = outcomes.filter(function(o){ return o.ok; }).length;
    if(!outcomes.length) toast("目前沒有已訂閱的裝置");
    else if(okCount>0) toast("測試推播已送出，等一下看看有沒有跳通知");
    else toast("送出失敗："+(outcomes[0] && outcomes[0].error || "未知錯誤"));
  }).catch(function(err){
    handleError(err);
  }).then(function(){
    btn.disabled = false;
  });
}

/* ---------- derived data ---------- */
function visibleProjects(){
  return projects.filter(function(p){ return !p.archived && (p.kind||"work")===scope; });
}
function projectById(id){
  for(var i=0;i<projects.length;i++){ if(projects[i].id===id) return projects[i]; }
  return null;
}
function matchesStatFilter(t){
  if(!activeStatFilter) return true;
  var t0 = todayStr();
  if(activeStatFilter==="today") return t.dueDate===t0 && t.status!=="done";
  if(activeStatFilter==="overdue") return t.dueDate && t.dueDate<t0 && t.status!=="done";
  if(activeStatFilter==="doing") return t.status==="doing";
  if(activeStatFilter==="open") return t.status!=="done";
  return true;
}
function filteredTasks(){
  return tasks.filter(function(t){
    if(activeFilter && t.projectId!==activeFilter) return false;
    return matchesStatFilter(t);
  });
}
function sortTasks(list){
  return list.slice().sort(function(a,b){
    var pa = PRIORITY_RANK[a.priority]!=null?PRIORITY_RANK[a.priority]:1;
    var pb = PRIORITY_RANK[b.priority]!=null?PRIORITY_RANK[b.priority]:1;
    if(pa!==pb) return pa-pb;
    var da = a.dueDate || "9999-99-99", db_ = b.dueDate || "9999-99-99";
    if(da!==db_) return da<db_?-1:1;
    return (a.createdAt||"").localeCompare(b.createdAt||"");
  });
}

/* ---------- render ---------- */
function render(){
  renderScopeSeg();
  renderStats();
  renderChips();
  renderBoard();
  renderTodayBadge();
  if(!$("todayOverlay").hidden) renderTodaySheet();
  if(!$("reportOverlay").hidden) renderReportSheet();
  if(!$("schedOverlay").hidden) renderScheduleSheet();
}

/* ---------- 今日任務 ---------- */
// 「今日任務」＝截止日是今天或已經過了、且還沒完成的任務。
// 前幾天沒按完成的不會過了午夜就掉出清單，要她自己按完成／延期／移出才會離開。
// 「加入」只打釘選標記(todayPin=in),不動她設定的截止日;「移出」打 out。
function inToday(x){
  if(x.status==="done") return false;
  if(x.todayPin==="in") return true;
  if(x.todayPin==="out") return false;
  return !!(x.dueDate && x.dueDate<=todayStr());
}
function todayTasks(){
  return tasks.filter(inToday);
}
function renderTodayBadge(){
  $("todayCount").textContent = todayTasks().length;
}

function todayRowHtml(t, action){
  var p = projectById(t.projectId);
  var color = p ? p.color : "#8C93A6";
  var name = p ? p.name : "未分類";
  var statusLabel = {todo:"待辦", doing:"進行中", done:"已完成"}[t.status] || t.status;
  var actions = action==="add"
    ? '<button type="button" class="today-btn add" data-add-today="'+t.id+'" aria-label="加入今日任務">＋</button>'
    : (
        '<button type="button" class="today-btn done" data-done-today="'+t.id+'" aria-label="標記已完成">✓</button>'+
        '<button type="button" class="today-btn postpone" data-postpone-today="'+t.id+'" aria-label="延到明天">→</button>'+
        '<label class="today-btn reschedule" aria-label="改日期" title="改日期">'+
          '<svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 2a1 1 0 0 1 1 1v1h8V3a1 1 0 1 1 2 0v1h1a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h1V3a1 1 0 0 1 1-1zm12 7H5v10h14V9z" fill="currentColor"/></svg>'+
          '<input type="date" data-reschedule-today="'+t.id+'" value="'+escapeHtml(t.dueDate||"")+'">'+
        '</label>'+
        '<button type="button" class="today-btn remove" data-remove-today="'+t.id+'" aria-label="移出今日任務">－</button>'
      );
  return (
    '<div class="today-row">'+
      '<span class="dot" style="background:'+color+'"></span>'+
      '<div class="today-meta">'+
        '<span class="today-title">'+escapeHtml(t.title)+'</span>'+
        // 說明改成一格一格的圓角標籤(專案/狀態/急/截止),不用「·」分隔
        '<span class="today-sub">'+
          '<span class="tg">'+escapeHtml(name)+'</span>'+
          '<span class="tg tg-'+t.status+'">'+statusLabel+'</span>'+
          (t.priority==="high" ? '<span class="tg tg-urgent">急</span>' : '')+
          (t.dueDate && t.dueDate!==todayStr() ? '<span class="tg tg-due'+(t.dueDate<todayStr() && t.status!=="done" ? ' tg-late' : '')+'">截止 '+t.dueDate.slice(5).replace("-","/")+'</span>' : '')+
        '</span>'+
      '</div>'+
      '<div class="today-actions">'+actions+'</div>'+
    '</div>'
  );
}

function renderTodaySheet(){
  var t0 = todayStr();
  $("todayDateLabel").textContent = fmtToday();

  var mine = sortTasks(todayTasks());
  $("todayNowCount").textContent = mine.length;
  $("todayList").innerHTML = mine.length
    ? mine.map(function(t){ return todayRowHtml(t, "remove"); }).join("")
    : '<div class="empty-slot">今天還沒有排任務，從下面挑幾個吧</div>';

  var keyword = ($("todaySearch").value || "").trim().toLowerCase();
  var pool = sortTasks(tasks.filter(function(x){
    if(x.status==="done") return false;
    if(inToday(x)) return false;
    if(keyword && x.title.toLowerCase().indexOf(keyword)===-1) return false;
    return true;
  }));
  $("todayPool").innerHTML = pool.length
    ? pool.map(function(t){ return todayRowHtml(t, "add"); }).join("")
    : '<div class="empty-slot">'+(keyword ? "沒有符合的任務" : "所有未完成的任務都已經在今天了")+'</div>';

  $("todayList").querySelectorAll("[data-remove-today]").forEach(function(btn){
    btn.addEventListener("click", function(){
      store.updateTask(btn.getAttribute("data-remove-today"), {todayPin:"out"}).then(renderTodaySheet);
    });
  });
  $("todayList").querySelectorAll("[data-done-today]").forEach(function(btn){
    btn.addEventListener("click", function(){
      store.updateTask(btn.getAttribute("data-done-today"), {status:"done"}).then(renderTodaySheet);
    });
  });
  $("todayList").querySelectorAll("[data-postpone-today]").forEach(function(btn){
    btn.addEventListener("click", function(){
      store.updateTask(btn.getAttribute("data-postpone-today"), {dueDate:tomorrowStr(), todayPin:null}).then(renderTodaySheet);
    });
  });
  // 改日期:選好新日期就直接存;選到今天以後的日期,任務會離開今日清單,回到看板上的新日期。
  $("todayList").querySelectorAll("[data-reschedule-today]").forEach(function(input){
    input.addEventListener("change", function(){
      if(!input.value) return;
      store.updateTask(input.getAttribute("data-reschedule-today"), {dueDate:input.value, todayPin:null}).then(function(){
        renderTodaySheet();
        toast("已改到 "+input.value.slice(5).replace("-","/"));
      });
    });
  });
  $("todayPool").querySelectorAll("[data-add-today]").forEach(function(btn){
    btn.addEventListener("click", function(){
      store.updateTask(btn.getAttribute("data-add-today"), {todayPin:"in"}).then(renderTodaySheet);
    });
  });
}

function openTodaySheet(){
  $("todaySearch").value = "";
  renderTodaySheet();
  $("todayOverlay").hidden = false;
}
function closeTodaySheet(){ $("todayOverlay").hidden = true; }

/* ---------- 工作回顧 ---------- */
// 月：本月 1 號到今天。半年：含本月在內往前推 6 個整月的 1 號到今天。自訂：她自己選的區間。
// 前兩種都用「本地日曆月份」切，不是滾動 30/180 天，這樣「本月」才會跟她腦中想的月份對得上。
function reportRange(mode){
  var now = new Date();
  if(mode==="custom"){
    var s = reportCustomStart || currentHalfStart();
    var e = reportCustomEnd || todayStr();
    if(e<s) e = s;
    return {startStr:s, endStr:e};
  }
  if(mode==="halfyear"){
    var start6 = new Date(now.getFullYear(), now.getMonth()-5, 1);
    return {startStr:dateStr(start6), endStr:todayStr()};
  }
  var start1 = new Date(now.getFullYear(), now.getMonth(), 1);
  return {startStr:dateStr(start1), endStr:todayStr()};
}
function inRange(s, range){ return s!=null && s>=range.startStr && s<=range.endStr; }

// 區間長度決定要切成「每週」還是「每月」當柱子，不是跟著 month/halfyear/custom 這個選項硬綁——
// 這樣「自訂」選一個很短或很長的區間時，柱子數量才會跟著給出合理的結果，不用另外為 custom 想規則。
function reportBuckets(range){
  var start = new Date(range.startStr+"T00:00:00");
  var end = new Date(range.endStr+"T00:00:00");
  var spanDays = Math.round((end-start)/86400000)+1;
  var buckets = [];
  if(spanDays>45){
    var cursor = new Date(start.getFullYear(), start.getMonth(), 1);
    var endMonth = new Date(end.getFullYear(), end.getMonth(), 1);
    while(cursor<=endMonth){
      var mEnd = new Date(cursor.getFullYear(), cursor.getMonth()+1, 0);
      var bStart = dateStr(cursor)<range.startStr ? range.startStr : dateStr(cursor);
      var bEnd = dateStr(mEnd)<range.endStr ? dateStr(mEnd) : range.endStr;
      buckets.push({label:(cursor.getMonth()+1)+"月", startStr:bStart, endStr:bEnd});
      cursor.setMonth(cursor.getMonth()+1);
    }
  } else {
    var cursor2 = new Date(start);
    var weekNo = 1;
    while(dateStr(cursor2)<=range.endStr){
      var wEnd = new Date(cursor2); wEnd.setDate(wEnd.getDate()+6);
      var wEndStr = dateStr(wEnd)<range.endStr ? dateStr(wEnd) : range.endStr;
      buckets.push({label:"第"+weekNo+"週", startStr:dateStr(cursor2), endStr:wEndStr});
      cursor2.setDate(cursor2.getDate()+7);
      weekNo++;
    }
  }
  return buckets;
}

function reportProjectBarsHtml(doneInRange){
  var counts = {};
  doneInRange.forEach(function(t){
    var key = t.projectId || "__none__";
    counts[key] = (counts[key]||0) + 1;
  });
  var rows = Object.keys(counts).map(function(key){
    var p = key==="__none__" ? null : projectById(key);
    return {name:p?p.name:"未分類", color:p?p.color:"#8C93A6", count:counts[key]};
  }).sort(function(a,b){ return b.count-a.count; });
  if(!rows.length) return '<div class="empty-slot small">這段期間還沒有完成任何任務</div>';
  var max = Math.max.apply(null, rows.map(function(r){ return r.count; }));
  return rows.map(function(r){
    var pct = Math.round(r.count/max*100);
    return (
      '<div class="bar-row">'+
        '<span class="dot" style="background:'+r.color+'"></span>'+
        '<span class="bar-label">'+escapeHtml(r.name)+'</span>'+
        '<span class="bar-track"><span class="bar-fill" style="width:'+pct+'%;background:'+r.color+'"></span></span>'+
        '<span class="bar-count mono">'+r.count+'</span>'+
      '</div>'
    );
  }).join("");
}

var PRIORITY_COLOR = {high:"var(--danger)", normal:"var(--accent)", low:"var(--status-todo)"};
var PRIORITY_LABEL = {high:"高", normal:"一般", low:"低"};
function reportPriorityHtml(doneInRange){
  var counts = {high:0, normal:0, low:0};
  doneInRange.forEach(function(t){ counts[t.priority]=(counts[t.priority]||0)+1; });
  var total = doneInRange.length;
  var bar = "", legend = "";
  ["high","normal","low"].forEach(function(k){
    if(!total || !counts[k]) return;
    var pct = (counts[k]/total*100).toFixed(2);
    bar += '<span class="priority-seg" style="width:'+pct+'%;background:'+PRIORITY_COLOR[k]+'"></span>';
    legend += '<span><span class="dot" style="background:'+PRIORITY_COLOR[k]+'"></span>'+PRIORITY_LABEL[k]+' '+counts[k]+'</span>';
  });
  $("reportPriorityBar").innerHTML = total ? bar : "";
  $("reportPriorityLegend").innerHTML = total ? legend : '<span>這段期間還沒有完成任何任務</span>';
}

var STATUS_MARK_LABEL = {todo:"待辦", doing:"進行中", done:"完成"};
// 詳細列表：仿她附的 Excel 格式（專案當項目、量化完成度、底下條列說明），
// 不是只列「完成的」——進行中/待辦的任務也列出來才看得出「量化」的分母，呼應她原本表格裡
// 「15% (進行中)」這種還沒做完也要寫出來的習慣。
// 拆成 rows（純資料）跟 Html（畫面），這樣複製文字摘要才能共用同一份分組邏輯，不用重算一次。
function reportDetailRows(range){
  var touched = tasks.filter(function(t){
    return inRange(localDateStr(t.createdAt), range) || (t.completedAt && inRange(localDateStr(t.completedAt), range));
  });
  var byProject = {};
  touched.forEach(function(t){
    var key = t.projectId || "__none__";
    (byProject[key] = byProject[key] || []).push(t);
  });
  return Object.keys(byProject).map(function(key){
    var list = byProject[key];
    var done = list.filter(function(t){ return t.status==="done"; });
    var p = key==="__none__" ? null : projectById(key);
    var items = list.slice().sort(function(a,b){
      return ((a.completedAt||a.createdAt)||"").localeCompare((b.completedAt||b.createdAt)||"");
    });
    return {name:p?p.name:"未分類", color:p?p.color:"#8C93A6", total:list.length, done:done.length, items:items};
  }).sort(function(a,b){ return b.done-a.done || b.total-a.total; });
}

function reportDetailHtml(rows){
  if(!rows.length) return '<div class="empty-slot small">這段期間還沒有相關任務</div>';

  return rows.map(function(r, idx){
    var pct = r.total ? Math.round(r.done/r.total*100) : 0;
    var itemsHtml = r.items.map(function(t){
      var line = escapeHtml(t.title);
      if(t.notes) line += '：'+escapeHtml(t.notes).replace(/\n/g, "<br>");
      return '<li><span class="detail-mark detail-mark-'+t.status+'">'+STATUS_MARK_LABEL[t.status]+'</span>'+line+'</li>';
    }).join("");
    return (
      '<div class="detail-item">'+
        '<div class="detail-head">'+
          '<span class="detail-idx mono">'+(idx+1)+'</span>'+
          '<span class="dot" style="background:'+r.color+'"></span>'+
          '<span class="detail-name">'+escapeHtml(r.name)+'</span>'+
          '<span class="detail-pct mono">'+r.done+'/'+r.total+'（'+pct+'%）</span>'+
        '</div>'+
        '<ul class="detail-list">'+itemsHtml+'</ul>'+
      '</div>'
    );
  }).join("");
}

// 純文字摘要，給「複製文字摘要」按鈕用——她複製後貼到跟 Claude 的對話，
// 由 Claude 寫成正式文件，所以格式比照 Excel 的條列習慣，不是給畫面顯示用的 HTML。
function buildReportSummaryText(){
  var range = reportRange(reportMode);
  var doneInRange = tasks.filter(function(t){ return t.completedAt && inRange(localDateStr(t.completedAt), range); });
  var addedInRange = tasks.filter(function(t){ return inRange(localDateStr(t.createdAt), range); });
  var urgentDone = doneInRange.filter(function(t){ return t.priority==="high"; });
  var rows = reportDetailRows(range);

  var lines = [];
  lines.push("工作回顧　"+range.startStr.replace(/-/g,"/")+" ～ "+range.endStr.replace(/-/g,"/"));
  lines.push("完成任務 "+doneInRange.length+"　新增任務 "+addedInRange.length+"　急件完成 "+urgentDone.length);
  lines.push("");
  if(!rows.length){
    lines.push("（這段期間還沒有相關任務）");
  }
  rows.forEach(function(r, idx){
    var pct = r.total ? Math.round(r.done/r.total*100) : 0;
    lines.push((idx+1)+". "+r.name+"　"+r.done+"/"+r.total+" 已完成（"+pct+"%）");
    r.items.forEach(function(t){
      var line = "   - ["+STATUS_MARK_LABEL[t.status]+"] "+t.title;
      if(t.notes) line += "："+t.notes.replace(/\n/g, "；");
      lines.push(line);
    });
    lines.push("");
  });
  return lines.join("\n").trim()+"\n";
}

function copyToClipboard(text){
  if(navigator.clipboard && navigator.clipboard.writeText){
    return navigator.clipboard.writeText(text);
  }
  // iOS 舊版 Safari／非安全情境拿不到 navigator.clipboard，退回傳統的隱藏 textarea + execCommand。
  return new Promise(function(resolve, reject){
    try{
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      var ok = document.execCommand("copy");
      document.body.removeChild(ta);
      if(ok) resolve(); else reject(new Error("execCommand 失敗"));
    }catch(err){ reject(err); }
  });
}

function copyReportSummary(){
  var text = buildReportSummaryText();
  copyToClipboard(text).then(function(){
    toast("已複製，可以貼給我了");
  }).catch(function(){
    toast("複製失敗，請手動選取文字");
  });
}

function reportTrendHtml(buckets, doneInRange){
  var counts = buckets.map(function(b){
    return doneInRange.filter(function(t){ return inRange(localDateStr(t.completedAt), b); }).length;
  });
  var max = Math.max.apply(null, counts.concat([1]));
  return buckets.map(function(b,i){
    var pct = Math.round(counts[i]/max*100);
    return (
      '<div class="trend-bar">'+
        '<span class="trend-value">'+counts[i]+'</span>'+
        '<span class="trend-track"><span class="trend-fill" style="height:'+pct+'%"></span></span>'+
        '<span class="trend-label">'+b.label+'</span>'+
      '</div>'
    );
  }).join("");
}

function renderReportSheet(){
  setSeg("report-range-seg", reportMode);
  $("reportCustomRange").hidden = reportMode!=="custom";
  if(reportMode==="custom"){
    $("reportCustomStartInput").value = reportCustomStart;
    $("reportCustomEndInput").value = reportCustomEnd;
  }
  var range = reportRange(reportMode);
  $("reportRangeLabel").textContent = range.startStr.replace(/-/g,"/") + " ～ " + range.endStr.replace(/-/g,"/");

  var doneInRange = tasks.filter(function(t){ return t.completedAt && inRange(localDateStr(t.completedAt), range); });
  var addedInRange = tasks.filter(function(t){ return inRange(localDateStr(t.createdAt), range); });
  var urgentDone = doneInRange.filter(function(t){ return t.priority==="high"; });

  $("reportDoneCount").textContent = doneInRange.length;
  $("reportAddedCount").textContent = addedInRange.length;
  $("reportUrgentCount").textContent = urgentDone.length;

  $("reportProjectBars").innerHTML = reportProjectBarsHtml(doneInRange);
  reportPriorityHtml(doneInRange);

  var buckets = reportBuckets(range);
  $("reportTrendTitle").textContent = (buckets.length && buckets[0].label.indexOf("週")>-1) ? "每週完成數" : "每月完成數";
  $("reportTrend").innerHTML = reportTrendHtml(buckets, doneInRange);

  $("reportDetailList").innerHTML = reportDetailHtml(reportDetailRows(range));
}

function openReportSheet(){
  renderReportSheet();
  $("reportOverlay").hidden = false;
}
function closeReportSheet(){ $("reportOverlay").hidden = true; }

/* ---------- 一周進度 ---------- */
// 週一到週日為一週（在地日期）。草稿 = 上一份「實際上傳版本」的 [下周進度] 接續 + 本週完成/進行中的任務，
// 她改完交給主管後把最終版貼回「實際上傳版本」存起來，下週就讀那份接續，不是讀草稿。
var weeklyReports = [];
var weeklyStart = mondayOf(todayStr());
var WEEKLY_EXCLUDE_KEY = "weeklyExcludedProjects";

function addDays(ds, n){
  var d = new Date(ds+"T00:00:00");
  d.setDate(d.getDate()+n);
  return dateStr(d);
}
function mondayOf(ds){
  var d = new Date(ds+"T00:00:00");
  return addDays(ds, -((d.getDay()+6)%7));
}
function weeklyExcluded(){
  try{ return JSON.parse(localStorage.getItem(WEEKLY_EXCLUDE_KEY)||"[]"); }catch(e){ return []; }
}
function setWeeklyExcluded(list){
  try{ localStorage.setItem(WEEKLY_EXCLUDE_KEY, JSON.stringify(list)); }catch(e){}
}
function weeklyReportFor(ws){
  return weeklyReports.filter(function(r){ return r.weekStart===ws; })[0] || null;
}
// 上一份有內容的實際上傳版本，不限定剛好是上週——中間有一週沒寫也接得起來。
function weeklyBaseReport(ws){
  return weeklyReports.filter(function(r){ return r.weekStart<ws && r.finalText.trim(); })
    .sort(function(a,b){ return b.weekStart.localeCompare(a.weekStart); })[0] || null;
}

var WEEKLY_HEADER = /^\s*\[(本|下)[周週]進度\]/;
function parseNextWeekLines(text){
  var out = [], inNext = false;
  String(text||"").split(/\r?\n/).forEach(function(line){
    var m = line.match(WEEKLY_HEADER);
    if(m){ inNext = m[1]==="下"; return; }
    if(!inNext) return;
    var name = line.replace(/\[[^\]]*\]/g, "").trim();
    if(name) out.push(name);
  });
  return out;
}
function weeklyKey(s){
  return String(s||"").replace(/[（(][^）)]*[）)]/g, "").replace(/\s+/g, "").toLowerCase();
}
function findTaskForLine(name, pool){
  var k = weeklyKey(name);
  if(k.length<2) return null;
  return pool.filter(function(t){
    var tk = weeklyKey(t.title);
    return tk.length>=2 && (tk.indexOf(k)>-1 || k.indexOf(tk)>-1);
  })[0] || null;
}

function weeklyWindows(ws){
  var we = addDays(ws, 6), t0 = todayStr();
  var ref = t0>=ws && t0<=we ? t0 : we;
  return {ref:ref, thisStart:addDays(ref, -6), nextStart:addDays(ref, 1), nextEnd:addDays(ref, 7)};
}

function buildWeeklyDraft(ws){
  // 以「基準日」切兩段：本周＝基準日往前 7 天（含當天），下周＝基準日之後 7 天。
  // 看本週時基準日是今天；切回過去的週就用那週週日，草稿才會跟當時一致。
  var win = weeklyWindows(ws), ref = win.ref;
  function dueSoon(t){ return t.status!=="done" && t.dueDate && t.dueDate>=win.nextStart && t.dueDate<=win.nextEnd; }
  var excluded = weeklyExcluded();
  var pool = allTasks.filter(function(t){ return taskKind(t)==="work" && excluded.indexOf(t.projectId||"__none__")===-1; });
  var used = {}, thisWeek = [], nextWeek = [], nextNames = {};
  function pushNext(name, t){
    if(t){ if(used["n"+t.id]) return; used["n"+t.id] = 1; }
    var k = weeklyKey(name);
    if(nextNames[k]) return;
    nextNames[k] = 1;
    nextWeek.push(name);
  }
  function doneBy(t){ return t.status==="done" && t.completedAt && localDateStr(t.completedAt)<=ref; }

  var base = weeklyBaseReport(ws);
  if(base){
    parseNextWeekLines(base.finalText).forEach(function(name){
      var t = findTaskForLine(name, pool.filter(function(x){ return !used[x.id]; }));
      if(t) used[t.id] = 1;
      var finished = t && doneBy(t);
      thisWeek.push(name+(finished ? " [已完成]" : " [進行中]"));
      if(t && dueSoon(t)) pushNext(name, t);
    });
  }
  pool.filter(function(t){
    return !used[t.id] && t.completedAt && inRange(localDateStr(t.completedAt), {startStr:win.thisStart, endStr:ref});
  }).sort(function(a,b){ return a.completedAt.localeCompare(b.completedAt); })
    .forEach(function(t){ used[t.id] = 1; thisWeek.push(t.title+" [已完成]"); });
  pool.filter(function(t){
    return !used[t.id] && t.status!=="done" && (t.status==="doing" || (t.dueDate && t.dueDate>=win.thisStart && t.dueDate<=ref));
  })
    .forEach(function(t){ used[t.id] = 1; thisWeek.push(t.title+" [進行中]"); });

  pool.filter(dueSoon).sort(function(a,b){ return (a.dueDate||"9999").localeCompare(b.dueDate||"9999"); })
    .forEach(function(t){ pushNext(t.title, t); });

  return "[本周進度]\n"+thisWeek.join("\n")+"\n[下周進度]\n"+nextWeek.join("\n")+"\n";
}

function renderWeeklyProjChips(){
  var excluded = weeklyExcluded();
  var list = projects.filter(function(p){ return !p.archived && (p.kind||"work")==="work"; }).map(function(p){ return {id:p.id, name:p.name, color:p.color}; });
  if(allTasks.some(function(t){ return !t.projectId; })) list.push({id:"__none__", name:"未分類", color:"#8C93A6"});
  $("weeklyProjChips").innerHTML = list.map(function(p){
    return '<button type="button" class="chip" data-proj="'+p.id+'" data-off="'+(excluded.indexOf(p.id)>-1?1:0)+'"><span class="dot" style="background:'+p.color+'"></span>'+escapeHtml(p.name)+'</button>';
  }).join("");
}

function renderWeeklySheet(regenerate){
  var we = addDays(weeklyStart, 6);
  $("weeklyRangeLabel").textContent = weeklyStart.replace(/-/g,"/")+" ～ "+we.slice(5).replace(/-/g,"/");
  $("weeklyNext").disabled = weeklyStart>=mondayOf(todayStr());
  var base = weeklyBaseReport(weeklyStart);
  var win = weeklyWindows(weeklyStart), md = function(d){ return d.slice(5).replace("-","/"); };
  $("weeklyBaseLabel").textContent = "本周 "+md(win.thisStart)+"~"+md(win.ref)+" / 下周 "+md(win.nextStart)+"~"+md(win.nextEnd)+" / "+(base
    ? "接續 "+base.weekStart.replace(/-/g,"/")+" 那週的實際上傳版本"
    : "還沒有之前的實際上傳版本");
  renderWeeklyProjChips();
  if(regenerate) $("weeklyDraft").value = buildWeeklyDraft(weeklyStart);
  var saved = weeklyReportFor(weeklyStart);
  $("weeklyFinal").value = saved ? saved.finalText : "";
  $("weeklySavedLabel").textContent = saved ? "已儲存於 "+new Date(saved.updatedAt).toLocaleString("zh-TW", {hour12:false}) : "這週還沒儲存";
}

function openWeeklySheet(){
  $("weeklyOverlay").hidden = false;
  renderWeeklySheet(true);
  run(api.listWeekly().then(function(list){
    weeklyReports = list || [];
    renderWeeklySheet(true);
  }));
}
function closeWeeklySheet(){ $("weeklyOverlay").hidden = true; }

function saveWeeklyFinal(){
  var ws = weeklyStart, text = $("weeklyFinal").value;
  run(api.saveWeekly(ws, text).then(function(saved){
    weeklyReports = weeklyReports.filter(function(r){ return r.weekStart!==ws; }).concat([saved]);
    if(ws===weeklyStart) renderWeeklySheet(false);
    toast("已儲存，下週會接續這份");
  }));
}

function copyWeekly(id){
  copyToClipboard($(id).value).then(function(){ toast("已複製"); }).catch(function(){ toast("複製失敗，請手動選取文字"); });
}

function bindWeeklyHandlers(){
  $("weeklyBtn").addEventListener("click", openWeeklySheet);
  $("weeklyClose").addEventListener("click", closeWeeklySheet);
  $("weeklyOverlay").addEventListener("click", function(e){ if(e.target===$("weeklyOverlay")) closeWeeklySheet(); });
  $("weeklyPrev").addEventListener("click", function(){ weeklyStart = addDays(weeklyStart, -7); renderWeeklySheet(true); });
  $("weeklyNext").addEventListener("click", function(){ weeklyStart = addDays(weeklyStart, 7); renderWeeklySheet(true); });
  $("weeklyRegen").addEventListener("click", function(){ renderWeeklySheet(true); toast("已依目前任務重新產生"); });
  $("weeklyCopyDraft").addEventListener("click", function(){ copyWeekly("weeklyDraft"); });
  $("weeklyCopyFinal").addEventListener("click", function(){ copyWeekly("weeklyFinal"); });
  $("weeklyUseDraft").addEventListener("click", function(){
    if($("weeklyFinal").value.trim() && !confirm("要用草稿覆蓋目前的實際上傳版本嗎？")) return;
    $("weeklyFinal").value = $("weeklyDraft").value;
  });
  $("weeklySave").addEventListener("click", saveWeeklyFinal);
  $("weeklyProjChips").addEventListener("click", function(e){
    var b = e.target.closest("[data-proj]");
    if(!b) return;
    var id = b.getAttribute("data-proj"), list = weeklyExcluded(), i = list.indexOf(id);
    if(i>-1) list.splice(i,1); else list.push(id);
    setWeeklyExcluded(list);
    renderWeeklySheet(true);
  });
}

/* ---------- 排程表 ---------- */
// 從選定週的週一開始排四週,任務放在截止日那天;比這段更早、還沒完成的另外列在「已逾期」。
var schedStart = mondayOf(todayStr());
var SCHED_WEEKS = 4;
var WEEKDAY = ["日","一","二","三","四","五","六"];

function schedItemHtml(t){
  var p = projectById(t.projectId);
  var cls = "sched-item "+t.status+(t.priority==="high" ? " high" : "");
  return '<button type="button" class="'+cls+'" data-sched-open="'+t.id+'" title="'+escapeHtml(t.title)+'">'+
    '<span class="dot" style="background:'+(p ? p.color : "#8C93A6")+'"></span><span class="t">'+escapeHtml(t.title)+'</span></button>';
}
function renderScheduleSheet(){
  var t0 = todayStr(), end = addDays(schedStart, SCHED_WEEKS*7-1);
  $("schedRangeLabel").textContent = schedStart.replace(/-/g,"/")+" ～ "+end.slice(5).replace(/-/g,"/");
  var byDate = {};
  tasks.forEach(function(t){
    if(t.dueDate && t.dueDate>=schedStart && t.dueDate<=end) (byDate[t.dueDate] = byDate[t.dueDate] || []).push(t);
  });
  var overdue = sortTasks(tasks.filter(function(t){ return t.status!=="done" && t.dueDate && t.dueDate<t0 && t.dueDate<schedStart; }));
  $("schedOverdue").innerHTML = overdue.length
    ? '<span class="sched-label">已逾期 '+overdue.length+'</span><div class="sched-items">'+overdue.map(schedItemHtml).join("")+'</div>'
    : "";
  var rank = {doing:0, todo:1, done:2};
  var html = "";
  for(var i=0; i<SCHED_WEEKS*7; i++){
    var ds = addDays(schedStart, i), d = new Date(ds+"T00:00:00");
    var list = (byDate[ds] || []).slice().sort(function(a,b){
      return rank[a.status]-rank[b.status] || PRIORITY_RANK[a.priority]-PRIORITY_RANK[b.priority];
    });
    var cls = "sched-day"+(ds===t0 ? " today" : "")+(ds<t0 ? " past" : "")+(d.getDay()%6===0 ? " weekend" : "")+(list.length ? "" : " empty");
    html += '<div class="'+cls+'"><div class="sched-date"><span class="d">'+(d.getDate()===1 || i===0 ? (d.getMonth()+1)+"/"+d.getDate() : d.getDate())+'</span>'+
      '<span class="wk">'+(d.getMonth()+1)+'/'+d.getDate()+' ('+WEEKDAY[d.getDay()]+')</span></div>'+
      '<div class="sched-list">'+list.map(schedItemHtml).join("")+'</div></div>';
  }
  $("schedGrid").innerHTML = html;
}
function openScheduleSheet(){
  renderScheduleSheet();
  $("schedOverlay").hidden = false;
}
function closeScheduleSheet(){ $("schedOverlay").hidden = true; }
function bindScheduleHandlers(){
  $("schedBtn").addEventListener("click", openScheduleSheet);
  $("schedClose").addEventListener("click", closeScheduleSheet);
  $("schedOverlay").addEventListener("click", function(e){
    if(e.target===$("schedOverlay")) return closeScheduleSheet();
    var b = e.target.closest("[data-sched-open]");
    if(b) openTaskSheet(b.getAttribute("data-sched-open"));
  });
  $("schedPrev").addEventListener("click", function(){ schedStart = addDays(schedStart, -SCHED_WEEKS*7); renderScheduleSheet(); });
  $("schedNext").addEventListener("click", function(){ schedStart = addDays(schedStart, SCHED_WEEKS*7); renderScheduleSheet(); });
  $("schedToday").addEventListener("click", function(){ schedStart = mondayOf(todayStr()); renderScheduleSheet(); });
}

function renderStats(){
  var t = todayStr();
  var open = tasks.filter(function(x){ return x.status!=="done"; });
  var dueToday = open.filter(function(x){ return x.dueDate===t; }).length;
  var overdue = open.filter(function(x){ return x.dueDate && x.dueDate<t; }).length;
  var doing = tasks.filter(function(x){ return x.status==="doing"; }).length;
  $("statToday").querySelector(".n").textContent = dueToday;
  $("statOverdue").querySelector(".n").textContent = overdue;
  $("statDoing").querySelector(".n").textContent = doing;
  $("statOpen").querySelector(".n").textContent = open.length;

  $("statsRow").querySelectorAll("[data-stat]").forEach(function(btn){
    btn.setAttribute("data-active", btn.getAttribute("data-stat")===activeStatFilter ? "1" : "0");
  });
}

function renderChips(){
  var row = $("chipRow");
  var html = "";
  html += '<button class="chip" data-filter="__all__" data-active="'+(activeFilter?0:1)+'">全部<span class="count">'+tasks.filter(function(t){return t.status!=="done";}).length+'</span></button>';
  visibleProjects().forEach(function(p){
    var cnt = tasks.filter(function(t){ return t.projectId===p.id && t.status!=="done"; }).length;
    html += '<button class="chip" data-filter="'+p.id+'" data-active="'+(activeFilter===p.id?1:0)+'"><span class="dot" style="background:'+p.color+'"></span>'+escapeHtml(p.name)+'<span class="count">'+cnt+'</span></button>';
  });
  html += '<button class="chip ghost" id="manageProjBtn">⚙ 管理專案</button>';
  row.innerHTML = html;
  row.querySelectorAll("[data-filter]").forEach(function(btn){
    btn.addEventListener("click", function(){
      var f = btn.getAttribute("data-filter");
      if(f==="__all__"){ activeFilter = null; }
      else{ activeFilter = (activeFilter===f) ? null : f; }
      render();
    });
  });
  $("manageProjBtn").addEventListener("click", openProjectModal);
}

function bellSvg(cls){
  return '<svg class="'+(cls||"")+'" width="11" height="11" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2a1 1 0 0 1 1 1v1.06A7.002 7.002 0 0 1 19 11v3.586l1.707 1.707A1 1 0 0 1 20 18H4a1 1 0 0 1-.707-1.707L5 14.586V11a7.002 7.002 0 0 1 6-6.94V3a1 1 0 0 1 1-1zm0 20a2.5 2.5 0 0 0 2.45-2h-4.9A2.5 2.5 0 0 0 12 22z" fill="currentColor"/></svg>';
}
function linkSvg(){
  return '<svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><path d="M10.6 13.4a1 1 0 0 1 0-1.41l3.53-3.53a2.5 2.5 0 1 1 3.54 3.54l-1.77 1.76a1 1 0 1 1-1.41-1.41l1.76-1.77a.5.5 0 0 0-.71-.7l-3.53 3.52a1 1 0 0 1-1.41 0zm-6.13 2.13a2.5 2.5 0 0 1 0-3.54l1.77-1.76a1 1 0 0 1 1.41 1.41l-1.76 1.77a.5.5 0 0 0 .71.7l3.53-3.52a1 1 0 0 1 1.41 1.41l-3.53 3.53a2.5 2.5 0 0 1-3.54 0z" fill="currentColor"/></svg>';
}

function cardHtml(t){
  var p = projectById(t.projectId);
  var color = p ? p.color : "#8C93A6";
  var name = p ? p.name : "未分類";
  var t0 = todayStr();
  var dueCls = "", dueLabel = "";
  if(t.dueDate){
    dueLabel = t.dueDate.slice(5).replace("-","/");
    if(t.status!=="done" && t.dueDate<t0) dueCls = "overdue";
    else if(t.dueDate===t0) dueCls = "today";
  }
  var idx = STATUSES.indexOf(t.status);
  var canLeft = idx>0, canRight = idx<STATUSES.length-1;
  return (
    '<div class="card" data-id="'+t.id+'">'+
      '<div class="card-top"><span class="dot" style="background:'+color+'"></span><span class="proj">'+escapeHtml(name)+'</span>'+
      (t.priority==="high" ? '<span class="urgent">急</span>' : '')+
      '</div>'+
      '<button type="button" class="card-title" data-open="'+t.id+'">'+escapeHtml(t.title)+'</button>'+
      '<div class="card-bottom">'+
        '<div class="card-meta">'+
          '<span class="due '+dueCls+'">'+(t.dueDate ? bellSvg() + dueLabel : "")+'</span>'+
          (t.link ? '<a class="task-link" href="'+escapeHtml(t.link)+'" target="_blank" rel="noopener noreferrer" aria-label="開啟檔案連結">'+linkSvg()+'</a>' : "")+
        '</div>'+
        '<div class="movebtns">'+
          '<button type="button" data-move="'+t.id+':-1" '+(canLeft?"":"disabled")+' aria-label="移到前一欄">‹</button>'+
          '<button type="button" data-move="'+t.id+':1" '+(canRight?"":"disabled")+' aria-label="移到下一欄">›</button>'+
        '</div>'+
      '</div>'+
    '</div>'
  );
}

function renderBoard(){
  var list = filteredTasks();
  STATUSES.forEach(function(st){
    var items = sortTasks(list.filter(function(t){ return t.status===st; }));
    var cap = st.charAt(0).toUpperCase()+st.slice(1);
    var container = $("list"+cap);
    var emptyMsg = (activeFilter || activeStatFilter) ? "沒有符合篩選條件的任務" : "這裡還沒有任務";
    container.innerHTML = items.length ? items.map(cardHtml).join("") : '<div class="empty-slot">'+emptyMsg+'</div>';
    $("count"+cap).textContent = items.length;
    $("tabCount"+cap).textContent = items.length;
  });
  $("board").querySelectorAll("[data-open]").forEach(function(btn){
    btn.addEventListener("click", function(){ openTaskSheet(btn.getAttribute("data-open")); });
  });
  $("board").querySelectorAll("[data-move]").forEach(function(btn){
    btn.addEventListener("click", function(){
      var parts = btn.getAttribute("data-move").split(":");
      moveTask(parts[0], parseInt(parts[1],10));
    });
  });
}

function moveTask(id, delta){
  var t = tasks.find(function(x){ return x.id===id; });
  if(!t) return;
  var idx = STATUSES.indexOf(t.status) + delta;
  if(idx<0 || idx>=STATUSES.length) return;
  store.updateTask(id, {status:STATUSES[idx]});
}

/* ---------- task sheet ---------- */
function fillProjectSelect(currentId){
  var sel = $("task-project");
  var list = visibleProjects();
  var current = currentId ? projectById(currentId) : null;
  if(current && list.indexOf(current)===-1) list = [current].concat(list);
  var html = scope==="work" ? '<option value="">未分類</option>' : '';
  html += list.map(function(p){
    var label = escapeHtml(p.name) + (p.archived ? "（已封存）" : "");
    return '<option value="'+p.id+'">'+label+'</option>';
  }).join("");
  sel.innerHTML = html;
}
function setSeg(segId, val){
  var seg = $(segId);
  seg.querySelectorAll("button").forEach(function(b){ b.setAttribute("data-on", b.getAttribute("data-val")===val?"1":"0"); });
}

var taskFormTouched = false;

function fillTaskForm(id, t){
  fillProjectSelect(t ? t.projectId : null);
  var overlay = $("taskOverlay");
  if(id && t){
    editingTaskId = id;
    $("taskSheetTitle").textContent = "編輯任務";
    $("task-title").value = t.title||"";
    $("task-project").value = t.projectId||"";
    $("task-due").value = t.dueDate||"";
    $("task-notes").value = t.notes||"";
    $("task-link").value = t.link||"";
    taskStatusValue = t.status||"todo";
    taskPriorityValue = t.priority||"normal";
    $("taskDelete").hidden = false;
  } else {
    editingTaskId = null;
    $("taskSheetTitle").textContent = "新增任務";
    $("task-title").value = "";
    $("task-project").value = activeFilter || (visibleProjects()[0] ? visibleProjects()[0].id : "");
    $("task-due").value = "";
    $("task-notes").value = "";
    $("task-link").value = "";
    taskStatusValue = editingStatusPreset;
    taskPriorityValue = "normal";
    $("taskDelete").hidden = true;
  }
  setSeg("task-status-seg", taskStatusValue);
  setSeg("task-priority-seg", taskPriorityValue);
  taskFormTouched = false;
  overlay.hidden = false;
  setTimeout(function(){ $("task-title").focus(); }, 0);
}

function openTaskSheet(id){
  if(!id){ fillTaskForm(null, null); return; }
  var cached = tasks.find(function(x){ return x.id===id; });
  if(!cached) return;
  // 先用手上的資料立刻開啟（不用等網路），同時跟伺服器要最新版本——
  // 這份任務可能是很久以前載入的，這段時間可能已經在別的裝置被改過（例如截止日期），
  // 不然編輯完儲存時會把舊欄位一起蓋回去，變成「改過的日期又跳回去」。
  fillTaskForm(id, cached);
  api.getTask(id).then(function(fresh){
    // 使用者若已經關掉、換編輯別的任務，或已經開始手動改欄位，就不要把資料蓋掉
    if(editingTaskId!==id || taskFormTouched) return;
    var idx = tasks.findIndex(function(x){ return x.id===id; });
    if(idx>-1) tasks[idx] = fresh;
    fillTaskForm(id, fresh);
  }).catch(function(){ /* 拿不到最新版就沿用本機資料，不擋住操作 */ });
}
function closeTaskSheet(){ $("taskOverlay").hidden = true; }

// 手機上一次只顯示一欄(用上方分頁切換),畫面不會左右滑動
function scrollToColumn(status){
  if(STATUSES.indexOf(status)<0) return;
  $("board").setAttribute("data-col", status);
  $("mobileTabs").querySelectorAll("button").forEach(function(b){
    b.setAttribute("data-current", b.getAttribute("data-status")===status ? "1" : "0");
  });
}

function bindStaticHandlers(){
  $("board").addEventListener("click", function(e){
    var addBtn = e.target.closest("[data-add]");
    if(addBtn){ editingStatusPreset = addBtn.getAttribute("data-add"); openTaskSheet(null); }
  });
  $("mobileTabs").querySelectorAll("button").forEach(function(btn, i){
    btn.addEventListener("click", function(){ scrollToColumn(STATUSES[i]); });
  });
  $("statsRow").addEventListener("click", function(e){
    var btn = e.target.closest("[data-stat]");
    if(!btn) return;
    var key = btn.getAttribute("data-stat");
    activeStatFilter = (activeStatFilter===key) ? null : key;
    render();
    if(activeStatFilter==="doing") scrollToColumn("doing");
  });
  scrollToColumn("todo");
  // 新增任務只有一顆按鈕,狀態在表單裡選(預設待辦)
  $("addTaskBtn").addEventListener("click", function(){ editingStatusPreset = "todo"; openTaskSheet(null); });
  // 頂列固定在最上面,往下捲後收成精簡版
  var topbar = $("topbar"), barTick = false;
  window.addEventListener("scroll", function(){
    if(barTick) return;
    barTick = true;
    requestAnimationFrame(function(){
      barTick = false;
      var y = window.scrollY;
      if(y>60) topbar.classList.add("stuck"); else if(y<10) topbar.classList.remove("stuck");
    });
  }, {passive:true});

  $("task-status-seg").addEventListener("click", function(e){
    var b = e.target.closest("button"); if(!b) return;
    taskStatusValue = b.getAttribute("data-val");
    setSeg("task-status-seg", taskStatusValue);
    taskFormTouched = true;
  });
  $("task-priority-seg").addEventListener("click", function(e){
    var b = e.target.closest("button"); if(!b) return;
    taskPriorityValue = b.getAttribute("data-val");
    setSeg("task-priority-seg", taskPriorityValue);
    taskFormTouched = true;
  });
  $("taskForm").addEventListener("input", function(){ taskFormTouched = true; });
  $("taskForm").addEventListener("change", function(){ taskFormTouched = true; });
  $("taskClose").addEventListener("click", closeTaskSheet);
  $("taskCancel").addEventListener("click", closeTaskSheet);
  $("taskOverlay").addEventListener("click", function(e){ if(e.target===$("taskOverlay")) closeTaskSheet(); });
  $("taskDelete").addEventListener("click", function(){
    if(!editingTaskId) return;
    if(!confirm("確定要刪除這個任務嗎？")) return;
    store.deleteTask(editingTaskId);
    closeTaskSheet();
  });
  $("taskForm").addEventListener("submit", function(e){
    e.preventDefault();
    var title = $("task-title").value.trim();
    if(!title) return;
    var data = {
      title: title,
      projectId: $("task-project").value || null,
      status: taskStatusValue,
      dueDate: $("task-due").value || null,
      priority: taskPriorityValue,
      notes: $("task-notes").value.trim(),
      link: $("task-link").value.trim() || null
    };
    if(editingTaskId){
      store.updateTask(editingTaskId, data);
    } else {
      store.addTask(data);
    }
    closeTaskSheet();
  });

  $("todayBtn").addEventListener("click", openTodaySheet);
  $("pushToggleBtn").addEventListener("click", togglePush);
  $("pushTestBtn").addEventListener("click", sendTestPush);
  $("todayClose").addEventListener("click", closeTodaySheet);
  $("todayOverlay").addEventListener("click", function(e){ if(e.target===$("todayOverlay")) closeTodaySheet(); });
  $("todaySearch").addEventListener("input", renderTodaySheet);

  $("reportBtn").addEventListener("click", openReportSheet);
  $("reportClose").addEventListener("click", closeReportSheet);
  $("reportOverlay").addEventListener("click", function(e){ if(e.target===$("reportOverlay")) closeReportSheet(); });
  $("report-range-seg").addEventListener("click", function(e){
    var b = e.target.closest("button"); if(!b) return;
    reportMode = b.getAttribute("data-val");
    renderReportSheet();
  });
  $("reportCustomStartInput").addEventListener("change", function(){
    if(this.value) reportCustomStart = this.value;
    renderReportSheet();
  });
  $("reportCustomEndInput").addEventListener("change", function(){
    if(this.value) reportCustomEnd = this.value;
    renderReportSheet();
  });
  $("reportCopyBtn").addEventListener("click", copyReportSummary);
  bindWeeklyHandlers();
  bindScheduleHandlers();

  $("projClose").addEventListener("click", closeProjectModal);
  $("projOverlay").addEventListener("click", function(e){ if(e.target===$("projOverlay")) closeProjectModal(); });
  $("scopeSeg").addEventListener("click", function(e){
    var b = e.target.closest("[data-val]");
    if(b) setScope(b.getAttribute("data-val"));
  });
  $("newProjAdd").addEventListener("click", function(){
    var name = $("newProjName").value.trim();
    if(!name) return;
    var color = newProjColor || PALETTE[0];
    store.addProject({name:name, color:color, archived:false, kind:scope}).then(function(){
      if(projects.some(function(p){ return p.name===name; })) $("newProjName").value = "";
      renderProjectModal();
    });
  });
}

/* ---------- project modal ---------- */
function openProjectModal(){
  renderProjectModal();
  renderNewProjSwatches();
  $("projOverlay").hidden = false;
}
function closeProjectModal(){ $("projOverlay").hidden = true; }
function swatchKeydown(e){
  if(e.key==="Enter" || e.key===" "){ e.preventDefault(); e.currentTarget.click(); }
}
function renderNewProjSwatches(){
  var wrap = $("newProjSwatches");
  wrap.innerHTML = PALETTE.map(function(c){
    return '<span class="swatch" role="button" tabindex="0" data-color="'+c+'" data-on="'+(c===newProjColor?1:0)+'" style="background:'+c+'" aria-label="選擇顏色"></span>';
  }).join("");
  wrap.querySelectorAll(".swatch").forEach(function(sw){
    sw.addEventListener("click", function(){
      newProjColor = sw.getAttribute("data-color");
      renderNewProjSwatches();
    });
    sw.addEventListener("keydown", swatchKeydown);
  });
}
function renderProjectModal(){
  var wrap = $("projList");
  wrap.innerHTML = projects.map(function(p){
    var swatches = PALETTE.map(function(c){
      return '<span class="swatch" role="button" tabindex="0" data-pid="'+p.id+'" data-color="'+c+'" data-on="'+(c===p.color?1:0)+'" style="background:'+c+'" aria-label="選擇顏色"></span>';
    }).join("");
    return (
      '<div class="proj-row" data-archived="'+(p.archived?1:0)+'">'+
        '<input type="text" value="'+escapeHtml(p.name)+'" data-rename="'+p.id+'" aria-label="專案名稱">'+
        '<div class="swatches">'+swatches+'</div>'+
        '<button type="button" class="mini-btn kind-btn" data-kind="'+p.id+'" data-cur="'+(p.kind||"work")+'">'+((p.kind||"work")==="personal"?"私事":"工作")+'</button>'+
        '<button type="button" class="mini-btn" data-archive="'+p.id+'">'+(p.archived?"取消封存":"封存")+'</button>'+
        '<button type="button" class="mini-btn" data-delproj="'+p.id+'" style="color:var(--danger);">刪除</button>'+
      '</div>'
    );
  }).join("") || '<p style="color:var(--text-muted);font-size:13px;">還沒有專案</p>';

  wrap.querySelectorAll("[data-rename]").forEach(function(inp){
    inp.addEventListener("change", function(){
      var v = inp.value.trim();
      if(v) store.updateProject(inp.getAttribute("data-rename"), {name:v});
    });
  });
  wrap.querySelectorAll(".swatch[data-pid]").forEach(function(sw){
    sw.addEventListener("click", function(){
      store.updateProject(sw.getAttribute("data-pid"), {color:sw.getAttribute("data-color")}).then(renderProjectModal);
    });
    sw.addEventListener("keydown", swatchKeydown);
  });
  wrap.querySelectorAll("[data-kind]").forEach(function(btn){
    btn.addEventListener("click", function(){
      var next = btn.getAttribute("data-cur")==="personal" ? "work" : "personal";
      store.updateProject(btn.getAttribute("data-kind"), {kind:next}).then(renderProjectModal);
    });
  });
  wrap.querySelectorAll("[data-archive]").forEach(function(btn){
    btn.addEventListener("click", function(){
      var id = btn.getAttribute("data-archive");
      var p = projectById(id);
      store.updateProject(id, {archived: !(p && p.archived)}).then(renderProjectModal);
    });
  });
  wrap.querySelectorAll("[data-delproj]").forEach(function(btn){
    btn.addEventListener("click", function(){
      var id = btn.getAttribute("data-delproj");
      var count = tasks.filter(function(t){ return t.projectId===id; }).length;
      if(!confirm("刪除專案會一併刪除底下 "+count+" 個任務，確定要刪除嗎？")) return;
      if(activeFilter===id) activeFilter = null;
      store.deleteProject(id).then(renderProjectModal);
    });
  });
}

boot();
