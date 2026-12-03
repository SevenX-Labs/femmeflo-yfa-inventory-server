import type { PrismaClient, Prisma } from "../../generated/prisma/client.js";
import type {
  UpdateIncentiveSettingsInput,
  UpdateUserRateInput,
  UpdateUserTargetInput,
  BulkUpdateUserTargetInput,
  CreateAdjustmentInput,
  CreatePayoutInput,
  ListIncentivesQuery,
} from "../../controller/incentive.validation.js";
import { HttpError } from "../../middleware/validation.js";
import {
  calculateUserIncentiveSummary,
  calculatePayoutAllocations,
  computeTargetHistory,
  getCurrentAndPreviousPeriod,
  type PeriodEarning,
} from "../incentive/incentive.calculator.js";
import { realtimeHub } from "../realtime/realtime.service.js";
import {
  syncTargetBonusInTransaction,
  syncUserTargetBonusAdjustment,
} from "../incentive/target-bonus.service.js";
import {
  DEFAULT_INCENTIVE_RATE_PAISE,
  getCachedBusinessSettings,
  invalidateBusinessSettingsCache,
} from "../settings.cache.js";

export function createAdminIncentiveService(database: PrismaClient) {
  async function getOrCreateSettings() {
    return getCachedBusinessSettings(database);
  }

  async function applySingleUserTarget(
    adminId: string,
    userId: string,
    input: UpdateUserTargetInput,
    settings: Awaited<ReturnType<typeof getOrCreateSettings>>,
    now: Date
  ) {
    const user = await database.user.findUnique({
      where: { id: userId },
      select: { id: true, name: true, role: true, incentiveRatePaise: true },
    });

    if (!user) {
      throw new HttpError(404, "Employee not found");
    }

    if (user.role !== "SELLER" && user.role !== "MANAGER") {
      throw new HttpError(400, "Sales target can only be assigned to Sellers or Managers");
    }

    const normalizedPackets =
      input.salesTargetPackets !== null && input.salesTargetPackets > 0
        ? Math.round(input.salesTargetPackets)
        : null;
    const normalizedBonus =
      normalizedPackets !== null &&
      typeof input.targetBonusPaise === "number" &&
      input.targetBonusPaise > 0
        ? Math.round(input.targetBonusPaise)
        : null;
    const effectiveRatePaise =
      user.incentiveRatePaise ?? settings.incentiveRatePaise ?? DEFAULT_INCENTIVE_RATE_PAISE;

    return database.$transaction(async (tx) => {
      const updatedUser = await tx.user.update({
        where: { id: userId },
        data: {
          salesTargetPackets: normalizedPackets,
          salesTargetPeriod: input.salesTargetPeriod,
          targetBonusPaise: normalizedBonus,
        },
        select: {
          id: true,
          name: true,
          role: true,
          salesTargetPackets: true,
          salesTargetPeriod: true,
          targetBonusPaise: true,
        },
      });

      const [sales, adjustments, payouts] = await Promise.all([
        tx.sale.findMany({
          where: { sellerId: userId, status: { in: ["CONFIRMED", "COMPLETED"] } },
          select: {
            id: true,
            quantity: true,
            totalPaise: true,
            incentiveRatePaise: true,
            incentiveAmountPaise: true,
            confirmedAt: true,
            createdAt: true,
          },
        }),
        tx.incentiveAdjustment.findMany({
          where: { userId },
          orderBy: { adjustmentDate: "desc" },
          select: {
            id: true,
            type: true,
            amountPaise: true,
            reason: true,
            adjustmentDate: true,
            createdAt: true,
          },
        }),
        tx.incentivePayout.findMany({
          where: { userId },
          select: {
            id: true,
            amountPaise: true,
            paymentDate: true,
            paymentMethod: true,
            referenceId: true,
            remarks: true,
            createdAt: true,
            allocations: true,
          },
        }),
      ]);

      const { progress, adjustments: syncedAdjustments } = await syncTargetBonusInTransaction(tx, {
        userId,
        salesTargetPackets: updatedUser.salesTargetPackets,
        salesTargetPeriod: updatedUser.salesTargetPeriod,
        targetBonusPaise: updatedUser.targetBonusPaise,
        confirmedSales: sales,
        adjustments,
        payouts,
        effectiveRatePaise,
        actorUserId: adminId,
        allowModifyExistingForActivePeriod: true,
        referenceDate: now,
      });

      const summary = calculateUserIncentiveSummary(
        userId,
        sales,
        syncedAdjustments,
        payouts,
        now,
        effectiveRatePaise
      );

      const targetHistory = computeTargetHistory(
        {
          salesTargetPackets: updatedUser.salesTargetPackets,
          salesTargetPeriod: updatedUser.salesTargetPeriod,
          targetBonusPaise: updatedUser.targetBonusPaise,
        },
        sales,
        syncedAdjustments,
        now
      );

      realtimeHub.publish({
        type: "SALE_STATUS_UPDATE",
        actorId: adminId,
        role: "ADMIN",
        entityId: userId,
        action: "TARGET_UPDATED",
        targetUserIds: [userId],
        targetRoles: ["ADMIN", "MANAGER", "SELLER"],
        data: {
          userId,
          userName: updatedUser.name,
          targetPackets: updatedUser.salesTargetPackets,
          targetPeriod: updatedUser.salesTargetPeriod,
        },
      });

      return {
        user: updatedUser,
        targetProgress: progress,
        targetHistory,
        summary,
      };
    });
  }

  return {
    getIncentives: async (query: ListIncentivesQuery = {}) => {
      const settings = await getOrCreateSettings();

      // Determine which roles to query
      let roles: ("SELLER" | "MANAGER")[] = ["SELLER", "MANAGER"];
      if (query.role === "SELLER") {
        roles = ["SELLER"];
      } else if (query.role === "MANAGER") {
        roles = ["MANAGER"];
      }

      const where: Prisma.UserWhereInput = {
        role: { in: roles },
        active: true,
      };

      if (query.managerId) {
        where.managerId = query.managerId;
      }

      if (query.search) {
        const s = query.search;
        where.OR = [
          { name: { contains: s, mode: "insensitive" } },
          { phone: { contains: s, mode: "insensitive" } },
          { email: { contains: s, mode: "insensitive" } },
          { employeeCode: { contains: s, mode: "insensitive" } },
        ];
      }

      const users = await database.user.findMany({
        where,
        orderBy: [{ role: "asc" }, { name: "asc" }],
        include: {
          manager: { select: { id: true, name: true, phone: true } },
        },
      });

      const now = new Date();
      const { currentYear, currentMonth, prevYear, prevMonth } = getCurrentAndPreviousPeriod(now);

      const userIds = users.map((u) => u.id);

      const [allSales, allAdjustments, allPayouts] = await Promise.all([
        database.sale.findMany({
          where: { sellerId: { in: userIds }, status: { in: ["CONFIRMED", "COMPLETED"] } },
          select: {
            id: true,
            sellerId: true,
            quantity: true,
            totalPaise: true,
            incentiveRatePaise: true,
            incentiveAmountPaise: true,
            confirmedAt: true,
            createdAt: true,
          },
        }),
        database.incentiveAdjustment.findMany({
          where: { userId: { in: userIds } },
          select: {
            id: true,
            userId: true,
            type: true,
            amountPaise: true,
            reason: true,
            adjustmentDate: true,
            createdAt: true,
          },
        }),
        database.incentivePayout.findMany({
          where: { userId: { in: userIds } },
          select: {
            id: true,
            userId: true,
            amountPaise: true,
            paymentDate: true,
            paymentMethod: true,
            referenceId: true,
            remarks: true,
            createdAt: true,
            allocations: {
              select: {
                periodYear: true,
                periodMonth: true,
                amountPaise: true,
              },
            },
          },
        }),
      ]);

      const salesByUser = new Map<string, typeof allSales>();
      for (const sale of allSales) {
        let arr = salesByUser.get(sale.sellerId);
        if (!arr) { arr = []; salesByUser.set(sale.sellerId, arr); }
        arr.push(sale);
      }
      const adjustmentsByUser = new Map<string, typeof allAdjustments>();
      for (const adj of allAdjustments) {
        let arr = adjustmentsByUser.get(adj.userId);
        if (!arr) { arr = []; adjustmentsByUser.set(adj.userId, arr); }
        arr.push(adj);
      }
      const payoutsByUser = new Map<string, typeof allPayouts>();
      for (const payout of allPayouts) {
        let arr = payoutsByUser.get(payout.userId);
        if (!arr) { arr = []; payoutsByUser.set(payout.userId, arr); }
        arr.push(payout);
      }

      const items = await Promise.all(
        users.map(async (user) => {
          const sales = salesByUser.get(user.id) ?? [];
          const baseAdjustments = adjustmentsByUser.get(user.id) ?? [];
          const payouts = payoutsByUser.get(user.id) ?? [];
          const effectiveRatePaise =
            user.incentiveRatePaise ?? settings.incentiveRatePaise ?? DEFAULT_INCENTIVE_RATE_PAISE;

          const { progress: targetProgress, createdAdjustment } =
            await syncUserTargetBonusAdjustment(database, {
              userId: user.id,
              salesTargetPackets: user.salesTargetPackets,
              salesTargetPeriod: user.salesTargetPeriod,
              targetBonusPaise: user.targetBonusPaise,
              confirmedSales: sales,
              existingAdjustments: baseAdjustments,
              actorUserId: user.id,
              referenceDate: now,
            });

          const adjustments = createdAdjustment
            ? [
                ...baseAdjustments,
                {
                  id: createdAdjustment.id,
                  userId: user.id,
                  type: createdAdjustment.type,
                  amountPaise: createdAdjustment.amountPaise,
                  reason: createdAdjustment.reason,
                  adjustmentDate: createdAdjustment.adjustmentDate,
                  createdAt: createdAdjustment.createdAt,
                },
              ]
            : baseAdjustments;

          const summary = calculateUserIncentiveSummary(
            user.id,
            sales,
            adjustments,
            payouts,
            now,
            effectiveRatePaise
          );
          const territory = [user.village, user.district, user.state].filter(Boolean).join(", ") || "Unassigned";

          return {
            seller: {
              id: user.id,
              name: user.name,
              phone: user.phone,
              email: user.email,
              role: user.role,
              employeeCode: user.employeeCode,
              manager: user.manager,
            },
            sellerId: user.id,
            sellerName: user.name,
            phone: user.phone,
            role: user.role,
            manager: user.manager,
            territory,
            isCustomRate: user.incentiveRatePaise !== null && user.incentiveRatePaise !== undefined,
            ratePerPacketPaise: effectiveRatePaise,
            effectiveRatePaise,
            ratePerPacketRupees: effectiveRatePaise / 100,
            confirmedPackets: summary.totalConfirmedPackets,
            totalConfirmedPackets: summary.totalConfirmedPackets,
            totalIncentivePaise: summary.salesIncentivePaise,
            totalIncentiveRupees: summary.salesIncentivePaise / 100,
            earnedPaise: summary.salesIncentivePaise,
            totalEarnedPaise: summary.salesIncentivePaise,
            additionsPaise: summary.additionsPaise,
            deductionsPaise: summary.deductionsPaise,
            adjustedEntitlementPaise: summary.adjustedEntitlementPaise,
            totalPaidPaise: summary.totalPaidPaise,
            outstandingPaise: summary.outstandingPaise,
            status: summary.status,
            currentMonth: summary.currentMonth,
            previousMonth: summary.previousMonth,
            olderPendingPaise: summary.olderPendingPaise,
            periods: summary.periods,
            salesTargetPackets: targetProgress.targetPackets,
            salesTargetPeriod: targetProgress.period,
            targetBonusPaise: targetProgress.bonusPaise,
            targetProgress,
          };
        })
      );

      // Filter by payment status if requested
      const filteredItems = query.status && query.status !== "ALL"
        ? items.filter((item) => item.status === query.status)
        : items;

      // Calculate aggregate totals
      let totalEarnedPaise = 0;
      let totalAdditionsPaise = 0;
      let totalDeductionsPaise = 0;
      let totalAdjustedEntitlementPaise = 0;
      let totalPaidPaise = 0;
      let totalPendingPaise = 0;
      let currentMonthEarnedPaise = 0;
      let currentMonthPaidPaise = 0;
      let currentMonthPendingPaise = 0;
      let prevMonthEarnedPaise = 0;
      let prevMonthPaidPaise = 0;
      let prevMonthPendingPaise = 0;
      let olderPendingPaise = 0;
      let pendingEmployeesCount = 0;
      let targetsAssignedCount = 0;
      let targetsAchievedCount = 0;

      for (const item of items) {
        if (item.targetProgress.hasTarget) targetsAssignedCount++;
        if (item.targetProgress.isAchieved) targetsAchievedCount++;
        totalEarnedPaise += item.earnedPaise;
        totalAdditionsPaise += item.additionsPaise;
        totalDeductionsPaise += item.deductionsPaise;
        totalAdjustedEntitlementPaise += item.adjustedEntitlementPaise;
        totalPaidPaise += item.totalPaidPaise;
        totalPendingPaise += item.outstandingPaise;

        if (item.outstandingPaise > 0) {
          pendingEmployeesCount++;
        }

        currentMonthEarnedPaise += item.currentMonth.salesIncentivePaise;
        currentMonthPaidPaise += item.currentMonth.allocatedPaidPaise;
        currentMonthPendingPaise += item.currentMonth.outstandingPaise;

        prevMonthEarnedPaise += item.previousMonth.salesIncentivePaise;
        prevMonthPaidPaise += item.previousMonth.allocatedPaidPaise;
        prevMonthPendingPaise += item.previousMonth.outstandingPaise;

        olderPendingPaise += item.olderPendingPaise;
      }

      const summary = {
        totalEarnedPaise,
        totalEarnedRupees: totalEarnedPaise / 100,
        totalAdditionsPaise,
        totalAdditionsRupees: totalAdditionsPaise / 100,
        totalDeductionsPaise,
        totalDeductionsRupees: totalDeductionsPaise / 100,
        totalAdjustedEntitlementPaise,
        totalAdjustedEntitlementRupees: totalAdjustedEntitlementPaise / 100,
        totalPaidPaise,
        totalPaidRupees: totalPaidPaise / 100,
        totalPendingPaise,
        totalPendingRupees: totalPendingPaise / 100,
        currentMonth: {
          year: currentYear,
          month: currentMonth,
          earnedPaise: currentMonthEarnedPaise,
          earnedRupees: currentMonthEarnedPaise / 100,
          paidPaise: currentMonthPaidPaise,
          paidRupees: currentMonthPaidPaise / 100,
          pendingPaise: currentMonthPendingPaise,
          pendingRupees: currentMonthPendingPaise / 100,
        },
        previousMonth: {
          year: prevYear,
          month: prevMonth,
          earnedPaise: prevMonthEarnedPaise,
          earnedRupees: prevMonthEarnedPaise / 100,
          paidPaise: prevMonthPaidPaise,
          paidRupees: prevMonthPaidPaise / 100,
          pendingPaise: prevMonthPendingPaise,
          pendingRupees: prevMonthPendingPaise / 100,
        },
        olderPendingPaise,
        olderPendingRupees: olderPendingPaise / 100,
        pendingEmployeesCount,
        targetsAssignedCount,
        targetsAchievedCount,
      };

      return {
        summary,
        currentRatePaise: settings.incentiveRatePaise,
        sellers: filteredItems, // Backward compatibility for existing frontend
        users: filteredItems,
      };
    },

    getUserIncentiveDetails: async (userId: string) => {
      const settings = await getOrCreateSettings();

      const user = await database.user.findUnique({
        where: { id: userId },
        include: {
          manager: { select: { id: true, name: true, phone: true } },
          incentiveRateHistory: {
            orderBy: { createdAt: "desc" },
            include: {
              changedBy: { select: { id: true, name: true } },
            },
          },
        },
      });

      if (!user) {
        throw new HttpError(404, "Employee not found");
      }

      const now = new Date();
      const [sales, adjustments, payouts] = await Promise.all([
        database.sale.findMany({
          where: { sellerId: user.id, status: { in: ["CONFIRMED", "COMPLETED"] } },
          orderBy: { confirmedAt: "desc" },
          include: {
            customer: { select: { id: true, shopName: true, contactName: true, phone: true } },
          },
        }),
        database.incentiveAdjustment.findMany({
          where: { userId: user.id },
          orderBy: { adjustmentDate: "desc" },
          include: {
            createdBy: { select: { id: true, name: true } },
          },
        }),
        database.incentivePayout.findMany({
          where: { userId: user.id },
          orderBy: { paymentDate: "desc" },
          include: {
            createdBy: { select: { id: true, name: true } },
            allocations: {
              orderBy: [{ periodYear: "desc" }, { periodMonth: "desc" }],
            },
          },
        }),
      ]);

      const effectiveRatePaise =
        user.incentiveRatePaise ?? settings.incentiveRatePaise ?? DEFAULT_INCENTIVE_RATE_PAISE;
      const { progress: targetProgress, createdAdjustment } =
        await syncUserTargetBonusAdjustment(database, {
          userId: user.id,
          salesTargetPackets: user.salesTargetPackets,
          salesTargetPeriod: user.salesTargetPeriod,
          targetBonusPaise: user.targetBonusPaise,
          confirmedSales: sales,
          existingAdjustments: adjustments,
          actorUserId: user.id,
          referenceDate: now,
        });
      const resolvedAdjustments = createdAdjustment
        ? ([
            {
              id: createdAdjustment.id,
              userId: user.id,
              type: createdAdjustment.type,
              amountPaise: createdAdjustment.amountPaise,
              reason: createdAdjustment.reason,
              adjustmentDate: createdAdjustment.adjustmentDate,
              createdAt: createdAdjustment.createdAt,
              createdById: createdAdjustment.createdById ?? user.id,
              createdBy: createdAdjustment.createdBy ?? { id: user.id, name: user.name },
            },
            ...adjustments,
          ] as typeof adjustments)
        : adjustments;
      const summary = calculateUserIncentiveSummary(
        user.id,
        sales,
        resolvedAdjustments,
        payouts,
        now,
        effectiveRatePaise
      );

      const targetHistory = computeTargetHistory(
        {
          salesTargetPackets: user.salesTargetPackets,
          salesTargetPeriod: user.salesTargetPeriod,
          targetBonusPaise: user.targetBonusPaise,
        },
        sales,
        resolvedAdjustments,
        now
      );

      return {
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          phone: user.phone,
          role: user.role,
          employeeCode: user.employeeCode,
          designation: user.designation,
          state: user.state,
          district: user.district,
          village: user.village,
          manager: user.manager,
          incentiveRatePaise: user.incentiveRatePaise,
          effectiveRatePaise,
          effectiveRateRupees: effectiveRatePaise / 100,
          isCustomRate: user.incentiveRatePaise !== null && user.incentiveRatePaise !== undefined,
          salesTargetPackets: targetProgress.targetPackets,
          salesTargetPeriod: targetProgress.period,
          targetBonusPaise: targetProgress.bonusPaise,
        },
        targetProgress,
        targetHistory,
        summary: {
          ...summary,
          earnedPaise: summary.salesIncentivePaise,
          paidPaise: summary.totalPaidPaise,
        },
        rateHistory: user.incentiveRateHistory,
        adjustments: resolvedAdjustments,
        payouts,
        sales: sales.map((sale) => ({
          id: sale.id,
          confirmedAt: sale.confirmedAt ?? sale.createdAt,
          customer: sale.customer,
          quantity: sale.quantity,
          totalPaise: sale.totalPaise,
          incentiveRatePaise: sale.incentiveRatePaise ?? effectiveRatePaise,
          incentiveAmountPaise:
            sale.incentiveAmountPaise ?? sale.quantity * (sale.incentiveRatePaise ?? effectiveRatePaise),
        })),
      };
    },

    updateUserRate: async (adminId: string, userId: string, input: UpdateUserRateInput) => {
      const user = await database.user.findUnique({
        where: { id: userId },
        select: { id: true, name: true, role: true, incentiveRatePaise: true },
      });

      if (!user) {
        throw new HttpError(404, "Employee not found");
      }

      if (user.role !== "SELLER" && user.role !== "MANAGER") {
        throw new HttpError(400, "Incentive rate can only be assigned to Sellers or Managers");
      }

      const previousRatePaise = user.incentiveRatePaise;
      const effectiveDate = input.effectiveDate ? new Date(input.effectiveDate) : new Date();

      return database.$transaction(async (tx) => {
        const [history, updatedUser, paidCount] = await Promise.all([
          tx.incentiveRateHistory.create({
            data: {
              userId,
              previousRatePaise,
              newRatePaise: input.ratePaise,
              effectiveDate,
              reason: input.reason ?? null,
              changedById: adminId,
            },
          }),
          tx.user.update({
            where: { id: userId },
            data: { incentiveRatePaise: input.ratePaise },
            select: {
              id: true,
              name: true,
              role: true,
              incentiveRatePaise: true,
            },
          }),
          tx.incentivePayout.count({ where: { userId } }),
        ]);

        // Backfill confirmed sales missing incentives, or recalculate all unpaid confirmed sales before any payout
        const shouldRecalcAll = Boolean(input.applyToUnpaid) && paidCount === 0;
        const salesToUpdate = await tx.sale.findMany({
          where: {
            sellerId: userId,
            status: { in: ["CONFIRMED", "COMPLETED"] },
            ...(shouldRecalcAll
              ? {}
              : { OR: [{ incentiveAmountPaise: null }, { incentiveRatePaise: null }] }),
          },
          select: { id: true, quantity: true },
        });
        if (salesToUpdate.length > 0) {
          await Promise.all(
            salesToUpdate.map((s) =>
              tx.sale.update({
                where: { id: s.id },
                data: {
                  incentiveRatePaise: input.ratePaise,
                  incentiveAmountPaise: s.quantity * input.ratePaise,
                },
              })
            )
          );
        }

        return {
          user: updatedUser,
          history,
          recalculatedSalesCount: salesToUpdate.length,
        };
      }).then((res) => {
        realtimeHub.publish({
          type: "SALE_STATUS_UPDATE",
          actorId: adminId,
          role: "ADMIN",
          entityId: userId,
          action: "INCENTIVE_RATE_UPDATED",
          targetUserIds: [userId],
          targetRoles: ["SUPER_ADMIN", "MANAGER"],
          data: {
            userId,
            userName: user.name,
            ratePaise: input.ratePaise,
          },
        });
        return res;
      });
    },

    updateUserTarget: async (adminId: string, userId: string, input: UpdateUserTargetInput) => {
      const settings = await getOrCreateSettings();
      return applySingleUserTarget(adminId, userId, input, settings, new Date());
    },

    bulkUpdateUserTargets: async (adminId: string, input: BulkUpdateUserTargetInput) => {
      const uniqueIds = Array.from(new Set(input.userIds));
      const [settings, existingUsers] = await Promise.all([
        getOrCreateSettings(),
        database.user.findMany({
          where: { id: { in: uniqueIds }, role: { in: ["SELLER", "MANAGER"] } },
          select: { id: true },
        }),
      ]);

      const validIds = existingUsers.map((u) => u.id);
      if (validIds.length === 0) {
        throw new HttpError(404, "No eligible Sellers or Managers found for target update");
      }

      const now = new Date();
      const targetInput: UpdateUserTargetInput = {
        salesTargetPackets: input.salesTargetPackets,
        salesTargetPeriod: input.salesTargetPeriod,
        targetBonusPaise: input.targetBonusPaise,
      };

      const updatedItems = [];
      for (const uid of validIds) {
        updatedItems.push(await applySingleUserTarget(adminId, uid, targetInput, settings, now));
      }

      return {
        updatedCount: updatedItems.length,
        items: updatedItems,
      };
    },

    createAdjustment: async (adminId: string, userId: string, input: CreateAdjustmentInput) => {
      const [user, settings] = await Promise.all([
        database.user.findUnique({
          where: { id: userId },
          select: {
            id: true,
            name: true,
            role: true,
            incentiveRatePaise: true,
            salesTargetPackets: true,
            salesTargetPeriod: true,
            targetBonusPaise: true,
          },
        }),
        getOrCreateSettings(),
      ]);

      if (!user) {
        throw new HttpError(404, "Employee not found");
      }

      const effectiveRatePaise =
        user.incentiveRatePaise ?? settings.incentiveRatePaise ?? DEFAULT_INCENTIVE_RATE_PAISE;

      return database.$transaction(async (tx) => {
        // If deducting, check that the employee has sufficient outstanding entitlement
        if (input.type === "DEDUCT") {
          const [sales, adjustments, payouts] = await Promise.all([
            tx.sale.findMany({
              where: { sellerId: userId, status: { in: ["CONFIRMED", "COMPLETED"] } },
              select: { id: true, quantity: true, totalPaise: true, incentiveRatePaise: true, incentiveAmountPaise: true, confirmedAt: true, createdAt: true },
            }),
            tx.incentiveAdjustment.findMany({
              where: { userId },
              select: { id: true, type: true, amountPaise: true, reason: true, adjustmentDate: true, createdAt: true },
            }),
            tx.incentivePayout.findMany({
              where: { userId },
              select: { id: true, amountPaise: true, paymentDate: true, paymentMethod: true, referenceId: true, remarks: true, createdAt: true, allocations: true },
            }),
          ]);

          const { adjustments: syncedAdjustments } = await syncTargetBonusInTransaction(tx, {
            userId,
            salesTargetPackets: user.salesTargetPackets,
            salesTargetPeriod: user.salesTargetPeriod,
            targetBonusPaise: user.targetBonusPaise,
            confirmedSales: sales,
            adjustments,
            payouts,
            effectiveRatePaise,
            actorUserId: adminId,
          });

          const summary = calculateUserIncentiveSummary(
            userId,
            sales,
            syncedAdjustments,
            payouts,
            new Date(),
            effectiveRatePaise
          );
          if (summary.outstandingPaise < input.amountPaise) {
            throw new HttpError(
              400,
              `Deduction amount of ₹${(input.amountPaise / 100).toFixed(2)} exceeds the remaining payable balance of ₹${(summary.outstandingPaise / 100).toFixed(2)}`
            );
          }
        }

        const adjustment = await tx.incentiveAdjustment.create({
          data: {
            userId,
            type: input.type,
            amountPaise: input.amountPaise,
            reason: input.reason,
            adjustmentDate: input.adjustmentDate ? new Date(input.adjustmentDate) : new Date(),
            createdById: adminId,
          },
          include: {
            createdBy: { select: { id: true, name: true } },
          },
        });

        return adjustment;
      }).then((adjustment) => {
        realtimeHub.publish({
          type: "SALE_STATUS_UPDATE",
          actorId: adminId,
          role: "ADMIN",
          entityId: adjustment.id,
          action: "INCENTIVE_ADJUSTMENT",
          targetUserIds: [userId],
          targetRoles: ["SUPER_ADMIN", "MANAGER"],
          data: {
            userId,
            userName: user.name,
            adjustmentType: input.type,
            amountPaise: input.amountPaise,
            reason: input.reason,
          },
        });
        return adjustment;
      });
    },

    createPayout: async (adminId: string, userId: string, input: CreatePayoutInput) => {
      // Idempotency check: if requestKey is provided and payout exists, return existing
      if (input.requestKey) {
        const existing = await database.incentivePayout.findUnique({
          where: { requestKey: input.requestKey },
          include: {
            allocations: true,
            createdBy: { select: { id: true, name: true } },
          },
        });
        if (existing) {
          return existing;
        }
      }

      const [user, settings] = await Promise.all([
        database.user.findUnique({
          where: { id: userId },
          select: {
            id: true,
            name: true,
            role: true,
            incentiveRatePaise: true,
            salesTargetPackets: true,
            salesTargetPeriod: true,
            targetBonusPaise: true,
          },
        }),
        getOrCreateSettings(),
      ]);

      if (!user) {
        throw new HttpError(404, "Employee not found");
      }

      const effectiveRatePaise =
        user.incentiveRatePaise ?? settings.incentiveRatePaise ?? DEFAULT_INCENTIVE_RATE_PAISE;

      return database.$transaction(async (tx) => {
        // Concurrency protection: fetch active sales, adjustments, payouts to calculate exact balance
        const [sales, adjustments, payouts] = await Promise.all([
          tx.sale.findMany({
            where: { sellerId: userId, status: { in: ["CONFIRMED", "COMPLETED"] } },
            select: { id: true, quantity: true, totalPaise: true, incentiveRatePaise: true, incentiveAmountPaise: true, confirmedAt: true, createdAt: true },
          }),
          tx.incentiveAdjustment.findMany({
            where: { userId },
            select: { id: true, type: true, amountPaise: true, reason: true, adjustmentDate: true, createdAt: true },
          }),
          tx.incentivePayout.findMany({
            where: { userId },
            select: { id: true, amountPaise: true, paymentDate: true, paymentMethod: true, referenceId: true, remarks: true, createdAt: true, allocations: true },
          }),
        ]);

        const { adjustments: syncedAdjustments } = await syncTargetBonusInTransaction(tx, {
          userId,
          salesTargetPackets: user.salesTargetPackets,
          salesTargetPeriod: user.salesTargetPeriod,
          targetBonusPaise: user.targetBonusPaise,
          confirmedSales: sales,
          adjustments,
          payouts,
          effectiveRatePaise,
          actorUserId: adminId,
        });

        const summary = calculateUserIncentiveSummary(
          userId,
          sales,
          syncedAdjustments,
          payouts,
          new Date(),
          effectiveRatePaise
        );

        if (summary.outstandingPaise <= 0) {
          throw new HttpError(400, "Employee has no outstanding payable balance. Balance is already fully settled.");
        }

        if (input.amountPaise > summary.outstandingPaise) {
          throw new HttpError(
            400,
            `Payment amount of ₹${(input.amountPaise / 100).toFixed(2)} exceeds remaining payable balance of ₹${(summary.outstandingPaise / 100).toFixed(2)}`
          );
        }

        const now = new Date();
        const { currentYear, currentMonth } = getCurrentAndPreviousPeriod(now);

        // Determine period allocations
        let allocationsToCreate: { periodYear: number; periodMonth: number; amountPaise: number }[] = [];

        if (input.periodYear && input.periodMonth) {
          const targetPeriod = summary.periods.find((p) => p.year === input.periodYear && p.month === input.periodMonth);
          const maxAvailable = targetPeriod?.outstandingPaise ?? 0;
          if (input.amountPaise > maxAvailable) {
            throw new HttpError(
              400,
              `Payment amount of ₹${(input.amountPaise / 100).toFixed(2)} exceeds period ${input.periodMonth}/${input.periodYear} outstanding balance of ₹${(maxAvailable / 100).toFixed(2)}`
            );
          }
          allocationsToCreate = [{
            periodYear: input.periodYear,
            periodMonth: input.periodMonth,
            amountPaise: input.amountPaise,
          }];
        } else {
          // FIFO allocation across unpaid months
          allocationsToCreate = calculatePayoutAllocations(
            summary.periods,
            input.amountPaise,
            currentYear,
            currentMonth
          );
        }

        const payout = await tx.incentivePayout.create({
          data: {
            userId,
            amountPaise: input.amountPaise,
            paymentDate: input.paymentDate ? new Date(input.paymentDate) : new Date(),
            paymentMethod: input.paymentMethod,
            referenceId: input.referenceId ?? null,
            remarks: input.remarks ?? null,
            requestKey: input.requestKey ?? null,
            createdById: adminId,
            allocations: {
              create: allocationsToCreate,
            },
          },
          include: {
            createdBy: { select: { id: true, name: true } },
            allocations: true,
          },
        });

        return payout;
      }).then((payout) => {
        realtimeHub.publish({
          type: "SALE_STATUS_UPDATE",
          actorId: adminId,
          role: "ADMIN",
          entityId: payout.id,
          action: "INCENTIVE_PAYOUT",
          targetUserIds: [userId],
          targetRoles: ["SUPER_ADMIN", "MANAGER"],
          data: {
            userId,
            userName: user.name,
            amountPaise: input.amountPaise,
            paymentMethod: input.paymentMethod,
            referenceId: input.referenceId,
          },
        });
        return payout;
      });
    },

    getSettings: async () => {
      return getOrCreateSettings();
    },

    updateSettings: async (input: UpdateIncentiveSettingsInput) => {
      await getOrCreateSettings();
      const data: Record<string, unknown> = {};
      if (input.incentiveRatePaise !== undefined) data["incentiveRatePaise"] = input.incentiveRatePaise;
      if (input.minimumPricePaise !== undefined) data["minimumPricePaise"] = input.minimumPricePaise;
      if (input.companyName !== undefined) data["companyName"] = input.companyName;
      if (input.companyGst !== undefined) data["companyGst"] = input.companyGst;
      if (input.companyAddress !== undefined) data["companyAddress"] = input.companyAddress;
      if (input.companyPhone !== undefined) data["companyPhone"] = input.companyPhone;
      if (input.companyEmail !== undefined) data["companyEmail"] = input.companyEmail;
      if (input.companyPan !== undefined) data["companyPan"] = input.companyPan;
      if (input.invoiceTerms !== undefined) data["invoiceTerms"] = input.invoiceTerms;

      invalidateBusinessSettingsCache();
      const updated = await database.businessSettings.update({
        where: { id: 1 },
        data,
      });

      if (input.incentiveRatePaise !== undefined && input.incentiveRatePaise !== null) {
        const ratePaise = input.incentiveRatePaise;
        const targetUsers = await database.user.findMany({
          where: {
            role: { in: ["SELLER", "MANAGER"] },
            incentiveRatePaise: null,
            ...(input.applyToUnpaid ? { incentivePayouts: { none: {} } } : {}),
          },
          select: { id: true },
        });
        const targetIds = targetUsers.map((u) => u.id);
        if (targetIds.length > 0) {
          const salesToRecalc = await database.sale.findMany({
            where: {
              sellerId: { in: targetIds },
              status: { in: ["CONFIRMED", "COMPLETED"] },
              ...(input.applyToUnpaid
                ? {}
                : { OR: [{ incentiveAmountPaise: null }, { incentiveRatePaise: null }] }),
            },
            select: { id: true, quantity: true },
          });
          if (salesToRecalc.length > 0) {
            await database.$transaction(
              salesToRecalc.map((s) =>
                database.sale.update({
                  where: { id: s.id },
                  data: {
                    incentiveRatePaise: ratePaise,
                    incentiveAmountPaise: s.quantity * ratePaise,
                  },
                })
              )
            );
          }
        }
      }

      return updated;
    },
  };
}

export type AdminIncentiveService = ReturnType<typeof createAdminIncentiveService>;
