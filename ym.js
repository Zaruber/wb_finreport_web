// Раздел YM: фактическая маржинальность по «Отчёту о платежах» Яндекс Маркета
// (кабинет → Финансы → Финансовые отчёты → По платежам → «О платежах за период», лист «Отчёт о платежах»).
// Каждая строка — транзакция со знаком: платёж покупателя, возврат, баллы за скидку (компенсация Маркета на «Баланс»),
// услуга Маркета, удержанная из платежей, или услуга, списанная баллами с Баланса.
// Выручка = цена продавца = платежи покупателей + баллы; услуги начисляются от неё же (справка Маркета).
// Общие помощники (parseNum, num, fmt, fmt2, taxRate, taxTotals, shares, costWarn, TAX/PERIOD) — из app.js,
// ozKey/ozReadPairs/ozLoaded — из ozon.js.
"use strict";

let YM_ROWS = [];    // транзакции в периоде отчёта: {sku, name, shop, src, kind, svc, qty, sum, bal}
let YM_OUT = [];     // строки прошлых периодов, попавшие в платёжки этого отчёта: {sum}
let YM_DAYS = 0;     // дней в периоде отчёта
let YM_SHOPS = new Set();
const YM_COST = {};  // ваш SKU (нижний регистр) -> себестоимость за штуку
let ymShowOther = false, ymShowTax = false, ymPtsTax = false;
const YM_NOSKU = "— без SKU";

// отменённые заказы и баллы, которые не начислят, — не деньги
const YM_SKIP = /не будет (переведён|удержан|пополнен)/i;

// Статьи услуг по названию услуги (столбец «Название товара … или услуги»). Берётся первое совпадение.
const YM_SVC = [
  ["place", "Размещение", /размещени/],
  ["deliv", "Доставка покупателю", /доставка покупател/],
  ["mile", "Средняя миля", /средн\S* мил/],
  ["back", "Невыкупы и возвраты", /невыкуп|возврат/],
  ["promo", "Продвижение", /буст|полк|продвижен|отзыв|реклам/],
  ["acq", "Приём и перевод платежей", /платеж|платёж|эквайр/],
];
const YM_SVC_KEYS = ["place", "deliv", "mile", "back", "promo", "acq", "other"];

function ymSvc(name) {
  const t = name.toLowerCase();
  for (const [k, , re] of YM_SVC) if (re.test(t)) return k;
  return "other";
}

// источник транзакции → вид строки
function ymKind(src) {
  const s = src.toLowerCase().replace(/ё/g, "е");
  if (/^платеж покупател/.test(s)) return "pay";
  if (/^возврат платежа покупател/.test(s)) return "ret";
  if (/^баллы за скидку|^платеж за скидку/.test(s)) return "pts";
  if (/^возврат баллов|^возврат платежа за скидку/.test(s)) return "ptsRet";
  if (/^оплата услуг/.test(s)) return "svc";        // удержано из платежей покупателей
  if (/совместных акциях/.test(s)) return "svcBal";  // списано баллами с Баланса
  return "misc";                                     // например, выплата расходов покупателю за брак
}

const ymDay = s => {
  const m = String(s ?? "").match(/(\d\d)\.(\d\d)\.(\d{4})/);
  return m ? Date.UTC(m[3], m[2] - 1, m[1]) / 864e5 : NaN;
};

// книга целиком: нужен лист «Отчёт о платежах» и период из «Сводки»
function ymReadBook(file) {
  return file.arrayBuffer().then(buf => {
    const wb = XLSX.read(new Uint8Array(buf), { type: "array", raw: true, codepage: 65001 });
    const sheets = {};
    for (const n of wb.SheetNames)
      sheets[n] = XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, defval: null, raw: true });
    return sheets;
  });
}

