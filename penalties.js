// ================== PÉNALITÉS ==================
// Le barème de l'agence, saisi à la main par un admin depuis le salon gestion (rien d'automatique avec le clocking).
// Chaque pénalité est gardée dans l'app (penalties/<id>) et annoncée dans le salon pénalités, sur deux lignes,
// avec la 🗑️ au bout à droite :
//   « Pénalité N°3 ⛔ | ⏸️ Ne chatte pas pendant son shift »
//   « @chatteur : -10 € sur le salaire | détail »
// Le numéro compte les fautes du même type ce mois-ci (il repart à 1 chaque mois). Montants en euros ; la fiche laisse
// choisir les dollars (une pénalité garde sa monnaie, les totaux s'écrivent par monnaie : « -20 € et -2 $ »).
// Les paies se font par quinzaine : le 16 et le 1er à 2 h, le récap de la quinzaine qui finit part dans le salon
// (une ligne par chatteur avec son total), et l'onglet Paies de l'app retire ces montants de sa paie.
// ⚠️ Pénalités (sous le panneau du shift) ouvre une petite fiche : le chatteur (recherche), la faute, et pour une pénalité
// ✏️ Pénalité perso (hors barème) : le montant et la raison écrits à la main ; 📋 le récap de la quinzaine reste un menu (annuler une erreur, l'envoyer).
// 🗑️ au bout de chaque pénalité du salon (admins) : l'annuler sur place, en deux clics (le message reste, barré).
// ⚠️ Nouvelle pénalité sous chaque pénalité du salon (admins) : la même fiche, pour en envoyer une à n'importe qui.
const { UserSelectMenuBuilder, StringSelectMenuBuilder, ModalBuilder, LabelBuilder, TextInputBuilder, TextInputStyle, ButtonBuilder, ButtonStyle, SectionBuilder, TextDisplayBuilder, MessageFlags } = require("discord.js");
const appSync = require("./app-sync");
const { withEmoji } = require("./planning");
const { reply, done, showView, row, button, opt, plS, EPHEMERAL } = require("./ui");

const PENALTY_CHANNEL_ID = (process.env.PENALTY_CHANNEL_ID ?? "1553910044204994601").trim();
// Fourni par index.js : isAdmin(i), client, nameOf(uid), getData(), saveData()
const ctx = {};
const states = new Map(); // userId -> état du menu en cours

