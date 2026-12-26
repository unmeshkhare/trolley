'use strict';
const SERVICE = '7c9e0001-5b1f-4c3e-9a4e-2f6d1c0b7a10';
const COMMAND = '7c9e0002-5b1f-4c3e-9a4e-2f6d1c0b7a10';
const STATUS = '7c9e0003-5b1f-4c3e-9a4e-2f6d1c0b7a10';
const PROTOCOL = 1;
const MAX_ACCEL = 400;                    // the same limits as in the ESP32 code
const EASE = [0.45, 0.25, 0.10];
const IDLE = 0, LIVE = 1, TO_START = 2, WAITING = 3, MOVING = 4, HOLDING = 5, STOPPING = 6;
const ERRORS = {
  1: 'The trolley is still moving. Wait for it to stop, then try again.',
  2: 'That is too fast for the trolley. Give it more time or less distance.',
  3: 'That is too far. One move can be up to 5 m.',
  4: 'That would go past point A or B. Change the distance, or clear the points.',
  5: "The trolley didn't understand that. Reload this page and try again.",
  6: 'The phone lost touch with the trolley, so it stopped.',
  7: 'That is too short. Move at least 1 mm.'
};
const $ = id => document.getElementById(id);

// ---------- Saved choices ----------
const defaults = { tab: 'live', liveTop: 60, shotTravel: 'dist', shotDist: 50, shotDir: 1, shotTime: 10, ease: 1, passes: 1, shotDelay: 3,
  lapseTravel: 'dist', lapseDist: 30, lapseDir: 1, photos: 200, every: 5, lapseMode: 0, still: 2, lapseDelay: 5, measured: 50 };
let set = { ...defaults };
try { set = { ...defaults, ...JSON.parse(localStorage.getItem('trolley') || '{}') }; } catch {}
function save() { try { localStorage.setItem('trolley', JSON.stringify(set)); } catch {} }

// ---------- What the trolley last said ----------
const now = { state: IDLE, on: false, hasA: false, hasB: false, lapse: false, pos: 0, speed: 0, left: 0, progress: 0, photos: 0, pass: 0,
  a: 0, b: 0, steps: 127324, top: 150, invert: false, at: 0, errors: null, heard: false };
let link = null;                          // Bluetooth or demo
let back = null;                          // what was going on when the phone lost the trolley

function hear(d) {
  if (d.getUint8(0) === 1 && d.byteLength >= 20) {
    const f = d.getUint8(2), was = now.state;
    now.state = d.getUint8(1); now.on = !!(f & 1); now.hasA = !!(f & 2); now.hasB = !!(f & 4); now.lapse = !!(f & 8);
    now.pos = d.getInt32(4, true) / 100; now.speed = d.getInt16(8, true) / 10; now.left = d.getUint32(10, true);
    now.progress = d.getUint16(14, true); now.photos = d.getUint16(16, true); now.pass = d.getUint8(18); now.at = performance.now();
    const n = d.getUint8(19);
    if (now.errors !== null && n !== now.errors) say(ERRORS[d.getUint8(3)] || 'The trolley refused that.');
    now.errors = n;
    if (back) {
      const still = now.state !== IDLE && now.lapse;
      say('Connected again.' + (back.lapse ? (still ? ' The time lapse carried on.' : ' The time lapse is no longer running.') : back.moving ? ' The trolley stopped when the phone dropped out.' : ''));
      back = null;
    }
    if (was !== IDLE && now.state === IDLE && !lever.held) buzz(60);
    show();
  } else if (d.getUint8(0) === 2 && d.byteLength >= 17) {
    now.a = d.getInt32(2, true) / 100; now.b = d.getInt32(6, true) / 100; now.steps = d.getUint32(10, true);
    now.top = d.getUint16(14, true) / 10; now.invert = !!d.getUint8(16);
    if (!now.heard && d.getUint8(1) !== PROTOCOL) say("This page and the trolley's code don't match. Upload the latest code to the ESP32.");
    now.heard = true;
    show();
  }
}

