/* SoundCast — 무대용 사운드 큐 플레이어 */

// ── 상태 ─────────────────────────────────────────────
let cues = []; // {id, path, name, groupId|null, inPoint, outPoint|null, fadeIn, fadeOut, volume, duration|null, missing, rt:{status,position}}
let groups = []; // {id, name} — 그룹 큐는 그룹 안에서 순서대로 무한 반복 (BGM용)
let selectedId = null; // 주 선택 (재생 대상)
let selectedIds = new Set(); // 다중 선택 (⌘클릭/⇧클릭, 그룹 묶기용)
let masterVolume = 1.0;
let nextId = 1;
let nextGroupId = 1;

const GROUP_COLORS = ['#7c5cff', '#00b8a9', '#ff8a3d', '#e84f8a', '#4da3ff', '#b3c94a'];
function groupColor(gid) {
  const i = groups.findIndex(g => g.id === gid);
  return GROUP_COLORS[(i < 0 ? 0 : i) % GROUP_COLORS.length];
}

const peakCache = new Map(); // path -> {duration, peaks: Float32Array(min,max pairs), buckets} | 'error'
const decoding = new Set();

const DEFAULT_FADE_IN = 0.3;
const DEFAULT_FADE_OUT = 0.5;
const CROSSFADE = 0.5; // 다른 큐 시작 시 기존 큐 페이드아웃 시간
const MIN_GAIN = 0.0001;

// ── 오디오 엔진 ───────────────────────────────────────
const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
const masterGain = audioCtx.createGain();
masterGain.connect(audioCtx.destination);

// 현재 활성 재생 인스턴스 (한 번에 하나, 전환 시 크로스페이드)
let inst = null; // {cue, audio, fadeGain, volGain, state:'in'|'steady'|'out'|'autoout', raf, stopTimer, startedAt, startFrom}
let playToken = 0; // 재생 요청 세대 — 최신 요청만 인스턴스가 될 수 있음 (동시 재생 사고 방지)
const allInstances = new Set(); // 살아있는 모든 오디오 인스턴스 (안전망: 어떤 경로로든 새는 소리 없게)

function fadeTo(gainNode, target, duration) {
  const now = audioCtx.currentTime;
  const g = gainNode.gain;
  g.cancelScheduledValues(now);
  const cur = Math.max(MIN_GAIN, g.value);
  g.setValueAtTime(cur, now);
  const tgt = Math.max(MIN_GAIN, target);
  if (duration <= 0.02) {
    g.setValueAtTime(tgt, now);
  } else {
    // 지수 램프 = 청감상 자연스러운 페이드
    g.exponentialRampToValueAtTime(tgt, now + duration);
  }
}

function cueEnd(cue) {
  return cue.outPoint != null ? cue.outPoint : (cue.duration || Infinity);
}

async function playCue(cue, fromTime) {
  if (audioCtx.state === 'suspended') audioCtx.resume();
  if (cue.missing) return;

  // 더블클릭 시 click+dblclick이 연달아 발동해도 같은 재생 요청은 한 번만 (400ms 디바운스)
  if (inst && inst.cue.id === cue.id && inst.state !== 'out'
      && performance.now() - inst.startedAt < 400
      && Math.abs(inst.startFrom - fromTime) < 0.05) {
    return;
  }

  // 이 요청의 토큰 — 준비 대기 중에 더 새로운 재생 요청이 오면 이 요청은 폐기됨
  const token = ++playToken;

  const audio = new Audio(window.api.fileURL(cue.path));
  audio.preload = 'auto';

  await new Promise((resolve, reject) => {
    audio.addEventListener('loadedmetadata', resolve, { once: true });
    audio.addEventListener('error', reject, { once: true });
  }).catch(() => {
    cue.missing = true;
    renderList();
    return null;
  });
  if (cue.missing) return;

  // 대기 중에 다른 재생이 시작됐으면 이 요청은 소리 내지 않고 폐기
  if (token !== playToken) {
    try { audio.src = ''; } catch {}
    return;
  }

  // 기존 인스턴스는 크로스페이드로 정리 (토큰 확정 후 — 여기부터 동기 구간이라 경합 없음)
  if (inst) retireInst(inst, CROSSFADE);
  inst = null;

  if (cue.duration == null && isFinite(audio.duration)) cue.duration = audio.duration;

  const start = Math.min(Math.max(fromTime, 0), cueEnd(cue) - 0.05);
  audio.currentTime = Math.max(0, start);

  const srcNode = audioCtx.createMediaElementSource(audio);
  const fadeGain = audioCtx.createGain();
  const volGain = audioCtx.createGain();
  fadeGain.gain.value = MIN_GAIN;
  volGain.gain.value = cue.volume;
  srcNode.connect(fadeGain).connect(volGain).connect(masterGain);

  const me = {
    cue, audio, fadeGain, volGain, state: 'in', raf: 0, stopTimer: 0,
    startedAt: performance.now(), startFrom: fromTime,
  };
  inst = me;
  allInstances.add(me);

  audio.addEventListener('ended', () => {
    if (inst !== me) return;
    if (cue.loop && !cue.groupId) {
      audio.currentTime = cue.inPoint;
      audio.play().catch(() => {});
    } else {
      finishInst();
    }
  });

  await audio.play().catch(() => {});
  fadeTo(fadeGain, 1, cue.fadeIn);
  setTimeout(() => { if (inst === me && me.state === 'in') me.state = 'steady'; }, cue.fadeIn * 1000);

  cue.rt.status = 'playing';
  cue.rt.position = start;
  renderList();
  updateGoButton();
  tick();
}

// 인스턴스를 페이드아웃 후 폐기 (전환/정지용, inst 소유권 없음)
function retireInst(oldInst, fadeTime) {
  cancelAnimationFrame(oldInst.raf);
  clearTimeout(oldInst.stopTimer);
  const cue = oldInst.cue;
  if (cue.rt.status === 'playing') {
    cue.rt.position = oldInst.audio.currentTime;
    cue.rt.status = 'paused';
  }
  fadeTo(oldInst.fadeGain, MIN_GAIN, fadeTime);
  setTimeout(() => {
    try { oldInst.audio.pause(); oldInst.audio.src = ''; } catch {}
    allInstances.delete(oldInst);
  }, fadeTime * 1000 + 60);
}