function ymParse(sheets) {
  const norm = s => String(s ?? "").toLowerCase().replace(/\s+/g, " ").replace(/ё/g, "е").trim();
  let rows = null, hi = -1;
  for (const r of Object.values(sheets)) {
    const i = r.findIndex((x, j) => j < 20 && x && x.some(c => norm(c) === "источник транзакции"));
    if (i >= 0) { rows = r; hi = i; break; }
  }
  if (!rows) throw new Error("не похоже на «Отчёт о платежах» Маркета: нет столбца «Источник транзакции»");
  const head = rows[hi].map(norm);
  const find = (...names) => head.findIndex(h => names.some(n => h.startsWith(n)));
  const c = {
    shop: find("названия магазинов", "название магазина"), date: find("дата транзакции"),
    sku: find("ваш sku"), name: find("название товара"), qty: find("количество"),
    sum: find("сумма транзакции"), src: find("источник транзакции"), status: find("статус"),
  };
  if (c.sum < 0 || c.src < 0) throw new Error("в отчёте нет столбцов «Сумма транзакции» и «Источник транзакции»");
  // период: «Отчёт о платежах за период: 01.12.2026 - 14.12.2026» в первых строках любого листа
  let from = NaN, to = NaN;
  for (const r of Object.values(sheets)) for (const x of r.slice(0, 5)) {
    const m = String((x || [])[0] ?? "").match(/период\D*(\d\d\.\d\d\.\d{4})\D+(\d\d\.\d\d\.\d{4})/i);
    if (m && isNaN(from)) { from = ymDay(m[1]); to = ymDay(m[2]); }
  }
  const out = [], old = [], bad = [];
  rows.slice(hi + 1).forEach((r, i) => {
    if (!r) return;
    const g = k => c[k] >= 0 ? r[c[k]] : null;
    const src = String(g("src") ?? "").trim(), raw = g("sum");
    if (!src && (raw == null || raw === "")) return;
    const sum = parseNum(raw);
    if (isNaN(sum)) { bad.push(hi + i + 2); return; }
    if (YM_SKIP.test(String(g("status") ?? ""))) return;
    const d = ymDay(g("date"));
    // транзакции до периода отчёта попадают в него только потому, что их выплатили в эти даты
    if (!isNaN(from) && !isNaN(d) && (d < from || d > to)) { old.push({ sum }); return; }
    const kind = ymKind(src), name = String(g("name") ?? "").trim();
    const svcRow = kind === "svc" || kind === "svcBal" || kind === "misc";
    out.push({ sku: ozKey(g("sku")), sku0: String(g("sku") ?? "").trim(), shop: String(g("shop") ?? "").trim(),
               kind, src, name: svcRow ? "" : name, svc: svcRow ? (kind === "misc" ? src : name) : "",
               qty: num(g("qty")), sum });
  });
  const days = isNaN(from) ? 0 : to - from + 1;
  return { rows: out, old, bad, days };
}

function ymBlank(key) {
  const a = { sku: key, name: "", qs: 0, qr: 0, pay: 0, ret: 0, pts: 0, bal: 0, svcAll: 0, types: {} };
  for (const k of YM_SVC_KEYS) a[k] = 0;
  return a;
}

