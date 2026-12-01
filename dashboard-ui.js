const UI_ICONS={doc:'<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="display:inline-block;vertical-align:-3px"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/></svg>',edit:'<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="display:inline-block;vertical-align:-3px"><path d="M4 20h4L19 9l-4-4L4 16v4zM13.5 6.5l4 4"/></svg>',clock:'<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="display:inline-block;vertical-align:-3px"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',check:'<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="display:inline-block;vertical-align:-3px"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',note:'<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="display:inline-block;vertical-align:-3px"><path d="M14 4v10.5a3.5 3.5 0 1 1-3.5-3.5"/><path d="M14 4c.4 2.4 2 4 4.5 4.2"/></svg>'};
/* UI improvements use the existing workspace, editor and Pages API contracts. */
let plannerView = localStorage.getItem('jomContentPlannerView') === 'board' ? 'board' : 'list';
let plannerPage = 1, plannerFilterKey = '', selectedPlannerDate = '';
let editorSaving = false, editorBaseline = '', editorDraftKey = '', editorReturnFocus = null;
let editorCreateId = '', editorCreateAttempted = false;
const editorFields = ['mPostId','mPlatform','mTitle','mCaption','mPostCaption','mActualTitle','mActualContent','mPostedUrl','mRejectedReason','mRejectedTags','mDate','mTime','mPillar','mStatus','mNotes'];
const statusLabels = {draft:'Draft',approved:'Approved',scheduled:'Scheduled',publishing:'Publishing…',posted:'Posted',partial:'Partial publish',failed:'Failed',reconciliation_required:'Perlu reconcile',rejected:'Rejected'};
const statusOf = post => post.status === 'published' ? 'posted' : (post.status || 'draft');
const isDone = post => statusOf(post) === 'posted';
const isRejected = post => statusOf(post) === 'rejected';
const isOpen = post => !isDone(post) && !isRejected(post);
const attentionNeeded = post => isOpen(post) && (statusOf(post) === 'failed' || (post.date && post.date < todayStr()));
const ui = id => document.getElementById(id);
function nextWeekEnd() { const d = new Date(); d.setDate(d.getDate()+6); return localDateStr(d); }
function inSelectedMonth(post) { return Boolean(post.date && post.date.startsWith(state.dashMonth.year+'-'+String(state.dashMonth.month+1).padStart(2,'0')+'-')); }
function switchPage(page) { document.querySelector('.nav-tab[data-tab="'+page+'"]')?.click(); }
function newPost(platform = 'threads') { openModal(platform); }
function goToday() { const n = new Date(); state.dashMonth = {year:n.getFullYear(),month:n.getMonth()}; saveState(); renderDashboard(); }
function setSyncStatus(value) {
  const el = ui('syncControl'); if (!el) return;
  el.dataset.state = value;
  const label = value==='loading' ? 'Menyegerak…' : value==='error' ? 'Gagal sync · cuba lagi' : 'Disegerak';
  el.querySelector('.sync-label').textContent = label;
  el.setAttribute('aria-label',label+'. Klik untuk refresh.');
}

/* ===== OVERVIEW (redesign 2026-11-27): account pulse, monthly posting rhythm, today and next up. ===== */
const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const STATUS_TONE = {draft:'draft',approved:'plan',scheduled:'plan',publishing:'plan',posted:'done',partial:'warn',failed:'bad',reconciliation_required:'warn',rejected:'muted'};
function toneOf(post) {
  const st = statusOf(post);
  if (st !== 'posted' && st !== 'rejected' && post.date && post.date < todayStr()) return 'late';
  return STATUS_TONE[st] || 'draft';
}
function compactNum(n) {
  n = Number(n || 0);
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, '') + 'J';
  if (n >= 1e4) return Math.round(n / 1e3) + 'K';
  if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'K';
  return String(Math.round(n));
}
const countSeen = {};
function countUp(root) {
  root.querySelectorAll('[data-count]').forEach(el => {
    const end = Number(el.dataset.count) || 0, key = el.dataset.countKey || '';
    if (reduceMotion() || countSeen[key] === end) { el.textContent = fmtNum(end); countSeen[key] = end; return; }
    countSeen[key] = end;
    const t0 = performance.now(), dur = 900;
    const step = now => { const k = Math.min(1, (now - t0) / dur), e = 1 - Math.pow(1 - k, 3); el.textContent = fmtNum(Math.round(end * e)); if (k < 1) requestAnimationFrame(step); };
    requestAnimationFrame(step);
  });
}
function sparkline(history) {
  const pts = (history || []).map(h => +h.value).filter(v => isFinite(v));
  if (pts.length < 2) return '';
  const w = 160, h = 44, min = Math.min(...pts), max = Math.max(...pts), span = max - min || 1;
  const xy = pts.map((v, i) => [i / (pts.length - 1) * w, h - 4 - (v - min) / span * (h - 8)]);
  const line = xy.map(p => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' ');
  const last = xy[xy.length - 1];
  return `<svg class="spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true" focusable="false"><polygon points="0,${h} ${line} ${w},${h}" class="spark-fill"/><polyline points="${line}" class="spark-line"/><circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="3.2" class="spark-dot"/></svg>`;
}
function shortDate(ds) { return ds ? parseLocalDate(ds).toLocaleDateString('ms-MY', {day: 'numeric', month: 'short'}) : ''; }

