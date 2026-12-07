import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";

const HOST = process.env.HOST ?? "0.0.0.0";
const PORT = Number(process.env.PORT ?? 8766);
const ACCESS_PASSWORD = process.env.WORKBENCH_ACCESS_PASSWORD;
const ACCESS_COOKIE = `workbench_access=${randomBytes(32).toString("hex")}`;
const TZ_OFFSET_MS = 8 * 3600_000;
const WIND_HOME = "https://www.windindices.com/";
const WIND_API = new URL("indicesWebsite/api/", WIND_HOME);
const WIND_PARAMS = { indexId: "881001.WI", lan: "cn" };
const assets = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/research", ["research.html", "text/html; charset=utf-8"]],
  ["/valuation", ["valuation.html", "text/html; charset=utf-8"]],
  ["/valuation.js", ["valuation.js", "text/javascript; charset=utf-8"]],
  ["/inflow", ["inflow.html", "text/html; charset=utf-8"]],
  ["/inflow.js", ["inflow.js", "text/javascript; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/chart.js", ["chart.js", "text/javascript; charset=utf-8"]],
  ["/research.js", ["research.js", "text/javascript; charset=utf-8"]],
  ["/data/519-vs-924.json", ["data/519-vs-924.json", "application/json; charset=utf-8"]],
  ["/data/hk-equity-research.json", ["data/hk_equity_research_2026-12-05.json", "application/json; charset=utf-8"]],
  ["/data/etf-index-map.json", ["data/etf-index-map.json", "application/json; charset=utf-8"]],
]);
let pendingRefresh;

async function readWind(path, params) {
  const url = new URL(path, WIND_API);
  url.search = new URLSearchParams({ ...WIND_PARAMS, ...params });
  const response = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0", Referer: WIND_HOME, Accept: "application/json" },
    signal: AbortSignal.timeout(7000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const payload = await response.json();
  return payload.Result;
}

function price(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) throw new Error("行情点位无效");
  return number;
}

function isoDate(value) {
  const raw = String(value);
  const date = /^\d{8}$/.test(raw)
    ? `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`
    : raw;
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new Error("交易日无效");
  }
  return date;
}

async function windDaily() {
  const { data } = await readWind("Kline", { period: "1Y" });
  const rows = data.map((row) => [isoDate(row.tradeDate), price(row.close)])
    .sort(([a], [b]) => a.localeCompare(b));
  if (!rows.length || new Set(rows.map(([day]) => day)).size !== rows.length) {
    throw new Error("日线为空或交易日重复");
  }
  return rows;
}

async function windIntraday() {
  const { tradeDate, tradeTime, newPrice } = await readWind("intraday");
  const timestamp = Number(tradeDate.at(-1));
  const rawTime = String(tradeTime.at(-1)).padStart(6, "0");
  if (!Number.isFinite(timestamp) || !/^(?:[01]\d|2[0-3])[0-5]\d[0-5]\d$/.test(rawTime)) {
    throw new Error("盘中行情时间无效");
  }
  const day = new Date(timestamp + TZ_OFFSET_MS).toISOString().slice(0, 10);
  const time = `${rawTime.slice(0, 2)}:${rawTime.slice(2, 4)}:${rawTime.slice(4, 6)}`;
  return [day, time, price(newPrice.at(-1))];
}

async function fetchWind() {
  const [daily, intraday] = await Promise.allSettled([windDaily(), windIntraday()]);
  if (daily.status === "rejected") console.warn("万得全 A 日线请求失败", daily.reason.message);
  if (intraday.status === "rejected") console.warn("万得全 A 盘中报价请求失败", intraday.reason.message);

  const checkedAt = `${new Date(Date.now() + TZ_OFFSET_MS).toISOString().slice(0, 19)}+08:00`;
  const [today, time] = checkedAt.split("T");
  const windDailyRows = daily.status === "fulfilled"
    ? daily.value.filter(([day]) => day < today || (day === today && time >= "15:00:00"))
    : null;
  const data = {
    windDaily: windDailyRows?.length ? windDailyRows : null,
    windQuote: intraday.status === "fulfilled" ? intraday.value : null,
    checkedAt,
  };
  return {
    status: data.windDaily || data.windQuote ? 200 : 502,
    body: JSON.stringify(data),
  };
}