function pauseInst() {
  if (!inst) return;
  const me = inst;
  const cue = me.cue;
  me.state = 'out';
  fadeTo(me.fadeGain, MIN_GAIN, cue.fadeOut);
  me.stopTimer = setTimeout(() => {
    if (inst !== me || me.state !== 'out') return;
    cue.rt.position = me.audio.currentTime;
    cue.rt.status = 'paused';
    destroyInst();
    renderList();
    updateGoButton();
    drawWave();
  }, cue.fadeOut * 1000 + 40);
}

function resumeFromFadeOut() {
  // 페이드아웃 도중 Enter → 다시 페이드인으로 복귀
  if (!inst || inst.state !== 'out') return;
  clearTimeout(inst.stopTimer);
  inst.state = 'in';
  fadeTo(inst.fadeGain, 1, inst.cue.fadeIn);
  inst.cue.rt.status = 'playing';
  renderList();
  updateGoButton();
}

function finishInst() {
  if (!inst) return;
  const cue = inst.cue;
  destroyInst();
  cue.rt.status = 'idle';
  cue.rt.position = cue.inPoint;

  // 그룹 큐: 그룹 안에서 다음 곡으로 진행, 마지막이면 첫 곡으로 (그룹 반복)
  if (cue.groupId) {
    const members = cues.filter(c => c.groupId === cue.groupId && !c.missing);
    if (members.length) {
      const i = members.findIndex(c => c.id === cue.id);
      const next = members[(i + 1) % members.length];
      const followSelection = cue.id === selectedId;
      playCue(next, next.inPoint);
      if (followSelection) selectCue(next.id);
      return;
    }
  }

  renderList();
  updateGoButton();
  updateTimeUI(cue.inPoint, cue);
  drawWave();
}

function destroyInst() {
  if (!inst) return;
  cancelAnimationFrame(inst.raf);
  clearTimeout(inst.stopTimer);
  try { inst.audio.pause(); inst.audio.src = ''; } catch {}
  allInstances.delete(inst);
  inst = null;
}

function stopAll(fadeTime = 1.0) {
  playToken++; // 준비 중인 재생 요청도 전부 무효화
  // 추적 중인 모든 인스턴스를 페이드아웃 — 어떤 경로로 생긴 소리든 남김없이 정리
  for (const i of [...allInstances]) {
    cancelAnimationFrame(i.raf);
    clearTimeout(i.stopTimer);
    fadeTo(i.fadeGain, MIN_GAIN, fadeTime);
    setTimeout(() => {
      try { i.audio.pause(); i.audio.src = ''; } catch {}
      allInstances.delete(i);
    }, fadeTime * 1000 + 60);
    i.cue.rt.status = 'idle';
    i.cue.rt.position = i.cue.inPoint;
  }
  inst = null;
  renderList();
  updateGoButton();
  drawWave();
}

// ── 재생 루프 (자동 페이드아웃 + UI 갱신) ─────────────
function tick() {
  if (!inst) return;
  const me = inst;
  const cue = me.cue;
  const t = me.audio.currentTime;
  const end = cueEnd(cue);

  if (isFinite(end)) {
    if (cue.loop && !cue.groupId) {
      // 개별 반복 큐: 페이드 없이 IN점으로 되감기 (그룹 큐는 그룹 반복이 우선)
      if (t >= end - 0.05) {
        me.audio.currentTime = cue.inPoint;
      }
    } else {
      const fo = Math.min(cue.fadeOut, Math.max(0.05, end - cue.inPoint - 0.05));
      if (me.state === 'steady' || me.state === 'in') {
        if (t >= end - fo) {
          me.state = 'autoout';
          fadeTo(me.fadeGain, MIN_GAIN, Math.max(0.05, end - t));
        }
      }
      if (t >= end - 0.03) {
        finishInst();
        return;
      }
    }
  }

  if (cue.id === selectedId) {
    updateTimeUI(t, cue);
    drawWave(t);
  }
  me.raf = requestAnimationFrame(tick);
}

// ── 처음부터 재생 ─────────────────────────────────────
function restartSelected() {
  const cue = getCue(selectedId);
  if (!cue || cue.missing) return;
  playCue(cue, cue.inPoint);
}

// ── Enter 토글 ────────────────────────────────────────
function toggleSelected() {
  const cue = getCue(selectedId);
  if (!cue || cue.missing) return;

  if (inst && inst.cue.id === cue.id) {
    if (inst.state === 'out') resumeFromFadeOut();
    else pauseInst();
  } else {
    const from = cue.rt.status === 'paused' ? cue.rt.position : cue.inPoint;
    playCue(cue, from);
  }
}

// ── 큐 관리 ───────────────────────────────────────────
function getCue(id) { return cues.find(c => c.id === id); }

function makeCue(path, opts = {}) {
  return {
    id: nextId++,
    path,
    name: opts.name || window.api.basename(path),
    memo: opts.memo ?? '',
    loop: opts.loop ?? false,
    groupId: opts.groupId ?? null,
    inPoint: opts.inPoint ?? 0,
    outPoint: opts.outPoint ?? null,
    fadeIn: opts.fadeIn ?? DEFAULT_FADE_IN,
    fadeOut: opts.fadeOut ?? DEFAULT_FADE_OUT,
    volume: opts.volume ?? 1.0,
    duration: opts.duration ?? null,
    missing: false,
    rt: { status: 'idle', position: opts.inPoint ?? 0 },
  };
}

async function addFiles(paths) {
  const audioExt = /\.(mp3|wav|m4a|aac|ogg|flac|aiff?|aif)$/i;
  let firstNew = null;
  for (const p of paths) {
    if (!audioExt.test(p)) continue;
    const cue = makeCue(p);
    cues.push(cue);
    if (!firstNew) firstNew = cue.id;
    ensurePeaks(p);
  }
  if (firstNew && selectedId == null) selectCue(firstNew);
  renderList();
  save();
}

