// ================== SALONS PRIVÉS DES CHATTEURS ==================
// Chaque chatteur a un salon privé avec les managers. Il est relié à lui dans l'app (Équipe › Liens), et sert à :
//  - envoyer le screen de sa paie, collé dans Paies › Payer un par un ;
//  - lui écrire tout seul quand il n'a pas fait son Clock In juste après le début de son shift ;
//  - lui écrire tout seul quand il a fait son Clock In mais n'est pas dans le vocal ;
//  - lui écrire tout seul quand il quitte le vocal pendant son shift, ou que son écran n'est plus partagé.
//
// Documents (table docs) :
//  - config/salons, écrit par l'app : { map: { [chatteur]: id du salon }, late: { on, min, txt, voc }, noVoc: { on, min, txt }, noScr et outVoc : idem }
//  - config/salonsState, écrit par le bot : { at, guild, list: { [salon]: { n, p, u, r, ok } }, late: { "<jour>_<shift>": { [chatteur]: … } }, noVoc, noScr et outVoc : idem }
//      n : nom, p : catégorie, u : membres ajoutés à la main, r : rôles qui le voient, ok : le bot peut y écrire avec une image
//  - wallets/dm~<id>, une demande d'envoi : { st: "todo", k: "pay", cid, key, text, img } -> st "doing" -> "ok" (url) ou "err" (err)
//      rangé avec les wallets car un screen de paiement montre une adresse : mêmes droits de lecture. L'image est effacée dès l'envoi.
const { ChannelType, PermissionFlagsBits: P } = require("discord.js");
const appSync = require("./app-sync");

const POLL_MS = 4000;
const LATE_DEF = { on: true, min: 1, txt: "Salut @chatteur, t'es où ? Pas de soucis ?", voc: "Salut @chatteur, t'es bien en vocal mais pense à faire ton Clock In 👍" };
const NOVOC_DEF = { on: true, min: 2, txt: "Salut @chatteur, t'as clock in mais t'es pas là, pourquoi ?" };
const NOSCR_DEF = { on: true, min: 3, txt: "@chatteur Oublie pas le partage d'écran stp" };
const OUTVOC_DEF = { on: true, min: 1, txt: "@chatteur Reviens en voc stp" };
const LATE_WINDOW = 10 * 60e3; // bot redémarré plus tard que ça après l'heure : on n'envoie plus
const MAX_IMG = 8 * 1024 * 1024;
const DAY = 864e5;

// Fourni par index.js : client, guildId, getData, saveData, missing(slot, date) -> [{ cid, uid, name, voice }],
// clocked() -> [{ uid, slot, date, start, end, clockIn, first, voice, screen }] (ceux qui ont fait leur clock in ; first : c'est le
// shift de son clock in, pas le 2e d'un double shift), who(uid) -> { cid, name }
const ctx = {};
const num = (x) => Number(x) || 0;
const guildOf = () => ctx.client?.guilds?.cache?.get(ctx.guildId);
const cfgOf = async () => (await appSync.getDoc("config", "salons")) || {};
const filled = (o) => Object.fromEntries(Object.entries(o || {}).filter(([, v]) => v !== "" && v != null));
const lateCfg = (c) => ({ ...LATE_DEF, ...filled(c?.late) });
const noVocCfg = (c) => ({ ...NOVOC_DEF, ...filled(c?.noVoc) });
const minsOf = (v, def) => Math.max(1, Math.min(60, num(v) || def)) * 60e3;
const mention = (txt, uid) => String(txt).replace(/@chatteur/gi, `<@${uid}>`).slice(0, 1500);
// garde les 3 derniers jours d'une mémoire { "<jour>_<shift>": … }
const trim = (o, date) => { const limit = appSync.addDays(date, -3); for (const k of Object.keys(o)) if (k.slice(0, 10) < limit) delete o[k]; };

