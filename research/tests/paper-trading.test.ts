import test from "node:test";
import assert from "node:assert/strict";
import {
  checkPaperSignal,
  PaperTradingEngine,
  PAPER_DEFAULT_CONFIG,
} from "../../src/paper-trading.ts";
import type { Candle } from "../../src/macd.ts";

function generateTestCandles(count: number, trend: "up" | "flat" | "down" = "up"): Candle[] {
  const candles: Candle[] = [];
  let basePrice = 100;
  const now = Date.now();

  for (let i = 0; i < count; i++) {
    const time = now - (count - i) * 60_000;
    let open = basePrice;
    let close = basePrice;
    let high = basePrice;
    let low = basePrice;

    if (trend === "up") {
      open = basePrice;
      close = basePrice + 1.0; // Up candle
      high = close + 0.1;      // Upper shadow = 0.1 < 0.3 * 1.0 = 0.3
      low = open + 0.2;        // Low is strictly above previous close and above MA
      basePrice = close;
    } else {
      open = basePrice;
      close = basePrice - 1.0;
      high = open + 0.1;
      low = close - 0.1;
      basePrice = close;
    }

    candles.push({ time, open, high, low, close, volume: 1000 });
  }

  return candles;
}

test("checkPaperSignal: correctly detects signals matching 30m amplitude and all criteria", () => {
  // Generate 50 steadily rising candles
  const candles = generateTestCandles(50, "up");
  // Set dayChangePercent = 20%
  // 30m amplitude = (high30 - low30) / low30 = (150.1 - 120.2) / 120.2 = ~24.8%
  // required amp = 20 / 12 = 1.67%, so amp30Percent >> 1.67%
  const signal = checkPaperSignal("TESTUSDT", 20, candles, PAPER_DEFAULT_CONFIG);

  assert.ok(signal != null, "Signal should be detected on rising candles without MA support");
  assert.ok(signal.streakCount >= 2, "Streak count must be >= 2");
  assert.ok(signal.amp30Percent >= 20 / 12, "30m amplitude must exceed 24h / 12");
  assert.ok(signal.upperShadowRatio >= 0.005 && signal.upperShadowRatio < 0.3, "Upper shadow must be between 0.5% and 30%");
  assert.ok(signal.greenRatio > 0.70, "Green ratio must be > 70%");
  assert.ok(signal.consecutiveGreenBars >= 7, "Consecutive green bars must be >= 7");
});

test("checkPaperSignal: rejects flat top candle when upper shadow < 0.5% of body", () => {
  const candles = generateTestCandles(50, "up");
  const closedIdx = candles.length - 2;
  candles[closedIdx].high = candles[closedIdx].close; // Flat top (0 upper shadow)

  const signal = checkPaperSignal("TESTUSDT", 20, candles, PAPER_DEFAULT_CONFIG);
  assert.equal(signal, null, "Should reject flat top candle without upper shadow");
});

test("checkPaperSignal: rejects when 30m amplitude is below 24h / 12", () => {
  // Create flat candles with minimal amplitude
  const candles: Candle[] = [];
  const now = Date.now();
  let basePrice = 100;
  for (let i = 0; i < 50; i++) {
    const time = now - (50 - i) * 60_000;
    const open = basePrice;
    const close = basePrice + 0.01;
    const high = close + 0.002;
    const low = open + 0.005;
    basePrice = close;
    candles.push({ time, open, high, low, close, volume: 1000 });
  }

  // 24h gain = 60%, required amplitude = 60 / 12 = 5%
  // But our candles only moved 0.01 * 30 = 0.3%, so amp < 5%
  const signal = checkPaperSignal("TESTUSDT", 60, candles, PAPER_DEFAULT_CONFIG);
  assert.equal(signal, null, "Should reject when 30m amplitude is insufficient");
});

test("checkPaperSignal: rejects when streak is not up or count < 2", () => {
  const candles = generateTestCandles(50, "down");
  const signal = checkPaperSignal("TESTUSDT", 20, candles, PAPER_DEFAULT_CONFIG);
  assert.equal(signal, null, "Should reject downward streak");
});

test("checkPaperSignal: rejects when upper shadow >= 30% of body", () => {
  const candles = generateTestCandles(50, "up");
  const closedIdx = candles.length - 2;
  const body = candles[closedIdx].close - candles[closedIdx].open;
  candles[closedIdx].high = candles[closedIdx].close + body * 0.5; // upper shadow = 50% of body

  const signal = checkPaperSignal("TESTUSDT", 20, candles, PAPER_DEFAULT_CONFIG);
  assert.equal(signal, null, "Should reject when upper shadow is >= 30% of body");
});

