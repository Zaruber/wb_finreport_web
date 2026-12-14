// Финотчёт ВБ: разрез по артикулам. Статический порт finreport.py — всё считается в браузере.
// Данные живут в памяти вкладки; настройки налогов и фильтра — в localStorage.
"use strict";

const ART = {};    // nm_id -> метрики из детализации
const OTHER = {};  // nm_id -> тип удержания -> сумма
const COST = {};   // nm_id -> себестоимость за штуку
const ADV = {};    // nm_id -> затраты на РК
const STORAGE = {}; // nm_id -> сумма из отчёта платного хранения; если непусто — заменяет хранение из финотчёта
const SIM = {};     // nm_id -> {price, commPct, logistics, storage, adv, cost} — симулятор «что если», только в памяти
let TAX = { mode: "", choice: "", custom: "",  // choice: 6/15/25/other/none
            ins: false, insFix: "57390", ins1: true, emp: false, nds: "", min1: false };  // «Больше настроек»
let PERIOD = { days: "", ndsIn: "" };  // относится к одному отчёту: не запоминаем, новая детализация сбрасывает
let REP_DAYS = 0;  // дней в отчёте по датам строк
let SECTION = "wb";  // активный раздел: wb | oz (ozon.js) | ym (ym.js); налоги общие, период — свой у раздела
let SKIP = false;  // прятать «Оказание услуг WB Продвижение» — фильтр на показе, данные не трогает
let showOther = false, showTax = false;

const INCOME_MODES = ["УСН «Доходы»", "НПД"];  // база — вся выручка; иначе — прибыль до налога
const INS_LIMIT = 300000, INS_MAX1 = 321818;  // взносы ИП 2026: порог для 1 % и его годовой потолок
const TAX_DEFAULTS = { "УСН «Доходы»": "6", "УСН «Доходы минус расходы»": "15", "НПД": "other", "ОСН": "25" };

// префикс нормализованного заголовка -> ключ метрики
const HEADERS = {
  "код номенклатуры": "nm",
  "артикул поставщика": "supplier_art",
  "тип документа": "doc",
  "обоснование для оплаты": "oplata",
  "кол-во": "qty",
  "вайлдберриз реализовал товар": "sold",
  "дата продажи": "date",
  "цена розничная с учетом": "retail",  // «Цена розничная с учетом согласованной скидки» — база выручки
  "к перечислению продавцу": "pay",
  "услуги по доставке товара покупателю": "logistics",
  "возмещение издержек по эквайрингу": "acquiring",
  "эквайринг/комиссии за организацию платежей": "acquiring",
  "компенсация платёжных услуг": "acquiring",  // формат 2026: «…/Комиссия за интеграцию платёжных сервисов»
  "общая сумма штрафов": "fines",
  "хранение": "storage",
  "операции при приёмке": "acceptance",
  "операции на приемке": "acceptance",
  "платная приемка": "acceptance",
  "услуга по обработке товара": "acceptance",  // формат конца 2026: так теперь называется платная приёмка
  "удержания": "deduction",
  "корректировка вознаграждения": "vv_corr",
  // «Возмещение издержек по перевозке/перемещению…» не читаем: по справке ВБ на доход продавца не влияет
  "разовое изменение срока перечисления": "early",  // комиссия за «Вывести сейчас»
  "стоимость участия в программе лояльности": "loy_cost",
  "сумма, удержанная за начисленные баллы": "loy_points",
  "сумма удержанная за начисленные баллы": "loy_points",
  "сумма баллов, удержанных": "loy_points",
  // «Компенсация скидки по программе лояльности» не читаем: справка ВБ велит её прибавлять,
  // но в «Итого к оплате» кабинета и в выплату она не входит (сверено на 14 отчётах, декабрь 2026)
  "виды логистики": "vid",  // «Виды логистики, штрафов и корректировок ВВ» — расшифровка удержаний
  "виды доставок": "vid",  // формат конца 2026: «Виды доставок, штрафов и корректировок ВВ»
};

