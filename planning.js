// ================== PLANNING DE L'APP -> DISCORD ==================
// Mise en forme d'une journée du planning de l'app : un seul message, l'en-tête en texte puis un bloc
// de couleur par shift, une ligne par modèle avec ses chatteurs et leurs box (comme Planning › Jour dans l'app).
const SLOTS = [
  { k: "matin", shift: "MATIN", l: "Matin", h: "08h → 14h", emoji: "🌞", color: 0xe0ae4e },
  { k: "aprem", shift: "APREM", l: "Aprem", h: "14h → 20h", emoji: "☀️", color: 0xe8875c },
  { k: "soir", shift: "SOIR", l: "Soir", h: "20h → 02h", emoji: "🌆", color: 0xa98be8 },
  { k: "nuit", shift: "NUIT", l: "Nuit", h: "02h → 08h", emoji: "🌙", color: 0x79a3e3 },
];

// Box : All Inbox, 1 à 15, et « vip » (il gère les clients VIP de la modèle, avec ou sans box ; plusieurs peuvent l'avoir)
const BOX_ORDER = ["all", ...Array.from({ length: 15 }, (_, k) => String(k + 1)), "vip"];
const VIP = "VIP 👑";
const isNum = (b) => /^\d+$/.test(b);
const boxList = (v) =>
  [...new Set((Array.isArray(v) ? v : v ? [v] : []).map(String).filter((x) => BOX_ORDER.includes(x)))]
    .sort((a, b) => BOX_ORDER.indexOf(a) - BOX_ORDER.indexOf(b));
// All Inbox remplace les box numérotées (VIP reste)
const soloAll = (l) => (l.includes("all") ? l.filter((b) => !isNum(b)) : l);
// Box en court : « B1·2 », « All », « B1 VIP »
const boxesS = (l) => [l.includes("all") ? "All" : l.some(isNum) ? "B" + l.filter(isNum).join("·") : "", l.includes("vip") ? "VIP" : ""].filter(Boolean).join(" ");
// Box en toutes lettres (menus, boutons, réponses) : « Box 2 & 3 », « All Inbox », « VIP 👑 », « Box 1 & VIP 👑 »
const boxesT = (l) => [l.includes("all") ? "All Inbox" : l.some(isNum) ? `Box ${l.filter(isNum).join(" & ")}` : "", l.includes("vip") ? VIP : ""].filter(Boolean).join(" & ");
const boxIdx = (l) => (l.length ? BOX_ORDER.indexOf(l[0]) : 99);

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
// Repère de chaque modèle, juste après son prénom (modifiable avec MODEL_EMOJIS="anna=🍑,axelle=🍒,zoe=💎")
const key1 = (s) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
const MODEL_EMOJIS = Object.fromEntries(
  (process.env.MODEL_EMOJIS || "anna=🍑,axelle=🍒,zoe=💎")
    .split(",").map((x) => x.split("=").map((y) => y.trim()))
    .filter(([k, e]) => k && e).map(([k, e]) => [key1(k), e])
);
// « Zoé (Uncove) » -> « Zoé 💎 (Uncove) » (rien à faire si l'emoji y est déjà)
function withEmoji(name) {
  const s = String(name || "");
  const m = s.match(/^(\S+)(.*)$/s);
  const e = m && MODEL_EMOJIS[key1(m[1])];
  return !e || s.includes(e) ? s : `${m[1]} ${e}${m[2]}`;
}
// « jeudi 23 octobre »
const dayLabel = (date) =>
  new Date(date + "T12:00:00Z").toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
const plS = (n) => (n > 1 ? "s" : "");

