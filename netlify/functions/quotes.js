// Netlify Function: live stock quotes proxy
// Usage: GET /.netlify/functions/quotes?symbols=AAPL,MSFT,NVDA
// Returns: { AAPL: { price, change, changePct, time }, ... }
//
// Strategy: try Yahoo Finance first (richer data), fall back to Stooq (very
// reliable CSV endpoint, no auth). Every ticker is cached in-memory for 30s
// so bursty browser polling only hits upstream once per half-minute.

const CACHE_TTL_MS = 30_000;
const cache = new Map(); // symbol -> { t, data }

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

async function fromYahoo(symbol){
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=1d`;
  const res = await fetch(url, { headers: { 'User-Agent': UA, 'Accept': 'application/json' } });
  if(!res.ok) throw new Error(`yahoo ${res.status}`);
  const body = await res.json();
  const meta = body?.chart?.result?.[0]?.meta;
  if(!meta || typeof meta.regularMarketPrice !== 'number') throw new Error('yahoo empty');
  const prev = meta.chartPreviousClose ?? meta.previousClose ?? meta.regularMarketPrice;
  return {
    price: meta.regularMarketPrice,
    change: meta.regularMarketPrice - prev,
    changePct: prev ? ((meta.regularMarketPrice - prev)/prev)*100 : 0,
    time: (meta.regularMarketTime ?? Math.floor(Date.now()/1000)) * 1000,
    source: 'yahoo',
  };
}

async function fromStooq(symbol){
  // Stooq uses .us suffix for US equities, no suffix for BRK class shares etc.
  // BRK shows as brk-b.us — our demo uses 'BRK' so try 'brk-b.us'.
  const lower = symbol.toLowerCase();
  const stooqSym = lower === 'brk' ? 'brk-b.us' : `${lower}.us`;
  const url = `https://stooq.com/q/l/?s=${stooqSym}&f=sd2t2ohlcv&h&e=csv`;
  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  if(!res.ok) throw new Error(`stooq ${res.status}`);
  const text = await res.text();
  const lines = text.trim().split('\n');
  if(lines.length < 2) throw new Error('stooq empty');
  const cols = lines[1].split(',');
  // Symbol,Date,Time,Open,High,Low,Close,Volume
  const close = parseFloat(cols[6]);
  const open  = parseFloat(cols[3]);
  if(!isFinite(close) || close === 0) throw new Error('stooq N/D');
  return {
    price: close,
    change: close - open,
    changePct: open ? ((close - open)/open)*100 : 0,
    time: Date.now(),
    source: 'stooq',
  };
}

async function fetchOne(symbol){
  const cached = cache.get(symbol);
  if(cached && Date.now() - cached.t < CACHE_TTL_MS) return cached.data;

  let data = null;
  let errs = [];
  // Yahoo first — better metadata, but can 429 from shared IPs
  try { data = await fromYahoo(symbol); } catch(e){ errs.push('yahoo:'+e.message); }
  // Fall back to Stooq
  if(!data){
    try { data = await fromStooq(symbol); } catch(e){ errs.push('stooq:'+e.message); }
  }
  if(!data){
    // Don't clobber an old cache if every upstream is down
    return cached?.data ?? { price: null, error: errs.join(' | ') };
  }
  cache.set(symbol, { t: Date.now(), data });
  return data;
}

exports.handler = async (event) => {
  const symbolsParam = (event.queryStringParameters?.symbols || '').trim();
  if(!symbolsParam){
    return { statusCode: 400, body: JSON.stringify({ error: 'symbols parameter required' }) };
  }
  const symbols = symbolsParam.split(',').map(s=>s.trim().toUpperCase()).filter(Boolean).slice(0, 60);
  // Parallel with a small concurrency cap to be polite
  const out = {};
  const batchSize = 10;
  for(let i=0;i<symbols.length;i+=batchSize){
    const batch = symbols.slice(i, i+batchSize);
    const results = await Promise.all(batch.map(async s => [s, await fetchOne(s)]));
    for(const [s, d] of results) out[s] = d;
  }
  return {
    statusCode: 200,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'public, max-age=30',
      'Access-Control-Allow-Origin': '*',
    },
    body: JSON.stringify(out),
  };
};