// ---------- Sending ----------
// Bluetooth takes one message at a time. Stop jumps the queue, and only the newest live speed is kept.
const queue = [];
let busy = null, sendingText = '', lastSent = 0;     // busy: the link that is sending just now
function send(text) {
  if (!link) return;
  if (text === 'S') queue.length = 0;
  if (text[0] === 'J' || text === 'P') for (let i = queue.length; i--;) if (queue[i][0] === text[0]) queue.splice(i, 1);
  queue.push(text);
  pump();
}
async function pump() {
  if (!link || busy === link) return;
  const via = busy = link;
  let failed = 0;
  while (queue.length && link === via) {
    const text = sendingText = queue.shift();
    try { await within(via.write(text), 2500); failed = 0; lastSent = performance.now(); }
    catch (e) {
      if (link !== via) break;
      if (e.message === 'timeout' || ++failed >= 5) { lose(via); break; }
      if (text === 'S') queue.unshift('S');
      await wait(60);
    }
  }
  if (busy === via) { busy = null; sendingText = ''; }
}
const wait = ms => new Promise(r => setTimeout(r, ms));
function within(work, ms) {               // Bluetooth calls can hang for ever once the phone's Bluetooth is off
  let t;
  return Promise.race([work, new Promise((_, no) => { t = setTimeout(() => no(new Error('timeout')), ms); })]).finally(() => clearTimeout(t));
}

// ---------- Bluetooth ----------
const encoder = new TextEncoder();
const SILENCE = 3000;                     // the trolley reports 10 times a second, so this long without a word means it is gone
let device = null, attempt = 0, search = 0, heardAt = 0, stopOwed = false;

// Chrome doesn't always say when the connection is gone, for example when Bluetooth is switched off. So the page checks for itself.
let checkedAt = performance.now();
setInterval(() => {
  const t = performance.now();
  if (t - checkedAt > 1500) heardAt = t;  // the page itself was asleep, so give the trolley a moment to be heard
  checkedAt = t;
  if (!link) return;
  if (!link.demo && (t - heardAt > SILENCE || !device.gatt.connected)) return lose(link);
  if (t - lastSent > 900) send('P');
}, 500);

