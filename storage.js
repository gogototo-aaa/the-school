/* ===== storage層: 公開するのは getState / setState / exportState / importState の4つだけ =====
   PWA版は IndexedDB に状態全体を1件で保存する。
   IndexedDB が使えない環境では localStorage、それも使えなければメモリで動き続け、結果を { ok } で返す。
   フェーズ1の localStorage(キー the-school/state/v1)に保存済みのデータがあれば、初回だけ引き継ぐ。
   呼び出し側(logic / ui)は、この4関数の外を知らない。 */
const Storage = (() => {
  const LS_KEY = 'the-school/state/v1';
  const DB_NAME = 'the-school', STORE = 'kv', DOC = 'state';
  let mem = null;
  let dbp = null;
  let persistAsked = false;

  function withTimeout(p, ms) {
    return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
  }
  function openDb() {
    if (dbp) return dbp;
    dbp = withTimeout(new Promise((resolve, reject) => {
      if (!window.indexedDB) return reject(new Error('IndexedDB unavailable'));
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => { req.result.createObjectStore(STORE); };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('open failed'));
      req.onblocked = () => reject(new Error('open blocked'));
    }), 4000).catch(e => { dbp = null; throw e; });
    return dbp;
  }
  function idbGet() {
    return openDb().then(db => new Promise((resolve, reject) => {
      const rq = db.transaction(STORE, 'readonly').objectStore(STORE).get(DOC);
      rq.onsuccess = () => resolve(rq.result);
      rq.onerror = () => reject(rq.error);
    }));
  }
  function idbPut(value) {
    return openDb().then(db => new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(value, DOC);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('aborted'));
    }));
  }
  function lsGet() { const raw = window.localStorage.getItem(LS_KEY); return raw ? JSON.parse(raw) : undefined; }
  function askPersist() {            // 端末に「消さないで」と依頼する。結果は使わない
    if (persistAsked) return; persistAsked = true;
    try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {}); } catch (e) { /* 無視 */ }
  }

  async function getState() {
    askPersist();
    try {
      const v = await idbGet();
      if (v) { mem = v; return { ok: true, state: mem }; }
      let legacy; try { legacy = lsGet(); } catch (e) { legacy = undefined; }   // フェーズ1からの引き継ぎ
      if (legacy) {
        mem = legacy;
        try { await idbPut(mem); try { window.localStorage.removeItem(LS_KEY); } catch (e) { /* 無視 */ } } catch (e) { /* 次回また試す */ }
        return { ok: true, state: mem };
      }
      return { ok: true, state: mem };
    } catch (e1) {
      try { const v = lsGet(); if (v) mem = v; return { ok: true, state: mem }; }
      catch (e2) { return { ok: false, state: mem, error: String(e1) }; }
    }
  }
  async function setState(state) {
    mem = state;
    try { await idbPut(state); return { ok: true }; }
    catch (e1) {
      try { window.localStorage.setItem(LS_KEY, JSON.stringify(state)); return { ok: true }; }
      catch (e2) { return { ok: false, error: String(e1) }; }
    }
  }
  function exportState(state) {
    return JSON.stringify({ app: 'the-school', schemaVersion: state.schemaVersion, exportedAt: new Date().toISOString(), state }, null, 2);
  }
  function importState(text) {                    // JSONとして読めなければ例外
    return JSON.parse(text);
  }
  return { getState, setState, exportState, importState };
})();
