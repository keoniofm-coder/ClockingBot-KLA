// ================== WYSPER : VENTES TELEGRAM EN DIRECT ==================
// Avec une clé d'accès Wysper (WYSPER_API_KEY dans Railway, lecture seule), le bot lit chaque minute les
// paiements de l'agence (GET /payments) et remplit lui-même les ventes Telegram de l'app, sans import :
//  - chaque paiement est gardé dans wysper/<jour de Paris> (heure, compte, membre, fan, brut, statut)
//  - les lignes Ventes de ce jour sont recalculées comme le ferait l'import d'un fichier à l'heure de Paris :
//    jour réel (minuit à minuit), shift du planning (sinon celui de l'heure), chatteur et modèle reliés comme
//    pour l'import (config/import.whysper), montant brut (la plateforme Telegram de l'app retire sa part)
//  - un remboursement ou un litige retire la vente ; une correction faite à la main dans l'app est gardée
//  - les noms Wysper pas encore reliés attendent dans config/wysperState.unknown : l'app les montre à relier
//  - les réattributions 🔄 en attente sont faites dès que la ou les ventes sont retrouvées
// Temps réel : avec WYSPER_WEBHOOK_SECRET, le bot ouvre une adresse (POST /wysper sur le port PORT de Railway) où Wysper
// envoie chaque paiement dans la seconde, signé (HMAC-SHA256). La lecture par la clé passe alors à toutes les 5 minutes,
// pour rattraper ce qui serait arrivé pendant un redémarrage du bot.
// Une clé = une agence Wysper : seules les modèles de ses comptes (GET /accounts) sont remplies par le bot. Les autres
// modèles Telegram (une autre agence, pas encore branchée) gardent l'import du fichier, même les jours en direct.
// Plusieurs agences : WYSPER_API_KEY / WYSPER_WEBHOOK_SECRET pour la 1re (KL Agency : Zoé), WYSPER_API_KEY_2 /
// WYSPER_WEBHOOK_SECRET_2 pour la 2e (Flown : Anna, Axelle), _3… pour d'autres. Même adresse temps réel pour toutes :
// le bot reconnaît l'agence à sa signature. Une agence qui ne répond pas n'empêche pas les autres d'avancer.
// Les jours d'avant la mise en route (config/wysper.from) ne sont pas touchés : l'import du fichier reste
// possible pour eux. config/wysper.on = false (bouton de l'app) met la synchro en pause.
const appSync = require("./app-sync");

const http = require("http");
const crypto = require("crypto");

// agences Wysper : clé d'accès (lecture seule) + secret de signature whsec_… de l'adresse « Événements en temps réel »
// (page Intégrations de Wysper) ; la 1re sans suffixe, puis _2, _3…
const envT = (k) => (process.env[k] || "").trim();
const AGENCIES = [];
for (let i = 1; i <= 9; i++) {
  const sfx = i === 1 ? "" : `_${i}`;
  const key = envT("WYSPER_API_KEY" + sfx), secret = envT("WYSPER_WEBHOOK_SECRET" + sfx);
  if (key || secret) AGENCIES.push({ id: String(i), key, secret, env: "WYSPER_API_KEY" + sfx });
}
const KEYS = AGENCIES.filter((a) => a.key);
const KEY = KEYS[0]?.key || "";
const SECRET = AGENCIES.find((a) => a.secret)?.secret || "";
const BASE = (process.env.WYSPER_API_URL || "https://wysper.io/api/v1").trim().replace(/\/+$/, "");
// avec le temps réel, la lecture par la clé ne sert plus qu'à rattraper : toutes les 5 minutes
const EVERY_S = Math.max(30, Number(process.env.WYSPER_POLL_S || (KEYS.length && KEYS.every((a) => a.secret) ? 300 : 60)));
const TOLERANCE_S = 300; // anti-rejeu : une requête signée il y a plus de 5 minutes est refusée
const OVERLAP_MS = 5 * 60e3; // on relit toujours les 5 dernières minutes : rien ne passe entre deux lectures
const LINK_DAYS = 45; // relier un nom refait au plus les 45 derniers jours

const enabled = () => AGENCIES.length > 0 && appSync.enabled();
const { addDays, parisParts, parisMs } = appSync;
// même normalisation que l'import de l'app (impNorm)
const norm = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const num = (v) => Number(v) || 0;
const ekey = (slot, c, m, p) => `${slot || "x"}_${c}_${m}_${p}`;
const SLOTS = ["matin", "aprem", "soir", "nuit"];
// créneau d'une heure de Paris, comme l'import : avant 2 h = shift du soir du même jour
const slotOfHour = (h) => (h < 2 ? "soir" : h < 8 ? "nuit" : h < 14 ? "matin" : h < 20 ? "aprem" : "soir");

// ---------- API Wysper ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(path, params = {}, key = KEY) {
  const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v != null && v !== "")).toString();
  for (let k = 0; ; k++) {
    const res = await fetch(`${BASE}${path}${q ? "?" + q : ""}`, {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json", "User-Agent": "KL-Agency-bot" },
      signal: AbortSignal.timeout(20000),
    });
    if ((res.status === 429 || res.status === 503) && k < 3) {
      await sleep(Math.min(30, Number(res.headers.get("retry-after")) || 2) * 1000);
      continue;
    }
    const text = await res.text();
    if (!res.ok) {
      let msg = text.slice(0, 200);
      try { msg = JSON.parse(text).error?.message || msg; } catch {}
      const err = new Error(`Wysper ${res.status} : ${msg}`);
      err.status = res.status;
      throw err;
    }
    return text ? JSON.parse(text) : {};
  }
}
// Tous les paiements modifiés depuis since (triés par updated_at), page par page
async function paymentsSince(since, key = KEY) {
  const out = [];
  let cursor = "";
  for (let n = 0; n < 200; n++) {
    const r = await api("/payments", { since, limit: 200, cursor }, key);
    out.push(...(r.data || []));
    if (!r.has_more || !r.next_cursor) break;
    cursor = r.next_cursor;
  }
  return out;
}