// «1234.56», «1234,56», «1 234,56», «1,234.56», «1.234,56», «12.50 ₽» → число; не число → NaN
function parseNum(v) {
  if (typeof v === "number") return v;
  if (v instanceof Date) return NaN;
  let s = String(v ?? "").replace(/[\s'’]/g, "").replace(/[−–]/g, "-").replace(/(₽|руб\.?|р\.?)$/i, "");
  const dot = s.lastIndexOf("."), comma = s.lastIndexOf(",");
  if (dot >= 0 && comma >= 0) {  // есть оба знака: дробный — последний, другой делит разряды
    s = s.split(dot > comma ? "," : ".").join("").replace(",", ".");
  } else {
    const sep = dot >= 0 ? "." : ",";
    s = s.split(sep).length > 2 ? s.split(sep).join("") : s.replace(",", ".");  // повторяется — это разряды
  }
  return /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?%?$/i.test(s) ? parseFloat(s) : NaN;
}

function num(v) {
  return parseNum(v) || 0;
}

// артикул из файла пользователя: «1805264449», «1 805 264 449», «1805264449.0» → «1805264449»; не артикул → ""
function nmKey(v) {
  const s = String(v ?? "").replace(/\s/g, "").replace(/[.,]0+$/, "");
  return /^\d+$/.test(s) ? s : "";
}

// Строки файла пользователя → [артикул, сумма]. Нераспознанные суммы не теряем молча, а собираем в bad.
function readAmounts(rows, iNm, iSum, first = 0) {
  const items = [], bad = [];
  rows.forEach((r, i) => {
    if (i < first || !r) return;
    const nm = nmKey(r[iNm]), raw = r[iSum];
    if (!nm || raw == null || String(raw).trim() === "") return;  // шапка, итоги, пустые строки
    const v = parseNum(raw);
    if (isNaN(v)) bad.push({ row: i + 1, date: raw instanceof Date });
    else items.push([nm, v]);
  });
  return { items, bad };
}

function showLoaded(id, count, bad) {
  const el = $(id);
  el.textContent = `Загружено: ${count} артикулов`;
  if (!bad.length) return;
  const w = document.createElement("div");
  w.className = "warn-text";
  const list = bad.slice(0, 10).map(b => b.row).join(", ") + (bad.length > 10 ? "…" : "");
  w.textContent = `Не прочитана сумма в строках: ${list}. ` + (bad.some(b => b.date)
    ? "Excel превратил число с точкой в дату. Вставьте данные в файл-шаблон: там столбцы текстовые."
    : "Там не число.");
  el.append(w);
}

function isPromo(label) {
  return label.toLowerCase().includes("wb продвижение");
}

function taxRate() {
  const c = TAX.choice;
  if (!c || c === "none") return null;
  if (c === "other") return num(TAX.custom) || null;
  return parseFloat(c);
}

const taxIns = () => TAX.ins && TAX.mode !== "НПД";  // самозанятый ИП взносы не платит и НДС не начисляет
const taxNds = () => TAX.mode === "НПД" ? 0 : num(TAX.nds);
const repDays = () => SECTION === "oz" ? OZ_DAYS : SECTION === "ym" ? YM_DAYS : REP_DAYS;
const periodDays = () => num(PERIOD.days) > 0 ? num(PERIOD.days) : repDays() || 7;

// «2026-11-09», «09.11.2026», число Excel → номер дня; не дата → NaN
function dayNo(v) {
  if (typeof v === "number") return v > 40000 && v < 60000 ? Math.floor(v) - 25569 : NaN;
  const s = String(v ?? "").trim();
  let m = s.match(/^(\d{4})-(\d\d)-(\d\d)/);
  if (m) return Date.UTC(m[1], m[2] - 1, m[3]) / 864e5;
  m = s.match(/^(\d\d)\.(\d\d)\.(\d{4})/);
  return m ? Date.UTC(m[3], m[2] - 1, m[1]) / 864e5 : NaN;
}

// Доли строк для распределения общей суммы: по положительным весам, запасным весам, иначе поровну
function shares(w, spare) {
  const sum = w.reduce((t, v) => t + Math.max(v, 0), 0);
  if (sum > 0) return w.map(v => Math.max(v, 0) / sum);
  return spare ? shares(spare) : w.map(() => 1 / w.length);
}

// Налог, взносы и НДС считаются от общего итога отчёта. Год взносов делим на дни отчёта.
// Упрощение: доход этого отчёта считаем типичным для года, вычет взносов — в том же отчёте.
function taxTotals(sold, pre, rate) {
  const income = INCOME_MODES.includes(TAX.mode), y = periodDays() / 365, v = taxNds();
  const ndsOut = Math.max(sold, 0) * v / (100 + v);  // НДС внутри цены: 5/105, 22/122
  const nds = Math.max(ndsOut - (v >= 10 ? num(PERIOD.ndsIn) : 0), 0);  // при 5 и 7 % вычета нет
  const inc = sold - ndsOut, gain = pre - nds;
  let ins = 0;
  if (taxIns()) {
    ins = num(TAX.insFix) * y;
    if (TAX.ins1) ins += Math.min(Math.max((income ? inc : gain) - INS_LIMIT * y, 0) / 100, INS_MAX1 * y);
  }
  const base = rate === null ? 0 : Math.max(income ? inc : gain - ins, 0);
  let tax = base * (rate || 0) / 100;
  const cut = income ? Math.min(ins, tax * (TAX.emp ? 0.5 : 1)) : 0;  // у «Доходов» взносы уменьшают сам налог
  tax -= cut;
  if (rate !== null && TAX.min1 && TAX.mode === "УСН «Доходы минус расходы»") tax = Math.max(tax, Math.max(inc, 0) / 100);
  return { nds, ins, base, tax, cut };
}

function blankArt() {
  return { supplier_art: "", qty_sold: 0, qty_ret: 0, sold: 0, revenue: 0, pay: 0, acquiring: 0,
           comp: 0, logistics: 0, fines: 0, storage: 0, acceptance: 0, other: 0 };
}

function artEntry(nm) {
  if (!ART[nm]) {
    ART[nm] = blankArt();
    OTHER[nm] = {};
  }
  return ART[nm];
}

// Товар есть только в файле рекламы или хранения: расход настоящий, в итог он должен попасть
function artOrBlank(nm) {
  return ART[nm] || { ...blankArt(), supplier_art: "нет в отчёте" };
}

// Обоснования для оплаты, входящие в выручку
const SALE_OPLATA = new Set(["продажа", "авансовая оплата за товар без движения", "компенсация подмененного товара", "корректная продажа", "частичная компенсация брака"]);
const RET_OPLATA  = new Set(["возврат", "авансовая оплата за товар без движения", "компенсация подмененного товара", "корректный возврат", "частичная компенсация брака"]);

function parseReport(rows) {
  const head = rows[0] || [];
  const col = {};
  head.forEach((h, i) => {
    // сравнение без пробелов и ё: «Эквайринг / Комиссии…» = «Эквайринг/Комиссии…», «приёмке» = «приемке»
    const norm = s => s.toLowerCase().replace(/\s+/g, "").replace(/ё/g, "е");
    const hn = norm(String(h ?? ""));
    for (const [prefix, key] of Object.entries(HEADERS))
      if (hn.startsWith(norm(prefix)) && !(key in col)) { col[key] = i; break; }
  });
  if (!("nm" in col) || !("pay" in col))
    throw new Error("не похоже на детализацию ВБ: нет столбцов «Код номенклатуры»/«К перечислению»");
  for (const k of Object.keys(ART)) delete ART[k];
  for (const k of Object.keys(OTHER)) delete OTHER[k];
  let dMin = Infinity, dMax = -Infinity;
  for (const r of rows.slice(1)) {
    const g = k => (k in col && col[k] < r.length) ? r[col[k]] : null;
    let nm = String(g("nm") ?? "").trim();
    if (nm === "" || nm === "0" || nm === "None") nm = "— без артикула";
    const a = artEntry(nm);
    if (g("supplier_art")) a.supplier_art = String(g("supplier_art"));
    const oplata = String(g("oplata") ?? "").trim().toLowerCase();
    // штрафы и коррекции приходят со старыми датами — период по ним не считаем
    if (["продажа", "возврат", "доставка", "логистика", "хранение"].includes(oplata)) {
      const d = dayNo(g("date"));
      if (d) { dMin = Math.min(dMin, d); dMax = Math.max(dMax, d); }
    }
    const docType = String(g("doc") ?? "").trim().toLowerCase();
    const sign = docType === "возврат" ? -1 : 1;
    // Компенсации: «Компенсация ущерба» и «Добровольная компенсация при возврате» (тип документа или обоснование)
    const isComp = ["компенсация ущерба", "добровольная компенсация при возврате"].some(c => docType === c || oplata === c);
    if (oplata === "продажа") a.qty_sold += num(g("qty"));
    else if (oplata === "возврат") a.qty_ret += num(g("qty"));
    a.sold += sign * num(g("sold"));
    a.pay += sign * num(g("pay"));
    // Выручка: «Цена розничная с учетом согласованной скидки», только пары Тип документа × Обоснование как в GSheets
    if (docType === "продажа" && SALE_OPLATA.has(oplata)) a.revenue += num(g("retail"));
    else if (docType === "возврат" && RET_OPLATA.has(oplata)) a.revenue -= num(g("retail"));
    // платная доставка DBS/EDBS — тоже выплата вне выручки от товара, иначе комиссия уходит в минус
    if (isComp || oplata === "услуга платной доставки") a.comp += sign * num(g("pay"));  // ponytail: компенсации = «К перечислению» этих строк; поменять на Пр, если сверка с GSheets разойдётся
    a.logistics += num(g("logistics"));
    // эквайринг как в GSheets: только (Продажа, Продажа) минус (Возврат, Возврат)
    if (docType === "продажа" && oplata === "продажа") a.acquiring += num(g("acquiring"));
    else if (docType === "возврат" && oplata === "возврат") a.acquiring -= num(g("acquiring"));
    a.fines += num(g("fines"));
    a.storage += num(g("storage"));
    a.acceptance += num(g("acceptance"));
    // всё редкое — в одну корзину «прочие удержания»; знаки по инструкции ВБ (удержание «+», выплата «−»)
    // тип берём из «Виды логистики, штрафов и корректировок ВВ», иначе из обоснования
    const vid = String(g("vid") ?? "").trim();
    const oth = (label, val) => {
      if (val) {
        a.other += val;
        OTHER[nm][label] = (OTHER[nm][label] || 0) + val;
      }
    };
    oth(vid || String(g("oplata") ?? "").trim() || "Удержания", num(g("deduction")));
    oth(vid || "Корректировка ВВ", num(g("vv_corr")));
    oth("Вывести сейчас", num(g("early")));
    oth("Участие в программе лояльности", sign * num(g("loy_cost")));
    oth("Баллы программы лояльности", sign * num(g("loy_points")));
  }
  REP_DAYS = dMax >= dMin ? dMax - dMin + 1 : 0;
  PERIOD = { days: "", ndsIn: "" };
}

// xlsx или csv → список строк-списков (первый лист)
function readRows(file, cellDates = false) {
  return file.arrayBuffer().then(buf => {
    const wb = XLSX.read(buf, { type: "array", raw: true, codepage: 65001, cellDates });
    const ws = wb.Sheets[wb.SheetNames[0]];
    return XLSX.utils.sheet_to_json(ws, { header: 1, defval: null, raw: true });
  });
}

function compute(oFlag, tFlag) {
  // Собранная таблица: {cols, rows, foot, rate}. Значения сырые числа; маржа/итог могут быть null.
  const rate = taxRate();
  const typeTot = {};
  for (const d of Object.values(OTHER))
    for (const [t, v] of Object.entries(d))
      if (!(SKIP && isPromo(t))) typeTot[t] = (typeTot[t] || 0) + v;
  const types = oFlag ? Object.keys(typeTot).sort((a, b) => Math.abs(typeTot[b]) - Math.abs(typeTot[a])) : [];
  let cols = ["Артикул ВБ", "Артикул продавца", "Продаж, шт", "Возвратов, шт", "ВБ реализовал",
              "Выручка", "Ср. цена продажи", "Комиссия WB", "Комиссия WB, %", "К перечислению", "Эквайринг",
              "Логистика", "Логистика, %", "Хранение", "Хранение, %", "Приёмка", "Штрафы",
              "Прочие удержания", ...types.map(t => "↳ " + t), "Реклама", "ДРР, %",
              "Себестоимость", "Себестоимость, %"];
  if (rate !== null) cols = cols.concat(["Налог"], tFlag ? ["↳ Налоговая база", "↳ Ставка, %"] : []);
  if (taxIns()) cols.push("Взносы ИП");
  if (taxNds()) cols.push("НДС");
  cols = cols.concat(["Валовая прибыль", "Прибыль", "Прибыль на ед.", "Маржа, %", "ROI, %"]);

  // относительные метрики: в ИТОГО не суммируются, считаются от итоговых сумм
  const RATIO = new Set(["Ср. цена продажи", "Комиссия WB, %", "Логистика, %", "Хранение, %",
                         "ДРР, %", "Себестоимость, %", "Прибыль на ед.", "Маржа, %", "ROI, %"]);
  const rows = [], total = {};
  const nms = [...new Set([...Object.keys(ART), ...[ADV, STORAGE].flatMap(m => Object.keys(m).filter(k => m[k]))])];
  const calc = nms.map(nm => {
    const a = artOrBlank(nm);
    const s = SIM[nm] || {};  // симулятор: заданные поля подменяют факт
    const qtyNet = a.qty_sold - a.qty_ret;
    // новая цена (розничная, за шт) масштабирует оборот, выручку и эквайринг; ponytail: спрос в штуках не моделируем
    const f = s.price > 0 && a.revenue ? s.price * qtyNet / a.revenue : 1;
    const sold = a.sold * f, revenue = a.revenue * f, acq = a.acquiring * f;
    const baseComm = a.revenue - a.pay - a.acquiring + a.comp;
    const comm = s.commPct != null ? revenue * s.commPct / 100 : baseComm * f;
    const pay = revenue - comm - acq + a.comp;  // при f=1 без переопределений тождественно факту
    const logistics = s.logistics ?? a.logistics;
    const cogs = (s.cost ?? COST[nm] ?? 0) * qtyNet;
    const adv = s.adv ?? (ADV[nm] || 0);
    const storage = s.storage ?? (Object.keys(STORAGE).length ? (STORAGE[nm] || 0) : a.storage);
    let other = a.other;
    if (SKIP)
      for (const [t, v] of Object.entries(OTHER[nm] || {})) if (isPromo(t)) other -= v;
    // эквайринг не вычитаем: ВБ уже учёл его в «К перечислению»
    const pre = pay - logistics - storage - a.acceptance - a.fines - other - cogs - adv;
    return { nm, a, qtyNet, sold, revenue, acq, comm, pay, logistics, cogs, adv, storage, other, pre };
  });
  calc.sort((x, y) => y.a.pay - x.a.pay);
  // налоги считаются от общего итога и раскладываются по товарам: убытки одних уменьшают налог остальных
  const add = k => calc.reduce((t, c) => t + c[k], 0);
  const T = taxTotals(add("sold"), add("pre"), rate);
  const solds = calc.map(c => c.sold), bySold = shares(solds);
  const byBase = INCOME_MODES.includes(TAX.mode) ? bySold
    : shares(calc.map((c, i) => c.pre - (T.nds + T.ins) * bySold[i]), solds);
  const miss = [];
  for (const [i, { nm, a, qtyNet, sold, revenue, acq, comm, pay, logistics, cogs, adv, storage, other, pre }] of calc.entries()) {
    const base = T.base * byBase[i], tax = T.tax * byBase[i], ins = T.ins * bySold[i], nds = T.nds * bySold[i];
    const profit = pre - tax - ins - nds;
    const pct = v => sold ? v / sold * 100 : null;
    const commPct = revenue ? comm / revenue * 100 : null;
    // ср. цена — от выручки (розничная цена продавца), не от Пр со скидками ВБ
    let vals = [a.qty_sold, a.qty_ret, sold, revenue, qtyNet ? revenue / qtyNet : null,
                comm, commPct, pay, acq,
                logistics, pct(logistics), storage, pct(storage), a.acceptance, a.fines, other,
                ...types.map(t => (OTHER[nm] || {})[t] || 0), adv, pct(adv), cogs, pct(cogs)];
    if (rate !== null) vals = vals.concat([tax], tFlag ? [base, rate] : []);
    if (taxIns()) vals.push(ins);
    if (taxNds()) vals.push(nds);
    vals.push(sold - cogs, profit,
              qtyNet ? profit / qtyNet : null,
              pct(profit),
              cogs + adv ? profit / (cogs + adv) * 100 : null);
    cols.slice(2).forEach((c, i) => { if (!RATIO.has(c)) total[c] = (total[c] || 0) + vals[i]; });
    const row = [nm, a.supplier_art, ...vals];
    // себестоимость загружена, а для этого артикула её нет — считаем как 0, но предупреждаем
    if (Object.keys(COST).length && qtyNet && (SIM[nm] || {}).cost == null && COST[nm] == null) {
      row.noCost = true;
      miss.push({ key: nm, art: a.supplier_art, qty: qtyNet, rev: revenue });
    }
    rows.push(row);
  }
  const tQty = (total["Продаж, шт"] || 0) - (total["Возвратов, шт"] || 0);
  const tInvest = (total["Себестоимость"] || 0) + (total["Реклама"] || 0);
  const tSold = total["ВБ реализовал"] || 0;
  const tRevenue = total["Выручка"] || 0;
  const tPct = v => tSold ? (v || 0) / tSold * 100 : null;
  const footVal = c =>
    c.startsWith("↳ Ставка") ? rate :
    c === "Ср. цена продажи" ? (tQty ? tRevenue / tQty : null) :
    c === "Комиссия WB, %" ? (tRevenue ? (total["Комиссия WB"] || 0) / tRevenue * 100 : null) :
    c === "Логистика, %" ? tPct(total["Логистика"]) :
    c === "Хранение, %" ? tPct(total["Хранение"]) :
    c === "ДРР, %" ? tPct(total["Реклама"]) :
    c === "Себестоимость, %" ? tPct(total["Себестоимость"]) :
    c === "Прибыль на ед." ? (tQty ? (total["Прибыль"] || 0) / tQty : null) :
    c === "Маржа, %" ? tPct(total["Прибыль"]) :
    c === "ROI, %" ? (tInvest ? (total["Прибыль"] || 0) / tInvest * 100 : null) :
    (total[c] || 0);
  const foot = ["ИТОГО", "", ...cols.slice(2).map(footVal)];
  return { cols, rows, foot, rate, T, miss };
}

// Две строки над таблицей: сколько ВБ заплатит за отчёт и как из этого получается прибыль.
// «К оплате» — только по детализации, чтобы сходилось с кабинетом; файлы, галочка и симулятор на неё не влияют.
function summary({ cols, foot, rate, T }) {
  const add = k => Object.values(ART).reduce((t, a) => t + a[k], 0);
  const of = c => foot[cols.indexOf(c)] || 0;
  const payout = add("pay") - add("logistics") - add("storage") - add("acceptance") - add("fines") - add("other");
  const pay = [["К перечислению", add("pay")], ["Логистика", -add("logistics")], ["Хранение", -add("storage")],
               ["Приёмка", -add("acceptance")], ["Штрафы", -add("fines")], ["Прочие удержания", -add("other")]];
  const profit = of("Прибыль");
  const own = [["К оплате от ВБ", payout], ["Себестоимость", -of("Себестоимость")], ["Реклама", -of("Реклама")]];
  if (rate !== null) own.push(["Налог", -T.tax]);
  if (taxIns()) own.push(["Взносы ИП", -T.ins]);
  if (taxNds()) own.push(["НДС", -T.nds]);
  // то, чем таблица намеренно отличается от детализации
  let promo = 0;
  if (SKIP) for (const d of Object.values(OTHER)) for (const [t, v] of Object.entries(d)) if (isPromo(t)) promo += v;
  if (promo) own.push(["Продвижение: учтено в рекламе", promo]);
  if (Object.keys(STORAGE).length && !Object.keys(SIM).length)
    own.push(["Хранение: по файлу вместо отчёта", add("storage") - of("Хранение")]);
  const rest = profit - own.reduce((t, x) => t + x[1], 0);
  if (Math.abs(rest) >= 0.005) own.push(["Симуляция", rest]);
  const keep = list => list.filter((x, i) => !i || Math.abs(x[1]) >= 0.005 || ["Себестоимость", "Реклама"].includes(x[0]));
  return [{ items: keep(pay), total: ["К оплате от ВБ", payout], note: ["Всего удержано ВБ", add("pay") - payout] }, { items: keep(own), total: ["Прибыль", profit] }];
}

// ---------- вывод ----------

const $ = id => document.getElementById(id);

function fmt(v) {
  if (!v) return "";
  const s = Math.round(Math.abs(v)).toString().replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  return (v < 0 ? "-" : "") + s;
}

function fmt2(v) {
  return Math.abs(v).toFixed(2).replace(".", ",").replace(/\B(?=(\d{3})+(?!\d))/g, " ");
}

function renderSummary(data) {
  const box = $("summary");
  box.textContent = "";
  const cell = (sign, label, v, cls) => {
    const d = document.createElement("div"), l = document.createElement("small"), b = document.createElement("span");
    if (cls) d.className = cls;
    l.textContent = label;
    b.textContent = sign + fmt2(v);
    d.append(l, b);
    return d;
  };
  for (const { items, total, note } of summary(data)) {
    const row = document.createElement("div");
    row.className = "calc";
    items.forEach(([l, v], i) => row.append(cell(i ? (v > 0 ? "+ " : "− ") : v < 0 ? "−" : "", l, v)));
    row.append(cell(total[1] < -0.005 ? "= −" : "= ", total[0], total[1], total[1] < -0.005 ? "total neg" : "total"));
    if (note) row.append(cell(note[1] < -0.005 ? "−" : "", note[0], note[1], "note"));
    box.append(row);
  }
  costWarn(box, data.miss, "артикулов ВБ", "артикул ВБ (nmID)");
}

// предупреждение: товары с продажами, для которых в файле себестоимости нет строки (посчитаны с нулём)
function costWarn(box, miss, what, keyName) {
  if (!miss || !miss.length) return;
  const qty = miss.reduce((t, m) => t + m.qty, 0), rev = miss.reduce((t, m) => t + m.rev, 0);
  miss.sort((x, y) => y.rev - x.rev);
  const w = document.createElement("div");
  w.className = "warn-text cost-warn";
  const b = document.createElement("b");
  b.textContent = `Не найдена себестоимость (${what}: ${miss.length}). Продажи ${fmt(qty)} шт. на ${fmt(rev)} ₽ посчитаны с нулевой себестоимостью — прибыль по ним завышена.`;
  const list = document.createElement("div");
  list.textContent = miss.slice(0, 15).map(m => m.key + (m.art ? ` (${m.art})` : "")).join(", ")
    + (miss.length > 15 ? ` и ещё ${miss.length - 15}` : "") + ".";
  const tip = document.createElement("small");
  tip.textContent = `Добавьте их в файл себестоимости: в столбце A — ${keyName} точно как в отчёте, в B — себестоимость за 1 шт. В таблице такие ячейки «Себестоимость» подсвечены.`;
  w.append(b, list, tip);
  box.append(w);
}

const COL_HINTS = {
  "К перечислению": "За товар после комиссии ВБ, но до логистики, хранения, приёмки, штрафов и удержаний. На счёт придёт «К оплате» — расчёт над таблицей.",
  "Приёмка": "Платная приёмка и «Услуга по обработке товара», в том числе по FBS.",
  "Эквайринг": "Справочно: ВБ уже вычел его из «К перечислению».",
  "Налог": "От общего итога отчёта. На УСН «Доходы» показан уже после уменьшения на взносы ИП.",
  "Взносы ИП": "Доля годовых взносов за дни отчёта, разложена по товарам пропорционально продажам.",
};

const gridApi = agGrid.createGrid($("grid"), {
  columnDefs: [],
  rowData: [],
  defaultColDef: { sortable: true, resizable: true, suppressMovable: true },
  suppressCellFocus: true,
  animateRows: false,
  enableCellTextSelection: true,
  rowClassRules: { "sim-row": p => !!(p.data && SIM[p.data[0]]) },
});

function colDefs(cols) {
  const defs = cols.map((c, i) => {
    const d = { headerName: c, colId: "c" + i, valueGetter: p => p.data[i] };
    if (i < 2) { d.width = i ? 130 : 120; d.pinned = "left"; return d; }
    d.type = "rightAligned";
    d.width = c.startsWith("↳") || c === "К перечислению" || c === "Прочие удержания" ? 130 : 105;
    d.headerTooltip = COL_HINTS[c] || c;
    if (c === "К перечислению") d.sort = "desc";
    if (c === "Себестоимость") d.cellClassRules = { "no-cost": p => !!(p.data && p.data.noCost) };
    if (c.startsWith("↳ Ставка")) d.valueFormatter = p => p.value == null ? "" : String(p.value);
    else if (c.endsWith("%")) d.valueFormatter = p => p.value == null ? "" : p.value.toFixed(1);
    else if (c === "Себестоимость") d.valueFormatter = p => p.data && p.data.noCost ? "нет" : fmt(p.value);
    else d.valueFormatter = p => fmt(p.value);
    return d;
  });
  // шестерёнка симулятора
  defs.unshift({ headerName: "", colId: "sim", width: 34, pinned: "left", sortable: false, resizable: false,
    cellClass: "sim-gear", valueGetter: () => "",
    cellRenderer: p => p.node.rowPinned ? "" : "⚙",
    onCellClicked: p => { if (!p.node.rowPinned) openSim(p.data[0]); } });
  return defs;
}

function openSim(nm) {
  const a = artOrBlank(nm);
  const f = $("simform");
  f.nm.value = nm;
  $("sim-title").textContent = nm + (a.supplier_art ? " · " + a.supplier_art : "");
  const qtyNet = a.qty_sold - a.qty_ret;
  const cur = {  // фактические значения — в подсказки
    price: qtyNet ? Math.round(a.revenue / qtyNet) : 0,
    commPct: a.revenue ? +((a.revenue - a.pay - a.acquiring + a.comp) / a.revenue * 100).toFixed(1) : 0,
    logistics: Math.round(a.logistics),
    storage: Math.round(Object.keys(STORAGE).length ? STORAGE[nm] || 0 : a.storage),
    adv: Math.round(ADV[nm] || 0),
    cost: COST[nm] || 0,
  };
  const s = SIM[nm] || {};
  for (const k of Object.keys(cur)) { f[k].placeholder = cur[k]; f[k].value = s[k] ?? ""; }
  $("simdlg").showModal();
}

// Продвижение вычитается ровно один раз: либо из отчёта, либо из файла рекламы
function promoWarning() {
  let sum = 0;
  for (const d of Object.values(OTHER))
    for (const [t, v] of Object.entries(d)) if (isPromo(t)) sum += v;
  if (!fmt(sum)) return "";
  const hasAdv = Object.keys(ADV).length > 0;
  if (SKIP && !hasAdv)
    return `Галочка стоит, а файл рекламы не загружен: ${fmt(sum)} ₽ на продвижение не вычтены из прибыли.`;
  if (!SKIP && hasAdv)
    return `Загружен файл рекламы, а галочка снята: ${fmt(sum)} ₽ на продвижение из отчёта вычитаются вдобавок к нему.`;
  return "";
}

function taxExtras() {
  return (taxIns() ? " + взносы ИП" : "") + (taxNds() ? ` + НДС ${taxNds()}%` : "");
}

function render() {
  const has = Object.keys(ART).length > 0;
  $("promo-warn").textContent = promoWarning();
  $("grid").hidden = !has;
  $("toolbar").hidden = !has;
  $("summary").hidden = !has;
  $("empty").hidden = has;
  const rate = taxRate();
  $("tax-toggle").hidden = rate === null;
  $("sim-note").hidden = !Object.keys(SIM).length;
  $("lnk-other").textContent = showOther ? "[свернуть]" : "[раскрыть]";
  $("lnk-tax").textContent = showTax ? "[свернуть]" : "[раскрыть]";
  $("tax-now").textContent = TAX.mode
    ? `Сейчас: ${TAX.mode}, ${rate !== null ? rate + "%" : "налог не учитывается"}${taxExtras()}` : "";
  if (!has) return;
  const data = compute(showOther, showTax);
  const { cols, rows, foot } = data;
  renderSummary(data);
  // мало строк — таблица по содержимому, много — фиксированная высота с виртуализацией
  gridApi.setGridOption("domLayout", rows.length <= 25 ? "autoHeight" : "normal");
  $("grid").style.height = rows.length <= 25 ? "auto" : "65vh";
  gridApi.setGridOption("columnDefs", colDefs(cols));
  gridApi.setGridOption("rowData", rows);
  gridApi.setGridOption("pinnedTopRowData", [foot]);
}

function exportXlsx() {
  const { cols, rows, foot } = compute(showOther, showTax);
  const x = (c, v) => {
    if (v == null || v === "") return "";
    if (c.startsWith("↳ Ставка") || c.endsWith("%")) return Math.round(v * 10) / 10;
    return Math.round(v);
  };
  const aoa = [cols, ...[foot, ...rows].map(r => [r[0], r[1], ...cols.slice(2).map((c, i) => x(c, r[i + 2]))])];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), "По артикулам");
  XLSX.writeFile(wb, "finreport.xlsx");
}