function hangUp(dev) { try { dev && dev.gatt.disconnect(); } catch {} }
// Once Bluetooth has been switched off, Chrome can go on saying "connected" about a trolley that isn't there.
// So a connection only counts when the trolley has taken a message and sent one back.
async function openLink(dev) {
  const mine = ++attempt, still = () => { if (mine !== attempt) throw new Error('replaced'); };
  let claimed = false;
  try {
    await within((async () => {
      const server = await within(dev.gatt.connect(), 8000); still(); claimed = true;
      const service = await server.getPrimaryService(SERVICE); still();
      const command = await service.getCharacteristic(COMMAND); still();
      const status = await service.getCharacteristic(STATUS); still();
      let answered; const answer = new Promise(r => { answered = r; });
      status.addEventListener('characteristicvaluechanged', e => { if (mine === attempt) { heardAt = performance.now(); answered(); if (link) hear(e.target.value); } });
      await status.startNotifications(); still();
      await within(command.writeValueWithResponse(encoder.encode('P')), 2500); still();
      await within(answer, 3000); still();
      link = {
        write: text => text[0] === 'J' || text === 'P' ? command.writeValueWithoutResponse(encoder.encode(text)) : command.writeValueWithResponse(encoder.encode(text)),
        close: () => hangUp(dev)
      };
    })(), 15000);
  } catch (e) {
    if (mine !== attempt) throw e;
    attempt++; link = null; hangUp(dev);
    throw claimed ? Object.assign(new Error('no answer'), { hollow: true }) : e;
  }
  connected();
}
// Chrome lets go of a stuck connection when the page starts afresh.
function restart() {
  search++; attempt++;
  try { sessionStorage.setItem('trolley-lost', JSON.stringify({ back, stopOwed, text: $('lostText').textContent })); } catch {}
  location.reload();
}
function note(text) { $('welcomeNote').textContent = text; $('lostNote').textContent = text; }
async function connect() {
  if (!navigator.bluetooth) return connectHint();
  const lost = !$('app').hidden;
  search++; attempt++; if (lost) hangUp(device);   // or the trolley would be busy with the last try, and missing from the list
  note('');
  $('connect').disabled = $('again').disabled = true;
  try {
    const dev = await navigator.bluetooth.requestDevice({ filters: [{ services: [SERVICE] }] });
    if (dev !== device) dev.addEventListener('gattserverdisconnected', () => { if (dev === device && link && !link.demo) lose(link); });
    device = dev;
    note('Connecting…');
    await openLink(dev);
    note('');
  } catch (e) {
    note(e.name === 'NotFoundError' ? (/cancel/i.test(e.message) ? '' : 'No trolley found. Check that Bluetooth and Location are on, and that its blue light is blinking.')
      : e.name === 'SecurityError' ? 'Bluetooth only works when the app is opened from its own web address in Chrome.'
      : "Couldn't connect. Check that Bluetooth is on and the trolley's blue light is blinking. If it still doesn't work, close Chrome from your phone's recent apps, open it again and tap Connect.");
    if (e.hollow && lost && !$('app').hidden) return restart();
    if (lost && !$('app').hidden) reconnect();
  }
  $('connect').disabled = $('again').disabled = false;
}
function lose(via) {                      // the connection is gone, whoever noticed it first
  if (!via || link !== via) return;
  stopOwed = queue.includes('S') || (busy === via && sendingText === 'S');
  back = { moving: now.state !== IDLE, lapse: now.state !== IDLE && now.lapse };
  attempt++; link = null; queue.length = 0;
  lever.drop(); via.close(); say(''); note('');
  $('lostText').textContent = stopOwed && back.lapse ? "Stop didn't reach the trolley, so the time lapse is still running. The app will stop it as soon as it connects. To stop it now, unplug the trolley's adapter."
    : back.lapse ? 'The time lapse carries on without the phone.'
    : back.moving ? "The trolley is made to stop by itself within about 5 seconds. If it doesn't, unplug its adapter." : 'The trolley was standing still.';
  $('link').classList.remove('on'); $('linkText').textContent = 'Reconnecting…';
  document.body.classList.add('lost');
  show(); buzz(200); reconnect();
}
async function reconnect() {
  const mine = ++search;
  let hollow = 0;
  for (let i = 0; ; i++) {
    await wait(Math.min(3000, 500 + i * 400));
    if (mine !== search) return;
    if (document.hidden) continue;
    try { await openLink(device); return; }
    catch (e) {
      if (mine !== search) return;
      hollow = e.hollow ? hollow + 1 : 0;
      if (hollow >= 2) return restart();
    }
  }
}

// ---------- Demo: the trolley's own code, compiled for the browser ----------
async function demo() {
  $('welcomeNote').textContent = '';
  try {
    const { instance: { exports: t } } = await WebAssembly.instantiate(Uint8Array.from(atob(DEMO), c => c.charCodeAt(0)));
    t._initialize(); t.link(1);
    const step = ms => t.run(ms);
    let last = performance.now(), n = 0;
    const timer = setInterval(() => {
      const ms = Math.min(1000, performance.now() - last) & ~1; last += ms;
      if (performance.now() - last > 1000) last = performance.now();
      step(ms);
      const p = t.packet();
      hear(new DataView(t.memory.buffer, p, 20));
      if (n++ % 10 === 0) hear(new DataView(t.memory.buffer, p + 20, 18));
    }, 50);
    link = {
      demo: true, raw: t,
      write: async text => { const b = encoder.encode(text); new Uint8Array(t.memory.buffer, t.line(), 64).fill(0); new Uint8Array(t.memory.buffer, t.line(), 64).set(b); t.send(); },
      close: () => { clearInterval(timer); leave(); }
    };
    connected();
  } catch { $('welcomeNote').textContent = "The demo didn't start in this browser. Try it in Chrome."; }
}

let wake = null;
async function stayAwake() { try { if (link && document.visibilityState === 'visible') wake = await navigator.wakeLock.request('screen'); } catch {} }