// ---------- Noms des fans (contacts du CRM), pour les réattributions ----------
// GET /contacts compte par compte, puis seulement ce qui a changé ; gardé en mémoire
const contacts = { names: new Map(), since: {}, at: 0 };
// clés à essayer pour un compte : celle de son agence si on la connaît, sinon toutes
const keysFor = (acc, accAg = {}) => {
  const a = KEYS.find((x) => x.id === accAg[acc]);
  return a ? [a.key] : KEYS.map((x) => x.key);
};
async function loadContacts(accountIds, accAg = {}) {
  if (Date.now() - contacts.at < 5 * 60e3) return;
  for (const acc of accountIds) {
    const since = contacts.since[acc] || "";
    const started = new Date().toISOString();
    const keys = keysFor(acc, accAg);
    for (let k = 0; k < keys.length; k++) {
      try {
        let cursor = "";
        for (let n = 0; n < 300; n++) {
          const r = await api("/contacts", { account: acc, limit: 200, cursor, since }, keys[k]);
          for (const c of r.data || []) if (c?.telegram_id) contacts.names.set(`${acc}|${c.telegram_id}`, c.name || c.telegram_username || "");
          if (!r.has_more || !r.next_cursor) break;
          cursor = r.next_cursor;
        }
        break;
      } catch (e) {
        // compte d'une autre agence : on essaie la clé suivante
        if (k === keys.length - 1 || ![400, 403, 404].includes(e.status)) throw e;
      }
    }
    contacts.since[acc] = started;
  }
  contacts.at = Date.now();
}
const fanName = (p) => contacts.names.get(`${p.acc}|${p.b}`) || p.bn || "";

// ---------- Un paiement, tel qu'on le garde (wysper/<jour>.p[payment_id]) ----------
function slim(x) {
  const at = Date.parse(x.paid_at);
  return {
    s: x.status, at, u: Date.parse(x.updated_at) || at, type: x.type || "ppv",
    // pr : prix du média (le « brut » du tableau de bord et de l'export) ; g : payé par le fan ; n : net de l'agence
    pr: x.price_cents != null ? num(x.price_cents) : num(x.amount_gross_cents),
    g: num(x.amount_gross_cents), n: num(x.amount_net_cents), cur: x.currency || "EUR",
    r: num(x.refund?.amount_cents), acc: String(x.account?.telegram_id ?? ""), an: x.account?.name || "",
    uid: x.sent_by?.user_id != null ? String(x.sent_by.user_id) : "", un: x.sent_by?.name || "",
    b: x.buyer?.telegram_id != null ? String(x.buyer.telegram_id) : "", bu: x.buyer?.telegram_username || "",
    test: x.livemode === false || /^test_/.test(x.payment_id || ""),
  };
}
// Montant compté (brut, en €), règle du tableau de bord Wysper : payé, ni remboursé ni en litige (un litige gagné
// repasse à « payé »). Brut = prix du média, comme la colonne Brut de l'export.
const counted = (p) => (p.test || p.s !== "paid" ? 0 : (p.pr ?? p.g) / 100);

// ---------- Contexte de l'app (liens, chatteurs, plateforme) ----------
// Modèles suivies par cette clé : celles reliées à un compte de l'agence Wysper (GET /accounts, ou vu dans un paiement).
// Les autres modèles Telegram (gérées dans une autre agence Wysper) restent à l'import du fichier : le bot n'y touche pas.
const coveredOf = (ctx, accts) => new Set(Object.values(accts || {}).map((n) => linkOf(ctx.links.m, ctx.models, n)).filter((m) => m && m !== "-"));
async function appCtx(accts) {
  const [imp, chatters, cat, st] = await Promise.all([appSync.getDoc("config", "import"), appSync.collMap("chatters"), appSync.appCatalog(),
    accts ? null : appSync.getDoc("config", "wysperState").catch(() => null)]);
  const w = imp?.whysper || {};
  const pid = (w.platformId && cat.platforms[w.platformId] && w.platformId) ||
    Object.keys(cat.platforms).find((k) => /telegram/i.test(cat.platforms[k].name || "")) || "";
  const ctx = { links: { c: w.chatters || {}, m: w.models || {} }, chatters, models: cat.models, platforms: cat.platforms, pid };
  ctx.covered = coveredOf(ctx, accts || st?.accts);
  return ctx;
}
// nom Wysper -> chatteur (ou modèle) : lien de l'import, sinon un chatteur qui porte exactement ce nom
function linkOf(map, all, raw) {
  const n = norm(raw);
  if (!n) return "";
  const v = map[n];
  if (v === "-") return "-";
  if (v && all[v]) return v;
  const same = Object.keys(all).filter((id) => norm(all[id]?.name) === n && all[id]?.active !== false);
  return same.length === 1 ? same[0] : "";
}

// ---------- Fans : ce que chaque fan a dépensé dans la journée (app : Tableau de bord › Par fans) ----------
// wyfans/<jour>.f["<compte>|<id Telegram du fan>"] = [brut €, achats, dernier achat (ms), modèle, { chatteur: brut € }, nom, @username]
// Mêmes ventes que Ventes : payées, ni remboursées ni en litige, au prix du média. Chatteur "" : pas relié dans l'app.
const FANS_V = 1; // à changer pour tout réécrire depuis le début
function fansOf(pays, ctx, raMap = {}) {
  const f = {};
  for (const p of pays) {
    const amt = counted(p);
    if (!amt || !p.b) continue;
    const mid = linkOf(ctx.links.m, ctx.models, p.an);
    if (mid === "-") continue;
    const ra = p.ra && raMap[p.ra] && raMap[p.ra].status === "applied" ? p.to : "";
    let cid = ra && ctx.chatters[ra] ? ra : linkOf(ctx.links.c, ctx.chatters, p.un || "(sans membre)");
    if (cid === "-") cid = "";
    const x = (f[`${p.acc}|${p.b}`] ||= [0, 0, 0, "", {}, "", ""]);
    x[0] = r2(x[0] + amt);
    x[1]++;
    x[2] = Math.max(x[2], p.at || 0);
    x[3] ||= mid || "";
    x[4][cid] = r2((x[4][cid] || 0) + amt);
    x[5] = fanName(p) || x[5];
    x[6] = p.bu || x[6];
  }
  return f;
}
// écrit seulement ce qui a changé (dernier contenu gardé en mémoire, sinon relu)
const fansSeen = new Map();
async function writeFans(d, f) {
  const js = JSON.stringify(stable(f));
  if (fansSeen.get(d) === js) return false;
  if (!fansSeen.has(d)) {
    const o = await appSync.getDoc("wyfans", d);
    if ((o && JSON.stringify(stable(o.f || {})) === js) || (!o && js === "{}")) return fansSeen.set(d, js), false;
  }
  await appSync.putDoc("wyfans", d, { date: d, f });
  fansSeen.set(d, js);
  if (fansSeen.size > 90) fansSeen.delete(fansSeen.keys().next().value);
  return true;
}
const fansDay = async (d, ctx, raMap) => writeFans(d, fansOf(Object.values((await appSync.getDoc("wysper", d))?.p || {}), ctx, raMap));

