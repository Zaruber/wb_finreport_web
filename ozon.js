// Раздел OZON: маржинальность по «Отчёту по начислениям» (ЛК → Финансы → Экономика магазина → Детализация начислений).
// Каждая строка отчёта — одно начисление со знаком; их сумма = «Итого начислено» в кабинете, это и есть к выплате.
// Общие помощники (parseNum, num, fmt, fmt2, taxRate, taxTotals, shares, налоги TAX/PERIOD) берутся из app.js.
"use strict";

let OZ_ROWS = [];    // строки всех загруженных отчётов: {sku, art, name, group, type, qty, sum}
let OZ_DAYS = 0;     // дней в загруженных отчётах (по строке «Период: …»), для взносов ИП
const OZ_COST = {};  // SKU или артикул (в нижнем регистре) -> себестоимость за штуку
const OZ_ADV = {};   // SKU или артикул -> реклама, оплаченная не с баланса Ozon
let ozShowOther = false, ozShowTax = false;
const OZ_NOSKU = "— без SKU";

// Статьи расходов по «Типу начисления». Порядок важен: берётся первое совпадение.
// Группы «Продажи» и «Возвраты» — выручка (в т. ч. баллы за скидки и программы партнёров), их тип не смотрим.
const OZ_BUCKETS = [
  ["comm", "Комиссия Ozon", /вознагражден/],
  ["acq", "Эквайринг", /эквайринг/],
  ["fine", "Штрафы и сборы", /штраф|индекс\S* ошибок|жалоб|нарушен|нерекомендованн|увеличенное время|просроч|недовлож|опоздан|некорректн|неверн/],
  ["store", "Хранение", /размещени|хранени/],
  ["adv", "Продвижение", /продвижен|оплата за клик|трафарет|звёздн|звездн|закреплен|баллы за отзыв|бонусы продавца|реклам|рассылк|брендов|отзыв на платформе|приобретение отзывов|вывод в топ|лидогенерац|пуш/],
  ["logi", "Логистика", /логистик|доставк|магистрал|миля|выдач|drop-?off|pick-?up|отправлен|сборк|кросс-?док|возврат|невыкуп|отмен|курьер|упаковк|перемещени|вывоз|утилизац|обработк|квант|поставк|приёмк|приемк|перевозк|транзит/],
  ["corr", "Пересчёт услуг", /пересч[её]т|корректировк/],
];
const OZ_OTHER = ["other", "Прочие", null];

function ozBucket(group, type) {
  const g = group.toLowerCase(), t = type.toLowerCase();
  if (g.startsWith("продаж")) return "sale";
  if (g.startsWith("возврат")) return "ret";
  for (const [k, , re] of OZ_BUCKETS) if (re.test(t)) return k;
  return "other";
}

// ключ для себестоимости/рекламы: SKU или артикул продавца, без регистра и «.0» от Excel
function ozKey(v) {
  return String(v ?? "").trim().replace(/\s+/g, " ").replace(/^(\d+)[.,]0+$/, "$1").toLowerCase();
}