// ---------------------------------------------------------------- 估值
// 数据源：蛋卷基金（估值快照 + PE/PB 历史，周频）、腾讯财经（指数日线）。
// 两者均为公开免费接口，无需 Key；中证官网仅用于点位校验，不参与计算。
const VALUATION_INDICES = [
  { name: "沪深300", dj: "SH000300", tx: "sh000300", note: "大盘蓝筹" },
  { name: "中证500", dj: "SH000905", tx: "sh000905", note: "中盘成长" },
  { name: "创业板指", dj: "SZ399006", tx: "sz399006", note: "深市成长" },
  { name: "科创50", dj: "SH000688", tx: "sh000688", note: "硬科技" },
  { name: "恒生指数", dj: "HKHSI", tx: "hkHSI", note: "港股大盘" },
  { name: "恒生科技", dj: "HKHSTECH", tx: "hkHSTECH", note: "港股科技" },
];
const DJ_HOME = "https://danjuanfunds.com/";
const PRICE_LOOKBACK_YEARS = 20;
const TENCENT_PAGE_SIZE = 1200;
const VALUATION_TTL_MS = 5 * 60_000;
const VALUATION_REFRESH_INTERVAL_MS = 60 * 60_000;
const VALUATION_SNAPSHOT = new URL("data/valuation-snapshot.json", import.meta.url);
// 随包文件只读，运行时快照写到临时目录
const VALUATION_CACHE_DIR = process.env.TMPDIR ?? "/tmp";
const VALUATION_SNAPSHOT_CACHE = join(VALUATION_CACHE_DIR, "market-workbench-valuation-snapshot.json");
const VALUATION_SNAPSHOT_TEMP = `${VALUATION_SNAPSHOT_CACHE}.${process.pid}.tmp`;
let valuationSnapshot = await readFile(VALUATION_SNAPSHOT_CACHE, "utf8")
  .catch(() => readFile(VALUATION_SNAPSHOT, "utf8"))
  .then((body) => {
    const snapshot = JSON.parse(body);
    for (const index of snapshot.indices) {
      index.pePercentile5 = percentileOf(index.peHist, index.pe, 5);
    }
    return JSON.stringify(snapshot);
  })
  .catch((error) => {
    if (error.code !== "ENOENT") console.warn("读取本地估值快照失败", error.message);
  });
let valuationCache;
let valuationPending;