// ---------- Recalcul des lignes Ventes d'un jour ----------
// Lignes de la plateforme écrites par l'import Whysper ou par le bot : remplacées ; les parts tapées ou
// corrigées à la main (manuel, adj) restent. Les lignes tapées à la main (sans src) ne sont pas touchées.
const KEEP = new Set(["manuel", "adj"]);
// comparaison sans tenir compte de l'ordre des clés (la base les range à sa façon)
const stable = (v) => (Array.isArray(v) ? v.map(stable) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable(v[k])])) : v);
const same = (a, b) => JSON.stringify(stable(a)) === JSON.stringify(stable(b));
// somme des parts d'une ligne (les parts retirées sont à null)
const partSum = (parts) => Object.values(parts || {}).filter(Boolean).reduce((x, v) => [x[0] + num(v[0]), x[1] + num(v[1])], [0, 0]);
// jamais de ligne négative dans Ventes : une correction à la main (adj) qui ferait passer la ligne sous 0
// (vente déplacée à la main puis réattribuée sur Discord) est réduite d'autant, la ligne tombe à 0
function noNeg(parts) {
  const [s, t] = partSum(parts);
  if (s >= -0.004 && t >= -0.004) return parts;
  const a = parts.adj || [0, 0];
  const na = [r2(num(a[0]) - Math.min(0, s)), r2(num(a[1]) - Math.min(0, t))];
  return { ...parts, adj: na[0] || na[1] ? na : null };
}
async function recomputeDay(d, ctx, unknown, raMap) {
  const [wd, day, plan] = await Promise.all([appSync.getDoc("wysper", d), appSync.getDoc("days", d), appSync.planOf(d)]);
  const pays = Object.values(wd?.p || {});
  const groups = {};
  for (const p of pays) {
    const amt = counted(p);
    if (!amt) continue;
    const mid = linkOf(ctx.links.m, ctx.models, p.an);
    // réattribution faite (et pas annulée depuis)
    const ra = p.ra && raMap[p.ra] && raMap[p.ra].status === "applied" ? p.to : "";
    const cid = ra && ctx.chatters[ra] ? ra : linkOf(ctx.links.c, ctx.chatters, p.un || "(sans membre)");
    if (mid === "-" || cid === "-") continue;
    if (!mid || !cid) {
      const kind = !mid ? "m" : "c";
      const raw = !mid ? p.an : p.un || "(sans membre)";
      const u = (unknown[kind][norm(raw) || "sans membre"] ||= { raw, byDay: {} });
      const x = (u.byDay[d] ||= [0, 0]);
      x[0]++;
      x[1] = r2(x[1] + amt);
      continue;
    }
    const h = parisParts(p.at).h;
    const mine = plan.filter((s) => s.chatterId === cid && ctx.chatters[s.chatterId]);
    const at = slotOfHour(h);
    const slot = mine.some((s) => s.slot === at) ? at : mine.length === 1 ? mine[0].slot : at;
    const key = ekey(slot, cid, mid, ctx.pid);
    const g = (groups[key] ||= { slot, c: cid, m: mid, sales: 0, n: 0 });
    g.sales += amt;
    g.n++;
  }
  const prev = day?.entries || {};
  const plat = ctx.platforms[ctx.pid] || {};
  const patch = {};
  // lignes du bot ou de l'import, seulement pour les modèles de cette agence Wysper (les autres restent à l'import)
  const cov = new Set([...(ctx.covered || []), ...Object.values(groups).map((g) => g.m)]);
  const owned = Object.entries(prev).filter(([, e]) => e && e.platformId === ctx.pid && (e.src === "whysper" || e.src === "wysper") && cov.has(e.modelId));
  const keepOf = (e) => Object.fromEntries(Object.entries(e?.parts || {}).filter(([f, v]) => v && KEEP.has(f)));
  const nulls = (e) => Object.fromEntries(Object.keys(e?.parts || {}).filter((f) => !KEEP.has(f)).map((f) => [f, null]));
  for (const [key, e] of owned) {
    if (groups[key]) continue;
    const keep = noNeg(keepOf(e));
    const s = partSum(keep);
    // plus aucune vente et rien qui reste à la main : la ligne s'en va
    if (!Object.values(keep).some(Boolean) || (Math.abs(s[0]) < 0.005 && Math.abs(s[1]) < 0.005)) { patch[key] = null; continue; }
    const ne = { ...e, sales: r2(s[0]), tips: r2(s[1]), parts: { ...nulls(e), ...keep }, at: Date.now() };
    if (!same([e.sales, e.tips, e.parts], [ne.sales, ne.tips, ne.parts])) patch[key] = ne;
  }
  for (const [key, g] of Object.entries(groups)) {
    const e = prev[key];
    // une ligne tapée à la main (sans src) sur le même chatteur : elle reste à côté, comme avec l'import
    const keep = e && (e.src === "whysper" || e.src === "wysper") ? keepOf(e) : {};
    const parts = noNeg({ ...(e?.parts ? nulls(e) : {}), ...keep, api: [r2(g.sales), 0] });
    const tot = partSum(parts);
    const ne = {
      slot: g.slot, chatterId: g.c, modelId: g.m, platformId: ctx.pid, sales: r2(tot[0]), tips: r2(tot[1]), parts,
      ra: e?.ra ?? null, rate: e?.rate ?? num(ctx.chatters[g.c]?.rate ?? 10), fee: e?.fee ?? num(plat.fee ?? 20),
      cur: e?.cur || (plat.currency === "USD" ? "USD" : "EUR"), at: Date.now(), src: "whysper", n: g.n,
    };
    if (e && e.src !== "whysper" && e.src !== "wysper") {
      // une ligne tapée à la main occupe déjà cette clé : on la garde en part « manuel »
      ne.parts = { manuel: [num(e.sales), num(e.tips)], api: [r2(g.sales), 0] };
      ne.sales = r2(num(e.sales) + g.sales);
      ne.tips = r2(num(e.tips));
      ne.rate = e.rate ?? ne.rate;
    }
    if (!e || !same([e.slot, e.sales, e.tips, e.parts, e.src, e.n], [ne.slot, ne.sales, ne.tips, ne.parts, ne.src, ne.n])) patch[key] = ne;
  }
  if (Object.keys(patch).length) await appSync.mergeDoc("days", d, { entries: patch }, { date: d, entries: {} });
  await writeFans(d, fansOf(pays, ctx, raMap)).catch((e) => console.warn("Wysper fans :", e.message));
  return Object.keys(patch).length;
}

