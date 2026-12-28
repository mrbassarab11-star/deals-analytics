// Сбор и расчёт метрик по сделкам.
// Числа для срезов берутся из агрегатов портала (/deals/aggregate), строки
// выгружаются только для того, что агрегатом не посчитать: цикл сделки и
// возраст открытых. Оба источника сверяются между собой — расхождение
// попадает в quality и показывается в интерфейсе, а не прячется.

const AGING_BUCKETS = ["0–30", "31–60", "61–90", "90+"];

import { addDays } from "./period.js";
import { PortalError } from "./portal.js";

const pct = (part, whole) => (whole ? Math.round((1000 * part) / whole) / 10 : null);
const avg = (sum, count) => (count ? Math.round(sum / count) : 0);
const dayMs = 86_400_000;
const dayDiff = (a, b) => Math.round((a - b) / dayMs);
const median = (values) => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
};

async function aggregate(portal, filter, groupBy) {
  const body = {
    aggregate: [
      { field: "*", function: "count" },
      { field: "amount", function: "sum" },
      { field: "amount", function: "avg" },
    ],
    filter,
    ...(groupBy ? { groupBy } : {}),
  };
  const response = await portal.call("/deals/aggregate", { method: "POST", body });
  const payload = response.data ?? {};
  const meta = payload.meta ?? response.meta ?? {};
  if (meta.truncated) {
    throw new PortalError("aggregate_truncated", `агрегат по ${groupBy || "всем сделкам"} обрезан порталом`, 502, {
      code: "AGGREGATE_TRUNCATED",
    });
  }
  const groups = (payload.groups ?? []).map((group) => {
    const amount = group.aggregates?.amount ?? {};
    return {
      key: group[groupBy],
      count: group.count ?? 0,
      amount: amount.sum ?? 0,
    };
  });
  return {
    count: payload.count ?? 0,
    amount: payload.aggregates?.amount?.sum ?? 0,
    groups,
  };
}

async function fetchRows(portal, filter, maxRows) {
  const rows = [];
  let offset = 0;
  const pageSize = 500;
  for (;;) {
    const response = await portal.call("/deals/search", {
      method: "POST",
      body: {
        filter,
        select: [
          "id",
          "title",
          "begindate",
          "closedAt",
          "createdAt",
          "stageId",
          "stageSemanticId",
          "amount",
          "currency",
          "sourceId",
          "ufCrmDealDirection",
          "ufCrmDealRegion",
          "assignedById",
        ],
        sort: { id: "asc" },
        limit: pageSize,
        offset,
      },
    });
    const batch = response.data ?? [];
    rows.push(...batch);
    offset += batch.length;
    const hasMore = response.meta?.hasMore ?? false;
    if (!batch.length || !hasMore || rows.length >= maxRows) break;
  }
  return rows.slice(0, maxRows);
}

async function stageNames(portal) {
  try {
    const response = await portal.call("/statuses/search", {
      method: "POST",
      body: { filter: { entityId: "DEAL_STAGE" }, limit: 100 },
    });
    const map = new Map();
    for (const status of response.data ?? []) map.set(status.statusId, status.name);
    return map;
  } catch {
    return new Map();
  }
}

async function userNames(portal, ids) {
  if (!ids.length) return new Map();
  try {
    const response = await portal.call("/users/search", {
      method: "POST",
      body: { filter: { id: { $in: ids } }, select: ["id", "name", "lastName"] },
    });
    const map = new Map();
    for (const user of response.data ?? []) {
      map.set(user.id, `${user.name ?? ""} ${user.lastName ?? ""}`.trim() || `#${user.id}`);
    }
    return map;
  } catch {
    return new Map();
  }
}

async function sourceNames(portal) {
  try {
    const response = await portal.call("/statuses/search", {
      method: "POST",
      body: { filter: { entityId: "SOURCE" }, limit: 100 },
    });
    const map = new Map();
    for (const status of response.data ?? []) map.set(status.statusId, status.name);
    return map;
  } catch {
    return new Map();
  }
}