// Chatteurs d'un shift regroupés par modèle (comme Planning › Jour dans l'app)
function slotGroups(day, slot) {
  const byId = Object.fromEntries(day.chatters.map((c) => [c.id, c]));
  const off = new Set(day.offs);
  const groups = new Map(); // modèle -> chatteur -> { plats, boxes }
  for (const s of day.plan.filter((p) => p.slot === slot && byId[p.chatterId])) {
    const accts = (s.accts || []).length ? s.accts : ["|"];
    for (const a of accts) {
      const [mid, pid] = a.split("|");
      const g = groups.get(mid) || new Map();
      groups.set(mid, g);
      const e = g.get(s.chatterId) || { plats: new Set(), boxes: [] };
      g.set(s.chatterId, e);
      if (pid) e.plats.add(day.platName(pid));
      e.boxes = boxList([...e.boxes, ...boxList(s.boxes?.[mid])]);
    }
  }
  const mName = (mid) => (mid ? day.models[mid]?.name || mid : "Sans modèle");
  const out = [...groups.keys()]
    .sort((a, b) => (!a) - (!b) || mName(a).localeCompare(mName(b), "fr"))
    .map((mid) => {
      const g = groups.get(mid);
      const plats = [...new Set([...g.values()].flatMap((e) => [...e.plats]))];
      const samePlat = [...g.values()].every((e) => e.plats.size === plats.length);
      // plateformes mélangées : celle de la plupart en tête, les autres sur la ligne de leur chatteur
      const main = samePlat ? null : mainPlat([...g.values()].map((e) => [...e.plats]));
      const people = [...g.keys()]
        .sort((a, b) => boxIdx(g.get(a).boxes) - boxIdx(g.get(b).boxes) || byId[a].name.localeCompare(byId[b].name, "fr"))
        .map((id) => ({
          id, c: byId[id], boxes: g.get(id).boxes, plats: [...g.get(id).plats],
          off: off.has(id), cut: day.marks?.[`${slot}_${id}`]?.status === "coupure",
        }));
      return { mid, name: withEmoji(mName(mid)), plats, samePlat, main, people };
    });
  const count = new Set(day.plan.filter((p) => p.slot === slot && byId[p.chatterId] && !off.has(p.chatterId)).map((p) => p.chatterId)).size;
  return { groups: out, count };
}
// La plateforme la plus courante (seule) parmi les chatteurs d'une modèle
function mainPlat(lists) {
  const n = new Map();
  for (const l of lists) if (l.length === 1) n.set(l[0], (n.get(l[0]) || 0) + 1);
  return [...n.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "fr"))[0]?.[0] || null;
}
// Ses plateformes, s'il n'est pas (seulement) sur celle écrite en tête de la modèle
const platsOf = (g, p) => (g.samePlat || !p.plats.length || (p.plats.length === 1 && p.plats[0] === g.main) ? [] : p.plats);
const platNote = (g, p) => (platsOf(g, p).length ? ` (${platsOf(g, p).join(" + ")})` : "");
// Sur le tableau du salon : un rond de la couleur de la plateforme (comme dans l'app), « 🟣 Twizz »
const PLAT_DOT = [[/telegram|^tg$/i, "🔵"], [/twizz/i, "🟣"], [/uncove/i, "🔴"], [/only ?fans|^of$/i, "🟠"]];
const platDot = (name) => PLAT_DOT.find(([re]) => re.test(name))?.[1] || "▫️";
function platTag(g, p) {
  const l = platsOf(g, p);
  if (!l.length) return "";
  const more = g.main && l.includes(g.main);
  return ` ${more ? "+ " : ""}${l.filter((x) => !more || x !== g.main).map((x) => `${platDot(x)} ${x}`).join(" + ")}`;
}
// Le tableau du salon box : une partie par plateforme dans chaque modèle (« ANNA 🍑 · 🔵 Telegram (Wysper) »,
// puis « ANNA 🍑 · 🟣 Twizz »), chacun dans celle de ses plateformes ; la plus remplie d'abord
const CRM = [[/telegram|^tg$/i, "Wysper"]];
const platTitle = (l) => l.map((x) => `${platDot(x)} ${x}${l.length === 1 && CRM.find(([re]) => re.test(x)) ? ` (${CRM.find(([re]) => re.test(x))[1]})` : ""}`).join(" + ");
function platParts(g) {
  const by = new Map();
  for (const p of g.people) {
    const k = [...p.plats].sort((a, b) => a.localeCompare(b, "fr")).join(" + ");
    by.set(k, [...(by.get(k) || []), p]);
  }
  return [...by.entries()]
    .map(([key, people]) => ({ key, plats: key ? key.split(" + ") : [], people }))
    .sort((a, b) => b.people.length - a.people.length || (a.key === g.main ? -1 : b.key === g.main ? 1 : 0) || a.key.localeCompare(b.key, "fr"));
}
// « **ANNA 🍑** · 🔵 Telegram (Wysper) »
const partHead = (g, part) => `**${g.name.toLocaleUpperCase("fr")}**${part.plats.length ? ` · ${platTitle(part.plats)}` : ""}`;
const whoOf = (c) => (c.discordId ? `<@${c.discordId}>` : `**${c.name}**`);
const tagOf = (p) => (p.off ? " 🏖️" : p.cut ? " ⚡" : "");