// Отчёт по начислениям: над шапкой строка «Период: 01.12.2026-07.12.2026», шапка — строка с «Тип начисления»
function ozParse(rows) {
  const norm = s => String(s ?? "").toLowerCase().replace(/\s+/g, " ").replace(/ё/g, "е").trim();
  const hi = rows.findIndex((r, i) => i < 20 && r && r.some(c => norm(c) === "тип начисления"));
  if (hi < 0) throw new Error("не похоже на «Отчёт по начислениям» Ozon: нет столбца «Тип начисления»");
  const head = rows[hi].map(norm);
  const find = (...names) => head.findIndex(h => names.some(n => h === n || h.startsWith(n)));
  const c = {
    group: find("группа услуг"), type: find("тип начисления"), art: find("артикул"), sku: find("sku"),
    name: find("название товара"), qty: find("количество"), sum: find("сумма итого"),
    date: find("дата начисления"),
  };
  if (c.sum < 0) throw new Error("в отчёте нет столбца «Сумма итого, руб.»");
  let days = 0;
  for (const r of rows.slice(0, hi)) {
    const m = String((r || [])[0] ?? "").match(/(\d\d)\.(\d\d)\.(\d{4})\D+(\d\d)\.(\d\d)\.(\d{4})/);
    if (m) days = (Date.UTC(m[6], m[5] - 1, m[4]) - Date.UTC(m[3], m[2] - 1, m[1])) / 864e5 + 1;
  }
  const out = [], bad = [];
  let dMin = Infinity, dMax = -Infinity;
  rows.slice(hi + 1).forEach((r, i) => {
    if (!r) return;
    const g = k => c[k] >= 0 ? r[c[k]] : null;
    const type = String(g("type") ?? "").trim(), raw = g("sum");
    if (!type && (raw == null || raw === "")) return;  // пустые строки
    if (/^итого/i.test(String(r[0] ?? ""))) return;     // строка итогов, если Ozon её добавит
    const sum = parseNum(raw);
    if (isNaN(sum)) { bad.push(hi + i + 2); return; }
    const d = g("date");
    if (d instanceof Date) { const n = d.getTime() / 864e5; dMin = Math.min(dMin, n); dMax = Math.max(dMax, n); }
    const sku = ozKey(g("sku")).replace(/^0$/, "");
    out.push({ sku, art: String(g("art") ?? "").trim(), name: String(g("name") ?? "").trim(),
               group: String(g("group") ?? "").trim(), type, qty: num(g("qty")), sum });
  });
  if (!days && dMax >= dMin) days = Math.round(dMax - dMin) + 1;
  return { rows: out, bad, days };
}

