export interface PeriodEarning {
  year: number;
  month: number;
  label: string; // e.g. "October 2026"
  confirmedPackets: number;
  salesIncentivePaise: number;
  additionsPaise: number;
  deductionsPaise: number;
  adjustedEntitlementPaise: number;
  allocatedPaidPaise: number;
  outstandingPaise: number;
  status: "UNPAID" | "PARTIALLY_PAID" | "PAID";
}

export interface UserIncentiveSummary {
  userId: string;
  totalConfirmedPackets: number;
  salesIncentivePaise: number;
  additionsPaise: number;
  deductionsPaise: number;
  adjustedEntitlementPaise: number;
  totalPaidPaise: number;
  outstandingPaise: number;
  status: "UNPAID" | "PARTIALLY_PAID" | "PAID";
  currentMonth: PeriodEarning;
  previousMonth: PeriodEarning;
  olderPendingPaise: number;
  periods: PeriodEarning[];
}

export interface RawSaleRecord {
  id: string;
  quantity: number;
  incentiveRatePaise?: number | null;
  incentiveAmountPaise?: number | null;
  confirmedAt?: Date | string | null;
  createdAt: Date | string;
}

export interface RawAdjustmentRecord {
  id: string;
  type: "ADD" | "DEDUCT";
  amountPaise: number;
  reason: string;
  adjustmentDate?: Date | string | null;
  createdAt: Date | string;
}

export interface RawPayoutAllocationRecord {
  periodYear: number;
  periodMonth: number;
  amountPaise: number;
}

export interface RawPayoutRecord {
  id: string;
  amountPaise: number;
  paymentDate: Date | string;
  paymentMethod: string;
  referenceId?: string | null;
  remarks?: string | null;
  createdAt: Date | string;
  allocations: RawPayoutAllocationRecord[];
}

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December"
];

export function getMonthLabel(year: number, month: number): string {
  const monthName = MONTH_NAMES[month - 1] ?? `Month ${month}`;
  return `${monthName} ${year}`;
}

export function getCurrentAndPreviousPeriod(referenceDate: Date = new Date()) {
  const currentYear = referenceDate.getFullYear();
  const currentMonth = referenceDate.getMonth() + 1; // 1-indexed

  const prevYear = currentMonth === 1 ? currentYear - 1 : currentYear;
  const prevMonth = currentMonth === 1 ? 12 : currentMonth - 1;

  return {
    currentYear,
    currentMonth,
    prevYear,
    prevMonth,
  };
}

export type SalesTargetPeriod = 'DAILY' | 'WEEKLY' | 'MONTHLY';

export interface TargetSaleRecord {
  quantity: number;
  totalPaise?: number | null;
  confirmedAt?: Date | string | null;
  createdAt?: Date | string;
}

export interface TargetConfigInput {
  salesTargetPackets?: number | null;
  salesTargetPeriod?: SalesTargetPeriod | null;
  targetBonusPaise?: number | null;
}

export interface TargetPeriodBreakdownBucket {
  periodKey: string;
  periodLabel: string;
  packets: number;
  revenuePaise: number;
}

export interface TargetPeriodBreakdown {
  daily: TargetPeriodBreakdownBucket;
  weekly: TargetPeriodBreakdownBucket;
  monthly: TargetPeriodBreakdownBucket;
  lifetime: {
    packets: number;
    revenuePaise: number;
  };
}

export interface TargetHistoryEntry {
  period: SalesTargetPeriod;
  periodKey: string;
  periodLabel: string;
  targetPackets: number | null;
  completedPackets: number;
  remainingPackets: number;
  completedRevenuePaise: number;
  progressPercent: number;
  bonusPaise: number;
  earnedBonusPaise: number;
  isAchieved: boolean;
  isCurrentPeriod: boolean;
  status: 'ACHIEVED' | 'IN_PROGRESS' | 'MISSED' | 'NO_TARGET';
}

export interface TargetProgressSummary {
  hasTarget: boolean;
  period: SalesTargetPeriod;
  periodLabel: string;
  targetPackets: number | null;
  completedPackets: number;
  remainingPackets: number;
  completedRevenuePaise: number;
  progressPercent: number;
  bonusPaise: number;
  earnedBonusPaise: number;
  isAchieved: boolean;
  periodBreakdown?: TargetPeriodBreakdown;
}