const XYZ_X = 0.33;
const XYZ_Y = 0.66;
const XYZ_MIN_MONTHS = 6;

/**
 * ABC-XYZ по каналам поступления заявок (sourceId).
 * ABC — вклад канала в сумму периода: A до 80% накопленной суммы, B до 95%, C — остальное.
 * XYZ — устойчивость по месяцам: коэффициент вариации месячных сумм.
 * Меньше шести месяцев наблюдения — класс не выдаётся, вместо него «мало данных».
 */
function computeAbcXyz(rows, { metric = "amount", labels = new Map() } = {}) {
  const byChannel = new Map();
  const months = new Set();
  for (const row of rows) {
    const month = String(row.ufCrmAnalyticsDate ?? row.begindate ?? "").slice(0, 7);
    if (month) months.add(month);
    const key = row.sourceId ?? "__none__";
    let channel = byChannel.get(key);
    if (!channel) {
      channel = { key, count: 0, amount: 0, monthly: new Map() };
      byChannel.set(key, channel);
    }
    const value = Number(row[metric]) || 0;
    channel.count += 1;
    channel.amount += value;
    if (month) channel.monthly.set(month, (channel.monthly.get(month) ?? 0) + value);
  }

  const monthList = [...months].sort();
  const total = [...byChannel.values()].reduce((sum, channel) => sum + channel.amount, 0);
  const reliable = monthList.length >= XYZ_MIN_MONTHS;
  let cumulative = 0;

  const channels = [...byChannel.values()]
    .sort((a, b) => b.amount - a.amount)
    .map((channel) => {
      cumulative += channel.amount;
      const cumulativeShare = total ? (1000 * cumulative) / total / 10 : 0;
      const abc = cumulativeShare <= 80 ? "A" : cumulativeShare <= 95 ? "B" : "C";

      const series = monthList.map((month) => channel.monthly.get(month) ?? 0);
      const mean = series.length ? series.reduce((sum, value) => sum + value, 0) / series.length : 0;
      const variance = series.length
        ? series.reduce((sum, value) => sum + (value - mean) ** 2, 0) / series.length
        : 0;
      const cv = mean ? Math.sqrt(variance) / mean : null;
      const monthsWithSales = series.filter((value) => value > 0).length;
      const xyzReliable = reliable && monthsWithSales >= XYZ_MIN_MONTHS;
      const xyz = !xyzReliable || cv === null ? null : cv < XYZ_X ? "X" : cv < XYZ_Y ? "Y" : "Z";

      return {
        key: channel.key,
        name: labels.get(channel.key) ?? (channel.key === "__none__" ? "Не задан" : channel.key),
        count: channel.count,
        amount: channel.amount,
        share: total ? Math.round((1000 * channel.amount) / total) / 10 : null,
        cumulative: Math.round(cumulativeShare * 10) / 10,
        abc,
        xyz,
        xyz_reliable: xyzReliable,
        cv: cv === null ? null : Math.round(cv * 1000) / 10,
        months_with_sales: monthsWithSales,
      };
    });

  const summary = { A: 0, B: 0, C: 0, X: 0, Y: 0, Z: 0, unreliable: 0 };
  for (const channel of channels) {
    summary[channel.abc] += 1;
    if (channel.xyz) summary[channel.xyz] += 1;
    else summary.unreliable += 1;
  }

  return {
    metric,
    months: monthList.length,
    reliable,
    min_months: XYZ_MIN_MONTHS,
    note: reliable
      ? `XYZ по ${monthList.length} месяцам: X — коэффициент вариации ниже ${XYZ_X}, Y — ниже ${XYZ_Y}, Z — выше.`
      : `Мало данных: ${monthList.length} мес. из ${XYZ_MIN_MONTHS} нужных — XYZ не рассчитан, показан только ABC.`,
    channels,
    summary,
  };
}

/**
 * @param portal клиент из createPortal()
 * @param options {{ from: string, to: string, categoryId?: number|null, maxRows?: number, now?: Date }}
 */