renderWorkspaceIntro = function() {
  const hour = new Date().getHours();
  const greeting = hour < 12 ? 'Selamat pagi' : hour < 15 ? 'Selamat tengah hari' : hour < 19 ? 'Selamat petang' : 'Selamat malam';
  const date = new Date().toLocaleDateString('ms-MY', {weekday: 'long', day: 'numeric', month: 'long', year: 'numeric'});
  const posts = scopedPosts(), today = todayStr();
  const todayOpen = posts.filter(p => p.date === today && isOpen(p)).length;
  const todayDone = posts.filter(p => p.date === today && isDone(p)).length;
  const line = todayOpen ? `${todayOpen} post menunggu hari ni${todayDone ? `, ${todayDone} dah keluar` : ''}.` : todayDone ? `${todayDone} post dah keluar hari ni. Kerja bagus.` : 'Takda post dijadualkan hari ni.';
  ui('workspaceIntro').innerHTML = `<div class="workspace-intro"><div class="welcome"><div class="eyebrow">${esc(currentWorkspace().name)}</div><h1 class="welcome-title">${greeting}, Middi.</h1><p>${esc(line)}</p></div><div class="date-stamp">${esc(date)}</div></div>`;
};

function renderPulse() {
  const box = ui('pulsePanel'); if (!box) return;
  const plat = (ANALYTICS && ANALYTICS.platforms) || null;
  if (!plat) { box.innerHTML = '<div class="pulse-grid"><div class="pulse-card is-loading"></div><div class="pulse-card is-loading"></div><div class="pulse-card is-loading"></div></div>'; return; }
  const card = key => {
    const d = plat[key]; if (!d) return '';
    const f = d.followers || {}, ch = f.change || {}, m = d.month || {};
    const up = (ch.delta || 0) >= 0;
    const trend = m.trend_views_pct;
    return `<button class="pulse-card pulse-${key}" data-go="analytics" aria-label="${PLATFORM_NAMES[key]}: ${fmtNum(f.latest)} followers. Buka analytics.">
      <span class="pulse-top"><span class="pulse-logo">${platformLogo(key)}</span><span class="pulse-name"><strong>${PLATFORM_NAMES[key]}</strong><small>@${esc(d.handle || '')}</small></span>${ch.delta != null ? `<span class="delta ${up ? 'up' : 'down'}">${up ? '+' : ''}${fmtNum(ch.delta)}</span>` : ''}</span>
      <span class="pulse-num" data-count="${+f.latest || 0}" data-count-key="f-${key}">${fmtNum(f.latest)}</span>
      <span class="pulse-label">followers${ch.since ? ` · naik ${ch.pct}% sejak ${esc(shortDate(ch.since))}` : ''}</span>
      ${sparkline(f.history)}
      <span class="pulse-foot"><span><b>${compactNum(m.views)}</b> views 30 hari</span>${trend != null ? `<span class="trend ${trend >= 0 ? 'up' : 'down'}">${trend >= 0 ? '+' : ''}${trend}%</span>` : ''}</span>
    </button>`;
  };
  // Best post of the week across both platforms, by engagement score.
  const tops = PLATFORMS.flatMap(k => ((plat[k] || {}).top_week || []).map(it => ({...it, platform: k})));
  tops.sort((a, b) => (b.score || 0) - (a.score || 0) || (b.views || 0) - (a.views || 0));
  const top = tops[0];
  const best = top ? `<a class="pulse-card pulse-best" href="${esc(top.url || '#')}" target="_blank" rel="noopener noreferrer" aria-label="Post terbaik minggu ni di ${PLATFORM_NAMES[top.platform]}. Buka post.">
      <span class="pulse-top"><span class="best-badge"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0V4z"/><path d="M17 5h3v2a3 3 0 0 1-3 3M7 5H4v2a3 3 0 0 0 3 3"/></svg>Post terbaik minggu ni</span><span class="pulse-logo small">${platformLogo(top.platform)}</span></span>
      <span class="best-text">${esc(String(top.text || '').split('\n')[0].slice(0, 140))}</span>
      <span class="best-stats"><span><b>${compactNum(top.views)}</b> views</span><span><b>${compactNum(top.likes)}</b> likes</span><span><b>${compactNum(top.comments)}</b> komen</span><span><b>${compactNum(top.shares)}</b> kongsi</span></span>
      <span class="pulse-foot"><span>${esc(shortDate(top.date))}</span><span class="best-open">Buka post ↗</span></span>
    </a>` : '';
  box.innerHTML = `<div class="pulse-grid">${card('threads')}${card('tiktok')}${best}</div>`;
  box.querySelectorAll('[data-go]').forEach(b => b.onclick = () => switchPage(b.dataset.go));
  countUp(box);
}

function postingStreak(posts) {
  const doneDays = new Set(posts.filter(isDone).map(p => p.date).filter(Boolean));
  let d = todayStr(), n = 0;
  if (!doneDays.has(d)) d = addDays(d, -1);   // today still in progress
  while (doneDays.has(d)) { n++; d = addDays(d, -1); }
  return n;
}