const IST_OFFSET_MS = 330 * 60 * 1000;
const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

export function normalizeTargetPeriod(period?: string | null): SalesTargetPeriod {
  if (period === 'DAILY') return 'DAILY';
  if (period === 'WEEKLY') return 'WEEKLY';
  return 'MONTHLY';
}

function getIstParts(date: Date): { year: number; month: number; day: number; dayOfWeek: number } {
  const ist = new Date(date.getTime() + IST_OFFSET_MS);
  return {
    year: ist.getUTCFullYear(),
    month: ist.getUTCMonth() + 1,
    day: ist.getUTCDate(),
    dayOfWeek: ist.getUTCDay(),
  };
}

function getIstWeekBounds(date: Date): {
  startYear: number;
  startMonth: number;
  startDay: number;
  endYear: number;
  endMonth: number;
  endDay: number;
} {
  const parts = getIstParts(date);
  const offsetFromMonday = (parts.dayOfWeek + 6) % 7;
  const startUtc = new Date(Date.UTC(parts.year, parts.month - 1, parts.day - offsetFromMonday));
  const endUtc = new Date(Date.UTC(parts.year, parts.month - 1, parts.day - offsetFromMonday + 6));
  return {
    startYear: startUtc.getUTCFullYear(),
    startMonth: startUtc.getUTCMonth() + 1,
    startDay: startUtc.getUTCDate(),
    endYear: endUtc.getUTCFullYear(),
    endMonth: endUtc.getUTCMonth() + 1,
    endDay: endUtc.getUTCDate(),
  };
}

export function getTargetPeriodKey(
  period: SalesTargetPeriod,
  referenceDate: Date = new Date()
): string {
  const { year, month, day } = getIstParts(referenceDate);
  const mm = String(month).padStart(2, '0');
  if (period === 'DAILY') {
    const dd = String(day).padStart(2, '0');
    return `${year}-${mm}-${dd}`;
  }
  if (period === 'WEEKLY') {
    const wb = getIstWeekBounds(referenceDate);
    const wmm = String(wb.startMonth).padStart(2, '0');
    const wdd = String(wb.startDay).padStart(2, '0');
    return `W-${wb.startYear}-${wmm}-${wdd}`;
  }
  return `${year}-${mm}`;
}

export function getTargetPeriodLabel(
  period: SalesTargetPeriod,
  referenceDate: Date = new Date()
): string {
  const { year, month, day } = getIstParts(referenceDate);
  const mon = MONTH_ABBR[month - 1] ?? 'Jan';
  if (period === 'DAILY') {
    return `${day} ${mon} ${year}`;
  }
  if (period === 'WEEKLY') {
    const wb = getIstWeekBounds(referenceDate);
    const sMon = MONTH_ABBR[wb.startMonth - 1] ?? 'Jan';
    const eMon = MONTH_ABBR[wb.endMonth - 1] ?? 'Jan';
    if (wb.startYear === wb.endYear && wb.startMonth === wb.endMonth) {
      return `${wb.startDay}-${wb.endDay} ${eMon} ${wb.endYear}`;
    }
    if (wb.startYear === wb.endYear) {
      return `${wb.startDay} ${sMon} - ${wb.endDay} ${eMon} ${wb.endYear}`;
    }
    return `${wb.startDay} ${sMon} ${wb.startYear} - ${wb.endDay} ${eMon} ${wb.endYear}`;
  }
  return `${mon} ${year}`;
}