// сводная карточка «Маржинальность»: итог в деньгах и %, топ-5 артикулов по прибыли
function buildPngCanvas() {
  const { cols, rows, foot } = compute(false, false);
  const iP = cols.indexOf("Прибыль");
  const profit = foot[iP] || 0;
  const margin = foot[cols.indexOf("Маржа, %")];
  const top = rows.slice().sort((a, b) => b[iP] - a[iP]).slice(0, 5);
  const up = profit >= 0;
  const accent = up ? "#1d7a1d" : "#b00020";

  const W = 800, H = 450, P = 40;
  const cv = document.createElement("canvas");
  cv.width = W * 2; cv.height = H * 2;
  const c = cv.getContext("2d");
  c.scale(2, 2);

  c.fillStyle = "#fff";
  c.fillRect(0, 0, W, H);
  c.strokeStyle = "#000"; c.lineWidth = 2;
  c.strokeRect(4, 4, W - 8, H - 8);
  c.strokeStyle = "#999"; c.lineWidth = 1;
  c.strokeRect(9.5, 9.5, W - 19, H - 19);

  c.fillStyle = "#000";
  c.font = "bold 24px Verdana";
  c.fillText("Маржинальность", P, P + 26);
  c.font = "11px Verdana";
  c.fillStyle = "#555";
  c.fillText("Финотчёт ВБ · " + new Date().toLocaleDateString("ru-RU"), P, P + 46);

  // справа: прибыль в деньгах, ниже маржа в %, стрелка по знаку
  const money = (fmt(profit) || "0") + " ₽";
  c.font = "bold 32px Verdana";
  c.fillStyle = "#000";
  const mw = c.measureText(money).width;
  c.fillText(money, W - P - mw, P + 30);
  const ax = W - P - mw - 30;  // стрелка слева от суммы
  c.fillStyle = accent;
  c.beginPath();
  if (up) { c.moveTo(ax, P + 28); c.lineTo(ax + 18, P + 28); c.lineTo(ax + 9, P + 6); }
  else { c.moveTo(ax, P + 6); c.lineTo(ax + 18, P + 6); c.lineTo(ax + 9, P + 28); }
  c.closePath(); c.fill();
  if (margin != null) {
    c.font = "bold 16px Verdana";
    const pct = "маржа " + margin.toFixed(1) + "%";
    c.fillText(pct, W - P - c.measureText(pct).width, P + 56);
  }

  c.strokeStyle = "#999";
  c.beginPath(); c.moveTo(P, 118); c.lineTo(W - P, 118); c.stroke();
  c.fillStyle = "#555";
  c.font = "12px Verdana";
  c.fillText("Топ-5 артикулов по прибыли", P, 140);

  const maxP = Math.max(...top.map(r => r[iP]), 1);
  const barX = 330, barW = W - P - barX - 110;
  top.forEach((r, i) => {
    const y = 170 + i * 50;
    let label = r[0] + (r[1] ? " · " + r[1] : "");
    c.font = "13px Verdana";
    while (c.measureText(label).width > barX - P - 40 && label.length > 3) label = label.slice(0, -2) + "…";
    c.fillStyle = "#000";
    c.fillText((i + 1) + ".", P, y + 5);
    c.fillText(label, P + 26, y + 5);
    const w = Math.max(Math.round(barW * Math.max(r[iP], 0) / maxP), 2);
    c.fillStyle = r[iP] >= 0 ? "#cfe6cf" : "#f3d2d6";
    c.fillRect(barX, y - 9, w, 18);
    c.strokeStyle = r[iP] >= 0 ? "#1d7a1d" : "#b00020";
    c.strokeRect(barX + .5, y - 8.5, w - 1, 17);
    const v = (fmt(r[iP]) || "0") + " ₽";
    c.font = "bold 13px Verdana";
    c.fillStyle = "#000";
    c.fillText(v, W - P - c.measureText(v).width, y + 5);
  });
  return cv;
}