function connected() {
  now.errors = null; now.heard = false; heardAt = performance.now(); search++;
  document.body.classList.remove('lost');
  $('restarted').hidden = true; $('welcome').hidden = true; $('app').hidden = false; $('foot').hidden = false;
  $('link').classList.add('on');
  $('linkText').textContent = link.demo ? 'Demo' : 'Connected';
  note(''); if (stopOwed) { stopOwed = false; send('S'); }
  stayAwake(); show(); drawSoon();
}
function leave() {
  search++; attempt++; link = null; back = null; stopOwed = false; queue.length = 0; lever.drop();
  Object.assign(now, { state: IDLE, hasA: false, hasB: false, pos: 0, speed: 0 });
  document.body.classList.remove('lost');
  $('welcome').hidden = false; $('app').hidden = true; $('foot').hidden = true;
  $('link').classList.remove('on'); $('linkText').textContent = 'Not connected'; say('');
  try { wake && wake.release(); } catch {} wake = null;
}
$('connect').onclick = connect;
$('demo').onclick = demo;
$('again').onclick = connect;
$('giveUp').onclick = () => { leave(); hangUp(device); };
$('link').onclick = () => {
  if (!link) { if (!$('connect').disabled) connect(); return; }
  if (!link.demo && performance.now() - heardAt > 1000) return lose(link);
  if (now.state !== IDLE && !now.lapse) return say('Stop the trolley before you disconnect.');
  const l = link; leave(); l.close();
};
document.addEventListener('visibilitychange', () => { if (document.hidden) lever.drop(); else stayAwake(); });

// ---------- Small helpers ----------
let sayTimer = 0;
function say(text) { $('message').textContent = text; clearTimeout(sayTimer); if (text) sayTimer = setTimeout(() => { $('message').textContent = ''; }, 8000); }
function buzz(ms) { try { navigator.vibrate && navigator.vibrate(ms); } catch {} }
const cm = mm => { const v = mm / 10; return (Math.abs(v) < 0.05 ? 0 : v).toFixed(1); };
const trim = n => String(Math.round(n * 100) / 100);
function clock(s) {
  if (s < 60) return trim(Math.round(s * 10) / 10) + ' s';
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), r = s % 60;
  return h ? `${h} h ${m} min` : r ? `${m} min ${r} s` : `${m} min`;
}

// ---------- Form pieces ----------
function number(el) {
  const { key, label, unit, min, max, step } = el.dataset, id = 'n-' + key;
  el.innerHTML = `<label class="lab" for="${id}">${label}</label><div class="spin"><button type="button" aria-label="Less">−</button><label class="${unit ? '' : 'bare'}"><input id="${id}" type="number" inputmode="decimal" min="${min}" max="${max}" step="any">${unit ? `<span class="u">${unit}</span>` : ''}</label><button type="button" aria-label="More">+</button></div>`;
  const input = el.querySelector('input'), [less, more] = el.querySelectorAll('button');
  const whole = ['photos', 'passes', 'shotDelay', 'lapseDelay'].includes(key);
  const put = v => { v = Math.max(+min, Math.min(+max, isFinite(v) ? v : defaults[key])); set[key] = whole ? Math.round(v) : Math.round(v * 100) / 100; input.value = set[key]; save(); show(); };
  const nudge = way => {
    let s = +step; const v = set[key];
    if (key === 'every' || key === 'shotTime') s = v < 5 || (v === 5 && way < 0) ? 0.5 : v < 60 || (v === 60 && way < 0) ? 1 : 10;
    if (key === 'photos') s = v < 50 || (v === 50 && way < 0) ? 5 : v < 500 || (v === 500 && way < 0) ? 10 : 50;
    put(way > 0 ? Math.floor(v / s + 1.0001) * s : Math.ceil(v / s - 1.0001) * s);
  };
  for (const [b, way] of [[less, -1], [more, 1]]) {   // hold to repeat
    let t = 0;
    const end = () => { clearTimeout(t); t = 0; };
    b.addEventListener('pointerdown', () => { const again = ms => { t = setTimeout(() => { nudge(way); again(70); }, ms); }; again(450); });
    for (const e of ['pointerup', 'pointerleave', 'pointercancel']) b.addEventListener(e, end);
    b.addEventListener('contextmenu', e => e.preventDefault());
    b.addEventListener('click', () => nudge(way));
  }
  input.addEventListener('input', () => { const v = parseFloat(input.value); if (v >= +min && v <= +max) { set[key] = whole ? Math.round(v) : v; save(); show(); } });
  input.addEventListener('change', () => put(parseFloat(input.value)));
  input.addEventListener('focus', () => input.select());
  input.value = set[key];
}
function choice(el) {
  const key = el.dataset.key, buttons = [...el.querySelectorAll('button')];
  const mark = () => buttons.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.v === String(set[key]))));
  buttons.forEach(b => { b.type = 'button'; b.onclick = () => { set[key] = isNaN(b.dataset.v) ? b.dataset.v : +b.dataset.v; save(); mark(); show(); }; });
  mark(); el.mark = mark;
}
document.querySelectorAll('.travel').forEach(el => {
  const k = el.dataset.for;
  el.innerHTML = `<fieldset class="field"><legend>Travel</legend><div class="choice" data-key="${k}Travel"><button data-v="ab">A to B</button><button data-v="ba">B to A</button><button data-v="dist">By distance</button></div></fieldset>
    <div class="byDist travel"><fieldset class="field"><legend>Direction from here</legend><div class="choice" data-key="${k}Dir"><button data-v="-1">Left</button><button data-v="1">Right</button></div></fieldset>
    <div class="field number" data-key="${k}Dist" data-label="Distance" data-unit="cm" data-min="0.1" data-max="500" data-step="5"></div></div>`;
});
document.querySelectorAll('.number').forEach(number);
document.querySelectorAll('.choice').forEach(choice);