export function computeTargetPeriodBreakdown(
  sales: TargetSaleRecord[],
  referenceDate: Date = new Date()
): TargetPeriodBreakdown {
  const dailyKey = getTargetPeriodKey('DAILY', referenceDate);
  const weeklyKey = getTargetPeriodKey('WEEKLY', referenceDate);
  const monthlyKey = getTargetPeriodKey('MONTHLY', referenceDate);

  let dailyPackets = 0;
  let dailyRevenuePaise = 0;
  let weeklyPackets = 0;
  let weeklyRevenuePaise = 0;
  let monthlyPackets = 0;
  let monthlyRevenuePaise = 0;
  let lifetimePackets = 0;
  let lifetimeRevenuePaise = 0;

  for (const sale of sales) {
    const qty = Math.max(0, Number(sale.quantity) || 0);
    const rev = Math.max(0, Number(sale.totalPaise) || 0);
    lifetimePackets += qty;
    lifetimeRevenuePaise += rev;

    const dtInput = sale.confirmedAt ?? sale.createdAt;
    if (!dtInput) continue;
    const dt = dtInput instanceof Date ? dtInput : new Date(dtInput);
    if (Number.isNaN(dt.getTime())) continue;

    if (getTargetPeriodKey('DAILY', dt) === dailyKey) {
      dailyPackets += qty;
      dailyRevenuePaise += rev;
    }
    if (getTargetPeriodKey('WEEKLY', dt) === weeklyKey) {
      weeklyPackets += qty;
      weeklyRevenuePaise += rev;
    }
    if (getTargetPeriodKey('MONTHLY', dt) === monthlyKey) {
      monthlyPackets += qty;
      monthlyRevenuePaise += rev;
    }
  }

  return {
    daily: {
      periodKey: dailyKey,
      periodLabel: getTargetPeriodLabel('DAILY', referenceDate),
      packets: dailyPackets,
      revenuePaise: dailyRevenuePaise,
    },
    weekly: {
      periodKey: weeklyKey,
      periodLabel: getTargetPeriodLabel('WEEKLY', referenceDate),
      packets: weeklyPackets,
      revenuePaise: weeklyRevenuePaise,
    },
    monthly: {
      periodKey: monthlyKey,
      periodLabel: getTargetPeriodLabel('MONTHLY', referenceDate),
      packets: monthlyPackets,
      revenuePaise: monthlyRevenuePaise,
    },
    lifetime: {
      packets: lifetimePackets,
      revenuePaise: lifetimeRevenuePaise,
    },
  };
}

export function computeTargetProgress(
  config: TargetConfigInput,
  sales: TargetSaleRecord[],
  referenceDate: Date = new Date()
): TargetProgressSummary {
  const period = normalizeTargetPeriod(config.salesTargetPeriod);
  const rawTarget = config.salesTargetPackets;
  const targetPackets =
    typeof rawTarget === 'number' && Number.isFinite(rawTarget) && rawTarget > 0
      ? Math.round(rawTarget)
      : null;
  const hasTarget = targetPackets !== null;
  const rawBonus = config.targetBonusPaise;
  const bonusPaise =
    hasTarget && typeof rawBonus === 'number' && Number.isFinite(rawBonus) && rawBonus > 0
      ? Math.round(rawBonus)
      : 0;

  const periodBreakdown = computeTargetPeriodBreakdown(sales, referenceDate);
  const activeBucket =
    period === 'DAILY'
      ? periodBreakdown.daily
      : period === 'WEEKLY'
        ? periodBreakdown.weekly
        : periodBreakdown.monthly;

  const completedPackets = activeBucket.packets;
  const completedRevenuePaise = activeBucket.revenuePaise;
  const remainingPackets = targetPackets !== null ? Math.max(0, targetPackets - completedPackets) : 0;
  const progressPercent =
    targetPackets !== null && targetPackets > 0
      ? Math.min(100, Math.round((completedPackets / targetPackets) * 100))
      : 0;
  const isAchieved = targetPackets !== null && completedPackets >= targetPackets;
  const earnedBonusPaise = isAchieved ? bonusPaise : 0;

  return {
    hasTarget,
    period,
    periodLabel: activeBucket.periodLabel,
    targetPackets,
    completedPackets,
    remainingPackets,
    completedRevenuePaise,
    progressPercent,
    bonusPaise,
    earnedBonusPaise,
    isAchieved,
    periodBreakdown,
  };
}

