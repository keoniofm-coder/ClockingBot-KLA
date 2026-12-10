// ================== 💸 PRIMES DU MOIS, CALCULÉES TOUTES SEULES ==================
// Barème de Kéoni (baissé le 10 déc. 2026, plus de prime coupures), d'après les chiffres de l'app pour le mois :
//   📅 0 absence dans le mois : 2 €                 (Pointage : absences, sauf les jours de day off)
//   🔓 25/30 % d'unlock PPV ou plus : 1 €/2 €       (Wysper : PPV payés sur PPV envoyés, tous ses comptes Wysper)
//   💬 Temps de réponse sous 1 min 30 : 1,50 €      (Wysper : médiane du jour, moyenne du mois pondérée par les réponses)
//   ⏰ Moins de 2 retards : 1 €                     (Pointage : retards, aussi ceux d'un shift passé ensuite en coupure)
//   📨 Apport de candidature confirmé : 2 €        (à la main : 🛠️ Admin › 💸 Primes, choix « Candidature confirmée »)
// Un mois déjà écrit (primesLive/<mois>.writtenAt) garde son barème : 📊 Primes en cours le montre tel qu'il a été payé.
// Comptent : les chatteurs actifs qui ont au moins un shift pointé dans le mois (présent, retard ou coupure).
// Pour les toucher, il faut avoir travaillé au moins 20 jours dans le mois (jours avec un shift pointé ; PRIMES_MIN_DAYS).
// Le 1er à 10 h, les primes du mois qui vient de finir sont écrites dans l'app (primes/<mois>-auto-<chatteur>-<critère>,
// datées du dernier jour du mois : payées avec la paie du 1er) puis le récap part dans le salon primes (primes.js).
// 📊 Primes en cours (admins, en éphémère) : où en est chaque chatteur ce mois-ci. Les mêmes chiffres sont gardés dans
// primesLive/<mois> pour l'onglet Paies de l'app (mis à jour toutes les 30 minutes).
const { ButtonStyle, EmbedBuilder } = require("discord.js");
const appSync = require("./app-sync");
const wysper = require("./wysper");
const { money } = require("./penalties");
const { reply, done, showView, row, button, plS, EPHEMERAL } = require("./ui");

const ctx = {}; // isAdmin(i) (index.js)
const states = new Map(); // userId -> { month }
const { addDays, parisParts } = appSync;
const num = (v) => Number(v) || 0;

// rule : la règle en court pour l'app ; tiers : paliers [minimum, montant] (le plus haut atteint compte)
const BAREME = [
  { k: "abs", e: "📅", l: "0 absence dans le mois", short: "0 absence", rule: "0 absence", amount: 2, ok: (s) => s.abs === 0 },
  { k: "unlock", e: "🔓", l: "25/30 % d'unlock PPV ou plus", short: "Unlock PPV 25/30 %", rule: "25 % ou plus", amount: 2, tiers: [[25, 1], [30, 2]], ok: (s) => s.rate != null && s.rate >= 25 },
  { k: "rt", e: "💬", l: "Temps de réponse sous 1 min 30", short: "Réponse sous 1 min 30", rule: "sous 1 min 30", amount: 1.5, ok: (s) => s.rt != null && s.rt < 90 },
  { k: "ret", e: "⏰", l: "Moins de 2 retards", short: "Moins de 2 retards", rule: "moins de 2", amount: 1, ok: (s) => s.ret < 2 },
];
// montant d'un critère pour un chatteur (palier le plus haut atteint) et son libellé court
const tierOf = (b, s) => (b.tiers ? [...b.tiers].reverse().find(([m]) => num(s.rate) >= m) : null);
const amtOf = (b, s) => (b.tiers ? tierOf(b, s)?.[1] ?? 0 : b.amount);
const shortOf = (b, s) => (b.tiers ? `Unlock PPV ${tierOf(b, s)?.[0] ?? b.tiers[0][0]} %+` : b.short);
const amtTxt = (b) => (b.tiers ? b.tiers.map(([, a]) => money(a)).join(" / ") : money(b.amount));
// prime donnée à la main, au choix dans la fiche 💸
const CANDIDATURE = { k: "candidature", e: "📨", l: "Apport de candidature confirmé", amount: 2 };
// minimum de jours travaillés dans le mois (Kéoni, 22 nov. 2026 : 20 jours)
const CFG = { minDays: Number(process.env.PRIMES_MIN_DAYS) || 20 };
// bar : le barème à montrer (celui d'un mois déjà payé, gardé dans primesLive, ou celui d'aujourd'hui)
const baremeTxt = (bar = [...BAREME, CANDIDATURE], min = CFG.minDays) => bar.map((b) => `${b.e} ${b.l} : **${amtTxt(b)}**`).join("\n") +
  `\n-# 🗓️ Il faut au moins ${min} jours travaillés dans le mois pour toucher les primes du barème.`;