test("PaperTradingEngine: 10x leverage, 10u margin, two-stage dynamic exit execution (TP1 -> TP2)", () => {
  const engine = new PaperTradingEngine({
    initialBalanceUsdt: 100,
    leverage: 10,
    marginUsdt: 10,
    exitX: 60,
    exitN: 1.5,
    exitM: 3.0,
    storageFile: null,
  });

  const now = 1700000000000;
  const entryPrice = 100.0;
  const dayChangePercent = 30.0; // 30%

  // Expected levels:
  // tp1Percent = 30 / 60 = 0.5% -> tp1Price = 100 * (1 - 0.005) = 99.5
  // sl1Percent = 30 / 60 = 0.5% -> sl1Price = 100 * (1 + 0.005) = 100.5
  // sl2Percent = 30 * 1.5 / 60 = 0.75% -> sl2Price = 100 * (1 + 0.0075) = 100.75
  // tp2Percent = 30 * 3.0 / 60 = 1.5% -> tp2Price = 100 * (1 - 0.015) = 98.5

  const pos = engine.openPosition({
    symbol: "ALPHAUSDT",
    dayChangePercent,
    rank: 1,
    entryPrice,
    entryTime: now,
    signal: {
      candle: { time: now - 60000, open: 98, high: 100.05, low: 97.9, close: 100, volume: 100 },
      streakCount: 3,
      amp30Percent: 8.5,
      upperShadowRatio: 0.1,
      greenRatio: 0.8,
      consecutiveGreenBars: 8,
    },
  });

  assert.equal(pos.status, "OPEN");
  assert.equal(pos.leverage, 10);
  assert.equal(pos.marginUsdt, 10);
  assert.equal(pos.notionalUsdt, 100);
  assert.equal(pos.remainingFraction, 1.0);
  assert.ok(Math.abs(pos.tp1Price - 99.5) < 1e-4);
  assert.ok(Math.abs(pos.sl1Price - 100.5) < 1e-4);
  assert.ok(Math.abs(pos.sl2Price - 100.75) < 1e-4);
  assert.ok(Math.abs(pos.tp2Price - 98.5) < 1e-4);
  assert.equal(pos.timeoutAt, now + 15 * 60 * 1000);

  // Initial account state
  const acct1 = engine.getAccount();
  assert.equal(acct1.usedMarginUsdt, 10);
  assert.equal(acct1.availableMarginUsdt, 90);

  // Tick 1: Price drops to 99.5 -> triggers Stage 1 Target (TP1)
  engine.onTick({
    symbol: "ALPHAUSDT",
    price: 99.5,
    qty: 10,
    time: now + 60_000,
  });

  const partialPos = engine.getPosition("ALPHAUSDT")!;
  assert.ok(partialPos != null, "Position should still be active");
  assert.equal(partialPos.status, "PARTIAL");
  assert.equal(partialPos.remainingFraction, 0.5);
  assert.equal(partialPos.exits.length, 1);
  assert.equal(partialPos.exits[0].reason, "target");
  assert.ok(partialPos.realizedNetPnlUsdt > 0, "Stage 1 net PnL should be positive");

  // Tick 2: Price drops to 98.5 -> triggers Stage 2 Target (TP2)
  engine.onTick({
    symbol: "ALPHAUSDT",
    price: 98.5,
    qty: 10,
    time: now + 120_000,
  });

  assert.equal(engine.hasActivePosition("ALPHAUSDT"), false, "Position should be closed");
  const summary = engine.getSummary();
  assert.equal(summary.totalTrades, 1);
  assert.equal(summary.winningTrades, 1);
  assert.equal(summary.winRate, 100);
  assert.ok(summary.totalNetPnlUsdt > 0, "Total net PnL should be positive");

  // Account balance updated
  const acct2 = summary.account;
  assert.equal(acct2.usedMarginUsdt, 0);
  assert.ok(acct2.balanceUsdt > 100, "Account balance should increase from realized profit");
  assert.ok(acct2.accountRoiPercent > 0, "Account ROI should be positive");
});

test("PaperTradingEngine: two-stage recovery (SL1 triggered -> TP2 triggered)", () => {
  const engine = new PaperTradingEngine({
    initialBalanceUsdt: 100,
    leverage: 10,
    marginUsdt: 10,
    exitX: 60,
    exitN: 1.5,
    exitM: 3.0,
    storageFile: null,
  });

  const now = 1700000000000;
  const entryPrice = 100.0;
  const dayChangePercent = 30.0;

  engine.openPosition({
    symbol: "BETAUSDT",
    dayChangePercent,
    rank: 2,
    entryPrice,
    entryTime: now,
    signal: {
      candle: { time: now - 60000, open: 98, high: 100.05, low: 97.9, close: 100, volume: 100 },
      streakCount: 2,
      amp30Percent: 7.2,
      upperShadowRatio: 0.1,
      greenRatio: 0.75,
      consecutiveGreenBars: 7,
    },
  });

  // Tick 1: Price rises to 100.5 -> triggers Stage 1 Stop (SL1)
  engine.onTick({
    symbol: "BETAUSDT",
    price: 100.5,
    qty: 10,
    time: now + 60_000,
  });

  const pos = engine.getPosition("BETAUSDT")!;
  assert.equal(pos.status, "PARTIAL");
  assert.equal(pos.exits[0].reason, "stop");
  assert.ok(pos.realizedNetPnlUsdt < 0, "Stage 1 PnL should be negative");

  // Tick 2: Price reverses and plunges to 98.5 -> triggers Stage 2 Target (TP2)
  engine.onTick({
    symbol: "BETAUSDT",
    price: 98.5,
    qty: 10,
    time: now + 180_000,
  });

  assert.equal(engine.hasActivePosition("BETAUSDT"), false);
  const state = engine.getState();
  const trade = state.closedPositions[0];
  assert.equal(trade.exits.length, 2);
  assert.equal(trade.exits[0].reason, "stop");
  assert.equal(trade.exits[1].reason, "target");
  assert.ok(trade.totalNetPnlUsdt > 0, "Whole-position trade should recover into profit");
  assert.ok(trade.roePercent > 0, "ROE should be positive on recovery");
});

