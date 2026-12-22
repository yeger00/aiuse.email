// Saved state for the host core: its files, and its secrets encrypted with an AES key that
// WebCrypto created as non-extractable, so page script can use it but never read it out.
// Everything stays in this browser's IndexedDB for aiuse.email.

const DB_NAME = "aiuse-email-host";

function done(r) {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

function openDB() {
  const r = indexedDB.open(DB_NAME, 1);
  r.onupgradeneeded = () => {
    const db = r.result;
    db.createObjectStore("files");
    db.createObjectStore("secrets");
    db.createObjectStore("meta");
  };
  return done(r);
}

async function all(db, name) {
  const tx = db.transaction(name, "readonly").objectStore(name);
  const [keys, values] = await Promise.all([done(tx.getAllKeys()), done(tx.getAll())]);
  return keys.map((k, i) => [k, values[i]]);
}

export async function openState() {
  const db = await openDB();
  const store = (name, mode = "readonly") => db.transaction(name, mode).objectStore(name);

  let key = await done(store("meta").get("key"));
  if (!key) {
    key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    await done(store("meta", "readwrite").put(key, "key"));
  }

  const files = {};
  for (const [k, v] of await all(db, "files")) files[k] = v;
  const secrets = {};
  for (const [k, v] of await all(db, "secrets")) {
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: v.iv }, key, v.ct);
    secrets[k] = new TextDecoder().decode(plain);
  }

  // Writes happen in order, one after another.
  let chain = Promise.resolve();
  const enqueue = (fn) => {
    chain = chain.then(fn).catch((e) => console.error("aiuse.email: saving failed", e));
  };

  return {
    files,
    secrets,
    saveFile(path, data) {
      enqueue(() => done(data ? store("files", "readwrite").put(data, path) : store("files", "readwrite").delete(path)));
    },
    saveSecret(k, v) {
      enqueue(async () => {
        if (v === null || v === undefined) return done(store("secrets", "readwrite").delete(k));
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(v));
        return done(store("secrets", "readwrite").put({ iv, ct }, k));
      });
    },
    flush: () => chain,
    async wipe() {
      await chain;
      db.close();
      await done(indexedDB.deleteDatabase(DB_NAME));
    },
  };
}