// steps : montant de la 1re, 2e, 3e… faute du mois (0 = avertissement seul) ; au-delà, le dernier montant à chaque fois.
// Barème de Kéoni du 11 nov. 2026, plus « Pas de relance script » le 21 nov. et « Abandon de poste » (-10 €) le 10 déc.
// (le compteur repart à 1 chaque mois).
const UP_TO = (n) => Array.from({ length: n }, (_, k) => k + 1); // 1, 2, 3… n
const FAULTS = [
  { k: "retard", l: "Retard de +5 min (non justifié)", e: "⏰", cat: "Présence", steps: UP_TO(15) },
  { k: "absence", l: "Absence non prévenue ou injustifiée", e: "📅", cat: "Présence", steps: [10] },
  { k: "abandon", l: "Abandon de poste", e: "🚪", cat: "Présence", steps: [10] },
  { k: "coupure", l: "Coupure de courant / internet", e: "🔌", cat: "Présence", steps: [0, 0, 5] },
  { k: "erreur", l: "Erreur de chatting", e: "💬", cat: "Chatting", steps: [0, 2, 3, 5] },
  { k: "inactif", l: "Ne chatte pas pendant son shift", e: "⏸️", cat: "Chatting", steps: [1, 2, 5, 8] },
  { k: "dort", l: "Dort pendant son shift", e: "😴", cat: "Chatting", steps: [0, 3, 5, 10] },
  { k: "kyc", l: "Pas de prise de notes (KYC)", e: "📝", cat: "Chatting", steps: [1, 1, 1, 1, 5] },
  { k: "relance", l: "Pas de relance script", e: "📜", cat: "Chatting", steps: [0, 0.5, 0.5, 0.5, 1] },
  { k: "manager", l: "N'écoute pas son manager", e: "👤", cat: "Comportement", steps: [0, 3, 5, 10] },
  { k: "respect", l: "Manque de respect", e: "🛡️", cat: "Comportement", steps: [20] },
];
// Pénalité personnalisée : montant et raison écrits à la main (numéro compté parmi ses personnalisées du mois)
const PERSO = { k: "perso", l: "Pénalité perso", e: "✏️", cat: "Autre" };
const faultOf = (k) => FAULTS.find((f) => f.k === k) || (k === PERSO.k ? PERSO : null);
// montant de la n-ième faute du mois (0 = avertissement seul)
const amountFor = (f, n) => f.steps[Math.min(Math.max(1, n), f.steps.length) - 1] || 0;
// la règle en clair : « 1re : avertissement, 2e : -2 €, 3e et + : -5 € », « -10 € à chaque fois »,
// « -1 € le 1er, -2 € le 2e… jusqu'à -15 € (15e et +) » pour une montée de 1 en 1
function ruleTxt(f) {
  const s = f.steps, c = (v) => (v ? `-${money(v)}` : "avertissement"), nth = (i) => (i === 1 ? "1re" : `${i}e`);
  if (s.length === 1) return `${c(s[0])} à chaque fois`;
  if (s.length > 5 && s.every((v, i) => v === (i + 1) * s[0])) return `${c(s[0])} le 1er, ${c(s[1])} le 2e… jusqu'à ${c(s.at(-1))} (${s.length}e et +)`;
  const parts = [];
  for (let i = 0; i < s.length; ) {
    let j = i;
    while (j + 1 < s.length && s[j + 1] === s[i]) j++;
    const who = j === s.length - 1 ? `${nth(i + 1)} et +` : i === j ? nth(i + 1) : j === i + 1 ? `${nth(i + 1)} et ${nth(j + 1)}` : `${nth(i + 1)} à ${nth(j + 1)}`;
    parts.push(`${who} : ${c(s[i])}`);
    i = j + 1;
  }
  return parts.join(", ");
}
// « 5 € » ou « 1 $ » (les pénalités sont en euros, sauf celles du barème en dollars)
const SYM = { EUR: "€", USD: "$" };
const curOf = (p) => (p?.currency === "USD" ? "USD" : "EUR");
// les centimes s'écrivent en entier : « 0,50 € », « 1 € »
const money = (n, cur = "EUR") => `${Number(n).toLocaleString("fr-FR", Number.isInteger(Number(n)) ? {} : { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${SYM[cur] || "€"}`;
// totaux par monnaie d'une liste de pénalités : « -5 € et -1 $ », « 0 € » s'il n'y a rien à retirer
const totals = (l) => l.reduce((t, p) => ((t[curOf(p)] += Number(p.amount) || 0), t), { EUR: 0, USD: 0 });
const totTxt = (t) => Object.entries(t).filter(([, v]) => v).map(([c, v]) => `-${money(Math.round(v * 100) / 100, c)}`).join(" et ") || "0 €";
const totVal = (t) => t.EUR + t.USD; // pour trier (ordre de grandeur)
const penAmt = (p) => `-${money(p.amount, curOf(p))}`;