// jour de travail (coupé à 2 h), mois, dernier jour d'un mois
const workDay = (t = Date.now()) => parisParts(t - 121 * 60e3).date;
const lastDay = (m) => {
  const [y, mo] = m.split("-").map(Number);
  return `${m}-${String(new Date(Date.UTC(y, mo, 0)).getUTCDate()).padStart(2, "0")}`;
};
const monthStep = (m, n) => {
  const d = new Date(`${m}-01T12:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 7);
};
const monthLabel = (m) => new Date(`${m}-01T12:00:00Z`).toLocaleDateString("fr-FR", { month: "long", year: "numeric", timeZone: "UTC" });
const ofMonth = (m) => `${/^(avril|août|octobre)/.test(monthLabel(m)) ? "d'" : "de "}${monthLabel(m)}`;
const dayShort = (date) => new Date(date + "T12:00:00Z").toLocaleDateString("fr-FR", { day: "numeric", month: "short", timeZone: "UTC" });
// « 1 min 25 », « 45 s »
const dur = (s) => {
  s = Math.round(num(s));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60), r = s % 60;
  return m < 60 ? `${m} min${r && m < 10 ? ` ${String(r).padStart(2, "0")}` : ""}` : `${Math.floor(m / 60)} h${m % 60 ? ` ${String(m % 60).padStart(2, "0")}` : ""}`;
};
const pct = (v) => `${(Math.round(v * 10) / 10).toLocaleString("fr-FR")} %`;

// ---------- Les chiffres du mois, chatteur par chatteur ----------
// upTo : dernier jour compté (le mois en cours s'arrête à aujourd'hui)
async function monthStats(m, t = Date.now()) {
  const from = `${m}-01`, end = lastDay(m), today = workDay(t);
  const upTo = end < today ? end : today;
  const [att, wst, offs, chatters, imp, cat] = await Promise.all([
    appSync.docsBetween("att", from, upTo),
    appSync.docsBetween("wystats", from, upTo).catch(() => ({})),
    appSync.offsBetween(from, upTo).catch(() => []),
    appSync.appChatters(true),
    appSync.getDoc("config", "import").catch(() => null),
    appSync.appCatalog().catch(() => ({ models: {} })),
  ]);
  const off = new Set(offs.map((o) => `${o.date}|${o.chatterId}`));
  const byId = Object.fromEntries(chatters.map((c) => [c.id, c]));
  const S = {};
  const z = (cid) => (S[cid] ||= { cid, shifts: 0, dates: new Set(), abs: 0, ret: 0, cut: 0, sends: 0, unl: 0, rtS: 0, rtN: 0 });
  // Pointage
  for (const [date, doc] of Object.entries(att)) {
    if (date < from || date > upTo) continue;
    for (const mk of Object.values(doc?.marks || {})) {
      if (!mk?.chatterId || !byId[mk.chatterId]) continue;
      const x = z(mk.chatterId);
      if (["present", "retard", "coupure"].includes(mk.status)) { x.shifts++; x.dates.add(date); }
      if (mk.status === "absent" && !off.has(`${date}|${mk.chatterId}`)) x.abs++;
      if (mk.status === "coupure") x.cut++;
      // un retard reste un retard quand le shift passe ensuite en coupure (heure du clock in gardée)
      if (mk.status === "retard" || (mk.status === "coupure" && mk.in && mk.slot && appSync.lateness(mk.slot, mk.in).isLate)) x.ret++;
    }
  }
  // Wysper : noms des membres reliés aux chatteurs comme dans l'app (liens de l'import)
  const w = imp?.whysper || {};
  const links = { c: w.chatters || {}, m: w.models || {} };
  const all = Object.fromEntries(chatters.map((c) => [c.id, { name: c.name, active: c.active }]));
  for (const doc of Object.values(wst)) {
    if (!doc || doc.v !== 1) continue;
    const cOf = {}, mOf = {};
    const who = (uid) => (cOf[uid] ??= wysper.linkOf(links.c, all, doc.u?.[uid] || ""));
    const skipAcc = (acc) => (mOf[acc] ??= wysper.linkOf(links.m, cat.models || {}, doc.a?.[acc] || "")) === "-";
    for (const r of doc.m || []) {
      const [, acc, uid, , , sends, unl] = r;
      const cid = who(uid);
      if (!cid || cid === "-" || !byId[cid] || skipAcc(acc)) continue;
      const x = z(cid);
      x.sends += num(sends);
      x.unl += num(unl);
    }
    for (const [uid, v] of Object.entries(doc.rt?.m || {})) {
      const cid = who(uid);
      if (!cid || cid === "-" || !byId[cid] || !Array.isArray(v) || !num(v[2])) continue;
      const x = z(cid);
      x.rtS += num(v[0]) * num(v[2]);
      x.rtN += num(v[2]);
    }
  }
  const done = upTo === end && today > end;
  // jours encore possibles : ceux après aujourd'hui, et aujourd'hui s'il n'a pas encore de shift pointé
  const after = done ? 0 : Math.round((Date.parse(end + "T12:00:00Z") - Date.parse(upTo + "T12:00:00Z")) / 864e5);
  const rows = Object.values(S)
    .filter((x) => x.shifts > 0 && byId[x.cid]?.active)
    .map(({ dates, ...x }) => {
      const c = byId[x.cid];
      const s = { ...x, days: dates.size, name: c.name, uid: c.discordId || "", rate: x.sends ? (x.unl / x.sends) * 100 : null, rt: x.rtN ? x.rtS / x.rtN : null };
      s.ok = BAREME.filter((b) => b.ok(s)).map((b) => b.k);
      s.total = Math.round(BAREME.filter((b) => s.ok.includes(b.k)).reduce((a, b) => a + amtOf(b, s), 0) * 100) / 100;
      // elig : assez de jours ; reach : peut encore les avoir d'ici la fin du mois
      s.elig = s.days >= CFG.minDays;
      s.reach = s.elig || s.days + after + (done || dates.has(upTo) ? 0 : 1) >= CFG.minDays;
      s.pay = s.elig ? s.total : 0;
      return s;
    })
    .sort((a, b) => b.reach - a.reach || b.total - a.total || a.name.localeCompare(b.name, "fr"));
  return { month: m, from, upTo, end, done, minDays: CFG.minDays, rows, at: t };
}

// ---------- Ce que l'app affiche (onglet Paies) ----------
const slim = (r) => ({
  name: r.name, shifts: r.shifts, days: r.days, abs: r.abs, ret: r.ret, cut: r.cut, sends: r.sends, unl: r.unl,
  rate: r.rate == null ? null : Math.round(r.rate * 10) / 10, rt: r.rt == null ? null : Math.round(r.rt), ok: r.ok, total: r.total,
  elig: r.elig, reach: r.reach,
});
// une fois les primes du mois écrites (le 1er à 10 h), le document est figé (writtenAt) : l'app compte alors les primes
// écrites dans Paies, et plus celles en cours
async function saveLive(st) {
  if (!st.writtenAt && (await appSync.getDoc("primesLive", st.month).catch(() => null))?.writtenAt) return;
  await appSync.putDoc("primesLive", st.month, {
    month: st.month, at: st.at, upTo: st.upTo, done: st.done, minDays: st.minDays, ...(st.writtenAt ? { writtenAt: st.writtenAt } : {}),
    bareme: [...BAREME.map(({ k, e, l, short, rule, amount, tiers }) => ({ k, e, l, short, rule, amount, ...(tiers ? { tiers } : {}) })), { ...CANDIDATURE, manual: true }],
    rows: Object.fromEntries(st.rows.map((r) => [r.cid, slim(r)])),
  });
}
// mois en cours (et le mois d'avant les 2 premiers jours, le temps que tout soit pointé)
async function refreshLive(t = Date.now()) {
  if (!appSync.enabled()) return 0;
  const m = workDay(t).slice(0, 7);
  const months = Number(workDay(t).slice(8, 10)) <= 2 ? [monthStep(m, -1), m] : [m];
  for (const k of months) await saveLive(await monthStats(k, t));
  return months.length;
}

// ---------- Le 1er à 10 h : les primes du mois fini, écrites dans l'app ----------
const autoId = (m, cid, k) => `${m}-auto-${cid}-${k}`;
async function writeMonth(m, t = Date.now()) {
  const st = await monthStats(m, t);
  const have = new Set((await appSync.primesIn(m)).filter((p) => p.auto).map((p) => p.id));
  let n = 0;
  for (const r of st.rows.filter((x) => x.elig))
    for (const b of BAREME) {
      const id = autoId(m, r.cid, b.k);
      if (!r.ok.includes(b.k) || have.has(id)) continue;
      await appSync.addPrime({
        id, month: m, date: st.end, at: t, by: "auto", auto: b.k,
        uid: r.uid || `app:${r.cid}`, chatterId: r.cid, name: r.name, amount: amtOf(b, r), currency: "EUR", reason: `${b.e} ${shortOf(b, r)}`,
      });
      n++;
    }
  await saveLive({ ...st, writtenAt: t }).catch((e) => console.warn("Primes (app) :", e.message));
  return { ...st, written: n };
}

// ---------- 📊 Primes en cours (admins, en éphémère) ----------
const mark = (ok) => (ok ? "✅" : "❌");
// jours travaillés : ✅ assez, ⏳ encore possible, ❌ trop tard
const daysTxt = (r, min) => `🗓️ ${r.elig ? `${r.days} jours ✅` : `${r.days}/${min} jours ${r.reach ? "⏳" : "❌"}`}`;
// chiffre du chatteur pour chaque critère, et la légende du bas (seulement les critères du barème)
const VAL = {
  abs: (r) => `📅 ${num(r.abs)}`,
  ret: (r) => `⏰ ${num(r.ret)}`,
  cut: (r) => `🔌 ${num(r.cut)}`,
  unlock: (r) => `🔓 ${r.rate == null ? "pas de PPV" : pct(r.rate)}`,
  rt: (r) => `💬 ${r.rt == null ? "pas de chiffres" : dur(r.rt)}`,
};
const LEG = { abs: "📅 absences", ret: "⏰ retards", cut: "🔌 coupures", unlock: "🔓 unlock PPV", rt: "💬 temps de réponse" };
function lineOf(r, manual, min = CFG.minDays, bar = BAREME) {
  const has = (k) => (r.ok || []).includes(k);
  const extra = manual?.length ? ` · 📨 +${money(manual.reduce((a, p) => a + num(p.amount), 0))}` : "";
  // en gras : à payer ; normal : si les jours sont atteints d'ici la fin du mois ; barré : trop tard
  const tot = r.elig ? `**${money(r.total)}**` : r.reach ? money(r.total) : `~~${money(r.total)}~~`;
  return [
    `**${r.name}** · ${tot}${extra} · ${daysTxt(r, min)}`,
    `-# ${bar.filter((b) => VAL[b.k]).map((b) => `${VAL[b.k](r)} ${mark(has(b.k))}`).join(" · ")}`,
  ].join("\n");
}
// les chiffres gardés d'un mois déjà écrit, sous la forme de monthStats
const frozenStats = (d, m) => ({
  month: m, upTo: d.upTo || lastDay(m), end: lastDay(m), done: true, minDays: num(d.minDays) || CFG.minDays, frozen: true,
  bareme: Array.isArray(d.bareme) && d.bareme.length ? d.bareme : null,
  rows: Object.entries(d.rows || {}).map(([cid, r]) => ({ ...r, cid, total: num(r.total), elig: r.elig ?? true, reach: r.reach ?? true })),
});
async function liveView(st) {
  const now = Date.now();
  const cur = workDay(now).slice(0, 7);
  const m = (st.month ||= cur);
  // mois déjà écrit : les chiffres et le barème tels qu'ils ont été payés (gardés dans primesLive)
  const kept = await appSync.getDoc("primesLive", m).catch(() => null);
  const [s, primes] = await Promise.all([
    kept?.writtenAt && kept.rows ? frozenStats(kept, m) : monthStats(m, now),
    appSync.primesIn(m).catch(() => []),
  ]);
  if (!s.frozen) saveLive(s).catch((e) => console.warn("Primes (app) :", e.message));
  const bar = s.bareme || [...BAREME, CANDIDATURE];
  const crit = bar.filter((b) => !b.manual && b.k !== CANDIDATURE.k);
  const manual = primes.filter((p) => !p.auto);
  const manBy = (r) => manual.filter((p) => p.chatterId === r.cid);
  // à payer : ceux qui ont leurs jours ; possible : tout le monde, sans la règle des jours
  const auto = s.rows.reduce((a, r) => a + (r.elig ? r.total : 0), 0);
  const all = s.rows.reduce((a, r) => a + r.total, 0);
  const r2 = (v) => Math.round(v * 100) / 100;
  const man = manual.reduce((a, p) => a + (p.currency === "USD" ? 0 : num(p.amount)), 0);
  const lines = s.rows.map((r) => lineOf(r, manBy(r), s.minDays, crit));
  let desc = lines.join("\n");
  if (desc.length > 3900) desc = desc.slice(0, desc.lastIndexOf("\n**", 3900)) + "\n…";
  const embed = new EmbedBuilder()
    .setColor(0x4cc992)
    .setTitle(`📊 Primes ${ofMonth(m)}${s.done ? "" : ` · en cours, jusqu'au ${dayShort(s.upTo)}`}`)
    .setDescription(desc || "_Personne n'a encore de shift pointé ce mois-ci._")
    .addFields({ name: "Barème", value: baremeTxt(bar, s.minDays) })
    .setFooter({ text: `À payer : ${money(r2(auto + man))}${man ? ` (dont ${money(man)} à la main)` : ""}${all !== auto ? ` · possible sans la règle des ${s.minDays} jours : ${money(r2(all + man))}` : ""} · 🗓️ jours travaillés (${s.minDays} minimum, ⏳ encore possible)${crit.filter((b) => LEG[b.k]).map((b) => ` · ${LEG[b.k]}`).join("")}` });
  return {
    content: st.note || "",
    embeds: [embed],
    components: [
      row(
        button("pa_m_-1", "Mois d'avant", "◀️", ButtonStyle.Secondary),
        button("pa_m_1", "Mois d'après", "▶️", ButtonStyle.Secondary, m >= cur),
        button("pa_live", "Actualiser", "🔄", ButtonStyle.Secondary)
      ),
    ],
  };
}

async function handle(i) {
  if (!ctx.isAdmin(i)) return reply(i, { content: "⛔ Réservé aux admins." });
  if (!appSync.enabled()) return reply(i, { content: "⚠️ Lien avec l'app désactivé : ajoute SUPABASE_URL et SUPABASE_SERVICE_KEY dans Railway." });
  const id = i.customId;
  // depuis le message du salon : un nouveau message éphémère ; depuis la vue : on la remplace
  const fresh = !i.message?.flags?.has?.(EPHEMERAL);
  if (id === "pa_live" || id.startsWith("pa_m_")) {
    if (fresh) states.set(i.user.id, {});
    const st = states.get(i.user.id) || {};
    states.set(i.user.id, st);
    if (fresh) await i.deferReply({ flags: EPHEMERAL });
    else await i.deferUpdate();
    if (id.startsWith("pa_m_")) st.month = monthStep(st.month || workDay().slice(0, 7), Number(id.slice(5)) || 0);
    return showView(i, await liveView(st));
  }
  return done(i, "Ce bouton a expiré.", 5000);
}

module.exports = { ctx, CFG, BAREME, CANDIDATURE, baremeTxt, amtOf, monthStats, writeMonth, refreshLive, saveLive, handle, liveView, lastDay, monthStep, workDay };