// ---------- Tabs ----------
function tab(name) {
  set.tab = name; save();
  document.querySelectorAll('nav button').forEach(b => b.setAttribute('aria-selected', String(b.dataset.tab === name)));
  for (const n of ['live', 'shot', 'lapse', 'setup']) $('p-' + n).hidden = n !== name;
  window.scrollTo(0, 0);
}
document.querySelectorAll('nav button').forEach(b => b.onclick = () => { lever.drop(); tab(b.dataset.tab); });

// ---------- Live lever ----------
const lever = {
  held: false, value: 0, timer: 0, x0: 0,
  reach() { return Math.max(60, ($('lever').clientWidth - $('knob').clientWidth) / 2); },
  move(v) {
    this.value = Math.max(-1, Math.min(1, v));
    $('knob').style.transform = `translateX(${this.value * this.reach()}px)`;
    $('lever').setAttribute('aria-valuenow', Math.round(this.value * 100));
  },
  speed() {                               // fine near the middle, full speed at the ends
    const m = Math.max(0, (Math.abs(this.value) - 0.06) / 0.94);
    return Math.sign(this.value) * (0.25 * m + 0.75 * m * m) * Math.min(set.liveTop, now.top);
  },
  tell() { if (link) send('J,' + Math.round(this.speed() * 10)); },
  grab() {
    if (this.held || !link) return false;
    this.held = true; $('lever').classList.remove('back');
    clearInterval(this.timer); this.timer = setInterval(() => this.tell(), 120);
    return true;
  },
  drop() {
    if (!this.held) return;
    this.held = false; clearInterval(this.timer);
    $('lever').classList.add('back'); this.move(0);
    send('J,0'); setTimeout(() => { if (!lever.held && now.state === LIVE) send('J,0'); }, 120);
  }
};
{
  const el = $('lever');
  el.addEventListener('pointerdown', e => { if (!lever.grab()) return; el.setPointerCapture(e.pointerId); lever.x0 = e.clientX; e.preventDefault(); });
  el.addEventListener('pointermove', e => { if (lever.held) lever.move((e.clientX - lever.x0) / lever.reach()); });
  for (const n of ['pointerup', 'pointercancel', 'lostpointercapture']) el.addEventListener(n, () => lever.drop());
  el.addEventListener('contextmenu', e => e.preventDefault());
  el.addEventListener('keydown', e => { const way = { ArrowLeft: -1, ArrowRight: 1 }[e.key]; if (way) { e.preventDefault(); lever.grab(); lever.move(way * 0.7); } });
  el.addEventListener('keyup', () => lever.drop());
  el.addEventListener('blur', () => lever.drop());
}

