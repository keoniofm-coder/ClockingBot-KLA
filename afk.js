// ================== AFK : ÉCRAN PARTAGÉ ET MESSAGES WYSPER ==================
// Pendant leur shift (clock in), les chatteurs restent dans un vocal avec leur écran partagé (EN DIRECT).
// Le bot regarde toutes les 30 secondes :
//  - 📴 Écran : dans un vocal sans partager son écran, ou 🔇 pas dans un vocal, depuis AFK_ECRAN_MIN minutes (2)
//  - 💤 Messages (AFK_MSG_MIN ou AFK_MIN minutes, 10 par défaut) : aucun message envoyé sur Wysper alors qu'il y avait du
//    travail pour lui (GET /stats/hours relu chaque minute : messages envoyés par membre et par compte, reçus par compte).
//    Wysper ne donne les messages reçus que par compte (la modèle), pas par box : une box calme ne doit pas passer pour AFK.
//    Donc pendant son silence, sur ses comptes Telegram : au moins FAN_MIN (3) messages de fans, ET si d'autres membres
//    travaillent sur ces comptes (ils y ont écrit ces 30 dernières minutes), au moins la moitié d'entre eux ont envoyé
//    PEER_MIN (3) messages ou plus pendant ce temps (le trafic arrive bien dans les box). Seul sur le compte : les fans suffisent.
//    AFK_MSG=off coupe cette alerte (ses alertes déjà notées sont alors retirées de l'app).
// Une alerte par absence dans le salon Activité Chatteurs (ACTIVITY_CHANNEL_ID, le même que les arrivées et départs
// du vocal), modifiée à son retour (« ✅ … · 📴 sans écran 8 min (21h04 → 21h12) »).
// Seulement pendant les heures de son shift (un clock out oublié après la fin du shift ne compte pas).
// Rien pendant une coupure ; pendant un 🔋 Backup (courant coupé), seulement les messages.
// Chaque absence est notée dans l'app pour le Suivi des chatteurs :
// afk/<jour du shift>.list[id] = { cid, uid, name, k: "ecran" | "msg", why, from, to, min, slot, end, v }
// (v: 2 sur les alertes « messages » qui regardent les collègues ; celles d'avant, sans v, sont retirées une fois)
const appSync = require("./app-sync");
const wysper = require("./wysper");

const { addDays, parisParts } = appSync;
const OFF = /^(off|0|non|false)$/i.test((process.env.AFK || "").trim());
const envMin = (...ks) => { for (const k of ks) { const v = Number(process.env[k]); if (v > 0) return v; } return null; };
const MIN = envMin("AFK_ECRAN_MIN") ?? 2; // écran coupé ou hors du vocal
const MS = MIN * 60e3;
const MSG_ON = !/^(off|0|non|false)$/i.test((process.env.AFK_MSG || "").trim());
const MSG_MS = (envMin("AFK_MSG_MIN", "AFK_MIN") ?? 10) * 60e3; // aucun message
const FAN_MIN = 3; // messages de fans sur ses comptes pendant son silence
const PEER_MIN = 3; // messages envoyés par un collègue pendant son silence pour dire qu'il est occupé
const TEAM_WIN = 30 * 60e3; // collègues = autres membres qui ont écrit sur ses comptes ces 30 dernières minutes
const MSG_V = 2; // version de la règle des alertes « messages »
const CHANNEL_ID = (process.env.ACTIVITY_CHANNEL_ID ?? "1582032763261943809").trim();
const EVERY = 30e3; // regard sur les vocaux et les clock in
const WY_EVERY = 60e3; // Wysper relu chaque minute
const WY_STALE = 4 * 60e3; // Wysper muet depuis 4 min (erreur) : pas de nouvelle alerte « messages »
const EDIT_EVERY = 2 * 60e3; // la durée d'une alerte en cours est remise à jour toutes les 2 minutes
const ACC_RECENT = 6 * 3600e3; // comptes Telegram où il a écrit dans les 6 dernières heures