// Jour de paie d'un instant : jusqu'à 2 h du matin, c'est encore la veille (les quinzaines se coupent le 1er
// et le 16 à 2 h, comme le shift du soir). Le compteur du mois repart donc le 1er à 2 h.
const workDay = (t = Date.now()) => appSync.parisParts(t - 121 * 60e3).date;
const today = () => workDay();
const monthOf = (date) => date.slice(0, 7);
// Quinzaine : « 2026-10-A » (du 1er au 15) ou « 2026-10-B » (du 16 à la fin du mois), comme l'onglet Paies
const periodOf = (date) => `${date.slice(0, 7)}-${Number(date.slice(8, 10)) <= 15 ? "A" : "B"}`;
const monthEnd = (m) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0)).getUTCDate();
function periodStep(k, n) {
  let [m, h] = [k.slice(0, 7), k.slice(8)];
  for (let x = 0; x < Math.abs(n); x++)
    if (n > 0) [m, h] = h === "A" ? [m, "B"] : [addMonths(m, 1), "A"];
    else [m, h] = h === "B" ? [m, "A"] : [addMonths(m, -1), "B"];
  return `${m}-${h}`;
}
const inPeriod = (p, k) => periodOf(p.date) === k;
function periodLabel(k) {
  const m = k.slice(0, 7);
  const ml = monthLabel(m);
  return k.endsWith("A") ? `du 1er au 15 ${ml}` : `du 16 au ${monthEnd(m)} ${ml}`;
}
// jour où on verse la paie de cette quinzaine : le 16, ou le 1er du mois suivant
const payDayLabel = (k) => (k.endsWith("A") ? `16 ${monthLabel(k.slice(0, 7)).split(" ")[0]}` : `1er ${monthLabel(addMonths(k.slice(0, 7), 1)).split(" ")[0]}`);
const addMonths = (m, n) => {
  const d = new Date(`${m}-01T12:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 7);
};
const monthLabel = (m) => new Date(`${m}-01T12:00:00Z`).toLocaleDateString("fr-FR", { month: "long", year: "numeric", timeZone: "UTC" });
const dayShort = (date) => new Date(date + "T12:00:00Z").toLocaleDateString("fr-FR", { day: "numeric", month: "short", timeZone: "UTC" });
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

// Le message du salon, sur deux lignes (Kéoni, 11 nov.) :
//   « Pénalité N°3 ⛔ | 💬 Erreur de chatting »
//   « @Momo : **-5 € sur le salaire** | détail »
// Sans retenue : « Avertissement N°1 ⚠️ | … » puis « @Momo : **Avertissement seul** ». N° = fois ce mois-ci pour cette faute.
const headTxt = (n, amount) => (amount ? `Pénalité N°${n} ⛔` : `Avertissement N°${n} ⚠️`);
const penTxt = (amount, cur) => (amount ? `**-${money(amount, cur)} sur le salaire**` : "**Avertissement seul**");
// la faute avec son emoji (celui du barème, ✏️ pour une pénalité perso)
const faultTxt = (p) => {
  const e = p.e ?? faultOf(p.fault)?.e;
  return `${e ? `${e} ` : ""}${p.label}`;
};
const lineOf = (p) => `${headTxt(p.n, p.amount)} | ${faultTxt(p)}\n<@${p.uid}> : ${penTxt(p.amount, curOf(p))}${p.note ? ` | ${p.note}` : ""}`;
// le bouton 🗑️ (réservé aux admins au clic)
const rmBtn = (p) => new ButtonBuilder().setCustomId(`pn_rm~${p.id}`).setEmoji("🗑️").setStyle(ButtonStyle.Secondary);
const rmRow = (p) => row(rmBtn(p)); // anciens messages : le bouton sous le texte
// nouveau message (composants v2) : le texte, puis une ligne de boutons : 🗑️ et ⚠️ Nouvelle pénalité à sa droite
const V2 = MessageFlags.IsComponentsV2;
const newBtn = () => button("pn_add", "Nouvelle pénalité", "⚠️", ButtonStyle.Secondary);
const msgOf = (p) => ({
  flags: V2,
  components: [new TextDisplayBuilder().setContent(lineOf(p)), row(rmBtn(p), newBtn())],
});
// une fois annulée : le texte barré, sans bouton
const struck = (txt, by) => `${txt.split("\n").map((l) => (l ? `~~${l}~~` : l)).join("\n")}\n-# Annulée par <@${by}>`;
// ancien format (avant le 11 nov.), pour barrer les messages déjà envoyés
const oldLineOf = (p) => {
  const l = [`${p.k || 1}. <@${p.uid}>${p.where ? ` ${p.where}` : ""} **AVERTISSEMENT N°${p.n}** ⚠️ | ${faultTxt(p)}`];
  if (p.amount) l.push("", `Pénalité ⛔ : **-${money(p.amount, curOf(p))}** sur le salaire`);
  return l.join("\n");
};
// « (Aprem)🍑 » : le shift où il est prévu en ce moment (sinon son premier du jour, sinon son shift habituel) et ses modèles
const SLOT_L = { matin: "Matin", aprem: "Aprem", soir: "Soir", nuit: "Nuit" };
async function whereOf(uid, c, date) {
  if (!c) return "";
  const hit = await appSync.plannedSlotAt(uid, [], Date.now()).catch(() => null);
  const day = hit?.date || date;
  const mine = (await appSync.planOf(day).catch(() => [])).filter((s) => s.chatterId === c.id);
  const slot = hit?.slot || Object.keys(SLOT_L).find((k) => mine.some((s) => s.slot === k)) || appSync.habSlots(c.shift)[0];
  if (!slot) return "";
  const planned = mine.filter((s) => s.slot === slot).flatMap((s) => s.accts || []);
  const accts = planned.length ? planned : c.shift?.accts || [];
  const cat = await appSync.appCatalog().catch(() => null);
  const marks = [...new Set(accts.map((k) => String(k).split("|")[0]))].map((mid) => {
    const name = cat?.models?.[mid]?.name || "";
    const w = withEmoji(name);
    return w === name ? (name ? ` ${name}` : "") : w.slice(name.split(/\s/)[0].length).trim().split(/\s/)[0];
  });
  return `(${SLOT_L[slot]})${marks.join("")}`;
}

// ---------- Vues ----------
const VIEWS = {
  // Nouvelle pénalité : le chatteur, la faute ; le numéro et le montant suivent le barème
  async add(st) {
    const m = monthOf(today());
    const list = st.uid ? (await appSync.penaltiesIn(m)).filter((p) => p.uid === st.uid) : [];
    const f = faultOf(st.fault);
    const n = f ? list.filter((p) => p.fault === f.k).length + 1 : 0;
    const amount = f ? amountFor(f, n) : 0;
    st.next = f ? { n, amount } : null;
    const tot = totals(list);
    return {
      content: [
        st.note,
        `⚠️ **Pénalités** · ${monthLabel(m)}`,
        "Choisis le chatteur et la faute : le numéro d'avertissement et la pénalité suivent le barème (le compteur repart à 1 chaque mois). Le message part dans le salon pénalités.",
        st.uid ? `Chatteur : <@${st.uid}> · ce mois-ci : ${list.length ? `${list.length} avertissement${plS(list.length)}${totVal(tot) ? `, ${totTxt(tot)}` : ""}` : "rien"}` : "",
        f ? `\n${headTxt(n, amount)} | ${f.e} ${f.l}\n${st.uid ? `<@${st.uid}>` : "Le chatteur"} : ${penTxt(amount)}` : "",
      ].filter(Boolean).join("\n"),
      components: [
        row(new UserSelectMenuBuilder().setCustomId("pn_u").setPlaceholder("Le chatteur").setMinValues(1).setMaxValues(1)),
        row(
          new StringSelectMenuBuilder()
            .setCustomId("pn_f")
            .setPlaceholder("La faute")
            .addOptions(FAULTS.map((x) => opt(x.l, x.k, `${x.cat} · ${ruleTxt(x)}`, x.e, x.k === st.fault)))
        ),
        row(
          button("pn_ok", "Envoyer", "⚠️", ButtonStyle.Danger, !(st.uid && f)),
          button("pn_why", "Avec un détail…", "✍️", ButtonStyle.Secondary, !(st.uid && f)),
          button("pn_sum", "Récap de la quinzaine", "📋", ButtonStyle.Secondary),
          button("pn_x", "Fermer", null, ButtonStyle.Secondary)
        ),
      ],
    };
  },
  // Récap d'une quinzaine de paie : par chatteur, ses avertissements et le total à retirer ; annuler une erreur de saisie
  async sum(st) {
    const k = (st.period ||= periodOf(today()));
    const list = (await periodList(k)).sort((a, b) => b.at - a.at);
    const rows = recapRows(list);
    const del = st.del && list.find((p) => p.id === st.del);
    const tot = totals(list);
    const sent = ctx.getData?.().penRecaps?.[k];
    return {
      content: [
        st.note,
        `📋 **Pénalités ${periodLabel(k)}**${totVal(tot) ? ` · ${totTxt(tot)} au total` : ""} · paie du ${payDayLabel(k)}`,
        rows.length
          ? rows.map((r) => `<@${r.uid}> · ${r.l.length} avertissement${plS(r.l.length)} · **${totTxt(r.tot)}**\n-# ${detail(r.l)}`).join("\n").slice(0, 1800)
          : "_Aucune pénalité sur cette quinzaine._",
        sent ? `-# Récap envoyé dans le salon pénalités le ${dayShort(workDay(sent.at + 121 * 60e3))}.` : "",
        del ? `\n🗑️ Annuler : <@${del.uid}> N°${del.n} ${del.label}${del.amount ? ` (${penAmt(del)})` : ""} du ${dayShort(del.date)} ?` : "",
      ].filter(Boolean).join("\n"),
      components: [
        ...(list.length
          ? [
              row(
                new StringSelectMenuBuilder()
                  .setCustomId("pn_ds")
                  .setPlaceholder("Annuler une pénalité (erreur de saisie)")
                  .addOptions(
                    list.slice(0, 25).map((p) =>
                      opt(`${dayShort(p.date)} · ${p.name} · N°${p.n} ${p.label}`, p.id, p.amount ? penAmt(p) : "Avertissement seul", p.e ?? faultOf(p.fault)?.e, p.id === st.del)
                    )
                  )
              ),
            ]
          : []),
        row(
          ...(del ? [button("pn_dok", "Oui, annuler", "🗑️", ButtonStyle.Danger)] : []),
          button("pn_pe_-1", "Quinzaine d'avant", "◀️", ButtonStyle.Secondary),
          button("pn_pe_1", "Quinzaine d'après", "▶️", ButtonStyle.Secondary, k >= periodOf(today())),
          ...(del ? [] : [button("pn_post", "Envoyer le récap", "📣", ButtonStyle.Secondary, !rows.length)]),
          button("pn_add", "Nouvelle pénalité", "⚠️", ButtonStyle.Primary),
          button("pn_x", "Fermer", null, ButtonStyle.Secondary)
        ),
      ],
    };
  },
};

// ---------- Récap d'une quinzaine ----------
async function periodList(k) {
  return (await appSync.penaltiesIn(k.slice(0, 7))).filter((p) => inPeriod(p, k));
}
// une ligne par chatteur : ses fautes et son total, les plus grosses pénalités d'abord
function recapRows(list) {
  const by = new Map();
  for (const p of list) by.set(p.uid, [...(by.get(p.uid) || []), p]);
  return [...by.entries()]
    .map(([uid, l]) => ({ uid, l, tot: totals(l) }))
    .map((r) => ({ ...r, total: totVal(r.tot) }))
    .sort((a, b) => b.total - a.total || b.l.length - a.l.length);
}
function detail(l) {
  const c = new Map();
  for (const p of l) c.set(p.fault, [...(c.get(p.fault) || []), p]);
  return [...c.entries()].map(([k, x]) => (k === PERSO.k ? x.map((p) => p.label).join(", ") : `${faultOf(k)?.l || x[0].label} ×${x.length}`)).join(", ");
}
// « 📋 Récap des pénalités du 1er au 15 octobre 2026 » : une ligne par @chatteur avec son total, puis le total
function recapText(k, list) {
  const rows = recapRows(list);
  const tot = totals(list);
  const lines = rows.map((r) => `<@${r.uid}> · **${totTxt(r.tot)}** · ${r.l.length} avertissement${plS(r.l.length)}`);
  let body = lines.join("\n");
  if (body.length > 1700) body = body.slice(0, body.lastIndexOf("\n", 1700)) + "\n…";
  return [
    `📋 **Récap des pénalités ${periodLabel(k)}**`,
    `-# À retirer de la paie du ${payDayLabel(k)}.`,
    "",
    rows.length ? body : "_Aucune pénalité sur cette quinzaine._ 🎉",
    ...(rows.length ? ["", `**Total : ${totTxt(tot)}**`] : []),
  ].join("\n");
}
// Envoie le récap d'une quinzaine dans le salon pénalités
async function postRecap(k, t = Date.now()) {
  const list = await periodList(k);
  const ch = await ctx.client.channels.fetch(PENALTY_CHANNEL_ID);
  // chaque chatteur cité est notifié, comme pour ses pénalités
  const msg = await ch.send({ content: recapText(k, list), allowedMentions: { users: [...new Set(list.map((p) => p.uid))].slice(0, 100) } });
  const data = ctx.getData();
  data.penRecaps ||= {};
  data.penRecaps[k] = { channelId: ch.id, id: msg.id, at: t };
  for (const x of Object.keys(data.penRecaps)) if (x < periodStep(k, -6)) delete data.penRecaps[x];
  ctx.saveData();
  return list.length;
}
// Le 1er et le 16 à 2 h (et au démarrage, si le bot était éteint à ce moment-là) : récap de la quinzaine qui vient de finir
async function autoRecap(t = Date.now()) {
  if (!appSync.enabled() || !PENALTY_CHANNEL_ID) return null;
  const d = workDay(t);
  const cur = periodOf(d);
  const prev = periodStep(cur, -1);
  const since = Number(d.slice(8, 10)) - (cur.endsWith("A") ? 1 : 16); // jours depuis la coupure
  // déjà envoyé après la fin de la quinzaine (un envoi à la main avant la fin ne compte pas : il en manquait peut-être)
  const sent = ctx.getData().penRecaps?.[prev];
  if ((sent && periodOf(workDay(sent.at)) > prev) || since > 2) return null;
  await postRecap(prev, t);
  return prev;
}

// ---------- La petite fiche ----------
const label = (l, d) => (d ? new LabelBuilder().setLabel(l).setDescription(d) : new LabelBuilder().setLabel(l));
const text = (id, placeholder, max = 200) => new TextInputBuilder().setCustomId(id).setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(max).setPlaceholder(placeholder);
function modal() {
  const faults = [
    ...FAULTS.map((x) => ({ label: x.l, value: x.k, emoji: x.e, description: `${x.cat} · ${ruleTxt(x)}`.slice(0, 100) })),
    { label: PERSO.l, value: PERSO.k, emoji: PERSO.e, description: "Hors barème : tu écris le montant et la raison" },
    { label: "Juste voir le récap de la quinzaine", value: "_sum", emoji: "📋", description: "Rien n'est envoyé ; annuler une erreur, envoyer le récap" },
  ];
  return new ModalBuilder().setCustomId("pn_new").setTitle(`⚠️ Pénalité · ${monthLabel(monthOf(today()))}`.slice(0, 45)).addLabelComponents(
    label("Chatteur").setUserSelectMenuComponent(new UserSelectMenuBuilder().setCustomId("who").setRequired(false).setMinValues(0).setMaxValues(1).setPlaceholder("🔎 Tape son nom")),
    label("La faute", "Le numéro d'avertissement et la pénalité suivent le barème du mois").setStringSelectMenuComponent(
      new StringSelectMenuBuilder().setCustomId("fault").setRequired(true).setMinValues(1).setMaxValues(1).addOptions(faults)
    ),
    label("Montant (seulement pour Pénalité perso)", "ex : 15. Vide pour les autres fautes : le barème calcule tout seul").setTextInputComponent(text("amount", "ex : 15", 6)),
    label("Raison ou détail", "Le chatteur le verra ; obligatoire pour une Pénalité perso").setTextInputComponent(text("note", "ex : retard de 2 h sans prévenir")),
    label("Monnaie", "Euros sauf si tu choisis les dollars").setStringSelectMenuComponent(
      new StringSelectMenuBuilder().setCustomId("cur").setRequired(false).setMinValues(0).setMaxValues(1).addOptions(
        { label: "Euros (€)", value: "EUR", emoji: "💶", default: true },
        { label: "Dollars ($)", value: "USD", emoji: "💵" }
      )
    )
  );
}
async function open(i) {
  if (!ctx.isAdmin(i)) return reply(i, { content: "⛔ Réservé aux admins." });
  if (!appSync.enabled()) return reply(i, { content: "⚠️ Lien avec l'app désactivé : ajoute SUPABASE_URL et SUPABASE_SERVICE_KEY dans Railway." });
  return i.showModal(modal());
}
const field = (i, fn, id) => {
  try {
    return i.fields[fn](id);
  } catch {
    return null;
  }
};
// La fiche envoyée : la pénalité part dans le salon (ou le récap s'affiche)
async function submit(i) {
  const u = field(i, "getSelectedUsers", "who")?.first?.();
  const k = (field(i, "getStringSelectValues", "fault") || [])[0];
  const note = String(field(i, "getTextInputValue", "note") || "").trim();
  const cur = (field(i, "getStringSelectValues", "cur") || [])[0] === "USD" ? "USD" : "EUR";
  await i.deferReply({ flags: EPHEMERAL });
  if (k === "_sum") {
    const st = { view: "sum" };
    states.set(i.user.id, st);
    return showView(i, await VIEWS.sum(st));
  }
  const f = faultOf(k);
  const raw = String(field(i, "getTextInputValue", "amount") || "").replace(",", ".").replace(/[€\s]/g, "");
  const amount = Math.round(Number(raw) * 100) / 100;
  const errors = [
    !u && "choisis le chatteur.",
    u?.bot && "choisis un chatteur, pas un bot.",
    !f && "choisis la faute.",
    f === PERSO && !(raw && Number.isFinite(amount) && amount >= 0 && amount <= 1000) && "écris le montant (ex : 15, 0 pour un avertissement seul).",
    f === PERSO && !note && "écris la raison.",
  ].filter(Boolean);
  if (errors.length) return done(i, `⚠️ Rien n'est envoyé : ${errors.join(" ")}`, 30000);
  const st = { uid: u.id, fault: f.k, cur, ...(f === PERSO ? { custom: { amount, label: note } } : {}) };
  await send(i, st, f === PERSO ? "" : note);
  states.set(i.user.id, { view: "sum" });
  return showView(i, {
    content: st.note,
    components: [row(button("pn_add", "Nouvelle pénalité", "⚠️", ButtonStyle.Primary), button("pn_sum", "Récap de la quinzaine", "📋", ButtonStyle.Secondary), button("pn_x", "Fermer", null, ButtonStyle.Secondary))],
  });
}

// Enregistre la pénalité et l'annonce dans le salon pénalités
async function send(i, st, note) {
  const f = faultOf(st.fault);
  const date = today(); // jour de paie (avant 2 h : la veille)
  const m = monthOf(date);
  // recalculé au moment d'envoyer (un autre admin a pu en mettre une entre-temps)
  const all = await appSync.penaltiesIn(m);
  const n = all.filter((p) => p.uid === st.uid && p.fault === f.k).length + 1;
  const custom = f === PERSO ? st.custom : null;
  const c = await appSync.chatterOf(st.uid, [ctx.nameOf(st.uid)].filter(Boolean), false).catch(() => null);
  const p = {
    id: `${m}-${appSync.newId()}`, month: m, date, at: Date.now(), by: i.user.id,
    uid: st.uid, chatterId: c?.id || null, name: c?.name || ctx.nameOf(st.uid),
    fault: f.k, label: custom ? custom.label : f.l, e: f.e, n, amount: custom ? custom.amount : amountFor(f, n), currency: st.cur === "USD" ? "USD" : "EUR", note: note || "",
    k: all.filter((x) => x.date === date).length + 1, where: await whereOf(st.uid, c, date).catch(() => ""),
  };
  let where = "";
  try {
    const ch = await ctx.client.channels.fetch(PENALTY_CHANNEL_ID);
    const msg = await ch.send({ ...msgOf(p), allowedMentions: { users: [p.uid] } });
    p.msg = { channelId: ch.id, id: msg.id, v: 2 };
    where = ` dans <#${ch.id}>`;
  } catch (e) {
    console.error("Pénalité (salon) :", e.message);
    where = ` ⚠️ Message pas envoyé dans le salon pénalités : ${String(e.message).slice(0, 150)}`;
  }
  await appSync.addPenalty(p);
  Object.assign(st, { fault: null, note: `✅ Envoyé${where} :\n${lineOf(p)}` });
}

// Annule une pénalité : retirée de l'app (donc de la paie) ; son message du salon reste, barré, sans le bouton 🗑️
async function cancel(p, by) {
  await appSync.delPenalty(p.id);
  if (p.msg)
    await ctx.client.channels
      .fetch(p.msg.channelId)
      .then((ch) =>
        ch.messages.edit(
          p.msg.id,
          p.msg.v === 2
            ? { flags: V2, components: [new TextDisplayBuilder().setContent(struck(lineOf({ ...p, note: "" }), by)), row(newBtn())], allowedMentions: { parse: [] } }
            : { content: struck(oldLineOf(p), by), components: [row(newBtn())], allowedMentions: { parse: [] } }
        )
      )
      .catch((e) => console.warn("Pénalité annulée (message) :", e.message));
  return `🗑️ Annulée : <@${p.uid}> N°${p.n} ${faultTxt(p)}${p.amount ? ` (${penAmt(p)})` : ""}. Elle est retirée de sa paie dans l'app.`;
}
const byId = async (id) => (await appSync.penaltiesIn(id.slice(0, 7))).find((x) => x.id === id);
// Les pénalités envoyées avant le bouton 🗑️ le reçoivent, une fois (ce mois-ci et le mois d'avant)
async function addRmButtons() {
  const d = ctx.getData?.();
  if (!d || d.penRm || !appSync.enabled()) return 0;
  const m = monthOf(today());
  const before = new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)) - 2, 15)).toISOString().slice(0, 7);
  let n = 0;
  for (const p of [...(await appSync.penaltiesIn(before)), ...(await appSync.penaltiesIn(m))]) {
    if (!p.msg || p.msg.v === 2) continue;
    const ch = await ctx.client.channels.fetch(p.msg.channelId).catch(() => null);
    if (await ch?.messages.edit(p.msg.id, { components: [rmRow(p)] }).then(() => true, () => false)) n++;
  }
  d.penRm = 1;
  ctx.saveData?.();
  return n;
}
// ⚠️ Nouvelle pénalité ajoutée une fois aux pénalités déjà envoyées (ce mois-ci et le mois d'avant, pas les annulées),
// à droite de leur 🗑️
async function addNewButtons() {
  const d = ctx.getData?.();
  if (!d || d.penNew || !appSync.enabled()) return 0;
  const m = monthOf(today());
  const before = new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)) - 2, 15)).toISOString().slice(0, 7);
  let n = 0;
  for (const p of [...(await appSync.penaltiesIn(before)), ...(await appSync.penaltiesIn(m))]) {
    if (!p.msg) continue;
    const ch = await ctx.client.channels.fetch(p.msg.channelId).catch(() => null);
    const patch = p.msg.v === 2 ? { ...msgOf(p), allowedMentions: { parse: [] } } : { components: [row(rmBtn(p), newBtn())] };
    if (await ch?.messages.edit(p.msg.id, patch).then(() => true, () => false)) n++;
  }
  d.penNew = 1;
  ctx.saveData?.();
  return n;
}
// 🗑️ sous une pénalité du salon : « Annuler … ? » puis Oui, annuler
async function rmAsk(i, pid) {
  await i.deferReply({ flags: EPHEMERAL });
  const p = await byId(pid);
  if (!p) return done(i, "Cette pénalité est déjà annulée.", 8000);
  return showView(i, {
    content: `🗑️ Annuler <@${p.uid}> **N°${p.n}** ${faultTxt(p)}${p.amount ? ` (${penAmt(p)})` : " (avertissement seul)"} du ${dayShort(p.date)} ?\n-# Elle est retirée de sa paie dans l'app, et son message reste barré dans le salon.`,
    components: [row(button(`pn_rmok~${p.id}`, "Oui, annuler", "🗑️", ButtonStyle.Danger), button("pn_rmno", "Non", null, ButtonStyle.Secondary))],
    allowedMentions: { parse: [] },
  });
}

