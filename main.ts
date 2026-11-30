// btc-race-24h-20261130-0200: volatility breakout + trend filter, exit mean-reversion.
// Long only, cbBTC/USDC, 1-minute bars, $1,000 paper money.
// Strategi (plan §5, revisi hasil backtest):
//   Entry: close menembus high 60 bar + EMA20 > EMA90 + slope EMA240 (20 bar) > 0
//          + range 20 bar > 22 bps + momentum 60 mnt > 50 bps + range 60 bar < 180 bps.
//   Sizing: 8 irisan $125 (total $1.000), 1 irisan per bar.
//   Exit: target pertama +0,80% jual 50%, trailing 0,60% (aktif setelah gain +0,60%,
//         bukan 5 bar pertama), time stop 240 mnt, hard stop 1,5%.
//   Tanpa reversion exit / forced exit (backtest: keduanya memotong pemenang).
// Semua keputusan dari bar yang sudah close; fill di open bar berikutnya (latensi 1 bar).
// Deterministik: tanpa clock, tanpa acak, tanpa file/network.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// ---- parameter (hasil grid §5.3 + backtest) ----
const EMA_FAST = 20;
const EMA_SLOW = 90;
const SLOPE_LB = 20; // lookback slope EMA240 (bar)
const VOL_MIN_BPS = 22; // range 20 bar minimum (bps)
const MOM60_MIN_BPS = 50; // momentum 60 mnt minimum (bps)
const RANGE60_MAX_BPS = 180; // range 60 bar maksimum = konsolidasi (bps)
const SLICE_USD = 125_000_000n; // $125 per irisan (quote units)
const N_SLICES = 8;
const MIN_SLICE = 115_000_000n; // buffer di atas batas $100
const TARGET_BPS = 80; // target pertama +0,80%
const TRAIL_BPS = 60; // trailing 0,60%
const TRAIL_ARM_GAIN = 0.006; // trailing aktif setelah gain +0,60%
const TIME_STOP_MIN = 240;
const HARD_STOP_BPS = 150; // hard stop 1,5%
const MAX_SLIP_BPS = 200; // 2% dari close terakhir

// ---- state ----
const closes: number[] = [];
const highs: number[] = [];
const lows: number[] = [];
let emaF = 0;
let emaS = 0;
let emaT = 0;
const emaTHist: number[] = [];
let entryBar = -1;
let peak = 0; // close tertinggi sejak entry (raw price)
let targetSold = false;
let trailActive = false;
let slicesFilled = 0;
let slicesTarget = 0;
let sliceNotion = 0n;
let trackedQty = 0n; // qty menurut fill yang diterima (sinkron dengan engine)

function range20Bps(): number {
  const n = closes.length;
  if (n < 20) return 0;
  let h = -Infinity;
  let l = Infinity;
  for (let i = n - 20; i < n; i++) {
    if (highs[i] > h) h = highs[i];
    if (lows[i] < l) l = lows[i];
  }
  return ((h - l) / closes[n - 1]) * 10000;
}

function range60(): { h60: number; l60: number; rangeBps: number } | null {
  const n = closes.length;
  if (n < 61) return null;
  let h = -Infinity;
  let l = Infinity;
  for (let i = n - 61; i < n - 1; i++) {
    if (highs[i] > h) h = highs[i];
    if (lows[i] < l) l = lows[i];
  }
  return { h60: h, l60: l, rangeBps: ((h - l) / closes[n - 1]) * 10000 };
}