// ---------- Les salons privés du serveur, pour les relier dans l'app ----------
const NEED = [P.ViewChannel, P.SendMessages, P.AttachFiles];
const sees = (c, who, perms) => !!who && !!c.permissionsFor(who)?.has(perms);
const isPrivate = (c, guild) => !sees(c, guild.roles.everyone, P.ViewChannel);
async function channelList() {
  const guild = guildOf();
  if (!guild) return null;
  const me = guild.members.me || (await guild.members.fetchMe().catch(() => null));
  const out = {};
  for (const c of guild.channels.cache.values()) {
    if (c.type !== ChannelType.GuildText || !isPrivate(c, guild)) continue;
    const ov = [...(c.permissionOverwrites?.cache?.values() || [])].filter((o) => o.allow.has(P.ViewChannel));
    out[c.id] = {
      n: c.name, p: c.parent?.name || "",
      u: ov.filter((o) => o.type === 1 && o.id !== me?.id).map((o) => o.id),
      r: ov.filter((o) => o.type === 0).map((o) => guild.roles.cache.get(o.id)?.name).filter(Boolean),
      ok: sees(c, me, NEED),
    };
  }
  return out;
}

let last = "", pubT = null;
async function publish(now = Date.now()) {
  if (!appSync.enabled()) return false;
  const list = await channelList();
  if (!list) return false;
  const recent = (o) => Object.entries(o || {}).sort(([a], [b]) => b.localeCompare(a)).slice(0, 8);
  const late = Object.fromEntries(recent(ctx.getData().lateMsg));
  // rangé par chatteur pour l'app, seulement les messages (pas ceux qui sont venus dans le vocal)
  const byCid = (o) => Object.fromEntries(recent(o)
    .map(([k, o]) => [k, Object.fromEntries(Object.values(o).filter((m) => m.at && m.cid).map(({ cid, ...m }) => [cid, m]))]).filter(([, o]) => Object.keys(o).length));
  const body = JSON.stringify({ guild: ctx.guildId, list, late, noVoc: byCid(ctx.getData().noVocMsg), noScr: byCid(ctx.getData().noScrMsg), outVoc: byCid(ctx.getData().outVocMsg) });
  if (body === last) return false;
  await appSync.putDoc("config", "salonsState", { at: now, ...JSON.parse(body) });
  last = body;
  return true;
}
const publishSoon = () => {
  clearTimeout(pubT);
  pubT = setTimeout(() => publish().catch((e) => console.error("Salons privés -> app :", e.message)), 3000);
};

// ---------- Écrire dans le salon d'un chatteur ----------
// Le salon vient toujours du lien fait dans l'app. Jamais dans un salon que tout le monde voit.
async function sendTo(cid, payload, map) {
  const id = (map || (await cfgOf()).map || {})[cid];
  if (!id) throw new Error("Pas de salon relié à ce chatteur (Équipe › Liens)");
  const guild = guildOf();
  const ch = guild?.channels.cache.get(id) || (await guild?.channels.fetch(id).catch(() => null));
  if (!ch) throw new Error("Son salon n'existe plus sur Discord");
  if (!isPrivate(ch, guild)) throw new Error(`#${ch.name} n'est pas privé, rien n'est envoyé`);
  const me = guild.members.me || (await guild.members.fetchMe());
  if (!sees(ch, me, NEED)) throw new Error(`Le bot n'a pas accès à #${ch.name}`);
  const m = await ch.send(payload);
  return { url: m.url || `https://discord.com/channels/${guild.id}/${ch.id}/${m.id}`, id: m.id };
}