function duplicateSelected() {
  const cue = getCue(selectedId);
  if (!cue) return;
  const copy = makeCue(cue.path, {
    name: cue.name, memo: cue.memo, loop: cue.loop, groupId: cue.groupId,
    inPoint: cue.inPoint, outPoint: cue.outPoint,
    fadeIn: cue.fadeIn, fadeOut: cue.fadeOut,
    volume: cue.volume, duration: cue.duration,
  });
  const idx = cues.findIndex(c => c.id === cue.id);
  cues.splice(idx + 1, 0, copy);
  selectCue(copy.id);
  renderList();
  save();
}

function deleteSelected() {
  if (!selectedIds.size && selectedId != null) selectedIds.add(selectedId);
  if (!selectedIds.size) return;
  const delSet = new Set(selectedIds);
  const firstIdx = cues.findIndex(c => delSet.has(c.id));
  if (firstIdx < 0) return;
  if (inst && delSet.has(inst.cue.id)) { retireInst(inst, 0.3); inst = null; }
  cues = cues.filter(c => !delSet.has(c.id));
  cleanupEmptyGroups();
  const next = cues[Math.min(firstIdx, cues.length - 1)];
  selectedId = null;
  selectedIds.clear();
  if (next) selectCue(next.id); else { renderList(); updateInspector(); drawWave(); }
  renderList();
  save();
}

// ── 그룹 (BGM 반복 재생) ──────────────────────────────
function groupSelected() {
  const sel = cues.filter(c => selectedIds.has(c.id));
  if (!sel.length) return;
  const g = { id: nextGroupId++, name: `BGM 그룹 ${nextGroupId - 1}` };
  groups.push(g);
  const firstIdx = cues.findIndex(c => selectedIds.has(c.id));
  sel.forEach(c => { c.groupId = g.id; });
  // 선택된 큐들을 첫 큐 위치에 연속 배치
  const rest = cues.filter(c => !selectedIds.has(c.id));
  rest.splice(firstIdx, 0, ...sel);
  cues = rest;
  cleanupEmptyGroups();
  renderList();
  updateInspector();
  save();
}

function ungroupSelected() {
  const ids = new Set([...selectedIds, selectedId].filter(v => v != null));
  const gids = new Set(cues.filter(c => ids.has(c.id)).map(c => c.groupId).filter(Boolean));
  if (!gids.size) return;
  cues.forEach(c => { if (gids.has(c.groupId)) c.groupId = null; });
  cleanupEmptyGroups();
  renderList();
  updateInspector();
  save();
}

function cleanupEmptyGroups() {
  groups = groups.filter(g => cues.some(c => c.groupId === g.id));
}

function moveSelection(delta) {
  if (!cues.length) return;
  const idx = cues.findIndex(c => c.id === selectedId);
  const nidx = idx < 0 ? 0 : Math.min(Math.max(idx + delta, 0), cues.length - 1);
  selectCue(cues[nidx].id);
}

function selectCue(id) {
  selectedId = id;
  selectedIds = new Set([id]);
  renderList();
  updateInspector();
  drawWave();
  const cue = getCue(id);
  if (cue) {
    const t = (inst && inst.cue.id === id) ? inst.audio.currentTime : cue.rt.position;
    updateTimeUI(t, cue);
  }
  const row = document.querySelector(`.row[data-id="${id}"]`);
  if (row) row.scrollIntoView({ block: 'nearest' });
  updateGoButton();
}

// ── 파형 (피크) 계산 ──────────────────────────────────
async function ensurePeaks(path) {
  if (peakCache.has(path) || decoding.has(path)) return;
  decoding.add(path);
  try {
    const buf = await window.api.readFile(path);
    const audioBuf = await audioCtx.decodeAudioData(buf);
    const buckets = 1600;
    const ch = audioBuf.getChannelData(0);
    const ch2 = audioBuf.numberOfChannels > 1 ? audioBuf.getChannelData(1) : null;
    const per = Math.max(1, Math.floor(ch.length / buckets));
    const peaks = new Float32Array(buckets * 2);
    for (let i = 0; i < buckets; i++) {
      let mn = 1, mx = -1;
      const s = i * per, e = Math.min(s + per, ch.length);
      for (let j = s; j < e; j += 4) { // 4샘플 간격 샘플링으로 속도 확보
        let v = ch[j];
        if (ch2) v = (v + ch2[j]) * 0.5;
        if (v < mn) mn = v;
        if (v > mx) mx = v;
      }
      peaks[i * 2] = mn;
      peaks[i * 2 + 1] = mx;
    }
    peakCache.set(path, { duration: audioBuf.duration, peaks, buckets });
    // 같은 파일을 쓰는 모든 큐에 길이 반영
    for (const c of cues) {
      if (c.path === path && c.duration == null) c.duration = audioBuf.duration;
    }
    renderList();
    const sel = getCue(selectedId);
    if (sel && sel.path === path) { updateInspector(); drawWave(); }
  } catch {
    peakCache.set(path, 'error');
  } finally {
    decoding.delete(path);
  }
}

// ── 리스트 렌더링 ─────────────────────────────────────
const listEl = document.getElementById('playlist');
const emptyHint = document.getElementById('emptyHint');
let dragSrcId = null;