// Fourni par index.js : client, getData(), saveData(), fmtTime(t), nameOf(uid), namesOf(uid),
// shiftOf(uid) -> { label: « 🌆 SOIR · Anna 🍑 », slot, date, start, end }, note(payload) (une annonce du salon box)
const ctx = {};
const num = (v) => Number(v) || 0;
const sid = (v) => (v == null ? "" : String(v));
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
// minutes entre deux heures, comme on les lit (21h04 → 21h12 = 8 min)
const fl = (t) => t - (((t % 60000) + 60000) % 60000);
const mins = (from, to) => Math.max(1, Math.round((fl(to) - fl(from)) / 60000));
const dur = (from, to) => {
  const m = mins(from, to);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")}`;
};
const hm = (t) => ctx.fmtTime(t);

// ---------- État ----------
let startedAt = Date.now();
// uid -> { clockIn, scr: { ok, seen, alert }, msg: { last, seen, alert } } : ok = dernier instant où son écran était
// visible (ou son clock in), last = son dernier message Wysper (ou son clock in)
const W = new Map();
// Wysper : compteurs vus au dernier relevé
const wy = {
  at: 0, ok: 0, seeded: new Set(),
  sent: new Map(), // « agence|membre|compte|heure » -> messages envoyés
  recv: new Map(), // « agence|compte|heure » -> messages reçus
  sentAt: new Map(), // membre -> heure de son dernier message vu
  accOf: new Map(), // membre -> Map(compte -> heure de sa dernière heure d'activité)
  names: new Map(), // membre -> nom Wysper
  accName: new Map(), // compte -> nom de la modèle sur Wysper
  evS: [], // [heure du relevé, membre, compte, messages envoyés en plus] des 6 dernières heures
  evR: [], // [heure du relevé, compte, messages de fans en plus]
  log: [], // [heure, membres qui ont écrit, comptes qui ont reçu] des 60 derniers relevés (config/afkState)
};

// ---------- Wysper ----------
async function pollWysper(now = Date.now()) {
  const keys = wysper.keys();
  wy.at = now;
  if (!keys.length) return false;
  const today = parisParts(now).date;
  const q = { from: addDays(today, -1), to: today, tz: "Europe/Paris" };
  let any = false, nS = 0, nR = 0;
  for (const a of keys) {
    let r;
    try {
      r = await wysper.api("/stats/hours", q, a.key);
    } catch (e) {
      console.warn(`AFK (Wysper, agence ${a.id}) :`, e.message);
      continue;
    }
    any = true;
    const first = !wy.seeded.has(a.id); // premier relevé : on prend les compteurs tels quels, sans rien compter
    for (const x of r.hours || []) {
      const acc = sid(x.account?.telegram_id);
      if (!acc || !x.hour) continue;
      if (x.account?.name) wy.accName.set(acc, x.account.name);
      const k = `${a.id}|${acc}|${x.hour}`, v = num(x.received), p = wy.recv.get(k);
      if (!first && v > (p ?? 0)) { wy.evR.push([now, acc, v - (p ?? 0)]); nR++; }
      if (p == null || v > p) wy.recv.set(k, v);
    }
    for (const x of r.members || []) {
      const acc = sid(x.account?.telegram_id), u = sid(x.member?.user_id);
      if (!acc || !u || !x.hour) continue;
      if (x.member?.name) wy.names.set(u, x.member.name);
      const hs = Date.parse(x.hour);
      const m = wy.accOf.get(u) || new Map();
      if (num(x.sent) > 0 && !(m.get(acc) >= hs)) m.set(acc, hs);
      wy.accOf.set(u, m);
      const k = `${a.id}|${u}|${acc}|${x.hour}`, v = num(x.sent), p = wy.sent.get(k);
      if (!first && v > (p ?? 0)) { wy.sentAt.set(u, now); wy.evS.push([now, u, acc, v - (p ?? 0)]); nS++; }
      if (p == null || v > p) wy.sent.set(k, v);
    }
    wy.seeded.add(a.id);
  }
  // heures de plus de deux jours : plus dans la fenêtre relue
  const old = now - 50 * 3600e3;
  for (const mp of [wy.sent, wy.recv]) for (const k of mp.keys()) if (Date.parse(k.slice(k.lastIndexOf("|") + 1)) < old) mp.delete(k);
  for (const ev of [wy.evS, wy.evR]) { const i = ev.findIndex((e) => e[0] >= now - ACC_RECENT); ev.splice(0, i < 0 ? ev.length : i); }
  if (any) {
    wy.ok = now;
    wy.log.push([now, nS, nR]);
    if (wy.log.length > 60) wy.log.splice(0, wy.log.length - 60);
  }
  return any;
}

