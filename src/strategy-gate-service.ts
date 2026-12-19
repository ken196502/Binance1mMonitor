import { DEFAULT_RESEARCH_ROOT, loadRangeDataset } from "./factor-data.ts";
import { MINUTE_MS } from "./factor-policy.ts";
import type { PaperTradingEngine } from "./paper-trading.ts";
import {
  DEFAULT_STRATEGY_GATE_CONFIG,
  evaluateStrategyGate,
  type StrategyGateConfig,
  type StrategyGateEvaluation,
  type StrategyGateState,
} from "./strategy-gate.ts";
import {
  DEFAULT_STRATEGY_LIBRARY_PATH,
  loadStrategyLibrary,
  type StrategyLibraryFile,
} from "./strategy-library.ts";

export class StrategyGateService {
  private timer?: NodeJS.Timeout;
  private running = false;
  private state?: StrategyGateState;
  private library: StrategyLibraryFile = { version: 1, updatedAt: 0, entries: [] };
  private pins: Record<string, "on" | "off"> = {};
  private lastError?: string;
  private nextRunAt = 0;

  constructor(
    private engine: PaperTradingEngine,
    private config: Partial<StrategyGateConfig> = {},
    private libraryPath = DEFAULT_STRATEGY_LIBRARY_PATH,
    private dataRoot = DEFAULT_RESEARCH_ROOT,
    private clock = Date.now,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (!this.running && this.clock() >= this.nextRunAt) {
        void this.refresh(false);
      }
    }, 30_000);
    this.timer.unref();
    void this.refresh(true);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  async setPin(strategyId: string, pin: "on" | "off" | null): Promise<StrategyGateEvaluation | null> {
    if (pin === null) delete this.pins[strategyId];
    else this.pins[strategyId] = pin;
    return this.refresh(true);
  }

  getStatus() {
    const cfg = { ...DEFAULT_STRATEGY_GATE_CONFIG, ...this.config };
    return {
      enabled: cfg.enabled,
      running: this.running,
      libraryPath: this.libraryPath,
      libraryUpdatedAt: this.library.updatedAt,
      totalStrategies: this.library.entries.length,
      config: cfg,
      pins: { ...this.pins },
      lastError: this.lastError,
      nextRunAt: this.nextRunAt,
      state: this.state ?? { updatedAt: 0, lookbackHours: cfg.lookbackHours, entries: {} },
    };
  }

  async refresh(force = false): Promise<StrategyGateEvaluation | null> {
    const cfg = { ...DEFAULT_STRATEGY_GATE_CONFIG, ...this.config };
    if (!cfg.enabled) return null;
    const now = this.clock();
    if (this.running) return null;
    if (!force && now < this.nextRunAt) return null;

    this.running = true;
    this.lastError = undefined;
    try {
      this.library = await loadStrategyLibrary(this.libraryPath);
      if (this.library.entries.length === 0) {
        this.nextRunAt = now + cfg.refreshMinutes * MINUTE_MS;
        return null;
      }

      const lookbackMs = (cfg.lookbackHours + 8) * 60 * MINUTE_MS;
      const dataset = await loadRangeDataset(now - lookbackMs, now, this.dataRoot);
      const paperCfg = this.engine.getConfig();
      const faultedIds = new Set(this.engine.getStrategyFaults().map(f => f.strategyId));

      const decision = evaluateStrategyGate(this.library.entries, dataset, this.state, {
        now,
        costs: { takerFeeBps: paperCfg.takerFeeBps, slippageBps: paperCfg.slippageBps },
        config: cfg,
        faultedIds,
        pins: this.pins,
      });

      this.state = decision.state;
      this.engine.applyStrategyGateResult(decision, now);
      this.nextRunAt = now + cfg.refreshMinutes * MINUTE_MS;
      return decision;
    } catch (err: any) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.nextRunAt = now + Math.min(15, cfg.refreshMinutes) * MINUTE_MS;
      console.warn(`[strategy-gate] 近期门控刷新异常: ${this.lastError}`);
      return null;
    } finally {
      this.running = false;
    }
  }
}
