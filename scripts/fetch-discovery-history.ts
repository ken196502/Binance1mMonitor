/**
 * Fetch 14~30 days of Binance full-market 1h bars + top-gainer 1m bars for offline discovery.
 * Usage: tsx scripts/fetch-discovery-history.ts --days 14 --topN 10
 */
import path from "node:path";
import { fetchDataset, loadDataset, digest } from "../research/data.ts";
import { buildFrames } from "../research/backtest.ts";
import { fetchWatchlistMinutes } from "../research/peak-rebound-data.ts";
import { DAY, HOUR } from "../research/types.ts";
import { MINUTE, type MinutePlan } from "../research/gainers-types.ts";

async function main() {
  const args = process.argv.slice(2);
  const getArg = (flag: string, def: string) => {
    const i = args.indexOf(flag);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
  };
  const days = Math.max(3, Math.min(30, Number(getArg("--days", "14"))));
  const topN = Math.max(5, Math.min(20, Number(getArg("--topN", "10"))));
  const outRoot = path.resolve(getArg("--out", `data/research/discovery-${days}d`));

  const end = Math.floor(Date.now() / HOUR) * HOUR;
  const start = end - days * DAY;
  const hourlyDir = path.join(outRoot, "hourly");
  const minuteDir = path.join(outRoot, "minutes");

  console.log(`[fetch-discovery] 1/2 拉取过去 ${days} 天全市场 1h K线 -> ${hourlyDir}`);
  await fetchDataset({ directory: hourlyDir, start, end });
  const hourly = await loadDataset(hourlyDir);
  const frames = buildFrames(hourly, 30, 1);

  const ranges: MinutePlan["ranges"] = {};
  const warmupMinutes = 300;
  const maxHoldMinutes = 60;
  for (const frame of frames) {
    if (frame.time < start || frame.time >= end) continue;
    for (const row of frame.boards.gainers) {
      if (row.rank > topN) continue;
      const s = Math.max(hourly.manifest.fetchStart, frame.time - warmupMinutes * MINUTE);
      const e = Math.min(end + maxHoldMinutes * MINUTE, frame.time + HOUR + maxHoldMinutes * MINUTE);
      const list = ranges[row.symbol] ?? [];
      if (list.length && list[list.length - 1][1] >= s - 60 * MINUTE) {
        list[list.length - 1][1] = Math.max(list[list.length - 1][1], e);
      } else {
        list.push([s, e]);
      }
      ranges[row.symbol] = list;
    }
  }

  const plan: MinutePlan = {
    version: 1,
    hourlyHash: digest(Buffer.from(JSON.stringify(hourly.manifest))),
    topN,
    highWindow: 100,
    warmupMinutes,
    maxHoldMinutes,
    start,
    end,
    ranges,
  };
  console.log(`[fetch-discovery] 2/2 拉取 ${Object.keys(ranges).length} 个上榜币种的 1m K线 -> ${minuteDir}`);
  await fetchWatchlistMinutes(minuteDir, plan);
  console.log(`[fetch-discovery] 全部完成！目录: ${outRoot}`);
}

main().catch(err => {
  console.error("[fetch-discovery] 失败:", err);
  process.exit(1);
});
