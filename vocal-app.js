// ================== VOCAL ET PARTAGE D'ÉCRAN EN DIRECT DANS L'APP ==================
// L'app montre, sur chaque chatteur du shift en cours, s'il est en vocal et s'il partage son écran (EN DIRECT).
// Le bot écrit config/vocal = { at, list: { [id du chatteur dans l'app]: { in, n (nom du vocal), t, scr, st } } }
//  - in : dans un vocal, depuis t (ou parti du vocal à t) ; scr : écran partagé, depuis st (ou coupé à st)
//  - t et st valent 0 quand l'heure n'est pas connue (bot redémarré entre-temps)
// Écrit une seconde après chaque changement, et toutes les 2 minutes même sans changement : une date « at » trop
// vieille dit à l'app que le bot ne répond plus, et elle n'affiche alors rien.
const appSync = require("./app-sync");

const BEAT = 2 * 60e3; // signe de vie
const KEEP = 12 * 3600e3; // parti du vocal : gardé 12 h, pour dire depuis quand
const RESUME = 15 * 60e3; // état relu au démarrage s'il a moins de 15 min

// Fourni par index.js : client, guildId, namesOf(uid)
const ctx = {};
let list = null, wrote = 0, soon = null, busy = false, again = false, warned = "";

// État relu au démarrage : les heures restent bonnes si rien n'a changé pendant le redémarrage
async function restore(now) {
  const d = await appSync.getDoc("config", "vocal").catch(() => null);
  return d && now - (Number(d.at) || 0) < RESUME ? { list: d.list || {}, at: d.at } : { list: {}, at: 0 };
}

// L'état du serveur maintenant, comparé au précédent. exact : on suivait déjà juste avant, l'heure est la bonne
async function snap(now, exact) {
  const guild = ctx.client?.guilds?.cache?.get(ctx.guildId);
  if (!guild) return null;
  const old = list, seen = {};
  for (const [uid, vs] of guild.voiceStates.cache) {
    if (!vs?.channelId || vs.member?.user?.bot) continue;
    const c = await appSync.chatterOf(uid, ctx.namesOf(uid), false).catch(() => null);
    // deux comptes Discord pour un même chatteur : celui qui partage compte
    if (c?.id && !seen[c.id]?.scr) seen[c.id] = { in: true, n: String(vs.channel?.name || "").slice(0, 60), scr: !!vs.streaming };
  }
  const out = {};
  for (const id of new Set([...Object.keys(old), ...Object.keys(seen)])) {
    const o = old[id], x = seen[id] || { in: false, n: "", scr: false };
    const t = o && o.in === x.in ? o.t || 0 : exact ? now : 0;
    const st = o && o.scr === x.scr ? o.st || 0 : exact ? now : 0;
    if (!x.in && now - (t || st || now) > KEEP) continue;
    out[id] = { ...x, t, st };
  }
  return out;
}

async function push(now = Date.now(), exact = false) {
  if (!appSync.enabled()) return false;
  if (busy) { again = again || exact; return false; }
  busy = true;
  try {
    if (!list) ({ list } = await restore(now));
    // après le premier passage, un changement est vu dans les 30 secondes au plus tard
    const next = await snap(now, exact || wrote > 0);
    if (!next) return false;
    const same = JSON.stringify(next) === JSON.stringify(list);
    if (same && now - wrote < BEAT) return false;
    await appSync.putDoc("config", "vocal", { at: now, list: next });
    list = next; wrote = now; warned = "";
    return true;
  } catch (e) {
    if (warned !== e.message) console.warn("Vocal (app) :", (warned = e.message));
    return false;
  } finally {
    busy = false;
    if (again) { again = false; later(); }
  }
}
const later = () => { clearTimeout(soon); soon = setTimeout(() => push(Date.now(), true), 1000); };

// Arrivée, départ, partage lancé ou coupé (le micro et la caméra ne changent rien)
function onVoice(o, n) {
  if ((o?.channelId || null) === (n?.channelId || null) && !!o?.streaming === !!n?.streaming) return;
  later();
}
function start() {
  setTimeout(() => push(), 6000);
  setInterval(() => push(), 30e3);
}

module.exports = { ctx, start, push, onVoice, _reset: () => { list = null; wrote = 0; busy = false; again = false; clearTimeout(soon); } };