// ---------- Working out a move ----------
function ends(k) {                        // from and to, in mm
  const way = set[k + 'Travel'];
  if (way === 'dist') return [now.pos, now.pos + set[k + 'Dir'] * set[k + 'Dist'] * 10];
  if (!now.hasA || !now.hasB) return null;
  return way === 'ab' ? [now.a, now.b] : [now.b, now.a];
}
const inside = p => !(now.hasA && now.hasB) || (p >= Math.min(now.a, now.b) - 0.5 && p <= Math.max(now.a, now.b) + 0.5);
function shortest(d, part) { return Math.max(d / (now.top * (1 - part)), Math.sqrt(1.5 * d / (MAX_ACCEL * part * (1 - part)))); }
const NEED = 'Set points A and B first: drive to each end in Live and tap Set A here and Set B here.';
const PAST = 'That goes past point A or B. Shorten the distance, or clear the points.';

function planShot() {
  const e = ends('shot');
  if (!e) return { why: NEED };
  const d = Math.abs(e[1] - e[0]), part = EASE[set.ease];
  if (d < 1) return { why: 'Points A and B are in the same place. Move one of them.' };
  if (!inside(e[1])) return { why: PAST };
  const least = Math.ceil(shortest(d, part) * 10 + 0.01) / 10;
  if (set.shotTime < least) return { why: `${cm(d)} cm needs at least ${trim(least)} s.`, least };
  const top = d / (set.shotTime * (1 - part)), all = set.passes * set.shotTime + (set.passes - 1) * 0.6;
  return { text: `${cm(d)} cm in ${clock(set.shotTime)}, up to ${trim(Math.round(top) / 10)} cm/s.` + (set.passes > 1 ? ` ${set.passes} runs take ${clock(all)}.` : ''),
    line: `M,${Math.round(e[0] * 100)},${Math.round(e[1] * 100)},${Math.round(set.shotTime * 1000)},${set.ease},${set.shotDelay},${set.passes}` };
}
function planLapse() {
  const e = ends('lapse');
  if (!e) return { why: NEED };
  const d = Math.abs(e[1] - e[0]), n = set.photos, gap = set.every;
  if (d < 1) return { why: 'Points A and B are in the same place. Move one of them.' };
  if (!inside(e[1])) return { why: PAST };
  const each = d / (n - 1);
  if (set.lapseMode) {
    const free = gap - set.still - Math.min(0.4, gap * 0.1);
    if (free < 0.2) return { why: `There's no time left to move. Stand still for less than ${trim(Math.max(0.2, Math.floor((gap - Math.min(0.4, gap * 0.1) - 0.2) * 10) / 10))} s, or leave more time between photos.` };
    if (Math.min(free, 3) < shortest(each, 0.45)) return { why: `The trolley can't move ${trim(each / 10)} cm between photos that quickly. Add photos or time.` };
  } else {
    const T = gap * (n - 1);
    if (T < shortest(d, 0.05)) return { why: 'That is too fast for the trolley. Add photos or time.' };
  }
  return { text: `Takes ${clock(gap * (n - 1) + (set.lapseMode ? set.still : 0))}. Makes ${trim(Math.round(n / 25 * 10) / 10)} s of video at 25 fps. The trolley moves ${each < 10 ? trim(each) + ' mm' : cm(each) + ' cm'} per photo.`,
    line: `L,${Math.round(e[0] * 100)},${Math.round(e[1] * 100)},${Math.round(gap * 1000)},${n},${set.lapseMode ? Math.round(set.still * 1000) : 0},${set.lapseDelay}` };
}
function start(plan) { const p = plan(); if (p.line && now.state === IDLE) { say(''); window.scrollTo(0, 0); send(p.line); } }

