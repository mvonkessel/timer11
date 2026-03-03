const CACHE_NAME = 'pomodoro-v13';
const ASSETS = ['./index.html', './manifest.json', './icon-192.png', './icon-512.png'];

// ══════════════════════════════════════════════════
// IndexedDB persistence — survives SW termination
// ══════════════════════════════════════════════════
const DB_NAME = 'pomodoro-alarm-db';
const DB_VERSION = 1;
const STORE_NAME = 'alarm';

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE_NAME);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function dbSet(key, value) {
  try {
    const db = await openDB();
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(value, key);
    await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = rej; });
    db.close();
  } catch (e) { console.warn('dbSet error:', e); }
}

async function dbGet(key) {
  try {
    const db = await openDB();
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).get(key);
    const result = await new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = rej; });
    db.close();
    return result;
  } catch (e) { console.warn('dbGet error:', e); return undefined; }
}

async function dbDelete(key) {
  try {
    const db = await openDB();
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(key);
    await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = rej; });
    db.close();
  } catch (e) { console.warn('dbDelete error:', e); }
}

// ══════════════════════════════════════════════════
// Install & Activate
// ══════════════════════════════════════════════════
self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE_NAME).then(cache => cache.addAll(ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)));
    await self.clients.claim();
    await checkPersistentAlarm();
  })());
});

// ══════════════════════════════════════════════════
// Fetch — cache-first + check alarm on every fetch
// ══════════════════════════════════════════════════
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);

  // Piggyback alarm check on every fetch event
  e.waitUntil(checkPersistentAlarm());

  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    e.respondWith(
      caches.open(CACHE_NAME).then(cache =>
        cache.match(e.request).then(cached => {
          const fetching = fetch(e.request).then(response => {
            if (response.ok) cache.put(e.request, response.clone());
            return response;
          }).catch(() => cached);
          return cached || fetching;
        })
      )
    );
    return;
  }

  e.respondWith(
    caches.match(e.request).then(r => r || fetch(e.request))
  );
});

// ══════════════════════════════════════════════════
// Background Sync (where supported)
// ══════════════════════════════════════════════════
self.addEventListener('periodicsync', e => {
  if (e.tag === 'pomodoro-check') {
    e.waitUntil(checkPersistentAlarm());
  }
});

self.addEventListener('sync', e => {
  if (e.tag === 'pomodoro-alarm-check') {
    e.waitUntil(checkPersistentAlarm());
  }
});

// ══════════════════════════════════════════════════
// Timer state (in-memory, backed by IndexedDB)
// ══════════════════════════════════════════════════
let alarmTimeout = null;
let checkInterval = null;
let timerState = null;
let alarmActive = false;

let breakTimeout = null;
let breakState = null;

function clearTimers() {
  clearTimeout(alarmTimeout);
  clearInterval(checkInterval);
  alarmTimeout = null;
  checkInterval = null;
}

function clearBreakTimers() {
  clearTimeout(breakTimeout);
  breakTimeout = null;
  breakState = null;
}

// ══════════════════════════════════════════════════
// Persistent alarm check — core reliability mechanism
// Runs on EVERY SW wake-up event
// ══════════════════════════════════════════════════
async function checkPersistentAlarm() {
  if (alarmActive) return;
  try {
    const data = await dbGet('timer');
    if (!data || !data.endTime) return;
    if (Date.now() >= data.endTime) {
      // Timer expired while SW was asleep — fire immediately
      await dbDelete('timer');
      await fireAlarm(data.task, data.duration);
    } else if (!timerState && !alarmTimeout) {
      // Timer still running — restore in-memory timers
      timerState = { task: data.task, duration: data.duration, endTime: data.endTime };
      const ms = data.endTime - Date.now();
      alarmTimeout = setTimeout(() => fireAlarm(data.task, data.duration), ms);
      checkInterval = setInterval(() => {
        if (timerState && Date.now() >= timerState.endTime) {
          clearInterval(checkInterval);
          checkInterval = null;
          fireAlarm(timerState.task, timerState.duration);
        }
      }, 3000);
    }
  } catch (e) { console.warn('checkPersistentAlarm error:', e); }
}

