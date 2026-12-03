import type { PrismaClient, Prisma } from "../../generated/prisma/client.js";
import type { ListSalesInput, RejectSaleInput } from "../../controller/sales.validation.js";
import { HttpError } from "../../middleware/validation.js";
import { processInvoicePdf } from "../pdf.service.js";
import { createInvoiceWithSequentialNumber } from "../invoice/invoiceNumber.js";
import { getCachedBusinessSettings } from "../settings.cache.js";
import { realtimeHub } from "../realtime/realtime.service.js";

export function createAdminApprovalService(database: PrismaClient) {
  return {
    listPending: async (query: ListSalesInput) => {
      const where: Prisma.SaleWhereInput = { status: "PENDING_APPROVAL" };

      if (query.sellerId) where.sellerId = query.sellerId;
      if (query.customerId) where.customerId = query.customerId;
      if (query.search) {
        where.OR = [
          { customer: { shopName: { contains: query.search, mode: "insensitive" } } },
          { customer: { contactName: { contains: query.search, mode: "insensitive" } } },
          { seller: { name: { contains: query.search, mode: "insensitive" } } },
        ];
      }

      const [total, items] = await Promise.all([
        database.sale.count({ where }),
        database.sale.findMany({
          where,
          skip: (query.page - 1) * query.pageSize,
          take: query.pageSize,
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          include: {
            customer: { select: { id: true, shopName: true, contactName: true, phone: true, state: true, district: true, village: true } },
            seller: { select: { id: true, name: true, phone: true } },
            lineItems: { include: { product: { select: { id: true, name: true, sku: true } } } },
          },
        }),
      ]);
      const totalPages = Math.ceil(total / query.pageSize);

      return {
        items,
        pagination: {
          page: query.page,
          pageSize: query.pageSize,
          total,
          totalPages: totalPages === 0 && total === 0 ? 0 : Math.max(1, totalPages),
        },
      };
    },

    approve: async (adminId: string, saleId: string) => {
      const result = await database.$transaction(async (tx) => {

        const sale = await tx.sale.findUnique({
          where: { id: saleId },
          include: {
            customer: { select: { id: true, shopName: true, contactName: true, phone: true, state: true, district: true, village: true } },
            seller: { select: { id: true, name: true, phone: true, email: true } },
            lineItems: { include: { product: { select: { id: true, name: true, sku: true } } } },
          },
        });

        if (!sale) {
          throw new HttpError(404, "Sale record not found");
        }
        if (sale.status !== "PENDING_APPROVAL") {
          throw new HttpError(409, `Sale has already been decided with status: ${sale.status}`);
        }

        const [sellerLoc, sellerUser, settings] = await Promise.all([
          tx.stockLocation.findUnique({ where: { sellerId: sale.sellerId } }),
          tx.user.findUnique({
            where: { id: sale.sellerId },
            select: { incentiveRatePaise: true },
          }),
          getCachedBusinessSettings(database),
        ]);

        if (!sellerLoc) {
          throw new HttpError(404, "Stock location for seller not found");
        }

        const incentiveRatePaise = sellerUser?.incentiveRatePaise ?? settings.incentiveRatePaise ?? 100;
        const totalQuantity = sale.lineItems.length > 0
          ? sale.lineItems.reduce((sum, li) => sum + li.quantity, 0)
          : sale.quantity;
        const incentiveAmountPaise = totalQuantity * incentiveRatePaise;

        if (sale.lineItems.length > 0) {
          const pIds = sale.lineItems.map((li) => li.productId);
          const balances = await tx.productBalance.findMany({
            where: { productId: { in: pIds }, stockLocationId: sellerLoc.id },
          });
          const balanceMap = new Map(balances.map((b) => [b.productId, b.balance]));

          for (const li of sale.lineItems) {
            const available = balanceMap.get(li.productId) ?? 0;
            if (available < li.quantity) {
              throw new HttpError(409, `Insufficient stock of ${li.product.name}. Available: ${available}, Requested: ${li.quantity}`);
            }
          }

          await Promise.all([
            ...sale.lineItems.map((li) =>
              tx.productBalance.update({
                where: { productId_stockLocationId: { productId: li.productId, stockLocationId: sellerLoc.id } },
                data: { balance: { decrement: li.quantity } },
              })
            ),
            tx.stockLocation.update({
              where: { id: sellerLoc.id },
              data: { balance: { decrement: totalQuantity } },
            }),
            tx.stockMovement.createMany({
              data: sale.lineItems.map((li) => ({
                type: "SALE",
                quantity: li.quantity,
                sourceId: sellerLoc.id,
                actorId: sale.sellerId,
                saleId: sale.id,
                productId: li.productId,
              })),
            }),
          ]);
        } else {
          // Legacy single-product sale
          if (sellerLoc.balance < sale.quantity) {
            throw new HttpError(409, `Insufficient stock at seller location. Available: ${sellerLoc.balance}, Requested: ${sale.quantity}`);
          }
          await tx.stockLocation.update({
            where: { id: sellerLoc.id },
            data: { balance: { decrement: sale.quantity } },
          });
          await tx.stockMovement.create({
            data: {
              type: "SALE",
              quantity: sale.quantity,
              sourceId: sellerLoc.id,
              actorId: sale.sellerId,
              saleId: sale.id,
            },
          });
        }

        // Generate Invoice
        const snapshotLineItems = sale.lineItems.length > 0
          ? sale.lineItems.map((li) => ({
              productName: li.product.name,
              productSku: li.product.sku,
              quantity: li.quantity,
              unitPricePaise: li.unitPricePaise,
              totalPaise: li.totalPaise,
            }))
          : undefined;

        const invoice = await createInvoiceWithSequentialNumber(tx, {
          saleId: sale.id,
          buildSnapshot: (invoiceNumber) => ({
            invoiceNumber,
            saleId: sale.id,
            date: new Date().toISOString(),
            company: {
              name: settings.companyName || "MASAKO ENTERPRISES PRIVATE LIMITED",
              gst: settings.companyGst,
              pan: settings.companyPan,
              address: settings.companyAddress,
              phone: settings.companyPhone,
              email: settings.companyEmail,
              terms: settings.invoiceTerms,
            },
            customer: {
              shopName: sale.customer.shopName,
              contactName: sale.customer.contactName,
              phone: sale.customer.phone,
              state: sale.customer.state,
              district: sale.customer.district,
              village: sale.customer.village,
            },
            seller: {
              name: sale.seller.name,
              phone: sale.seller.phone,
            },
            quantity: sale.quantity,
            unitPricePaise: sale.unitPricePaise,
            totalPaise: sale.totalPaise,
            lineItems: snapshotLineItems,
            paymentMode: sale.paymentMode,
          }),
        });

        if (sale.paymentMode === "CASH" || sale.paymentMode === "BANK") {
          await tx.paymentRecord.create({
            data: {
              saleId: sale.id,
              collectorId: sale.sellerId,
              mode: sale.paymentMode,
              amountPaise: sale.totalPaise,
            },
          });
        }

        const updatedSale = await tx.sale.update({
          where: { id: saleId },
          data: {
            status: "CONFIRMED",
            confirmedAt: new Date(),
            decidedAt: new Date(),
            decidedById: adminId,
            incentiveRatePaise,
            incentiveAmountPaise,
          },
          include: {
            customer: { select: { id: true, shopName: true, contactName: true } },
            seller: { select: { id: true, name: true } },
            lineItems: { include: { product: { select: { id: true, name: true, sku: true } } } },
          },
        });

        await tx.notification.create({
          data: {
            recipientId: sale.sellerId,
            saleId: sale.id,
            kind: "LOW_PRICE_SALE_APPROVED",
            message: `Your sale to ${sale.customer.shopName} (${totalQuantity} items, ₹${(sale.totalPaise / 100).toFixed(2)}) was approved by Admin.`,
          },
        });

        return { updatedSale, invoice };
      }, { timeout: 30000, maxWait: 10000 });

      // Generate invoice PDF asynchronously so approval responds immediately
      processInvoicePdf(database, result.invoice.id).catch((err) => {
        console.error("[ApprovalService] Failed async PDF generation for invoice", result.invoice.id, err);
      });

      // Broadcast real-time updates for approvals, sale status, and stock deduction
      const targetUserIds = [result.updatedSale.sellerId, adminId];
      const approvedQty = result.updatedSale.lineItems.length > 0
        ? result.updatedSale.lineItems.reduce((sum, li) => sum + li.quantity, 0)
        : result.updatedSale.quantity;
      realtimeHub.publish({
        type: "SALE_STATUS_UPDATE",
        actorId: adminId,
        role: "SUPER_ADMIN",
        entityId: saleId,
        action: "APPROVE",
        targetUserIds,
        targetRoles: ["SUPER_ADMIN", "MANAGER"],
        data: {
          saleId,
          sellerId: result.updatedSale.sellerId,
          sellerName: result.updatedSale.seller?.name,
          shopName: result.updatedSale.customer?.shopName,
          totalPaise: result.updatedSale.totalPaise,
          quantity: approvedQty,
          invoiceNumber: result.invoice?.number,
          status: "CONFIRMED",
        },
      });
      realtimeHub.publish({
        type: "APPROVAL_UPDATE",
        actorId: adminId,
        role: "SUPER_ADMIN",
        entityId: saleId,
        action: "APPROVE",
        targetUserIds,
        targetRoles: ["SUPER_ADMIN", "MANAGER"],
      });
      realtimeHub.publish({
        type: "INVENTORY_UPDATE",
        actorId: adminId,
        role: "SUPER_ADMIN",
        action: "SALE_APPROVED_DEDUCTION",
        targetUserIds,
        targetRoles: ["SUPER_ADMIN", "MANAGER"],
        data: { sellerId: result.updatedSale.sellerId },
      });

      return { ...result.updatedSale, invoice: result.invoice };
    },

    reject: async (adminId: string, saleId: string, input: RejectSaleInput) => {
      const sale = await database.sale.findUnique({
        where: { id: saleId },
        include: {
          customer: { select: { shopName: true } },
          lineItems: { include: { product: { select: { name: true } } } },
        },
      });

      if (!sale) {
        throw new HttpError(404, "Sale record not found");
      }
      if (sale.status !== "PENDING_APPROVAL") {
        throw new HttpError(409, `Sale has already been decided with status: ${sale.status}`);
      }

      const updatedSale = await database.sale.update({
        where: { id: saleId },
        data: {
          status: "REJECTED",
          decidedAt: new Date(),
          decidedById: adminId,
          rejectionReason: input.reason ?? "Price below minimum threshold rejected by Admin",
        },
        include: {
          lineItems: { include: { product: { select: { id: true, name: true, sku: true } } } },
        },
      });

      const totalQty = sale.lineItems.length > 0
        ? sale.lineItems.reduce((sum, li) => sum + li.quantity, 0)
        : sale.quantity;

      await database.notification.create({
        data: {
          recipientId: sale.sellerId,
          saleId: sale.id,
          kind: "LOW_PRICE_SALE_REJECTED",
          message: `Your sale of ${totalQty} items to ${sale.customer.shopName} was rejected by Admin. ${input.reason ? `Reason: ${input.reason}` : ""}`,
        },
      });

      // Broadcast real-time rejection
      const rejectTargets = [sale.sellerId, adminId];
      realtimeHub.publish({
        type: "SALE_STATUS_UPDATE",
        actorId: adminId,
        role: "SUPER_ADMIN",
        entityId: saleId,
        action: "REJECT",
        targetUserIds: rejectTargets,
        targetRoles: ["SUPER_ADMIN", "MANAGER"],
        data: {
          saleId,
          sellerId: sale.sellerId,
          shopName: sale.customer?.shopName,
          totalPaise: sale.totalPaise,
          quantity: totalQty,
          status: "REJECTED",
          reason: input.reason,
        },
      });
      realtimeHub.publish({
        type: "APPROVAL_UPDATE",
        actorId: adminId,
        role: "SUPER_ADMIN",
        entityId: saleId,
        action: "REJECT",
        targetUserIds: rejectTargets,
        targetRoles: ["SUPER_ADMIN", "MANAGER"],
      });

      return updatedSale;
    },
  };
}

export type AdminApprovalService = ReturnType<typeof createAdminApprovalService>;