export function computeTargetHistory(
  config: TargetConfigInput,
  sales: TargetSaleRecord[],
  adjustments: Array<{ type: string; amountPaise: number; reason: string }> = [],
  referenceDate: Date = new Date(),
  count?: number
): TargetHistoryEntry[] {
  const period = normalizeTargetPeriod(config.salesTargetPeriod);
  const rawTarget = config.salesTargetPackets;
  const targetPackets =
    typeof rawTarget === 'number' && Number.isFinite(rawTarget) && rawTarget > 0
      ? Math.round(rawTarget)
      : null;
  const rawBonus = config.targetBonusPaise;
  const bonusPaise =
    targetPackets !== null && typeof rawBonus === 'number' && Number.isFinite(rawBonus) && rawBonus > 0
      ? Math.round(rawBonus)
      : 0;

  const totalSlots = count ?? (period === 'DAILY' ? 14 : period === 'WEEKLY' ? 8 : 6);
  const refParts = getIstParts(referenceDate);

  // Aggregate confirmed sales into periodKey buckets
  const salesBuckets = new Map<string, { packets: number; revenuePaise: number }>();
  for (const sale of sales) {
    const dtInput = sale.confirmedAt ?? sale.createdAt;
    if (!dtInput) continue;
    const dt = dtInput instanceof Date ? dtInput : new Date(dtInput);
    if (Number.isNaN(dt.getTime())) continue;
    const key = getTargetPeriodKey(period, dt);
    const existing = salesBuckets.get(key) ?? { packets: 0, revenuePaise: 0 };
    existing.packets += Math.max(0, Number(sale.quantity) || 0);
    existing.revenuePaise += Math.max(0, Number(sale.totalPaise) || 0);
    salesBuckets.set(key, existing);
  }

  // Index recorded target bonus adjustments by reason string
  const bonusByReason = new Map<string, number>();
  for (const adj of adjustments) {
    if (adj.type === 'ADD' && typeof adj.reason === 'string' && adj.reason.startsWith('Target Bonus')) {
      bonusByReason.set(adj.reason, (bonusByReason.get(adj.reason) ?? 0) + (adj.amountPaise || 0));
    }
  }

  const periodTitle = period === 'DAILY' ? 'Daily' : period === 'WEEKLY' ? 'Weekly' : 'Monthly';
  const entries: TargetHistoryEntry[] = [];

  for (let i = 0; i < totalSlots; i++) {
    let slotUtcMillis: number;
    if (period === 'DAILY') {
      slotUtcMillis = Date.UTC(refParts.year, refParts.month - 1, refParts.day - i, 6, 30, 0) - IST_OFFSET_MS;
    } else if (period === 'WEEKLY') {
      slotUtcMillis = Date.UTC(refParts.year, refParts.month - 1, refParts.day - i * 7, 6, 30, 0) - IST_OFFSET_MS;
    } else {
      slotUtcMillis = Date.UTC(refParts.year, refParts.month - 1 - i, 15, 6, 30, 0) - IST_OFFSET_MS;
    }

    const slotDate = new Date(slotUtcMillis);
    const periodKey = getTargetPeriodKey(period, slotDate);
    const periodLabel = getTargetPeriodLabel(period, slotDate);
    const bucket = salesBuckets.get(periodKey) ?? { packets: 0, revenuePaise: 0 };
    const completedPackets = bucket.packets;
    const completedRevenuePaise = bucket.revenuePaise;
    const isCurrentPeriod = i === 0;

    const expectedReason = `Target Bonus • ${periodTitle} (${periodLabel})`;
    const recordedBonus = bonusByReason.get(expectedReason) ?? 0;

    const remainingPackets =
      targetPackets !== null ? Math.max(0, targetPackets - completedPackets) : 0;
    const progressPercent =
      targetPackets !== null && targetPackets > 0
        ? Math.min(100, Math.round((completedPackets / targetPackets) * 100))
        : 0;
    const isAchieved = targetPackets !== null && completedPackets >= targetPackets;
    const earnedBonusPaise = recordedBonus > 0 ? recordedBonus : isAchieved ? bonusPaise : 0;

    let status: TargetHistoryEntry['status'];
    if (targetPackets === null) {
      status = 'NO_TARGET';
    } else if (isAchieved) {
      status = 'ACHIEVED';
    } else if (isCurrentPeriod) {
      status = 'IN_PROGRESS';
    } else {
      status = 'MISSED';
    }

    entries.push({
      period,
      periodKey,
      periodLabel,
      targetPackets,
      completedPackets,
      remainingPackets,
      completedRevenuePaise,
      progressPercent,
      bonusPaise,
      earnedBonusPaise,
      isAchieved,
      isCurrentPeriod,
      status,
    });
  }

  return entries;
}