export async function collectMetrics(portal, options = {}) {
  const { from, to, categoryId = 0, maxRows = 5000, now = new Date() } = options;
  const toExclusive = options.toExclusive || (to ? addDays(to, 1) : null);
  const filter = {};
  // Срез по датам — по «Аналитической дате» (UF_CRM_ANALYTICS_DATE), а не по
  // дате начала или закрытия: она заполняется вручную и не зависит от того,
  // когда карточку создали или закрыли.
  if (from && toExclusive) filter.ufCrmAnalyticsDate = { $gte: from, $lt: toExclusive };
  if (categoryId !== null && categoryId !== undefined) filter.categoryId = categoryId;

  const totals = await aggregate(portal, filter, null);
  const openAgg = await aggregate(portal, { ...filter, stageSemanticId: "P" }, null);
  const stagesRaw = await aggregate(portal, filter, "stageId");
  const semanticsRaw = await aggregate(portal, filter, "stageSemanticId");
  const sourcesRaw = await aggregate(portal, filter, "sourceId");
  const sourcesWon = await aggregate(portal, { ...filter, stageSemanticId: "S" }, "sourceId");
  const sourcesLost = await aggregate(portal, { ...filter, stageSemanticId: "F" }, "sourceId");
  const directionsRaw = await aggregate(portal, filter, "ufCrmDealDirection");
  const regionsRaw = await aggregate(portal, filter, "ufCrmDealRegion");
  const managersRaw = await aggregate(portal, filter, "assignedById");

  const rows = await fetchRows(portal, filter, maxRows);
  const names = await stageNames(portal);
  const sourceLabels = await sourceNames(portal);
  const managers = await userNames(portal, managersRaw.groups.map((g) => g.key).filter(Boolean));

  const semantic = { P: { count: 0, amount: 0 }, S: { count: 0, amount: 0 }, F: { count: 0, amount: 0 } };
  for (const group of semanticsRaw.groups) {
    if (semantic[group.key]) {
      semantic[group.key].count = group.count;
      semantic[group.key].amount = group.amount;
    }
  }
  for (const key of Object.keys(semantic)) {
    semantic[key].avg = avg(semantic[key].amount, semantic[key].count);
  }

  const won = rows.filter((r) => r.stageSemanticId === "S");
  const lost = rows.filter((r) => r.stageSemanticId === "F");
  const open = rows.filter((r) => r.stageSemanticId === "P");

  const cycleOf = (list) =>
    list
      .filter((r) => r.begindate && r.closedAt)
      .map((r) => dayDiff(new Date(r.closedAt), new Date(r.begindate)))
      .filter((d) => Number.isFinite(d) && d >= 0);
  const wonCycle = cycleOf(won);
  const lostCycle = cycleOf(lost);

  const aging = Object.fromEntries(AGING_BUCKETS.map((key) => [key, { count: 0, amount: 0 }]));
  for (const deal of open) {
    const stamp = deal.ufCrmAnalyticsDate ?? deal.begindate;
    const days = stamp ? Math.max(0, dayDiff(now, new Date(stamp))) : 0;
    const bucket = days <= 30 ? "0–30" : days <= 60 ? "31–60" : days <= 90 ? "61–90" : "90+";
    aging[bucket].count += 1;
    aging[bucket].amount += Number(deal.amount) || 0;
  }

  const months = {};
  for (const deal of [...won, ...lost]) {
    const stamp = deal.ufCrmAnalyticsDate ?? deal.begindate;
    if (!stamp) continue;
    const key = String(stamp).slice(0, 7);
    months[key] ??= { won_cnt: 0, won_sum: 0, lost_cnt: 0, lost_sum: 0 };
    if (deal.stageSemanticId === "S") {
      months[key].won_cnt += 1;
      months[key].won_sum += Number(deal.amount) || 0;
    } else {
      months[key].lost_cnt += 1;
      months[key].lost_sum += Number(deal.amount) || 0;
    }
  }
  const monthsSorted = Object.fromEntries(Object.entries(months).sort(([a], [b]) => a.localeCompare(b)));

  const wonBySource = new Map(sourcesWon.groups.map((g) => [g.key, g]));
  const lostBySource = new Map(sourcesLost.groups.map((g) => [g.key, g]));
  const sources = sourcesRaw.groups
    .map((group) => {
      const w = wonBySource.get(group.key) ?? { count: 0, amount: 0 };
      const l = lostBySource.get(group.key) ?? { count: 0, amount: 0 };
      return {
        name: sourceLabels.get(group.key) ?? group.key ?? "Не задан",
        count: group.count,
        amount: group.amount,
        won_cnt: w.count,
        won_sum: w.amount,
        lost_cnt: l.count,
        lost_sum: l.amount,
        closed_cnt: w.count + l.count,
        win_rate_cnt: pct(w.count, w.count + l.count),
        win_rate_sum: pct(w.amount, w.amount + l.amount),
        avg_won: avg(w.amount, w.count),
        share: pct(group.amount, totals.amount),
      };
    })
    .sort((a, b) => b.amount - a.amount);

  const rowsAmount = rows.reduce((sum, row) => sum + (Number(row.amount) || 0), 0);
  const rowsBySemantic = { P: { count: 0, amount: 0 }, S: { count: 0, amount: 0 }, F: { count: 0, amount: 0 } };
  for (const row of rows) {
    const bucket = rowsBySemantic[row.stageSemanticId];
    if (!bucket) continue;
    bucket.count += 1;
    bucket.amount += Number(row.amount) || 0;
  }

  // Строки выгрузки обязаны сходиться с агрегатом: если портал отдал разное в
  // двух разрезах, цифры на экране нельзя выдавать за точные.
  const kpiWarnings = [];
  const checkPart = (label, rowPart, aggPart) => {
    if (rowPart.count !== aggPart.count) {
      kpiWarnings.push(`${label}: ${rowPart.count} строк против ${aggPart.count} в агрегате`);
    } else if (rowPart.amount !== aggPart.amount) {
      kpiWarnings.push(`${label}: сумма строк ${rowPart.amount} против ${aggPart.amount} в агрегате`);
    }
  };
  checkPart("открытые сделки", rowsBySemantic.P, semantic.P);
  checkPart("выигранные", rowsBySemantic.S, semantic.S);
  checkPart("проваленные", rowsBySemantic.F, semantic.F);

  return {
    currency: rows.find((r) => r.currency)?.currency ?? "RUB",
    period: { from, to },
    total: { count: totals.count, amount: totals.amount, avg: avg(totals.amount, totals.count) },
    kpi: {
      open: { count: openAgg.count, amount: openAgg.amount, avg: avg(openAgg.amount, openAgg.count) },
      won: { count: semantic.S.count, amount: semantic.S.amount, avg: semantic.S.avg },
    },
    semantics: semantic,
    conversion: {
      by_count: pct(semantic.S.count, semantic.S.count + semantic.F.count),
      by_amount: pct(semantic.S.amount, semantic.S.amount + semantic.F.amount),
      closed_count: semantic.S.count + semantic.F.count,
      closed_amount: semantic.S.amount + semantic.F.amount,
    },
    cycle_days: {
      won_avg: wonCycle.length ? Math.round(wonCycle.reduce((a, b) => a + b, 0) / wonCycle.length) : 0,
      won_median: median(wonCycle),
      lost_avg: lostCycle.length ? Math.round(lostCycle.reduce((a, b) => a + b, 0) / lostCycle.length) : 0,
      lost_median: median(lostCycle),
    },
    stages: stagesRaw.groups
      .map((group) => ({
        id: group.key,
        name: names.get(group.key) ?? group.key,
        count: group.count,
        amount: group.amount,
        share: pct(group.amount, totals.amount),
      }))
      .sort((a, b) => b.amount - a.amount),
    sources,
    abc_xyz: computeAbcXyz(rows, { labels: sourceLabels }),
    directions: directionsRaw.groups
      .map((g) => ({
        name: g.key ?? "Не задано",
        count: g.count,
        amount: g.amount,
        share: pct(g.amount, totals.amount),
      }))
      .sort((a, b) => b.amount - a.amount),
    regions: regionsRaw.groups
      .map((g) => ({
        name: g.key ?? "Не задан",
        count: g.count,
        amount: g.amount,
        share: pct(g.amount, totals.amount),
      }))
      .sort((a, b) => b.amount - a.amount),
    managers: managersRaw.groups
      .map((g) => ({
        name: managers.get(g.key) ?? `#${g.key}`,
        count: g.count,
        amount: g.amount,
        avg: avg(g.amount, g.count),
        share: pct(g.amount, totals.amount),
      }))
      .sort((a, b) => b.amount - a.amount),
    months: monthsSorted,
    aging,
    top_losses: lost
      .slice()
      .sort((a, b) => (Number(b.amount) || 0) - (Number(a.amount) || 0))
      .slice(0, 5)
      .map((r) => ({ id: r.id, amount: Number(r.amount) || 0, stage: r.stageId, closed: String(r.closedAt).slice(0, 10) })),
    top_losses_share: pct(
      lost
        .slice()
        .sort((a, b) => (Number(b.amount) || 0) - (Number(a.amount) || 0))
        .slice(0, 5)
        .reduce((sum, r) => sum + (Number(r.amount) || 0), 0),
      semantic.F.amount,
    ),
    quality: {
      rows: rows.length,
      rowsAmount,
      totalsCount: totals.count,
      totalsAmount: totals.amount,
      matches: rows.length === totals.count && rowsAmount === totals.amount,
      kpiMatches: kpiWarnings.length === 0 && rows.length === totals.count,
      rowsBySemantic,
      warnings: kpiWarnings,
      maxRows,
      rowsCapped: rows.length >= maxRows,
    },
  };
}