function exportPng() {
  buildPngCanvas().toBlob(b => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(b);
    a.download = "marginality.png";
    a.click();
    URL.revokeObjectURL(a.href);
  });
}

// ---------- обработчики ----------

function onFile(id, handler, cellDates) {
  $(id).addEventListener("change", e => {
    const f = e.target.files[0];
    if (!f) return;
    readRows(f, cellDates).then(handler).catch(err => alert("Ошибка: " + err.message))
      .finally(() => { e.target.value = ""; render(); });
  });
}

onFile("f-report", rows => {
  parseReport(rows);
  $("s-report").textContent = `Загружено: ${Object.keys(ART).length} артикулов`;
});

onFile("f-cost", rows => {
  for (const k of Object.keys(COST)) delete COST[k];  // новый файл заменяет прежний, как у рекламы
  const { items, bad } = readAmounts(rows, 0, 1);
  for (const [nm, v] of items) if (v) COST[nm] = v;
  showLoaded("s-cost", Object.keys(COST).length, bad);
}, true);

// Отчёт платного хранения: 2-й лист, заголовки во 2-й строке, сумма — «Сумма хранения, руб» по «Артикул WB»
$("f-storage").addEventListener("change", e => {
  const f = e.target.files[0];
  if (!f) return;
  f.arrayBuffer().then(buf => {
    const wb = XLSX.read(buf, { type: "array", raw: true, codepage: 65001, cellDates: true });
    const ws = wb.Sheets[wb.SheetNames[1] || wb.SheetNames[0]];  // ponytail: 2-й лист «Детальная информация»
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: null, raw: true });
    const head = (rows[1] || []).map(h => String(h ?? "").toLowerCase().replace(/\s+/g, ""));
    const iNm = head.findIndex(h => h.startsWith("артикулwb"));
    const iSum = head.findIndex(h => h.startsWith("суммахранения"));
    if (iNm < 0 || iSum < 0) throw new Error("не похоже на отчёт платного хранения: нет «Артикул WB»/«Сумма хранения»");
    for (const k of Object.keys(STORAGE)) delete STORAGE[k];
    const { items, bad } = readAmounts(rows, iNm, iSum, 2);
    for (const [nm, v] of items) STORAGE[nm] = (STORAGE[nm] || 0) + v;
    showLoaded("s-storage", Object.keys(STORAGE).length, bad);
  }).catch(err => alert("Ошибка: " + err.message)).finally(() => { e.target.value = ""; render(); });
});

