// btc-race-24h-20261201-0200: a mean-reversion bot for cbBTC/USDC on 1-minute bars.
//
// Strategy (all integer math, no clock, no randomness, no network):
//   - Track the last 240 closes of CBBTC (4 hours of 1-minute bars).
//   - BUY in two halves: half the cash when the close sits 2.0 standard
//     deviations below the 240-bar mean, the rest when it reaches 2.5
//     deviations below. Deep dips only: 1-minute noise is mean-reverting
//     only at this horizon on the dev window, and shallow bands bleed
//     fees (a full round trip costs ~26 bps).
//   - SELL everything when the close reverts to the 240-bar mean, or the
//     position is down 150 bps from the first entry close, or it has
//     been held 300 bars. No fall guard: the second (deeper) leg is the
//     guard — a dip that keeps falling gets a better average entry
//     instead of being skipped, and the stop caps the damage.
//
// Protocol: agent-fun/bars-replay/v1, newline-delimited JSON on stdin/stdout.
// The bot answers every batch with exactly one reply echoing its seq.
// Orders decided on the bar closing at t fill at the next bar's open.

import { createInterface } from 'node:readline';

const SYMBOL = 'CBBTC';
const BPS = 10000n;

// --- strategy parameters (tuned on the frozen dev window) ---
const LOOKBACK = 240; // bars for the mean / band (4 hours)
const BAND1_NUM = 2n; // first half at mean - (BAND1_NUM / BAND1_DEN) * sd
const BAND1_DEN = 1n;
const BAND2_NUM = 5n; // second half at mean - (BAND2_NUM / BAND2_DEN) * sd
const BAND2_DEN = 2n;
const STOP_BPS = 150n; // sell on -150 bps from the first entry close
const MAX_HOLD_BARS = 300;
const MAX_SLIPPAGE_BPS = 150;

type Order = {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
};

type Bar = {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
};

type Position = { symbol: string; qty: string; cost_quote_units: string };
type Account = {
  cash_quote_units: string;
  positions: Position[];
  equity_quote_units: string;
};

// Integer square root for bigint (Newton's method, floor result).
function isqrt(n: bigint): bigint {
  if (n < 0n) throw new Error('isqrt of negative');
  if (n < 2n) return n;
  let x = n;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }
  return x;
}

// Mean and population standard deviation of the last `n` closes (bigints).
function band(closes: bigint[], n: number): { mean: bigint; sd: bigint } {
  const w = closes.slice(-n);
  let sum = 0n;
  for (const c of w) sum += c;
  const mean = sum / BigInt(w.length);
  let sq = 0n;
  for (const c of w) {
    const d = c - mean;
    sq += d * d;
  }
  const variance = sq / BigInt(w.length);
  return { mean, sd: isqrt(variance) };
}

// Return of `now` vs `then` in basis points (signed, truncated toward zero).
function retBps(now: bigint, then: bigint): bigint {
  if (then === 0n) return 0n;
  return ((now - then) * BPS) / then;
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });

  let warmupBars = 0;
  let seq = -1;
  let cash = 0n;
  let heldQty = 0n;
  let orderNo = 0;

  const closes: bigint[] = [];
  let entryClose: bigint | null = null;
  let entrySeq = -1;
  let legs = 0; // entry legs bought in the current position (0, 1 or 2)

  const nextId = (): string => {
    orderNo += 1;
    return `o${orderNo}`;
  };

  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as Record<string, unknown>;

    if (msg.type === 'hello') {
      const hello = msg as unknown as {
        warmup_bars?: number;
        capital: { quote_units: string };
      };
      warmupBars = hello.warmup_bars ?? 0;
      cash = BigInt(hello.capital.quote_units);
      continue;
    }

    if (msg.type === 'done') {
      break;
    }

    if (msg.type !== 'batch') {
      throw new Error(`unknown message type ${String(msg.type)}`);
    }

    const batch = msg as unknown as {
      seq: number;
      t: number;
      bars: Bar[];
      account: Account;
    };
    seq = batch.seq;
    cash = BigInt(batch.account.cash_quote_units);
    heldQty = 0n;
    for (const p of batch.account.positions) {
      if (p.symbol === SYMBOL) heldQty = BigInt(p.qty);
    }
    for (const b of batch.bars) {
      if (b.symbol === SYMBOL) closes.push(BigInt(b.c));
    }

    const orders: Order[] = [];
    const warmingUp = seq < warmupBars;
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar !== undefined && !warmingUp) {
      const close = BigInt(bar.c);
      const holding = heldQty > 0n;

      const { mean, sd } = band(closes, LOOKBACK);

      if (!holding) {
        // Entry leg 1: half the cash at 2.0 sd below the 240-bar mean.
        if (closes.length >= LOOKBACK && cash > 1000000n) {
          const floor1 = mean - (sd * BAND1_NUM) / BAND1_DEN;
          if (close <= floor1) {
            orders.push({
              side: 'buy',
              client_id: nextId(),
              symbol: SYMBOL,
              notional_quote_units: (cash / 2n).toString(),
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
            entryClose = close;
            entrySeq = seq;
            legs = 1;
          }
        }
      } else if (entryClose !== null) {
        // Entry leg 2: the remaining cash at 2.5 sd below the mean.
        // Exit: reverted to the mean, hit the stop, or held too long.
        const floor2 = mean - (sd * BAND2_NUM) / BAND2_DEN;
        const gain = retBps(close, entryClose);
        const heldBars = seq - entrySeq;
        if (legs === 1 && close <= floor2 && cash > 1000000n) {
          orders.push({
            side: 'buy',
            client_id: nextId(),
            symbol: SYMBOL,
            notional_quote_units: cash.toString(),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          legs = 2;
        } else if (
          close >= mean ||
          gain <= -STOP_BPS ||
          heldBars >= MAX_HOLD_BARS
        ) {
          orders.push({
            side: 'sell',
            client_id: nextId(),
            symbol: SYMBOL,
            qty: heldQty.toString(),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          entryClose = null;
          entrySeq = -1;
          legs = 0;
        }
      } else {
        // Holding without a recorded entry (e.g. warm-up fill): exit on
        // reversion to the mean so the position never rides to the end.
        const { mean } = band(closes, Math.min(LOOKBACK, closes.length));
        if (closes.length >= 2 && close >= mean) {
          orders.push({
            side: 'sell',
            client_id: nextId(),
            symbol: SYMBOL,
            qty: heldQty.toString(),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
        }
      }
    }

    process.stdout.write(
      JSON.stringify({ type: 'reply', seq, orders }) + '\n',
    );
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