// ---------- Réattributions 🔄 : la ou les ventes retrouvées passent au bon chatteur ----------
const raSame = (a, b) => {
  const x = norm(a), y = norm(b);
  return !!x && !!y && (x === y || (" " + x + " ").includes(" " + y + " ") || (" " + y + " ").includes(" " + x + " "));
};
function raCid(ctx, id, uid, name) {
  if (id && ctx.chatters[id]) return id;
  const ids = Object.keys(ctx.chatters);
  return (uid && ids.find((k) => String(ctx.chatters[k].discordId || "") === String(uid))) ||
    (name && ids.find((k) => norm(ctx.chatters[k].name) === norm(name))) || "";
}
async function applyReattribs(ctx, raList, from, touched) {
  const pending = raList.filter((r) => r.status !== "applied" && r.fan && num(r.amount) > 0 && r.date && addDays(r.date, 1) >= from);
  if (!pending.length) return 0;
  const days = [...new Set(pending.flatMap((r) => [-1, 0, 1].map((k) => addDays(r.date, k))))].filter((d) => d >= from);
  const docs = Object.fromEntries(await Promise.all(days.map(async (d) => [d, (await appSync.getDoc("wysper", d))?.p || {}])));
  const accs = [...new Set(Object.values(docs).flatMap((p) => Object.values(p).map((x) => x.acc)).filter(Boolean))];
  await loadContacts(accs, ctx.accAg).catch((e) => console.warn("Wysper contacts :", e.message));
  const used = new Set(Object.values(docs).flatMap((p) => Object.entries(p).filter(([, x]) => x.ra).map(([id]) => id)));
  let done = 0;
  for (const r of pending.sort((a, b) => (a.at || 0) - (b.at || 0))) {
    const fromC = raCid(ctx, r.fromId, r.fromUid, r.fromName), toC = raCid(ctx, r.toId, r.toUid, r.toName);
    if (!toC) continue;
    const amt = num(r.amount);
    const cand = [];
    for (const k of [0, -1, 1]) {
      const d = addDays(r.date, k);
      for (const [id, p] of Object.entries(docs[d] || {})) {
        if (used.has(id) || !counted(p)) continue;
        const seller = linkOf(ctx.links.c, ctx.chatters, p.un || "(sans membre)");
        if (fromC ? seller !== fromC : !raSame(p.un, r.fromName)) continue;
        if (![fanName(p), p.bu].some((f) => raSame(f, r.fan))) continue;
        cand.push({ id, d, p, v: counted(p) });
      }
    }
    let pick = null;
    for (const tol of [0.015, 1]) {
      const one = cand.find((c) => Math.abs(c.v - amt) <= tol);
      if (one) { pick = [one]; break; }
      if (cand.length > 1 && cand.length <= 14)
        for (let m = 3; m < 1 << cand.length && !pick; m++) {
          if (!(m & (m - 1))) continue;
          const sub = cand.filter((_, i) => (m >> i) & 1);
          if (Math.abs(sub.reduce((s, c) => s + c.v, 0) - amt) <= tol) pick = sub;
        }
      if (pick) break;
    }
    if (!pick) continue;
    for (const c of pick) {
      used.add(c.id);
      await appSync.mergeDoc("wysper", c.d, { p: { [c.id]: { ra: r.id, to: toC } } });
      touched.add(c.d);
    }
    await appSync.mergeDoc("reattrib", r.id, { status: "applied", appliedAt: Date.now(), appliedBy: "wysper", sales: pick.map((c) => c.id), appliedFile: null });
    r.status = "applied";
    r.appliedBy = "wysper";
    done++;
  }
  return done;
}