// ---------- Screens de paie collés dans l'app ----------
function imageOf(d) {
  const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(d || "");
  if (!m) throw new Error("Image illisible, recolle le screen");
  const attachment = Buffer.from(m[2], "base64");
  if (!attachment.length || attachment.length > MAX_IMG) throw new Error("Image trop lourde");
  return { attachment, ext: m[1] === "jpeg" ? "jpg" : m[1] };
}
async function sendOne(id, now) {
  const req = await appSync.getDoc("wallets", id);
  // pris une seule fois, même si deux copies du bot tournent pendant une mise à jour
  if (!req || req.st !== "todo" || !(await appSync.dmClaim(id, { ...req, img: null, st: "doing", take: now }))) return null;
  const { img, ...rest } = req;
  let res;
  try {
    if (now - num(req.at) > DAY) throw new Error("Demande de plus de 24 h, recolle le screen");
    const { attachment, ext } = imageOf(img);
    const content = String(req.text || "").trim().slice(0, 1500);
    const m = await sendTo(req.cid, { content, files: [{ attachment, name: `paie.${ext}` }], allowedMentions: { parse: [] } });
    res = { st: "ok", url: m.url, done: Date.now() };
    // gardé avec la paie, pour le retrouver plus tard dans l'app
    if (req.key) await appSync.mergeDoc("payouts", req.key, { items: { [req.cid]: { dm: { at: res.done, url: m.url } } } }).catch((e) => console.warn("Screen noté dans Paies :", e.message));
  } catch (e) {
    res = { st: "err", err: String(e.message || e).slice(0, 200), done: Date.now() };
  }
  await appSync.putDoc("wallets", id, { ...rest, ...res });
  console.log(`Screen de paie ${req.name || req.cid} : ${res.st === "ok" ? "envoyé" : res.err}`);
  return res;
}
let busy = false, warned = "";
async function outbox(now = Date.now()) {
  if (busy || !appSync.enabled()) return 0;
  busy = true;
  let n = 0;
  try {
    for (const r of (await appSync.dmRows()).sort((a, b) => num(a.at) - num(b.at))) {
      if (r.st === "todo") n += (await sendOne(r.id, now)) ? 1 : 0;
      // bot coupé pile pendant l'envoi : on ne renvoie pas, il est peut-être déjà parti
      else if (r.st === "doing" && now - num(r.take) > 3 * 60e3) await appSync.mergeDoc("wallets", r.id, { st: "err", err: "Envoi interrompu, vérifie son salon avant de renvoyer", done: now });
      else if ((r.st === "ok" || r.st === "err") && now - num(r.done) > 3600e3) await appSync.delDoc("wallets", r.id);
    }
    warned = "";
  } catch (e) {
    if (warned !== e.message) console.error("Screens de paie :", (warned = e.message));
  }
  busy = false;
  return n;
}

// ---------- Pas de Clock In après le début du shift ----------
let lateBusy = false;
async function lateTick(now = Date.now()) {
  if (lateBusy || !appSync.enabled()) return [];
  const out = [];
  lateBusy = true;
  try {
    for (const slot of Object.keys(appSync.START_OF)) {
      const { date } = appSync.shiftDay(slot, now);
      const start = appSync.parisMs(date, appSync.START_OF[slot]);
      if (now < start + 60e3 || now > start + 3600e3 + LATE_WINDOW) continue;
      const data = ctx.getData(), key = `${date}_${slot}`;
      if (data.lateMsg?.[key]?._) continue;
      const cfg = await cfgOf(), L = lateCfg(cfg), t = start + minsOf(L.min, 1);
      if (!L.on || now < t || now > t + LATE_WINDOW) continue;
      const done = ((data.lateMsg ||= {})[key] ||= {});
      for (const p of await ctx.missing(slot, date)) {
        if (done[p.cid] || !cfg.map?.[p.cid]) continue;
        const text = mention(p.voice ? L.voc : L.txt, p.uid);
        try {
          await sendTo(p.cid, { content: text, allowedMentions: { users: [p.uid] } }, cfg.map);
          done[p.cid] = { at: Date.now(), ...(p.voice ? { v: 1 } : {}) };
          out.push(p);
          console.log(`Pas de clock in : message envoyé à ${p.name}`);
        } catch (e) {
          done[p.cid] = { at: Date.now(), err: String(e.message || e).slice(0, 160) };
          console.warn(`Pas de clock in, ${p.name} : ${e.message}`);
        }
      }
      done._ = 1; // une seule fois par shift
      trim(data.lateMsg, date);
      ctx.saveData();
      publishSoon();
    }
  } catch (e) {
    console.error("Messages « pas de clock in » :", e.message);
  }
  lateBusy = false;
  return out;
}

