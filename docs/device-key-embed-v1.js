(function () {
  'use strict';
  const origins = location.ancestorOrigins;
  if (window.parent === window || !origins || origins.length !== 1 || origins[0] !== 'https://www.youtube.com' ||
      location.origin !== 'https://sunic007.github.io') return;
  const database = 'yt-dub-gemini-device-key-v1';
  const storeName = 'device';
  const slot = 'gemini';
  const limit = 8000;
  let queue = Promise.resolve();

  function ordered(operation) {
    const result = queue.then(operation);
    queue = result.catch(() => {});
    return result;
  }
  function open() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(database, 1);
      let cancelled = false;
      function fail() {
        cancelled = true;
        clearTimeout(timer);
        reject(new Error('Хранилище телевизора недоступно.'));
      }
      const timer = setTimeout(fail, limit);
      req.onblocked = req.onerror = fail;
      req.onupgradeneeded = () => {
        if (cancelled) { req.transaction.abort(); return; }
        if (!req.result.objectStoreNames.contains(storeName)) req.result.createObjectStore(storeName);
      };
      req.onsuccess = () => {
        clearTimeout(timer);
        const db = req.result;
        if (cancelled) { db.close(); return; }
        db.onversionchange = () => db.close();
        resolve(db);
      };
    });
  }
  async function access(mode, request) {
    const db = await open();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, mode);
        const req = request(tx.objectStore(storeName));
        const timer = setTimeout(() => {
          try { tx.abort(); } catch (e) { /* Already committed; await completion. */ }
        }, limit);
        tx.oncomplete = () => { clearTimeout(timer); resolve(req.result); };
        tx.onabort = () => { clearTimeout(timer); reject(new Error('Операция с хранилищем не завершена.')); };
      });
    } finally { db.close(); }
  }
  async function save(value) {
    if (typeof value !== 'string' || !value.trim() || value.length > 4096) throw new Error('Некорректное значение ключа.');
    const key = await crypto.subtle.generateKey({name:'AES-GCM',length:256}, false, ['encrypt','decrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plain = new TextEncoder().encode(value);
    let ciphertext;
    try { ciphertext = await crypto.subtle.encrypt({name:'AES-GCM',iv},key,plain); }
    finally { plain.fill(0); }
    await access('readwrite', store => store.put({version:1,key,iv,ciphertext},slot));
  }
  async function load() {
    const record = await access('readonly', store => store.get(slot));
    if (record === undefined) return null;
    const key = record && record.key;
    if (!key || record.version !== 1 || key.extractable !== false || key.type !== 'secret' ||
        key.algorithm.name !== 'AES-GCM' || key.algorithm.length !== 256 ||
        !(record.iv instanceof Uint8Array) || record.iv.length !== 12 ||
        !(record.ciphertext instanceof ArrayBuffer) || record.ciphertext.byteLength > 16400) {
      throw new Error('Сохранённый ключ недоступен.');
    }
    const plain = new Uint8Array(await crypto.subtle.decrypt({name:'AES-GCM',iv:record.iv},key,record.ciphertext));
    try { return new TextDecoder('utf-8',{fatal:true}).decode(plain); }
    finally { plain.fill(0); }
  }
  window.dubDeviceKey = Object.freeze({
    load: () => ordered(load),
    save: value => ordered(() => save(value)),
    remove: () => ordered(() => access('readwrite', store => store.delete(slot)))
  });
})();