// ---------- Un tour de synchro ----------
// config/wysper : réglages de l'app (on, from) ; config/wysperState : état du bot (réécrit en entier par lui seul).
// Les tours passent l'un après l'autre (lecture par la clé et paiements reçus en temps réel).
let chain = Promise.resolve();
function serial(fn) {
  const p = chain.then(fn);
  chain = p.catch(() => {});
  return p;
}
const tick = (o = {}) => (enabled() ? serial(() => run(o)) : Promise.resolve(null));
const andL = (l) => (l.length < 2 ? l.join("") : `${l.slice(0, -1).join(", ")} et ${l[l.length - 1]}`);
// nom d'une agence pour les messages : ses modèles (« Anna et Axelle »), sinon « Agence 2 »
const agLabel = (ag, ctx, accts, accAg) => {
  const names = [...new Set(Object.entries(accAg || {}).filter(([, a]) => a === ag.id).map(([acc]) => linkOf(ctx.links.m, ctx.models, accts[acc])).filter((m) => m && m !== "-"))]
    .map((m) => ctx.models[m]?.name).filter(Boolean).sort((a, b) => a.localeCompare(b, "fr"));
  return names.length ? andL(names) : `Agence ${ag.id}`;
};
async function run({ now = Date.now(), force = false, incoming = null, ag = "" } = {}) {
  const [cfg0, st0] = await Promise.all([appSync.getDoc("config", "wysper").catch(() => null), appSync.getDoc("config", "wysperState").catch(() => null)]);
  const cfg = cfg0 || {}, st = st0 || {};
  const save = (patch) => appSync.putDoc("config", "wysperState", { ...st, ...patch });
  try {
    if (cfg.on === false && !force) return { paused: true };
    const today = parisParts(now).date;
    let from = cfg.from;
    if (!from) {
      // première mise en route : le bot prend les ventes à partir d'aujourd'hui
      from = today;
      await appSync.mergeDoc("config", "wysper", { from, on: true }, { from, on: true });
    }
    const ctx = await appCtx(st.accts || {});
    if (!ctx.pid) throw new Error("plateforme Telegram introuvable dans l'app");
    // comptes modèles des agences (et l'agence de chaque compte) : GET /accounts toutes les heures, plus ceux vus dans les paiements
    const accts = { ...(st.accts || {}) };
    const accAg = { ...(st.accAg || {}) };
    ctx.accAg = accAg;
    // état de chaque agence : dernière lecture (since), comptes relus (acctsAt), erreur ; la 1re reprend l'ancien état
    const ags = Object.fromEntries(AGENCIES.map((a) => [a.id, { ...(st.ags?.[a.id] || (a.id === "1" ? { since: st.since, acctsAt: st.acctsAt } : {})) }]));
    const fromMs = parisMs(from, 0);
    const errs = [];
    let list = [];
    if (incoming) {
      list = incoming;
      if (ag && ags[ag]) {
        ags[ag].lastEvent = now;
        for (const x of incoming) if (x?.account?.telegram_id != null) accAg[String(x.account.telegram_id)] = ag;
      }
    } else {
      // paiements lus avec la clé de chaque agence depuis sa dernière lecture
      for (const a of KEYS) {
        const g = ags[a.id];
        if (now - (g.acctsAt || 0) > 3600e3) {
          try {
            const r = await api("/accounts", {}, a.key);
            for (const x of r.data || []) if (x?.telegram_id != null) {
              const acc = String(x.telegram_id);
              accts[acc] = x.name || accts[acc] || "";
              accAg[acc] = a.id;
            }
            g.acctsAt = now;
          } catch (e) {
            console.warn(`Wysper comptes (agence ${a.id}) :`, e.message);
          }
        }
        const keep = g.since && st.from === from;
        const since = new Date(keep ? Math.max(Date.parse(g.since) - OVERLAP_MS, 0) : fromMs).toISOString();
        try {
          const l = await paymentsSince(since, a.key);
          let maxU = keep ? Date.parse(g.since) : 0;
          for (const x of l) {
            maxU = Math.max(maxU, Date.parse(x?.updated_at) || Date.parse(x?.paid_at) || 0);
            if (x?.account?.telegram_id != null) accAg[String(x.account.telegram_id)] = a.id;
          }
          g.since = new Date(Math.min(maxU || fromMs, now)).toISOString();
          Object.assign(g, { lastOk: now, lastN: l.length, err: null });
          list.push(...l);
        } catch (e) {
          Object.assign(g, { err: String(e.message).slice(0, 200), errAt: now });
          errs.push(a);
        }
      }
      // aucune agence n'a répondu : erreur (rien n'avance)
      if (KEYS.length && errs.length === KEYS.length) throw new Error(ags[errs[0].id].err);
    }
    // rangés par jour de Paris (heure de paiement) ; seulement la version la plus récente de chaque paiement
    const byDay = {};
    for (const x of list) {
      if (!x?.payment_id || !x.paid_at) continue;
      const p = slim(x);
      if (p.acc && !p.test && p.an) accts[p.acc] = p.an;
      const d = parisParts(p.at).date;
      if (d < from) continue;
      const o = (byDay[d] ||= {})[x.payment_id];
      if (!o || o.u <= p.u) byDay[d][x.payment_id] = p;
    }
    const touched = new Set();
    for (const [d, ps] of Object.entries(byDay)) {
      const old = (await appSync.getDoc("wysper", d))?.p || {};
      const patch = {};
      for (const [id, p] of Object.entries(ps)) {
        const o = old[id];
        if (o && (o.u || 0) > p.u) continue;
        const np = { ...p, ...(o?.ra ? { ra: o.ra, to: o.to } : {}) };
        if (!o || !same(o, np)) patch[id] = np;
      }
      if (Object.keys(patch).length) {
        await appSync.mergeDoc("wysper", d, { p: patch }, { date: d, p: {} });
        touched.add(d);
      }
    }
    // noms reliés ou changés dans l'app : on refait les jours récents
    ctx.covered = coveredOf(ctx, accts);
    const sig = JSON.stringify(stable([ctx.links, ctx.pid, [...ctx.covered].sort()]));
    const lo = [from, addDays(today, -LINK_DAYS)].sort()[1];
    const relinked = !!st.sig && st.sig !== sig;
    if (relinked || force || st.from !== from) for (let d = lo; d <= today; d = addDays(d, 1)) touched.add(d);
    // toutes les 10 minutes, aujourd'hui et hier sont refaits (planning changé entre-temps)
    const full = now - (st.fullAt || 0) > 10 * 60e3;
    if (full) [today, addDays(today, -1)].filter((d) => d >= from).forEach((d) => touched.add(d));
    // réattributions 🔄 en attente
    const raList = await appSync.reattribsWhere("").catch(() => []);
    const raMap = Object.fromEntries(raList.map((r) => [r.id, r]));
    const nRa = await applyReattribs(ctx, raList, from, touched).catch((e) => (console.warn("Wysper réatrib :", e.message), 0));
    // une réattribution annulée (supprimée) : ses ventes reviennent à leur vendeur
    for (const [id, d] of Object.entries(st.raIds || {})) if (!raMap[id]) touched.add(d);
    // noms à relier : ceux des jours pas refaits restent, ceux des jours refaits sont recomptés
    const unknown = { c: {}, m: {} };
    for (const kind of ["c", "m"])
      for (const [n, u] of Object.entries(st.unknown?.[kind] || {})) {
        const byDay = Object.fromEntries(Object.entries(u.byDay || {}).filter(([d]) => !touched.has(d) && d >= lo));
        if (Object.keys(byDay).length) unknown[kind][n] = { raw: u.raw, byDay };
      }
    // noms des fans (contacts Wysper, relus toutes les 5 min au plus), pour wyfans
    await loadContacts(Object.keys(accts), accAg).catch((e) => console.warn("Wysper contacts :", e.message));
    let lines = 0;
    for (const d of [...touched].sort()) if (d >= from && d <= addDays(today, 1)) lines += await recomputeDay(d, ctx, unknown, raMap);
    // une fois : les fans de tous les jours depuis le début (sans toucher aux lignes de Ventes)
    let fansV = st.fansV;
    if (fansV !== FANS_V) {
      try {
        for (let d = from; d <= today; d = addDays(d, 1)) if (!touched.has(d)) await fansDay(d, ctx, raMap);
        fansV = FANS_V;
      } catch (e) {
        console.warn("Wysper fans (reprise) :", e.message);
      }
    }
    for (const kind of ["c", "m"])
      for (const u of Object.values(unknown[kind])) {
        const v = Object.values(u.byDay);
        u.n = v.reduce((a, x) => a + x[0], 0);
        u.amt = r2(v.reduce((a, x) => a + x[1], 0));
      }
    const raIds = {};
    for (const r of raList) if (r.status === "applied" && r.appliedBy === "wysper" && r.date) raIds[r.id] = r.date;
    // une agence en erreur (les autres ont avancé) : affichée dans l'app à côté de « En direct »
    const agErr = errs.map((a) => `${agLabel(a, ctx, accts, accAg)} : ${ags[a.id].err}`).join(" · ");
    for (const a of AGENCIES) ags[a.id].models = [...new Set(Object.entries(accAg).filter(([, x]) => x === a.id).map(([acc]) => linkOf(ctx.links.m, ctx.models, accts[acc])).filter((m) => m && m !== "-"))].sort();
    await save({
      from, since: ags["1"]?.since ?? st.since ?? null, sig, lastErr: null,
      ...(incoming ? { lastEvent: now } : { lastOk: now, lastN: list.length, agErr: agErr || null, agErrAt: agErr ? now : null }),
      live: AGENCIES.some((a) => a.secret), key: KEYS.length > 0, fullAt: full ? now : st.fullAt, unknown, raIds,
      accts, acctsAt: ags["1"]?.acctsAt ?? st.acctsAt ?? 0, accAg, ags, models: [...ctx.covered].sort(), fansV: fansV ?? null,
    });
    // nom relié dans l'app : les jours encore en écart sont revérifiés juste après (sans rien poster), pour passer en ✅
    if (relinked) for (const [d, c] of Object.entries(st.checks || {})) if (c && !c.ok && d >= lo && d <= today) recheck.add(d);
    return { payments: list.length, days: touched.size, lines, reattribs: nRa };
  } catch (e) {
    console.error("Wysper :", e.message);
    await save({ lastErr: String(e.message).slice(0, 300), lastErrAt: now }).catch(() => {});
    return { error: e.message };
  }
}
// petit changement de l'état (test reçu…), entre deux tours
const patchState = (patch) => serial(async () => {
  const st = (await appSync.getDoc("config", "wysperState")) || {};
  await appSync.putDoc("config", "wysperState", { ...st, ...patch });
});