// ---------- Clock In fait, mais pas dans le vocal ----------
// Compté à partir du début du shift (ou du Clock In s'il arrive après) : celui qui passe dans le vocal n'a rien, même s'il en
// sort ensuite (c'est outVocTick). Rien pendant une coupure ou un backup, ni pour le 2e shift d'un
// double shift (p.first). data.noVocMsg["<jour>_<shift>"][compte Discord] = { in: 1 } vu en vocal, ou { at, cid, err? } message envoyé.
// en coupure ou sur backup, ou revenu depuis moins de wait
const onBreak = (m, now, wait) => (m.cutAt && now < num(m.cutEnd || Infinity) + wait) || (m.bkAt && now < num(m.bkEnd || Infinity) + wait);
let vocBusy = false;
async function noVocTick(now = Date.now()) {
  if (vocBusy || !appSync.enabled()) return [];
  const out = [];
  vocBusy = true;
  try {
    const data = ctx.getData(), marksOf = {};
    let cfg = null, dirty = false;
    for (const p of ctx.clocked()) {
      const key = `${p.date}_${p.slot}`, since = Math.max(p.clockIn, p.start);
      if (!p.first || data.noVocMsg?.[key]?.[p.uid] || now < since || now > since + 3600e3 + LATE_WINDOW) continue;
      const note = (v) => { ((data.noVocMsg ||= {})[key] ||= {})[p.uid] = v; trim(data.noVocMsg, p.date); dirty = true; };
      if (p.voice) { note({ in: 1 }); continue; }
      if (now < since + 60e3) continue;
      cfg ||= await cfgOf();
      const L = noVocCfg(cfg), wait = minsOf(L.min, 2);
      if (!L.on || now < since + wait || now > since + wait + LATE_WINDOW) continue;
      const w = await ctx.who(p.uid);
      if (!w?.cid || !cfg.map?.[w.cid]) continue;
      const m = (marksOf[p.date] ||= await appSync.readMarks(p.date))[`${p.slot}_${w.cid}`] || {};
      // en coupure ou sur backup (ou tout juste revenu), ou mis absent à la main : on ne demande rien
      if (m.status === "absent" || onBreak(m, now, wait)) continue;
      // il est peut-être arrivé pendant les lectures
      if (ctx.clocked().some((x) => x.uid === p.uid && x.voice)) { note({ in: 1 }); continue; }
      const t = { at: Date.now(), cid: w.cid };
      note(t);
      try {
        await sendTo(w.cid, { content: mention(L.txt, p.uid), allowedMentions: { users: [p.uid] } }, cfg.map);
        out.push({ ...p, ...w });
        console.log(`Clock in sans vocal : message envoyé à ${w.name}`);
      } catch (e) {
        t.err = String(e.message || e).slice(0, 160);
        console.warn(`Clock in sans vocal, ${w.name} : ${e.message}`);
      }
      publishSoon();
    }
    if (dirty) ctx.saveData();
  } catch (e) {
    console.error("Messages « pas en vocal » :", e.message);
  }
  vocBusy = false;
  return out;
}

