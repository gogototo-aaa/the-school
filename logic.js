/* ===== logic層: UIにも保存にも依存しない純粋関数 =====
   now(Date) と rng(関数)は引数で受け取る。state は変更せず新しい state を返す。 */
const Logic = (() => {
  const APP_ID = 'the-school';   // 書き出しファイルの app 欄。別アプリのファイルを取り込まないための印
  const SCHEMA_VERSION = 1;
  const PARAMS = {
    easeInit: 2.5,          // 初期の伸び率
    easeMin: 1.3,           // 伸び率の下限
    easeLapsePenalty: 0.2,  // 間違えたときに下げる量
    intervalSteps: [1, 3],  // 1回目・2回目の正解後の間隔(日)
    lapseInterval: 1,       // 間違えた後の間隔(日)
    maxInterval: 60,        // 間隔の上限(日)
    reviewLimit: 5,         // 1セッションの復習の最大数
    newPerSession: 18,       // 1セッションの新規問題の最大数
    retryLimit: 1,          // 同じセッションでの再出題は1回まで
    sessionsCap: 200,
    reviewLogCap: 2000,
    studyDaysCap: 60        // 学習した日の記録を残す数
  };
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

  /* ---------- 日付 (ローカル日付の YYYY-MM-DD 文字列) ---------- */
  const pad = n => String(n).padStart(2, '0');
  const dateStr = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  const parseDate = s => { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); };
  const addDays = (s, n) => { const d = parseDate(s); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  const daysBetween = (a, b) => Math.round((parseDate(b) - parseDate(a)) / 86400000);
  function isoWeekKey(s) {
    const d = parseDate(s);
    const t = new Date(d);
    t.setUTCDate(t.getUTCDate() - ((d.getUTCDay() + 6) % 7) + 3); // その週の木曜
    const ft = new Date(Date.UTC(t.getUTCFullYear(), 0, 4));
    const week = 1 + Math.round(((t - ft) / 86400000 - 3 + ((ft.getUTCDay() + 6) % 7)) / 7);
    return t.getUTCFullYear() + '-W' + pad(week);
  }
  const clone = o => JSON.parse(JSON.stringify(o));
  const round2 = x => Math.round(x * 100) / 100;

  /* ---------- 状態 ---------- */
  function defaultState(content) {
    return {
      schemaVersion: SCHEMA_VERSION,
      contentVersion: content.contentVersion,
      user: {
        streak: { count: 0, lastStudyDate: null, restUsedWeek: null },
        settings: { theme: 'auto', showStreak: true, reviewLimit: PARAMS.reviewLimit },
        lastExportAt: null,
        lastCourseId: null
      },
      progress: {},
      lessonRecords: {},
      sessions: [],
      reviewLog: []
    };
  }

  function validateState(s) {
    const bad = m => ({ ok: false, error: m });
    if (!s || typeof s !== 'object' || Array.isArray(s)) return bad('state がオブジェクトではありません');
    if (typeof s.schemaVersion !== 'number') return bad('schemaVersion がありません');
    if (s.schemaVersion > SCHEMA_VERSION) return bad('新しい版のデータです(schemaVersion ' + s.schemaVersion + ')');
    if (!s.user || typeof s.user !== 'object') return bad('user がありません');
    const st = s.user.streak;
    if (!st || typeof st.count !== 'number') return bad('user.streak が正しくありません');
    if (st.lastStudyDate !== null && !DATE_RE.test(String(st.lastStudyDate))) return bad('lastStudyDate の形式が正しくありません');
    if (!s.user.settings || typeof s.user.settings !== 'object') return bad('user.settings がありません');
    const sd = s.user.studyDays;   // 後から追加した任意の項目。古いデータには無い
    if (sd !== undefined && !(Array.isArray(sd) && sd.every(d => DATE_RE.test(String(d))))) return bad('user.studyDays の形式が正しくありません');
    if (!s.progress || typeof s.progress !== 'object' || Array.isArray(s.progress)) return bad('progress が正しくありません');
    for (const id of Object.keys(s.progress)) {
      const p = s.progress[id];
      if (!p || typeof p.ease !== 'number' || typeof p.interval !== 'number' || typeof p.reps !== 'number' ||
          typeof p.lapses !== 'number' || !DATE_RE.test(String(p.dueDate))) return bad('progress の ' + id + ' が正しくありません');
    }
    if (!s.lessonRecords || typeof s.lessonRecords !== 'object' || Array.isArray(s.lessonRecords)) return bad('lessonRecords が正しくありません');
    if (!Array.isArray(s.sessions)) return bad('sessions が配列ではありません');
    if (!Array.isArray(s.reviewLog)) return bad('reviewLog が配列ではありません');
    return { ok: true };
  }

  function migrate(s) { return s; } // 将来 schemaVersion が上がったときの変換口

  // 書き出しファイル(封筒つき)を検証する。成功なら { ok:true, state }
  function validateImport(obj) {
    if (!obj || typeof obj !== 'object') return { ok: false, error: 'JSON の形式が正しくありません' };
    if (obj.app !== APP_ID) return { ok: false, error: 'このアプリの書き出しファイルではありません' };
    const v = validateState(obj.state);
    if (!v.ok) return v;
    return { ok: true, state: migrate(clone(obj.state)) };
  }

  /* ---------- タブ ---------- */
  // 指定したタブのコース・レッスン・カードだけを持つ content を返す
  function tabView(content, tabId) {
    const courses = content.courses.filter(c => c.tabId === tabId);
    const cids = new Set(courses.map(c => c.id));
    const lessons = content.lessons.filter(l => cids.has(l.courseId));
    const lids = new Set(lessons.map(l => l.id));
    return Object.assign({}, content, { courses, lessons, cards: content.cards.filter(c => lids.has(c.lessonId)) });
  }

  /* ---------- 出題・採点 ---------- */
  function shuffled(arr, rng) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
    return a;
  }
  // 表示用の並び。回答は元の添字(や文字列)で返すので、採点は並びに依存しない。
  function prepareDisplay(card, rng) {
    const idx = a => a.map((_, i) => i);
    if (card.type === 'choice' || card.type === 'read') return { choiceOrder: shuffled(idx(card.choices), rng) };
    if (card.type === 'fill') return { tokenOrder: shuffled(idx(card.choices), rng) };
    let o = shuffled(idx(card.answer), rng);
    if (o.length > 1 && o.every((v, i) => card.answer[v] === card.answer[i])) o = o.slice(1).concat(o[0]);
    return { itemOrder: o };
  }
  function gradeCard(card, response) {
    if (card.type === 'choice' || card.type === 'read') return response === card.answer;
    if (!Array.isArray(response) || response.length !== card.answer.length) return false;
    return response.every((v, i) => v === card.answer[i]);
  }

  /* ---------- 復習スケジュール(簡易SM-2) ---------- */
  function nextProgress(prev, correct, today) {
    const p = prev ? Object.assign({}, prev) : { ease: PARAMS.easeInit, interval: 0, reps: 0, lapses: 0 };
    if (correct) {
      p.reps += 1;
      if (p.reps <= PARAMS.intervalSteps.length) p.interval = PARAMS.intervalSteps[p.reps - 1];
      else p.interval = Math.min(PARAMS.maxInterval, Math.max(p.interval + 1, Math.round(p.interval * p.ease)));
    } else {
      p.reps = 0;
      p.interval = PARAMS.lapseInterval;
      p.ease = Math.max(PARAMS.easeMin, round2(p.ease - PARAMS.easeLapsePenalty));
      p.lapses += 1;
    }
    p.dueDate = addDays(today, p.interval);
    p.lastResult = correct ? 'correct' : 'wrong';
    p.lastAnsweredDate = today;
    return p;
  }

  const cardMap = content => { const m = {}; content.cards.forEach(c => { m[c.id] = c; }); return m; };
  const lessonById = (content, id) => content.lessons.find(l => l.id === id) || null;

  // 完了済みレッスンに、あとから追加された未回答の問題(復習の枠で出す)
  function addedCards(state, content) {
    return content.lessons.filter(l => state.lessonRecords[l.id])
      .reduce((all, l) => all.concat(l.cardIds.filter(id => !state.progress[id])), []);
  }
  function selectReviews(state, content, today, limit) {
    const cm = cardMap(content);
    const due = Object.keys(state.progress)
      .filter(id => cm[id] && state.progress[id].dueDate <= today)
      .sort((a, b) => {
        const pa = state.progress[a], pb = state.progress[b];
        if (pa.dueDate !== pb.dueDate) return pa.dueDate < pb.dueDate ? -1 : 1;
        if (pa.lapses !== pb.lapses) return pb.lapses - pa.lapses;
        return a < b ? -1 : 1;
      });
    return due.concat(addedCards(state, content).filter(id => cm[id])).slice(0, limit);
  }
  function dueCount(state, content, onOrBefore) {
    const cm = cardMap(content);
    return Object.keys(state.progress).filter(id => cm[id] && state.progress[id].dueDate <= onOrBefore).length +
      addedCards(state, content).filter(id => cm[id]).length;
  }

  /* ---------- レッスン ---------- */
  const isUnlocked = (state, lesson) => {
    const u = lesson.unlockCondition || { type: 'none' };
    return u.type === 'none' || !!state.lessonRecords[u.lessonId];
  };
  const isLessonDone = (state, lesson) => !!state.lessonRecords[lesson.id];
  const lessonCardsToAsk = (state, content, lessonId) => {
    const l = lessonById(content, lessonId);
    return l ? l.cardIds.filter(id => !state.progress[id]) : [];
  };
  const courseLessons = (content, courseId) =>
    content.lessons.filter(l => l.courseId === courseId).sort((a, b) => a.order - b.order);
  function nextLessonInCourse(state, content, courseId) {
    return courseLessons(content, courseId).find(l =>
      isUnlocked(state, l) && !isLessonDone(state, l) && lessonCardsToAsk(state, content, l.id).length > 0) || null;
  }
  // courseId なし: 最後に学んだコースから順に、進められる最初のレッスン
  function pickNextLesson(state, content, courseId) {
    if (courseId) return nextLessonInCourse(state, content, courseId);
    const ids = content.courses.map(c => c.id);
    const start = Math.max(0, ids.indexOf(state.user.lastCourseId));
    for (let i = 0; i < ids.length; i++) {
      const l = nextLessonInCourse(state, content, ids[(start + i) % ids.length]);
      if (l) return l;
    }
    return null;
  }
  function courseProgress(state, content, courseId) {
    const lessons = courseLessons(content, courseId);
    let total = 0, answered = 0;
    lessons.forEach(l => l.cardIds.forEach(id => { total++; if (state.progress[id]) answered++; }));
    return { answered, total, pct: total ? Math.round(answered / total * 100) : 0 };
  }

  // ホーム用: コースごとの状況と、「いま学ぶコース」(focusId)
  function courseOverview(state, content) {
    const list = content.courses.map((c, i) => {
      const p = courseProgress(state, content, c.id);
      const ls = courseLessons(content, c.id);
      const lessonsDone = ls.filter(l => isLessonDone(state, l)).length;
      const next = nextLessonInCourse(state, content, c.id);
      const status = ls.length && lessonsDone === ls.length ? 'done' : (p.answered > 0 ? 'doing' : 'todo');
      return { id: c.id, no: i + 1, course: c, pct: p.pct, answered: p.answered, total: p.total, lessonsDone, lessonsTotal: ls.length, next, status };
    });
    const open = list.filter(x => x.next);
    const last = open.find(x => x.id === state.user.lastCourseId);
    const focus = last || open.find(x => x.status === 'doing') || open[0] || null;
    return { list, focusId: focus ? focus.id : null };
  }

  // opts: { mode:'full'|'review'|'lesson', courseId?, lessonId? }
  function buildSession(state, content, now, rng, opts) {
    opts = opts || {};
    const today = dateStr(now);
    const limit = (state.user.settings && state.user.settings.reviewLimit) || PARAMS.reviewLimit;
    const mode = opts.mode || 'full';
    const reviewIds = mode === 'lesson' ? [] : selectReviews(state, content, today, limit);
    let lesson = null;
    if (mode !== 'review') {
      if (opts.lessonId) {
        const l = lessonById(content, opts.lessonId);
        if (l && isUnlocked(state, l) && !isLessonDone(state, l) && lessonCardsToAsk(state, content, l.id).length) lesson = l;
      } else lesson = pickNextLesson(state, content, opts.courseId || null);
    }
    const lessonCardIds = lesson ? lessonCardsToAsk(state, content, lesson.id).slice(0, PARAMS.newPerSession) : [];
    const items = [];
    reviewIds.forEach(id => items.push({ kind: 'q', cardId: id, part: 'review', retry: false }));
    if (lesson) {
      lesson.summary.forEach((_, i) => items.push({ kind: 'explain', lessonId: lesson.id, idx: i }));
      lessonCardIds.forEach(id => items.push({ kind: 'q', cardId: id, part: 'lesson', retry: false }));
    }
    return { today, reviewIds, lessonId: lesson ? lesson.id : null, lessonCardIds, items, empty: reviewIds.length + lessonCardIds.length === 0 };
  }

  /* ---------- 記録 ---------- */
  // 初回の回答だけが復習スケジュールを更新する。再出題(retry)はログのみ。
  function applyAnswer(state, content, cardId, correct, now, opts) {
    const s = clone(state);
    const today = dateStr(now);
    const retry = !!(opts && opts.retry);
    if (!retry) {
      const prev = s.progress[cardId];
      const np = nextProgress(prev, correct, today);
      if (!prev) { np.firstSeenDate = today; np.firstResult = correct ? 'correct' : 'wrong'; }
      s.progress[cardId] = np;
      const card = content.cards.find(c => c.id === cardId);
      const lesson = card && lessonById(content, card.lessonId);
      if (lesson) {
        s.user.lastCourseId = lesson.courseId;
        if (!s.lessonRecords[lesson.id] && lesson.cardIds.every(id => s.progress[id])) {
          s.lessonRecords[lesson.id] = {
            completedDate: today,
            firstTryCorrect: lesson.cardIds.filter(id => s.progress[id].firstResult === 'correct').length,
            total: lesson.cardIds.length
          };
        }
      }
    }
    s.reviewLog.push({ cardId, at: now.toISOString(), result: correct ? 'correct' : 'wrong', retry });
    if (s.reviewLog.length > PARAMS.reviewLogCap) s.reviewLog = s.reviewLog.slice(-PARAMS.reviewLogCap);
    return s;
  }

  // 「パート(復習 or 新規レッスン)を終えた日」を勉強した日として数える
  function markStudyDay(state, now) {
    const s = clone(state);
    const today = dateStr(now);
    const st = s.user.streak;
    const days = s.user.studyDays || [];
    if (!days.includes(today)) s.user.studyDays = days.concat(today).slice(-PARAMS.studyDaysCap);
    if (st.lastStudyDate === today) return s;
    if (!st.lastStudyDate) st.count = 1;
    else {
      const gap = daysBetween(st.lastStudyDate, today);
      if (gap === 1) st.count += 1;
      else if (gap === 2) {
        const wk = isoWeekKey(addDays(st.lastStudyDate, 1));
        if (st.restUsedWeek !== wk) { st.restUsedWeek = wk; st.count += 1; }
        else st.count = 1;
      } else st.count = 1;
    }
    st.lastStudyDate = today;
    return s;
  }
  function currentStreak(state, today) {
    const st = state.user.streak;
    if (!st.lastStudyDate) return 0;
    const gap = daysBetween(st.lastStudyDate, today);
    if (gap <= 1) return st.count;
    if (gap === 2 && st.restUsedWeek !== isoWeekKey(addDays(st.lastStudyDate, 1))) return st.count;
    return 0;
  }
  // 直近7日(今日を含む)。記録で確かめられる日だけを studied にする。推測では埋めない。
  //   根拠: studyDays / 最後の学習日 / 日をまたがずに終えたセッション
  function recentStudyDays(state, today) {
    const known = new Set(state.user.studyDays || []);
    if (state.user.streak.lastStudyDate) known.add(state.user.streak.lastStudyDate);
    (state.sessions || []).forEach(x => {
      if (x && x.total > 0 && x.startedAt && dateStr(new Date(x.startedAt)) === x.date) known.add(x.date);
    });
    return [6, 5, 4, 3, 2, 1, 0].map(n => { const date = addDays(today, -n); return { date, studied: known.has(date) }; });
  }
  function recordSession(state, summary, now) {
    const s = clone(state);
    s.sessions.push(Object.assign({ id: 's' + now.getTime(), date: dateStr(now) }, summary));
    if (s.sessions.length > PARAMS.sessionsCap) s.sessions = s.sessions.slice(-PARAMS.sessionsCap);
    return s;
  }

  /* ---------- 自己テスト(ブラウザでも Node でも動く) ----------
     実際の content.json には依存せず、内蔵の小さな固定データで仕組みだけを確かめる。 */
  function makeFixture() {
    const mk = (id, lessonId, type, extra) => Object.assign({ id, lessonId, type, difficulty: 1, tags: [], prompt: 'q', explanation: 'e' }, extra);
    const choice = (id, l) => mk(id, l, 'choice', { choices: ['a', 'b', 'c', 'd'], answer: 0 });
    const lessons = [], cards = [];
    const add = (id, courseId, order, prev, cs) => {
      cards.push(...cs);
      lessons.push({ id, courseId, title: id, order, unlockCondition: prev ? { type: 'lessonDone', lessonId: prev } : { type: 'none' },
        summary: [{ title: 't', body: ['b'] }], cardIds: cs.map(c => c.id) });
    };
    add('ta-01', 'ta', 1, null, [choice('ta-01-a', 'ta-01'), choice('ta-01-b', 'ta-01'), choice('ta-01-c', 'ta-01')]);
    add('ta-02', 'ta', 2, 'ta-01', [mk('ta-02-a', 'ta-02', 'read', { code: 'x', lang: 'text', choices: ['a', 'b', 'c', 'd'], answer: 0 }), choice('ta-02-b', 'ta-02'), choice('ta-02-c', 'ta-02')]);
    add('tb-01', 'tb', 1, null, [choice('tb-01-a', 'tb-01'), mk('tb-01-b', 'tb-01', 'fill', { template: '[[0]]: [[1]];', choices: ['color', 'font-size', 'margin'], answer: ['color', 'font-size'] }), choice('tb-01-c', 'tb-01')]);
    add('tb-02', 'tb', 2, 'tb-01', [choice('tb-02-a', 'tb-02'), mk('tb-02-b', 'tb-02', 'order', { answer: ['one', 'two', 'three'] }), choice('tb-02-c', 'tb-02')]);
    return { schemaVersion: 1, contentVersion: 'fixture', courses: [{ id: 'ta', title: 'A', desc: '' }, { id: 'tb', title: 'B', desc: '' }], lessons, cards };
  }
  function selfTests() {
    const content = makeFixture();
    const out = [];
    const t = (name, fn) => { let ok = false, err = ''; try { ok = fn() === true; } catch (e) { err = String(e); } out.push({ name, ok, err }); };
    const D = (y, m, d) => new Date(y, m - 1, d, 10, 0, 0);
    const rng0 = () => 0.5;
    const cm = cardMap(content);

    t('日付: addDays / daysBetween / 週番号', () =>
      addDays('2026-01-31', 1) === '2026-02-01' && daysBetween('2026-01-05', '2026-01-08') === 3 &&
      isoWeekKey('2026-01-05') === '2026-W02' && isoWeekKey('2026-01-11') === '2026-W02' && isoWeekKey('2026-01-12') === '2026-W03');
    t('SM-2: 正解を重ねた間隔 1,3,8,20,50,60', () => {
      let p = null; const got = [];
      for (let i = 0; i < 6; i++) { p = nextProgress(p, true, '2026-01-05'); got.push(p.interval); }
      return got.join(',') === '1,3,8,20,50,60' && p.ease === 2.5 && p.reps === 6;
    });
    t('SM-2: reps3(間隔8)で不正解 → reps0/間隔1/ease2.3/lapses+1、次の正解は間隔1', () => {
      let p = null; for (let i = 0; i < 3; i++) p = nextProgress(p, true, '2026-01-05');
      p = nextProgress(p, false, '2026-01-05');
      const a = p.reps === 0 && p.interval === 1 && p.ease === 2.3 && p.lapses === 1 && p.dueDate === '2026-01-06';
      p = nextProgress(p, true, '2026-01-06');
      return a && p.reps === 1 && p.interval === 1 && p.ease === 2.3;
    });
    t('SM-2: ease は 1.3 を下回らない', () => {
      let p = null; for (let i = 0; i < 10; i++) p = nextProgress(p, false, '2026-01-05');
      return p.ease === 1.3;
    });
    t('採点: 4形式 × 正誤', () => {
      const c = cm['ta-01-a'], r = cm['ta-02-a'], f = cm['tb-01-b'], o = cm['tb-02-b'];
      return gradeCard(c, 0) && !gradeCard(c, 1) && gradeCard(r, 0) && !gradeCard(r, 2) &&
        gradeCard(f, ['color', 'font-size']) && !gradeCard(f, ['font-size', 'color']) && !gradeCard(f, ['color']) &&
        gradeCard(o, o.answer.slice()) && !gradeCard(o, o.answer.slice().reverse());
    });
    t('表示: 並べ替えは正解順と一致しない / 選択肢は全要素を含む', () => {
      const o = cm['tb-02-b'];
      for (let k = 0; k < 20; k++) {
        const d = prepareDisplay(o, Math.random);
        if (d.itemOrder.every((v, i) => v === i)) return false;
      }
      const d2 = prepareDisplay(cm['ta-01-a'], Math.random);
      return d2.choiceOrder.slice().sort().join() === '0,1,2,3';
    });
    t('復習選択: 期限切れのみ・古い順・最大5件', () => {
      let s = defaultState(content);
      const ids = content.cards.slice(0, 8).map(c => c.id);
      ids.forEach((id, i) => { s.progress[id] = { ease: 2.5, interval: 1, reps: 1, lapses: 0, dueDate: addDays('2026-01-01', i) }; });
      const sel = selectReviews(s, content, '2026-01-06', 5);
      return sel.length === 5 && sel[0] === ids[0] && sel[4] === ids[4] &&
        selectReviews(s, content, '2025-12-31', 5).length === 0 && dueCount(s, content, '2026-01-03') === 3;
    });
    t('ロック: ta-02 は ta-01 完了まで開かない', () => {
      let s = defaultState(content);
      const l2 = lessonById(content, 'ta-02');
      const before = !isUnlocked(s, l2);
      const l1 = lessonById(content, 'ta-01');
      l1.cardIds.forEach((id, i) => { s = applyAnswer(s, content, id, true, D(2026, 1, 5), {}); });
      return before && isUnlocked(s, l2) && !!s.lessonRecords['ta-01'] && s.lessonRecords['ta-01'].firstTryCorrect === 3;
    });
    t('再出題は日程を更新しない(ログのみ)', () => {
      let s = defaultState(content);
      s = applyAnswer(s, content, 'ta-01-a', false, D(2026, 1, 5), {});
      const snap = JSON.stringify(s.progress['ta-01-a']);
      s = applyAnswer(s, content, 'ta-01-a', true, D(2026, 1, 5), { retry: true });
      return JSON.stringify(s.progress['ta-01-a']) === snap && s.reviewLog.length === 2 && s.reviewLog[1].retry === true &&
        s.progress['ta-01-a'].firstResult === 'wrong';
    });
    t('セッション: 復習(最大5) → 新規レッスンの順、回答済みは出ない', () => {
      let s = defaultState(content);
      content.cards.slice(0, 7).forEach((c, i) => { s.progress[c.id] = { ease: 2.5, interval: 1, reps: 1, lapses: 0, dueDate: '2026-01-01' }; });
      const plan = buildSession(s, content, D(2026, 1, 5), rng0, { mode: 'full' });
      const firstQ = plan.items.filter(x => x.kind === 'q');
      const lastReview = firstQ.map(x => x.part).lastIndexOf('review');
      const firstLesson = firstQ.map(x => x.part).indexOf('lesson');
      return plan.reviewIds.length === 5 && (firstLesson === -1 || lastReview < firstLesson) &&
        plan.lessonCardIds.every(id => !s.progress[id]);
    });
    t('セッション: 新規のみ・復習のみ・空', () => {
      const s0 = defaultState(content);
      const a = buildSession(s0, content, D(2026, 1, 5), rng0, { mode: 'full' });
      const b = buildSession(s0, content, D(2026, 1, 5), rng0, { mode: 'review' });
      return a.reviewIds.length === 0 && !!a.lessonId && a.lessonCardIds.length > 0 && b.empty === true;
    });
    t('連続日数: 継続 / 休息日の消費 / 同じ週の2回目はリセット', () => {
      let s = defaultState(content);
      s = markStudyDay(s, D(2026, 1, 5)); s = markStudyDay(s, D(2026, 1, 6));
      const a = s.user.streak.count === 2;
      s = markStudyDay(s, D(2026, 1, 8)); // 1/7 を休んだ(W02の休息日を使う)
      const b = s.user.streak.count === 3 && s.user.streak.restUsedWeek === '2026-W02';
      s = markStudyDay(s, D(2026, 1, 10)); // 1/9 も休み、同じ週 → リセット
      const c = s.user.streak.count === 1;
      return a && b && c;
    });
    t('連続日数: 翌週は休息日が復活 / 3日空くとリセット / 表示値', () => {
      let s = defaultState(content);
      s = markStudyDay(s, D(2026, 1, 14)); s = markStudyDay(s, D(2026, 1, 16)); // 1/15(W03)休み
      const a = s.user.streak.count === 2 && s.user.streak.restUsedWeek === '2026-W03';
      s = markStudyDay(s, D(2026, 1, 19)); // 1/17,18 を休み → リセット
      const b = s.user.streak.count === 1;
      const s2 = markStudyDay(defaultState(content), D(2026, 1, 5));
      return a && b && currentStreak(s2, '2026-01-06') === 1 && currentStreak(s2, '2026-01-07') === 1 && currentStreak(s2, '2026-01-08') === 0;
    });
    t('同じ日に2回完了しても連続日数は増えない', () => {
      let s = markStudyDay(defaultState(content), D(2026, 1, 5));
      s = markStudyDay(s, D(2026, 1, 5));
      return s.user.streak.count === 1;
    });
    t('取り込み検証: 正常 / 壊れたデータを拒否', () => {
      const s = defaultState(content);
      const ok = validateImport({ app: APP_ID, schemaVersion: 1, state: clone(s) });
      const badApp = validateImport({ app: 'x', state: s });
      const badType = validateImport({ app: APP_ID, state: Object.assign(clone(s), { progress: { a: { ease: 'x' } } }) });
      const newer = validateImport({ app: APP_ID, state: Object.assign(clone(s), { schemaVersion: 99 }) });
      const nul = validateImport(null);
      return ok.ok && !badApp.ok && !badType.ok && !newer.ok && !nul.ok;
    });
    t('コース進捗%: 全問回答で100%', () => {
      let s = defaultState(content);
      const before = courseProgress(s, content, 'tb').pct;
      content.cards.filter(c => c.lessonId.startsWith('tb-')).forEach(c => { s = applyAnswer(s, content, c.id, true, D(2026, 1, 5), {}); });
      return before === 0 && courseProgress(s, content, 'tb').pct === 100 && courseProgress(s, content, 'ta').pct === 0;
    });
    t('コース一覧: 学習中のコースが先頭に出て、完了したコースは除く', () => {
      let s = defaultState(content);
      const o0 = courseOverview(s, content);
      const first = o0.focusId === content.courses[0].id && o0.list.every(x => x.status === 'todo');
      const id2 = content.courses[1].id;
      s.user.lastCourseId = id2;
      const o1 = courseOverview(s, content);
      content.cards.filter(c => c.lessonId.startsWith(id2 + '-')).forEach(c => { s = applyAnswer(s, content, c.id, true, D(2026, 1, 5), {}); });
      const o2 = courseOverview(s, content);
      const x = o2.list.find(y => y.id === id2);
      return first && o1.focusId === id2 && x.status === 'done' && x.lessonsDone === x.lessonsTotal && o2.focusId !== id2;
    });
    t('学習日: markStudyDay の日を記録し、同じ日は重複しない', () => {
      let s = markStudyDay(markStudyDay(defaultState(content), D(2026, 1, 5)), D(2026, 1, 5));
      s = markStudyDay(s, D(2026, 1, 7));
      return s.user.studyDays.join() === '2026-01-05,2026-01-07' &&
        recentStudyDays(s, '2026-01-07').filter(x => x.studied).length === 2;
    });
    t('古いデータ(studyDays なし): 取り込めて、分かる日だけを表示する', () => {
      const s = defaultState(content);
      delete s.user.studyDays;
      s.user.streak = { count: 5, lastStudyDate: '2026-01-07', restUsedWeek: null };
      s.sessions = [{ date: '2026-01-03', startedAt: D(2026, 1, 3).toISOString(), total: 4 }];
      const r = validateImport({ app: APP_ID, state: clone(s) });
      const days = recentStudyDays(r.state, '2026-01-07').filter(x => x.studied).map(x => x.date);
      return r.ok && days.join() === '2026-01-03,2026-01-07';   // 連続5日でも、間の日は埋めない
    });
    t('取り込み検証: 壊れた studyDays は拒否', () => {
      const s = defaultState(content); s.user.studyDays = ['x'];
      return !validateImport({ app: APP_ID, state: s }).ok;
    });
    return out;
  }

  return {
    PARAMS, SCHEMA_VERSION, dateStr, addDays, daysBetween, isoWeekKey,
    defaultState, validateState, validateImport, tabView,
    prepareDisplay, gradeCard, nextProgress, selectReviews, dueCount,
    isUnlocked, isLessonDone, lessonCardsToAsk, courseLessons, nextLessonInCourse, pickNextLesson, courseProgress, courseOverview,
    buildSession, applyAnswer, markStudyDay, currentStreak, recentStudyDays, recordSession, selfTests
  };
})();