function ozCompute(oFlag, tFlag) {
  const rate = taxRate();
  // 1. сводим начисления по SKU
  const A = {};  // sku -> метрики
  const typeTot = {};
  for (const r of OZ_ROWS) {
    const key = r.sku || OZ_NOSKU;
    const a = A[key] || (A[key] = { sku: key, art: "", name: "", qs: 0, qr: 0, sale: 0, ret: 0, extra: 0,
                                    comm: 0, acq: 0, fine: 0, store: 0, adv: 0, logi: 0, corr: 0, other: 0,
                                    total: 0, types: {} });
    if (!a.art && r.art) a.art = r.art;
    if (!a.name && r.name) a.name = r.name;
    const b = ozBucket(r.group, r.type);
    a.total += r.sum;
    if (b === "sale" || b === "ret") {
      a[b] += r.sum;
      const main = /реализац|выручк/i.test(r.type);  // сама продажа; баллы и программы партнёров — доплаты к ней
      // штуки берут знак от суммы: сторно продажи (минус в «Продажах») — −1 продажа, сторно возврата — −1 возврат
      if (main) {
        const q = Math.abs(r.qty), s = Math.sign(r.sum);
        if (b === "sale") a.qs += s < 0 ? -q : q; else a.qr += s > 0 ? -q : q;
      }
      else a.extra += r.sum;
    } else {
      a[b] += r.sum;
      if (b === "other") {
        a.types[r.type] = (a.types[r.type] || 0) + r.sum;
        typeTot[r.type] = (typeTot[r.type] || 0) + r.sum;
      }
    }
  }
  // реклама и себестоимость — по SKU или по артикулу продавца
  const look = (m, a) => m[ozKey(a.sku)] ?? (a.art ? m[ozKey(a.art)] : undefined);
  const usedAdv = new Set();
  for (const a of Object.values(A)) {
    const k = a.sku !== OZ_NOSKU ? [ozKey(a.sku), ozKey(a.art)].find(x => x && x in OZ_ADV) : null;
    if (k) usedAdv.add(k);
  }
  // реклама по товарам, которых нет в отчёте, — отдельной строкой, чтобы расход не потерялся
  for (const [k, v] of Object.entries(OZ_ADV))
    if (!usedAdv.has(k) && v) A["adv:" + k] = { sku: k, art: "нет в отчёте", name: "", qs: 0, qr: 0, sale: 0, ret: 0,
      extra: 0, comm: 0, acq: 0, fine: 0, store: 0, adv: 0, logi: 0, corr: 0, other: 0, total: 0, types: {}, advOnly: v };

  const types = oFlag ? Object.keys(typeTot).sort((x, y) => Math.abs(typeTot[y]) - Math.abs(typeTot[x])) : [];
  const has = k => Object.values(A).some(a => Math.abs(a[k]) >= 0.005);
  const showCorr = has("corr"), showFine = has("fine"), hasAdvFile = Object.keys(OZ_ADV).length > 0;

  const calc = Object.values(A).map(a => {
    const qty = a.qs - a.qr;
    const rev = a.sale + a.ret;  // реализация: продажи минус возвраты, с баллами и программами партнёров
    const advExt = a.advOnly ?? (a.sku !== OZ_NOSKU ? look(OZ_ADV, a) || 0 : 0);
    const cost = a.sku !== OZ_NOSKU ? look(OZ_COST, a) : undefined;
    const cogs = (cost || 0) * qty;
    const pre = a.total - advExt - cogs;
    return { a, qty, rev, advExt, cost, cogs, pre };
  });
  const add = k => calc.reduce((t, c) => t + c[k], 0);
  const T = taxTotals(add("rev"), add("pre"), rate);
  const revs = calc.map(c => c.rev), byRev = shares(revs);
  const byBase = INCOME_MODES.includes(TAX.mode) ? byRev
    : shares(calc.map((c, i) => c.pre - (T.nds + T.ins) * byRev[i]), revs);

  let cols = ["SKU", "Артикул", "Название", "Продаж, шт", "Возвратов, шт", "Выручка", "↳ баллы и партнёры",
              "Ср. цена продажи", "Комиссия Ozon", "Комиссия, %", "Логистика", "Логистика, %", "Эквайринг",
              "Хранение", "Продвижение", "ДРР, %"];
  if (showFine) cols.push("Штрафы и сборы");
  if (showCorr) cols.push("Пересчёт услуг");
  cols = cols.concat(["Прочие", ...types.map(t => "↳ " + t), "Итого начислено"]);
  if (hasAdvFile) cols.push("Реклама вне Ozon");
  cols = cols.concat(["Себестоимость", "Себестоимость, %"]);
  if (rate !== null) cols = cols.concat(["Налог"], tFlag ? ["↳ Налоговая база", "↳ Ставка, %"] : []);
  if (taxIns()) cols.push("Взносы ИП");
  if (taxNds()) cols.push("НДС");
  cols = cols.concat(["Прибыль", "Прибыль на ед.", "Маржа, %", "ROI, %"]);
  const RATIO = new Set(["Ср. цена продажи", "Комиссия, %", "Логистика, %", "ДРР, %", "Себестоимость, %",
                         "Прибыль на ед.", "Маржа, %", "ROI, %", "↳ Ставка, %"]);

  const rows = [], total = {}, miss = [];
  calc.forEach(({ a, qty, rev, advExt, cogs, pre }, i) => {
    const tax = T.tax * byBase[i], base = T.base * byBase[i], ins = T.ins * byRev[i], nds = T.nds * byRev[i];
    const profit = pre - tax - ins - nds;
    const pct = v => rev ? v / rev * 100 : null;
    const advAll = advExt - a.adv;  // продвижение из начислений (минус) + реклама вне Ozon
    const v = {
      "Продаж, шт": a.qs, "Возвратов, шт": a.qr, "Выручка": rev, "↳ баллы и партнёры": a.extra,
      "Ср. цена продажи": qty ? rev / qty : null,
      "Комиссия Ozon": -a.comm, "Комиссия, %": pct(-a.comm), "Логистика": -a.logi, "Логистика, %": pct(-a.logi),
      "Эквайринг": -a.acq, "Хранение": -a.store, "Продвижение": -a.adv, "ДРР, %": pct(advAll),
      "Штрафы и сборы": -a.fine, "Пересчёт услуг": -a.corr, "Прочие": -a.other, "Итого начислено": a.total,
      "Реклама вне Ozon": advExt, "Себестоимость": cogs, "Себестоимость, %": pct(cogs),
      "Налог": tax, "↳ Налоговая база": base, "↳ Ставка, %": rate, "Взносы ИП": ins, "НДС": nds,
      "Прибыль": profit, "Прибыль на ед.": qty ? profit / qty : null, "Маржа, %": pct(profit),
      "ROI, %": cogs + advAll > 0 ? profit / (cogs + advAll) * 100 : null,
    };
    for (const t of types) v["↳ " + t] = -(a.types[t] || 0);
    const vals = cols.slice(3).map(c => v[c]);
    cols.slice(3).forEach((c, j) => { if (!RATIO.has(c)) total[c] = (total[c] || 0) + (vals[j] || 0); });
    const row = [a.sku, a.art, a.name, ...vals];
    // файл себестоимости загружен, а этот SKU/артикул в нём не найден — считаем как 0, но предупреждаем
    if (Object.keys(OZ_COST).length && qty && a.sku !== OZ_NOSKU && !a.advOnly && calc[i].cost === undefined) {
      row.noCost = true;
      miss.push({ key: a.sku, art: a.art, qty, rev });
    }
    rows.push(row);
  });
  const tRev = total["Выручка"] || 0, tQty = (total["Продаж, шт"] || 0) - (total["Возвратов, шт"] || 0);
  const tAdv = (total["Продвижение"] || 0) + (total["Реклама вне Ozon"] || 0);
  const tP = x => tRev ? (x || 0) / tRev * 100 : null;
  const foot = ["ИТОГО", "", "", ...cols.slice(3).map(c =>
    c === "↳ Ставка, %" ? rate :
    c === "Ср. цена продажи" ? (tQty ? tRev / tQty : null) :
    c === "Комиссия, %" ? tP(total["Комиссия Ozon"]) :
    c === "Логистика, %" ? tP(total["Логистика"]) :
    c === "ДРР, %" ? tP(tAdv) :
    c === "Себестоимость, %" ? tP(total["Себестоимость"]) :
    c === "Прибыль на ед." ? (tQty ? (total["Прибыль"] || 0) / tQty : null) :
    c === "Маржа, %" ? tP(total["Прибыль"]) :
    c === "ROI, %" ? ((total["Себестоимость"] || 0) + tAdv > 0 ? (total["Прибыль"] || 0) / ((total["Себестоимость"] || 0) + tAdv) * 100 : null) :
    (total[c] || 0))];
  return { cols, rows, foot, rate, T, total, miss };
}

