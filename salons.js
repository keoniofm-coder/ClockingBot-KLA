// ================== SALONS PRIVÉS DES CHATTEURS ==================
// Chaque chatteur a un salon privé avec les managers. Il est relié à lui dans l'app (Équipe › Liens), et sert à :
//  - envoyer le screen de sa paie, collé dans Paies › Payer un par un ;
//  - lui écrire tout seul quand il n'a pas fait son Clock In juste après le début de son shift.
//
// Documents (table docs) :
//  - config/salons, écrit par l'app : { map: { [chatteur]: id du salon }, late: { on, min, txt, voc } }
//  - config/salonsState, écrit par le bot : { at, guild, list: { [salon]: { n, p, u, r, ok } }, late: { "<jour>_<shift>": { [chatteur]: … } } }
//      n : nom, p : catégorie, u : membres ajoutés à la main, r : rôles qui le voient, ok : le bot peut y écrire avec une image
//  - wallets/dm~<id>, une demande d'envoi : { st: "todo", k: "pay", cid, key, text, img } -> st "doing" -> "ok" (url) ou "err" (err)
//      rangé avec les wallets car un screen de paiement montre une adresse : mêmes droits de lecture. L'image est effacée dès l'envoi.
const { ChannelType, PermissionFlagsBits: P } = require("discord.js");
const appSync = require("./app-sync");

const POLL_MS = 4000;
const LATE_DEF = { on: true, min: 1, txt: "Salut @chatteur, t'es où ? Pas de soucis ?", voc: "Salut @chatteur, t'es bien en vocal mais pense à faire ton Clock In 👍" };
const LATE_WINDOW = 10 * 60e3; // bot redémarré plus tard que ça après l'heure : on n'envoie plus
const MAX_IMG = 8 * 1024 * 1024;
const DAY = 864e5;

// Fourni par index.js : client, guildId, getData, saveData, missing(slot, date) -> [{ cid, uid, name, voice }]
const ctx = {};
const num = (x) => Number(x) || 0;
const guildOf = () => ctx.client?.guilds?.cache?.get(ctx.guildId);
const cfgOf = async () => (await appSync.getDoc("config", "salons")) || {};
const lateCfg = (c) => ({ ...LATE_DEF, ...Object.fromEntries(Object.entries(c?.late || {}).filter(([, v]) => v !== "" && v != null)) });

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
  const late = Object.fromEntries(Object.entries(ctx.getData().lateMsg || {}).sort(([a], [b]) => b.localeCompare(a)).slice(0, 8));
  const body = JSON.stringify({ guild: ctx.guildId, list, late });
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
      const cfg = await cfgOf(), L = lateCfg(cfg), t = start + Math.max(1, Math.min(60, num(L.min) || 1)) * 60e3;
      if (!L.on || now < t || now > t + LATE_WINDOW) continue;
      const done = ((data.lateMsg ||= {})[key] ||= {});
      for (const p of await ctx.missing(slot, date)) {
        if (done[p.cid] || !cfg.map?.[p.cid]) continue;
        const text = String(p.voice ? L.voc : L.txt).replace(/@chatteur/gi, `<@${p.uid}>`).slice(0, 1500);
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
      const limit = appSync.addDays(date, -3);
      for (const k of Object.keys(data.lateMsg)) if (k.slice(0, 10) < limit) delete data.lateMsg[k];
      ctx.saveData();
      publishSoon();
    }
  } catch (e) {
    console.error("Messages « pas de clock in » :", e.message);
  }
  lateBusy = false;
  return out;
}

function start() {
  setTimeout(publishSoon, 5000);
  setInterval(publishSoon, 30 * 60e3);
  for (const ev of ["channelCreate", "channelUpdate", "channelDelete"]) ctx.client.on(ev, publishSoon);
  setInterval(() => outbox(), POLL_MS);
  setInterval(() => lateTick(), 15e3);
}

module.exports = { ctx, start, publish, channelList, sendTo, outbox, lateTick, LATE_DEF, _reset: () => { last = ""; clearTimeout(pubT); } };