async function getJson(url, referer, timeout = 15_000) {
  const headers = { "User-Agent": "Mozilla/5.0", Accept: "application/json" };
  if (referer) headers.Referer = referer;
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(timeout) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function isoDay(timestamp) {
  return new Date(Number(timestamp) + TZ_OFFSET_MS).toISOString().slice(0, 10);
}

function shiftYear(day, years) {
  const date = new Date(`${day}T00:00:00Z`);
  const target = new Date(Date.UTC(date.getUTCFullYear() - years, date.getUTCMonth(), date.getUTCDate()));
  if (target.getUTCMonth() !== date.getUTCMonth()) target.setUTCDate(0);   // 2 月 29 日回退
  return target.toISOString().slice(0, 10);
}

// 严格小于当前值的样本占比；窗口 (D−N年, D]
function percentileOf(series, current, years) {
  if (!series.length || !Number.isFinite(current) || current <= 0) return null;
  const asOf = series.at(-1)[0];
  const start = shiftYear(asOf, years);
  const values = series
    .filter(([day, value]) => day > start && day <= asOf && Number.isFinite(value) && value > 0)
    .map(([, value]) => value);
  if (values.length < 20) return null;
  return Math.round((values.filter((value) => value < current).length / values.length) * 10_000) / 100;
}

function valuationZone(percentile) {
  if (!Number.isFinite(percentile)) return { tag: "—", level: "na" };
  if (percentile <= 10) return { tag: "极低", level: "xl" };
  if (percentile <= 20) return { tag: "低", level: "l" };
  if (percentile <= 30) return { tag: "偏低", level: "lm" };
  if (percentile < 70) return { tag: "中间", level: "mid" };
  if (percentile < 90) return { tag: "偏高", level: "h" };
  return { tag: "极高", level: "xh" };
}

async function danjuanHistory(code, kind) {
  const url = `${DJ_HOME}djapi/index_eva/${kind}_history/${code}?day=all`;
  const payload = await getJson(url, DJ_HOME);
  const data = payload?.data ?? {};
  const series = (data[`index_eva_${kind}_growths`] ?? [])
    .map((row) => [isoDay(row.ts), Number(row[kind])])
    .filter(([day, value]) => /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(value) && value > 0)
    .sort(([a], [b]) => a.localeCompare(b));
  const lines = (data.horizontal_lines ?? [])
    // 简称：30分位值 → 30分、中位值 → 中位；右侧空间窄，长标签会互相压叠
    .map((line) => ({
      name: String(line.line_name).replace("分位值", "分").replace("中位值", "中位"),
      value: Number(line.line_value),
    }))
    .filter((line) => Number.isFinite(line.value));
  return { series, lines };
}

async function tencentKlinePage(symbol, through = "") {
  const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${symbol},day,,${through},${TENCENT_PAGE_SIZE},qfq`;
  const payload = await getJson(url);
  if (payload?.code !== 0) throw new Error(payload?.msg ?? "腾讯接口异常");
  const node = payload.data?.[symbol];
  const rows = node?.day ?? node?.qfqday ?? [];
  return rows
    .map((row) => [row[0], Number(row[2])])
    .filter(([day, close]) => /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(close) && close > 0);
}

async function tencentKline(symbol, saved = []) {
  const latest = await tencentKlinePage(symbol);
  if (!latest.length) throw new Error("腾讯指数日线为空");
  const lastDay = latest.at(-1)[0];
  const cutoff = shiftYear(lastDay, PRICE_LOOKBACK_YEARS);
  const firstDay = latest[0][0];
  if (saved.length && saved.at(-1)[0] > lastDay) throw new Error("腾讯指数日线日期早于本地快照");
  if (saved.length && saved.at(-1)[0] >= firstDay) {
    return [...saved.filter(([day]) => day >= cutoff && day < firstDay), ...latest];
  }

  let prices = latest;
  while (prices[0][0] > cutoff) {
    const through = prices[0][0];
    const older = await tencentKlinePage(symbol, through);
    if (older.at(-1)?.[0] !== through) throw new Error(`腾讯指数日线在 ${through} 无法拼接`);
    prices = [...older.slice(0, -1), ...prices];
    if (older.length < TENCENT_PAGE_SIZE) break;
  }
  return prices.filter(([day]) => day >= cutoff);
}

async function fetchValuationIndex(index, snapshot, savedPrices) {
  const [kline, pe, pb] = await Promise.allSettled([
    tencentKline(index.tx, savedPrices),
    danjuanHistory(index.dj, "pe"),
    danjuanHistory(index.dj, "pb"),
  ]);
  if (kline.status === "rejected") console.warn(`估值 ${index.name} 日线失败`, kline.reason.message);
  if (pe.status === "rejected") console.warn(`估值 ${index.name} PE 失败`, pe.reason.message);
  if (pb.status === "rejected") console.warn(`估值 ${index.name} PB 失败`, pb.reason.message);

  const quote = kline.status === "fulfilled" ? kline.value : [];
  const peData = pe.status === "fulfilled" ? pe.value : { series: [], lines: [] };
  const pbData = pb.status === "fulfilled" ? pb.value : { series: [], lines: [] };
  const meta = snapshot.get(index.dj) ?? {};
  const price = quote.at(-1)?.[1] ?? null;
  const previous = quote.at(-2)?.[1] ?? null;
  const peValue = Number(meta.pe) > 0 ? Number(meta.pe) : null;
  const pbValue = Number(meta.pb) > 0 ? Number(meta.pb) : null;
  const pePercentile = percentileOf(peData.series, peValue, 10);
  const pbPercentile = percentileOf(pbData.series, pbValue, 10);
  const spanDays = peData.series.length
    ? (Date.parse(peData.series.at(-1)[0]) - Date.parse(peData.series[0][0])) / 31_557_600_000
    : 0;

  return {
    name: index.name,
    code: index.dj,
    note: index.note,
    price,
    changePct: Number.isFinite(price) && Number.isFinite(previous) && previous > 0
      ? Math.round((price / previous - 1) * 10_000) / 100
      : null,
    priceDate: quote.at(-1)?.[0] ?? null,
    pe: peValue,
    pb: pbValue,
    roe: Number(meta.roe) > 0 ? Math.round(Number(meta.roe) * 10_000) / 100 : null,
    dividend: Number(meta.yeild) > 0 ? Math.round(Number(meta.yeild) * 10_000) / 100 : null,
    pePercentile5: percentileOf(peData.series, peValue, 5),
    pePercentile,
    pePercentileVendor: Number.isFinite(Number(meta.pe_percentile))
      ? Math.round(Number(meta.pe_percentile) * 10_000) / 100
      : null,
    pbPercentile,
    pbPercentileVendor: Number.isFinite(Number(meta.pb_percentile))
      ? Math.round(Number(meta.pb_percentile) * 10_000) / 100
      : null,
    zone: valuationZone(pePercentile),
    peHist: peData.series,
    peLines: peData.lines,
    pbHist: pbData.series,
    pbLines: pbData.lines,
    kline: quote,
    historyYears: Math.round(spanDays * 10) / 10,
  };
}

async function fetchValuation() {
  const checkedAt = `${new Date(Date.now() + TZ_OFFSET_MS).toISOString().slice(0, 19)}+08:00`;
  const snapshotPayload = await getJson(`${DJ_HOME}djapi/index_eva/dj`, DJ_HOME);
  const items = snapshotPayload?.data?.items ?? [];
  if (!items.length) throw new Error("估值快照为空");
  const snapshot = new Map(items.map((item) => [item.index_code, item]));

  const saved = valuationSnapshot ? JSON.parse(valuationSnapshot) : null;
  const savedPrices = new Map(saved?.priceLookbackYears === PRICE_LOOKBACK_YEARS
    ? saved.indices.map((index) => [index.code, index.kline]) : []);
  const indices = await Promise.all(VALUATION_INDICES.map((index) => fetchValuationIndex(index, snapshot, savedPrices.get(index.dj))));
  const dates = indices.map((index) => index.priceDate).filter(Boolean).sort();
  const payload = {
    checkedAt,
    tradeDate: dates.at(-1) ?? null,
    priceLookbackYears: PRICE_LOOKBACK_YEARS,
    indices,
  };
  const body = JSON.stringify(payload);
  const complete = indices.every((index) => index.pe !== null && index.pb !== null
    && index.peHist.length && index.pbHist.length && index.kline.length);
  const result = { status: indices.some((index) => index.price) ? 200 : 502, body, complete };
  if (complete) {
    try {
      await mkdir(VALUATION_CACHE_DIR, { recursive: true });
      await writeFile(VALUATION_SNAPSHOT_TEMP, body);
      await rename(VALUATION_SNAPSHOT_TEMP, VALUATION_SNAPSHOT_CACHE);
      valuationSnapshot = body;
    } catch (error) {
      console.warn("保存本地估值快照失败", error.message);
    }
    valuationCache = { at: Date.now(), ...result };
  }
  return result;
}

function refreshValuation() {
  valuationPending ??= fetchValuation().finally(() => { valuationPending = undefined; });
  return valuationPending;
}

function refreshValuationInBackground() {
  refreshValuation().catch((error) => console.warn("估值自动刷新失败", error.message));
}

// ---------------------------------------------------------------- 宽基流入
// 数据源：上交所 / 深交所 ETF 份额日报（万份）、新浪财经 ETF 日线（不复权收盘价）。
// 净流入 = Σ（当日场内份额 − 上一交易日场内份额）× 当日收盘价 ÷ 1e8，单位亿元。
// 份额是交易所披露的场内总份额，因此口径为「申赎资金」，与二级市场主动买卖不同。
const INFLOW_DAYS = 25;
const INFLOW_TTL_MS = 30 * 60_000;
const INFLOW_CONCURRENCY = 2;
const INFLOW_SNAPSHOT = new URL("data/inflow-snapshot.json", import.meta.url);
const INFLOW_SNAPSHOT_CACHE = join(VALUATION_CACHE_DIR, "market-workbench-inflow-snapshot.json");
const INFLOW_INDEX_MAP = new URL("data/etf-index-map.json", import.meta.url);
const SZSE_REFERER = "https://www.szse.cn/market/fund/volume/etf/index.html";
// 合计口径：下列宽基指数下所有 ETF 的净流入之和（每只 ETF 只归入一个指数，不重复计算）
const INFLOW_BROAD = [
  "000300", "000905", "000852", "000688", "399006",
  "000016", "000510", "932000", "399673", "000698", "399330", "000906", "000903", "930050",
];
const INFLOW_COLUMNS = [
  { key: "total", name: "合计", indexes: INFLOW_BROAD },
  { key: "hs300", name: "沪深300", indexes: ["000300"] },
  { key: "zz500", name: "中证500", indexes: ["000905"] },
  { key: "zz1000", name: "中证1000", indexes: ["000852"] },
  { key: "kc50", name: "科创50", indexes: ["000688"] },
  { key: "cyb", name: "创业板指", indexes: ["399006"] },
];
// 交易所列表查不到标的指数时用简称兜底，只处理能唯一对应的宽基
const INFLOW_NAME_RULES = [
  { index: "000688", test: /科创\s*50|科创板\s*50|科创五零/ },
  { index: "399006", test: /^创业板(指|ETF)/ },
  { index: "000300", test: /^(沪深)?300(ETF|基金)?$|^沪深300|^HS300/ },
  { index: "000905", test: /^中证500|^500(ETF|基金)?$|^ZZ500/ },
  { index: "000852", test: /^中证1000|^1000(ETF|基金)?$|^ZZ1000/ },
];
let inflowIndexMap;
let inflowSnapshot = await readFile(INFLOW_SNAPSHOT_CACHE, "utf8")
  .catch(() => readFile(INFLOW_SNAPSHOT, "utf8"))
  .catch((error) => {
    if (error.code !== "ENOENT") console.warn("读取本地流入快照失败", error.message);
  });
let inflowCache;
let inflowPending;

async function loadIndexMap() {
  if (inflowIndexMap) return inflowIndexMap;
  const map = JSON.parse(await readFile(INFLOW_INDEX_MAP, "utf8"));
  inflowIndexMap = new Map(Object.entries(map.codes));
  return inflowIndexMap;
}

function classifyEtf(code, name) {
  const mapped = inflowIndexMap.get(code);
  if (mapped) return mapped;
  if (!name) return null;
  for (const rule of INFLOW_NAME_RULES) if (rule.test.test(name)) return rule.index;
  return null;
}

function etfSymbol(code) {
  return (code.startsWith("5") ? "sh" : "sz") + code;
}

async function sseShareMap(day) {
  const url = `https://query.sse.com.cn/commonQuery.do?${new URLSearchParams({
    isPagination: "true", "pageHelp.pageSize": "2000", "pageHelp.pageNo": "1",
    "pageHelp.beginPage": "1", "pageHelp.cacheSize": "1", "pageHelp.endPage": "1",
    sqlId: "COMMON_SSE_ZQPZ_ETFZL_XXPL_ETFGM_SEARCH_L", STAT_DATE: day,
  })}`;
  const payload = await getJson(url, "https://www.sse.com.cn/");
  const rows = payload?.pageHelp?.data ?? [];
  if (!rows.length) throw new Error(`上交所 ${day} 无份额数据`);
  // TOT_VOL 单位万份
  return new Map(rows.map((row) => [row.SEC_CODE, { name: row.SEC_NAME, shares: Number(row.TOT_VOL) * 1e4 }]));
}

async function getBuffer(url, referer, timeout = 90_000) {
  const headers = { "User-Agent": "Mozilla/5.0", Accept: "*/*" };
  if (referer) headers.Referer = referer;
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(timeout) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

function readZipEntries(buffer) {
  // 从中央目录读取，兼容带 data descriptor 的写入器
  let eocd = -1;
  for (let i = buffer.length - 22; i >= 0 && i > buffer.length - 66_000; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("不是有效的 zip/xlsx");
  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  const files = new Map();
  for (let n = 0; n < count; n += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString("utf8", offset + 46, offset + 46 + nameLength);
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localNameLength + localExtraLength;
    const raw = buffer.subarray(start, start + compressedSize);
    files.set(name, method === 0 ? raw : inflateRawSync(raw));
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return files;
}

function decodeXml(text) {
  return text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/g, "&");
}

function columnIndex(reference) {
  const letters = /^[A-Z]+/.exec(reference)?.[0] ?? "";
  let index = 0;
  for (const letter of letters) index = index * 26 + (letter.charCodeAt(0) - 64);
  return index - 1;
}

/** 极简 xlsx 读取：只取第一个工作表，够解析交易所导出的表格 */
function parseXlsx(buffer) {
  const files = readZipEntries(buffer);
  const sheet = files.get("xl/worksheets/sheet1.xml");
  if (!sheet) throw new Error("xlsx 缺少工作表");
  const shared = [];
  const sharedXml = files.get("xl/sharedStrings.xml")?.toString("utf8") ?? "";
  for (const item of sharedXml.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
    shared.push(decodeXml([...item[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((match) => match[1]).join("")));
  }
  const rows = [];
  for (const row of sheet.toString("utf8").matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
    const cells = [];
    for (const cell of row[1].matchAll(/<c([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cell[1] ?? "";
      const body = cell[2] ?? "";
      const type = /t="([^"]+)"/.exec(attrs)?.[1];
      const ref = /r="([A-Z]+\d+)"/.exec(attrs)?.[1];
      let value = "";
      if (type === "s") {
        const index = /<v>(\d+)<\/v>/.exec(body)?.[1];
        value = index === undefined ? "" : shared[Number(index)] ?? "";
      } else if (type === "inlineStr") {
        value = decodeXml(/<t[^>]*>([\s\S]*?)<\/t>/.exec(body)?.[1] ?? "");
      } else {
        value = decodeXml(/<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? "");
      }
      cells[ref ? columnIndex(ref) : cells.length] = value;
    }
    rows.push(cells);
  }
  return rows;
}

// Excel 序列号 → 日期（1900 体系，含闰年 bug 的偏移）
function excelDay(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 20_000 || number > 80_000) return "";
  return new Date(Date.UTC(1899, 11, 30) + number * 86_400_000).toISOString().slice(0, 10);
}

/**
 * 深交所「基金规模」列的计量单位随报表版本变化（有的版本按「份」，有的按「万份」），
 * 用当日全表份额的中位数判断：中位数在亿级说明单位已是「份」，在万级则需 ×1e4。
 * 上交所 TOT_VOL 固定为万份，不走这里。
 */
function szseScale(samples) {
  const sorted = samples.filter((value) => value > 0).sort((a, b) => a - b);
  if (!sorted.length) return 1;
  const median = sorted[Math.floor(sorted.length / 2)];
  return median > 1e7 ? 1 : 1e4;
}

/** 深交所「基金规模」整段导出：一次拿回区间内所有 ETF 的每日份额 */
async function szseShareHistory(start, end) {
  const url = `https://www.szse.cn/api/report/ShowReport?${new URLSearchParams({
    SHOWTYPE: "xlsx", CATALOGID: "scsj_fund_jjgm", TABKEY: "tab1", jjlb: "ETF",
    txtStart: start, txtEnd: end,
  })}`;
  const buffer = await getBuffer(url, SZSE_REFERER);
  if (buffer.subarray(0, 2).toString("latin1") !== "PK") throw new Error("深交所未返回 xlsx");
  const rows = parseXlsx(buffer);
  const header = rows[0] ?? [];
  const dateAt = header.findIndex((cell) => String(cell).includes("日期"));
  const codeAt = header.findIndex((cell) => String(cell).includes("代码"));
  const nameAt = header.findIndex((cell) => String(cell).includes("简称"));
  const sizeAt = header.findIndex((cell) => String(cell).includes("规模"));
  if (dateAt < 0 || codeAt < 0 || sizeAt < 0) throw new Error("深交所 xlsx 表头异常");

  const parsed = [];
  for (const row of rows.slice(1)) {
    const rawDay = String(row[dateAt] ?? "").trim();
    const day = /^\d{4}-\d{2}-\d{2}$/.test(rawDay) ? rawDay : excelDay(rawDay);
    const code = String(row[codeAt] ?? "").trim();
    const shares = Number(String(row[sizeAt] ?? "").replace(/,/g, ""));
    if (!day || !code || !Number.isFinite(shares)) continue;
    parsed.push({ day, code, name: String(row[nameAt] ?? "").trim(), shares });
  }
  if (!parsed.length) throw new Error("深交所 xlsx 无数据");

  const scale = szseScale(parsed.map((item) => item.shares));
  const byDay = new Map();
  for (const { day, code, name, shares } of parsed) {
    if (!byDay.has(day)) byDay.set(day, new Map());
    byDay.get(day).set(code, { name, shares: shares * scale });
  }
  return byDay;
}

/** 兜底：按名称关键词分组取深市份额（深交所单页固定 20 行，需要翻页） */
const SZSE_KEYWORDS = ["沪深300", "中证500", "中证1000", "创业板", "A500", "中证2000", "深证100", "中证800", "中证100", "A50", "科创50"];

async function szseKeywordPages(keyword, start, end, limit = 60) {
  const page = async (number) => {
    const url = `https://www.szse.cn/api/report/ShowReport/data?${new URLSearchParams({
      SHOWTYPE: "JSON", CATALOGID: "scsj_fund_jjgm", PAGENO: String(number), jjlb: "ETF",
      txtDm: keyword, txtStart: start, txtEnd: end,
    })}`;
    const payload = await getJson(url, SZSE_REFERER);
    return payload?.[0] ?? null;
  };
  const first = await page(1);
  const rows = [...(first?.data ?? [])];
  const total = Number(first?.metadata?.recordcount ?? rows.length);
  const size = Number(first?.metadata?.pagesize ?? 20) || 20;
  const pageCount = Math.min(limit, Math.ceil(total / size));
  if (pageCount > 1) {
    const rest = await mapLimit(Array.from({ length: pageCount - 1 }, (_, index) => index + 2), 3,
      async (number) => (await page(number))?.data ?? []);
    for (const list of rest) rows.push(...list);
  }
  return rows;
}

async function szseShareHistoryByKeyword(start, end) {
  const parsed = [];
  for (const keyword of SZSE_KEYWORDS) {
    const rows = await szseKeywordPages(keyword, start, end).catch((error) => {
      console.warn(`深交所关键词「${keyword}」抓取失败`, error.message);
      return [];
    });
    for (const row of rows) {
      const day = String(row.size_date ?? "").trim();
      const code = String(row.fund_code ?? "").trim();
      const shares = Number(String(row.current_size ?? "").replace(/,/g, ""));
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !code || !Number.isFinite(shares)) continue;
      parsed.push({ day, code, name: String(row.security_short_name ?? "").trim(), shares });
    }
    await pause(120);
  }
  if (!parsed.length) throw new Error("深交所关键词抓取无数据");

  const scale = szseScale(parsed.map((item) => item.shares));
  const byDay = new Map();
  for (const { day, code, name, shares } of parsed) {
    if (!byDay.has(day)) byDay.set(day, new Map());
    byDay.get(day).set(code, { name, shares: shares * scale });
  }
  return byDay;
}

async function etfCloseSeries(code, days) {
  const symbol = etfSymbol(code);
  // 新浪日线是不复权收盘价，正好对应「份额 × 净值」口径
  try {
    const rows = await getJson(`https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData?symbol=${symbol}&scale=240&ma=no&datalen=${days}`, "https://finance.sina.com.cn");
    const series = new Map((Array.isArray(rows) ? rows : [])
      .map((row) => [row.day, Number(row.close)])
      .filter(([day, close]) => /^\d{4}-\d{2}-\d{2}$/.test(day) && close > 0));
    if (series.size) return series;
  } catch {
    // 落到腾讯日线
  }
  const payload = await getJson(`https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${symbol},day,,,${days},`);
  const rows = payload?.data?.[symbol]?.day ?? [];
  return new Map(rows.map((row) => [row[0], Number(row[2])]).filter(([day, close]) => /^\d{4}-\d{2}-\d{2}$/.test(day) && close > 0));
}

async function tradingCalendar(days) {
  const rows = await getJson(`https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData?symbol=sh000300&scale=240&ma=no&datalen=${days}`, "https://finance.sina.com.cn");
  const list = (Array.isArray(rows) ? rows : []).map((row) => row.day).filter((day) => /^\d{4}-\d{2}-\d{2}$/.test(day));
  if (list.length < 6) throw new Error("交易日历不足");
  return list;
}

const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index], index);
    }
  }));
  return results;
}

async function fetchInflow() {
  const checkedAt = `${new Date(Date.now() + TZ_OFFSET_MS).toISOString().slice(0, 19)}+08:00`;
  await loadIndexMap();

  // 1. 交易日历：沪深300指数日线，保证与 A 股交易日一致
  const calendar = await tradingCalendar(INFLOW_DAYS + 6);
  const days = calendar.slice(-(INFLOW_DAYS + 1));

  // 2. 份额：沪市按日取全表，深市一次导出整段（xlsx），失败再退回按日翻页
  const [shMaps, szHistory] = await Promise.all([
    mapLimit(days, INFLOW_CONCURRENCY, (day) => sseShareMap(day).catch(() => null)),
    szseShareHistory(days[0], days.at(-1)).catch(async (error) => {
      console.warn("深交所 xlsx 导出失败，改用按日翻页", error.message);
      return szseShareHistoryByKeyword(days[0], days.at(-1)).catch((fallbackError) => {
        console.warn("深交所按名称兜底也失败", fallbackError.message);
        return null;
      });
    }),
  ]);
  const byDay = new Map();
  const failures = [];
  days.forEach((day, index) => {
    const sh = shMaps[index];
    const sz = szHistory?.get(day) ?? null;
    if (!sh && !sz) failures.push({ day, error: "沪深份额均缺失" });
    else byDay.set(day, { sh, sz });
  });
  if (!byDay.size) throw new Error(`份额数据全部获取失败：${failures[0]?.error ?? "未知原因"}`);

  // 深市整体取不到时退化为沪市口径，并在页面上标注
  const szAvailable = [...byDay.values()].some((row) => row.sz);
  const usable = days.filter((day) => {
    const row = byDay.get(day);
    if (!row) return false;
    return szAvailable ? Boolean(row.sh && row.sz) : Boolean(row.sh);
  });
  if (usable.length < 3) throw new Error("可用交易日不足");

  const latestDay = usable.at(-1);
  const latest = byDay.get(latestDay);

  // 3. 最新交易日的 ETF 全集与指数归类
  const universe = new Map();
  for (const source of [latest.sh, latest.sz]) {
    if (!source) continue;
    for (const [code, row] of source) {
      const index = classifyEtf(code, row.name);
      if (index && INFLOW_BROAD.includes(index)) universe.set(code, { name: row.name, index });
    }
  }
  if (!universe.size) throw new Error("未能识别任何宽基 ETF");

  // 4. 收盘价：份额未变动的 ETF 不产生净流入，不必取价
  const shareOf = (row, code) => (row.sh?.get(code) ?? row.sz?.get(code))?.shares;
  const active = [...universe.keys()].filter((code) => {
    for (let i = 1; i < usable.length; i += 1) {
      const now = shareOf(byDay.get(usable[i]), code);
      const before = shareOf(byDay.get(usable[i - 1]), code);
      if (Number.isFinite(now) && Number.isFinite(before) && Math.abs(now - before) > 0) return true;
    }
    return false;
  });
  const closeSeries = await mapLimit(active, 3, async (code) => {
    const series = await etfCloseSeries(code, days.length + 2).catch(() => null);
    await pause(40);
    return series;
  });
  const closes = new Map(active.map((code, position) => [code, closeSeries[position]]));

  // 5. 逐日逐 ETF 计算净流入
  const rows = [];
  const columnSamples = Object.fromEntries(INFLOW_COLUMNS.map((column) => [column.key, 0]));
  let samples = 0;
  for (let i = 1; i < usable.length; i += 1) {
    const day = usable[i];
    const today = byDay.get(day);
    const yesterday = byDay.get(usable[i - 1]);
    const values = Object.fromEntries(INFLOW_COLUMNS.map((column) => [column.key, 0]));
    const counts = Object.fromEntries(INFLOW_COLUMNS.map((column) => [column.key, 0]));
    let covered = 0;

    for (const [code, meta] of universe) {
      const now = shareOf(today, code);
      const before = shareOf(yesterday, code);
      const close = closes.get(code)?.get(day);
      if (!Number.isFinite(now) || !Number.isFinite(before) || !Number.isFinite(close)) continue;
      // 无前一日基准（新上市）或份额跳变（折算、拆分）都不计入申赎口径
      if (!(before > 0)) continue;
      const delta = now - before;
      if (Math.abs(delta) / before > 0.5) continue;
      const amount = (delta * close) / 1e8;
      if (!Number.isFinite(amount)) continue;
      covered += 1;
      for (const column of INFLOW_COLUMNS) {
        if (column.indexes.includes(meta.index)) {
          values[column.key] += amount;
          counts[column.key] += 1;
          columnSamples[column.key] += 1;
        }
      }
    }
    samples = Math.max(samples, covered);
    if (!covered) continue;
    for (const key of Object.keys(values)) values[key] = Math.round(values[key] * 100) / 100;
    rows.push({ date: day, values, counts });
  }
  if (!rows.length) throw new Error("净流入计算为空");

  rows.sort((a, b) => b.date.localeCompare(a.date));
  const priceMissing = active.filter((code) => !closes.get(code)?.size)
    .map((code) => ({ code, name: universe.get(code).name }));

  const body = JSON.stringify({
    checkedAt,
    tradeDate: rows[0].date,
    unit: "亿元",
    days: rows.length,
    columns: INFLOW_COLUMNS.map(({ key, name }) => ({
      key,
      name,
      // 该列没有任何 ETF 样本（如深市份额不可达时的创业板指）就标记为缺数据，前端显示为 —
      available: columnSamples[key] > 0,
    })),
    rows,
    coverage: {
      etfs: universe.size,
      samples,
      szAvailable,
      markets: { sh: latest.sh?.size ?? 0, sz: latest.sz?.size ?? 0 },
      missingDays: failures.length,
      priceMissing: priceMissing.slice(0, 12),
    },
    method: `净流入 = Σ（当日场内份额 − 上一交易日场内份额）× 当日收盘价。样本为跟踪 ${INFLOW_BROAD.length} 个宽基指数的 ${universe.size} 只 ETF；份额来自沪深交易所日报，价格来自新浪财经。`,
  });
  const result = { status: 200, body, complete: rows.length >= INFLOW_DAYS - 2 };
  if (result.complete) {
    try {
      await mkdir(VALUATION_CACHE_DIR, { recursive: true });
      await writeFile(`${INFLOW_SNAPSHOT_CACHE}.tmp`, body);
      await rename(`${INFLOW_SNAPSHOT_CACHE}.tmp`, INFLOW_SNAPSHOT_CACHE);
      inflowSnapshot = body;
    } catch (error) {
      console.warn("保存本地流入快照失败", error.message);
    }
    inflowCache = { at: Date.now(), ...result };
  }
  return result;
}

function refreshInflow() {
  inflowPending ??= fetchInflow().finally(() => { inflowPending = undefined; });
  return inflowPending;
}

function refreshInflowInBackground() {
  refreshInflow().catch((error) => console.warn("宽基流入自动刷新失败", error.message));
}

function send(res, status, type, body) {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(body);
}

function sendAccessPage(res, status = 200, label = "输入密码") {
  send(res, status, "text/html; charset=utf-8", `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>输入密码</title>