test("PaperTradingEngine: 15-minute timeout closes remaining position at market", () => {
  const engine = new PaperTradingEngine({
    initialBalanceUsdt: 100,
    leverage: 10,
    marginUsdt: 10,
    holdMinutes: 15,
    storageFile: null,
  });

  const now = 1700000000000;
  const entryPrice = 100.0;

  engine.openPosition({
    symbol: "GAMMAUSDT",
    dayChangePercent: 20,
    entryPrice,
    entryTime: now,
    signal: {
      candle: { time: now - 60000, open: 98, high: 100.05, low: 97.9, close: 100, volume: 100 },
      streakCount: 2,
      amp30Percent: 6.0,
      upperShadowRatio: 0.1,
      greenRatio: 0.75,
      consecutiveGreenBars: 7,
    },
  });

  // Price fluctuates without hitting stops/targets
  engine.onTick({
    symbol: "GAMMAUSDT",
    price: 99.8,
    qty: 10,
    time: now + 5 * 60_000,
  });
  assert.equal(engine.getPosition("GAMMAUSDT")?.status, "OPEN");

  // 15 minutes elapse
  engine.onTick({
    symbol: "GAMMAUSDT",
    price: 99.7,
    qty: 10,
    time: now + 15 * 60_000,
  });

  assert.equal(engine.hasActivePosition("GAMMAUSDT"), false, "Position should be closed on timeout");
  const closed = engine.getState().closedPositions[0];
  assert.equal(closed.finalReason, "timeout");
  assert.equal(closed.exits.length, 2);
  assert.equal(closed.exits[0].reason, "timeout");
  assert.equal(closed.exits[1].reason, "timeout");
});

test("PaperTradingEngine: pending limit order placement (N=100) and fill on upward spike", () => {
  const engine = new PaperTradingEngine({
    initialBalanceUsdt: 100,
    leverage: 10,
    marginUsdt: 10,
    limitDivisor: 100, // N = 100
    limitExpireMinutes: 3,
    storageFile: null,
  });

  const now = 1700000000000;
  const basePrice = 100.0;
  const dayChangePercent = 40.0; // 40% -> offset = 40 / 100 = 0.40%
  // limitPrice = 100 * (1 + 0.004) = 100.4

  const order = engine.createPendingOrder({
    symbol: "LIMITUSDT",
    dayChangePercent,
    basePrice,
    now,
    signal: {
      candle: { time: now - 60000, open: 98, high: 100.05, low: 97.9, close: 100, volume: 100 },
      streakCount: 3,
      amp30Percent: 8.0,
      upperShadowRatio: 0.1,
      greenRatio: 0.8,
      consecutiveGreenBars: 8,
    },
  });

  assert.equal(order.limitPrice, 100.4);
  assert.equal(order.limitOffsetPercent, 0.4);
  assert.equal(engine.hasPendingOrder("LIMITUSDT"), true);
  assert.equal(engine.hasActivePosition("LIMITUSDT"), false);

  // Tick 1: price is 100.2, does not hit limit price (100.4)
  engine.onTick({
    symbol: "LIMITUSDT",
    price: 100.2,
    qty: 10,
    time: now + 10_000,
  });
  assert.equal(engine.hasPendingOrder("LIMITUSDT"), true);
  assert.equal(engine.hasActivePosition("LIMITUSDT"), false);

  // Tick 2: upward spike hits 100.4 -> fills as active short position
  engine.onTick({
    symbol: "LIMITUSDT",
    price: 100.45,
    qty: 10,
    time: now + 20_000,
  });
  assert.equal(engine.hasPendingOrder("LIMITUSDT"), false, "Pending order should be removed after fill");
  assert.equal(engine.hasActivePosition("LIMITUSDT"), true, "Should have active position after fill");

  const pos = engine.getPosition("LIMITUSDT")!;
  assert.equal(pos.entryPrice, 100.4, "Entry price must be the limit order price");
  assert.equal(pos.entryTime, now + 20_000, "Entry time must be fill tick time");
  // TP1 based on 100.4: tp1Percent = 40 / 50 = 0.8% -> 100.4 * (1 - 0.008) = 99.5968
  // SL1 based on 100.4: sl1Percent = 40 / 50 = 0.8% -> 100.4 * (1 + 0.008) = 101.2032
  assert.ok(Math.abs(pos.tp1Price - 100.4 * (1 - 0.008)) < 1e-4);
  assert.ok(Math.abs(pos.sl1Price - 100.4 * (1 + 0.008)) < 1e-4);
});

test("PaperTradingEngine: pending limit order expires after limitExpireMinutes", () => {
  const engine = new PaperTradingEngine({
    initialBalanceUsdt: 100,
    limitDivisor: 100,
    limitExpireMinutes: 3,
    storageFile: null,
  });

  const now = 1700000000000;
  engine.createPendingOrder({
    symbol: "EXPIREUSDT",
    dayChangePercent: 30.0,
    basePrice: 50.0,
    now,
    signal: {
      candle: { time: now - 60000, open: 49, high: 50.02, low: 48.9, close: 50, volume: 100 },
      streakCount: 2,
      amp30Percent: 5.0,
      upperShadowRatio: 0.1,
      greenRatio: 0.75,
      consecutiveGreenBars: 7,
    },
  });

  assert.equal(engine.hasPendingOrder("EXPIREUSDT"), true);

  // Advance time past 3 minutes
  engine.onTick({
    symbol: "EXPIREUSDT",
    price: 50.05,
    qty: 1,
    time: now + 3 * 60_000 + 1000,
  });

  assert.equal(engine.hasPendingOrder("EXPIREUSDT"), false, "Order should expire and be canceled");
  assert.equal(engine.hasActivePosition("EXPIREUSDT"), false);
});