// ---------- вывод ----------

function ozSummary({ total, rate, T }) {
  const t = k => total[k] || 0;
  const sale = OZ_ROWS.reduce((s, r) => s + (ozBucket(r.group, r.type) === "sale" ? r.sum : 0), 0);
  const pay = [["Продажи", sale], ["Возвраты", t("Выручка") - sale], ["Комиссия Ozon", -t("Комиссия Ozon")],
               ["Логистика", -t("Логистика")], ["Эквайринг", -t("Эквайринг")], ["Хранение", -t("Хранение")],
               ["Продвижение", -t("Продвижение")], ["Штрафы и сборы", -t("Штрафы и сборы")],
               ["Пересчёт услуг", -t("Пересчёт услуг")], ["Прочие", -t("Прочие")]];
  const own = [["Итого начислено", t("Итого начислено")], ["Реклама вне Ozon", -t("Реклама вне Ozon")],
               ["Себестоимость", -t("Себестоимость")]];
  if (rate !== null) own.push(["Налог", -T.tax]);
  if (taxIns()) own.push(["Взносы ИП", -T.ins]);
  if (taxNds()) own.push(["НДС", -T.nds]);
  const keep = list => list.filter((x, i) => !i || Math.abs(x[1]) >= 0.005 || x[0] === "Себестоимость");
  const noSku = OZ_ROWS.filter(r => !r.sku).reduce((s, r) => s + r.sum, 0);
  return [
    { items: keep(pay), total: ["Итого начислено (к выплате)", t("Итого начислено")],
      note: ["Начисления без SKU", noSku] },
    { items: keep(own), total: ["Прибыль", t("Прибыль")] },
  ];
}

