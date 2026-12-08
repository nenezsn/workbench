import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";

const HOST = process.env.HOST ?? "0.0.0.0";
const PORT = Number(process.env.PORT ?? 8766);
const TZ_OFFSET_MS = 8 * 3600_000;
const JSON_TYPE = "application/json; charset=utf-8";
const COMPRESS_THRESHOLD = 1024;
const BROTLI_OPTIONS = { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } };
const WIND_HOME = "https://www.windindices.com/";
const WIND_API = new URL("indicesWebsite/api/", WIND_HOME);
const WIND_PARAMS = { indexId: "881001.WI", lan: "cn" };
const WIND_TRADING_TTL_MS = 20_000;
const WIND_IDLE_TTL_MS = 5 * 60_000;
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
  ["/data/519-vs-924.json", ["data/519-vs-924.json", JSON_TYPE]],
  ["/data/hk-equity-research.json", ["data/hk_equity_research_2026-12-05.json", JSON_TYPE]],
  ["/data/etf-index-map.json", ["data/etf-index-map.json", JSON_TYPE]],
]);
let windCache;
let pendingRefresh;

function prepareBody(body, type) {
  const raw = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const etag = `"${createHash("sha256").update(raw).digest("base64url").slice(0, 16)}"`;
  const compressible = raw.length >= COMPRESS_THRESHOLD;
  return {
    type,
    raw,
    etag,
    br: compressible ? brotliCompressSync(raw, BROTLI_OPTIONS) : null,
    gzip: compressible ? gzipSync(raw) : null,
  };
}

const fileCache = new Map();
const assetCache = new Map();
for (const [route, [file, type]] of assets) {
  let prepared = fileCache.get(file);
  if (!prepared) {
    prepared = prepareBody(await readFile(new URL(file, import.meta.url)), type);
    fileCache.set(file, prepared);
  }
  assetCache.set(route, prepared);
}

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

function windTtlMs() {
  const now = new Date(Date.now() + TZ_OFFSET_MS);
  const day = now.getUTCDay();
  const minutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  const trading = day >= 1 && day <= 5 && minutes >= 9 * 60 && minutes <= 15 * 60 + 30;
  return trading ? WIND_TRADING_TTL_MS : WIND_IDLE_TTL_MS;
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
  const status = data.windDaily || data.windQuote ? 200 : 502;
  const prepared = prepareBody(JSON.stringify(data), JSON_TYPE);
  if (status === 200) windCache = { at: Date.now(), prepared };
  return { status, prepared };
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

// 补齐 5 年分位，并把快照规整成对象；本地文件与云端快照走同一套口径
function normalizeValuationSnapshot(text) {
  const snapshot = typeof text === "string" ? JSON.parse(text) : text;
  for (const index of snapshot.indices) {
    index.pePercentile5 = percentileOf(index.peHist, index.pe, 5);
  }
  return snapshot;
}

function createValuationView(snapshot) {
  const summaries = snapshot.indices.map(({ peHist, peLines, pbHist, pbLines, kline, ...summary }) => summary);
  const slots = new Array(snapshot.indices.length);
  const seriesByCode = new Map();
  let full;
  return {
    data: snapshot,
    getFull() {
      full ??= prepareBody(JSON.stringify(snapshot), JSON_TYPE);
      return full;
    },
    getSlot(slotIndex) {
      if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= snapshot.indices.length) {
        return this.getFull();
      }
      slots[slotIndex] ??= prepareBody(JSON.stringify({
        checkedAt: snapshot.checkedAt,
        tradeDate: snapshot.tradeDate,
        priceLookbackYears: snapshot.priceLookbackYears,
        indices: summaries.map((summary, i) => (i === slotIndex ? snapshot.indices[i] : summary)),
      }), JSON_TYPE);
      return slots[slotIndex];
    },
    getSeries(code) {
      const cached = seriesByCode.get(code);
      if (cached) return cached;
      const index = snapshot.indices.find((item) => item.code === code);
      if (!index) return null;
      const prepared = prepareBody(JSON.stringify({
        checkedAt: snapshot.checkedAt,
        code: index.code,
        peHist: index.peHist,
        peLines: index.peLines,
        pbHist: index.pbHist,
        pbLines: index.pbLines,
        kline: index.kline,
      }), JSON_TYPE);
      seriesByCode.set(code, prepared);
      return prepared;
    },
  };
}