function renderRhythm(monthPosts) {
  const {year, month} = state.dashMonth, today = todayStr();
  const days = new Date(year, month + 1, 0).getDate();
  const total = monthPosts.length, done = monthPosts.filter(isDone).length;
  const late = monthPosts.filter(p => toneOf(p) === 'late').length;
  const pct = total ? Math.round(done / total * 100) : 0;
  const streak = postingStreak(scopedPosts());
  const seg = (tone, n, label) => n ? `<span class="seg seg-${tone}" style="flex:${n}" title="${label}: ${n}"></span>` : '';
  const counts = {done, plan: 0, draft: 0, late, bad: 0, warn: 0};
  monthPosts.forEach(p => { const t = toneOf(p); if (t !== 'done' && t !== 'late' && counts[t] != null) counts[t]++; });
  ui('monthProgress').innerHTML = `<div class="rhythm-head">
      <div class="rhythm-score"><span class="big" data-count="${done}" data-count-key="m-${year}-${month}">${done}</span><span class="of">/ ${total} post dah keluar</span></div>
      <div class="rhythm-chips">${streak ? `<span class="chip chip-streak"><svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M13.5 2s.9 3.3-1.4 6.1C10.4 10.2 8 11.6 8 15a4 4 0 0 0 8 0c0-1.3-.4-2.4-1-3.3 2.3 1 4 3.4 4 6.3A7 7 0 0 1 5 18c0-6 5-8.2 6.6-11.4.8-1.6 1.9-4.6 1.9-4.6z"/></svg>${streak} hari berturut posting</span>` : ''}<span class="chip">${pct}% siap</span>${late ? `<button class="chip chip-late" id="rhythmLate">${late} terlepas tarikh</button>` : ''}</div>
    </div>
    <div class="seg-bar" role="img" aria-label="${done} posted, ${counts.plan} dirancang, ${counts.draft} draft, ${late} terlepas tarikh">${seg('done', done, 'Posted')}${seg('plan', counts.plan, 'Dirancang')}${seg('warn', counts.warn + counts.bad, 'Perlu semak')}${seg('draft', counts.draft, 'Draft')}${seg('late', late, 'Terlepas tarikh')}</div>
    <div class="seg-legend"><span><i class="lg-done"></i>Posted</span><span><i class="lg-plan"></i>Dirancang</span><span><i class="lg-draft"></i>Draft</span><span><i class="lg-late"></i>Terlepas tarikh</span></div>`;
  if (ui('rhythmLate')) ui('rhythmLate').onclick = () => filterPlanner('attention');
  const order = {done: 0, plan: 1, warn: 2, bad: 2, draft: 3, late: 4, muted: 5};
  let cells = '';
  for (let d = 1; d <= days; d++) {
    const key = year + '-' + String(month + 1).padStart(2, '0') + '-' + String(d).padStart(2, '0');
    const list = monthPosts.filter(p => p.date === key).sort((a, b) => order[toneOf(a)] - order[toneOf(b)]);
    const dn = list.filter(isDone).length;
    const wd = parseLocalDate(key).getDay();
    const label = `${formatDate(key)}: ${list.length} post${list.length ? `, ${dn} posted` : ''}`;
    cells += `<button class="rb-day${key === today ? ' is-today' : ''}${key > today ? ' is-future' : ''}${wd === 0 || wd === 6 ? ' is-weekend' : ''}${selectedPlannerDate === key ? ' is-selected' : ''}" data-day="${key}" style="--d:${d}" aria-label="${esc(label)}" title="${esc(label)}"><span class="rb-stack">${list.slice(0, 8).map(p => `<i class="t-${toneOf(p)}"></i>`).join('')}${list.length > 8 ? '<em>+' + (list.length - 8) + '</em>' : ''}</span><span class="rb-num">${d}</span></button>`;
  }
  const rib = ui('monthRibbon');
  rib.style.setProperty('--days', days);
  rib.innerHTML = cells;
  rib.classList.toggle('animate', !reduceMotion() && rib.dataset.month !== year + '-' + month);
  rib.dataset.month = year + '-' + month;
  rib.querySelectorAll('[data-day]').forEach(b => b.onclick = () => { resetPlannerFilters(false); selectedPlannerDate = b.dataset.day; ui('plannerRange').value = 'all'; showPlanner(); renderRhythmSelection(); });
  countUp(ui('monthProgress'));
}
function renderRhythmSelection() { ui('monthRibbon')?.querySelectorAll('[data-day]').forEach(b => b.classList.toggle('is-selected', b.dataset.day === selectedPlannerDate)); }

function miniRow(p) {
  const st = statusOf(p), m = isDone(p) ? perfFor(p.platform, p.id) : null;
  return `<button class="mini-row tone-${toneOf(p)}" data-post-id="${esc(p.id)}" style="--pc:${getPillarColor(p.pillar)}"><span class="mini-logo">${platformLogo(p.platform)}</span><span class="mini-copy"><strong>${esc(p.actualTitle || p.title || 'Tanpa tajuk')}</strong><small>${esc(p.time || 'Tiada masa')}${p.date && p.date !== todayStr() ? ' · ' + esc(shortDate(p.date)) : ''}${m && !m.viewsMissing ? ' · ' + compactNum(m.views) + ' views' : ''}</small></span><span class="p-status status-${Object.hasOwn(statusLabels, st) ? st : 'draft'}">${esc(statusLabels[st] || st)}</span></button>`;
}
function renderFocus() {
  const posts = scopedPosts(), today = todayStr();
  const todays = posts.filter(p => p.date === today && !isRejected(p)).sort((a, b) => String(a.time || '').localeCompare(String(b.time || '')));
  const next = posts.filter(p => isOpen(p) && p.date > today).sort((a, b) => (a.date + (a.time || '')).localeCompare(b.date + (b.time || ''))).slice(0, 4);
  const pending = posts.filter(attentionNeeded).length;
  const emptyToday = `<div class="mini-empty"><strong>Kosong hari ni.</strong><span>Masa yang sesuai untuk tulis draft baru.</span><button class="btn btn-primary btn-sm" data-new="threads">Cipta draft Threads</button></div>`;
  const emptyNext = `<div class="mini-empty"><strong>Belum ada post akan datang.</strong><span>Isi calendar minggu depan supaya rentak tak putus.</span><button class="btn btn-outline btn-sm" data-new="threads">Rancang post</button></div>`;
  ui('focusPanel').innerHTML = `<div class="focus-grid">
    <div class="focus-card"><div class="section-hdr"><div><span class="eyebrow">Hari ini</span><h2>Apa yang keluar hari ni</h2></div><span class="count-pill">${todays.length}</span></div><div class="mini-list">${todays.length ? todays.slice(0, 6).map(miniRow).join('') : emptyToday}</div>${todays.length > 6 ? `<button class="text-button" data-range="today">Lihat semua ${todays.length} post</button>` : ''}</div>
    <div class="focus-card"><div class="section-hdr"><div><span class="eyebrow">Seterusnya</span><h2>Dalam barisan</h2></div><button class="text-button" data-range="week">7 hari →</button></div><div class="mini-list">${next.length ? next.map(miniRow).join('') : emptyNext}</div>${pending ? `<button class="attention-bar" data-range="attention"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/></svg><span><strong>${pending} post perlu disemak</strong> (semua bulan). Tarikh dah lepas tapi belum posted, atau gagal publish.</span></button>` : ''}</div>
  </div>`;
  const box = ui('focusPanel');
  box.querySelectorAll('[data-post-id]').forEach(b => b.onclick = () => { const p = scopedPosts().find(x => x.id === b.dataset.postId); if (p) openModal(p.platform, p.id); });
  box.querySelectorAll('[data-new]').forEach(b => b.onclick = () => newPost(b.dataset.new));
  box.querySelectorAll('[data-range]').forEach(b => b.onclick = () => filterPlanner(b.dataset.range));
}

let perfKey = '';
function refreshOverviewPerf() {
  if (!ANALYTICS) return;
  const key = ANALYTICS.generated_at + '|' + state.posts.length + '|' + state.posts.reduce((t, p) => (p.updatedAt || '') > t ? p.updatedAt : t, '');
  if (key === perfKey) return;
  perfKey = key;
  PLATFORMS.forEach(p => { PERF[p] = buildPerfMap(p); });
}

renderDashboard = function() {
  ui('dashPeriod').textContent = new Date(state.dashMonth.year, state.dashMonth.month, 1).toLocaleDateString('ms-MY', {month: 'long', year: 'numeric'});
  refreshOverviewPerf();
  renderWorkspaceIntro(); renderPulse();
  const posts = scopedPosts().filter(inSelectedMonth), done = posts.filter(isDone).length;
  renderRhythm(posts);
  renderFocus();
  const stats = [
    {label: 'Jumlah content', num: posts.length, sub: 'Dalam bulan dipilih', icon: UI_ICONS.doc, status: 'all', tone: 'total'},
    {label: 'Draft', num: posts.filter(p => statusOf(p) === 'draft').length, sub: 'Idea yang belum siap', icon: UI_ICONS.edit, status: 'draft', tone: 'draft'},
    {label: 'Scheduled', num: posts.filter(p => statusOf(p) === 'scheduled').length, sub: 'Menunggu masa post', icon: UI_ICONS.clock, status: 'scheduled', tone: 'plan'},
    {label: 'Posted', num: done, sub: posts.length ? Math.round(done / posts.length * 100) + '% daripada bulan ni' : 'Belum ada content bulan ni', icon: UI_ICONS.check, status: 'posted', tone: 'done'}
  ];
  ui('dashStats').innerHTML = stats.map(s => `<button class="card card-stat tone-${s.tone}" data-stat="${s.status}" aria-label="${s.label}: ${s.num}. Tapis planner."><span class="stat-top"><span class="label">${s.label}</span><span class="stat-icon">${s.icon}</span></span><span class="num">${s.num}</span><span class="sub">${s.sub}</span></button>`).join('');
  ui('dashStats').querySelectorAll('[data-stat]').forEach(b => b.onclick = () => { resetPlannerFilters(false); ui('plannerStatus').value = b.dataset.stat; showPlanner(); });
  ui('hdrMonthPosts').textContent = posts.length; ui('hdrPosted').textContent = done;
  updateNavBadges();
  if (document.querySelector('.insights-section').open) { drawChart('chartPlatform', posts, 'platform'); drawChart('chartPillar', posts, 'pillar'); }
  renderDashTimeline();
};

function showPlanner() { switchPage('dashboard'); renderDashTimeline(); ui('contentLibrary').scrollIntoView({behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth',block:'start'}); }
function filterPlanner(range) { resetPlannerFilters(false);ui('plannerRange').value=range;showPlanner(); }
function resetPlannerFilters(render=true) {
  selectedPlannerDate='';ui('dashSearch').value='';ui('plannerPlatform').value='all';ui('plannerStatus').value='all';ui('plannerRange').value='month';ui('plannerSort').value='asc';plannerPage=1;
  if(render) renderDashTimeline();
}
function setPlannerView(view){plannerView=view;plannerPage=1;localStorage.setItem('jomContentPlannerView',view);renderDashTimeline();}
function getPlannerPosts() {
  const q=ui('dashSearch').value.trim().toLocaleLowerCase(),platform=ui('plannerPlatform').value,status=ui('plannerStatus').value,range=ui('plannerRange').value;
  let posts=scopedPosts().filter(p=>(platform==='all'||p.platform===platform)&&(status==='all'||statusOf(p)===status));
  if(selectedPlannerDate) posts=posts.filter(p=>p.date===selectedPlannerDate);
  else if(range==='month')posts=posts.filter(inSelectedMonth);
  else if(range==='week')posts=posts.filter(p=>p.date>=todayStr()&&p.date<=nextWeekEnd());
  else if(range==='today')posts=posts.filter(p=>p.date===todayStr());
  else if(range==='attention')posts=posts.filter(attentionNeeded);
  if(q)posts=posts.filter(p=>[p.title,p.caption,p.pillar,p.notes,PLATFORM_NAMES[p.platform]].some(v=>String(v||'').toLocaleLowerCase().includes(q)));
  const sort=ui('plannerSort').value;
  return posts.sort((a,b)=>sort==='title'?String(a.title||'').localeCompare(String(b.title||'')):((a.date||'9999')+(a.time||'')).localeCompare((b.date||'9999')+(b.time||''))*(sort==='desc'?-1:1));
}
function plannerCard(post,index,board=false) {
  const status=statusOf(post), label=statusLabels[status]||status, tone=toneOf(post);
  const m=isDone(post)?perfFor(post.platform,post.id):null;
  const actual=post.actualContent?`<span class="actual-chip" title="Content sebenar dah direkod${post.actualTitle&&post.actualTitle!==post.title?' (tajuk lain daripada cadangan)':''}">${UI_ICONS.check.replace(/width="18" height="18"/,'width="11" height="11"')}Dah post${post.actualTitle&&post.actualTitle!==post.title?' · tajuk lain':''}</span>`:'';
  const perf=m&&!m.viewsMissing?`<span class="row-perf"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>${compactNum(m.views)}</span>`:'';
  return `<button class="${board?'board-card':'planner-row'} tone-${tone}" data-post-id="${esc(post.id)}" style="--i:${index};--pc:${getPillarColor(post.pillar)}" aria-label="Edit ${esc(post.title||'Tanpa tajuk')}"><span class="post-platform-icon ${esc(post.platform)}" title="${esc(PLATFORM_NAMES[post.platform]||post.platform)}">${platformLogo(post.platform)||(post.platform==='threads'?'@':UI_ICONS.note)}</span><span class="planner-copy"><strong>${esc(post.actualTitle||post.title||'Tanpa tajuk')}</strong><small>${actual}<span class="pillar-mini" style="--pillar-color:${getPillarColor(post.pillar)}">${esc(post.pillar||'Tiada pillar')}</span>${post.approved?' · Approved':''}</small></span><span class="planner-date">${(board||ui('plannerSort').value==='title')&&post.date?esc(shortDate(post.date))+(post.time?' · ':''):''}${esc(post.time||(board?'':post.date?'Tiada masa':'Belum bertarikh'))}${board?'':perf}</span>${board?perf:`<span class="p-status status-${Object.hasOwn(statusLabels,status)?status:'draft'}"${tone==='late'?' title="Tarikh dah lepas, belum posted"':''}>${esc(label)}</span>`}</button>`;
}
renderDashTimeline = function() {
  if(!ui('plannerPlatform')) return;
  const key=[state.workspace,JSON.stringify(state.dashMonth),selectedPlannerDate,...['dashSearch','plannerPlatform','plannerStatus','plannerRange','plannerSort'].map(id=>ui(id).value)].join('|');
  if(key!==plannerFilterKey){plannerPage=1;plannerFilterKey=key;}
  const posts=getPlannerPosts(),container=ui('dashTimeline'),size=20,pages=Math.max(1,Math.ceil(posts.length/size));
  plannerPage=Math.min(plannerPage,pages);
  ui('dashTotalPosts').textContent=posts.length;
  const range=selectedPlannerDate?formatDate(selectedPlannerDate)+' '+selectedPlannerDate.slice(0,4):ui('plannerRange').selectedOptions[0].textContent+(ui('plannerRange').value==='month'?' · '+ui('dashPeriod').textContent:'');
  ui('filterSummary').textContent=posts.length+' content · '+range;
  ['list','board'].forEach(v=>ui('view-'+v).setAttribute('aria-pressed',String(v===plannerView)));
  if(!posts.length){container.className='';container.innerHTML='<div class="empty-planner"><div class="empty-planner-icon" aria-hidden="true"><svg width="25" height="25" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h5M8 16h3"/><path d="M16 15v5M13.5 17.5h5"/></svg></div><strong>Belum ada content di sini.</strong><p>Cuba ubah filter, atau mulakan dengan satu idea baru untuk calendar Jom Content.</p><div class="empty-planner-actions"><button class="btn btn-primary btn-sm" onclick="newPost()">+ Cipta post</button></div></div>';ui('plannerPagination').innerHTML='';return;}
  if(plannerView==='board'){
    container.className='planner-board';
    const statuses=[...new Set([...Object.keys(statusLabels),...posts.map(statusOf)])];
    container.innerHTML=statuses.map(status=>{const group=posts.filter(p=>statusOf(p)===status);return `<section class="board-column"><div class="board-heading">${esc(statusLabels[status]||status)}<span>${group.length}</span></div>${group.length?group.slice(0,plannerPage*size).map((p,i)=>plannerCard(p,i,true)).join(''):'<div class="board-empty">Tiada content</div>'}</section>`;}).join('');
    ui('plannerPagination').innerHTML=statuses.some(status=>posts.filter(p=>statusOf(p)===status).length>plannerPage*size)?'<button class="btn btn-outline btn-sm" id="loadBoard">Papar lebih banyak</button>':'';
    if(ui('loadBoard'))ui('loadBoard').onclick=()=>{plannerPage++;renderDashTimeline();};
  }else{
    container.className='planner-list';
    // Group the page by date so the list reads like a calendar.
    let lastDay=null;
    container.innerHTML=posts.slice((plannerPage-1)*size,plannerPage*size).map((p,i)=>{
      const day=p.date||'';let head='';
      if(ui('plannerSort').value!=='title'&&day!==lastDay){lastDay=day;const n=posts.filter(x=>(x.date||'')===day).length,dn=posts.filter(x=>(x.date||'')===day&&isDone(x)).length;
        head=`<div class="day-head${day===todayStr()?' is-today':''}" role="presentation"><span class="dh-date">${day?`<b>${parseLocalDate(day).getDate()}</b>${esc(parseLocalDate(day).toLocaleDateString('ms-MY',{weekday:'long',month:'short'}))}`:'<b>?</b>Belum bertarikh'}</span>${day===todayStr()?'<span class="dh-today">Hari ini</span>':''}<span class="dh-count">${dn}/${n} posted</span></div>`;}
      return head+plannerCard(p,i);}).join('');
    ui('plannerPagination').innerHTML=pages>1?`<button class="btn btn-sm btn-outline" id="plannerPrev" ${plannerPage===1?'disabled':''}>← Sebelum</button><span>${plannerPage} / ${pages}</span><button class="btn btn-sm btn-outline" id="plannerNext" ${plannerPage===pages?'disabled':''}>Seterusnya →</button>`:'';
    if(ui('plannerPrev'))ui('plannerPrev').onclick=()=>{plannerPage--;renderDashTimeline();};
    if(ui('plannerNext'))ui('plannerNext').onclick=()=>{plannerPage++;renderDashTimeline();};
  }
  container.querySelectorAll('[data-post-id]').forEach(b=>b.onclick=()=>{const p=scopedPosts().find(p=>p.id===b.dataset.postId);if(p)openModal(p.platform,p.id);});
};

function editorSnapshot() {return JSON.stringify({values:Object.fromEntries(editorFields.map(id=>[id,ui(id).value])),approved:ui('mApproved').checked,images:_modalImages,createId:editorCreateId,createAttempted:editorCreateAttempted});}
function initEditorSession(){
  editorReturnFocus=document.activeElement;
  editorCreateId=crypto.randomUUID();editorCreateAttempted=false;
  // Legacy imported posts may use published or an older pillar; never erase them on edit.
  const existing=scopedPosts().find(p=>p.id===ui('mPostId').value);
  if(existing){
    if(![...ui('mPillar').options].some(o=>o.value===existing.pillar)&&existing.pillar)ui('mPillar').add(new Option(existing.pillar,existing.pillar));
    ui('mPillar').value=existing.pillar||ui('mPillar').value;
    const status=statusOf(existing);if(![...ui('mStatus').options].some(o=>o.value===status))ui('mStatus').add(new Option(status,status));
    ui('mStatus').value=status;
  }
  editorBaseline=editorSnapshot();editorDraftKey='jomContentEditor:'+state.workspace+':'+(ui('mPostId').value||'new');
  updateCaptionCount();syncPostCaptionField();toggleRejectedField();setEditorBusy(false);
  let recovered;try{recovered=JSON.parse(sessionStorage.getItem(editorDraftKey));}catch{}
  ui('draftRecovery').hidden=!recovered;
  if(recovered){ui('draftRecovery').innerHTML='Ada draft belum disimpan dalam tab ini. <button class="text-button" id="restoreDraft">Pulihkan</button> <button class="text-button" id="discardDraft">Abaikan</button>';ui('restoreDraft').onclick=()=>{editorFields.forEach(id=>{if(id!=='mPostId')ui(id).value=recovered.values[id]||'';});ui('mApproved').checked=!!recovered.approved;_modalImages=recovered.images||[];editorCreateId=recovered.createId||editorCreateId;editorCreateAttempted=!!recovered.createAttempted;renderMediaPreview(_modalImages);ui('draftRecovery').hidden=true;updateCaptionCount();syncPostCaptionField();toggleRejectedField();};ui('discardDraft').onclick=()=>{clearEditorDraft();ui('draftRecovery').hidden=true;};}
}
function rememberEditorDraft(){if(editorDraftKey && editorSnapshot()!==editorBaseline)try{sessionStorage.setItem(editorDraftKey,editorSnapshot());}catch{}}
function clearEditorDraft(){try{sessionStorage.removeItem(editorDraftKey);}catch{}}
function restoreEditorFocus(){if(editorReturnFocus?.isConnected)editorReturnFocus.focus();}
function closeEditorSafely(){
  if(!ui('postModal').classList.contains('open'))return true;
  if(editorSaving)return false;
  if(editorSnapshot()!==editorBaseline){rememberEditorDraft();if(!confirm('Perubahan belum disimpan ke dashboard. Tutup editor? Draft kekal dalam tab ini untuk dipulihkan.'))return false;}
  ui('postModal').classList.remove('open');restoreEditorFocus();return true;
}
function setEditorBusy(busy){editorSaving=busy;ui('postModal').setAttribute('aria-busy',String(busy));ui('postModal').querySelectorAll('input,textarea,select,button').forEach(el=>el.disabled=busy);ui('savePostButton').textContent=busy?'Menyimpan…':'Simpan post';}
function updateCaptionCount(){const count=Array.from(ui('mCaption').value).length;ui('captionCount').textContent=count+' aksara';ui('actualCount').textContent=Array.from(ui('mActualContent').value).length+' aksara';ui('postCaptionCount').textContent=Array.from(ui('mPostCaption').value).length+' aksara';}
// Only TikTok plans need a separate post caption (their caption field holds the script).
function syncPostCaptionField(){ui('postCaptionGroup').hidden=ui('mPlatform').value!=='tiktok';}
const REJECT_TAGS=[['too_short','Terlalu pendek'],['generic','Generik / takda value'],['ai_tone','Bunyi macam AI'],['off_tone','Tak ikut tone aku'],['wrong_topic','Topik tak sesuai'],['inaccurate','Fakta tak tepat'],['repeated','Dah banyak cover'],['bad_timing','Timing tak sesuai']];
function renderRejectTags(){const box=ui('rejectTags');if(!box)return;const on=new Set(ui('mRejectedTags').value.split(',').filter(Boolean));
  const known=new Set(REJECT_TAGS.map(t=>t[0]));const extra=[...on].filter(k=>!known.has(k)).map(k=>[k,k.replace(/_/g,' ')]);
  box.innerHTML=[...REJECT_TAGS,...extra].map(([k,l])=>`<button type="button" class="reject-tag${on.has(k)?' on':''}" data-tag="${esc(k)}" aria-pressed="${on.has(k)}">${on.has(k)?UI_ICONS.check.replace(/width="18" height="18"/,'width="13" height="13"'):''}${esc(l)}</button>`).join('');
  if(!box.dataset.wired){box.dataset.wired='1';box.addEventListener('click',e=>{const b=e.target.closest('.reject-tag');if(!b)return;const set=new Set(ui('mRejectedTags').value.split(',').filter(Boolean));const k=b.dataset.tag;set.has(k)?set.delete(k):set.add(k);ui('mRejectedTags').value=[...set].join(',');renderRejectTags();rememberEditorDraft();});}}
function toggleRejectedField(){const group=ui('rejectedGroup');if(!group)return;renderRejectTags();const on=ui('mStatus').value==='rejected';group.hidden=!on;if(on&&!ui('mRejectedReason').value&&document.activeElement===ui('mStatus'))setTimeout(()=>ui('mRejectedReason').focus(),0);}
function copySuggestedToActual(){const box=ui('mActualContent');if(box.value.trim()&&!confirm('Gantikan content sebenar dgn cadangan?'))return;box.value=ui('mCaption').value;if(!ui('mActualTitle').value.trim())ui('mActualTitle').value=ui('mTitle').value;updateCaptionCount();rememberEditorDraft();showToast('Cadangan disalin. Edit ikut apa yang kau post.','info');}
function changeEditorPlatform(){const value=ui('mPillar').value;ui('mPillar').replaceChildren(...workspacePillars(ui('mPlatform').value).map(p=>new Option(p,p)));if([...ui('mPillar').options].some(o=>o.value===value))ui('mPillar').value=value;syncPostCaptionField();rememberEditorDraft();}
async function copyCaption(){try{await navigator.clipboard.writeText(ui('mCaption').value);showToast('Caption disalin.','success');}catch{ui('mCaption').select();showToast('Pilih Copy untuk salin caption.','info');}}

duplicatePost=function(){
  if(editorSaving)return;
  ui('mPostId').value='';ui('mTitle').value+=' (Salinan)';ui('mStatus').value='draft';ui('mApproved').checked=false;
  ui('modalTitle').textContent='Duplikat post';ui('mDeleteBtn').style.display='none';ui('mDupeBtn').style.display='none';
  editorCreateId=crypto.randomUUID();editorCreateAttempted=false;editorDraftKey='jomContentEditor:'+state.workspace+':new';rememberEditorDraft();
  showToast('Salinan sedia untuk diedit. Tekan Simpan post bila siap.');
};

deletePost=async function(){
  if(editorSaving)return;
  const id=ui('mPostId').value;if(!id||!confirm('Padam post ini daripada dashboard?'))return;
  setEditorBusy(true);
  const result=await apiFetch('DELETE',null,id);
  setEditorBusy(false);
  if(!result.success){showToast('Belum dapat sahkan pemadaman. Refresh untuk semak status.','error');return;}
  state.posts=state.posts.filter(p=>p.id!==id);clearEditorDraft();editorBaseline=editorSnapshot();saveState();renderAll();closeModal();showToast('Post dipadam.','success');
};

function openCommand(){if(document.body.classList.contains('auth-locked'))return;ui('commandDialog').showModal();ui('commandInput').value='';renderCommand();ui('commandInput').focus();}
function closeCommand(){ui('commandDialog').close();}
function renderCommand(){
  const q=ui('commandInput').value.trim().toLocaleLowerCase();
  const posts=scopedPosts().filter(p=>!q||[p.title,p.caption,p.pillar].some(v=>String(v||'').toLocaleLowerCase().includes(q))).slice(0,15);
  ui('commandResults').innerHTML=(!q?'<button class="command-result" data-new="threads"><span class="focus-arrow">+</span><span><strong>Cipta post Threads</strong><small>Mulakan draft baru</small></span></button><button class="command-result" data-new="tiktok"><span class="focus-arrow">+</span><span><strong>Cipta post TikTok</strong><small>Rancang skrip video</small></span></button>':'')+posts.map(p=>`<button class="command-result" data-open="${esc(p.id)}"><span class="post-platform-icon">${p.platform==='threads'?'@':UI_ICONS.note}</span><span><strong>${esc(p.title)}</strong><small>${esc(PLATFORM_NAMES[p.platform]||p.platform)} · ${esc(p.date||'Belum bertarikh')} · ${esc(statusLabels[statusOf(p)]||statusOf(p))}</small></span></button>`).join('')+(q&&!posts.length?'<div class="empty-planner"><strong>Tiada padanan.</strong><p>Cuba kata kunci lain.</p></div>':'');
  ui('commandResults').querySelectorAll('[data-open]').forEach(b=>b.onclick=()=>{const p=scopedPosts().find(p=>p.id===b.dataset.open);closeCommand();if(p)openModal(p.platform,p.id);});
  ui('commandResults').querySelectorAll('[data-new]').forEach(b=>b.onclick=()=>{closeCommand();newPost(b.dataset.new);});
}
function initWorkspaceKeyboard(){
  document.addEventListener('keydown',e=>{
    if(document.body.classList.contains('auth-locked'))return;
    const editorOpen=ui('postModal').classList.contains('open'),previewOpen=ui('previewOverlay').classList.contains('open');
    if(e.key==='Escape'){if(ui('commandDialog').open)return;if(previewOpen){closePostPreview();return;}if(editorOpen){closeModal();return;}ui('sidebar').classList.remove('open');ui('sidebarOverlay').classList.remove('open');return;}
    if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='k'&&!editorOpen&&!previewOpen){e.preventDefault();openCommand();return;}
    if(ui('commandDialog').open){const buttons=[...ui('commandResults').querySelectorAll('button')];let i=buttons.indexOf(document.activeElement);if(e.key==='ArrowDown'){e.preventDefault();buttons[(i+1)%buttons.length]?.focus();}if(e.key==='ArrowUp'){e.preventDefault();if(i<=0)ui('commandInput').focus();else buttons[i-1]?.focus();}if(e.key==='Enter'&&document.activeElement===ui('commandInput')){e.preventDefault();buttons[0]?.click();}return;}
    if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='s'&&editorOpen){e.preventDefault();savePost();return;}
    if(e.key==='Tab'&&(editorOpen||previewOpen)){const modal=previewOpen?ui('previewOverlay'):ui('postModal');const fields=[...modal.querySelectorAll('button,input,textarea,select,a[href]')].filter(el=>!el.disabled&&el.offsetParent!==null);const first=fields[0],last=fields.at(-1);if(e.shiftKey&&document.activeElement===first){e.preventDefault();last?.focus();}else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first?.focus();}return;}
    const field=document.activeElement.matches('input,textarea,select,[contenteditable=true]');
    if(!field&&!editorOpen&&!previewOpen&&e.key.toLowerCase()==='n'&&!e.metaKey&&!e.ctrlKey&&!e.altKey){e.preventDefault();newPost(PLATFORMS.includes(state.currentTab)?state.currentTab:'threads');}
    if(!field&&!editorOpen&&!previewOpen&&e.key==='/'){e.preventDefault();openCommand();}
  });
}

document.addEventListener('DOMContentLoaded',()=>{
  const sidebarFooter=document.createElement('div');sidebarFooter.className='sidebar-footer';sidebarFooter.innerHTML='<span class="avatar">JD</span><div><strong>Jom Digital</strong><small>Content workspace</small></div><button class="text-button" onclick="logoutDashboard()" aria-label="Log keluar">↗</button>';ui('sidebar').append(sidebarFooter);
  const controls=document.createElement('div');controls.className='top-bar-right workspace-actions';controls.innerHTML='<button class="sync-control" id="syncControl" data-state="loading" onclick="apiFetchAll()" aria-label="Refresh data"><span class="sync-dot"></span><span class="sync-label">Menyegerak…</span></button><button class="global-create" onclick="newPost()">+ Cipta post</button>';
  document.querySelector('.top-bar-inner').append(controls);
  const dialog=document.createElement('dialog');dialog.id='commandDialog';dialog.className='command-dialog';dialog.setAttribute('aria-label','Cari content dan tindakan');dialog.innerHTML='<div class="command-search"><input id="commandInput" aria-label="Cari semua content" placeholder="Cari semua content atau cipta draft…" autocomplete="off"><button onclick="closeCommand()">Esc</button></div><div id="commandResults" class="command-results"></div><div class="command-footer">↑ ↓ navigasi · Enter buka · Semua tarikh, workspace semasa</div>';document.body.append(dialog);ui('commandInput').oninput=renderCommand;
  dialog.addEventListener('click',e=>{if(e.target===dialog){const r=dialog.getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)closeCommand();}});
  ui('postModal').addEventListener('input',()=>{updateCaptionCount();rememberEditorDraft();});
  ui('postModal').addEventListener('change',rememberEditorDraft);
  document.querySelectorAll('.form-group').forEach(group=>{const label=group.querySelector('label'),field=group.querySelector('input:not([type=hidden]),textarea,select');if(label&&field&&!label.htmlFor)label.htmlFor=field.id;});
  ui('plannerRange').addEventListener('change',()=>{selectedPlannerDate='';renderDashTimeline();});
  document.querySelector('.insights-section').addEventListener('toggle',()=>{if(document.querySelector('.insights-section').open){const posts=scopedPosts().filter(inSelectedMonth);drawChart('chartPlatform',posts,'platform');drawChart('chartPillar',posts,'pillar');}});
  window.addEventListener('beforeunload',e=>{if(editorSaving||(ui('postModal').classList.contains('open')&&editorSnapshot()!==editorBaseline)){rememberEditorDraft();e.preventDefault();e.returnValue='';}});
  // Prototype preview is only activated by the local preview server.
  if(window.JOM_PREVIEW){const banner=document.createElement('div');banner.className='preview-banner';banner.textContent='PREVIEW · Data contoh. Perubahan dalam preview ini tidak dihantar ke dashboard live.';document.querySelector('.app-body').prepend(banner);}
});
