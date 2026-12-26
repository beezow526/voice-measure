// 画面・音声認識・読み上げ・保存・送信。記録の中身の処理は core.js（VoiceCore）。
(function () {
  'use strict';

  const C = window.VoiceCore;
  // 画面に出す版の番号（端末で新しい版が動いているかを見分けるため）。index.html の app.js?v=… から取る
  const APP_VERSION = (String((document.currentScript || {}).src || '').match(/[?&]v=([^&]+)/) || [])[1] || '';
  const $ = (id) => document.getElementById(id);
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  // Android の Chrome は、連続モードだと「それまでに話した分をつなげた文字」を毎回送ってくる（555 → 555555 → …）。
  // そのため Android では1回話すごとに聞き取りを区切る
  const IS_ANDROID = /Android/i.test(navigator.userAgent);
  const IS_IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  // パソコン（Windows の Chrome など）は、話し終わってから「確定」が届くまでが長く、値が入るのが遅れる。
  // そこで、途中の文字（「…」付き）が数字だけで EARLY_STOP_MS 変わらなければ、聞き取りを止めて、その場で確定させる
  // （止めると、それまでの声で確定した文字がすぐ届く。止まったら自動でつなぎ直す）。スマホ・タブレットは今のまま
  const EARLY_STOP = !IS_ANDROID && !IS_IOS;
  const EARLY_STOP_MS = 500;
  const P = window.VoiceParse;
  // 試し用（https://beezow526.github.io/voice-measure/dev/）。本番と同じ場所（beezow526.github.io）なので、
  // 端末への保存は名前を分け（vm: → vmdev:）、記録名の頭に「【試し】」を付ける（送信先の GAS・フォルダは本番と同じため）
  const IS_DEV = /\/dev\//.test(location.pathname);
  const KEY = (k) => (IS_DEV ? k.replace(/^vm:/, 'vmdev:') : k);

  // 時刻表示（URL の最後に ?debug=1 を付けて開くと、測定画面の下に、聞き取り・確定・読み上げの時刻が出る）。
  // どこで時間がかかっているかを、離れた所から確かめるため
  const DEBUG = /[?&]debug=1/.test(location.search);
  // 読み上げの試し用の切り替え（URL に ?tts=nocancel や ?tts=keeprec を付ける。何も付けなければ今までどおり）。
  // iPhone で読み上げの声が出るまでが遅れる（記録を続けるほど長くなる）原因を確かめるため
  //   nocancel: 読み上げ中でないときは speechSynthesis.cancel() を呼ばない（iPhone は cancel の直後の読み上げが遅れることがある）
  //   keeprec : iPhone では聞き取りを止めずに読み上げる（マイク→音を出す側への切り替えを起こさない）。
  //             読み上げ中の結果は捨て、読み上げが終わったら聞き取りを始め直す（読み上げの声を拾った途中の結果も捨てるため）
  const TTS_OPT = ((location.search.match(/[?&]tts=([^&]+)/) || [])[1] || '').split(',');
  const TTS_NOCANCEL = TTS_OPT.includes('nocancel');
  const TTS_KEEPREC = TTS_OPT.includes('keeprec') && IS_IOS;
  // 時刻表示は全部覚えておき（2000行まで）、画面には新しい80行だけ出す。
  // iPhone では長い文字を選んでコピーしにくいので、「まとめをコピー」「全部コピー」のボタンを付ける
  const dbgLines = [];
  const dbgSummary = []; // 読み上げ1回ごとの「声が出るまで・終わるまで」の秒数
  function dlog(msg) {
    if (!DEBUG) return;
    let box = document.getElementById('debugLog');
    if (!box) {
      const wrap = document.createElement('div');
      wrap.style.cssText = 'margin:12px 16px;';
      wrap.innerHTML = '<div style="display:flex;gap:8px;margin-bottom:6px;"><button type="button" id="dbgCopySum">📋 まとめをコピー</button><button type="button" id="dbgCopyAll">📋 全部コピー</button></div>';
      box = document.createElement('pre');
      box.id = 'debugLog';
      box.style.cssText = 'font-size:12px;line-height:1.4;max-height:40vh;overflow:auto;background:#111;color:#cfe;padding:8px;margin:0;border-radius:8px;white-space:pre-wrap;';
      wrap.appendChild(box);
      (document.querySelector('#measure .left') || document.body).appendChild(wrap);
      wrap.querySelector('#dbgCopySum').addEventListener('click', () => copyText(debugSummaryText()));
      wrap.querySelector('#dbgCopyAll').addEventListener('click', () => copyText(debugSummaryText() + '\n\n---- 時刻表示（古い順）----\n' + dbgLines.join('\n')));
    }
    dbgLines.push(`${(performance.now() / 1000).toFixed(2)}秒  ${msg}`);
    if (dbgLines.length > 2000) dbgLines.shift();
    box.textContent = dbgLines.slice(-80).reverse().join('\n');
  }
  function debugSummaryText() {
    return [
      `版 ${APP_VERSION} ${IS_IOS ? 'iPhone/iPad' : IS_ANDROID ? 'Android' : 'PC'} tts=${TTS_OPT.join(',') || 'なし'} 画面ON ${awakeMode || 'なし'}`,
      navigator.userAgent,
      '---- 読み上げ（開始から：声が出るまで / 終わるまで）----',
    ].concat(dbgSummary.length ? dbgSummary : ['（まだ読み上げていません）']).join('\n');
  }
  // 端末のクリップボードにコピーする（使えないときは、選んでコピーできる欄を出す）
  function copyText(text) {
    const fallback = () => {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'width:100%;height:30vh;font-size:12px;';
      document.getElementById('debugLog').before(ta);
      ta.focus();
      ta.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { /* 何もしない */ }
      showBanner(ok ? 'コピーしました' : '自動でコピーできませんでした。出てきた欄の文字を長押しして「すべてを選択」→「コピー」してください', ok ? 'ok' : 'bad');
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => showBanner('コピーしました。LINE やメールに貼り付けてください', 'ok'), fallback);
    } else fallback();
  }

  // ---------- 端末への保存（localStorage） ----------
  const store = {
    get(key, fallback) {
      try {
        const v = localStorage.getItem(KEY(key));
        return v === null ? fallback : JSON.parse(v);
      } catch (e) {
        return fallback;
      }
    },
    set(key, value) {
      try {
        localStorage.setItem(KEY(key), JSON.stringify(value));
        return true;
      } catch (e) {
        showBanner('端末に保存できませんでした。CSV保存で控えを取ってください', 'bad');
        return false;
      }
    },
    remove(key) {
      try { localStorage.removeItem(KEY(key)); } catch (e) { /* 何もしない */ }
    },
  };
  const loadSession = (id) => store.get('vm:s:' + id, null);
  const sessionIds = () => store.get('vm:index', []);
  function saveSession(s) {
    store.set('vm:s:' + s.id, s);
    const ids = sessionIds();
    if (!ids.includes(s.id)) store.set('vm:index', [s.id].concat(ids));
  }
  function removeSession(id) {
    store.remove('vm:s:' + id);
    store.set('vm:index', sessionIds().filter((x) => x !== id));
  }

  // 記録を受け取る GAS の Webアプリ（voice-measure/gas）。所属ごとのフォルダにスプレッドシートを作る
  const GAS_URL = 'https://script.google.com/macros/s/AKfycbzSwDfakMCXdYPFTU2f1qdnmwQdnpmcS4JS33yRVx8imIua1E_06z5kdMQBb4dJfo4/exec';
  const ORGS = { rf: 'RF社員', marine: 'マリン社員' };
  let session = null;
  let password = store.get('vm:pass', '');

  // ---------- 画面の切り替え ----------
  function go(name) {
    for (const el of document.querySelectorAll('.screen')) el.hidden = el.id !== name;
    window.scrollTo(0, 0);
    if (name === 'home') renderHome();
  }
  for (const b of document.querySelectorAll('[data-go]')) b.addEventListener('click', () => go(b.dataset.go));

  // ---------- 使い方 ----------
  // はじめて開いた端末では自動で出す（1回見たら次からは出さない）。はじめの画面・記録の準備の画面のボタンからも開ける
  let helpFrom = 'home';
  function openHelp() {
    const cur = document.querySelector('.screen:not([hidden])');
    helpFrom = cur && cur.id !== 'help' ? cur.id : 'home';
    go('help');
  }
  function closeHelp() {
    store.set('vm:helpSeen', true);
    go(helpFrom);
  }
  for (const b of document.querySelectorAll('[data-help]')) b.addEventListener('click', openHelp);
  $('helpBack').addEventListener('click', closeHelp);
  $('helpDone').addEventListener('click', closeHelp);
  // はじめての人なら使い方、そうでなければ指定の画面へ
  function goFirst(name) {
    if (store.get('vm:helpSeen', false)) return go(name);
    go(name);
    openHelp();
  }

  function esc(s) {
    return String(s === undefined || s === null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function today() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }
  const titleOf = (s) => `${s.meta.date} ${s.meta.name || '(名前なし)'}`;

  // ---------- はじめの画面 ----------
  function renderHome() {
    const list = $('sessionList');
    const sessions = sessionIds().map(loadSession).filter(Boolean);
    $('noSessions').hidden = sessions.length > 0;
    list.innerHTML = sessions.map((s) => {
      const unsent = s.rev !== s.syncedRev;
      return `<li data-id="${esc(s.id)}">
        <div class="title">${esc(titleOf(s))}</div>
        <div class="muted">${s.rows.length} 尾 ・ ${esc(s.fields.map((f) => f.label).join('・'))}${s.meta.measurer ? ' ・ ' + esc(s.meta.measurer) : ''}${ORGS[s.meta.org] ? ' ・ ' + ORGS[s.meta.org] : ''}</div>
        <div class="${unsent ? 'warn' : 'muted'}">${unsent ? '未送信の変更があります' : (s.syncedRev ? 'スプレッドシートに送信済み' : '')}</div>
        <div class="acts">
          <button data-act="open" class="primary">続ける</button>
          <button data-act="csv">CSV保存</button>
          ${unsent ? '<button data-act="sync">送信</button>' : ''}
          ${s.sheetUrl ? `<a href="${esc(s.sheetUrl)}" target="_blank" rel="noopener"><button type="button">シートを開く</button></a>` : ''}
          <button data-act="del" class="danger">消す</button>
        </div></li>`;
    }).join('');
  }

  $('sessionList').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const id = btn.closest('li').dataset.id;
    const s = loadSession(id);
    if (!s) return;
    const act = btn.dataset.act;
    if (act === 'open') openMeasure(s);
    else if (act === 'csv') downloadCsv(s);
    else if (act === 'sync') {
      btn.disabled = true;
      btn.textContent = '送信中…';
      const r = await syncSession(s);
      if (!r.ok) alert('送信できませんでした：' + r.msg);
      renderHome();
    } else if (act === 'del') {
      const unsent = s.rev !== s.syncedRev;
      const msg = `「${titleOf(s)}」（${s.rows.length} 尾）をこの端末から消しますか？` +
        (unsent ? '\n\n⚠️ スプレッドシートに送っていない変更があります。消すと戻せません。' : '\n（スプレッドシートの記録は消えません）');
      if (confirm(msg)) {
        removeSession(id);
        renderHome();
      }
    }
  });

  // パスワード：GAS に確かめてもらい、合っていれば端末に覚える
  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('btnLogin');
    btn.disabled = true;
    $('loginMsg').textContent = '';
    password = $('loginPass').value;
    const r = await callGas({ action: 'login' });
    btn.disabled = false;
    if (!r.ok) {
      $('loginMsg').textContent = r.msg;
      return;
    }
    store.set('vm:pass', password);
    $('loginPass').value = '';
    goFirst('home');
  });
  function requireLogin(msg) {
    stopListening();
    password = '';
    store.remove('vm:pass');
    $('loginMsg').textContent = msg || '';
    go('login');
  }

  $('btnNew').addEventListener('click', () => openSetup());

  // 所属（保存先のフォルダ）。前回選んだものを覚えておく
  let org = store.get('vm:org', '');
  function renderOrg() {
    for (const b of document.querySelectorAll('#orgChoice [data-org]')) b.setAttribute('aria-checked', String(b.dataset.org === org));
  }
  $('orgChoice').addEventListener('click', (e) => {
    const b = e.target.closest('[data-org]');
    if (!b) return;
    org = b.dataset.org;
    store.set('vm:org', org);
    renderOrg();
  });

  // ---------- 記録の準備（項目選び） ----------
  let setupFields = [];

  function openSetup() {
    const last = store.get('vm:lastSetup', null);
    if (last && last.fields) {
      setupFields = last.fields;
      // 前回使わなかったひな形の項目も、選べるように下に並べる
      for (const p of C.PRESET_FIELDS) {
        if (!setupFields.some((x) => x.field.key === p.key)) setupFields.push({ field: clone(p), on: false });
      }
      $('optReadback').checked = last.options.readback !== false;
      $('optCheck').checked = last.options.check !== false;
      $('metaMeasurer').value = last.measurer || '';
      $('metaName').value = last.name || '';
    } else {
      setupFields = C.PRESET_FIELDS.map((p) => ({ field: clone(p), on: p.key === 'sl' || p.key === 'bw' }));
    }
    $('metaDate').value = today();
    renderOrg();
    renderFieldList();
    go('setup');
  }

  function clone(o) {
    return JSON.parse(JSON.stringify(o));
  }

  const UNIT_CHOICES = { length: ['cm', 'mm'], weight: ['g', 'kg'] };

  function renderFieldList() {
    $('fieldList').innerHTML = setupFields.map((x, i) => {
      const f = x.field;
      const units = UNIT_CHOICES[f.kind];
      const unit = units
        ? `<select data-i="${i}" data-act="unit">${units.map((u) => `<option ${u === f.unit ? 'selected' : ''}>${u}</option>`).join('')}</select>`
        : (f.unit ? `<span class="muted">${esc(f.unit)}</span>` : '');
      const opts = f.type === 'choice' ? `<span class="muted">${esc((f.options || []).map((o) => o.label).join('/'))}</span>` : '';
      return `<li class="${x.on ? '' : 'off'}">
        <input type="checkbox" data-i="${i}" data-act="on" ${x.on ? 'checked' : ''} aria-label="${esc(f.label)}を記録する">
        <span class="name">${esc(f.label)}</span>${opts}${unit}
        <button data-i="${i}" data-act="up" aria-label="上へ">↑</button>
        <button data-i="${i}" data-act="down" aria-label="下へ">↓</button>
        ${f.custom ? `<button data-i="${i}" data-act="rm" aria-label="削除">✕</button>` : ''}
      </li>`;
    }).join('');
  }

  $('fieldList').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    const i = Number(b.dataset.i);
    const j = b.dataset.act === 'up' ? i - 1 : i + 1;
    if (b.dataset.act === 'rm') setupFields.splice(i, 1);
    else if (j >= 0 && j < setupFields.length) [setupFields[i], setupFields[j]] = [setupFields[j], setupFields[i]];
    renderFieldList();
  });
  $('fieldList').addEventListener('change', (e) => {
    const el = e.target;
    const x = setupFields[Number(el.dataset.i)];
    if (el.dataset.act === 'on') x.on = el.checked;
    if (el.dataset.act === 'unit') x.field.unit = el.value;
    renderFieldList();
  });

  $('btnAddField').addEventListener('click', () => {
    const label = $('newLabel').value.trim();
    if (!label) return alert('項目名を入れてください');
    if (setupFields.some((x) => x.field.label === label)) return alert('同じ名前の項目があります');
    const type = $('newType').value;
    const f = { key: 'c' + Date.now().toString(36), label, type, custom: true, aliases: [] };
    if ($('newUnit').value.trim()) f.unit = $('newUnit').value.trim();
    if (type === 'choice') {
      f.options = $('newOptions').value.split(/[,、，]/).map((s) => s.trim()).filter(Boolean).map((l) => ({ label: l, aliases: [] }));
      if (!f.options.length) return alert('選択肢を「,」で区切って入れてください');
    }
    setupFields.push({ field: f, on: true });
    for (const id of ['newLabel', 'newUnit', 'newOptions']) $(id).value = '';
    renderFieldList();
  });

  $('btnStart').addEventListener('click', () => {
    const fields = setupFields.filter((x) => x.on).map((x) => x.field);
    if (!fields.length) return alert('記録する項目を1つ以上選んでください');
    if (!ORGS[org]) return alert('所属（RF社員・マリン社員）を選んでください');
    const meta = { org, date: $('metaDate').value || today(), name: $('metaName').value.trim(), measurer: $('metaMeasurer').value.trim() };
    if (IS_DEV) meta.name = '【試し】' + meta.name;
    const options = { readback: $('optReadback').checked, check: $('optCheck').checked };
    store.set('vm:lastSetup', { fields: setupFields, options, measurer: meta.measurer, name: meta.name });
    const s = C.newSession(meta, fields, options);
    saveSession(s);
    openMeasure(s);
  });

  // ---------- 測定の画面 ----------
  function openMeasure(s) {
    session = s;
    // 前回、確定待ちのまま閉じていたら確定しておく
    if (s.pending) {
      C.flushPending(s);
      saveSession(s);
    }
    $('mTitle').textContent = titleOf(s);
    $('heard').textContent = '—';
    hideBanner();
    renderAll();
    go('measure');
    keepAwake();
    if (!SR) showBanner('このブラウザでは音声認識が使えません。手入力はできます（Android は Chrome、iPhone は Safari）', 'bad');
  }

  function renderAll() {
    renderCurrent();
    renderTable();
    renderSync();
  }

  function renderCurrent() {
    const cur = session.current;
    const nf = C.nextField(session);
    $('curNo').textContent = cur.no;
    $('curFields').innerHTML = session.fields.map((f) => {
      const has = Object.prototype.hasOwnProperty.call(cur.values, f.key);
      const v = has ? cur.values[f.key] : '';
      const cls = ['cf', nf && nf.key === f.key ? 'now' : '', has ? 'filled' : ''].join(' ');
      const unit = f.unit ? ` <small>${esc(f.unit)}</small>` : '';
      let input;
      if (f.type === 'choice') {
        input = `<select data-key="${f.key}"><option value=""></option>${(f.options || []).map((o) => `<option ${o.label === v ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select>`;
      } else {
        const mode = f.type === 'number' ? 'inputmode="decimal"' : '';
        input = `<input data-key="${f.key}" ${mode} value="${esc(v)}" placeholder="${has ? '（空欄）' : ''}" autocomplete="off">`;
      }
      return `<div class="${cls}"><span class="lbl">${esc(f.label)}${unit}</span>${input}</div>`;
    }).join('');
    $('curMemo').hidden = !cur.memo;
    $('curMemo').textContent = cur.memo ? 'メモ：' + cur.memo : '';
  }

  // 手入力：入力欄を変えたら今の魚に入れる（確定はボタンか、最後の欄で Enter）
  $('curFields').addEventListener('change', (e) => {
    const key = e.target.dataset.key;
    if (!key) return;
    C.setCurrentValue(session, key, e.target.value.trim());
    changed();
    renderCurrent();
    checkManualDuplicate(key, e.target.value.trim());
  });
  $('curFields').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || !e.target.dataset.key) return;
    e.preventDefault();
    C.setCurrentValue(session, e.target.dataset.key, e.target.value.trim());
    const nf = C.nextField(session);
    if (!nf) handleEvents(C.commitCurrent(session));
    else {
      changed();
      renderCurrent();
      const next = document.querySelector(`#curFields [data-key="${nf.key}"]`);
      if (next) next.focus();
    }
  });

  let freshNo = null;
  function renderTable() {
    const fields = session.fields;
    $('countRows').textContent = session.rows.length;
    $('rowsTable').tHead.innerHTML = `<tr><th>No</th>${fields.map((f) => `<th>${esc(f.label)}</th>`).join('')}<th>メモ</th></tr>`;
    const rows = session.rows.slice().sort((a, b) => b.no - a.no);
    $('rowsTable').tBodies[0].innerHTML = rows.map((r) => {
      const flag = r.flags && r.flags.length;
      const cls = [flag ? 'flag' : '', r.no === freshNo ? 'fresh' : ''].join(' ');
      const memo = [r.memo, flag ? '⚠ ' + r.flags.join(' ') : ''].filter(Boolean).join(' ');
      return `<tr data-no="${r.no}" class="${cls}"><td>${r.no}</td>${fields.map((f) => `<td>${esc(r.values[f.key])}</td>`).join('')}<td class="memo-cell">${esc(memo)}</td></tr>`;
    }).join('');
  }

  // 行をタップ → 直すダイアログ
  let editingNo = null;
  $('rowsTable').addEventListener('click', (e) => {
    const tr = e.target.closest('tbody tr');
    if (!tr) return;
    const row = session.rows.find((r) => r.no === Number(tr.dataset.no));
    if (!row) return;
    editingNo = row.no;
    $('editNo').textContent = row.no;
    $('editFields').innerHTML = session.fields.map((f) => {
      const v = row.values[f.key];
      if (f.type === 'choice') {
        return `<label>${esc(f.label)}<select data-key="${f.key}"><option value=""></option>${(f.options || []).map((o) => `<option ${o.label === v ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select></label>`;
      }
      return `<label>${esc(f.label)}${f.unit ? `（${esc(f.unit)}）` : ''}<input data-key="${f.key}" ${f.type === 'number' ? 'inputmode="decimal"' : ''} value="${esc(v)}"></label>`;
    }).join('');
    $('editMemo').value = row.memo || '';
    $('editDlg').showModal();
  });
  $('editDlg').addEventListener('close', () => {
    const act = $('editDlg').returnValue;
    if (act === 'save') {
      const values = {};
      for (const el of $('editFields').querySelectorAll('[data-key]')) {
        const f = session.fields.find((x) => x.key === el.dataset.key);
        const raw = el.value.trim();
        values[f.key] = f.type === 'number' && raw !== '' && !isNaN(Number(raw)) ? Number(raw) : raw;
      }
      C.updateRow(session, editingNo, values, $('editMemo').value.trim());
    } else if (act === 'delete') {
      if (!confirm(`No.${editingNo} の行を消しますか？`)) return;
      C.deleteRow(session, editingNo);
    } else return;
    changed();
    renderTable();
  });

  $('btnUndo').addEventListener('click', () => runText('とりけし'));
  $('btnSkip').addEventListener('click', () => runText('なし'));
  $('btnCommit').addEventListener('click', () => handleEvents(C.commitCurrent(session)));
  $('btnCsv').addEventListener('click', () => downloadCsv(session));
  $('btnSyncNow').addEventListener('click', () => syncSession(session).then(renderSync));
  $('btnLeave').addEventListener('click', () => {
    stopListening();
    allowSleep();
    clearTimeout(pendingTimer);
    if (session) {
      if (session.pending) C.flushPending(session);
      saveSession(session);
      if (session.rev !== session.syncedRev) syncSession(session);
    }
    session = null;
    go('home');
  });

  // ---------- 発話の処理 ----------
  function runText(text) {
    $('heard').textContent = text;
    handleEvents(C.applyUtterance(session, text, Date.now()));
  }

  // 音声認識の候補（言い方の候補が複数来る）のうち、最初にちゃんと読めたものを使う
  function handleAlternatives(alts) {
    let chosen = null;
    for (const t of alts) {
      const trial = clone(session);
      const ev = C.applyUtterance(trial, t, Date.now());
      const ok = !ev.some((x) => x.type === 'error');
      if (ok) { chosen = { trial, ev, t }; break; }
      if (!chosen) chosen = { trial, ev, t };
    }
    if (!chosen) return;
    $('heard').textContent = chosen.t;
    Object.assign(session, chosen.trial);
    handleEvents(chosen.ev);
  }

  // 確定待ちの魚は、続きの数字が来なければ MERGE_MS 後に確定する
  let pendingTimer = null;
  function schedulePending() {
    clearTimeout(pendingTimer);
    if (!session || !session.pending) return;
    const wait = session.lastSet ? Math.max(0, session.lastSet.at + C.MERGE_MS - Date.now()) : 0;
    pendingTimer = setTimeout(() => {
      if (session && session.pending) handleEvents(C.flushPending(session));
    }, wait + 50);
  }

  function handleEvents(events) {
    schedulePending();
    if (!events.length) return;
    if (DEBUG) dlog('記録：' + events.map((e) => e.type === 'set' ? `${e.label}=${e.value}` : e.type === 'commit' ? `No.${e.row.no} 確定` : e.type).join(' / '));
    let commitRow = null;
    let error = null;
    let dup = null;
    let leftover = null;
    for (const ev of events) {
      if (ev.type === 'commit') commitRow = ev.row;
      if (ev.type === 'error') error = ev;
      if (ev.type === 'duplicate') dup = ev;
      if (ev.type === 'leftover') leftover = ev;
    }
    changed();
    if (commitRow) freshNo = commitRow.no;
    renderCurrent();
    renderTable();

    if (error) {
      beep('bad');
      showBanner(`${error.message}${error.heard ? `「${error.heard}」` : ''}`, 'bad');
      return;
    }
    const last = events[events.length - 1];
    if (dup) {
      // 前の魚が同じ発話で確定したときは、その値を読んでから重複を知らせる
      const before = commitRow && session.options.readback
        ? session.fields.map((f) => commitRow.values[f.key]).filter((v) => v !== '' && v !== undefined).join('。 ') + '。 '
        : '';
      warnDuplicate(dup.value, dup.dupNos, before);
    } else if (leftover && commitRow) {
      // 1回で2尾分を言ったとき：1尾目は記録し、2尾目からは入れずに知らせる（読み上げの設定に関係なく読む）
      beep('bad');
      const flags = commitRow.flags || [];
      showBanner(`No.${commitRow.no} を記録しました${flags.length ? `（要確認：${flags.join(' ')}）` : ''}。続けて言った「${leftover.heard}」は入っていません。もう一度言ってください`, 'bad');
      const before = flags.length
        ? `確認。${flags.join('、').replace(/？/g, '').replace(/No\./g, 'ナンバー')}。 `
        : session.options.readback
          ? session.fields.map((f) => commitRow.values[f.key]).filter((v) => v !== '' && v !== undefined).join('。 ') + '。 '
          : '';
      speak(`${before}続きは入っていません。もう一度言ってください`);
    } else if (commitRow && commitRow.flags && commitRow.flags.length) {
      beep('bad');
      showBanner(`No.${commitRow.no} 要確認：${commitRow.flags.join(' ')}（「とりけし」で直せます）`, 'bad');
      speak(`確認。${commitRow.flags.join('、').replace(/？/g, '').replace(/No\./g, 'ナンバー')}`);
    } else if (commitRow) {
      beep('commit');
      showBanner(`No.${commitRow.no} 記録しました`, 'ok');
      if (session.options.readback) {
        const vals = session.fields.map((f) => commitRow.values[f.key]).filter((v) => v !== '' && v !== undefined);
        // 「、」でつなぐと、Android の読み上げは 105、25、27、22 を1つの数字（何兆…）として読んでしまうので「。」で区切る
        speak(vals.join('。 '));
      }
    } else if (last.type === 'undo') {
      beep('bad');
      showBanner(`No.${last.no || session.current.no} の${last.label}を取り消しました`, 'ok');
      if (session.options.readback) speak(`${last.label}、取り消し`);
    } else if (last.type === 'memo') {
      beep('ok');
      showBanner(`No.${last.no} にメモ：${last.memo}`, 'ok');
    } else {
      beep('ok');
      hideBanner();
    }
  }

  // 識別番号の重複を、ブザー・画面のお知らせ・読み上げで知らせる（読み上げの設定に関係なく読む）
  // 例：「⚠ 識別番号 217 は No.1 と重複しています」／「217は、ナンバー1と重複しています」
  function warnDuplicate(value, nos, before) {
    beep('bad');
    showBanner(`⚠ 識別番号 ${value} は No.${nos.join('・No.')} と重複しています（違っていれば「とりけし」で言い直す）`, 'bad');
    speak(`${before || ''}${value}は、${nos.map((n) => 'ナンバー' + n).join('と')}と重複しています`);
  }
  // 手で入れた識別番号も調べる
  function checkManualDuplicate(key, value) {
    const f = session.fields.find((fd) => fd.key === key);
    if (!f || f.type !== 'id') return;
    const nos = C.findDuplicates(session, key, value, session.current.no);
    if (nos.length) warnDuplicate(value, nos);
  }

  function changed() {
    saveSession(session);
    scheduleSync();
    renderSync();
  }

  let bannerTimer = null;
  function showBanner(text, kind) {
    const b = $('banner');
    b.textContent = text;
    b.className = 'banner ' + kind;
    b.hidden = false;
    clearTimeout(bannerTimer);
    if (kind === 'ok') bannerTimer = setTimeout(hideBanner, 3000);
  }
  function hideBanner() {
    $('banner').hidden = true;
  }

  // ---------- 音声認識 ----------
  let rec = null;
  let wantListen = false;
  let running = false;
  let speaking = false;

  function startRec() {
    if (!SR || !wantListen || speaking || running) {
      // 時刻表示：始めなかった理由（iPhone で聞き取りの再開が遅れる原因を調べるため）
      if (DEBUG && SR && wantListen) dlog(`聞き取りを始めない（${speaking ? '読み上げ中' : '前の聞き取りがまだ終わっていない'}）`);
      return;
    }
    rec = new SR();
    rec.lang = 'ja-JP';
    rec.continuous = !IS_ANDROID;
    rec.interimResults = true;
    rec.maxAlternatives = 5;
    const done = new Set(); // 同じ結果を何度も返すことがあるので、処理した番号を覚える
    let prevFinal = '';     // この聞き取りで前に確定した文字（つなげて送られてきたときに、新しい部分だけを取り出す）
    const me = rec;
    let stableTimer = null; // パソコンで、途中の文字が変わらないまま EARLY_STOP_MS たったら確定させる
    let lastInterim = '';
    rec.onstart = () => {
      // 始めてから始まるまでのあいだに読み上げが始まった・止められたときは、すぐ止める
      // （Android は1回話すごとに始め直すので、このあいだに「取り消し」などの読み上げが入りやすい。
      //   前は止められず、読み上げの声を聞き取っていた）
      if (me !== rec || speaking || !wantListen) {
        dlog('聞き取り開始（読み上げ中なので止める）');
        try { me.abort(); } catch (err) { /* 何もしない */ }
        return;
      }
      running = true;
      renderMic();
      dlog('聞き取り開始');
    };
    rec.onresult = (e) => {
      // 置いていかれた古い聞き取りや、読み上げ中に届いた結果は使わない（読み上げの声を拾ったものかもしれないため）
      if (me !== rec || speaking) {
        dlog(`結果を使わない（${me !== rec ? '古い聞き取り' : '読み上げ中'}）`);
        return;
      }
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) {
          clearTimeout(stableTimer);
          lastInterim = '';
          if (done.has(i)) continue;
          dlog(`確定「${r[0].transcript}」`);
          done.add(i);
          const full = Array.from(r).map((a) => a.transcript.trim()).filter(Boolean);
          // つなげて送ってくるのは Android だけ。iPhone で同じ数字を続けて言ったときに消さないように、Android のときだけ取り出す
          const alts = IS_ANDROID ? full.map((t) => newPart(t, prevFinal)).filter(Boolean) : full;
          if (full.length) prevFinal = full[0];
          if (alts.length && session && !isRepeat(alts[0])) handleAlternatives(alts);
        } else {
          interim += r[0].transcript;
        }
      }
      if (interim) $('heard').textContent = interim + ' …';
      // 数字だけの途中の文字なら、変わらないまま EARLY_STOP_MS たったところで止めて確定させる。
      // 言葉（「メモ …」「タグ落ち」など）は言いかけで切れると困るので、ふつうに確定を待つ
      if (EARLY_STOP && interim.trim() !== lastInterim) {
        lastInterim = interim.trim();
        if (lastInterim) dlog(`途中「${lastInterim}」`);
        clearTimeout(stableTimer);
        const tk = lastInterim ? P.tokenize(lastInterim) : [];
        if (tk.length && tk.every((t) => t.type === 'num')) {
          stableTimer = setTimeout(() => { dlog('0.5秒変わらないので確定させる'); try { me.stop(); } catch (err) { /* 何もしない */ } }, EARLY_STOP_MS);
        }
      }
    };
    // 時刻表示：マイクが実際に音を拾い始めた・声が聞こえた時刻（iPhone は始まってから音を拾うまでが遅いことがある）
    if (DEBUG) {
      rec.onaudiostart = () => dlog('マイクが音を拾い始めた');
      rec.onspeechstart = () => dlog('声が聞こえた');
    }
    rec.onerror = (e) => {
      dlog(`聞き取りのエラー（${e.error}）`);
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        wantListen = false;
        // iPhone の Safari の音声認識は、iPhone の「音声入力」を借りている。Safari でマイクを許可していても、
        // 音声入力が切られていると使えない（前は「マイクを許可して」とだけ出していたので、原因が分からなかった）
        const msg = IS_IOS
          ? '聞き取りを始められません。次を確かめてください。① 設定 →「一般」→「キーボード」→「音声入力」をオン　② 設定 →「プライバシーとセキュリティ」→「音声認識」で Safari をオン　③ Safari のマイクを「許可」　④ スクリーンタイムで「Siri と音声入力」が止められていないか。変えたら、Safari のタブを閉じて開き直してください'
          : e.error === 'service-not-allowed'
            ? 'この端末・ブラウザでは音声認識が使えません。Android とパソコンは Chrome で開いてください'
            : 'マイクが使えません。ブラウザの設定でマイクを「許可」にしてください';
        showBanner(`${msg}（${e.error}）`, 'bad');
      } else if (e.error === 'network') {
        showBanner('音声認識にはインターネット接続が必要です', 'bad');
      } else if (e.error === 'audio-capture') {
        wantListen = false;
        showBanner('マイクが見つかりません', 'bad');
      }
    };
    rec.onend = () => {
      dlog(me !== rec ? '聞き取り終了（古い聞き取り）' : '聞き取り終了');
      clearTimeout(stableTimer);
      if (me !== rec) return; // 古い聞き取りが終わっただけ（今の聞き取りの状態は変えない）
      running = false;
      renderMic();
      // 黙っていると止まるので、聞き取り中のあいだは自動でつなぎ直す
      if (wantListen && !speaking) setTimeout(startRec, 150);
    };
    try {
      rec.start();
    } catch (e) {
      running = false;
    }
  }

  // 前に確定した文字を頭に含んでいたら、その後ろだけを返す（「555」のあとの「555555」→「555」）
  function newPart(text, prev) {
    const strip = (x) => x.replace(/\s/g, '');
    const a = strip(text);
    const b = strip(prev);
    if (!b || a === b || !a.startsWith(b)) return a === b ? '' : text;
    return a.slice(b.length);
  }

  // 同じ文字が1秒以内に続けて届いたら、二重に届いたものとみなす
  let lastHeard = { text: '', at: 0 };
  function isRepeat(text) {
    const t = text.replace(/\s/g, '');
    const now = Date.now();
    const rep = t === lastHeard.text && now - lastHeard.at < 1000;
    lastHeard = { text: t, at: now };
    return rep;
  }

  function startListening() {
    wantListen = true;
    unlockAudio();
    startRec();
    renderMic();
  }
  function stopListening() {
    wantListen = false;
    if (rec) try { rec.abort(); } catch (e) { /* 何もしない */ }
    renderMic();
  }
  function renderMic() {
    const b = $('btnMic');
    b.classList.toggle('on', wantListen);
    b.textContent = wantListen ? '■ 聞き取り中（押すと止める）' : '🎤 聞き取り開始';
  }
  $('btnMic').addEventListener('click', () => (wantListen ? stopListening() : startListening()));

  // ---------- 画面を消さない ----------
  // 測定画面を開いているあいだは、聞き取りを止めていても画面が暗くならないようにする。
  // 1. ブラウザの Screen Wake Lock を使う（端末が勝手に外したら取り直す）
  // 2. それが使えない・失敗したときは、見えない無音の動画を流し続ける（動画の再生中は画面が消えない）
  //    iPhone で「ホーム画面に追加」して開いたときは、Wake Lock が効かないことがある（iOS 18.4 より前）ので、こちらを使う
  // 3. 10秒ごとに点検して、外れていたら取り直す
  // ⚠ 動画は Wake Lock が効かないときだけ使う。iPhone で動画を流し続けると、ピッという音も読み上げも出なくなる
  //    （2026-11-06 版で iPhone は常に動画も流すようにしたら、音が全部出なくなった）。読み上げのあいだも動画は止める
  const IOS_HOME_APP = window.navigator.standalone === true;
  let wakeLock = null;
  let wantAwake = false;
  let awakeVideo = null;
  let awakeTimer = null;

  async function keepAwake() {
    wantAwake = true;
    if (!awakeTimer) awakeTimer = setInterval(checkAwake, 10000);
    if (document.visibilityState !== 'visible') return;
    let locked = false;
    if ('wakeLock' in navigator && !IOS_HOME_APP) {
      if (wakeLock && !wakeLock.released) {
        locked = true;
      } else {
        try {
          const lock = await navigator.wakeLock.request('screen');
          wakeLock = lock;
          lock.addEventListener('release', () => {
            if (wakeLock === lock) wakeLock = null;
            if (wantAwake && document.visibilityState === 'visible') setTimeout(keepAwake, 500);
          });
          locked = true;
        } catch (e) {
          wakeLock = null;
        }
      }
    }
    if (locked) {
      if (awakeVideo) awakeVideo.pause();
      return renderAwake('lock');
    }
    if (speaking) return; // 読み上げ中は動画を流さない（終わったら流す）
    renderAwake((await playAwakeVideo()) ? 'video' : 'fail');
  }

  // 10秒ごとに、Wake Lock が外れていないか・動画が止まっていないかを見て、取り直す
  function checkAwake() {
    if (!wantAwake) {
      clearInterval(awakeTimer);
      awakeTimer = null;
      return;
    }
    if (document.visibilityState !== 'visible') return;
    const lockLost = 'wakeLock' in navigator && !IOS_HOME_APP && (!wakeLock || wakeLock.released);
    const videoStopped = awakeMode === 'video' && !speaking && (!awakeVideo || awakeVideo.paused);
    if (lockLost || videoStopped || awakeMode === 'fail') keepAwake();
  }

  function playAwakeVideo() {
    const media = window.NOSLEEP_MEDIA;
    if (!media) return Promise.resolve(false);
    if (!awakeVideo) {
      const v = document.createElement('video');
      v.muted = true; // 音を出さない（マイクや読み上げとぶつからないように）
      v.setAttribute('muted', '');
      v.setAttribute('playsinline', '');
      v.setAttribute('aria-hidden', 'true');
      v.style.cssText = 'position:fixed;left:0;bottom:0;width:1px;height:1px;opacity:0.01;pointer-events:none;';
      for (const [type, src] of [['webm', media.webm], ['mp4', media.mp4]]) {
        const el = document.createElement('source');
        el.src = src;
        el.type = 'video/' + type;
        v.appendChild(el);
      }
      // webm は短いのでくり返す。mp4 は最後まで行かないように途中へ戻す（NoSleep.js と同じやり方）
      v.addEventListener('loadedmetadata', () => {
        if (v.duration <= 1) v.loop = true;
        else v.addEventListener('timeupdate', () => { if (v.currentTime > 0.5) v.currentTime = Math.random(); });
      });
      // 動画で画面を保っているときに端末が動画を止めたら、流し直す（読み上げ中は流さない）
      v.addEventListener('pause', () => {
        if (wantAwake && !speaking && document.visibilityState === 'visible' && awakeMode === 'video') {
          setTimeout(() => { if (wantAwake && !speaking && awakeMode === 'video' && v.paused) v.play().catch(() => {}); }, 300);
        }
      });
      document.body.appendChild(v);
      awakeVideo = v;
    }
    const pr = awakeVideo.play();
    return (pr && pr.then ? pr : Promise.resolve()).then(() => true).catch(() => false);
  }

  function allowSleep() {
    wantAwake = false;
    if (awakeTimer) clearInterval(awakeTimer);
    awakeTimer = null;
    if (wakeLock) wakeLock.release().catch(() => {});
    wakeLock = null;
    if (awakeVideo) awakeVideo.pause();
    renderAwake('');
  }

  // 右上に「☀ 画面ON」を出す。できなかったときは測定画面に注意を出す
  let awakeMode = '';
  function renderAwake(mode) {
    awakeMode = mode;
    // どの方法で保っているかも出す（L = Wake Lock、V = 動画）。iPhone で暗くなったときに、どちらが効いていないか見分けるため
    const label = { lock: '☀ 画面ON L', video: '☀ 画面ON V' }[mode];
    $('awakeState').hidden = !label;
    if (label) $('awakeState').textContent = label;
    const note = mode === 'fail'
      ? '画面が暗くならないようにできませんでした（省電力モードでは使えないことがあります）。画面をタップすると、もう一度試します。直らなければ、端末の設定で自動ロックまでの時間を長くしてください'
      : '';
    $('awakeNote').textContent = note;
    $('awakeNote').hidden = !note;
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && wantAwake) keepAwake();
  });
  // うまくいっていないときは、画面に触ったときに取り直す（動画の再生は、画面に触ったときのほうが通りやすい）
  $('measure').addEventListener('pointerdown', () => {
    if (wantAwake && (awakeMode === 'fail' || awakeMode === '' || (awakeMode === 'video' && awakeVideo && awakeVideo.paused))) keepAwake();
  });

  // ---------- 読み上げと音 ----------
  // 読み上げ中は認識を止める（自分の声を数字として拾わないように）
  let speakGuard = null;
  // 読み上げ中の文を持っておく。パソコンの Chrome は、持っていないと途中で片付けてしまい、
  // 読み上げが終わった合図（onend）が届かず、聞き取りの再開が念のための待ち時間まで遅れる
  let speakingUtterance = null;
  function speak(text) {
    if (!('speechSynthesis' in window) || !text) return;
    speaking = true;
    // 始めたばかりで、まだ始まっていない聞き取りも止める（前は動いているときだけ止めていた）
    if (rec && !TTS_KEEPREC) {
      if (running) dlog('読み上げのため聞き取りを止める');
      try { rec.abort(); } catch (e) { /* 何もしない */ }
    }
    // 動画が流れていると、iPhone では読み上げの声が出ないので止めておく
    if (awakeVideo && !awakeVideo.paused) awakeVideo.pause();
    const u = new SpeechSynthesisUtterance(text);
    speakingUtterance = u;
    u.lang = 'ja-JP';
    u.rate = 1.15;
    dlog(`読み上げ開始「${text}」（画面ON ${awakeMode || 'なし'}${awakeVideo ? (awakeVideo.paused ? '・動画停止' : '・動画再生中') : ''}${TTS_OPT[0] ? '・tts=' + TTS_OPT.join(',') : ''}）`);
    const tStart = performance.now();
    let tVoice = null; // 実際に読み進めた最初の時刻（「読み上げ中 ○文字目」の最初）
    const finish = (why) => {
      // 次の読み上げに取り消された文の「終わった・エラー」の知らせは無視する。
      // 前は、この知らせで次の文の読み上げ中に聞き取りが始まり、読み上げの声（「体重、取り消し」）を拾って取り消しが続いた
      if (speakingUtterance !== u) return;
      clearInterval(speakGuard);
      if (!speaking) return;
      dlog(`読み上げ終了（${why}）`);
      if (DEBUG) {
        const sec = (t) => (t === null ? '―' : ((t - tStart) / 1000).toFixed(1) + '秒');
        dbgSummary.push(`${(tStart / 1000).toFixed(0)}秒〜 声まで ${sec(tVoice)} / 終わりまで ${sec(performance.now())}（${why}）「${text.slice(0, 14)}${text.length > 14 ? '…' : ''}」`);
      }
      speaking = false;
      speakingUtterance = null;
      renderMic();
      if (TTS_KEEPREC && rec && running) {
        // 聞き取りを止めずに読み上げたので、読み上げの声を拾った途中の結果ごと捨てて始め直す（終わったら自動でつなぎ直す）
        dlog('読み上げが終わったので聞き取りを始め直す');
        try { rec.abort(); } catch (e) { /* 何もしない */ }
      } else if (wantListen) startRec();
      if (wantAwake && awakeMode === 'video') keepAwake();
    };
    // 時刻表示：声が実際に出始めた時刻・読んでいる場所（iPhone で「終わった」の合図が遅れる原因を調べるため）
    if (DEBUG) {
      u.onstart = () => dlog('読み上げの声が出始めた');
      u.onboundary = (e) => {
        if (tVoice === null) tVoice = performance.now();
        dlog(`読み上げ中 ${e.charIndex}文字目`);
      };
    }
    u.onend = () => finish('合図あり');
    u.onerror = () => finish('エラー');
    // 合図が来なくても、読み上げが実際に止まったら聞き取りを再開する（0.25 秒ごとに見る。前は一律 8 秒待っていた）。
    // 時間で決めると、読み上げの途中で聞き取りが始まり、読み上げの声を数字として拾うおそれがあるので、止まったことを確かめる
    clearInterval(speakGuard);
    const t0 = Date.now();
    speakGuard = setInterval(() => {
      const past = Date.now() - t0;
      // 時刻表示：読み上げが長引いているときは、1秒ごとにブラウザの状態を出す
      if (DEBUG && past > 2000 && past % 1000 < 250) dlog(`読み上げ待ち ${(past / 1000).toFixed(0)}秒（speaking=${speechSynthesis.speaking} pending=${speechSynthesis.pending}）`);
      if (past > 600 && !speechSynthesis.speaking && !speechSynthesis.pending) finish('合図なし・読み上げが止まった');
      else if (past > 15000) finish('時間切れ');
    }, 250);
    if (!TTS_NOCANCEL || speechSynthesis.speaking || speechSynthesis.pending) speechSynthesis.cancel();
    speechSynthesis.speak(u);
  }

  let audioCtx = null;
  function unlockAudio() {
    try {
      if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === 'suspended') audioCtx.resume();
      // iPhone は最初の読み上げをボタン操作の中で行わないと、あとで声が出ない
      if ('speechSynthesis' in window && !unlockAudio.done) {
        const u = new SpeechSynthesisUtterance(' ');
        u.volume = 0;
        speechSynthesis.speak(u);
        unlockAudio.done = true;
      }
    } catch (e) { /* 何もしない */ }
  }
  function beep(kind) {
    if (!audioCtx) return;
    // iPhone はほかの音（動画など）が鳴ると、音の出口を止める（interrupted）ことがあるので、鳴らす前に戻す
    if (audioCtx.state !== 'running') audioCtx.resume().catch(() => {});
    const tones = { ok: [[1200, 0.07]], commit: [[880, 0.08], [1320, 0.12]], bad: [[300, 0.18], [220, 0.25]] }[kind];
    let t = audioCtx.currentTime;
    for (const [freq, dur] of tones) {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.frequency.value = freq;
      o.type = kind === 'bad' ? 'square' : 'sine';
      g.gain.setValueAtTime(0.25, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + dur);
      o.connect(g).connect(audioCtx.destination);
      o.start(t);
      o.stop(t + dur);
      t += dur + 0.03;
    }
  }

  // ---------- スプレッドシートへの送信 ----------
  // GAS へは text/plain で送る（CORS の事前確認が要らない形）
  async function callGas(body) {
    try {
      const res = await fetch(GAS_URL, { method: 'POST', body: JSON.stringify(Object.assign({ password }, body)) });
      const data = await res.json();
      if (!data.success) {
        // パスワードが変わったときは入れ直してもらう（記録は端末に残っている）
        if (data.authError && body.action !== 'login') requireLogin('パスワードを入れ直してください（記録は端末に残っています）');
        return { ok: false, msg: data.msg || '失敗しました', data };
      }
      return { ok: true, data };
    } catch (e) {
      return { ok: false, msg: navigator.onLine === false ? 'インターネットにつながっていません' : '送信先に届きません' };
    }
  }

  const syncing = new Set();
  const syncError = {};
  let syncTimer = null;

  function payload(s) {
    const { head, rows } = C.toTable(s);
    // 番号・選択・文字の列は、文字として書く（001 が 1 にならないように）
    const textCols = s.fields.map((f, i) => (f.type === 'number' ? -1 : 4 + i)).filter((i) => i >= 0);
    return { id: s.id, meta: s.meta, head, rows, textCols };
  }

  async function syncSession(s) {
    if (syncing.has(s.id)) return { ok: false, msg: '送信中です' };
    if (s.rev === s.syncedRev) return { ok: true };
    syncing.add(s.id);
    renderSync();
    const rev = s.rev;
    const r = await callGas({ action: 'save', session: payload(s) });
    syncing.delete(s.id);
    // 送っているあいだに測定画面で変わっているかもしれないので、最新のものに書き込む
    // 送っているあいだに、はじめの画面で消されていたら、保存し直さない（前は消した記録が生き返った）
    const target = session && session.id === s.id ? session : loadSession(s.id);
    if (!target) {
      renderSync();
      return r;
    }
    if (r.ok) {
      target.syncedRev = Math.max(target.syncedRev, rev);
      target.sheetUrl = r.data.sheetUrl;
      delete syncError[s.id];
      saveSession(target);
    } else {
      syncError[s.id] = r.msg;
    }
    renderSync();
    // はじめの画面を開いていれば描き直す（前は、測定画面から戻ったあとの送信が終わっても「未送信」のままだった）
    if (!$('home').hidden) renderHome();
    if (session && session.id === s.id && session.rev !== session.syncedRev) scheduleSync(r.ok ? 1000 : 20000);
    return r;
  }

  function scheduleSync(delay) {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => { if (session) syncSession(session); }, delay || 4000);
  }

  function renderSync() {
    if (!session) return;
    const el = $('syncState');
    const err = syncError[session.id];
    el.classList.toggle('err', !!err && session.rev !== session.syncedRev);
    if (syncing.has(session.id)) el.textContent = '送信中…';
    else if (session.rev === session.syncedRev) el.textContent = session.syncedRev ? '✓ 送信済み' : '✓';
    else if (err) el.textContent = '未送信（' + err + '）';
    else el.textContent = '未送信';
  }
  window.addEventListener('online', () => { if (session) scheduleSync(500); });

  function downloadCsv(s) {
    const blob = new Blob(['﻿' + C.toCsv(s)], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${s.meta.date}_${(s.meta.name || '記録').replace(/[\\/:*?"<>|\s]+/g, '_')}.csv`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }

  // ---------- はじめ ----------
  $('srWarn').hidden = !!SR;
  $('appVersion').textContent = (APP_VERSION ? '版 ' + APP_VERSION : '') + (IS_DEV ? '（試し用）' : '');
  if (IS_DEV) document.title = '【試し】' + document.title;
  if (password) goFirst('home');
  else go('login');
  // テストから触れるように
  window.__vm = { runText, handleAlternatives, get session() { return session; } };
})();