let valuationView = await readFile(VALUATION_SNAPSHOT_CACHE, "utf8")
  .catch(() => readFile(VALUATION_SNAPSHOT, "utf8"))
  .then((body) => createValuationView(normalizeValuationSnapshot(body)))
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

  const saved = valuationView?.data ?? null;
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
  const view = createValuationView(payload);
  const complete = indices.every((index) => index.pe !== null && index.pb !== null
    && index.peHist.length && index.pbHist.length && index.kline.length);
  const result = { status: indices.some((index) => index.price) ? 200 : 502, view, complete };
  if (complete) {
    try {
      await mkdir(VALUATION_CACHE_DIR, { recursive: true });
      await writeFile(VALUATION_SNAPSHOT_TEMP, JSON.stringify(payload));
      await rename(VALUATION_SNAPSHOT_TEMP, VALUATION_SNAPSHOT_CACHE);
      valuationView = view;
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
// 数据源：上交所 ETF 份额日报（万份）、新浪财经 ETF 日线（不复权收盘价）。
// 净流入 = Σ（当日场内份额 − 上一交易日场内份额）× 当日收盘价 ÷ 1e8，单位亿元。
// 份额是交易所披露的场内总份额，因此口径为「申赎资金」，与二级市场主动买卖不同。
// 快照从当年首个交易日开始，之后每次只增量补最新交易日
const INFLOW_YEAR_START = `${new Date(Date.now() + TZ_OFFSET_MS).toISOString().slice(0, 4)}-01-01`;
const INFLOW_TTL_MS = 30 * 60_000;
const INFLOW_CONCURRENCY = 2;
const INFLOW_SNAPSHOT = new URL("data/inflow-snapshot.json", import.meta.url);
const INFLOW_ETFS = [
  { key: "510300", name: "沪深300ETF华泰柏瑞" },
  { key: "510310", name: "沪深300ETF易方达" },
  { key: "588080", name: "科创50ETF易方达" },
  { key: "510500", name: "中证500ETF南方" },
  { key: "512100", name: "中证1000ETF南方" },
];
const INFLOW_COLUMNS = [{ key: "total", name: "合计" }, ...INFLOW_ETFS];
let inflowData;
let inflowCache;
let inflowPending;
let inflowStatus = { syncing: false, stage: "", error: null, at: null };

function createInflowView(data) {
  const { rows, amounts, ...slim } = data;
  return prepareBody(JSON.stringify(slim), JSON_TYPE);
}

// 列结构与当前口径一致才认，避免旧版快照混进来
function adoptInflowSnapshot(text) {
  try {
    const data = JSON.parse(text);
    if (data.columns?.length !== INFLOW_COLUMNS.length
      || !INFLOW_COLUMNS.every(({ key }, index) => data.columns[index].key === key)) return;
    if (!Array.isArray(data.rows) || !data.rows.length) return;
    inflowData = data;
    inflowStatus.at = data.checkedAt ?? null;
    return createInflowView(data);
  } catch {
    return;
  }
}

let inflowView = await readFile(INFLOW_SNAPSHOT, "utf8")
  .then(adoptInflowSnapshot)
  .catch((error) => {
    if (error.code !== "ENOENT") console.warn("读取本地流入快照失败", error.message);
  });

async function sseShareMap(day) {
  const url = `https://query.sse.com.cn/commonQuery.do?${new URLSearchParams({
    isPagination: "true", "pageHelp.pageSize": "2000", "pageHelp.pageNo": "1",
    "pageHelp.beginPage": "1", "pageHelp.cacheSize": "1", "pageHelp.endPage": "1",
    sqlId: "COMMON_SSE_ZQPZ_ETFZL_XXPL_ETFGM_SEARCH_L", STAT_DATE: day,
  })}`;
  const payload = await getJson(url, "https://www.sse.com.cn/");
  const rows = payload.result;
  if (!Array.isArray(rows) || !rows.length || rows.length !== payload.pageHelp.total) return null;
  return new Map(rows
    .filter((row) => row.STAT_DATE === day && INFLOW_ETFS.some(({ key }) => key === row.SEC_CODE))
    .map((row) => [row.SEC_CODE, Number(row.TOT_VOL) * 1e4]));
}

async function etfDaySeries(code, days) {
  const symbol = `sh${code}`;
  // 新浪日线提供不复权收盘价和成交量，成交量单位为股
  try {
    const rows = await getJson(`https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData?symbol=${symbol}&scale=240&ma=no&datalen=${days}`, "https://finance.sina.com.cn");
    const series = new Map((Array.isArray(rows) ? rows : [])
      .map((row) => [row.day, { close: Number(row.close), volume: Number(row.volume) }])
      .filter(([day, bar]) => /^\d{4}-\d{2}-\d{2}$/.test(day) && bar.close > 0));
    if (series.size) return series;
  } catch {
    // 落到腾讯日线
  }
  const payload = await getJson(`https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${symbol},day,,,${days},`);
  const rows = payload?.data?.[symbol]?.day ?? [];
  // 腾讯日线：[日期, 开, 收, 高, 低, 成交量(手)]
  return new Map(rows
    .map((row) => [row[0], { close: Number(row[2]), volume: Number(row[5]) * 100 }])
    .filter(([day, bar]) => /^\d{4}-\d{2}-\d{2}$/.test(day) && bar.close > 0));
}

async function tradingCalendar(days) {
  const rows = await getJson(`https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData?symbol=sh000300&scale=240&ma=no&datalen=${days}`, "https://finance.sina.com.cn");
  const list = (Array.isArray(rows) ? rows : []).map((row) => row.day).filter((day) => /^\d{4}-\d{2}-\d{2}$/.test(day));
  if (list.length < 6) throw new Error("交易日历不足");
  return list;
}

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

const roundAmount = (value) => Math.round(value * 100) / 100;

async function computeInflow(days) {
  const [shares, bars] = await Promise.all([
    mapLimit(days, INFLOW_CONCURRENCY, (day) => sseShareMap(day).catch(() => null)),
    Promise.all(INFLOW_ETFS.map(({ key }) => etfDaySeries(key, days.length + 2))),
  ]);
  const rows = [];
  for (let index = 1; index < days.length; index += 1) {
    const today = shares[index];
    const previous = shares[index - 1];
    if (!today || !previous) continue;
    const day = days[index];
    const values = {};
    const amounts = {};
    const closes = {};
    const counts = {};
    for (const [position, { key }] of INFLOW_ETFS.entries()) {
      const bar = bars[position].get(day);
      const before = previous.get(key);
      const delta = today.get(key) - before;
      // 份额折算或拆分可能导致单日跳变，沿用超过 50% 时不计入申赎的口径。
      const flow = bar && before > 0 && Math.abs(delta) / before <= 0.5
        ? roundAmount(delta * bar.close / 1e8)
        : null;
      values[key] = flow;
      counts[key] = Number(flow !== null);
      closes[key] = bar?.close ?? null;
      amounts[key] = Number.isFinite(bar?.volume) ? roundAmount(bar.close * bar.volume / 1e8) : null;
    }
    counts.total = Object.values(counts).reduce((sum, count) => sum + count, 0);
    if (!counts.total) continue;
    values.total = counts.total === INFLOW_ETFS.length
      ? roundAmount(Object.values(values).reduce((sum, value) => sum + value, 0))
      : null;
    amounts.total = Object.values(amounts).every(Number.isFinite)
      ? roundAmount(Object.values(amounts).reduce((sum, value) => sum + value, 0))
      : null;
    rows.push({ date: day, values, counts, amounts, closes });
  }
  if (!rows.length) throw new Error("没有可用于计算净流入的上交所份额和行情数据");
  return rows;
}

function buildSnapshot(rows, calendar) {
  const chronological = [...rows].reverse();
  const dates = chronological.map((row) => row.date);
  const tradeDate = rows[0].date;
  const startDate = dates[0];
  const completeDates = new Set(rows.filter((row) => row.values.total !== null).map((row) => row.date));
  return {
    checkedAt: `${new Date(Date.now() + TZ_OFFSET_MS).toISOString().slice(0, 19)}+08:00`,
    tradeDate,
    startDate,
    unit: "亿元",
    days: rows.length,
    columns: INFLOW_COLUMNS.map(({ key, name }) => ({
      key, name, available: rows.some((row) => Number.isFinite(row.values[key])),
    })),
    rows,
    series: {
      dates,
      close: Object.fromEntries(INFLOW_ETFS.map(({ key }) => [key, chronological.map((row) => row.closes[key])])),
      amount: Object.fromEntries(INFLOW_COLUMNS.map(({ key }) => [key, chronological.map((row) => row.amounts[key])])),
      inflow: Object.fromEntries(INFLOW_COLUMNS.map(({ key }) => [key, chronological.map((row) => row.values[key])])),
    },
    coverage: {
      etfs: INFLOW_ETFS.length,
      samples: Math.max(...rows.map((row) => row.counts.total)),
      markets: { sh: INFLOW_ETFS.length },
      missingDays: calendar.filter((day) => day >= startDate && day <= tradeDate && !completeDates.has(day)).length,
    },
    method: "净流入 =（当日场内份额 − 上一交易日场内份额）× 当日收盘价。份额来自上交所，成交额按收盘价与成交量估算。",
  };
}

async function runSync(full = false) {
  inflowStatus = { syncing: true, stage: "读取交易日历", error: null, at: null };
  try {
    const calendar = await tradingCalendar(420);
    const yearDays = calendar.filter((day) => day >= INFLOW_YEAR_START);
    const earliest = inflowData?.startDate ?? inflowData?.series?.dates?.[0] ?? null;
    // 首个交易日有份额、但算不出净流入，所以用年初第 4 个交易日作为「已覆盖」的判据
    const cutoff = yearDays[3] ?? yearDays[0];
    const needFull = full || !earliest || earliest > cutoff;
    let window;
    if (needFull) {
      window = calendar.filter((day) => day >= INFLOW_YEAR_START);
    } else {
      // 回看 6 个交易日重算，覆盖份额修订、盘中未披露与当天收盘后的更新
      const lastStored = inflowData?.tradeDate ?? inflowData?.rows?.[0]?.date;
      const lastIndex = calendar.lastIndexOf(lastStored);
      const startIndex = lastIndex >= 0 ? Math.max(0, lastIndex - 6) : Math.max(0, calendar.length - 7);
      window = calendar.slice(startIndex);
    }
    if (window.length < 2) throw new Error("可用交易日不足");

    // 盘中份额还没披露，最近若干个交易日已入库时不必重复抓取
    const beijingHour = new Date(Date.now() + TZ_OFFSET_MS).getUTCHours();
    const lastStored = inflowData?.tradeDate ?? null;
    const intradayIdle = !full
      && beijingHour >= 9 && beijingHour < 16
      && lastStored
      && lastStored === calendar.at(-1);
    if (intradayIdle) {
      inflowStatus = { syncing: false, stage: "盘中 · 份额待盘后披露", error: null, at: inflowData?.checkedAt ?? null };
      return;
    }

    inflowStatus.stage = `${needFull ? "全量回补" : "增量同步"} ${window[0]} 至 ${window.at(-1)}`;
    const computed = await computeInflow(window);
    inflowStatus.stage = "合并快照";
    const rows = new Map(needFull ? [] : inflowData.rows.map((row) => [row.date, row]));
    for (const row of computed) {
      if (row.counts.total >= (rows.get(row.date)?.counts.total ?? 0)) rows.set(row.date, row);
    }
    const body = buildSnapshot([...rows.values()].sort((a, b) => b.date.localeCompare(a.date)), calendar);

    const text = JSON.stringify(body);
    const temp = new URL(`data/inflow-snapshot.json.${process.pid}.tmp`, import.meta.url);
    await writeFile(temp, text);
    await rename(temp, INFLOW_SNAPSHOT);

    inflowData = body;
    inflowView = createInflowView(body);
    inflowCache = { at: Date.now() };
    inflowStatus = { syncing: false, stage: "", error: null, at: body.checkedAt };
  } catch (error) {
    inflowStatus = { syncing: false, stage: "", error: error.message, at: inflowStatus.at };
    console.warn("宽基流入同步失败", error.message);
  }
}

function refreshInflowInBackground(full = false) {
  if (inflowPending) return;
  inflowPending = runSync(full).finally(() => { inflowPending = undefined; });
}

function send(res, status, type, body) {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(body);
}

function sendPrepared(req, res, status, prepared, { cacheControl = "no-cache", extraHeaders } = {}) {
  const headers = {
    "Content-Type": prepared.type,
    "Cache-Control": cacheControl,
    ETag: prepared.etag,
    Vary: "Accept-Encoding",
    ...extraHeaders,
  };
  if (status === 200 && req.headers["if-none-match"] === prepared.etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  const accept = String(req.headers["accept-encoding"] ?? "");
  const useBr = prepared.br && accept.includes("br");
  const useGzip = !useBr && prepared.gzip && accept.includes("gzip");
  const payload = useBr ? prepared.br : useGzip ? prepared.gzip : prepared.raw;
  if (useBr) headers["Content-Encoding"] = "br";
  if (useGzip) headers["Content-Encoding"] = "gzip";
  headers["Content-Length"] = payload.length;
  res.writeHead(status, headers);
  res.end(payload);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const path = url.pathname;
  const asset = assetCache.get(path);

  if (req.method === "GET" && path === "/api/data") {
    const force = url.searchParams.get("force") === "1";
    if (!force && windCache && Date.now() - windCache.at < windTtlMs()) {
      sendPrepared(req, res, 200, windCache.prepared);
      return;
    }
    pendingRefresh ??= fetchWind().finally(() => { pendingRefresh = undefined; });
    const { status, prepared } = await pendingRefresh;
    sendPrepared(req, res, status, prepared);
    return;
  }

  if (req.method === "GET" && path === "/api/valuation/snapshot") {
    if (!valuationView) {
      send(res, 404, JSON_TYPE, "{}");
      return;
    }
    const slotParam = url.searchParams.get("slot");
    const slotIndex = slotParam === null ? -1 : Number(slotParam);
    sendPrepared(req, res, 200, valuationView.getSlot(slotIndex));
    return;
  }

  if (req.method === "GET" && path === "/api/valuation/series") {
    const activeView = valuationCache?.view ?? valuationView;
    const prepared = activeView?.getSeries(url.searchParams.get("code"));
    if (!prepared) {
      res.writeHead(404).end();
      return;
    }
    sendPrepared(req, res, 200, prepared);
    return;
  }

  if (path === "/api/valuation" && (req.method === "GET" || req.method === "POST")) {
    const slotParam = url.searchParams.get("slot");
    const slotIndex = slotParam === null ? -1 : Number(slotParam);
    try {
      const useCache = req.method === "GET" && valuationCache && Date.now() - valuationCache.at < VALUATION_TTL_MS;
      const { status, view, complete } = useCache ? valuationCache : await refreshValuation();
      if (complete || !valuationView) {
        const extraHeaders = status === 200 && view !== valuationView ? { "X-Valuation-Source": "unsaved" } : undefined;
        sendPrepared(req, res, status, view.getSlot(slotIndex), { extraHeaders });
        return;
      }
    } catch (error) {
      console.warn("估值请求失败", error.message);
    }
    if (valuationView) {
      sendPrepared(req, res, 200, valuationView.getSlot(slotIndex), { extraHeaders: { "X-Valuation-Source": "snapshot" } });
      return;
    }
    send(res, 502, JSON_TYPE, JSON.stringify({
      checkedAt: `${new Date(Date.now() + TZ_OFFSET_MS).toISOString().slice(0, 19)}+08:00`,
      tradeDate: null,
      indices: [],
      error: "估值数据获取失败",
    }));
    return;
  }

  if (req.method === "GET" && path === "/api/inflow/snapshot") {
    if (!inflowView) {
      send(res, 404, JSON_TYPE, "{}");
      return;
    }
    sendPrepared(req, res, 200, inflowView);
    return;
  }

  if (req.method === "GET" && path === "/api/inflow") {
    const stale = !inflowCache || Date.now() - inflowCache.at >= INFLOW_TTL_MS;
    if (stale && !inflowPending) refreshInflowInBackground(false);
    if (!inflowView) {
      send(res, 404, JSON_TYPE, JSON.stringify({ error: "尚无本地快照", status: inflowStatus }));
      return;
    }
    sendPrepared(req, res, 200, inflowView, { extraHeaders: { "X-Inflow-Source": stale ? "cache-stale" : "cache" } });
    return;
  }

  // POST 只在后台启动同步，页面轮询 /api/inflow/status 取进度
  if (req.method === "POST" && path === "/api/inflow") {
    const full = url.searchParams.get("full") === "1";
    refreshInflowInBackground(full);
    send(res, 202, JSON_TYPE, JSON.stringify({
      syncing: Boolean(inflowPending),
      days: inflowData?.days ?? 0,
      status: inflowStatus,
    }));
    return;
  }

  if (req.method === "GET" && path === "/api/inflow/status") {
    if (url.searchParams.get("check") === "1") {
      const stale = !inflowCache || Date.now() - inflowCache.at >= INFLOW_TTL_MS;
      if (stale && !inflowPending) refreshInflowInBackground(false);
    }
    send(res, 200, JSON_TYPE, JSON.stringify({
      syncing: Boolean(inflowPending),
      stage: inflowStatus.stage,
      error: inflowStatus.error,
      at: inflowStatus.at,
      tradeDate: inflowData?.tradeDate ?? null,
      startDate: inflowData?.startDate ?? null,
      days: inflowData?.days ?? 0,
    }));
    return;
  }

  if (req.method !== "GET" || !asset) {
    res.writeHead(404).end();
    return;
  }

  sendPrepared(req, res, 200, asset, { cacheControl: "public, max-age=0, must-revalidate" });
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