// ---------- Vérification avec le tableau de bord Wysper ----------
// Total brut du jour chez Wysper (GET /stats/sales, mêmes règles : payé, ni remboursé ni en litige, jour de Paris)
// comparé au total Telegram du jour dans l'app. Écart : on relit toute la journée chez Wysper, puis on recompare.
// Résultat gardé dans config/wysperState.checks[jour] (✅ / ⚠️ dans l'app) ; récap posté dans le salon Wysper (WYSPER_CHANNEL_ID).
// salon du récap Wysper (vérif du jour) : son propre salon, choisi par Kéoni ; WYSPER_CHANNEL_ID pour en changer
const WYSPER_CHANNEL_ID = (process.env.WYSPER_CHANNEL_ID ?? "1568083317759418390").trim();
const ctxDiscord = {};
const eur = (v) => `${Number(r2(v)).toLocaleString("fr-FR", { minimumFractionDigits: v % 1 ? 2 : 0, maximumFractionDigits: 2 })} €`;
const dayLong = (d) => new Date(d + "T12:00:00Z").toLocaleDateString("fr-FR", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
async function dayTotals(d, ctx) {
  const [wd, day] = await Promise.all([appSync.getDoc("wysper", d), appSync.getDoc("days", d)]);
  const t = { l: 0, ln: 0, a: 0, j: 0, m: 0, f: 0, y: 0, u: {}, i: {} };
  const cov = new Set(ctx.covered || []);
  for (const p of Object.values(wd?.p || {})) {
    const v = counted(p);
    if (!v) continue;
    t.l += v;
    t.ln++;
    const mid = linkOf(ctx.links.m, ctx.models, p.an), cid = p.to && ctx.chatters[p.to] ? p.to : linkOf(ctx.links.c, ctx.chatters, p.un || "(sans membre)");
    if (mid && mid !== "-") cov.add(mid);
    if (mid === "-" || cid === "-") { const k = mid === "-" ? p.an : p.un; t.i[k] = r2((t.i[k] || 0) + v); }
    else if (!mid || !cid) { const k = !mid ? p.an : p.un || "(sans membre)"; t.u[k] = r2((t.u[k] || 0) + v); }
  }
  for (const e of Object.values(day?.entries || {})) {
    if (!e || e.platformId !== ctx.pid || !cov.has(e.modelId)) continue;
    t.y += num(e.sales) + num(e.tips);
    const parts = e.parts && Object.values(e.parts).some(Boolean) ? e.parts : { manuel: [num(e.sales), num(e.tips)] };
    for (const [f, v] of Object.entries(parts)) {
      if (!v) continue;
      const x = num(v[0]) + num(v[1]);
      if (f === "api") t.a += x; else if (f === "adj") t.j += x; else if (f === "manuel") t.m += x; else t.f += x;
    }
  }
  for (const k of ["l", "a", "j", "m", "f", "y"]) t[k] = r2(t[k]);
  t.mods = [...cov].map((id) => ctx.models[id]?.name).filter(Boolean).sort((a, b) => a.localeCompare(b, "fr"));
  t.man = manualTotals(day, ctx);
  return t;
}
// Twizz, Uncove… (tapées dans l'app ou par 💰 Ventes sur Discord) : net et brut du jour par plateforme, comme l'app (calc)
const CRM = [/only ?fans|^of$/i, /telegram|^tg$/i];
function manualTotals(day, ctx) {
  const by = {};
  for (const e of Object.values(day?.entries || {})) {
    if (!e || e.platformId === ctx.pid) continue;
    const plat = ctx.platforms?.[e.platformId];
    const name = plat?.name || String(e.platformId || "").replace(/^p-/, "");
    if (!name || CRM.some((re) => re.test(name))) continue;
    const amt = num(e.sales) + num(e.tips);
    if (!amt) continue;
    const fee = num(e.fee ?? plat?.fee ?? 20), isN = e.inp === "net";
    const net = isN ? amt : amt * (1 - fee / 100), brut = isN && fee < 100 ? amt / (1 - fee / 100) : amt;
    const cur = (e.cur || plat?.currency) === "USD" ? "USD" : "EUR";
    const g = (by[`${e.platformId}|${cur}`] ??= { name, cur, net: 0, brut: 0, mods: {} });
    const m = ctx.models?.[e.modelId]?.name || e.modelId;
    g.net += net; g.brut += brut; g.mods[m] = (g.mods[m] || 0) + net;
  }
  return Object.values(by).filter((g) => g.net >= 0.01 || g.brut >= 0.01).sort((a, b) => a.name.localeCompare(b.name, "fr"));
}
const PLAT_E = (n) => (/twizz/i.test(n) ? "🟣" : /uncove/i.test(n) ? "🔴" : "💰");
function manualText(d, man) {
  return (man || []).map((g) => {
    const $ = (v) => (g.cur === "USD" ? `${Number(r2(v)).toLocaleString("fr-FR", { maximumFractionDigits: 2 })} $` : eur(v));
    const mods = Object.entries(g.mods).sort((a, b) => b[1] - a[1]);
    const who = mods.length > 1 ? mods.map(([m, v]) => `${m} ${$(v)}`).join(", ") : mods[0]?.[0] || "";
    return `${PLAT_E(g.name)} **Ventes ${g.name} · ${dayLong(d)}** : **${$(g.net)} net**${Math.abs(g.brut - g.net) >= 0.01 ? ` (${$(g.brut)} brut)` : ""}${who ? ` · ${who}` : ""}`;
  });
}
// total de toutes les agences branchées
async function wysperDay(d) {
  if (!KEYS.length) return null;
  let w = 0, wn = 0;
  for (const a of KEYS) {
    const r = await api("/stats/sales", { from: d, to: d, tz: "Europe/Paris" }, a.key);
    w += num(r.brut_cents) / 100;
    wn += num(r.unlocks);
  }
  return { w: r2(w), wn };
}
// une journée relue en entier chez Wysper (paiements modifiés depuis son début), agence par agence
async function refetchDay(d, now) {
  let last = null;
  for (const a of KEYS) {
    const list = (await paymentsSince(new Date(parisMs(d, 0)).toISOString(), a.key)).filter((x) => x?.paid_at && parisParts(Date.parse(x.paid_at)).date === d);
    last = await run({ now, incoming: list, ag: a.id });
  }
  return last;
}
function checkText(d, c) {
  const who = c.mods?.length ? ` ${/^[aeiouyhàâéèêîïôûü]/i.test(c.mods[0]) ? "d'" : "de "}${andL(c.mods)}` : "";
  const head = c.ok
    ? `✅ **Ventes Telegram${who} · ${dayLong(d)}** : ${eur(c.w ?? c.l)} dans Wysper = ${eur(c.y)} dans l'app${c.wn != null ? ` · ${c.wn} vente${c.wn > 1 ? "s" : ""}` : ""}`
    : `⚠️ **Ventes Telegram${who} · ${dayLong(d)}** : ${c.w != null ? `${eur(c.w)} dans Wysper` : `${eur(c.l)} reçus de Wysper`} · ${eur(c.y)} dans l'app · écart ${c.y - (c.w ?? c.l) > 0 ? "+" : "−"}${eur(Math.abs(c.y - (c.w ?? c.l)))}`;
  const why = [];
  const list = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} (${eur(v)})`).join(", ");
  if (Object.keys(c.u).length) why.push(`-# 🔗 À relier dans l'app (Ventes) : ${list(c.u)}`);
  if (Object.keys(c.i).length) why.push(`-# 🚫 Noms ignorés : ${list(c.i)}`);
  if (Math.abs(c.j) >= 0.01) why.push(`-# ✏️ Corrigé à la main dans l'app : ${c.j > 0 ? "+" : "−"}${eur(Math.abs(c.j))}`);
  if (c.m >= 0.01) why.push(`-# ✍️ Tapé à la main dans l'app : ${eur(c.m)}`);
  if (c.f >= 0.01) why.push(`-# 📄 Venu d'un import de fichier : ${eur(c.f)}`);
  if (c.w != null && Math.abs(c.w - c.l) >= 0.01) why.push(`-# ❓ ${eur(Math.abs(c.w - c.l))} ${c.w > c.l ? "comptés par Wysper mais pas reçus par le bot" : "reçus par le bot mais plus comptés par Wysper"}`);
  return [head, ...why, ...manualText(d, c.man)].join("\n");
}
// post : false (silencieux), true (toujours), "changed" (seulement si le résultat a changé depuis le dernier envoi)
async function check(d, { now = Date.now(), post = false } = {}) {
  if (!enabled()) return null;
  const ctx = await appCtx();
  let w = await wysperDay(d).catch((e) => (console.warn("Wysper stats :", e.message), null));
  let t = await dayTotals(d, ctx);
  if (w && Math.abs(w.w - t.l) >= 0.01) {
    await serial(() => refetchDay(d, now));
    t = await dayTotals(d, ctx);
  }
  const c = { at: now, ...(w || {}), ...t };
  c.ok = Math.abs((w ? w.w : t.l) - t.y) < 0.01;
  const text = checkText(d, c);
  const sig = crypto.createHash("sha1").update(text).digest("hex").slice(0, 12);
  const st = (await appSync.getDoc("config", "wysperState")) || {};
  const prev = st.checks?.[d];
  let posted = prev?.posted || "";
  if (ctxDiscord.client && WYSPER_CHANNEL_ID && (post === true || (post === "changed" && posted !== sig))) {
    try {
      const ch = await ctxDiscord.client.channels.fetch(WYSPER_CHANNEL_ID);
      await ch.send({ content: post === "changed" ? `${text}\n-# Mis à jour à ${new Date(now).toLocaleTimeString("fr-FR", { timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit" })}` : text, allowedMentions: { parse: [] } });
      posted = sig;
    } catch (e) {
      console.error("Wysper (récap du jour) :", e.message);
    }
  }
  await serial(async () => {
    const st2 = (await appSync.getDoc("config", "wysperState")) || {};
    const checks = Object.fromEntries(Object.entries(st2.checks || {}).filter(([k]) => k >= addDays(d, -40)));
    checks[d] = { at: now, ok: c.ok, w: c.w ?? null, wn: c.wn ?? null, l: c.l, y: c.y, u: c.u, i: c.i, j: c.j, m: c.m, f: c.f, mods: c.mods || [], posted };
    await appSync.putDoc("config", "wysperState", { ...st2, checks });
  });
  return { ...c, text };
}