// Travail pour lui pendant son silence (depuis since), sur ses comptes : messages des fans, et ce que les autres
// membres qui travaillent sur ces comptes ont envoyé. ok = de quoi dire qu'il aurait dû répondre.
function traffic(mems, accs, since, now) {
  const me = new Set(mems);
  let fans = 0;
  for (const [t, acc, n] of wy.evR) if (t > since && accs.has(acc)) fans += n;
  const peers = new Map(), team = new Set();
  for (const [t, u, acc, n] of wy.evS) {
    if (me.has(u) || !accs.has(acc)) continue;
    if (t > Math.min(since, now - TEAM_WIN)) team.add(u);
    if (t > since) peers.set(u, (peers.get(u) || 0) + n);
  }
  const busy = [...peers.values()].filter((n) => n >= PEER_MIN).length;
  const sent = [...peers.values()].reduce((x, n) => x + n, 0);
  const ok = fans >= FAN_MIN && (!team.size || busy >= Math.ceil(team.size / 2));
  return { fans, team: team.size, busy, sent, ok };
}

// Liens de l'app (cache 5 min) : nom Wysper -> chatteur, modèle -> comptes Telegram de l'agence
let appC = { at: 0, v: null };
async function appInfo(now = Date.now()) {
  if (appC.v && now - appC.at < 5 * 60e3) return appC.v;
  const [imp, st, chatters, cat, ws] = await Promise.all([
    appSync.getDoc("config", "import"), appSync.getDoc("config", "wysperState"), appSync.collMap("chatters"), appSync.appCatalog(),
    appSync.getDoc("config", "wystatsState").catch(() => null),
  ]);
  const w = imp?.whysper || {};
  const pid = (w.platformId && cat.platforms[w.platformId] && w.platformId) ||
    Object.keys(cat.platforms).find((k) => /telegram/i.test(cat.platforms[k].name || "")) || "";
  const tgOf = {};
  for (const [tg, nm] of Object.entries(st?.accts || {})) {
    const mid = wysper.linkOf(w.models || {}, cat.models, nm);
    if (mid && mid !== "-") (tgOf[mid] ||= []).push(String(tg));
  }
  // membres Wysper vus ces 31 derniers jours (relevé des stats) : même ceux qui n'ont encore rien fait aujourd'hui
  const names = new Map(Object.entries(ws?.names?.u || {}).map(([u, v]) => [String(u), Array.isArray(v) ? v[0] : v]).filter(([, nm]) => nm));
  appC = { at: now, v: { linksC: w.chatters || {}, chatters, pid, tgOf, names } };
  return appC.v;
}
// Comptes Telegram prévus pour lui sur ce shift (planning : modèle|Telegram), cache 5 min
const planC = new Map();
async function plannedTg(uid, sh, info, now) {
  const k = `${uid}|${sh.date}|${sh.slot}`;
  const c = planC.get(k);
  if (c && now - c.at < 5 * 60e3) return c.v;
  const p = await appSync.plannedFor(uid, ctx.namesOf(uid), sh.slot, sh.date).catch(() => null);
  const v = [...new Set((p?.accts || []).filter((a) => info.pid && a.endsWith("|" + info.pid)).flatMap((a) => info.tgOf[a.split("|")[0]] || []))];
  planC.set(k, { at: now, v });
  return v;
}

// Coupures et backups en cours, par chatteur de l'app (null si le pointage n'a pas pu être lu)
async function marksNow(now) {
  if (!appSync.enabled()) return new Map();
  try {
    const today = parisParts(now).date;
    const days = await Promise.all([addDays(today, -1), today].map((d) => appSync.readMarks(d)));
    const out = new Map();
    for (const m of days.flatMap((x) => Object.values(x || {}))) {
      if (!m?.chatterId) continue;
      const o = out.get(m.chatterId) || {};
      if (m.status === "coupure" && m.cutAt && !m.cutEnd && m.cutAt <= now) o.cut = Math.max(o.cut || 0, m.cutAt);
      if (m.bkAt && !m.bkEnd) o.bk = true;
      out.set(m.chatterId, o);
    }
    return out;
  } catch (e) {
    console.warn("AFK (pointage) :", e.message);
    return null;
  }
}