function ymCompute(oFlag, tFlag) {
  const rate = taxRate();
  const A = {}, typeTot = {};
  for (const r of YM_ROWS) {
    const key = r.sku || YM_NOSKU;
    const a = A[key] || (A[key] = ymBlank(r.sku0 || YM_NOSKU));
    if (!a.name && r.name) a.name = r.name;
    const q = Math.abs(r.qty);
    switch (r.kind) {
      case "pay": a.pay += r.sum; a.qs += r.sum < 0 ? -q : q; break;  // корректировка в минус — сторно продажи
      case "ret": a.ret += r.sum; a.qr += r.sum > 0 ? -q : q; break;
      case "pts": case "ptsRet": a.pts += r.sum; break;
      default: {
        const k = ymSvc(r.svc);
        a[k] += r.sum;
        a.svcAll += r.sum;
        if (r.kind === "svcBal") a.bal += r.sum;
        if (k === "other") {
          a.types[r.svc] = (a.types[r.svc] || 0) + r.sum;
          typeTot[r.svc] = (typeTot[r.svc] || 0) + r.sum;
        }
      }
    }
  }
  const types = oFlag ? Object.keys(typeTot).sort((x, y) => Math.abs(typeTot[y]) - Math.abs(typeTot[x])) : [];

  const calc = Object.entries(A).map(([key, a]) => {
    const qty = a.qs - a.qr;
    const rev = a.pay + a.ret + a.pts;  // цена продавца: деньги покупателей и баллы Маркета за его скидку
    const cost = key !== YM_NOSKU ? YM_COST[key] : undefined;
    const cogs = (cost || 0) * qty;
    const net = rev + a.svcAll;          // итого от Маркета: на счёт + на Баланс баллов
    const pre = net - cogs;
    // доход для налога: по умолчанию деньги покупателей и остаток Баланса (он выплачивается премией)
    const ptsLeft = a.pts + a.bal;
    const taxRev = ymPtsTax ? rev : a.pay + a.ret + ptsLeft;
    return { key, a, qty, rev, net, cost, cogs, pre, taxRev };
  });
  const add = k => calc.reduce((t, x) => t + x[k], 0);
  const sumTaxRev = add("taxRev");
  const T = taxTotals(ymPtsTax ? add("rev") : Math.max(sumTaxRev, 0), add("pre"), rate);
  const byRev = shares(calc.map(x => x.taxRev), calc.map(x => x.rev));
  const byBase = INCOME_MODES.includes(TAX.mode) ? byRev
    : shares(calc.map((x, i) => x.pre - (T.nds + T.ins) * byRev[i]), calc.map(x => x.rev));

  let cols = ["Ваш SKU", "Название", "Продаж, шт", "Возвратов, шт", "Выручка", "↳ платежи покупателей",
              "↳ баллы Маркета", "Ср. цена продажи", "Размещение", "Размещение, %", "Доставка покупателю",
              "Средняя миля", "Невыкупы и возвраты", "Логистика, %", "Продвижение", "ДРР, %",
              "Приём и перевод платежей", "Прочие", ...types.map(t => "↳ " + t),
              "Услуги Маркета", "↳ оплачено баллами", "Итого от Маркета", "Себестоимость", "Себестоимость, %"];
  if (rate !== null) cols = cols.concat(["Налог"], tFlag ? ["↳ Налоговая база", "↳ Ставка, %"] : []);
  if (taxIns()) cols.push("Взносы ИП");
  if (taxNds()) cols.push("НДС");
  cols = cols.concat(["Прибыль", "Прибыль на ед.", "Маржа, %", "ROI, %"]);
  const RATIO = new Set(["Ср. цена продажи", "Размещение, %", "Логистика, %", "ДРР, %", "Себестоимость, %",
                         "Прибыль на ед.", "Маржа, %", "ROI, %", "↳ Ставка, %"]);
  const N = 2;  // колонок-подписей слева

  const rows = [], total = {}, miss = [];
  calc.forEach(({ key, a, qty, rev, net, cost, cogs, pre }, i) => {
    const tax = T.tax * byBase[i], base = T.base * byBase[i], ins = T.ins * byRev[i], nds = T.nds * byRev[i];
    const profit = pre - tax - ins - nds;
    const pct = v => rev ? v / rev * 100 : null;
    const v = {
      "Продаж, шт": a.qs, "Возвратов, шт": a.qr, "Выручка": rev, "↳ платежи покупателей": a.pay + a.ret,
      "↳ баллы Маркета": a.pts, "Ср. цена продажи": qty ? rev / qty : null,
      "Размещение": -a.place, "Размещение, %": pct(-a.place), "Доставка покупателю": -a.deliv,
      "Средняя миля": -a.mile, "Невыкупы и возвраты": -a.back, "Логистика, %": pct(-(a.deliv + a.mile + a.back)),
      "Продвижение": -a.promo, "ДРР, %": pct(-a.promo), "Приём и перевод платежей": -a.acq,
      "Прочие": -a.other, "Услуги Маркета": -a.svcAll, "↳ оплачено баллами": -a.bal, "Итого от Маркета": net,
      "Себестоимость": cogs, "Себестоимость, %": pct(cogs),
      "Налог": tax, "↳ Налоговая база": base, "↳ Ставка, %": rate, "Взносы ИП": ins, "НДС": nds,
      "Прибыль": profit, "Прибыль на ед.": qty ? profit / qty : null, "Маржа, %": pct(profit),
      "ROI, %": cogs - a.promo > 0 ? profit / (cogs - a.promo) * 100 : null,
    };
    for (const t of types) v["↳ " + t] = -(a.types[t] || 0);
    const vals = cols.slice(N).map(c => v[c]);
    cols.slice(N).forEach((c, j) => { if (!RATIO.has(c)) total[c] = (total[c] || 0) + (vals[j] || 0); });
    const row = [a.sku, a.name, ...vals];
    if (Object.keys(YM_COST).length && qty && key !== YM_NOSKU && cost === undefined) {
      row.noCost = true;
      miss.push({ key: a.sku, art: "", qty, rev });
    }
    rows.push(row);
  });
  const t = k => total[k] || 0;
  const tRev = t("Выручка"), tQty = t("Продаж, шт") - t("Возвратов, шт");
  const tP = x => tRev ? x / tRev * 100 : null;
  const roiBase = t("Себестоимость") + t("Продвижение");
  const foot = ["ИТОГО", "", ...cols.slice(N).map(c =>
    c === "↳ Ставка, %" ? rate :
    c === "Ср. цена продажи" ? (tQty ? tRev / tQty : null) :
    c === "Размещение, %" ? tP(t("Размещение")) :
    c === "Логистика, %" ? tP(t("Доставка покупателю") + t("Средняя миля") + t("Невыкупы и возвраты")) :
    c === "ДРР, %" ? tP(t("Продвижение")) :
    c === "Себестоимость, %" ? tP(t("Себестоимость")) :
    c === "Прибыль на ед." ? (tQty ? t("Прибыль") / tQty : null) :
    c === "Маржа, %" ? tP(t("Прибыль")) :
    c === "ROI, %" ? (roiBase > 0 ? t("Прибыль") / roiBase * 100 : null) :
    t(c))];
  return { cols, rows, foot, rate, T, total, miss, N };
}

