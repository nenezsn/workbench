import { readFile, rename, writeFile } from "node:fs/promises";
import { createServer } from "node:http";

const HOST = process.env.HOST ?? "0.0.0.0";
const PORT = Number(process.env.PORT ?? 8766);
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
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/chart.js", ["chart.js", "text/javascript; charset=utf-8"]],
  ["/research.js", ["research.js", "text/javascript; charset=utf-8"]],
  ["/data/519-vs-924.json", ["data/519-vs-924.json", "application/json; charset=utf-8"]],
  ["/data/hk-equity-research.json", ["data/hk_equity_research_2026-12-05.json", "application/json; charset=utf-8"]],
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
const VALUATION_SNAPSHOT_TEMP = new URL(`data/.valuation-snapshot-${process.pid}.tmp`, import.meta.url);
let valuationSnapshot = await readFile(VALUATION_SNAPSHOT, "utf8").catch((error) => {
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
      await writeFile(VALUATION_SNAPSHOT_TEMP, body);
      await rename(VALUATION_SNAPSHOT_TEMP, VALUATION_SNAPSHOT);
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

function send(res, status, type, body) {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(body);
}

const server = createServer(async (req, res) => {
  const path = req.url.split("?", 1)[0];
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

  const asset = assets.get(path);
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
    if (weekday >= 1 && weekday <= 5 && now.getUTCHours() >= 18) refreshValuationInBackground();
  }, VALUATION_REFRESH_INTERVAL_MS).unref();
});