test("PaperTradingEngine: reset restores account balance and clears all orders/positions", () => {
  const engine = new PaperTradingEngine({
    initialBalanceUsdt: 100,
    storageFile: null,
  });

  const now = 1700000000000;
  // 1. Create a pending order
  engine.createPendingOrder({
    symbol: "PENDING1",
    dayChangePercent: 25,
    basePrice: 10,
    now,
    signal: {
      candle: { time: now - 60000, open: 9.8, high: 10.01, low: 9.7, close: 10, volume: 100 },
      streakCount: 2,
      amp30Percent: 5.0,
      upperShadowRatio: 0.1,
      greenRatio: 0.8,
      consecutiveGreenBars: 7,
    },
  });

  // 2. Open an active position
  engine.openPosition({
    symbol: "ACTIVE1",
    signalType: "rebound",
    dayChangePercent: 30,
    entryPrice: 20,
    entryTime: now,
    signal: {
      candle: { time: now - 60000, open: 19.5, high: 20.02, low: 19.4, close: 20, volume: 100 },
      streakCount: 2,
      amp30Percent: 6.0,
      upperShadowRatio: 0.1,
      greenRatio: 0.8,
      consecutiveGreenBars: 7,
    },
  });

  assert.equal(engine.getPendingOrders().length, 1);
  assert.equal(engine.hasActivePosition("ACTIVE1"), true);

  // 3. Reset
  engine.reset();

  assert.equal(engine.getPendingOrders().length, 0, "Pending orders should be empty after reset");
  assert.equal(engine.hasActivePosition("ACTIVE1"), false, "Active positions should be empty after reset");
  assert.equal(engine.getState().closedPositions.length, 0, "Closed positions should be empty after reset");
  assert.equal(engine.getAccount().balanceUsdt, 100, "Account balance should be restored to initial 100 USDT");
  assert.equal(engine.getAccount().totalPnlUsdt, 0);
  assert.equal(engine.getSummary().totalTrades, 0);
});

test("PaperTradingEngine: records signalType and signalLabel for 新高顶背离, 首次跌10%, and 跌到20%+", () => {
  const engine = new PaperTradingEngine({
    initialBalanceUsdt: 100,
    leverage: 10,
    marginUsdt: 10,
    storageFile: null,
  });

  const now = 1700000000000;

  // 1. Open streak signal position
  const streakPos = engine.openPosition({
    symbol: "STRKUSDT",
    dayChangePercent: 25.0,
    rank: 2,
    entryPrice: 50.0,
    entryTime: now,
    signalType: "streak",
    signalLabel: "新高顶背离",
    exitParams: { holdMinutes: 15, exitX: 50, exitN: 1.5, exitM: 3.0 },
    signal: {
      candle: { time: now - 60000, open: 49, high: 50.02, low: 48.9, close: 50, volume: 100 },
      streakCount: 3,
      amp30Percent: 5.0,
      upperShadowRatio: 0.1,
      greenRatio: 0.8,
      consecutiveGreenBars: 8,
    },
  });

  assert.equal(streakPos.signalType, "streak");
  assert.equal(streakPos.signalLabel, "新高顶背离");
  assert.equal(streakPos.exitParams?.holdMinutes, 15);
  assert.equal(streakPos.exitParams?.exitX, 50);

  // 2. Create rebound pending order (Signal 2: 首次跌10%)
  const reboundOrder = engine.createPendingOrder({
    symbol: "REBUSDT",
    dayChangePercent: 35.0,
    rank: 1,
    basePrice: 100.0,
    signalType: "rebound",
    signalLabel: "首次跌10%",
    exitParams: { holdMinutes: 30, exitX: 35, exitN: 2.0, exitM: 1.5 },
    now,
    signal: {
      candle: { time: now - 60000, open: 101, high: 101.5, low: 99.5, close: 100, volume: 100 },
      streakCount: 1,
      amp30Percent: 12.0,
      upperShadowRatio: 0.35,
      greenRatio: 0.7,
      consecutiveGreenBars: 3,
    },
  });

  assert.equal(reboundOrder.signalType, "rebound");
  assert.equal(reboundOrder.signalLabel, "首次跌10%");
  assert.equal(reboundOrder.exitParams?.exitX, 35);

  // 3. Fill the rebound pending order
  engine.onTick({
    symbol: "REBUSDT",
    price: reboundOrder.limitPrice,
    qty: 1,
    time: now + 30000,
  });

  const reboundPos = engine.getPosition("REBUSDT")!;
  assert.ok(reboundPos != null);
  assert.equal(reboundPos.signalType, "rebound");
  assert.equal(reboundPos.signalLabel, "首次跌10%");
  assert.equal(reboundPos.exitParams?.exitX, 35);
  assert.equal(reboundPos.exitParams?.exitN, 2.0);
  assert.equal(reboundPos.exitParams?.exitM, 1.5);
  assert.equal(reboundPos.exitParams?.holdMinutes, 30);

  // 4. Create and fill deep_rebound position (Signal 3: 跌到20%+)
  const deepPos = engine.openPosition({
    symbol: "DEEPUSDT",
    dayChangePercent: 18.0,
    rank: 5,
    entryPrice: 80.0,
    entryTime: now + 60000,
    signalType: "deep_rebound",
    exitParams: { holdMinutes: 30, exitX: 35, exitN: 2.0, exitM: 4.0 },
    signal: {
      candle: { time: now, open: 79, high: 80.5, low: 78.5, close: 80, volume: 100 },
      streakCount: 1,
      amp30Percent: 6.0,
      upperShadowRatio: 0.2,
      greenRatio: 0.75,
      consecutiveGreenBars: 4,
    },
  });

  assert.equal(deepPos.signalType, "deep_rebound");
  assert.equal(deepPos.signalLabel, "跌到20%+"); // Auto-mapped by formatSignalLabel
  assert.equal(deepPos.exitParams?.holdMinutes, 30);
  assert.equal(deepPos.exitParams?.exitM, 4.0);

  // 5. Create hourly_suppression position (Signal 6: 小时线压制)
  const hourlyPos = engine.openPosition({
    symbol: "HLYUSDT",
    dayChangePercent: 12.0,
    rank: 4,
    entryPrice: 60.0,
    entryTime: now + 120000,
    signalType: "hourly_suppression",
    exitParams: { holdMinutes: 30, tp1Percent: 3.5, tp2Percent: 8.0, stopLossPercent: 7.0 },
    signal: {
      candle: { time: now + 60000, open: 59.5, high: 60.8, low: 59.2, close: 60.0, volume: 100 },
      streakCount: 3,
      amp30Percent: 4.0,
      upperShadowRatio: 0.1,
      greenRatio: 1.0,
      consecutiveGreenBars: 3,
    },
  });

  assert.equal(hourlyPos.signalType, "hourly_suppression");
  assert.equal(hourlyPos.signalLabel, "小时线压制");
  assert.equal(hourlyPos.exitParams?.holdMinutes, 30);
  assert.equal(hourlyPos.exitParams?.tp1Percent, 3.5);
  assert.equal(hourlyPos.exitParams?.tp2Percent, 8.0);
  assert.equal(hourlyPos.exitParams?.stopLossPercent, 7.0);
});