$('shotGo').onclick = () => start(planShot);
$('lapseGo').onclick = () => start(planLapse);
$('shotFix').onclick = () => { const p = planShot(); if (p.least) { set.shotTime = p.least; $('n-shotTime').value = p.least; save(); show(); } };
$('stop').onclick = () => { lever.drop(); send('S'); buzz(30); };
$('setA').onclick = () => { send('A'); buzz(20); };
$('setB').onclick = () => { send('B'); buzz(20); };
$('goA').onclick = () => send('G,' + Math.round(now.a * 100));
$('goB').onclick = () => send('G,' + Math.round(now.b * 100));
$('clearAB').onclick = () => send('X');
$('free').onclick = () => { send('F'); say('The motor is free. Push the trolley where you want it.'); };
$('swap').onclick = () => { send('I,' + (now.invert ? 0 : 1)); say('Left and right are swapped.'); };
$('calDrive').onclick = () => { if (now.hasA && now.hasB) send('X'); send('G,' + Math.round((now.pos + 500) * 100)); };
$('calSave').onclick = () => {
  const steps = Math.round(now.steps * 50 / set.measured);
  if (steps < 60000 || steps > 260000) return say('That is too far from 50 cm to be right. Measure again.');
  send('K,' + steps); set.measured = 50; $('n-measured').value = 50; save(); say('Saved. Drive 50 cm again to check it.');
};