<style>
  body {
    display: grid;
    min-height: 100dvh;
    margin: 0;
    place-items: center;
    color: #111;
    font: 16px system-ui, sans-serif;
  }
  form { display: grid; gap: 12px; width: min(280px, calc(100vw - 48px)); }
  input { min-width: 0; padding: 10px 12px; border: 1px solid #c2c2c2; border-radius: 4px; font: inherit; }
  input:focus-visible { outline: 1px solid #111; outline-offset: 2px; }
</style>
<form method="post">
  <label for="password">${label}</label>
  <input id="password" name="password" type="password" inputmode="numeric" autocomplete="current-password"
    pattern="[0-9]{6}" maxlength="6" required autofocus
    oninput="if (this.validity.valid) this.form.requestSubmit()">
</form>
</html>`);
}

const server = createServer(async (req, res) => {
  const path = req.url.split("?", 1)[0];
  const asset = assets.get(path);
  const hasAccess = req.headers.cookie?.split(";").some((cookie) => cookie.trim() === ACCESS_COOKIE);
  if (!hasAccess) {
    if (!asset?.[1].startsWith("text/html") || (req.method !== "GET" && req.method !== "POST")) {
      return send(res, 401, "text/plain; charset=utf-8", "需要输入访问密码");
    }
    if (req.method === "GET") return sendAccessPage(res);

    let body = "";
    try {
      for await (const chunk of req.setEncoding("utf8").iterator({ destroyOnReturn: false })) {
        body += chunk;
        if (body.length > 64) {
          res.setHeader("Connection", "close");
          return sendAccessPage(res, 413);
        }
      }
    } catch {
      res.destroy();
      return;
    }

    if (!ACCESS_PASSWORD || new URLSearchParams(body).get("password") !== ACCESS_PASSWORD) {
      return sendAccessPage(res, 401, "密码错误，请重新输入");
    }

    const secure = req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
    res.writeHead(303, {
      Location: req.url,
      "Set-Cookie": `${ACCESS_COOKIE}; Path=/; HttpOnly; SameSite=Lax${secure}`,
      "Cache-Control": "no-store",
    }).end();
    return;
  }

  if (req.method === "GET" && path === "/api/data") {
    pendingRefresh ??= fetchWind().finally(() => { pendingRefresh = undefined; });
    const { status, body } = await pendingRefresh;
    send(res, status, "application/json; charset=utf-8", body);
    return;
  }

  if (req.method === "GET" && path === "/api/valuation/snapshot") {
    send(res, valuationSnapshot ? 200 : 404, "application/json; charset=utf-8", valuationSnapshot ?? "{}");
    return;
  }

  if (path === "/api/valuation" && (req.method === "GET" || req.method === "POST")) {
    try {
      const useCache = req.method === "GET" && valuationCache && Date.now() - valuationCache.at < VALUATION_TTL_MS;
      const { status, body, complete } = useCache ? valuationCache : await refreshValuation();
      if (complete || !valuationSnapshot) {
        if (status === 200 && body !== valuationSnapshot) res.setHeader("X-Valuation-Source", "unsaved");
        send(res, status, "application/json; charset=utf-8", body);
        return;
      }
    } catch (error) {
      console.warn("估值请求失败", error.message);
    }
    if (valuationSnapshot) {
      res.setHeader("X-Valuation-Source", "snapshot");
      send(res, 200, "application/json; charset=utf-8", valuationSnapshot);
      return;
    }
    send(res, 502, "application/json; charset=utf-8", JSON.stringify({
      checkedAt: `${new Date(Date.now() + TZ_OFFSET_MS).toISOString().slice(0, 19)}+08:00`,
      tradeDate: null,
      indices: [],
      error: "估值数据获取失败",
    }));
    return;
  }

  if (req.method === "GET" && path === "/api/inflow/snapshot") {
    send(res, inflowSnapshot ? 200 : 404, "application/json; charset=utf-8", inflowSnapshot ?? "{}");
    return;
  }

  if (path === "/api/inflow" && (req.method === "GET" || req.method === "POST")) {
    // GET 有快照时立刻返回，刷新放到后台，避免页面等 1~2 分钟的交易所抓取
    if (req.method === "GET" && inflowSnapshot) {
      const stale = !inflowCache || Date.now() - inflowCache.at >= INFLOW_TTL_MS;
      if (stale && !inflowPending) refreshInflowInBackground();
      // cache 表示命中本地快照（正常路径），snapshot 表示刷新失败后的兜底，前端提示文案不同
      res.setHeader("X-Inflow-Source", stale ? "cache-stale" : "cache");
      send(res, 200, "application/json; charset=utf-8", inflowSnapshot);
      return;
    }
    try {
      const { status, body, complete } = await refreshInflow();
      if (complete || !inflowSnapshot) {
        if (status === 200 && body !== inflowSnapshot) res.setHeader("X-Inflow-Source", "unsaved");
        send(res, status, "application/json; charset=utf-8", body);
        return;
      }
    } catch (error) {
      console.warn("宽基流入请求失败", error.message);
    }
    if (inflowSnapshot) {
      res.setHeader("X-Inflow-Source", "snapshot");
      send(res, 200, "application/json; charset=utf-8", inflowSnapshot);
      return;
    }
    send(res, 502, "application/json; charset=utf-8", JSON.stringify({
      checkedAt: `${new Date(Date.now() + TZ_OFFSET_MS).toISOString().slice(0, 19)}+08:00`,
      tradeDate: null,
      rows: [],
      error: "宽基流入数据获取失败",
    }));
    return;
  }

  if (req.method !== "GET" || !asset) {
    res.writeHead(404).end();
    return;
  }

  const [file, type] = asset;
  try {
    send(res, 200, type, await readFile(new URL(file, import.meta.url)));
  } catch {
    res.writeHead(500).end();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`工作台已启动 http://${HOST}:${PORT}/`);
  refreshValuationInBackground();
  setInterval(() => {
    const now = new Date(Date.now() + TZ_OFFSET_MS);
    const weekday = now.getUTCDay();
    if (weekday >= 1 && weekday <= 5 && now.getUTCHours() >= 18) {
      refreshValuationInBackground();
      refreshInflowInBackground();
    }
  }, VALUATION_REFRESH_INTERVAL_MS).unref();
});