// ══════════════════════════════════════════════════
// Message handling
// ══════════════════════════════════════════════════
self.addEventListener('message', e => {
  const data = e.data;

  if (data.type === 'START_TIMER') {
    clearTimers();
    alarmActive = false;
    timerState = { task: data.task, duration: data.duration, endTime: data.endTime };
    e.waitUntil(dbSet('timer', { task: data.task, duration: data.duration, endTime: data.endTime }));
    const ms = data.endTime - Date.now();
    if (ms > 0) {
      alarmTimeout = setTimeout(() => fireAlarm(data.task, data.duration), ms);
      checkInterval = setInterval(() => {
        if (timerState && Date.now() >= timerState.endTime) {
          clearInterval(checkInterval);
          checkInterval = null;
          fireAlarm(timerState.task, timerState.duration);
        }
      }, 3000);
    } else {
      fireAlarm(data.task, data.duration);
    }
  }

  if (data.type === 'CANCEL_TIMER') {
    clearTimers();
    alarmActive = false;
    timerState = null;
    e.waitUntil(dbDelete('timer'));
    self.registration.getNotifications().then(notifs => notifs.forEach(n => {
      if (n.tag === 'pomodoro-alarm') n.close();
    }));
  }

  if (data.type === 'STOP_ALARM') {
    clearTimers();
    clearInterval(self._alarmRepeat);
    alarmActive = false;
    timerState = null;
    e.waitUntil(dbDelete('timer'));
    self.registration.getNotifications().then(notifs => notifs.forEach(n => {
      if (n.tag === 'pomodoro-alarm') n.close();
    }));
  }

  if (data.type === 'HEARTBEAT') {
    e.waitUntil((async () => {
      if (data.endTime && data.isRunning) {
        await dbSet('timer', { task: data.task, duration: data.duration, endTime: data.endTime });
        const remaining = data.endTime - Date.now();
        if (remaining <= 0) {
          await fireAlarm(data.task, data.duration);
        } else if (!alarmTimeout) {
          timerState = { task: data.task, duration: data.duration, endTime: data.endTime };
          alarmTimeout = setTimeout(() => fireAlarm(data.task, data.duration), remaining);
          if (!checkInterval) {
            checkInterval = setInterval(() => {
              if (timerState && Date.now() >= timerState.endTime) {
                clearInterval(checkInterval);
                checkInterval = null;
                fireAlarm(timerState.task, timerState.duration);
              }
            }, 3000);
          }
        }
      }
    })());
  }

  if (data.type === 'KEEPALIVE') {
    e.waitUntil(checkPersistentAlarm());
  }

  if (data.type === 'START_BREAK') {
    clearBreakTimers();
    breakState = { duration: data.duration, endTime: data.endTime };
    const ms = data.endTime - Date.now();
    if (ms > 0) {
      breakTimeout = setTimeout(() => fireBreakDone(data.duration), ms);
    }
  }

  if (data.type === 'CANCEL_BREAK') {
    clearBreakTimers();
    self.registration.getNotifications().then(notifs => notifs.forEach(n => {
      if (n.tag === 'pomodoro-break') n.close();
    }));
  }

  if (data.type === 'PING') {
    e.source && e.source.postMessage({ type: 'PONG' });
  }
});

// ══════════════════════════════════════════════════
// Fire alarm
// ══════════════════════════════════════════════════
async function fireAlarm(task, duration) {
  clearTimers();
  timerState = null;
  if (alarmActive) return;
  alarmActive = true;

  await dbDelete('timer');

  try {
    await self.registration.showNotification('Pomodoro fertig!', {
      body: task + ' — ' + duration + ' min abgeschlossen',
      icon: './icon-192.png',
      badge: './icon-192.png',
      tag: 'pomodoro-alarm',
      renotify: true,
      requireInteraction: true,
      vibrate: [500, 200, 500, 200, 500, 200, 500, 200, 500, 200, 500],
      actions: [{ action: 'stop', title: 'Ausschalten' }],
      silent: false,
      urgency: 'high'
    });
  } catch (err) {
    console.error('Notification error:', err);
  }

  self._alarmRepeat = setInterval(async () => {
    if (!alarmActive) { clearInterval(self._alarmRepeat); return; }
    try {
      await self.registration.showNotification('🔔 Pomodoro fertig!', {
        body: task + ' — Zeit ist um!',
        icon: './icon-192.png',
        tag: 'pomodoro-alarm',
        renotify: true,
        requireInteraction: true,
        vibrate: [500, 200, 500, 200, 500, 200, 500],
        actions: [{ action: 'stop', title: 'Ausschalten' }],
        silent: false,
        urgency: 'high'
      });
    } catch (err) {}
  }, 8000);

  const clients = await self.clients.matchAll({ type: 'window' });
  clients.forEach(client => client.postMessage({ type: 'ALARM_FIRED' }));
}

async function fireBreakDone(duration) {
  clearBreakTimers();

  try {
    await self.registration.showNotification('☕ Pause vorbei!', {
      body: duration + ' min Pause beendet — bereit für den nächsten Pomodoro',
      icon: './icon-192.png',
      badge: './icon-192.png',
      tag: 'pomodoro-break',
      renotify: true,
      vibrate: [200, 100, 200],
      silent: false
    });
  } catch (err) {
    console.error('Break notification error:', err);
  }

  const clients = await self.clients.matchAll({ type: 'window' });
  clients.forEach(client => client.postMessage({ type: 'BREAK_DONE' }));
}

// ══════════════════════════════════════════════════
// Notification click/close
// ══════════════════════════════════════════════════
self.addEventListener('notificationclick', e => {
  const tag = e.notification.tag;
  e.notification.close();

  if (tag === 'pomodoro-alarm') {
    clearInterval(self._alarmRepeat);
    alarmActive = false;
    timerState = null;

    e.waitUntil(
      self.clients.matchAll({ type: 'window' }).then(clients => {
        clients.forEach(c => c.postMessage({ type: 'ALARM_STOPPED' }));
        if (clients.length > 0) {
          clients[0].focus();
        } else {
          self.clients.openWindow('./index.html');
        }
      })
    );
  }

  if (tag === 'pomodoro-break') {
    e.waitUntil(
      self.clients.matchAll({ type: 'window' }).then(clients => {
        clients.forEach(c => c.postMessage({ type: 'BREAK_DONE' }));
        if (clients.length > 0) {
          clients[0].focus();
        } else {
          self.clients.openWindow('./index.html');
        }
      })
    );
  }
});

self.addEventListener('notificationclose', e => {
  const tag = e.notification.tag;

  if (tag === 'pomodoro-alarm') {
    if (!alarmActive) return;

    setTimeout(() => {
      if (!alarmActive) return;
      if (!self._alarmRepeat) return;

      clearInterval(self._alarmRepeat);
      self._alarmRepeat = null;
      alarmActive = false;
      timerState = null;

      self.clients.matchAll({ type: 'window' }).then(clients => {
        clients.forEach(c => c.postMessage({ type: 'ALARM_STOPPED' }));
      });
    }, 500);
  }
});