// ---------- Sorti du vocal, ou plus de partage d'écran ----------
// Pendant les heures de son shift, dès que ça dure min minutes sans arrêt : un message, puis plus rien tant qu'il n'est pas revenu
// (ou n'a pas repartagé). S'il recommence plus tard, un nouveau message. Rien pendant une coupure ou un backup.
// data[mem]["<jour>_<shift>"][compte Discord] = { in: 1 } vu en vocal (outVoc seulement), ou { at, cid, err?, open } : le dernier
// message, open tant que ça dure.
//  k : réglage dans config/salons · bad / good : ce qu'on surveille, et la fin · seen : il faut l'avoir vu bien au moins une fois
function watcher({ k, mem, def, log, bad, good, seen }) {
  const from = new Map(); // compte Discord -> depuis quand ça dure
  let busy = false;
  const tick = async (now = Date.now()) => {
    if (busy || !appSync.enabled()) return [];
    const out = [];
    busy = true;
    try {
      const data = ctx.getData(), marksOf = {}, list = ctx.clocked().filter((p) => now >= p.start && now < p.end);
      let cfg = null, dirty = false;
      for (const uid of [...from.keys()]) if (!list.some((p) => p.uid === uid && bad(p))) from.delete(uid);
      for (const p of list) {
        const key = `${p.date}_${p.slot}`, last = data[mem]?.[key]?.[p.uid];
        const note = (v) => { ((data[mem] ||= {})[key] ||= {})[p.uid] = v; trim(data[mem], p.date); dirty = true; };
        if (good(p) && last?.open) { delete last.open; dirty = true; publishSoon(); }
        if (seen && good(p) && !last) note({ in: 1 });
        // jamais vu en vocal depuis le début du shift : c'est noVocTick (qui ne regarde pas le 2e d'un double shift)
        if (!bad(p) || last?.open || (seen && !last && p.first)) continue;
        if (!from.has(p.uid)) from.set(p.uid, now);
        const since = Math.max(from.get(p.uid), p.start); // double shift : on recompte au début du 2e
        if (now < since + 60e3) continue;
        cfg ||= await cfgOf();
        const L = { ...def, ...filled(cfg[k]) }, wait = minsOf(L.min, def.min);
        if (!L.on || now < since + wait) continue;
        const w = await ctx.who(p.uid);
        if (!w?.cid || !cfg.map?.[w.cid]) continue;
        const m = (marksOf[p.date] ||= await appSync.readMarks(p.date))[`${p.slot}_${w.cid}`] || {};
        // au moins 2 minutes pour se réinstaller après une coupure
        if (m.status === "absent" || onBreak(m, now, Math.max(wait, 2 * 60e3))) continue;
        // il est peut-être revenu, ou a fait son clock out, pendant les lectures
        if (!ctx.clocked().some((x) => x.uid === p.uid && bad(x))) continue;
        const t = { at: Date.now(), cid: w.cid, open: 1 };
        note(t);
        try {
          await sendTo(w.cid, { content: mention(L.txt, p.uid), allowedMentions: { users: [p.uid] } }, cfg.map);
          out.push({ ...p, ...w });
          console.log(`${log} : message envoyé à ${w.name}`);
        } catch (e) {
          t.err = String(e.message || e).slice(0, 160);
          console.warn(`${log}, ${w.name} : ${e.message}`);
        }
        publishSoon();
      }
      if (dirty) ctx.saveData();
    } catch (e) {
      console.error(`Messages « ${log} » :`, e.message);
    }
    busy = false;
    return out;
  };
  tick.reset = () => from.clear();
  return tick;
}
const noScrTick = watcher({ k: "noScr", mem: "noScrMsg", def: NOSCR_DEF, log: "Sans partage d'écran", bad: (p) => p.voice && !p.screen, good: (p) => p.voice && p.screen });
const outVocTick = watcher({ k: "outVoc", mem: "outVocMsg", def: OUTVOC_DEF, log: "Sorti du vocal", bad: (p) => !p.voice, good: (p) => p.voice, seen: true });

function start() {
  setTimeout(publishSoon, 5000);
  setInterval(publishSoon, 30 * 60e3);
  for (const ev of ["channelCreate", "channelUpdate", "channelDelete"]) ctx.client.on(ev, publishSoon);
  setInterval(() => outbox(), POLL_MS);
  setInterval(() => lateTick(), 15e3);
  setInterval(() => noVocTick(), 15e3);
  setInterval(() => noScrTick(), 15e3);
  setInterval(() => outVocTick(), 15e3);
}

module.exports = { ctx, start, publish, channelList, sendTo, outbox, lateTick, noVocTick, noScrTick, outVocTick, LATE_DEF, NOVOC_DEF, NOSCR_DEF, OUTVOC_DEF, _reset: () => { last = ""; noScrTick.reset(); outVocTick.reset(); clearTimeout(pubT); } };