// Lignes d'un shift, une par modèle : « **Anna 🍑** Telegram · @Cruz **B1·2** · @Tina **B3** »
// (box en gras : plus lisibles que du code, qui s'affiche en petit sur Discord)
function slotLines(day, slot) {
  const { groups, count } = slotGroups(day, slot);
  const lines = groups.map((g) => {
    const people = g.people.map((p) =>
      [whoOf(p.c), p.boxes.length ? `**${boxesS(p.boxes)}**` : "", platNote(g, p).trim()].filter(Boolean).join(" ") + tagOf(p)
    );
    const pl = g.samePlat ? g.plats.join(" + ") : g.main || "";
    return `**${g.name}**${pl ? ` ${pl}` : ""} · ${people.join(" · ")}`;
  });
  return { lines, count };
}

// Box en gros : les emojis de box du bot (pastilles orange, chargées au démarrage par index.js),
// sinon des chiffres emoji ; séparées par « & » : 1️⃣ & 2️⃣, 🔟, 📥 All
const BOX_EMOJIS = {}; // "1".."15", "all" -> « <:klbox1_3:id> »
const setBoxEmojis = (map) => Object.assign(BOX_EMOJIS, map);
const keycap = (b) => (b === "10" ? "🔟" : [...String(b)].map((ch) => `${ch}\uFE0F\u20E3`).join(""));
function boxesE(l) {
  const out = l.includes("all") ? [BOX_EMOJIS.all || "📥 **All**"] : l.filter(isNum).map((b) => BOX_EMOJIS[b] || keycap(b));
  if (l.includes("vip")) out.push(VIP);
  return out.join(" & ");
}
// « Box : 2️⃣ & 3️⃣ »
const boxLabel = (l) => (l.length ? `Box : ${boxesE(l)}` : "");
// Box d'un chatteur à côté de son nom : « Box : 2️⃣ & 3️⃣ », ou modèle par modèle s'il en a plusieurs : « Box : 🍑 1️⃣ · 🍒 4️⃣ »
function boxTag(boxes, mName) {
  const l = Object.entries(boxes || {}).map(([mid, v]) => [mid, boxList(v)]).filter(([, v]) => v.length);
  if (l.length < 2) return l.length ? boxLabel(l[0][1]) : "";
  return `Box : ${l.map(([mid, v]) => `${modelMark(mName(mid))} ${boxesE(v)}`).join(" · ")}`;
}
// En-tête d'un modèle : « **ANNA 🍑** · Telegram »
const modelHead = (g) => {
  const pl = g.samePlat ? g.plats.join(" + ") : g.main || "";
  return `**${g.name.toLocaleUpperCase("fr")}**${pl ? ` · ${pl}` : ""}`;
};
// Message de début de shift et planning : un chatteur par ligne, « @Atuf · Box : 2️⃣ & 3️⃣ », regroupés par modèle
function rosterLines(day, slot) {
  const { groups, count } = slotGroups(day, slot);
  const lines = [];
  for (const g of groups) {
    lines.push(modelHead(g));
    for (const p of g.people)
      lines.push(`${whoOf(p.c)}${platNote(g, p)}${p.boxes.length ? ` · ${boxLabel(p.boxes)}` : ""}${tagOf(p)}`);
  }
  return { lines, count };
}
// Repère d'un modèle (🍑) ou son nom s'il n'en a pas
const modelMark = (name) => {
  const w = withEmoji(name);
  return w === name ? `**${name}**` : w.slice(String(name).split(/\s/)[0].length).trim().split(/\s/)[0];
};