// ---------- Interactions pn_… ----------
async function handle(i) {
  if (!ctx.isAdmin(i)) return reply(i, { content: "⛔ Réservé aux admins." });
  const id = i.customId;
  if (id.startsWith("pn_rm~")) return rmAsk(i, id.slice(6));
  if (id === "pn_rmno") return done(i, "D'accord, rien n'est annulé.", 4000);
  if (id.startsWith("pn_rmok~")) {
    await i.deferUpdate();
    const p = await byId(id.slice(8));
    return done(i, p ? await cancel(p, i.user.id) : "Cette pénalité est déjà annulée.", 15000);
  }
  if (id === "pn_new") return submit(i);
  // ⚠️ Nouvelle pénalité : la petite fiche
  if (id === "pn_add") return i.showModal(modal());
  if (id === "pn_sum" && !states.get(i.user.id)) states.set(i.user.id, { view: "sum" });
  const st = states.get(i.user.id);
  if (!st) return done(i, "Ce menu a expiré : reclique sur 🛠️ Admin › ⚠️ Pénalités dans le salon box.", 8000);
  st.note = "";
  if (id === "pn_x") {
    states.delete(i.user.id);
    return done(i, "✅ C'est noté.", 4000);
  }
  if (id === "pn_why")
    return i.showModal(
      new ModalBuilder().setCustomId("pn_m").setTitle("Pénalité").addComponents(
        row(new TextInputBuilder().setCustomId("note").setLabel("Détail (le chatteur le verra)").setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(200))
      )
    );
  await i.deferUpdate();
  if (id === "pn_u") {
    const u = i.users?.get(i.values[0]);
    if (u?.bot) st.note = "❌ Choisis un chatteur, pas un bot.";
    else st.uid = i.values[0];
  } else if (id === "pn_f") st.fault = i.values[0];
  else if (id === "pn_ok" || id === "pn_m") {
    if (!st.uid || !faultOf(st.fault)) st.note = "Choisis le chatteur et la faute.";
    else await send(i, st, id === "pn_m" ? (i.fields.getTextInputValue("note") || "").trim() : "");
  } else if (id === "pn_sum") Object.assign(st, { view: "sum", period: null, del: null });
  else if (id.startsWith("pn_pe_")) Object.assign(st, { period: periodStep(st.period || periodOf(today()), Number(id.slice(6)) || 0), del: null });
  else if (id === "pn_post") {
    const n = await postRecap(st.period).catch((e) => ({ error: e.message }));
    st.note = n?.error ? `⚠️ Récap pas envoyé : ${String(n.error).slice(0, 150)}` : `📣 Récap ${periodLabel(st.period)} envoyé dans <#${PENALTY_CHANNEL_ID}>.`;
  } else if (id === "pn_ds") st.del = i.values[0];
  else if (id === "pn_dok") {
    const p = (await periodList(st.period)).find((x) => x.id === st.del);
    if (p) st.note = await cancel(p, i.user.id);
    st.del = null;
  }
  return showView(i, await VIEWS[st.view](st));
}

module.exports = { ctx, open, handle, modal, addRmButtons, addNewButtons, lineOf, msgOf, FAULTS, PERSO, amountFor, ruleTxt, money, totals, totTxt, PENALTY_CHANNEL_ID, states, autoRecap, postRecap, recapText, periodOf, periodStep, periodLabel, payDayLabel, workDay };