test("PaperTradingEngine: executes extreme stop loss at candle high or spiking tick price when stopAtHigh=true", () => {
  const engine = new PaperTradingEngine({
    initialBalanceUsdt: 100,
    leverage: 10,
    marginUsdt: 10,
    takerFeeBps: 0,
    slippageBps: 0,
    stopAtHigh: true,
    storageFile: null,
  });

  const now = 1700000000000;
  // entry = 100, dayChange = 30%, exitX = 50 -> sl1 = 30/50 = 0.6% -> sl1Price = 100.6
  engine.openPosition({
    symbol: "EXTREMEUSDT",
    dayChangePercent: 30.0,
    entryPrice: 100.0,
    entryTime: now,
    signal: {
      candle: { time: now - 60000, open: 98, high: 100.05, low: 97.9, close: 100, volume: 100 },
      streakCount: 2,
      amp30Percent: 7.2,
      upperShadowRatio: 0.1,
      greenRatio: 0.75,
      consecutiveGreenBars: 7,
    },
  });

  // Tick triggers SL1 with price=100.7 and currentCandleHigh=101.5 (extreme upper wick)
  engine.onTick(
    {
      symbol: "EXTREMEUSDT",
      price: 100.7,
      qty: 1,
      time: now + 30000,
    },
    101.5
  );

  const pos = engine.getPosition("EXTREMEUSDT")!;
  assert.equal(pos.status, "PARTIAL");
  assert.equal(pos.exits[0].reason, "stop");
  // Exit price must be the extreme candle high (101.5), not the standard sl1Price (100.6)
  assert.equal(pos.exits[0].exitPrice, 101.5);
  // Gross loss on 50 USDT notional = 50 * (100 - 101.5) / 100 = -0.75 USDT
  assert.ok(Math.abs(pos.realizedNetPnlUsdt - (-0.75)) < 1e-4);
});

test("PaperTradingEngine: LONG position opens with inverted price thresholds (TP above, SL below)", () => {
  const engine = new PaperTradingEngine({
    initialBalanceUsdt: 100,
    marginUsdt: 20,
    leverage: 3,
    storageFile: null,
  });

  const now = 1700000000000;
  const pos = engine.openPosition({
    symbol: "LONGTOKENUSDT",
    side: "LONG",
    dayChangePercent: 30.0,
    entryPrice: 10.0,
    entryTime: now,
    signalType: "w_bottom_divergence",
    signalLabel: "左侧3W底背离",
    exitParams: {
      holdMinutes: 90,
      tp1Percent: 3.0,
      tp2Percent: 8.0,
      stopLossPercent: 4.0,
      stopLoss2Percent: 8.0,
      moveSlToEntryAfterTp1: true,
      leverage: 3,
    },
    signal: {
      candle: { time: now - 60000, open: 10.2, high: 10.3, low: 9.9, close: 10.0, volume: 1000 },
      streakCount: 0,
      amp30Percent: 12.0,
      upperShadowRatio: 0,
      greenRatio: 0,
      consecutiveGreenBars: 0,
    },
  });

  assert.equal(pos.side, "LONG");
  assert.equal(pos.signalType, "w_bottom_divergence");
  assert.equal(pos.signalLabel, "左侧3W底背离");
  assert.equal(pos.leverage, 3);
  assert.equal(pos.marginUsdt, 20);
  assert.equal(pos.notionalUsdt, 60);

  // TP must be ABOVE entry: 10 * (1 + 0.03) = 10.30
  assert.ok(Math.abs(pos.tp1Price - 10.30) < 1e-4);
  // SL1 must be BELOW entry: 10 * (1 - 0.04) = 9.60
  assert.ok(Math.abs(pos.sl1Price - 9.60) < 1e-4);
  // TP2 must be ABOVE entry: 10 * (1 + 0.08) = 10.80
  assert.ok(Math.abs(pos.tp2Price - 10.80) < 1e-4);
  // SL2 must be BELOW entry: 10 * (1 - 0.08) = 9.20
  assert.ok(Math.abs(pos.sl2Price - 9.20) < 1e-4);
});