// « Vérifier maintenant » dans l'app (Ventes › Réglages Wysper) : elle écrit config/wysper.checkReq { at, days } ;
// le bot revérifie ces jours-là tout de suite (sans rien poster sur Discord) puis note checkDone = at dans config/wysperState.
let reqBusy = false;
const recheck = new Set(); // jours en écart à revérifier après un nom relié (run)
async function recheckLinked() {
  if (reqBusy || !recheck.size || !enabled() || !KEYS.length) return null;
  reqBusy = true;
  try {
    const days = [...recheck].sort();
    recheck.clear();
    let n = 0;
    for (const d of days) if (await check(d, { now: Date.now(), post: false }).catch((e) => (console.warn("Wysper (revérif) :", e.message), null))) n++;
    return { days: days.length, n };
  } finally {
    reqBusy = false;
  }
}
async function checkRequests(now = Date.now()) {
  if (reqBusy || !enabled() || !KEYS.length) return null;
  const cfg = (await appSync.getDoc("config", "wysper").catch(() => null)) || {};
  const req = cfg.checkReq;
  if (!req?.at) return null;
  const st = (await appSync.getDoc("config", "wysperState").catch(() => null)) || {};
  if (num(st.checkDone) >= num(req.at)) return null;
  reqBusy = true;
  try {
    const today = parisParts(now).date;
    const from = cfg.from || today;
    let days = (Array.isArray(req.days) ? req.days : []).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && d >= from && d <= today);
    if (!days.length) for (let k = 0; k < 7; k++) if (addDays(today, -k) >= from) days.push(addDays(today, -k));
    days = [...new Set(days)].sort().slice(-31);
    let n = 0, noW = 0, err = "";
    for (const d of days) {
      const r = await check(d, { now: Date.now(), post: false }).catch((e) => ((err = String(e.message).slice(0, 200)), null));
      if (r) n++;
      if (r && r.w == null) noW++;
    }
    // Wysper muet : jours comparés avec les ventes déjà reçues par le bot seulement (dit dans l'app)
    const checkErr = !n ? err || "Wysper n'a pas répondu" : noW ? "Wysper n'a pas répondu : comparé avec les ventes déjà reçues par le bot" : null;
    await patchState({ checkDone: num(req.at), checkDoneAt: Date.now(), checkDoneN: n, checkErr });
    return { days: days.length, n };
  } finally {
    reqBusy = false;
  }
}

