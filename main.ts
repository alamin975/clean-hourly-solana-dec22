// Clean Hourly Solana paper bot: cross-sectional momentum over hourly bars.
// On hello we learn the universe and caps; each batch carries one bar per
// symbol. Every 6 bars we rank symbols by blended 6h/24h momentum, keep the
// top 3 that trade above their 24h EMA, and place orders to move toward
// equal weights. Deterministic: no clock, no env, no random.
import { runBars } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 6;
const HOLD = 3;
const TARGET_WEIGHT = 0.32; // fraction of equity per held symbol
const MAX_IMPACT_BPS = 150n;
const SLIPPAGE_BPS = 300;

const history = new Map<string, number[]>(); // symbol -> closes (scaled floats)

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const scale = state.symbols.get(bar.symbol)?.price_scale ?? 6;
      const close = Number(BigInt(bar.c)) / 10 ** scale;
      const arr = history.get(bar.symbol) ?? [];
      arr.push(close);
      if (arr.length > 72) arr.shift();
      history.set(bar.symbol, arr);
    }
    if (state.warmingUp) return [];
    const tradable = batch.seq - state.warmupBars;
    if (tradable % REBALANCE_EVERY !== 0) return [];

    // Rank by momentum, requiring enough bar history and an uptrend filter.
    const scored: { symbol: string; score: number }[] = [];
    for (const [symbol, closes] of history) {
      if (closes.length < 25) continue;
      const last = closes[closes.length - 1];
      const ret6 = last / closes[closes.length - 7] - 1;
      const ret24 = last / closes[closes.length - 25] - 1;
      if (last <= ema(closes.slice(-48), 24)) continue;
      // Dampen by recent volatility so a single wild bar cannot dominate.
      let vol = 0;
      for (let i = closes.length - 12; i < closes.length; i++) {
        vol += Math.abs(closes[i] / closes[i - 1] - 1);
      }
      vol /= 12;
      scored.push({ symbol, score: (0.45 * ret6 + 0.55 * ret24) / (1 + 8 * vol) });
    }
    scored.sort((a, b) => b.score - a.score);
    const want = new Set(
      scored.filter((s) => s.score > 0).slice(0, Math.min(HOLD, state.hello.caps.max_open_positions)).map((s) => s.symbol),
    );

    const orders: any[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    // Sell positions that dropped out of the wanted set.
    for (const [symbol, pos] of state.positions) {
      if (!want.has(symbol) && pos.qty > 0n) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
      }
    }
    // Buy wanted symbols up to target weight, respecting cash and impact.
    let cash = state.cash;
    for (const symbol of want) {
      const held = state.value(symbol, state.positions.get(symbol)?.qty ?? 0n);
      const target = BigInt(Math.floor(Number(state.equity) * TARGET_WEIGHT));
      let spend = target - held;
      const room = state.weightRoom(symbol);
      if (spend > room) spend = room;
      if (spend > cash) spend = cash;
      if (spend < minNotional) continue;
      const impact = state.impactBps(symbol, spend);
      if (impact !== null && impact > MAX_IMPACT_BPS) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: SLIPPAGE_BPS });
      cash -= spend;
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