/**
 * Последние сделки периода: для таблицы в интерфейсе.
 * Сортировка — по дате создания, как просит контракт /api/recent.
 *
 * @param portal клиент из createPortal()
 * @param options {{ from: string, to: string, toExclusive?: string, categoryId?: number|null, limit?: number }}
 */
export async function collectRecent(portal, options = {}) {
  const { from, to, categoryId = 0, limit = 20 } = options;
  const toExclusive = options.toExclusive || (to ? addDays(to, 1) : null);
  const filter = {};
  if (from && toExclusive) filter.ufCrmAnalyticsDate = { $gte: from, $lt: toExclusive };
  if (categoryId !== null && categoryId !== undefined) filter.categoryId = categoryId;

  const response = await portal.call("/deals/search", {
    method: "POST",
    body: {
      filter,
      select: [
        "id",
        "title",
        "amount",
        "currency",
        "stageId",
        "stageSemanticId",
        "assignedById",
        "createdAt",
        "closedAt",
        "begindate",
        "ufCrmAnalyticsDate",
      ],
      sort: { createdAt: "desc" },
      limit: Math.max(1, Math.min(Number(limit) || 20, 100)),
    },
  });
  const rows = response.data ?? [];
  const names = await stageNames(portal);
  const managers = await userNames(portal, [...new Set(rows.map((row) => row.assignedById).filter(Boolean))]);

  return rows.map((row) => ({
    id: Number(row.id),
    title: row.title || `Сделка #${row.id}`,
    amount: Number(row.amount) || 0,
    currency: row.currency || "RUB",
    stageId: row.stageId ?? null,
    stage: names.get(row.stageId) ?? row.stageId ?? "—",
    stageSemanticId: row.stageSemanticId ?? null,
    assignedById: row.assignedById ?? null,
    assignedBy: row.assignedById ? managers.get(row.assignedById) ?? `#${row.assignedById}` : "—",
    createdAt: row.createdAt ?? null,
    closedAt: row.closedAt ?? null,
  }));
}