// ---------- Salon Activité Chatteurs ----------
let chan = null, chanTry = 0, warned = false;
async function channel() {
  if (chan) return chan;
  if (!CHANNEL_ID || Date.now() - chanTry < 5 * 60e3) return null;
  chanTry = Date.now();
  try {
    chan = await ctx.client.channels.fetch(CHANNEL_ID);
    return chan;
  } catch (e) {
    console.error("Salon Activité Chatteurs :", e.message);
    if (!warned && ctx.note) {
      warned = true;
      await ctx.note({ content: `⚠️ Je n'arrive pas à ouvrir le salon <#${CHANNEL_ID}> pour les alertes AFK (${String(e.message).slice(0, 120)}). Dans les réglages de ce salon › Permissions, donne au rôle du bot ✅ Voir le salon et ✅ Envoyer des messages.`, allowedMentions: { parse: [] } }).catch(() => {});
    }
    return null;
  }
}

// ---------- Alertes ----------
const HEAD = {
  vocal: (u, c) => (c ? `🔇 <@${u}> **n'est pas venu dans le vocal**` : `🔇 <@${u}> **n'est pas dans le vocal**`),
  ecran: (u, c) => (c ? `📴 <@${u}> **n'a pas partagé son écran**` : `📴 <@${u}> **ne partage pas son écran**`),
  msg: (u, c) => (c ? `💤 <@${u}> **n'a envoyé aucun message**` : `💤 <@${u}> **n'envoie plus de messages**`),
};
const END = {
  back: (a) => `✅ <@${a.uid}> ${a.k === "msg" ? "envoie de nouveau des messages" : "partage de nouveau son écran"}`,
  cut: (a) => `⚡ <@${a.uid}> en coupure`,
  bk: (a) => `🔋 <@${a.uid}> sur backup`,
  out: (a) => `❌ <@${a.uid}> clock out`,
  fin: (a) => `⏹️ <@${a.uid}> fin du shift`,
};
// « pendant ce temps sur Anna : 9 messages de fans, ses collègues en ont envoyé 14 »
const pl = (n, w) => `${n} ${w}${n > 1 ? "s" : ""}`;
const trafTxt = (a) => `pendant ce temps${a.where ? ` sur ${a.where}` : ""} : ${pl(a.fans, "message")} de fans, ` +
  (a.alone ? "personne d'autre n'y répond" : `ses collègues en ont envoyé ${a.peers || 0}`);