export function calculateUserIncentiveSummary(
  userId: string,
  sales: RawSaleRecord[],
  adjustments: RawAdjustmentRecord[],
  payouts: RawPayoutRecord[],
  referenceDate: Date = new Date(),
  fallbackRatePaise: number = 100
): UserIncentiveSummary {
  const { currentYear, currentMonth, prevYear, prevMonth } = getCurrentAndPreviousPeriod(referenceDate);

  // Group items by period key: "YYYY-MM"
  type PeriodBucket = {
    year: number;
    month: number;
    confirmedPackets: number;
    salesIncentivePaise: number;
    additionsPaise: number;
    deductionsPaise: number;
    allocatedPaidPaise: number;
  };

  const periodMap = new Map<string, PeriodBucket>();

  function getBucket(year: number, month: number): PeriodBucket {
    const key = `${year}-${String(month).padStart(2, "0")}`;
    let bucket = periodMap.get(key);
    if (!bucket) {
      bucket = {
        year,
        month,
        confirmedPackets: 0,
        salesIncentivePaise: 0,
        additionsPaise: 0,
        deductionsPaise: 0,
        allocatedPaidPaise: 0,
      };
      periodMap.set(key, bucket);
    }
    return bucket;
  }

  // Ensure current and previous month always exist
  getBucket(currentYear, currentMonth);
  getBucket(prevYear, prevMonth);

  // Process sales
  let totalConfirmedPackets = 0;
  let totalSalesIncentivePaise = 0;

  for (const sale of sales) {
    const d = new Date(sale.confirmedAt ?? sale.createdAt);
    const y = d.getFullYear();
    const m = d.getMonth() + 1;
    const bucket = getBucket(y, m);

    const resolvedRate = sale.incentiveRatePaise ?? fallbackRatePaise;
    const amount = sale.incentiveAmountPaise ?? (sale.quantity * resolvedRate);
    bucket.confirmedPackets += sale.quantity;
    bucket.salesIncentivePaise += amount;

    totalConfirmedPackets += sale.quantity;
    totalSalesIncentivePaise += amount;
  }

  // Process adjustments
  let totalAdditionsPaise = 0;
  let totalDeductionsPaise = 0;

  for (const adj of adjustments) {
    const d = new Date(adj.adjustmentDate ?? adj.createdAt);
    const y = d.getFullYear();
    const m = d.getMonth() + 1;
    const bucket = getBucket(y, m);

    if (adj.type === "ADD") {
      bucket.additionsPaise += adj.amountPaise;
      totalAdditionsPaise += adj.amountPaise;
    } else {
      bucket.deductionsPaise += adj.amountPaise;
      totalDeductionsPaise += adj.amountPaise;
    }
  }

  // Process payouts & allocations
  let totalPaidPaise = 0;

  for (const payout of payouts) {
    totalPaidPaise += payout.amountPaise;

    for (const alloc of payout.allocations) {
      const bucket = getBucket(alloc.periodYear, alloc.periodMonth);
      bucket.allocatedPaidPaise += alloc.amountPaise;
    }
  }

  // Compute period summaries
  const sortedKeys = Array.from(periodMap.keys()).sort(); // Chronological: YYYY-MM
  const periods: PeriodEarning[] = [];

  let olderPendingPaise = 0;

  for (const key of sortedKeys) {
    const bucket = periodMap.get(key)!;
    const adjustedEntitlement = bucket.salesIncentivePaise + bucket.additionsPaise - bucket.deductionsPaise;
    const outstanding = Math.max(0, adjustedEntitlement - bucket.allocatedPaidPaise);

    let status: "UNPAID" | "PARTIALLY_PAID" | "PAID";
    if (adjustedEntitlement <= 0) {
      status = "PAID";
    } else if (bucket.allocatedPaidPaise === 0) {
      status = "UNPAID";
    } else if (bucket.allocatedPaidPaise < adjustedEntitlement) {
      status = "PARTIALLY_PAID";
    } else {
      status = "PAID";
    }

    const periodEarning: PeriodEarning = {
      year: bucket.year,
      month: bucket.month,
      label: getMonthLabel(bucket.year, bucket.month),
      confirmedPackets: bucket.confirmedPackets,
      salesIncentivePaise: bucket.salesIncentivePaise,
      additionsPaise: bucket.additionsPaise,
      deductionsPaise: bucket.deductionsPaise,
      adjustedEntitlementPaise: adjustedEntitlement,
      allocatedPaidPaise: bucket.allocatedPaidPaise,
      outstandingPaise: outstanding,
      status,
    };

    periods.push(periodEarning);

    // If this period is strictly before previous month, add to olderPendingPaise
    const isCurrent = bucket.year === currentYear && bucket.month === currentMonth;
    const isPrevious = bucket.year === prevYear && bucket.month === prevMonth;
    if (!isCurrent && !isPrevious) {
      // Check if earlier than prevMonth
      if (
        bucket.year < prevYear ||
        (bucket.year === prevYear && bucket.month < prevMonth)
      ) {
        olderPendingPaise += outstanding;
      }
    }
  }

  const currentPeriod = periods.find((p) => p.year === currentYear && p.month === currentMonth)!;
  const previousPeriod = periods.find((p) => p.year === prevYear && p.month === prevMonth)!;

  const totalAdjustedEntitlementPaise = totalSalesIncentivePaise + totalAdditionsPaise - totalDeductionsPaise;
  const totalOutstandingPaise = Math.max(0, totalAdjustedEntitlementPaise - totalPaidPaise);

  let overallStatus: "UNPAID" | "PARTIALLY_PAID" | "PAID";
  if (totalAdjustedEntitlementPaise <= 0) {
    overallStatus = "PAID";
  } else if (totalPaidPaise === 0) {
    overallStatus = "UNPAID";
  } else if (totalPaidPaise < totalAdjustedEntitlementPaise) {
    overallStatus = "PARTIALLY_PAID";
  } else {
    overallStatus = "PAID";
  }

  return {
    userId,
    totalConfirmedPackets,
    salesIncentivePaise: totalSalesIncentivePaise,
    additionsPaise: totalAdditionsPaise,
    deductionsPaise: totalDeductionsPaise,
    adjustedEntitlementPaise: totalAdjustedEntitlementPaise,
    totalPaidPaise,
    outstandingPaise: totalOutstandingPaise,
    status: overallStatus,
    currentMonth: currentPeriod,
    previousMonth: previousPeriod,
    olderPendingPaise,
    periods,
  };
}

