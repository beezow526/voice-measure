// 測定の記録（セッション）を進める処理。画面や音声認識には触らない。
// ブラウザでは window.VoiceCore、node（テスト）では module.exports で使う。
(function (root) {
  'use strict';

  const P = typeof module !== 'undefined' && module.exports ? require('./parse.js') : root.VoiceParse;

  // 項目のひな形（記録を始めるときに選ぶ）
  const PRESET_FIELDS = [
    { key: 'id', label: '識別番号', type: 'id', aliases: ['番号', 'ばんごう', 'id', 'あいでぃー', '識別'] },
    {
      key: 'sex', label: '性別', type: 'choice', aliases: ['せいべつ'],
      options: [
        // 「おす」は「押す」「押忍」「お酢」などと書かれやすいので、それも雄とみなす（ほかの聞き間違いが見つかったらここに足す）
        { label: 'オス', aliases: ['おす', '雄', '♂', 'おとこ', '押す', '押忍', 'おっす', 'おーす', 'お酢', '推す', '牡'] },
        { label: 'メス', aliases: ['めす', '雌', '♀', 'おんな'] },
        { label: '不明', aliases: ['ふめい', 'わからない', 'わかんない'] },
      ],
    },
    { key: 'tl', label: '全長', type: 'number', unit: 'cm', kind: 'length', aliases: ['ぜんちょう'] },
    { key: 'sl', label: '体長', type: 'number', unit: 'cm', kind: 'length', aliases: ['たいちょう'] },
    { key: 'fl', label: '尾叉長', type: 'number', unit: 'cm', kind: 'length', aliases: ['びさちょう', '尾さ長'] },
    { key: 'bw', label: '体重', type: 'number', unit: 'g', kind: 'weight', aliases: ['たいじゅう'] },
  ];

  const MIN_ROWS_FOR_CHECK = 5;  // これより少ないうちは外れ値を調べない
  const VALUE_RATIO = 2.5;       // 中央値の 2.5 倍より大きい・1/2.5 より小さい値は要確認
  const K_RATIO = 1.35;
  const MERGE_MS = 1500;         // 値が入ってからこの時間内に届いた続き（「300」→「12」、「25」→「点3」）は1つの数字にまとめる
  const MAX_NUMBER = 1e6;        // これ以上の数値は、聞き取りの重なりとみなして入れない          // 肥満度（体重 / 長さ^3）が中央値の 1.35 倍・1/1.35 を超えたら要確認

  function newSession(meta, fields, options) {
    return {
      id: 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      createdAt: new Date().toISOString(),
      meta: Object.assign({ date: '', name: '', measurer: '' }, meta),
      fields: fields.map((f) => Object.assign({}, f)),
      options: Object.assign({ readback: true, check: true }, options),
      rows: [],
      current: emptyFish(1),
      pending: false,  // 全部の項目が埋まり、確定を待っている（続きの数字が来るかもしれないので少し待つ）
      lastSet: null,   // 声で最後に入れた値 { no, key, at }（続きをまとめるのに使う）
      rev: 0,
      syncedRev: 0,
      finished: false,
    };
  }

  function emptyFish(no) {
    return { no, values: {}, order: [], memo: '' };
  }

  function isFilled(fish, key) {
    return Object.prototype.hasOwnProperty.call(fish.values, key);
  }

  function nextField(session, fish) {
    const f = fish || session.current;
    return session.fields.find((fd) => !isFilled(f, fd.key)) || null;
  }

  function touch(session) {
    session.rev += 1;
  }

  function median(arr) {
    if (!arr.length) return null;
    const s = arr.slice().sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  // それまでの魚と比べて、おかしそうな値を探す（聞き間違い・けた違いの検出）
  function checkRow(session, row, others) {
    const flags = [];
    if (!session.options.check) return flags;
    const prev = others || session.rows.filter((r) => r.no !== row.no);
    const num = (r, key) => (typeof r.values[key] === 'number' ? r.values[key] : null);

    for (const f of session.fields.filter((fd) => fd.type === 'number')) {
      const v = num(row, f.key);
      if (v === null) continue;
      const vals = prev.map((r) => num(r, f.key)).filter((x) => x !== null && x > 0);
      if (vals.length < MIN_ROWS_FOR_CHECK) continue;
      const med = median(vals);
      if (v > med * VALUE_RATIO) flags.push(`${f.label}が大きすぎ？`);
      else if (v < med / VALUE_RATIO) flags.push(`${f.label}が小さすぎ？`);
    }

    const lf = session.fields.find((fd) => fd.kind === 'length');
    const wf = session.fields.find((fd) => fd.kind === 'weight');
    if (lf && wf && flags.length === 0) {
      const k = (r) => {
        const l = num(r, lf.key);
        const w = num(r, wf.key);
        return l > 0 && w > 0 ? w / (l * l * l) : null;
      };
      const kv = k(row);
      const ks = prev.map(k).filter((x) => x !== null);
      if (kv !== null && ks.length >= MIN_ROWS_FOR_CHECK) {
        const med = median(ks);
        if (kv > med * K_RATIO) flags.push(`${lf.label}のわりに${wf.label}が重すぎ？`);
        else if (kv < med / K_RATIO) flags.push(`${lf.label}のわりに${wf.label}が軽すぎ？`);
      }
    }
    return flags;
  }

  function setValue(session, key, value) {
    const cur = session.current;
    cur.values[key] = value;
    cur.order = cur.order.filter((k) => k !== key).concat(key);
    session.lastSet = nowMs === null ? null : { no: cur.no, key, at: nowMs };
    touch(session);
    // 識別番号が、同じ記録の前の魚と同じなら、すぐ知らせる（applyUtterance が出来事に足す）
    const f = session.fields.find((fd) => fd.key === key);
    if (dupHits && f && f.type === 'id') {
      const nos = findDuplicates(session, key, value, cur.no);
      if (nos.length) dupHits.push({ type: 'duplicate', no: cur.no, key, label: f.label, value, dupNos: nos });
    }
  }

  // 識別番号の重複：同じ記録（＝同じスプレッドシート）の中で、同じ番号の魚の No. を返す。
  // 空欄と「タグ落ち」は重複とみなさない。
  // 番号は書かれた文字がまったく同じときだけ重複とみなす（「217」と「0217」「6217」は別の番号。頭の 0 も番号の一部）。
  // 英字の大文字・小文字だけはそろえる（声で入れると大文字になるが、手で「a12」と入れることがあるため）
  function sameId(a, b) {
    return String(a).trim().toUpperCase() === String(b).trim().toUpperCase();
  }
  function findDuplicates(session, key, value, exceptNo) {
    if (value === '' || value === null || value === undefined || value === TAG_LOST) return [];
    return session.rows
      .filter((r) => r.no !== exceptNo && r.values[key] !== '' && r.values[key] !== undefined && r.values[key] !== TAG_LOST && sameId(r.values[key], value))
      .map((r) => r.no);
  }
  // 確定した行に付ける「要確認」の印（例：「識別番号がNo.1と重複」）
  function duplicateFlags(session, row) {
    return session.fields.filter((f) => f.type === 'id').flatMap((f) => {
      const nos = findDuplicates(session, f.key, row.values[f.key], row.no);
      return nos.length ? [`${f.label}がNo.${nos.join('・')}と重複`] : [];
    });
  }
  const isDupFlag = (s) => /^.+がNo\.[\d・]+と重複$/.test(s);
  // すべての行の重複の印を付け直す（外れ値の印はそのまま）。
  // 重複は両方の魚に付ける（No.1 と No.5 が同じなら、No.1 には「No.5と重複」、No.5 には「No.1と重複」）。
  // 行を消した・直した・取り消したときも呼ぶ（前は、相手の行を消しても「No.1と重複」が残った）
  function refreshDuplicateFlags(session) {
    for (const r of session.rows) {
      r.flags = duplicateFlags(session, r).concat((r.flags || []).filter((s) => !isDupFlag(s)));
    }
  }

  // 全部の項目が埋まったら1尾分として確定し、次の魚に進む。
  // 声で入れたとき（時刻あり）は、すぐには確定せず「確定待ち」にする（話の途中の間で数字が分かれることがあるため）
  function commitIfComplete(session, events) {
    if (nextField(session)) return;
    if (nowMs === null) {
      commit(session, events);
    } else {
      session.pending = true;
      events.push({ type: 'pending', no: session.current.no });
    }
  }

  // 確定待ちの魚を確定する（画面が MERGE_MS 待ってから呼ぶ）
  function flushPending(session) {
    const events = [];
    if (session.pending) commit(session, events);
    return events;
  }

  // 直前の数値の続きなら、つなげた数値を返す（例：300 と「12」→ 312、25 と「点3」→ 25.3）
  function mergeNumber(prev, raw) {
    if (typeof prev !== 'number' || !Number.isInteger(prev) || prev <= 0) return null;
    const s = P.normalize(raw).replace(/\s/g, '');
    const dec = s.match(/^(?:点|てん|\.)(.+)$/);
    const tokens = P.tokenize(dec ? dec[1] : raw);
    if (tokens.length !== 1 || tokens[0].type !== 'num' || !/^\d+$/.test(tokens[0].text)) return null;
    if (dec) return Number(`${prev}.${tokens[0].text}`);
    const n = tokens[0].value;
    let zeros = 0;
    for (let x = prev; x % 10 === 0; x /= 10) zeros++;
    return n > 0 && n < Math.pow(10, zeros) ? prev + n : null;
  }

  // 1けたの数字の続きなら、つなげた数値を返す（例：「3」→「5.3」で 35.3、「3」→「十五点三」で 35.3）。
  // 話の途中の間で「35.3」が「3」と「5.3」に分かれて届くため。
  // 長さ・重さの項目だけ。それまでの魚と比べて1けたがふつうの値（稚魚など）なら、つながない
  function joinDigit(session, field, prev, raw) {
    if (field.kind !== 'length' && field.kind !== 'weight') return null;
    if (!Number.isInteger(prev) || prev < 1 || prev > 9) return null;
    const tokens = P.tokenize(raw);
    if (tokens.length !== 1 || tokens[0].type !== 'num' || tokens[0].unit) return null;
    const n = tokens[0].value;
    const s = P.normalize(raw).replace(/\s/g, '');
    let v = null;
    if (/^(?:十|じゅう|じゅっ|じっ)/.test(s)) {
      if (n >= 10 && n < 20) v = Math.round((prev * 10 + n - 10) * 1e6) / 1e6; // 「さん」+「じゅうごてんさん」
    } else if (/^\d(?:\.\d+)?$/.test(tokens[0].text)) {
      v = Number(`${prev}${tokens[0].text}`); // 「3」+「5.3」
    }
    if (v === null) return null;
    return joinPlausible(session, field, prev, v) ? v : null;
  }

  // 1けたの数字と続きをつないでよいか。
  // 1尾でも前の記録があれば、それと比べる（稚魚の記録で「4」→「1.2」（体長 4・体重 1.2）をつながないように）。
  // 1尾目は比べる相手がないのでつなぐ（確定後の読み上げで気づいたら「とりけし」で直す）
  function joinPlausible(session, field, prev, v) {
    const others = session.rows.map((r) => r.values[field.key]).filter((x) => typeof x === 'number' && x > 0);
    if (!others.length) return true;
    const med = median(others);
    const normal = (x) => x <= med * VALUE_RATIO && x >= med / VALUE_RATIO;
    return !normal(prev) && normal(v);
  }

  // 1回の聞き取りの中で「2 8.5」のように分かれた数字をつなぐ（28.5）。
  // iPhone は「にーはちてんご」を「2 8.5」と書くことがある（「にじゅうはちてんご」なら 28.5 になる）。
  // 別々に届いたとき（「2」→「8.5」）の joinDigit と同じ決まり：長さ・重さの項目だけ、1けた＋1けた（小数あり）だけ。
  // 「654.5」が「65 4.5」と分かれることもある（体重で起きた）。2けた以上＋「1けた.小数」は、前の魚がいて、
  // くらべて「65 では小さすぎ、654.5 なら普通」のときだけつなぐ（1尾目は「25 3.5」（体長 25・体重 3.5）と見分けられない）
  const DASH = /^[ー\-‐−–—―~〜・]+$/;
  function joinSplitDigit(session, field, tokens, i) {
    if (field.type !== 'number' || (field.kind !== 'length' && field.kind !== 'weight')) return null;
    let j = i;
    while (j < tokens.length && tokens[j].type !== 'num') j++;
    const a = tokens[j];
    if (!a || a.unit || !/^\d+$/.test(a.text)) return null;
    const multi = a.text.length > 1;
    let k = j + 1;
    while (k < tokens.length && tokens[k].type === 'word' && DASH.test(tokens[k].text)) k++;
    const b = tokens[k];
    if (!b || b.type !== 'num' || !(multi ? /^\d\.\d+$/ : /^\d(?:\.\d+)?$/).test(b.text)) return null;
    const v = P.convertUnit(Number(`${a.text}${b.text}`), b.unit, field.unit);
    const joined = { value: v, next: k + 1 };
    if (multi && !session.rows.some((r) => typeof r.values[field.key] === 'number' && r.values[field.key] > 0)) {
      // 1尾目（くらべる魚がいない）でも、次のときはつなぐ（2026-12-26 の iPhone の記録で起きた）
      const rest = session.fields.filter((fd) => fd.key !== field.key && !isFilled(session.current, fd.key));
      // ・この魚の最後の項目（「42 6.5」の 6.5 は、次の魚の識別番号にはなりえない。分けると「続きは入っていません」がくり返される）
      if (!rest.length) return joined;
      // ・次の項目が同じ種類（全長→体長）で、後ろの数字が小さすぎる（「48 2.5」で体長 2.5 は全長 48 にくらべてありえない）
      if (rest[0].kind === field.kind && b.value < a.value / VALUE_RATIO) return joined;
      return null;
    }
    return joinPlausible(session, field, a.value, v) ? joined : null;
  }

  function tryMerge(session, raw, events) {
    const last = session.lastSet;
    const cur = session.current;
    if (nowMs === null || !last || nowMs - last.at > MERGE_MS) return false;
    if (last.no !== cur.no || cur.order[cur.order.length - 1] !== last.key) return false;
    const field = session.fields.find((f) => f.key === last.key);
    if (!field || field.type !== 'number') return false;
    let v = mergeNumber(cur.values[last.key], raw);
    if (v === null) v = joinDigit(session, field, cur.values[last.key], raw);
    if (v === null) return false;
    cur.values[last.key] = v;
    last.at = nowMs;
    touch(session);
    events.push({ type: 'set', key: field.key, label: field.label, value: v, merged: true });
    return true;
  }

  function commit(session, events) {
    const cur = session.current;
    const row = {
      no: cur.no,
      values: Object.assign({}, cur.values),
      order: cur.order.slice(),
      memo: cur.memo,
      time: new Date().toISOString(),
    };
    for (const f of session.fields) if (!isFilled(row, f.key)) row.values[f.key] = '';
    row.flags = checkRow(session, row);
    session.rows.push(row);
    refreshDuplicateFlags(session);
    session.current = emptyFish(nextNo(session));
    session.pending = false;
    session.lastSet = null;
    touch(session);
    events.push({ type: 'commit', row });
  }

  function nextNo(session) {
    return session.rows.reduce((m, r) => Math.max(m, r.no), 0) + 1;
  }

  // 項目1つ分を、話した言葉の並びから取り出す
  function consume(field, tokens, i) {
    if (field.type === 'number') {
      let j = i;
      while (j < tokens.length && tokens[j].type !== 'num') j++;
      if (j >= tokens.length) return null;
      const t = tokens[j];
      const value = P.convertUnit(t.value, t.unit, field.unit);
      if (value >= MAX_NUMBER) return null;
      return { value, next: j + 1 };
    }
    if (field.type === 'choice') {
      const t = tokens[i];
      if (!t || t.type !== 'word') return null;
      const v = P.matchOption(t.text, field.options || []);
      return v === null ? null : { value: v, next: i + 1 };
    }
    if (field.type === 'id') return consumeId(tokens, i);
    return null;
  }

  // 識別番号に入れるのは「番号（123・A12）」か「タグ落ち」だけ。
  // 「ー」「-」「えー」のような、聞き取りに混ざった記号や言いよどみは飛ばす（前は、これがそのまま識別番号に入っていた）
  const TAG_LOST = 'タグ落ち';
  const FILLER = /^(?:[ー\-‐−–—―~〜・]+|[えあんう]+ー*(?:と|っと)?|ええと|えっと|あの+ー*|その+ー*|うーん)$/;
  // 「タグ落ち」は、地名や名字に聞き間違えられやすい（「田子内」「田子越智」「たごうち」「タコ落ち」など）ので、
  // 「た(ぐ/ご/こ) ＋ (おち/うち/越智/内/落ち)」の形はタグ落ちとみなす。聞き間違えにくい「ロスト」「番号なし」でもよい。
  // 識別番号で言うのは「番号」か「タグ落ち」だけなので、取り違えはまず起きない。ほかの聞き間違いが見つかったら、ここに足す
  const TAG_HEAD = '(?:たぐ|たっぐ|だぐ|たご|たこ|tag|田子|田後|田古|多胡|多古|多呉|蛸|凧)';
  const TAG_TAIL = '(?:落ち|落|おち|おっち|越智|越|うち|内|打ち|討ち|なし|無し|ない|無い|ろす|脱落)';
  const TAG_LOST_RE = new RegExp(`^(?:${TAG_HEAD}${TAG_TAIL}|ろすと|番号(?:なし|無し)|ばんごう(?:なし|無し))`);
  const isTagLost = (s) => TAG_LOST_RE.test(s);

  function consumeId(tokens, i) {
    while (i < tokens.length && tokens[i].type === 'word' && FILLER.test(tokens[i].text)) i++;
    const t = tokens[i];
    if (!t) return null;
    if (t.type === 'num') {
      // 「ぜろ」「にひゃくじゅうなな」のように、頭の 0 だけが分かれて聞き取られたら、つなげる（0217）
      const nx = tokens[i + 1];
      if (/^0+$/.test(t.text) && nx && nx.type === 'num' && /^\d{2,}$/.test(nx.text)) return { value: t.text + nx.text, next: i + 2 };
      // 「1 2 3」のように1けたずつ間があいて聞き取られたら、1つの番号にまとめる
      if (/^\d$/.test(t.text)) {
        let j = i;
        let digits = '';
        while (j < tokens.length && tokens[j].type === 'num' && /^\d$/.test(tokens[j].text)) digits += tokens[j++].text;
        if (digits.length >= 2) return { value: digits, next: j };
      }
      return /^\d+$/.test(t.text) ? { value: t.text, next: i + 1 } : null;
    }
    // 「タグ落ち」「タグなし」など（「タグ」「落ち」と分かれて聞き取られたときも）
    const two = tokens[i + 1] && tokens[i + 1].type === 'word' ? t.text + tokens[i + 1].text : null;
    if (isTagLost(t.text)) return { value: TAG_LOST, next: i + 1 };
    if (two && isTagLost(two)) return { value: TAG_LOST, next: i + 2 };
    // 「A」「12」のように英字と数字に分かれたら1つにする。「A12」のようにつながっていればそのまま
    if (/^[a-z]{1,3}$/.test(t.text) && tokens[i + 1] && tokens[i + 1].type === 'num') {
      return { value: (t.text + tokens[i + 1].text).toUpperCase(), next: i + 2 };
    }
    if (/^[a-z0-9-]+$/.test(t.text) && /\d/.test(t.text)) return { value: t.text.toUpperCase(), next: i + 1 };
    return null;
  }

  // 「体重 312」のように項目名から始まっていたら、その項目を返す
  function matchFieldPrefix(session, text) {
    const s = P.normalize(text).replace(/\s/g, '');
    for (const f of session.fields) {
      const names = [f.label].concat(f.aliases || []).map((a) => P.normalize(a).replace(/\s/g, ''));
      // 長い名前から試す（「体長」と「全長」などの取り違えを防ぐ）
      names.sort((a, b) => b.length - a.length);
      for (const n of names) {
        if (n && s.startsWith(n)) return { field: f, rest: restAfter(text, n) };
      }
    }
    return null;
  }

  function restAfter(text, normName) {
    const raw = String(text);
    for (let i = 1; i <= raw.length; i++) {
      if (P.normalize(raw.slice(0, i)).replace(/\s/g, '') === normName) return raw.slice(i);
    }
    return '';
  }

  function undo(session, events) {
    session.pending = false;
    session.lastSet = null;
    let cur = session.current;
    if (!cur.order.length && !cur.memo && session.rows.length) {
      const row = session.rows.pop();
      refreshDuplicateFlags(session);
      session.current = cur = {
        no: row.no,
        values: Object.assign({}, row.values),
        order: row.order.slice(),
        memo: row.memo,
      };
      // 空欄のまま確定した項目は「未入力」に戻す
      for (const k of Object.keys(cur.values)) if (cur.values[k] === '' && !cur.order.includes(k)) delete cur.values[k];
    }
    const key = cur.order.pop();
    if (key === undefined) {
      if (cur.memo) {
        cur.memo = '';
        touch(session);
        events.push({ type: 'undo', label: 'メモ' });
      } else {
        events.push({ type: 'error', message: '取り消すものがありません' });
      }
      return;
    }
    const field = session.fields.find((f) => f.key === key);
    delete cur.values[key];
    touch(session);
    events.push({ type: 'undo', key, label: field ? field.label : key, no: cur.no });
  }

  let nowMs = null;
  let dupHits = null; // この発話で見つかった識別番号の重複

  // 1回の発話を処理する。戻り値は画面に知らせる出来事の一覧。
  // now（ミリ秒）を渡すと声の入力として扱い、間で分かれた数字をまとめ、全部そろっても確定待ちにする（画面が flushPending で確定する）
  // 識別番号が前の魚と重なったら、{ type: 'duplicate', no, value, dupNos } を足す
  function applyUtterance(session, text, now) {
    nowMs = typeof now === 'number' ? now : null;
    dupHits = [];
    try {
      return applyUtteranceImpl(session, text).concat(dupHits);
    } finally {
      nowMs = null;
      dupHits = null;
    }
  }

  function applyUtteranceImpl(session, text) {
    const events = [];
    const raw = String(text || '').trim();
    if (!raw) return events;

    // 直前の数値の続きなら、つなげる
    if (tryMerge(session, raw, events)) return events;

    const memo = P.parseMemo(raw);
    // 「メモ タグ落ち」は、今の魚の識別番号が空なら、識別番号に「タグ落ち」を入れる
    // （メモにするだけだと識別番号が空のまま残り、次に言った体長が識別番号に入ってしまうため）
    const idField = session.fields.find((f) => f.type === 'id');
    // 「タグ落ち」「番号なし」だけを言ったとき（数字なし）も同じ。「番号なし」が「番号」＋「なし」と読まれないよう、先に見る
    const tagText = P.normalize(memo !== null ? memo : raw).replace(/\s/g, '');
    const tagLostMemo = idField && !/\d/.test(tagText) && isTagLost(tagText);
    // 確定待ちの魚にはもう識別番号が入っているので、「タグ落ち」は次の魚のこととして、先に確定する
    if (tagLostMemo && session.pending) commit(session, events);
    if (tagLostMemo && !isFilled(session.current, idField.key)) {
      setValue(session, idField.key, TAG_LOST);
      events.push({ type: 'set', key: idField.key, label: idField.label, value: TAG_LOST });
      commitIfComplete(session, events);
      return events;
    }
    if (memo !== null) {
      const target = session.current.order.length || !session.rows.length ? session.current : session.rows[session.rows.length - 1];
      target.memo = target.memo ? `${target.memo} ${memo}` : memo;
      touch(session);
      events.push({ type: 'memo', no: target.no, memo: target.memo });
      return events;
    }

    const cmd = P.parseCommand(raw);
    if (cmd === 'undo') {
      undo(session, events);
      return events;
    }
    // 「点5」のように小数点から始まり、つなぐ相手（直前の値）がないときは、記録せずに知らせる。
    // 「654.5」の頭が聞き取れず「点5」だけが届くことがある（iPhone）。前は 5 が入っていた
    if (/^(?:点|てん|\.)/.test(P.normalize(raw))) {
      const f = nextField(session);
      events.push({ type: 'error', message: `${f ? f.label + 'の値が' : ''}聞き取れません（小数点の前の数字が聞き取れませんでした。もう一度言ってください）`, heard: raw });
      return events;
    }
    // 確定待ちのところに次の発話が来たら、先に確定してから処理する
    if (session.pending) commit(session, events);
    if (cmd === 'skip') {
      const f = nextField(session);
      if (f) {
        setValue(session, f.key, '');
        events.push({ type: 'set', key: f.key, label: f.label, value: '' });
        commitIfComplete(session, events);
      }
      return events;
    }
    if (cmd === 'next') {
      if (session.current.order.length) commit(session, events);
      return events;
    }

    // 文字の項目は、言ったことをそのまま入れる
    const nf = nextField(session);
    if (nf && nf.type === 'text') {
      setValue(session, nf.key, raw);
      events.push({ type: 'set', key: nf.key, label: nf.label, value: raw });
      commitIfComplete(session, events);
      return events;
    }

    let tokens;
    const pre = matchFieldPrefix(session, raw);
    if (pre) {
      tokens = P.tokenize(pre.rest);
      const r = pre.field.type === 'text' ? { value: pre.rest.trim(), next: tokens.length } : (joinSplitDigit(session, pre.field, tokens, 0) || consume(pre.field, tokens, 0));
      if (!r) {
        events.push({ type: 'error', message: `${pre.field.label}の値が聞き取れません`, heard: raw });
        return events;
      }
      setValue(session, pre.field.key, r.value);
      events.push({ type: 'set', key: pre.field.key, label: pre.field.label, value: r.value });
      tokens = tokens.slice(r.next);
      commitIfComplete(session, events);
    } else {
      tokens = P.tokenize(raw);
    }

    let i = 0;
    let used = 0;
    while (i < tokens.length) {
      const f = nextField(session);
      if (!f || f.type === 'text') break;
      const r = joinSplitDigit(session, f, tokens, i) || consume(f, tokens, i);
      if (!r) break;
      setValue(session, f.key, r.value);
      events.push({ type: 'set', key: f.key, label: f.label, value: r.value });
      used += 1;
      i = r.next;
      commitIfComplete(session, events);
    }
    // 1回で2尾分を言ったとき（「25.3 312 26 330」）：声では1尾目が確定待ちで止まるので、残りは入れずに知らせる。
    // 自動で2尾目にすると、聞き取りの重なりなどで紛れ込んだ数字が魚の行になってしまうため。
    // 1尾目は続きが来ないことがわかったので、すぐ確定する
    if (session.pending && i < tokens.length) {
      const rest = tokens.slice(i);
      if (rest.some((t) => t.type === 'num') || (session.fields[0] && consume(session.fields[0], rest, 0))) {
        commit(session, events);
        events.push({ type: 'leftover', heard: rest.map((t) => t.text).join(' ') });
      }
    }
    if (!pre && used === 0) {
      const f = nextField(session);
      events.push({ type: 'error', message: f ? `${f.label}として聞き取れません` : '聞き取れません', heard: raw });
    }
    return events;
  }

  // 画面で手入力した値（空文字なら未入力に戻す）
  function setCurrentValue(session, key, value) {
    const cur = session.current;
    if (value === '' || value === null || value === undefined) {
      delete cur.values[key];
      cur.order = cur.order.filter((k) => k !== key);
      touch(session);
      return;
    }
    const f = session.fields.find((fd) => fd.key === key);
    const v = f && f.type === 'number' ? Number(value) : value;
    setValue(session, key, f && f.type === 'number' && isNaN(v) ? value : v);
  }

  // 「この魚を確定」ボタン。何か入っていれば、残りは空欄で確定する
  function commitCurrent(session) {
    const events = [];
    session.pending = false;
    if (session.current.order.length || session.current.memo) commit(session, events);
    return events;
  }

  // 手で直した行を保存する（確認済みとして、要確認の印は消す）
  function updateRow(session, no, values, memo) {
    const row = session.rows.find((r) => r.no === no);
    if (!row) return false;
    row.values = Object.assign({}, row.values, values);
    row.memo = memo;
    // 直した行の外れ値の印は確認済みとして消す。識別番号の重複は事実なので、重なっているあいだは残す（ほかの行も付け直す）
    row.flags = [];
    refreshDuplicateFlags(session);
    touch(session);
    return true;
  }

  function deleteRow(session, no) {
    const n = session.rows.length;
    session.rows = session.rows.filter((r) => r.no !== no);
    if (session.rows.length !== n) {
      refreshDuplicateFlags(session);
      touch(session);
    }
    return session.rows.length !== n;
  }

  // スプレッドシートに書く表（見出し＋行）
  function toTable(session) {
    const head = ['日付', '記録名', '測定者', 'No']
      .concat(session.fields.map((f) => (f.unit ? `${f.label}(${f.unit})` : f.label)))
      .concat(['メモ', '要確認', '記録時刻']);
    // 日付は、その魚を記録した日（記録の準備で入れた日付ではない。日をまたいで続けたときも実際の日になる）
    const rows = session.rows.slice().sort((a, b) => a.no - b.no).map((r) => [formatDate(r.time) || session.meta.date, session.meta.name, session.meta.measurer, r.no]
      .concat(session.fields.map((f) => (r.values[f.key] === undefined ? '' : r.values[f.key])))
      .concat([r.memo || '', (r.flags || []).join(' '), formatTime(r.time)]));
    return { head, rows };
  }

  function formatDate(iso) {
    const d = new Date(iso);
    if (isNaN(d)) return '';
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  function formatTime(iso) {
    const d = new Date(iso);
    if (isNaN(d)) return '';
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  function toCsv(session) {
    const { head, rows } = toTable(session);
    const esc = (v) => {
      const s = String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    return [head].concat(rows).map((r) => r.map(esc).join(',')).join('\r\n');
  }

  const api = {
    PRESET_FIELDS, MERGE_MS, newSession, applyUtterance, flushPending, nextField, setCurrentValue, commitCurrent,
    updateRow, deleteRow, checkRow, toTable, toCsv, findDuplicates,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VoiceCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