// ---------- Drawing the page ----------
let shown = '';
function show() {
  if ($('app').hidden) return;
  const idle = now.state === IDLE, lost = !link, run = [TO_START, WAITING, MOVING, HOLDING].includes(now.state) || (now.state === STOPPING && !$('running').hidden);
  $('stop').classList.toggle('hot', !idle); $('stop').disabled = lost;
  $('lost').hidden = !lost; $('foot').hidden = lost;
  $('running').hidden = !run || lost; $('panels').hidden = run || lost;
  document.querySelectorAll('nav button').forEach(b => b.disabled = run);
  const both = now.hasA && now.hasB;
  $('setA').textContent = now.hasA ? 'Move A here' : 'Set A here'; $('setB').textContent = now.hasB ? 'Move B here' : 'Set B here';
  $('goA').hidden = !both; $('goB').hidden = !both; $('clearAB').hidden = !(now.hasA || now.hasB);
  if (both) { $('setA').textContent = 'Set A'; $('setB').textContent = 'Set B'; }
  for (const id of ['setA', 'setB', 'goA', 'goB', 'clearAB', 'free', 'swap', 'calDrive', 'calSave']) $(id).disabled = !idle || lost;

  if (run) {
    let title = '', big = '', note = '', s = now.left / 1000;
    if (now.state === TO_START) { title = 'Driving there'; big = '…'; }
    if (now.state === WAITING) { title = now.lapse ? 'Time lapse starts in' : 'Shot starts in'; big = String(Math.ceil(s)); note = now.lapse ? "Start your camera's interval timer at zero." : ''; }
    if (now.state === MOVING || now.state === HOLDING) {
      if (now.lapse) { title = `Photo ${now.photos} of ${set.photos}`; big = short(s); note = 'left. You can lock the phone; the trolley carries on.'; }
      else { title = set.passes > 1 ? `Run ${now.pass} of ${set.passes}` : 'Shooting'; big = s < 60 ? s.toFixed(1) : short(s); note = s < 60 ? 'seconds left' : 'left'; }
    }
    if (now.state === STOPPING) { title = 'Stopping'; big = '…'; }
    const key = title + big + note;
    if (key !== shown) { shown = key; $('runTitle').textContent = title; $('runBig').textContent = big; $('runNote').textContent = note; }
    $('runBar').value = now.progress;
  }

  for (const [k, plan, sum, go] of [['shot', planShot, 'shotSum', 'shotGo'], ['lapse', planLapse, 'lapseSum', 'lapseGo']]) {
    const p = plan(), text = p.text || p.why;
    if ($(sum).textContent !== text) $(sum).textContent = text;
    $(go).disabled = !p.line || !idle || lost;
    document.querySelector(`.travel[data-for=${k}] .byDist`).hidden = set[k + 'Travel'] !== 'dist';
    if (k === 'shot') { $('shotFix').hidden = !p.least; if (p.least) $('shotFix').textContent = `Use ${trim(p.least)} s`; }
  }
  $('stillField').hidden = !set.lapseMode;
}
function short(s) { s = Math.ceil(s); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), r = String(s % 60).padStart(2, '0'); return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`; }

// The ruler slides under a fixed mark, like the scale engraved on the trolley's plate.
const canvas = $('ruler'), pen = canvas.getContext('2d');
let drawing = false, smooth = 0;
function drawSoon() { if (!drawing) { drawing = true; requestAnimationFrame(draw); } }
function draw() {
  drawing = false;
  if ($('app').hidden) return;
  const w = canvas.clientWidth, h = canvas.clientHeight, r = devicePixelRatio || 1;
  if (canvas.width !== Math.round(w * r) || canvas.height !== Math.round(h * r)) { canvas.width = Math.round(w * r); canvas.height = Math.round(h * r); }
  const age = Math.min(0.25, (performance.now() - now.at) / 1000), here = now.pos + now.speed * age;
  smooth = Math.abs(here - smooth) > 60 ? here : smooth + (here - smooth) * 0.35;
  $('pos').textContent = cm(smooth);
  const px = 2.2, mid = w / 2, X = mm => mid + (mm - smooth) * px, base = h - 18;
  pen.setTransform(r, 0, 0, r, 0, 0); pen.clearRect(0, 0, w, h);
  if (now.hasA && now.hasB) { const a = X(Math.min(now.a, now.b)), b = X(Math.max(now.a, now.b)); pen.fillStyle = '#333b44'; pen.fillRect(Math.max(0, a), 26, Math.min(w, b) - Math.max(0, a), base - 26); }
  pen.textAlign = 'center'; pen.font = '500 14px Barlow, sans-serif';
  const first = Math.floor((smooth - mid / px) / 5) * 5, last = smooth + mid / px;
  for (let mm = first; mm <= last + 5; mm += 5) {
    const x = Math.round(X(mm) * r) / r, ten = mm % 50 === 0, one = mm % 10 === 0;
    pen.fillStyle = ten ? '#f3f2ec' : '#8a949e'; const len = ten ? 26 : one ? 16 : 9;
    pen.fillRect(x - 0.75, base - len, 1.5, len);
    if (ten) pen.fillText(String(mm / 10), x, h - 3);
  }
  pen.font = '600 16px Barlow, sans-serif';
  const flags = [[now.hasA, now.a, 'A'], [now.hasB, now.b, 'B']].filter(f => f[0]);
  for (const [, at, name] of flags) {
    const x = X(at), off = x < 14 ? -1 : x > w - 14 ? 1 : 0, fx = off < 0 ? 14 : off > 0 ? w - 14 : x;
    pen.fillStyle = '#f3f2ec'; if (!off) pen.fillRect(x - 1, 4, 2, base - 4);
    pen.beginPath(); pen.arc(fx, 14, 12, 0, 7); pen.fill();
    pen.fillStyle = '#262c33'; pen.fillText(name, fx, 19.5);
  }
  pen.fillStyle = '#efe3b4'; pen.fillRect(mid - 1.5, 26, 3, base - 22);
  pen.beginPath(); pen.moveTo(mid - 9, 24); pen.lineTo(mid + 9, 24); pen.lineTo(mid, 38); pen.closePath(); pen.fill();
  drawSoon();
}

tab(['live', 'shot', 'lapse', 'setup'].includes(set.tab) ? set.tab : 'live');
if (!navigator.bluetooth) connectHint();
try {                                     // this page has just started afresh after losing the trolley
  const was = JSON.parse(sessionStorage.getItem('trolley-lost') || 'null');
  sessionStorage.removeItem('trolley-lost');
  if (was) {
    back = was.back; stopOwed = !!was.stopOwed;
    $('restarted').hidden = false;
    $('restartedText').textContent = was.text;
  }
} catch {}
function connectHint() { $('welcomeNote').textContent = /iPhone|iPad/.test(navigator.userAgent) ? "iPhones and iPads don't allow this. Open the page in Chrome on an Android phone." : 'To control the real trolley, open this page in Chrome on your Android phone.'; }
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});

// The trolley's own movement code (motion.h), compiled for the demo.
var DEMO = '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';