// ---------- вывод ----------

function ymSummary({ total, rate, T }) {
  const t = k => total[k] || 0;
  const sumKind = (...k) => YM_ROWS.reduce((s, r) => s + (k.includes(r.kind) ? r.sum : 0), 0);
  const svcKind = k => YM_ROWS.reduce((s, r) => s + (r.kind === k ? r.sum : 0), 0);
  const cash = sumKind("pay", "ret") + svcKind("svc") + svcKind("misc");
  const bal = sumKind("pts", "ptsRet") + svcKind("svcBal");
  const mkt = [["Платежи покупателей", sumKind("pay")], ["Возвраты платежей", sumKind("ret")],
               ["Баллы Маркета за скидки", sumKind("pts", "ptsRet")],
               ["Размещение", -t("Размещение")], ["Доставка покупателю", -t("Доставка покупателю")],
               ["Средняя миля", -t("Средняя миля")], ["Невыкупы и возвраты", -t("Невыкупы и возвраты")],
               ["Продвижение", -t("Продвижение")], ["Приём и перевод платежей", -t("Приём и перевод платежей")],
               ["Прочие", -t("Прочие")]];
  const own = [["Итого от Маркета", t("Итого от Маркета")], ["Себестоимость", -t("Себестоимость")]];
  if (rate !== null) own.push(["Налог", -T.tax]);
  if (taxIns()) own.push(["Взносы ИП", -T.ins]);
  if (taxNds()) own.push(["НДС", -T.nds]);
  const keep = list => list.filter((x, i) => !i || Math.abs(x[1]) >= 0.005 || x[0] === "Себестоимость");
  return [
    { items: keep(mkt), total: ["Итого от Маркета", t("Итого от Маркета")],
      notes: [["из них на счёт", cash], ["на Баланс баллов", bal]] },
    { items: keep(own), total: ["Прибыль", t("Прибыль")] },
  ];
}