function entrySignal(): boolean {
  const n = closes.length;
  if (n < 61) return false;
  const close = closes[n - 1];
  const r = range60();
  if (r === null) return false;
  if (close <= r.h60) return false; // belum breakout dari high 60 bar
  if (r.rangeBps >= RANGE60_MAX_BPS) return false; // bukan konsolidasi
  if (MOM60_MIN_BPS > 0) {
    const mom = ((close - closes[n - 61]) / close) * 10000;
    if (mom < MOM60_MIN_BPS) return false;
  }
  if (!(emaF > emaS)) return false;
  const ref = emaTHist[Math.max(0, n - 1 - SLOPE_LB)];
  if (!(emaT > ref)) return false;
  if (range20Bps() <= VOL_MIN_BPS) return false;
  return true;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] | void {
  // 1. lipat bar terbaru ke histori + indikator (bar sudah close).
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return;
  const close = Number(bar.c);
  closes.push(close);
  highs.push(Number(bar.h));
  lows.push(Number(bar.l));
  if (emaTHist.length === 0) {
    emaF = emaS = emaT = close;
  } else {
    emaF += (2 / (EMA_FAST + 1)) * (close - emaF);
    emaS += (2 / (EMA_SLOW + 1)) * (close - emaS);
    emaT += (2 / 241) * (close - emaT);
  }
  emaTHist.push(emaT);

  // 2. proses fill dari batch ini (order bar sebelumnya, terisi di open bar ini).
  const wasFlat = trackedQty === 0n;
  for (const f of batch.fills) {
    if (f.status !== 'filled' || f.symbol !== SYMBOL) continue;
    const qty = BigInt(f.qty);
    if (f.side === 'buy') {
      trackedQty += qty;
      slicesFilled += 1;
      if (wasFlat) {
        entryBar = state.seq;
        peak = close;
        targetSold = false;
        trailActive = false;
      }
    } else {
      trackedQty -= qty;
      if (trackedQty > 0n) targetSold = true; // jual sebagian = target terjual
      if (trackedQty === 0n) {
        entryBar = -1;
        peak = 0;
        targetSold = false;
        trailActive = false;
        slicesFilled = 0;
        slicesTarget = 0;
      }
    }
  }

  // 3. peak tertinggi sejak entry (untuk trailing).
  if (trackedQty > 0n && close > peak) peak = close;
  if (state.warmingUp) return;

  const pos = state.positions.get(SYMBOL);
  const qty = pos === undefined ? 0n : BigInt(pos.qty);

  // 4. posisi ada: cek exit dulu, lalu lanjutkan scaling.
  if (qty > 0n) {
    const cost = BigInt(pos!.cost);
    const be = (cost * 10_000_000n) / qty; // breakeven (raw price, termasuk fee)
    const gain = (close - Number(be)) / Number(be);
    const barsHeld = state.seq - entryBar;
    // hard stop 1,5%
    if (gain <= -HARD_STOP_BPS / 10000) {
      return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIP_BPS }];
    }
    // target pertama +0,80%: jual 50% (sekali)
    if (!targetSold && gain >= TARGET_BPS / 10000) {
      return [{ side: 'sell', symbol: SYMBOL, qty: qty / 2n, max_slippage_bps: MAX_SLIP_BPS }];
    }
    // trailing: aktif setelah gain +0,60% (atau target terjual), bukan 5 bar pertama
    if (gain >= TRAIL_ARM_GAIN || targetSold) trailActive = true;
    if (trailActive && barsHeld >= 5 && close < peak * (1 - TRAIL_BPS / 10000)) {
      return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIP_BPS }];
    }
    // time stop 240 mnt
    if (barsHeld >= TIME_STOP_MIN) {
      return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIP_BPS }];
    }
    // lanjutkan scaling bila masih ada irisan
    if (slicesFilled < slicesTarget) {
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: sliceNotion, max_slippage_bps: MAX_SLIP_BPS }];
    }
    return;
  }

  // 5. flat: cek entry.
  if (entrySignal()) {
    const sl = SLICE_USD < state.cash / BigInt(N_SLICES) ? SLICE_USD : state.cash / BigInt(N_SLICES);
    if (sl < MIN_SLICE) return;
    slicesTarget = N_SLICES;
    sliceNotion = sl;
    slicesFilled = 0;
    targetSold = false;
    trailActive = false;
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: sl, max_slippage_bps: MAX_SLIP_BPS }];
  }
}

await runBars({ onBatch });