function ozRenderSummary(data) {
  const box = $("oz-summary");
  box.textContent = "";
  const cell = (sign, label, v, cls) => {
    const d = document.createElement("div"), l = document.createElement("small"), b = document.createElement("span");
    if (cls) d.className = cls;
    l.textContent = label;
    b.textContent = sign + fmt2(v);
    d.append(l, b);
    return d;
  };
  for (const { items, total, note } of ozSummary(data)) {
    const row = document.createElement("div");
    row.className = "calc";
    items.forEach(([l, v], i) => row.append(cell(i ? (v > 0 ? "+ " : "− ") : v < 0 ? "−" : "", l, v)));
    const neg = total[1] < -0.005;
    row.append(cell(neg ? "= −" : "= ", total[0], total[1], neg ? "total neg" : "total"));
    if (note && Math.abs(note[1]) >= 0.005) row.append(cell(note[1] < 0 ? "−" : "", note[0], note[1], "note"));
    box.append(row);
  }
  costWarn(box, data.miss, "SKU", "SKU или артикул продавца");
}

const OZ_HINTS = {
  "Выручка": "Продажи минус возвраты по цене реализации, вместе с баллами за скидки и программами партнёров. Это доход для УСН «Доходы».",
  "↳ баллы и партнёры": "Доплаты Ozon к цене покупателя: баллы за скидки и программы партнёров. Уже входят в выручку.",
  "Комиссия Ozon": "Вознаграждение за продажу минус возврат вознаграждения.",
  "Итого начислено": "Сумма всех начислений по товару: столько Ozon начислил к выплате.",
  "Реклама вне Ozon": "Из файла рекламы: кампании, оплаченные не с баланса Ozon. Вычитается из прибыли.",
  "Продвижение": "Продвижение и реклама, списанные с баланса Ozon: уже внутри «Итого начислено».",
  "Пересчёт услуг": "«Пересчёт стоимости услуг» и корректировки: Ozon пересчитал уже начисленные услуги.",
  "Налог": "От общего итога. На УСН «Доходы» база — выручка с баллами и программами партнёров.",
};

let ozGrid = null;
function ozColDefs(cols) {
  return cols.map((c, i) => {
    const d = { headerName: c, colId: "c" + i, valueGetter: p => p.data[i], headerTooltip: OZ_HINTS[c] || c };
    if (i < 3) {
      d.pinned = i < 2 ? "left" : null;
      d.width = [115, 130, 220][i];
      if (i === 2) d.tooltipValueGetter = p => p.value;
      return d;
    }
    d.type = "rightAligned";
    d.width = c.startsWith("↳") || c === "Итого начислено" ? 130 : 105;
    if (c === "Выручка") d.sort = "desc";
    if (c === "Себестоимость") d.cellClassRules = { "no-cost": p => !!(p.data && p.data.noCost) };
    if (c === "↳ Ставка, %") d.valueFormatter = p => p.value == null ? "" : String(p.value);
    else if (c.endsWith("%")) d.valueFormatter = p => p.value == null ? "" : p.value.toFixed(1);
    else if (c === "Себестоимость") d.valueFormatter = p => p.data && p.data.noCost ? "нет" : fmt(p.value);
    else d.valueFormatter = p => fmt(p.value);
    return d;
  });
}

