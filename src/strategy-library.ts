import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { DATA_DIR } from "./factor-data.ts";
import { validateStrategies, type StrategyDefinition } from "./strategy-definition.ts";

export const DEFAULT_STRATEGY_LIBRARY_PATH = path.join(DATA_DIR, "strategy-library.json");

export interface LibraryOfflineStats {
  trades: number;
  wins: number;
  winRate: number;
  wilsonLow: number;
  profitFactor: number;
  netPercent: number;
  avgNetPercent: number;
  uniqueSymbols: number;
  uniqueDays: number;
  permPValue: number;
  baselineAvgNet: number;
}

export interface LibraryStrategyEntry {
  id: string;
  templateId: string;
  discoveredAt: number;
  sourceDesc: string;
  offlineStats: LibraryOfflineStats;
  definition: StrategyDefinition;
}

export interface StrategyLibraryFile {
  version: 1;
  updatedAt: number;
  entries: LibraryStrategyEntry[];
}

export async function loadStrategyLibrary(filePath = DEFAULT_STRATEGY_LIBRARY_PATH): Promise<StrategyLibraryFile> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as StrategyLibraryFile;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.entries)) {
      throw new Error("策略库文件格式无效");
    }
    if (parsed.entries.length > 0) {
      validateStrategies(parsed.entries.map(e => e.definition));
    }
    return parsed;
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      return { version: 1, updatedAt: 0, entries: [] };
    }
    throw err;
  }
}

export async function saveStrategyLibrary(
  library: StrategyLibraryFile,
  filePath = DEFAULT_STRATEGY_LIBRARY_PATH,
): Promise<void> {
  if (library.entries.length > 0) {
    validateStrategies(library.entries.map(e => e.definition));
  }
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  await writeFile(tmp, JSON.stringify(library, null, 2), "utf8");
  await rename(tmp, filePath);
}