test("PaperTradingEngine: LONG position executes 2-stage TP and locks breakeven correctly", () => {
  const engine = new PaperTradingEngine({
    initialBalanceUsdt: 100,
    marginUsdt: 20,
    leverage: 3,
    takerFeeBps: 0,
    slippageBps: 0,
    storageFile: null,
  });

  const now = 1700000000000;
  const pos = engine.openPosition({
    symbol: "BULLUSDT",
    side: "LONG",
    dayChangePercent: 30.0,
    entryPrice: 100.0,
    entryTime: now,
    signalType: "w_bottom_divergence",
    exitParams: {
      holdMinutes: 60,
      tp1Percent: 3.0,
      tp2Percent: 8.0,
      stopLossPercent: 7.0,
      moveSlToEntryAfterTp1: true,
      leverage: 3,
    },
    signal: {
      candle: { time: now - 60000, open: 105, high: 106, low: 99, close: 100, volume: 1000 },
      streakCount: 0,
      amp30Percent: 15.0,
      upperShadowRatio: 0,
      greenRatio: 0,
      consecutiveGreenBars: 0,
    },
  });

  // 1. Tick reaches 103.0 -> triggers Stage 1 TP (+3.0%)
  engine.onTick({
    symbol: "BULLUSDT",
    price: 103.05,
    qty: 1,
    time: now + 60000,
  });

  assert.equal(pos.status, "PARTIAL");
  assert.equal(pos.remainingFraction, 0.5);
  assert.equal(pos.exits.length, 1);
  assert.equal(pos.exits[0].reason, "target");
  // Stage 1 notional = 60 * 0.5 = 30 USDT. Gain = 30 * +3% = +0.9 USDT
  assert.ok(Math.abs(pos.realizedNetPnlUsdt - 0.9) < 1e-4);
  // With zero costs, breakeven is exactly the entry price.
  assert.equal(pos.isBreakevenArmed, true);
  assert.equal(pos.sl2Price, 100);

  // 2. Tick reaches 108.0 -> triggers Stage 2 TP (+8.0%)
  engine.onTick({
    symbol: "BULLUSDT",
    price: 108.10,
    qty: 1,
    time: now + 120000,
  });

  assert.equal(pos.status, "CLOSED");
  assert.equal(pos.remainingFraction, 0);
  assert.equal(pos.exits.length, 2);
  assert.equal(pos.exits[1].reason, "target");
  // Stage 2 gain = 30 * +8% = +2.4 USDT
  // Total trade net = 0.9 + 2.4 = +3.3 USDT
  assert.ok(Math.abs(pos.totalNetPnlUsdt - 3.3) < 1e-4);
  // Account balance grew from 100 to 103.3 USDT
  assert.ok(Math.abs(engine.getAccount().balanceUsdt - 103.3) < 1e-4);
});

test("PaperTradingEngine: LONG position stop-loss triggers with stopAtLow candle low execution", () => {
  const engine = new PaperTradingEngine({
    initialBalanceUsdt: 100,
    marginUsdt: 20,
    leverage: 3,
    takerFeeBps: 0,
    slippageBps: 0,
    stopAtLow: true,
    storageFile: null,
  });

  const now = 1700000000000;
  const pos = engine.openPosition({
    symbol: "DIPUSDT",
    side: "LONG",
    dayChangePercent: 25.0,
    entryPrice: 100.0,
    entryTime: now,
    signalType: "w_bottom_divergence",
    exitParams: {
      holdMinutes: 90,
      exitX: 50,
      exitN: 2.0,
      exitM: 2.0,
      leverage: 3,
    },
    signal: {
      candle: { time: now - 60000, open: 102, high: 103, low: 99.5, close: 100, volume: 1000 },
      streakCount: 0,
      amp30Percent: 10.0,
      upperShadowRatio: 0,
      greenRatio: 0,
      consecutiveGreenBars: 0,
    },
  });

  // sl1 = 25/50 = 0.5% -> sl1Price = 99.50. sl2 = 25*2/50 = 1.0% -> sl2Price = 99.00.
  // 1. Tick dips to 99.3 with candle low piercing to 99.2
  engine.onTick(
    {
      symbol: "DIPUSDT",
      price: 99.3,
      qty: 1,
      time: now + 30000,
    },
    undefined, // currentCandleHigh
    99.2       // currentCandleLow
  );

  assert.equal(pos.status, "PARTIAL");
  assert.equal(pos.remainingFraction, 0.5);
  assert.equal(pos.exits[0].reason, "stop");
  // With stopAtLow=true, exitPrice is the extreme candle low (99.2)
  assert.equal(pos.exits[0].exitPrice, 99.2);
  // Loss on 30 USDT stage notional = 30 * (99.2 - 100)/100 = -0.24 USDT
  assert.ok(Math.abs(pos.realizedNetPnlUsdt - (-0.24)) < 1e-4);

  // 2. Next tick dips to 98.9 with candle low piercing to 98.5 -> triggers Stage 2 SL
  engine.onTick(
    {
      symbol: "DIPUSDT",
      price: 98.9,
      qty: 1,
      time: now + 60000,
    },
    undefined,
    98.5
  );

  assert.equal(pos.status, "CLOSED");
  assert.equal(pos.remainingFraction, 0);
  assert.equal(pos.exits[1].reason, "stop");
  assert.equal(pos.exits[1].exitPrice, 98.5);
  // Stage 2 loss = 30 * (98.5 - 100)/100 = -0.45 USDT
  // Total loss = -0.24 + -0.45 = -0.69 USDT
  assert.ok(Math.abs(pos.totalNetPnlUsdt - (-0.69)) < 1e-4);
});