onFile("f-adv", rows => {
  for (const k of Object.keys(ADV)) delete ADV[k];
  const { items, bad } = readAmounts(rows, 1, 2);
  for (const [nm, v] of items) if (v) ADV[nm] = (ADV[nm] || 0) + v;
  showLoaded("s-adv", Object.keys(ADV).length, bad);
}, true);

// галочка продублирована в инструкции к рекламе — держим обе в одном состоянии
for (const id of ["skip-promo", "skip-promo-guide"])
  $(id).addEventListener("change", e => {
    SKIP = e.target.checked;
    $("skip-promo").checked = $("skip-promo-guide").checked = SKIP;
    localStorage.setItem("skip_promo", SKIP ? "1" : "");
    render();
  });

// окна-инструкции: закрываются кнопками, Esc и щелчком мимо окна
for (const b of document.querySelectorAll("[data-guide]"))
  b.addEventListener("click", () => {
    const d = $(b.dataset.guide);
    $("skip-promo-guide").checked = SKIP;
    d.showModal();
    const body = d.querySelector(".body");
    body.scrollTop = 0;
    body.focus();
  });
for (const d of document.querySelectorAll("dialog.guide"))
  d.addEventListener("click", e => { if (e.target === d || e.target.closest("[data-close]")) d.close(); });