/**
 * Calculates FIFO allocations across periods with unpaid balances.
 */
export function calculatePayoutAllocations(
  periods: PeriodEarning[],
  payoutAmountPaise: number,
  fallbackYear: number,
  fallbackMonth: number
): { periodYear: number; periodMonth: number; amountPaise: number }[] {
  let remaining = payoutAmountPaise;
  const allocations: { periodYear: number; periodMonth: number; amountPaise: number }[] = [];

  // Sort periods ascending: oldest first
  const sortedPeriods = [...periods].sort((a, b) => {
    if (a.year !== b.year) return a.year - b.year;
    return a.month - b.month;
  });

  for (const p of sortedPeriods) {
    if (remaining <= 0) break;
    if (p.outstandingPaise > 0) {
      const alloc = Math.min(remaining, p.outstandingPaise);
      allocations.push({
        periodYear: p.year,
        periodMonth: p.month,
        amountPaise: alloc,
      });
      remaining -= alloc;
    }
  }

  // If there is any remaining unallocated amount, allocate to current/fallback period
  if (remaining > 0) {
    const existing = allocations.find((a) => a.periodYear === fallbackYear && a.periodMonth === fallbackMonth);
    if (existing) {
      existing.amountPaise += remaining;
    } else {
      allocations.push({
        periodYear: fallbackYear,
        periodMonth: fallbackMonth,
        amountPaise: remaining,
      });
    }
  }

  return allocations;
}