test("PaperTradingEngine: supports 5 simultaneous positions (3 Shorts + 2 Longs) filling 100% margin safely", () => {
  const engine = new PaperTradingEngine({
    initialBalanceUsdt: 100,
    marginRate: 0.20,
    maxPositions: 5,
    maxPositionsPerStrategy: 1,
    storageFile: null,
  });

  const now = 1700000000000;
  const dummySignal = {
    candle: { time: now - 60000, open: 100, high: 101, low: 99, close: 100, volume: 100 },
    streakCount: 2,
    amp30Percent: 8,
    upperShadowRatio: 0.1,
    greenRatio: 0.8,
    consecutiveGreenBars: 5,
  };

  // 1. Short 1: 新高闪击 (streak)
  engine.openPosition({
    symbol: "SHORT_STREAK",
    side: "SHORT",
    dayChangePercent: 30,
    entryPrice: 100,
    entryTime: now,
    signalType: "streak",
    signal: dummySignal,
  });

  // 2. Short 2: 跌到20%+ (deep_rebound)
  engine.openPosition({
    symbol: "SHORT_DEEP",
    side: "SHORT",
    dayChangePercent: 25,
    entryPrice: 50,
    entryTime: now,
    signalType: "deep_rebound",
    signal: dummySignal,
  });

  // 3. Short 3: 首次跌10% (rebound)
  engine.openPosition({
    symbol: "SHORT_REB",
    side: "SHORT",
    dayChangePercent: 35,
    entryPrice: 20,
    entryTime: now,
    signalType: "rebound",
    signal: dummySignal,
  });

  // 4. Long 1: 左侧3W底背离 (w_bottom_divergence)
  engine.openPosition({
    symbol: "LONG_WBOTTOM",
    side: "LONG",
    dayChangePercent: 26,
    entryPrice: 5,
    entryTime: now,
    signalType: "w_bottom_divergence",
    signal: dummySignal,
  });

  // All 4 active strategies are concurrently running!
  const state = engine.getState();
  assert.equal(state.activePositions.length, 4, "4 core strategies concurrently running");
  assert.equal(engine.countPositionsByStrategy("streak"), 1);
  assert.equal(engine.countPositionsByStrategy("deep_rebound"), 1);
  assert.equal(engine.countPositionsByStrategy("rebound"), 1);
  assert.equal(engine.countPositionsByStrategy("w_bottom_divergence"), 1);

  // Each takes 20 USDT margin, total used = 80 USDT
  assert.equal(engine.calculateUsedMargin(), 80);
});

test("PaperTradingEngine: default enables 1245 configuration (w_bottom, rebound, streak, deep_rebound)", () => {
  const engine = new PaperTradingEngine({ storageFile: null });
  const cfg = engine.getConfig();

  assert.equal(cfg.enableWBottomDivergence, true, "enableWBottomDivergence must be true by default (策略 1)");
  assert.equal(cfg.enableRebound, true, "enableRebound must be true by default (策略 2)");
  assert.equal(cfg.enableStreak, true, "enableStreak must be true by default (策略 4)");
  assert.equal(cfg.enableDeepRebound, true, "enableDeepRebound must be true by default (策略 5)");
  assert.equal(cfg.enableLongs, true, "enableLongs must be true by default");
});

test("PaperTradingEngine: updateConfig dynamically updates nested sub-strategy parameters via API", () => {
  const engine = new PaperTradingEngine({ storageFile: null });

  assert.equal(engine.getConfig().reboundConfig?.minGreenRatio20, 0.55);
  assert.equal(engine.getConfig().streakConfig?.divergenceLookbackMax, 20);

  engine.updateConfig({
    reboundConfig: { minGreenRatio20: 0.60 },
    streakConfig: { divergenceLookbackMax: 25 },
  });

  const updated = engine.getConfig();
  assert.equal(updated.reboundConfig?.minGreenRatio20, 0.60);
  assert.equal(updated.streakConfig?.divergenceLookbackMax, 25);
});