function ozRender() {
  const has = OZ_ROWS.length > 0;
  $("oz-grid").hidden = !has;
  $("oz-toolbar").hidden = !has;
  $("oz-summary").hidden = !has;
  $("oz-empty").hidden = has;
  const rate = taxRate();
  $("oz-tax-toggle").hidden = rate === null;
  $("oz-lnk-other").textContent = ozShowOther ? "[свернуть]" : "[раскрыть]";
  $("oz-lnk-tax").textContent = ozShowTax ? "[свернуть]" : "[раскрыть]";
  $("oz-tax-now").textContent = TAX.mode
    ? `Сейчас: ${TAX.mode}, ${rate !== null ? rate + "%" : "налог не учитывается"}${taxExtras()}` : "";
  if (!has) return;
  const data = ozCompute(ozShowOther, ozShowTax);
  ozRenderSummary(data);
  if (!ozGrid) ozGrid = agGrid.createGrid($("oz-grid"), {
    columnDefs: [], rowData: [],
    defaultColDef: { sortable: true, resizable: true, suppressMovable: true },
    suppressCellFocus: true, animateRows: false, enableCellTextSelection: true, tooltipShowDelay: 300,
  });
  const n = data.rows.length;
  ozGrid.setGridOption("domLayout", n <= 25 ? "autoHeight" : "normal");
  $("oz-grid").style.height = n <= 25 ? "auto" : "65vh";
  ozGrid.setGridOption("columnDefs", ozColDefs(data.cols));
  ozGrid.setGridOption("rowData", data.rows);
  ozGrid.setGridOption("pinnedTopRowData", [data.foot]);
}

function ozExport() {
  const { cols, rows, foot } = ozCompute(ozShowOther, ozShowTax);
  const x = (c, v) => v == null || v === "" ? "" : c.endsWith("%") ? Math.round(v * 10) / 10 : Math.round(v * 100) / 100;
  const aoa = [cols, ...[foot, ...rows].map(r => [r[0], r[1], r[2], ...cols.slice(3).map((c, i) => x(c, r[i + 3]))])];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), "По SKU");
  XLSX.writeFile(wb, "ozon_finreport.xlsx");
}

// ---------- загрузка файлов ----------

// Ozon пишет текст в xlsx числовыми ссылками «&#x41F;…», а SheetJS 0.20.3 раскрывает их неверно (кракозябры).
// Раскрываем их сами в XML внутри архива; ASCII-ссылки (&#x26; и т. п.) не трогаем, чтобы не сломать разметку.
function ozReadRows(file) {
  return file.arrayBuffer().then(buf => {
    let data = new Uint8Array(buf);
    try {
      const zip = XLSX.CFB.read(data, { type: "array" });
      let fixed = false;
      for (const e of zip.FileIndex) {
        if (!e.content || !/\.xml$/i.test(e.name)) continue;
        const s = new TextDecoder().decode(e.content);
        if (!s.includes("&#")) continue;
        const t = s.replace(/&#(x[0-9a-f]+|\d+);/gi, (m, c) => {
          const cp = /^x/i.test(c) ? parseInt(c.slice(1), 16) : +c;
          return cp >= 128 ? String.fromCodePoint(cp) : m;
        });
        if (t !== s) { e.content = new TextEncoder().encode(t); e.size = e.content.length; fixed = true; }
      }
      if (fixed) data = XLSX.CFB.write(zip, { fileType: "zip", type: "array" });
    } catch (err) { /* не zip (csv, старый xls) — читаем как есть */ }
    const wb = XLSX.read(data, { type: "array", raw: true, codepage: 65001, cellDates: true });
    return XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: null, raw: true });
  });
}

// Файл пользователя «ключ | сумма»: SKU или артикул в A, сумма в B. Шапка и пустые строки пропускаются.
function ozReadPairs(rows) {
  const items = [], bad = [];
  rows.forEach((r, i) => {
    if (!r) return;
    const k = ozKey(r[0]), raw = r[1];
    if (!k || raw == null || String(raw).trim() === "") return;
    const v = parseNum(raw);
    if (isNaN(v)) { if (i) bad.push({ row: i + 1, date: raw instanceof Date }); return; }  // строка 1 — шапка
    items.push([k, v]);
  });
  return { items, bad };
}

function ozLoaded(id, count, bad, what = "позиций") {
  const el = $(id);
  el.textContent = `Загружено: ${count} ${what}`;
  if (!bad.length) return;
  const w = document.createElement("div");
  w.className = "warn-text";
  w.textContent = `Не прочитана сумма в строках: ${bad.slice(0, 10).map(b => b.row ?? b).join(", ")}${bad.length > 10 ? "…" : ""}.`
    + (bad.some(b => b.date) ? " Excel превратил число с точкой в дату: вставьте данные в шаблон." : "");
  el.append(w);
}