function text(a, now) {
  const kind = a.k === "msg" ? "msg" : a.why;
  if (!a.end) {
    const since = a.fromClock ? `depuis son clock in à ${hm(a.from)}` : a.fromStart ? `depuis le début du shift à ${hm(a.from)}` : `depuis ${hm(a.from)}`;
    // l'écran : il a changé d'état depuis l'alerte (quitté le vocal, ou revenu sans partager)
    const moved = a.k !== "msg" && a.why0 && a.why !== a.why0;
    const head = moved
      ? `${a.why === "vocal" ? `🔇 <@${a.uid}> **n'est plus dans le vocal**` : `📴 <@${a.uid}> **est revenu dans le vocal sans partager son écran**`} · sans écran ${since}`
      : `${HEAD[kind](a.uid, a.fromClock || a.fromStart)} ${since}`;
    return [`${head} (${dur(a.from, now)})`, a.k === "msg" && a.fans ? trafTxt(a) : "", a.label].filter(Boolean).join(" · ");
  }
  const what = a.k === "msg" ? `💤 sans message ${dur(a.from, a.end)}` : `${a.vocal ? "🔇" : "📴"} sans écran ${dur(a.from, a.end)}`;
  return [`${(END[a.reason] || END.out)(a)} à ${hm(a.end)}`, `${what} (${hm(a.from)} → ${hm(a.end)})`, a.label].filter(Boolean).join(" · ");
}
async function send(a, now) {
  const content = text(a, now);
  if (content === a.text) return;
  a.text = content;
  a.editAt = now;
  const ch = await channel();
  if (!ch) return;
  try {
    if (a.msgId) await ch.messages.edit(a.msgId, { content, allowedMentions: { parse: [] } });
    else a.msgId = (await ch.send({ content, allowedMentions: { parse: [] } })).id;
  } catch (e) {
    console.error("Alerte AFK :", e.message);
  }
}
async function record(a) {
  if (!appSync.enabled() || !a.date) return;
  const row = {
    cid: a.cid || null, uid: a.uid, name: ctx.nameOf(a.uid), k: a.k === "msg" ? "msg" : "ecran", why: a.k === "msg" ? null : a.vocal ? "vocal" : "ecran",
    from: a.from, to: a.end || null, min: a.end ? mins(a.from, a.end) : null, slot: a.slot || null, end: a.reason || null,
  };
  if (a.k === "msg") row.v = a.v || MSG_V;
  await appSync.mergeDoc("afk", a.date, { date: a.date, list: { [a.id]: row } }, { date: a.date, list: {} })
    .catch((e) => console.error("AFK (app) :", e.message));
}
// mémoire du bot (data.afk) : les alertes ouvertes, pour les retrouver après un redémarrage
function persist() {
  const d = ctx.getData();
  d.afk = {};
  for (const [uid, w] of W) {
    const o = { clockIn: w.clockIn, scr: w.scr.alert || null, msg: w.msg.alert || null };
    if (o.scr || o.msg) d.afk[uid] = o;
  }
  ctx.saveData();
}
async function open(w, part, a, now) {
  w[part].alert = { id: newId(), ...a };
  await send(w[part].alert, now);
  await record(w[part].alert);
  persist();
}
async function close(w, part, reason, end) {
  const a = w[part].alert;
  if (!a) return;
  w[part].alert = null;
  // ouverte après la fin de son shift (clock out oublié), ou alerte « messages » coupée : ce n'était pas une absence
  if (reason === "drop" || (reason === "fin" && a.from >= end - 60e3)) {
    const ch = a.msgId ? await channel() : null;
    if (ch) await ch.messages.delete(a.msgId).catch((e) => console.error("Alerte AFK (suppression) :", e.message));
    if (appSync.enabled() && a.date) await appSync.mergeDoc("afk", a.date, { date: a.date, list: { [a.id]: null } }, { date: a.date, list: {} }).catch((e) => console.error("AFK (app) :", e.message));
    persist();
    return;
  }
  a.end = Math.max(a.from + 60e3, end);
  a.reason = reason;
  await send(a, end);
  await record(a);
  persist();
}
async function refresh(a, now, patch = {}) {
  Object.assign(a, patch);
  if (now - (a.editAt || 0) >= EDIT_EVERY || text(a, now).split(" (")[0] !== String(a.text).split(" (")[0]) await send(a, now);
}

// Alertes retirées de l'app (elles comptent dans la présence) sur les 4 derniers jours : les alertes « messages », toutes
// quand elles sont coupées (all), sinon celles de l'ancienne règle (sans v : elles ne regardaient pas les collègues) ;
// et celles notées après la fin du shift (clock out oublié, avant la correction des heures du shift)
const afterShift = (r, d) => r.slot && appSync.START_OF[r.slot] != null && r.from >= appSync.parisMs(d, appSync.START_OF[r.slot]) + 6 * 3600e3;
async function dropMsgRows(now, all = true) {
  const today = parisParts(now).date;
  let n = 0;
  for (let k = -3; k <= 0; k++) {
    const d = addDays(today, k), doc = await appSync.getDoc("afk", d);
    const ids = Object.entries(doc?.list || {}).filter(([, r]) => r && ((r.k === "msg" && (all || !(r.v >= MSG_V))) || afterShift(r, d))).map(([id]) => id);
    if (!ids.length) continue;
    await appSync.mergeDoc("afk", d, { date: d, list: Object.fromEntries(ids.map((id) => [id, null])) }, { date: d, list: {} });
    n += ids.length;
  }
  if (n) console.log(`AFK : ${n} alerte(s) retirée(s) de l'app (${all ? "alerte messages coupée" : "ancienne règle"} ou après la fin du shift).`);
  return n;
}