function ymRenderSummary(data) {
  const box = $("ym-summary");
  box.textContent = "";
  const cell = (sign, label, v, cls) => {
    const d = document.createElement("div"), l = document.createElement("small"), b = document.createElement("span");
    if (cls) d.className = cls;
    l.textContent = label;
    b.textContent = sign + fmt2(v);
    d.append(l, b);
    return d;
  };
  for (const { items, total, notes } of ymSummary(data)) {
    const row = document.createElement("div");
    row.className = "calc";
    items.forEach(([l, v], i) => row.append(cell(i ? (v > 0 ? "+ " : "− ") : v < 0 ? "−" : "", l, v)));
    const neg = total[1] < -0.005;
    row.append(cell(neg ? "= −" : "= ", total[0], total[1], neg ? "total neg" : "total"));
    for (const [l, v] of notes || []) row.append(cell(v < 0 ? "−" : "", l, v, "note"));
    box.append(row);
  }
  if (YM_OUT.length) {
    const w = document.createElement("div");
    w.className = "warn-text";
    const s = YM_OUT.reduce((x, r) => x + r.sum, 0);
    w.textContent = `Не учтены транзакции прошлых периодов (строк: ${YM_OUT.length}, на ${fmt2(s)} ₽): они попали в отчёт, `
      + "потому что их выплатили в эти даты. Они относятся к прошлому периоду и считаются в отчёте за него.";
    box.append(w);
  }
  costWarn(box, data.miss, "SKU", "ваш SKU точно как в отчёте");
}

const YM_HINTS = {
  "Выручка": "Цена продавца: платежи покупателей минус возвраты плюс баллы Маркета за скидки по совместным акциям. От неё Маркет считает свои услуги.",
  "↳ баллы Маркета": "Компенсация скидки покупателю: Маркет начисляет её баллами на Баланс, ими оплачиваются размещение, буст и средняя миля.",
  "Услуги Маркета": "Все услуги по товару: и удержанные из платежей, и оплаченные баллами с Баланса.",
  "↳ оплачено баллами": "Часть услуг, оплаченная баллами Маркета (источник «Скидка за участие в совместных акциях»). Уже входит в «Услуги Маркета».",
  "Итого от Маркета": "Выручка минус услуги Маркета = деньги на счёт + остаток баллов на Балансе (выплачивается премией в конце месяца).",
  "Размещение": "Плата за размещение товарных предложений: % от цены продавца по тарифу категории (с подпиской — сниженный).",
  "Невыкупы и возвраты": "Доставка невыкупов и возвратов обратно на склад.",
  "Продвижение": "Буст продаж, полки, отзывы за баллы.",
  "Приём и перевод платежей": "Приём платежа (0,12 ₽ за SKU в заказе) и перевод платежа (1,6–3,3% по графику выплат).",
  "Налог": "От общего итога. На УСН «Доходы» база — деньги покупателей и остаток Баланса; баллы, ушедшие на услуги, — скидка на услуги, а не доход.",
};

let ymGrid = null;
function ymColDefs(cols, N) {
  return cols.map((c, i) => {
    const d = { headerName: c, colId: "c" + i, valueGetter: p => p.data[i], headerTooltip: YM_HINTS[c] || c };
    if (i < N) {
      d.pinned = i === 0 ? "left" : null;
      d.width = [150, 240][i];
      if (i === 1) d.tooltipValueGetter = p => p.value;
      return d;
    }
    d.type = "rightAligned";
    d.width = c.startsWith("↳") || c === "Итого от Маркета" || c === "Приём и перевод платежей" ? 130 : 105;
    if (c === "Выручка") d.sort = "desc";
    if (c === "Себестоимость") d.cellClassRules = { "no-cost": p => !!(p.data && p.data.noCost) };
    if (c === "↳ Ставка, %") d.valueFormatter = p => p.value == null ? "" : String(p.value);
    else if (c.endsWith("%")) d.valueFormatter = p => p.value == null ? "" : p.value.toFixed(1);
    else if (c === "Себестоимость") d.valueFormatter = p => p.data && p.data.noCost ? "нет" : fmt(p.value);
    else d.valueFormatter = p => fmt(p.value);
    return d;
  });
}