function renderList() {
  emptyHint.classList.toggle('hidden', cues.length > 0);
  listEl.innerHTML = '';
  cues.forEach((cue, i) => {
    // 그룹의 첫 큐(연속 구간 기준) 앞에 그룹 헤더 표시
    if (cue.groupId && (i === 0 || cues[i - 1].groupId !== cue.groupId)) {
      listEl.appendChild(makeGroupHeader(cue.groupId));
    }

    const row = document.createElement('div');
    row.className = 'row' + (selectedIds.has(cue.id) ? ' selected' : '') + (cue.missing ? ' missing' : '') + (cue.groupId ? ' in-group' : '');
    if (cue.groupId) row.style.borderLeftColor = groupColor(cue.groupId);
    row.dataset.id = cue.id;
    row.draggable = true;

    const trimmed = cue.inPoint > 0.01 || cue.outPoint != null;
    const segLen = cue.duration != null ? cueEnd(cue) - cue.inPoint : null;
    const statusCls = cue.missing ? 'missing' : cue.rt.status === 'playing' ? 'playing' : cue.rt.status === 'paused' ? 'paused' : '';

    row.innerHTML = `
      <span class="c-num mono">${i + 1}</span>
      <span class="c-status"><span class="status-dot ${statusCls}"></span></span>
      <span class="c-name" title="${escapeHtml(cue.path)}"><span class="nm">${escapeHtml(cue.name)}</span>${cue.memo ? `<span class="memo">${escapeHtml(cue.memo)}</span>` : ''}</span>
      <span class="c-range mono ${trimmed ? 'trimmed' : ''}">${trimmed ? `${fmtTime(cue.inPoint)} – ${cue.outPoint != null ? fmtTime(cue.outPoint) : '끝'}` : '전체'}</span>
      <span class="c-dur mono">${segLen != null ? fmtTime(segLen) : '…'}</span>
      <span class="c-fade mono">${cue.loop ? '🔁 ' : ''}↗${cue.fadeIn.toFixed(1)}s ↘${cue.fadeOut.toFixed(1)}s</span>
    `;

    row.addEventListener('click', (e) => {
      // ⌘클릭: 다중 선택 토글
      if (e.metaKey || e.ctrlKey) {
        if (selectedIds.has(cue.id)) {
          selectedIds.delete(cue.id);
          if (selectedId === cue.id) selectedId = [...selectedIds][0] ?? null;
        } else {
          selectedIds.add(cue.id);
          selectedId = cue.id;
        }
        renderList(); updateInspector(); drawWave(); updateGoButton();
        return;
      }
      // ⇧클릭: 범위 선택
      if (e.shiftKey && selectedId != null) {
        const a = cues.findIndex(c => c.id === selectedId);
        const b = cues.findIndex(c => c.id === cue.id);
        selectedIds = new Set(cues.slice(Math.min(a, b), Math.max(a, b) + 1).map(c => c.id));
        renderList();
        return;
      }
      if (cue.id === selectedId && selectedIds.size <= 1) {
        // 이미 선택된 큐를 다시 클릭 → 처음(IN점)부터 재생.
        // 단, 지금 재생 중일 때는 무시 (행사 중 실수 클릭으로 처음부터 다시 나가는 사고 방지 — 일시정지는 Enter로)
        if (inst && inst.cue.id === cue.id && inst.state !== 'out') return;
        playCue(cue, cue.inPoint);
      } else {
        selectCue(cue.id);
      }
    });

    // 더블클릭 → 무조건 처음(IN점)부터 재생 (재생 중이어도 의도적 조작이므로 허용)
    row.addEventListener('dblclick', () => {
      if (cue.id !== selectedId) selectCue(cue.id);
      playCue(cue, cue.inPoint);
    });

    // 드래그 정렬
    row.addEventListener('dragstart', (e) => {
      dragSrcId = cue.id;
      e.dataTransfer.effectAllowed = 'move';
    });
    row.addEventListener('dragover', (e) => {
      if (dragSrcId == null) return;
      e.preventDefault();
      row.classList.add('drag-over');
    });
    row.addEventListener('dragleave', () => row.classList.remove('drag-over'));
    row.addEventListener('drop', (e) => {
      e.preventDefault();
      row.classList.remove('drag-over');
      if (dragSrcId == null || dragSrcId === cue.id) return;
      const from = cues.findIndex(c => c.id === dragSrcId);
      let to = cues.findIndex(c => c.id === cue.id);
      const [moved] = cues.splice(from, 1);
      if (from < to) to--;
      cues.splice(to, 0, moved);
      recomputeGroupAfterMove(moved);
      cleanupEmptyGroups();
      dragSrcId = null;
      renderList();
      updateInspector();
      save();
    });
    row.addEventListener('dragend', () => { dragSrcId = null; });

    listEl.appendChild(row);
  });
}

function makeGroupHeader(gid) {
  const g = groups.find(x => x.id === gid);
  const color = groupColor(gid);
  const count = cues.filter(c => c.groupId === gid).length;
  const h = document.createElement('div');
  h.className = 'group-header';
  h.style.borderLeftColor = color;
  const nameInput = document.createElement('input');
  nameInput.className = 'gname';
  nameInput.value = g ? g.name : '그룹';
  nameInput.style.color = color;
  nameInput.title = '그룹 이름 (클릭해서 수정)';
  nameInput.addEventListener('change', () => {
    if (g) { g.name = nameInput.value.trim() || g.name; save(); }
  });
  nameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === 'Escape') { nameInput.blur(); e.stopPropagation(); }
  });
  const badge = document.createElement('span');
  badge.className = 'gbadge';
  badge.textContent = `🔁 그룹 반복 · ${count}곡`;
  h.appendChild(nameInput);
  h.appendChild(badge);
  return h;
}

// 드래그 이동 후 그룹 소속 재계산: 다른 그룹 한가운데 놓이면 합류,
// 자기 그룹 가장자리면 유지, 그룹 밖이면 탈퇴
function recomputeGroupAfterMove(moved) {
  const idx = cues.indexOf(moved);
  const prevG = cues[idx - 1]?.groupId ?? null;
  const nextG = cues[idx + 1]?.groupId ?? null;
  if (prevG && prevG === nextG) moved.groupId = prevG;
  else if (moved.groupId && (prevG === moved.groupId || nextG === moved.groupId)) { /* 유지 */ }
  else moved.groupId = null;
}