// ---------- Le regard toutes les 30 s ----------
let busy = false, restored = false, stateAt = 0;
async function tick(now = Date.now()) {
  if (OFF || busy) return null;
  busy = true;
  try {
    const data = ctx.getData();
    const sessions = data.sessions || {};
    // après un redémarrage : les alertes encore ouvertes repartent de là où elles étaient
    if (!restored) {
      restored = true;
      for (const [uid, o] of Object.entries(data.afk || {})) {
        const s = sessions[uid];
        const w = { clockIn: o.clockIn, scr: { ok: o.scr?.from ?? now, seen: true, alert: o.scr || null }, msg: { last: o.msg?.from ?? now, alert: o.msg || null } };
        W.set(uid, w);
        // alerte « messages » coupée, ou ouverte avec l'ancienne règle (sans regarder les collègues) : retirée
        if (!MSG_ON || (o.msg && !(o.msg.v >= MSG_V))) {
          await close(w, "msg", "drop", now);
          w.msg.last = Math.max(o.clockIn || 0, startedAt, (s && ctx.shiftOf(uid)?.start) || 0);
        }
        if (!s || s.clockIn !== o.clockIn) for (const p of ["scr", "msg"]) await close(w, p, "out", now);
      }
      if (appSync.enabled() && (!MSG_ON || !(data.afkMsgV >= MSG_V))) {
        try {
          await dropMsgRows(now, !MSG_ON);
          if (MSG_ON) { data.afkMsgV = MSG_V; ctx.saveData(); }
        } catch (e) {
          console.warn("AFK (app) :", e.message);
        }
      }
    }
    if (MSG_ON && now - wy.at >= WY_EVERY) await pollWysper(now).catch((e) => console.warn("AFK (Wysper) :", e.message));
    if (appSync.enabled() && now - stateAt >= 5 * 60e3) {
      stateAt = now;
      const open = [...W].flatMap(([uid, w]) => ["scr", "msg"].filter((p) => w[p].alert).map((p) => [uid, p, w[p].alert.from]));
      appSync.putDoc("config", "afkState", { at: now, startedAt, wyOk: wy.ok, polls: wy.log.slice(-30), open, min: MIN })
        .catch((e) => console.warn("AFK (état) :", e.message));
    }
    // clock out : ses alertes se ferment
    for (const [uid, w] of [...W]) {
      const s = sessions[uid];
      if (s && s.clockIn === w.clockIn) continue;
      const out = (data.historique || []).find((h) => h.userId === uid && h.clockIn === w.clockIn)?.clockOut;
      for (const p of ["scr", "msg"]) await close(w, p, "out", Math.min(now, out || now));
      W.delete(uid);
    }
    const uids = Object.keys(sessions);
    if (!uids.length) return { n: 0 };
    const marks = await marksNow(now);
    const guild = ctx.client?.guilds?.cache?.get(ctx.guildId) || null;
    const wyOk = wy.ok && now - wy.ok < WY_STALE;
    const info = MSG_ON && wyOk && appSync.enabled() ? await appInfo(now).catch((e) => (console.warn("AFK (app) :", e.message), null)) : null;
    let n = 0;
    for (const uid of uids) {
      const s = sessions[uid];
      const sh = ctx.shiftOf(uid) || {};
      let w = W.get(uid);
      if (!w) {
        const t0 = Math.max(s.clockIn, startedAt, sh.start || 0);
        w = { clockIn: s.clockIn, scr: { ok: t0, seen: false, alert: null }, msg: { last: t0, alert: null } };
        W.set(uid, w);
      }
      const c = appSync.enabled() ? await appSync.chatterOf(uid, ctx.namesOf(uid), false).catch(() => null) : null;
      const cid = c?.id || "";
      const mk = (marks && cid && marks.get(cid)) || {};
      const base = { uid, cid, slot: sh.slot, date: sh.date, label: sh.label || "" };
      // hors des heures de son shift (avant le début, ou clock out oublié après la fin) : rien
      if (sh.start && (now < sh.start || now >= sh.end)) {
        for (const p of ["scr", "msg"]) await close(w, p, "fin", Math.min(now, sh.end));
        w.scr.ok = now; w.msg.last = now;
        continue;
      }
      const near = (t, ref) => ref && t - ref < 60e3 && t >= ref - 1000;
      // en coupure : rien n'est compté, l'absence repart de zéro à son retour
      if (mk.cut) {
        for (const p of ["scr", "msg"]) await close(w, p, "cut", Math.min(now, mk.cut));
        w.scr.ok = now; w.msg.last = now;
        continue;
      }
      // 📴 écran
      if (guild) {
        const vs = guild.voiceStates.cache.get(uid);
        const why = !vs?.channelId ? "vocal" : !vs.streaming ? "ecran" : "";
        if (!why || mk.bk) {
          if (!why) w.scr.seen = true;
          w.scr.ok = now;
          await close(w, "scr", why ? "bk" : "back", now);
        } else if (w.scr.alert) {
          await refresh(w.scr.alert, now, { why, vocal: w.scr.alert.vocal || why === "vocal" });
        } else if (now - w.scr.ok >= MS && marks) {
          await open(w, "scr", { ...base, k: "scr", why, why0: why, vocal: why === "vocal", from: w.scr.ok, fromClock: !w.scr.seen && near(w.scr.ok, s.clockIn), fromStart: !w.scr.seen && !near(w.scr.ok, s.clockIn) && near(w.scr.ok, sh.start) }, now);
          n++;
        }
      }
      // 💤 messages Wysper
      if (info && cid) {
        const all = new Map([...info.names, ...wy.names]);
        const mems = [...all].filter(([, nm]) => wysper.linkOf(info.linksC, info.chatters, nm) === cid).map(([u]) => u);
        const accs = new Set(await plannedTg(uid, sh, info, now));
        for (const u of mems) for (const [acc, hs] of wy.accOf.get(u) || []) if (now - hs < ACC_RECENT) accs.add(acc);
        if (mems.length && accs.size) {
          const last = Math.max(w.msg.last, ...mems.map((u) => wy.sentAt.get(u) || 0));
          if (last > w.msg.last) {
            w.msg.last = last;
            w.msg.seen = true;
            await close(w, "msg", "back", last);
          }
          // du trafic pour lui pendant son silence : des fans écrivent, et ses collègues sur ces comptes répondent
          const tr = traffic(mems, accs, w.msg.last, now);
          const where = [...new Set([...accs].map((acc) => wy.accName.get(acc)).filter(Boolean))].join(" / ");
          const a = w.msg.alert;
          if (a) await refresh(a, now, { fans: Math.max(a.fans || 0, tr.fans), peers: Math.max(a.peers || 0, tr.sent), alone: a.alone && !tr.team, where: where || a.where });
          else if (now - w.msg.last >= MSG_MS && tr.ok && marks) {
            await open(w, "msg", { ...base, k: "msg", v: MSG_V, fans: tr.fans, peers: tr.sent, alone: !tr.team, where, from: w.msg.last, fromClock: !w.msg.seen && near(w.msg.last, s.clockIn), fromStart: !w.msg.seen && !near(w.msg.last, s.clockIn) && near(w.msg.last, sh.start) }, now);
            n++;
          }
        }
      }
    }
    return { n };
  } finally {
    busy = false;
  }
}