function ymRender() {
  const has = YM_ROWS.length > 0;
  $("ym-grid").hidden = !has;
  $("ym-toolbar").hidden = !has;
  $("ym-summary").hidden = !has;
  $("ym-empty").hidden = has;
  const rate = taxRate();
  $("ym-tax-toggle").hidden = rate === null;
  $("ym-lnk-other").textContent = ymShowOther ? "[свернуть]" : "[раскрыть]";
  $("ym-lnk-tax").textContent = ymShowTax ? "[свернуть]" : "[раскрыть]";
  $("ym-tax-now").textContent = TAX.mode
    ? `Сейчас: ${TAX.mode}, ${rate !== null ? rate + "%" : "налог не учитывается"}${taxExtras()}` : "";
  if (!has) return;
  const data = ymCompute(ymShowOther, ymShowTax);
  ymRenderSummary(data);
  if (!ymGrid) ymGrid = agGrid.createGrid($("ym-grid"), {
    columnDefs: [], rowData: [],
    defaultColDef: { sortable: true, resizable: true, suppressMovable: true },
    suppressCellFocus: true, animateRows: false, enableCellTextSelection: true, tooltipShowDelay: 300,
  });
  const n = data.rows.length;
  ymGrid.setGridOption("domLayout", n <= 25 ? "autoHeight" : "normal");
  $("ym-grid").style.height = n <= 25 ? "auto" : "65vh";
  ymGrid.setGridOption("columnDefs", ymColDefs(data.cols, data.N));
  ymGrid.setGridOption("rowData", data.rows);
  ymGrid.setGridOption("pinnedTopRowData", [data.foot]);
}

function ymExport() {
  const { cols, rows, foot, N } = ymCompute(ymShowOther, ymShowTax);
  const x = (c, v) => v == null || v === "" ? "" : c.endsWith("%") ? Math.round(v * 10) / 10 : Math.round(v * 100) / 100;
  const aoa = [cols, ...[foot, ...rows].map(r => [...r.slice(0, N), ...cols.slice(N).map((c, i) => x(c, r[i + N]))])];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), "По SKU");
  XLSX.writeFile(wb, "ym_finreport.xlsx");
}

// ---------- загрузка файлов ----------

$("ym-f-report").addEventListener("change", e => {
  const files = [...e.target.files];
  if (!files.length) return;
  Promise.all(files.map(f => ymReadBook(f).then(ymParse))).then(list => {
    YM_ROWS = list.flatMap(x => x.rows);
    YM_OUT = list.flatMap(x => x.old);
    YM_DAYS = list.reduce((t, x) => t + x.days, 0);
    YM_SHOPS = new Set(YM_ROWS.map(r => r.shop).filter(Boolean));
    PERIOD = { days: "", ndsIn: "" };
    const skus = new Set(YM_ROWS.map(r => r.sku).filter(Boolean)).size;
    ozLoaded("ym-s-report", `${YM_ROWS.length} транзакций, ${skus} SKU`
      + (YM_SHOPS.size > 1 ? `, магазинов: ${YM_SHOPS.size}` : "")
      + (files.length > 1 ? ` из ${files.length} файлов` : ""), list.flatMap(x => x.bad), "");
    $("ym-s-report").firstChild.textContent = $("ym-s-report").firstChild.textContent.trimEnd();
  }).catch(err => alert("Ошибка: " + err.message)).finally(() => { e.target.value = ""; ymRender(); });
});

$("ym-f-cost").addEventListener("change", e => {
  const f = e.target.files[0];
  if (!f) return;
  ozReadRows(f).then(rows => {
    for (const k of Object.keys(YM_COST)) delete YM_COST[k];
    const { items, bad } = ozReadPairs(rows);
    for (const [k, v] of items) if (v) YM_COST[k] = v;
    ozLoaded("ym-s-cost", Object.keys(YM_COST).length, bad);
  }).catch(err => alert("Ошибка: " + err.message)).finally(() => { e.target.value = ""; ymRender(); });
});

$("ym-btn-tax").addEventListener("click", () => $("btn-tax").click());
$("ym-pts-tax").addEventListener("change", e => { ymPtsTax = e.target.checked; ymRender(); });
$("ym-lnk-other").addEventListener("click", e => { e.preventDefault(); ymShowOther = !ymShowOther; ymRender(); });
$("ym-lnk-tax").addEventListener("click", e => { e.preventDefault(); ymShowTax = !ymShowTax; ymRender(); });
$("ym-lnk-export").addEventListener("click", e => { e.preventDefault(); ymExport(); });

setSection(secByHash());