function escapeHtml(s) {
  return s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

// ── 시간 표시 ─────────────────────────────────────────
const timeCurEl = document.getElementById('timeCur');
const timeRemainEl = document.getElementById('timeRemain');

function fmtTime(sec) {
  if (sec == null || !isFinite(sec)) return '-:--';
  sec = Math.max(0, sec);
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${m}:${s < 10 ? '0' : ''}${s.toFixed(1)}`;
}

function parseTime(str) {
  str = (str || '').trim();
  if (!str) return null;
  if (str.includes(':')) {
    const [m, s] = str.split(':');
    const v = parseInt(m, 10) * 60 + parseFloat(s);
    return isFinite(v) ? v : null;
  }
  const v = parseFloat(str);
  return isFinite(v) ? v : null;
}

function updateTimeUI(t, cue) {
  timeCurEl.textContent = fmtTime(t);
  const end = cue ? cueEnd(cue) : null;
  const remain = end != null && isFinite(end) ? end - t : null;
  timeRemainEl.textContent = fmtTime(remain);
  timeRemainEl.classList.toggle('warning', remain != null && remain < 10 && inst && inst.cue.id === cue?.id);
}

function updateGoButton() {
  const btn = document.getElementById('btnGo');
  const playing = inst && inst.cue.id === selectedId && inst.state !== 'out';
  btn.classList.toggle('playing', !!playing);
  btn.textContent = playing ? '⏸ PAUSE' : 'GO ▶';
}

// ── 파형 그리기 & 타임라인 조작 ───────────────────────
const canvas = document.getElementById('wave');
const cctx = canvas.getContext('2d');

function drawWave(liveT) {
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth, H = canvas.clientHeight;
  if (W === 0 || H === 0) return;
  if (canvas.width !== W * dpr || canvas.height !== H * dpr) {
    canvas.width = W * dpr;
    canvas.height = H * dpr;
  }
  cctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  cctx.clearRect(0, 0, W, H);

  const cue = getCue(selectedId);
  if (!cue) return;
  const pk = peakCache.get(cue.path);
  const dur = cue.duration || (pk && pk !== 'error' ? pk.duration : null);
  if (!dur) {
    cctx.fillStyle = '#555a63';
    cctx.font = '12px sans-serif';
    cctx.fillText(pk === 'error' ? '파형을 불러올 수 없습니다' : '파형 분석 중…', 10, H / 2);
    return;
  }

  const mid = H / 2;
  const xOf = (t) => (t / dur) * W;
  const inX = xOf(cue.inPoint);
  const outX = cue.outPoint != null ? xOf(cue.outPoint) : W;

  // 파형
  if (pk && pk !== 'error') {
    for (let x = 0; x < W; x++) {
      const b = Math.min(pk.buckets - 1, Math.floor((x / W) * pk.buckets));
      const mn = pk.peaks[b * 2], mx = pk.peaks[b * 2 + 1];
      const inRange = x >= inX && x <= outX;
      cctx.fillStyle = inRange ? '#4da3ff' : '#3a3d44';
      const y1 = mid + mn * mid * 0.92;
      const y2 = mid + mx * mid * 0.92;
      cctx.fillRect(x, Math.min(y1, y2), 1, Math.max(1, Math.abs(y2 - y1)));
    }
  }

  // 구간 밖 어둡게
  cctx.fillStyle = 'rgba(0,0,0,0.45)';
  if (inX > 0) cctx.fillRect(0, 0, inX, H);
  if (outX < W) cctx.fillRect(outX, 0, W - outX, H);

  // IN / OUT 마커
  drawMarker(inX, H, '#3ddc84', 'IN');
  if (cue.outPoint != null) drawMarker(outX, H, '#ff5d5d', 'OUT');

  // 플레이헤드
  let t = liveT;
  if (t == null) t = (inst && inst.cue.id === cue.id) ? inst.audio.currentTime : cue.rt.position;
  const px = xOf(t);
  cctx.strokeStyle = '#ffcf40';
  cctx.lineWidth = 2;
  cctx.beginPath();
  cctx.moveTo(px, 0);
  cctx.lineTo(px, H);
  cctx.stroke();
}

function drawMarker(x, H, color, label) {
  cctx.strokeStyle = color;
  cctx.lineWidth = 2;
  cctx.beginPath();
  cctx.moveTo(x, 0);
  cctx.lineTo(x, H);
  cctx.stroke();
  cctx.fillStyle = color;
  cctx.font = 'bold 10px sans-serif';
  cctx.fillText(label, label === 'IN' ? x + 4 : x - 26, 12);
}

// 타임라인 클릭/드래그: 탐색 + IN/OUT 마커 이동
let dragMode = null; // 'seek' | 'in' | 'out'

canvas.addEventListener('mousedown', (e) => {
  const cue = getCue(selectedId);
  if (!cue || !cue.duration) return;
  const rect = canvas.getBoundingClientRect();
  const W = rect.width;
  const x = e.clientX - rect.left;
  const inX = (cue.inPoint / cue.duration) * W;
  const outX = cue.outPoint != null ? (cue.outPoint / cue.duration) * W : null;

  if (Math.abs(x - inX) < 7) dragMode = 'in';
  else if (outX != null && Math.abs(x - outX) < 7) dragMode = 'out';
  else { dragMode = 'seek'; seekTo(cue, (x / W) * cue.duration); }
});

window.addEventListener('mousemove', (e) => {
  if (!dragMode) return;
  const cue = getCue(selectedId);
  if (!cue || !cue.duration) return;
  const rect = canvas.getBoundingClientRect();
  const t = Math.min(Math.max((e.clientX - rect.left) / rect.width, 0), 1) * cue.duration;

  if (dragMode === 'seek') {
    seekTo(cue, t);
  } else if (dragMode === 'in') {
    cue.inPoint = Math.min(t, (cue.outPoint ?? cue.duration) - 0.2);
    if (cue.rt.status === 'idle') cue.rt.position = cue.inPoint;
    updateInspector();
    drawWave();
  } else if (dragMode === 'out') {
    cue.outPoint = Math.max(t, cue.inPoint + 0.2);
    updateInspector();
    drawWave();
  }
});

window.addEventListener('mouseup', () => {
  if (dragMode === 'in' || dragMode === 'out') { renderList(); save(); }
  dragMode = null;
});

function seekTo(cue, t) {
  t = Math.min(Math.max(t, 0), cue.duration - 0.05);
  if (inst && inst.cue.id === cue.id) {
    inst.audio.currentTime = t;
    // 자동 페이드아웃 구간을 벗어나면 게인 복구
    if (inst.state === 'autoout' && t < cueEnd(cue) - cue.fadeOut) {
      inst.state = 'steady';
      fadeTo(inst.fadeGain, 1, 0.1);
    }
  } else {
    cue.rt.position = t;
    if (cue.rt.status === 'idle') cue.rt.status = 'paused'; // Enter 시 이 위치부터 재생
    renderList();
  }
  updateTimeUI(t, cue);
  drawWave(t);
}

// ── 인스펙터 ──────────────────────────────────────────
const inpName = document.getElementById('inpName');
const inpMemo = document.getElementById('inpMemo');
const btnLoop = document.getElementById('btnLoop');
const inpIn = document.getElementById('inpIn');
const inpOut = document.getElementById('inpOut');
const inpFadeIn = document.getElementById('inpFadeIn');
const inpFadeOut = document.getElementById('inpFadeOut');
const cueVolEl = document.getElementById('cueVol');
const cueVolVal = document.getElementById('cueVolVal');

function updateInspector() {
  const cue = getCue(selectedId);
  if (!cue) {
    inpName.value = '';
    inpName.placeholder = '큐를 선택하세요';
    inpMemo.value = '';
    btnLoop.disabled = false;
    btnLoop.title = '';
    updateLoopButton(false);
    inpIn.value = inpOut.value = inpFadeIn.value = inpFadeOut.value = '';
    return;
  }
  inpName.value = cue.name;
  inpName.placeholder = '큐 이름';
  inpName.title = cue.path;
  inpMemo.value = cue.memo;
  if (cue.groupId) {
    // 그룹 큐는 그룹 단위로 반복되므로 개별 반복 비활성화
    btnLoop.disabled = true;
    btnLoop.classList.add('on');
    const g = groups.find(x => x.id === cue.groupId);
    btnLoop.textContent = `🔁 ${g ? g.name : '그룹'} 반복`;
    btnLoop.title = '그룹에 속한 큐는 그룹 안에서 순서대로 반복됩니다 (그룹 해제: ⌘⇧G)';
  } else {
    btnLoop.disabled = false;
    btnLoop.title = '';
    updateLoopButton(cue.loop);
  }
  inpIn.value = fmtTime(cue.inPoint);
  inpOut.value = cue.outPoint != null ? fmtTime(cue.outPoint) : '';
  inpFadeIn.value = cue.fadeIn.toFixed(1);
  inpFadeOut.value = cue.fadeOut.toFixed(1);
  cueVolEl.value = Math.round(cue.volume * 100);
  cueVolVal.textContent = `${Math.round(cue.volume * 100)}%`;
}

function applyInspector() {
  const cue = getCue(selectedId);
  if (!cue) return;
  const vIn = parseTime(inpIn.value);
  const vOut = inpOut.value.trim() === '' || inpOut.value.trim() === '끝' ? null : parseTime(inpOut.value);
  const vFi = parseFloat(inpFadeIn.value);
  const vFo = parseFloat(inpFadeOut.value);

  if (vIn != null) cue.inPoint = Math.max(0, Math.min(vIn, (cue.duration ?? Infinity) - 0.2));
  cue.outPoint = vOut != null ? Math.max(cue.inPoint + 0.2, Math.min(vOut, cue.duration ?? vOut)) : null;
  if (isFinite(vFi)) cue.fadeIn = Math.max(0, Math.min(vFi, 60));
  if (isFinite(vFo)) cue.fadeOut = Math.max(0, Math.min(vFo, 60));
  if (cue.rt.status === 'idle') cue.rt.position = cue.inPoint;

  updateInspector();
  renderList();
  drawWave();
  save();
}

[inpName, inpMemo].forEach(el => {
  el.addEventListener('change', () => {
    const cue = getCue(selectedId);
    if (!cue) return;
    cue.name = inpName.value.trim() || window.api.basename(cue.path);
    cue.memo = inpMemo.value.trim();
    renderList();
    save();
  });
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { el.blur(); e.stopPropagation(); }
    if (e.key === 'Escape') { updateInspector(); el.blur(); e.stopPropagation(); }
  });
});

function updateLoopButton(on) {
  btnLoop.classList.toggle('on', on);
  btnLoop.textContent = on ? '🔁 반복 ON' : '🔁 반복 OFF';
}

btnLoop.addEventListener('click', () => {
  const cue = getCue(selectedId);
  if (!cue) return;
  cue.loop = !cue.loop;
  updateLoopButton(cue.loop);
  renderList();
  save();
});

[inpIn, inpOut, inpFadeIn, inpFadeOut].forEach(el => {
  el.addEventListener('change', applyInspector);
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { applyInspector(); el.blur(); e.stopPropagation(); }
    if (e.key === 'Escape') { updateInspector(); el.blur(); e.stopPropagation(); }
  });
});

cueVolEl.addEventListener('input', () => {
  const cue = getCue(selectedId);
  if (!cue) return;
  cue.volume = cueVolEl.value / 100;
  cueVolVal.textContent = `${cueVolEl.value}%`;
  if (inst && inst.cue.id === cue.id) inst.volGain.gain.setTargetAtTime(cue.volume, audioCtx.currentTime, 0.03);
});
cueVolEl.addEventListener('change', save);

document.getElementById('btnSetIn').addEventListener('click', () => {
  const cue = getCue(selectedId);
  if (!cue) return;
  const t = (inst && inst.cue.id === cue.id) ? inst.audio.currentTime : cue.rt.position;
  cue.inPoint = Math.max(0, Math.min(t, (cue.outPoint ?? cue.duration ?? Infinity) - 0.2));
  updateInspector(); renderList(); drawWave(); save();
});

document.getElementById('btnSetOut').addEventListener('click', () => {
  const cue = getCue(selectedId);
  if (!cue) return;
  const t = (inst && inst.cue.id === cue.id) ? inst.audio.currentTime : cue.rt.position;
  cue.outPoint = Math.max(cue.inPoint + 0.2, t);
  updateInspector(); renderList(); drawWave(); save();
});

document.getElementById('btnClearRange').addEventListener('click', () => {
  const cue = getCue(selectedId);
  if (!cue) return;
  cue.inPoint = 0;
  cue.outPoint = null;
  if (cue.rt.status === 'idle') cue.rt.position = 0;
  updateInspector(); renderList(); drawWave(); save();
});

// ── 툴바 ──────────────────────────────────────────────
document.getElementById('btnAdd').addEventListener('click', async () => {
  const paths = await window.api.openFiles();
  if (paths.length) addFiles(paths);
});
document.getElementById('btnDup').addEventListener('click', duplicateSelected);
document.getElementById('btnDel').addEventListener('click', deleteSelected);
document.getElementById('btnGroup').addEventListener('click', groupSelected);
document.getElementById('btnUngroup').addEventListener('click', ungroupSelected);
document.getElementById('btnGo').addEventListener('click', toggleSelected);
document.getElementById('btnRestart').addEventListener('click', restartSelected);
document.getElementById('btnStopAll').addEventListener('click', () => stopAll(1.0));

// ── 출력 장치 선택 ────────────────────────────────────
const outputSel = document.getElementById('outputDevice');
let currentSinkId = 'default';
let savedSinkLabel = '';

async function refreshOutputDevices() {
  try {
    const devs = await navigator.mediaDevices.enumerateDevices();
    const outs = devs.filter(d => d.kind === 'audiooutput' && d.deviceId && d.deviceId !== 'default');
    outputSel.innerHTML = '';
    const def = document.createElement('option');
    def.value = 'default';
    def.textContent = '시스템 기본 출력';
    outputSel.appendChild(def);
    outs.forEach((d, i) => {
      const o = document.createElement('option');
      o.value = d.deviceId;
      o.textContent = d.label || `출력 장치 ${i + 1}`;
      outputSel.appendChild(o);
    });

    // 현재 장치가 목록에 있으면 유지, 아니면 라벨로 재탐색, 그래도 없으면 기본으로
    const opts = [...outputSel.options];
    if (opts.some(o => o.value === currentSinkId)) {
      outputSel.value = currentSinkId;
    } else {
      const byLabel = savedSinkLabel && opts.find(o => o.textContent === savedSinkLabel);
      if (byLabel) {
        outputSel.value = byLabel.value;
        await applySink(byLabel.value, false);
      } else {
        outputSel.value = 'default';
        if (currentSinkId !== 'default') await applySink('default', false);
      }
    }
  } catch (e) {
    console.error('출력 장치 목록을 불러올 수 없습니다:', e);
  }
}

async function applySink(id, persist = true) {
  try {
    await audioCtx.setSinkId(id === 'default' ? '' : id);
    currentSinkId = id;
    savedSinkLabel = id === 'default' ? '' : (outputSel.selectedOptions[0]?.textContent || '');
    outputSel.classList.remove('sink-error');
    if (persist) save();
  } catch (e) {
    console.error('출력 장치 전환 실패:', e);
    outputSel.value = currentSinkId;
    outputSel.classList.add('sink-error');
    setTimeout(() => outputSel.classList.remove('sink-error'), 1500);
  }
}

outputSel.addEventListener('change', () => applySink(outputSel.value));
navigator.mediaDevices.addEventListener('devicechange', refreshOutputDevices);

const masterVolEl = document.getElementById('masterVol');
const masterVolVal = document.getElementById('masterVolVal');
masterVolEl.addEventListener('input', () => {
  masterVolume = masterVolEl.value / 100;
  masterGain.gain.setTargetAtTime(masterVolume, audioCtx.currentTime, 0.03);
  masterVolVal.textContent = `${masterVolEl.value}%`;
});
masterVolEl.addEventListener('change', save);

// ── 키보드 ────────────────────────────────────────────
window.addEventListener('keydown', (e) => {
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') return;

  switch (e.key) {
    case 'Enter':
      e.preventDefault();
      if (e.shiftKey) restartSelected();
      else toggleSelected();
      break;
    case ' ':
      e.preventDefault();
      toggleSelected();
      break;
    case 'r':
    case 'R':
      if (!e.metaKey && !e.ctrlKey) { e.preventDefault(); restartSelected(); }
      break;
    case 'Escape':
      if (!libraryOverlay.classList.contains('hidden')) {
        libraryOverlay.classList.add('hidden');
      } else {
        stopAll(1.0);
      }
      break;
    case 'ArrowUp':
      e.preventDefault();
      moveSelection(-1);
      break;
    case 'ArrowDown':
      e.preventDefault();
      moveSelection(1);
      break;
    case 'Backspace':
    case 'Delete':
      deleteSelected();
      break;
    case 'd':
    case 'D':
      if (e.metaKey || e.ctrlKey) { e.preventDefault(); duplicateSelected(); }
      break;
    case 'g':
    case 'G':
      if (e.metaKey || e.ctrlKey) {
        e.preventDefault();
        if (e.shiftKey) ungroupSelected(); else groupSelected();
      }
      break;
    case 'o':
    case 'O':
      if (e.metaKey || e.ctrlKey) {
        e.preventDefault();
        document.getElementById('btnAdd').click();
      }
      break;
  }
});

// ── 드래그 앤 드롭으로 파일 추가 ──────────────────────
window.addEventListener('dragover', (e) => {
  if (e.dataTransfer?.types?.includes('Files')) {
    e.preventDefault();
    document.body.classList.add('drop-active');
  }
});
window.addEventListener('dragleave', (e) => {
  if (e.relatedTarget === null) document.body.classList.remove('drop-active');
});
window.addEventListener('drop', (e) => {
  document.body.classList.remove('drop-active');
  if (!e.dataTransfer?.files?.length) return;
  e.preventDefault();
  const paths = [];
  for (const f of e.dataTransfer.files) {
    const p = window.api.pathForFile(f);
    if (p) paths.push(p);
  }
  if (paths.length) addFiles(paths);
});

// ── 음원 보관함 ───────────────────────────────────────
const libraryOverlay = document.getElementById('libraryOverlay');
const libraryBody = document.getElementById('libraryBody');
let libraryData = null;

document.getElementById('btnLibrary').addEventListener('click', openLibrary);
document.getElementById('btnLibClose').addEventListener('click', () => libraryOverlay.classList.add('hidden'));
libraryOverlay.addEventListener('click', (e) => {
  if (e.target === libraryOverlay) libraryOverlay.classList.add('hidden');
});

async function openLibrary() {
  if (!libraryData) libraryData = await window.api.libraryManifest();
  libraryOverlay.classList.remove('hidden');
  renderLibrary();
}

function addLibraryCue(filePath, name, memo, defaults = {}) {
  const cue = makeCue(filePath, {
    name,
    memo: memo || '',
    loop: defaults.loop ?? false,
    fadeIn: defaults.fadeIn ?? DEFAULT_FADE_IN,
    fadeOut: defaults.fadeOut ?? DEFAULT_FADE_OUT,
  });
  cues.push(cue);
  ensurePeaks(filePath);
  renderList();
  save();
  if (cues.length === 1) selectCue(cue.id);
  return cue;
}

function renderLibrary() {
  libraryBody.innerHTML = '';
  if (!libraryData) {
    libraryBody.innerHTML = '<p class="lib-notice">음원 목록을 불러올 수 없습니다.</p>';
    return;
  }
  const { dir, officialDir, manifest } = libraryData;

  // 1. 내장 테마 음원
  const title1 = document.createElement('div');
  title1.className = 'lib-section-title';
  title1.textContent = '행사 테마 음원 (내장)';
  libraryBody.appendChild(title1);

  const byCat = new Map();
  for (const item of manifest.bundled) {
    if (!byCat.has(item.category)) byCat.set(item.category, []);
    byCat.get(item.category).push(item);
  }
  for (const [cat, items] of byCat) {
    const catEl = document.createElement('div');
    catEl.className = 'lib-cat';
    catEl.textContent = cat;
    libraryBody.appendChild(catEl);
    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'lib-item';
      const btn = document.createElement('button');
      btn.textContent = '＋ 추가';
      btn.addEventListener('click', () => {
        addLibraryCue(window.api.joinPath(dir, item.file), item.name, item.memo, item.defaults);
        btn.textContent = '✓ 추가됨';
        setTimeout(() => { btn.textContent = '＋ 추가'; }, 1500);
      });
      const nm = document.createElement('span');
      nm.className = 'li-name';
      nm.textContent = (item.defaults?.loop ? '🔁 ' : '') + item.name;
      const memo = document.createElement('span');
      memo.className = 'li-memo';
      memo.textContent = item.memo || '';
      row.appendChild(btn);
      row.appendChild(nm);
      row.appendChild(memo);
      libraryBody.appendChild(row);
    }
  }

  // 2. 행안부 공식 의전 음원 (직접 내려받기)
  const title2 = document.createElement('div');
  title2.className = 'lib-section-title';
  title2.textContent = '공식 의전 음원 — 국민의례 (행정안전부)';
  libraryBody.appendChild(title2);

  const notice = document.createElement('div');
  notice.className = 'lib-notice';
  notice.textContent = manifest.official.notice;
  libraryBody.appendChild(notice);

  const byGroup = new Map();
  for (const item of manifest.official.items) {
    if (!byGroup.has(item.group)) byGroup.set(item.group, []);
    byGroup.get(item.group).push(item);
  }
  for (const [group, items] of byGroup) {
    const catEl = document.createElement('div');
    catEl.className = 'lib-cat';
    catEl.textContent = group;
    libraryBody.appendChild(catEl);
    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'lib-item';
      const btn = document.createElement('button');
      btn.textContent = '⬇ 내려받아 추가';
      const status = document.createElement('span');
      status.className = 'li-status';
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        status.textContent = '내려받는 중…';
        const res = await window.api.downloadOfficial(manifest.official.base + item.path, item.file);
        btn.disabled = false;
        if (res && res.ok) {
          addLibraryCue(res.path, item.name, group, item.defaults);
          status.textContent = res.cached ? '✓ 추가됨 (저장본 사용)' : '✓ 내려받아 추가됨';
        } else {
          status.textContent = '✗ 실패: ' + (res ? res.error : '알 수 없음') + ' — 인터넷 연결을 확인하세요';
        }
        setTimeout(() => { status.textContent = ''; }, 4000);
      });
      const nm = document.createElement('span');
      nm.className = 'li-name';
      nm.textContent = item.name;
      row.appendChild(btn);
      row.appendChild(nm);
      row.appendChild(status);
      libraryBody.appendChild(row);
    }
  }
}

// ── 저장 / 불러오기 ───────────────────────────────────
let saveTimer = 0;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    window.api.savePlaylist({
      masterVolume,
      outputDeviceId: currentSinkId,
      outputDeviceLabel: savedSinkLabel,
      groups: groups.map(g => ({ id: g.id, name: g.name })),
      cues: cues.map(c => ({
        path: c.path, name: c.name, memo: c.memo, loop: c.loop, groupId: c.groupId,
        inPoint: c.inPoint, outPoint: c.outPoint,
        fadeIn: c.fadeIn, fadeOut: c.fadeOut,
        volume: c.volume, duration: c.duration,
      })),
    });
  }, 400);
}

async function load() {
  const data = await window.api.loadPlaylist();
  if (data) {
    currentSinkId = data.outputDeviceId ?? 'default';
    savedSinkLabel = data.outputDeviceLabel ?? '';
    groups = (data.groups || []).map(g => ({ id: g.id, name: g.name }));
    nextGroupId = groups.reduce((m, g) => Math.max(m, g.id), 0) + 1;
    masterVolume = data.masterVolume ?? 1.0;
    masterVolEl.value = Math.round(masterVolume * 100);
    masterVolVal.textContent = `${masterVolEl.value}%`;
    masterGain.gain.value = masterVolume;
    for (const c of data.cues || []) {
      const cue = makeCue(c.path, c);
      cue.missing = !(await window.api.fileExists(c.path));
      cues.push(cue);
      if (!cue.missing) ensurePeaks(c.path);
    }
    if (cues.length) selectCue(cues[0].id);
  }
  renderList();

  await refreshOutputDevices();
  if (currentSinkId !== 'default' && outputSel.value === currentSinkId) {
    await applySink(currentSinkId, false);
  }

}

window.addEventListener('resize', () => drawWave());

load();