$("oz-f-report").addEventListener("change", e => {
  const files = [...e.target.files];
  if (!files.length) return;
  Promise.all(files.map(f => ozReadRows(f).then(ozParse))).then(list => {
    OZ_ROWS = list.flatMap(x => x.rows);
    OZ_DAYS = list.reduce((t, x) => t + x.days, 0);
    PERIOD = { days: "", ndsIn: "" };
    const skus = new Set(OZ_ROWS.map(r => r.sku).filter(Boolean)).size;
    ozLoaded("oz-s-report", `${OZ_ROWS.length} начислений, ${skus} SKU` + (files.length > 1 ? ` из ${files.length} файлов` : ""),
             list.flatMap(x => x.bad), "");
    $("oz-s-report").firstChild.textContent = $("oz-s-report").firstChild.textContent.trimEnd();
  }).catch(err => alert("Ошибка: " + err.message)).finally(() => { e.target.value = ""; ozRender(); });
});

for (const [id, store, sid] of [["oz-f-cost", OZ_COST, "oz-s-cost"], ["oz-f-adv", OZ_ADV, "oz-s-adv"]])
  $(id).addEventListener("change", e => {
    const f = e.target.files[0];
    if (!f) return;
    ozReadRows(f).then(rows => {
      for (const k of Object.keys(store)) delete store[k];  // новый файл заменяет прежний
      const { items, bad } = ozReadPairs(rows);
      for (const [k, v] of items) if (v) store[k] = store === OZ_ADV ? (store[k] || 0) + v : v;
      ozLoaded(sid, Object.keys(store).length, bad);
    }).catch(err => alert("Ошибка: " + err.message)).finally(() => { e.target.value = ""; ozRender(); });
  });

$("oz-btn-tax").addEventListener("click", () => $("btn-tax").click());
$("oz-lnk-other").addEventListener("click", e => { e.preventDefault(); ozShowOther = !ozShowOther; ozRender(); });
$("oz-lnk-tax").addEventListener("click", e => { e.preventDefault(); ozShowTax = !ozShowTax; ozRender(); });
$("oz-lnk-export").addEventListener("click", e => { e.preventDefault(); ozExport(); });

// ---------- переключатель разделов WB | OZON | YM ----------

const SECTIONS = {
  wb: { title: "Финотчёт ВБ — разрез по артикулам", help: "guide-main", calc: "guide-calc", hash: "" },
  oz: { title: "Финотчёт OZON — маржинальность по SKU", help: "guide-oz-main", calc: "guide-oz-calc", hash: "#ozon" },
  ym: { title: "Финотчёт Яндекс Маркет — маржинальность по SKU", help: "guide-ym-main", calc: "guide-ym-calc", hash: "#ym" },
};
const PERIODS = {};
const secByHash = () => Object.keys(SECTIONS).find(k => SECTIONS[k].hash && SECTIONS[k].hash === location.hash) || "wb";
function setSection(s) {
  if (!SECTIONS[s]) s = "wb";
  if (s !== SECTION) { PERIODS[SECTION] = PERIOD; PERIOD = PERIODS[s] || { days: "", ndsIn: "" }; }
  SECTION = s;
  for (const k of Object.keys(SECTIONS)) $("sec-" + k).hidden = s !== k;
  for (const b of document.querySelectorAll(".sec [data-sec]")) b.setAttribute("aria-pressed", b.dataset.sec === s);
  $("btn-help").dataset.guide = SECTIONS[s].help;
  $("btn-calc").dataset.guide = SECTIONS[s].calc;
  document.title = SECTIONS[s].title;
  if (s === "oz") ozRender(); else if (s === "ym") ymRender(); else render();
}
for (const b of document.querySelectorAll(".sec [data-sec]"))
  b.addEventListener("click", () => {
    history.replaceState(null, "", SECTIONS[b.dataset.sec].hash || location.pathname + location.search);
    setSection(b.dataset.sec);
  });
window.addEventListener("hashchange", () => setSection(secByHash()));