// Un message : l'en-tête en texte, puis un bloc de couleur par shift rempli (les shifts vides tiennent en une ligne).
// Dans chaque bloc, par modèle « **ANNA 🍑** · Telegram · 4 box », puis un chatteur par ligne « **Jean** · Box : 1️⃣ & 2️⃣ »
// (prénoms en gras plutôt que des mentions : plus lisible). live[créneau] (shift commencé) : { st(id) -> emoji du
// pointage, sub : « ✅ 4 présents · ⭕ 7 à pointer », done, due, now : en cours }. Objets simples, acceptés par channel.send.
function planningEmbeds(day, live = {}) {
  const byId = Object.fromEntries(day.chatters.map((c) => [c.id, c]));
  const plan = day.plan.filter((p) => byId[p.chatterId]);
  const offs = day.offs.filter((id) => byId[id]);
  const people = new Set(plan.map((p) => p.chatterId).filter((id) => !offs.includes(id)));
  const filled = SLOTS.filter((sl) => plan.some((p) => p.slot === sl.k));
  const empty = SLOTS.filter((sl) => !filled.includes(sl));
  const head = [
    `📅 **Planning · ${dayLabel(day.date)}**` +
      (plan.length ? ` · **${people.size}** chatteur${plS(people.size)}` : "\n_Rien de prévu ce jour-là dans l'app._"),
  ];
  if (plan.length && empty.length) head.push(`-# ${empty.map((sl) => `${sl.emoji} ${sl.l}`).join(" · ")} : personne`);
  if (offs.length) head.push(`🏖️ Day off : ${offs.map((id) => byId[id].name).join(", ")}`);
  const content = head.join("\n");
  if (!plan.length) return { content, embeds: [], count: 0 };
  const embeds = filled.map((sl) => {
    const L = live[sl.k];
    const { groups, count } = slotGroups(day, sl.k);
    const blocks = groups.map((g) => {
      const n = Number(day.nbox?.[`${sl.k}|${g.mid}`]) || 0;
      return [
        `${modelHead(g)}${n ? ` · ${n} box` : ""}`,
        ...g.people.map((p) => {
          const e = L?.st?.(p.id) || "";
          // shift commencé : la coupure se voit déjà au pointage (⚡ devant le prénom)
          return `${e ? `${e} ` : ""}**${p.c.name}**${platNote(g, p)}${p.boxes.length ? ` · ${boxLabel(p.boxes)}` : ""}${L ? (p.off ? " 🏖️" : "") : tagOf(p)}`;
        }),
      ].join("\n");
    });
    let description = [L?.sub, ...blocks].filter(Boolean).join("\n\n");
    if (description.length > 4000) description = description.slice(0, 3990) + "\n…";
    const nTxt = L?.due ? `${L.done}/${L.due} pointés` : `${count} chatteur${plS(count)}`;
    return { title: `${sl.emoji} ${sl.l.toLocaleUpperCase("fr")} · ${sl.h} · ${nTxt}${L?.now ? " · 🔴 en cours" : ""}`, description, color: sl.color };
  });
  return { content, embeds, count: people.size };
}

// Regroupe les embeds en messages de 6000 caractères max (limite Discord)
const embedSize = (e) => (e.title || "").length + (e.description || "").length + (e.footer?.text || "").length;
function chunkEmbeds(embeds) {
  const out = [];
  let cur = [], size = 0;
  for (const e of embeds) {
    if (cur.length && (size + embedSize(e) > 5800 || cur.length === 10)) { out.push(cur); cur = []; size = 0; }
    cur.push(e);
    size += embedSize(e);
  }
  if (cur.length) out.push(cur);
  return out;
}

module.exports = {
  SLOTS, planningEmbeds, slotLines, rosterLines, slotGroups, chunkEmbeds, dayLabel, boxList, boxesS, boxesT, boxesE, boxLabel, isNum, soloAll, boxIdx, VIP, boxTag, modelHead, modelMark, platTag, platNote, platParts, platTitle, partHead,
  setBoxEmojis, BOX_ORDER, cap, withEmoji,
};