// ---------- Temps réel : l'adresse où Wysper envoie chaque paiement ----------
// Signature : HMAC-SHA256(secret, X-Wysper-Timestamp + "." + corps brut), en-tête « v1=<hex> » (deux pendant une rotation)
function verify(headers, raw, secret = SECRET, now = Date.now()) {
  const ts = String(headers["x-wysper-timestamp"] || "");
  if (!/^\d+$/.test(ts) || Math.abs(now / 1000 - Number(ts)) > TOLERANCE_S) return 400;
  const expected = crypto.createHmac("sha256", secret).update(`${ts}.`).update(raw).digest();
  const ok = String(headers["x-wysper-signature"] || "").split(",").some((part) => {
    const given = part.trim().replace(/^v1=/, "");
    return /^[0-9a-f]{64}$/.test(given) && crypto.timingSafeEqual(Buffer.from(given, "hex"), expected);
  });
  return ok ? true : 401;
}
// plusieurs agences : la signature dit de quelle agence vient l'envoi ({ ag }) ; 400 / 401 sinon
function verifyAny(headers, raw, now = Date.now()) {
  for (const a of AGENCIES) {
    if (!a.secret) continue;
    const v = verify(headers, raw, a.secret, now);
    if (v === true) return { ag: a.id };
    if (v === 400) return 400;
  }
  return 401;
}
const seen = new Set();
async function handleEvent(ev, now = Date.now(), ag = "") {
  if (!ev?.id || seen.has(ev.id)) return null;
  seen.add(ev.id);
  if (seen.size > 5000) seen.delete(seen.values().next().value);
  // événement de test (bouton « Tester » de Wysper) : rien n'est compté, on note juste qu'il est bien arrivé
  if (ev.livemode === false || /^test_/.test(ev.data?.payment_id || "")) {
    await patchState({ lastTest: now, lastTestType: ev.type || "", lastTestAg: ag || null });
    return { test: true };
  }
  if (!/^payment\./.test(ev.type || "") || !ev.data?.payment_id) return null; // premiers messages : pas utilisés ici
  return tick({ now, incoming: [ev.data], ag });
}
function webhookServer(port = Number(process.env.PORT || 8080)) {
  const srv = http.createServer((req, res) => {
    const path = new URL(req.url, "http://x").pathname;
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      return res.end("Bot KL Agency : en ligne");
    }
    if (req.method !== "POST" || !/^\/wysper\/?$/.test(path)) {
      res.writeHead(404);
      return res.end();
    }
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > 2e6) req.destroy();
      else chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      const v = verifyAny(req.headers, raw);
      if (typeof v === "number") {
        res.writeHead(v);
        return res.end();
      }
      let ev;
      try {
        ev = JSON.parse(raw.toString("utf8"));
      } catch {
        res.writeHead(400);
        return res.end();
      }
      // répondre d'abord (Wysper attend une réponse en moins de 10 s), traiter ensuite
      res.writeHead(200);
      res.end();
      handleEvent(ev, Date.now(), v.ag).catch((e) => console.error("Wysper (temps réel) :", e.message));
    });
  });
  srv.listen(port, () => console.log(`Wysper : adresse temps réel ouverte (POST /wysper, port ${port}).`));
  return srv;
}

function start({ client } = {}) {
  ctxDiscord.client = client;
  if (!AGENCIES.length) return console.log("Wysper : ni WYSPER_API_KEY ni WYSPER_WEBHOOK_SECRET, ventes Telegram en direct désactivées.");
  if (!appSync.enabled()) return console.log("Wysper : lien avec l'app désactivé (Supabase), rien à faire.");
  console.log(`Wysper : ${AGENCIES.length} agence${AGENCIES.length > 1 ? "s" : ""} (${AGENCIES.map((a) => `${a.id} : ${[a.key && "clé", a.secret && "temps réel"].filter(Boolean).join(" + ")}`).join(" · ")}).`);
  if (SECRET) webhookServer();
  if (!KEY) return console.log("Wysper : pas de WYSPER_API_KEY, pas de rattrapage ni de réattribution par nom de fan.");
  console.log(`Wysper : rattrapage des paiements toutes les ${EVERY_S} s.`);
  const go = () => tick().then((r) => r?.lines && console.log("Wysper :", JSON.stringify(r))).catch((e) => console.error("Wysper :", e.message));
  setTimeout(go, 5000);
  setInterval(go, EVERY_S * 1000);
  // vérifications avec le tableau de bord Wysper : toutes les heures (sans rien poster), récap de la veille à 00h05 (avec Twizz, Uncove…)
  // dans le salon Wysper, dernière vérif de la veille à 06h00 (postée seulement si le résultat a changé)
  const cron = require("node-cron");
  const today = () => parisParts(Date.now()).date;
  const ver = (d, post) => check(d, { post }).catch((e) => console.error("Wysper (vérif) :", e.message));
  const on = async () => (await appSync.getDoc("config", "wysper").catch(() => null))?.on !== false;
  cron.schedule("7 * * * *", async () => {
    if (!(await on())) return;
    const h = parisParts(Date.now()).h;
    if (h !== 0) await ver(today(), false);
    if (h > 0 && h < 6) await ver(addDays(today(), -1), false);
  }, { timezone: "Europe/Paris" });
  cron.schedule("5 0 * * *", async () => (await on()) && ver(addDays(today(), -1), true), { timezone: "Europe/Paris" });
  cron.schedule("0 6 * * *", async () => (await on()) && ver(addDays(today(), -1), "changed"), { timezone: "Europe/Paris" });
  // bouton « Vérifier maintenant » de l'app : regardé toutes les 15 s
  setInterval(async () => {
    try {
      const r = await checkRequests();
      if (r) console.log(`Wysper : vérification demandée dans l'app, ${r.n}/${r.days} jour(s)`);
      const q = await recheckLinked();
      if (q) console.log(`Wysper : nom relié, ${q.n}/${q.days} jour(s) en écart revérifié(s)`);
    } catch (e) {
      console.error("Wysper (vérif demandée) :", e.message);
    }
  }, 15000);
}

// clés des agences, pour les stats (wystats.js)
const keys = () => KEYS.map((a) => ({ id: a.id, key: a.key }));
module.exports = { start, tick, check, checkRequests, recheckLinked, _recheck: recheck, verify, verifyAny, handleEvent, webhookServer, recomputeDay, slim, counted, norm, linkOf, enabled, api, keys, fansOf, _contacts: contacts, _fansSeen: fansSeen };