// Changement dans un vocal (partage lancé ou coupé) : l'heure exacte, et l'alerte fermée tout de suite
let soonT = null;
function onVoice(o, n) {
  const uid = n?.id || o?.id;
  const w = uid && W.get(uid);
  if (!w) return;
  const was = !!o?.channelId && !!o?.streaming, is = !!n?.channelId && !!n?.streaming;
  if (was === is) return;
  w.scr.ok = Date.now();
  if (is) w.scr.seen = true;
  if (is && w.scr.alert && !soonT) soonT = setTimeout(() => { soonT = null; tick().catch((e) => console.error("AFK :", e.message)); }, 1500);
}

function start() {
  if (OFF) return console.log("AFK : désactivé (AFK=off).");
  startedAt = Date.now();
  const go = () => tick().catch((e) => console.error("AFK :", e.message));
  setTimeout(go, 45000);
  setInterval(go, EVERY);
  console.log(`AFK : écran partagé${MSG_ON ? ` et messages Wysper (${MSG_MS / 60e3} min)` : ""} surveillés (écran : alerte après ${MIN} min) dans le salon ${CHANNEL_ID}.`);
}

module.exports = {
  ctx, start, tick, onVoice, pollWysper, dropMsgRows, traffic, CHANNEL_ID, MIN, MSG_MIN: MSG_MS / 60e3, MSG_ON, FAN_MIN, PEER_MIN,
  _state: { W, wy }, _reset: (t = Date.now()) => {
    startedAt = t; W.clear(); planC.clear(); appC = { at: 0, v: null }; chan = null; chanTry = 0; warned = false; restored = false; busy = false; stateAt = 0; wy.log.length = 0;
    Object.assign(wy, { at: 0, ok: 0 }); wy.seeded.clear(); for (const k of ["sent", "recv", "sentAt", "accOf", "names", "accName"]) wy[k].clear(); wy.evS.length = 0; wy.evR.length = 0;
  },
};