test("getLeverageForWinRate & capLeverageByStopLoss: safely map win rate and cap single-trade SL risk", async () => {
  const { getLeverageForWinRate, capLeverageByStopLoss } = await import("../../src/trading-core.ts");

  // > 80% -> 5x (capped at 5x, never 10x)
  assert.equal(getLeverageForWinRate(81), 5);
  assert.equal(getLeverageForWinRate(85), 5);
  assert.equal(getLeverageForWinRate(100), 5);

  // > 72% -> 3x
  assert.equal(getLeverageForWinRate(72.5), 3);
  assert.equal(getLeverageForWinRate(75), 3);
  assert.equal(getLeverageForWinRate(80), 3);

  // > 60% -> 2x
  assert.equal(getLeverageForWinRate(61), 2);
  assert.equal(getLeverageForWinRate(65), 2);
  assert.equal(getLeverageForWinRate(72), 2);

  // <= 60% -> 1x
  assert.equal(getLeverageForWinRate(60), 1);
  assert.equal(getLeverageForWinRate(50), 1);

  // Unknown / null -> fallback (default 3x)
  assert.equal(getLeverageForWinRate(undefined), 3);
  assert.equal(getLeverageForWinRate(null), 3);
  assert.equal(getLeverageForWinRate(0), 3);

  // Stop-loss risk cap: leverage * SL% <= 25%
  assert.equal(capLeverageByStopLoss(10, 7), 3);
  assert.equal(capLeverageByStopLoss(5, 7), 3);
  assert.equal(capLeverageByStopLoss(5, 5), 5);
  assert.equal(capLeverageByStopLoss(3, 4), 3);
  assert.equal(capLeverageByStopLoss(5, undefined), 5);
});

test("PaperTradingEngine: requires min trades for dynamic leverage and caps wide-SL strategies", () => {
  const engine = new PaperTradingEngine({ storageFile: null });
  const dummySignal = {
    candle: { time: 1000, open: 10, high: 10.5, low: 9.8, close: 10.2, volume: 100 },
    streakCount: 2,
    amp30Percent: 5,
    upperShadowRatio: 0.1,
    greenRatio: 0.8,
    consecutiveGreenBars: 2,
  };

  // 1. Fresh engine with no closed trades uses default 3x
  const p1 = engine.openPosition({
    symbol: "TEST1",
    dayChangePercent: 20,
    entryPrice: 100,
    entryTime: 1000,
    signalType: "streak",
    signal: dummySignal,
  });
  assert.equal(p1.leverage, 3, "New strategy with no history defaults to 3x");

  // 2. Small sample (< 10 trades, e.g. 1 win / 1 trade = 100%) must NOT spike leverage
  const now = 2000;
  const makeTrades = (signalType: string, wins: number, losses: number) => [
    ...Array.from({ length: wins }, () => ({ side: "SHORT" as const, signalType, totalNetPnlUsdt: 1.0, closedAt: now })),
    ...Array.from({ length: losses }, () => ({ side: "SHORT" as const, signalType, totalNetPnlUsdt: -0.5, closedAt: now })),
  ];
  (engine as any).closedPositions = [
    ...makeTrades("strat_small", 1, 0),    // 1/1 = 100% but < 10 trades -> null (fallback 3x)
    ...makeTrades("strat_high", 8, 2),     // 8/10 = 80% -> 3x (> 72%)
    ...makeTrades("strat_super", 9, 1),    // 9/10 = 90% -> 5x (> 80%)
    ...makeTrades("strat_low", 5, 5),      // 5/10 = 50% -> 1x (<= 60%)
    ...makeTrades("hourly_suppression", 9, 1), // 90% win rate -> 5x, but 7% SL caps to 3x
  ];

  assert.equal(engine.getStrategyWinRate("strat_small"), null, "< 10 trades does not trigger live win rate");
  assert.equal(engine.getLeverageForSignal("strat_small" as any), 3, "< 10 trades keeps default 3x");

  assert.equal(engine.getStrategyWinRate("strat_high"), 80);
  assert.equal(engine.getLeverageForSignal("strat_high" as any), 3, "80% win rate gets 3x (> 72%)");

  assert.equal(engine.getStrategyWinRate("strat_super"), 90);
  assert.equal(engine.getLeverageForSignal("strat_super" as any), 5, "90% win rate gets 5x (capped, never 10x)");

  assert.equal(engine.getStrategyWinRate("strat_low"), 50);
  assert.equal(engine.getLeverageForSignal("strat_low" as any), 1, "50% win rate gets 1x (<= 60%)");

  assert.equal(
    engine.getLeverageForSignal("hourly_suppression", { holdMinutes: 45, stopLossPercent: 7 }),
    3,
    "7% stop-loss caps leverage to 3x even at 90% win rate",
  );

  // Opening new positions uses the safely capped leverages
  const pSuper = engine.openPosition({
    symbol: "SUPERUSDT",
    dayChangePercent: 20,
    entryPrice: 100,
    entryTime: now + 1000,
    signalType: "strat_super" as any,
    signal: dummySignal,
  });
  assert.equal(pSuper.leverage, 5, "Opens with 5x leverage");

  const pLow = engine.openPosition({
    symbol: "LOWUSDT",
    dayChangePercent: 20,
    entryPrice: 100,
    entryTime: now + 2000,
    signalType: "strat_low" as any,
    signal: dummySignal,
  });
  assert.equal(pLow.leverage, 1, "Opens with 1x leverage");

  // Summary reported leverage matches execution leverage
  const summaryStrat = engine.getSummary().config?.strategies?.find(s => s.id === "hourly_suppression");
  assert.equal(summaryStrat?.exit.leverage, engine.getLeverageForSignal("hourly_suppression", summaryStrat?.exit));
});