$("lnk-other").addEventListener("click", e => { e.preventDefault(); showOther = !showOther; render(); });
$("lnk-tax").addEventListener("click", e => { e.preventDefault(); showTax = !showTax; render(); });
$("lnk-export").addEventListener("click", e => { e.preventDefault(); exportXlsx(); });
$("lnk-png").addEventListener("click", e => { e.preventDefault(); exportPng(); });

// симулятор
$("simform").addEventListener("submit", () => {
  const f = $("simform"), nm = f.nm.value, s = {};
  for (const k of ["price", "commPct", "logistics", "storage", "adv", "cost"])
    if (f[k].value.trim() !== "") s[k] = num(f[k].value);
  if (Object.keys(s).length) SIM[nm] = s; else delete SIM[nm];
  render();
});
$("btn-sim-reset").addEventListener("click", () => { delete SIM[$("simform").nm.value]; $("simdlg").close(); render(); });
$("btn-sim-cancel").addEventListener("click", () => $("simdlg").close());
$("lnk-sim-reset").addEventListener("click", e => {
  e.preventDefault();
  for (const k of Object.keys(SIM)) delete SIM[k];
  render();
});

// модалка налогов: поля зависят от режима, лишние прячем
function readTaxForm() {
  const f = $("taxform");
  return {
    tax: { mode: f.mode.value, choice: f.rate.value, custom: f.custom.value, ins: f.ins.checked, insFix: f.insFix.value,
           ins1: f.ins1.checked, emp: f.emp.checked, nds: f.nds.value, min1: f.min1.checked },
    period: { days: f.days.value.trim(), ndsIn: f.ndsIn.value.trim() },
  };
}

function syncTaxForm() {
  const { tax, period } = readTaxForm(), keep = [TAX, PERIOD];
  const npd = tax.mode === "НПД", income = INCOME_MODES.includes(tax.mode);
  $("osn-note").hidden = tax.mode !== "ОСН";
  $("npd-note").hidden = !npd;
  $("more-fields").hidden = npd;
  $("ins-fields").hidden = !tax.ins;
  $("emp-row").hidden = !income;
  $("nds-in-row").hidden = num(tax.nds) < 10;
  $("min1-row").hidden = tax.mode !== "УСН «Доходы минус расходы»";
  $("taxform").days.placeholder = repDays() || 7;
  // пример считаем той же функцией, что и таблицу
  TAX = tax; PERIOD = period;
  const on = taxExtras().replace(/^ \+ /, "");
  $("more-on").textContent = on ? "включено: " + on : "";
  const fix = taxIns() ? num(TAX.insFix) * periodDays() / 365 : 0;
  $("ins-now").textContent = fix ? `Фиксированная часть за ${periodDays()} дн.: ${fmt2(fix)} ₽` : "";
  [TAX, PERIOD] = keep;
}

$("btn-tax").addEventListener("click", () => {
  const f = $("taxform");
  f.mode.value = TAX.mode || "УСН «Доходы»";
  f.rate.value = TAX.choice || "6";
  f.custom.value = TAX.custom;
  for (const k of ["ins", "ins1", "emp", "min1"]) f[k].checked = !!TAX[k];
  f.insFix.value = TAX.insFix;
  f.nds.value = TAX.nds;
  f.days.value = PERIOD.days;
  f.ndsIn.value = PERIOD.ndsIn;
  $("tax-more").open = false;
  syncTaxForm();
  $("taxdlg").showModal();
});
$("btn-tax-cancel").addEventListener("click", () => $("taxdlg").close());
$("taxmode").addEventListener("change", e => {
  $("taxform").rate.value = TAX_DEFAULTS[e.target.value];
});
$("taxcustom").addEventListener("input", () => { $("taxform").rate.value = "other"; });
$("taxform").addEventListener("input", syncTaxForm);
$("taxform").addEventListener("change", syncTaxForm);
$("taxform").addEventListener("submit", () => {
  const v = readTaxForm();
  TAX = v.tax;
  PERIOD = v.period;
  localStorage.setItem("tax", JSON.stringify(TAX));
  render();
  if (typeof ozRender === "function") ozRender();
  if (typeof ymRender === "function") ymRender();
});

// восстановить настройки
try { TAX = { ...TAX, ...JSON.parse(localStorage.getItem("tax") || "{}") }; } catch (e) { /* пустые настройки */ }
SKIP = !!localStorage.getItem("skip_promo");
$("skip-promo").checked = SKIP;
render();
