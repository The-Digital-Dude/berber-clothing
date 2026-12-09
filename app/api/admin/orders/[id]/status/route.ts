import { NextResponse } from "next/server"
import prisma from "@/lib/prisma"
import { requireAdmin } from "@/lib/adminAuth"
import { sendOrderStatusUpdate, sendShippingDispatched, sendOrderDelivered } from "@/lib/email"
import { buildWhatsAppMessage, buildWaLink, sendWhatsAppMessage } from "@/lib/whatsapp"
import { processReferral } from "@/lib/referral"
import { clawbackPointsForOrder } from "@/lib/loyalty"
import { createAdminNotification } from "@/lib/adminNotifications"
import { sendDeliveredPurchases } from "@/lib/metaPurchase"

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { error } = await requireAdmin()
  if (error) return error
  try {
    const { id } = await params
    const body = await req.json()
    const { status, paymentStatus } = body

    const updateData: any = {}
    if (status) updateData.status = status
    if (paymentStatus) {
      updateData.paymentStatus = paymentStatus
      // Order.paymentStatus is the source of truth. Many orders (COD, manual, courier
      // imports) never get a separate Payment row, and a nested update on a missing
      // row makes Prisma throw, which turned every status+payment change into a 500.
      const paymentRow = await prisma.payment.findUnique({ where: { orderId: id }, select: { id: true } })
      if (paymentRow) {
        updateData.payment = { update: { status: paymentStatus } }
      }
    }

    // Exchange orders hold the replacement size's stock from creation, so
    // cancelling one by any path must release it (regular orders never did).
    const before = status === "CANCELLED"
      ? await prisma.order.findUnique({
          where: { id },
          select: { status: true, orderType: true, items: { select: { variantId: true, quantity: true } } },
        })
      : null

    const order = await prisma.order.update({
      where: { id },
      data: updateData,
      include: {
        user: { select: { email: true, name: true, referredByCode: true } },
        items: { take: 1, include: { product: { select: { name: true } } } },
        reseller: true,
      },
    })

    if (before?.orderType === "EXCHANGE" && before.status !== "CANCELLED") {
      for (const it of before.items) {
        await prisma.productVariant.update({ where: { id: it.variantId }, data: { stock: { increment: it.quantity } } })
      }
    }

    // Gateway payments trigger the referral reward from their own
    // success/callback route (payment is the real "this order is genuine"
    // signal there); COD/manual orders never touch a gateway, so admin
    // confirmation is the equivalent signal here. processReferral is
    // idempotent (checks for an existing ReferralLog per order), so this
    // can't double-pay even if a gateway order is later re-confirmed here.
    if (status === "CONFIRMED" && order.userId && order.user?.referredByCode) {
      processReferral(order.userId, order.user.referredByCode, order.id).catch(() => {})
    }

    // Claw back any loyalty points earned on this order once it's cancelled
    // or returned, so a customer can't order, earn points, cancel, and keep them.
    if ((status === "CANCELLED" || status === "RETURNED") && order.userId) {
      clawbackPointsForOrder(order.id).catch(() => {})
    }

    if (status === "CANCELLED" || status === "RETURNED") {
      const customerName = order.user?.name || order.shippingName || "Customer"
      createAdminNotification({
        type: status === "CANCELLED" ? "order_cancelled" : "order_returned",
        title: `Order #${order.orderNumber} ${status === "CANCELLED" ? "cancelled" : "returned"}`,
        message: `${customerName}'s order was marked ${status.toLowerCase()}`,
        link: `/admin/orders/${order.id}`,
        entityId: order.id,
      })
    }

    // Reseller profit crediting on successful delivery
    if (status === "DELIVERED" && order.isResellerOrder && order.resellerId && !order.resellerProfitPaid) {
      const profit = Number(order.resellerProfit || 0)
      if (profit > 0) {
        await prisma.$transaction([
          prisma.affiliate.update({
            where: { id: order.resellerId },
            data: {
              walletBalance: { increment: profit },
              totalEarned: { increment: profit },
            },
          }),
          prisma.order.update({
            where: { id: order.id },
            data: { resellerProfitPaid: true },
          }),
        ]).catch(() => {})
      }
    }

    // WhatsApp notification — Cloud API if configured, otherwise return wa.me link for manual send
    let waLink: string | null = null
    if (status && order.shippingPhone) {
      const waMsg = buildWhatsAppMessage({
        customerName: order.user?.name || order.shippingName,
        orderNumber: order.orderNumber,
        status,
        trackingNumber: body.trackingNumber,
        note: body.note,
      })
      const sent = await sendWhatsAppMessage(order.shippingPhone, waMsg).catch(() => false)
      if (!sent) waLink = buildWaLink(order.shippingPhone, waMsg)
    }

    if (status) {
      await prisma.orderStatusLog.create({
        data: { orderId: id, status, note: body.statusNote || `Status updated to ${status} via Admin Panel` },
      })

      // Email notification (fire-and-forget)
      const toEmail = order.user?.email || order.guestEmail
      const customerName = order.user?.name || order.shippingName
      if (status === "DELIVERED") await sendDeliveredPurchases(5).catch(() => {})
      if (toEmail) {
        if (status === "SHIPPED") {
          sendShippingDispatched({
            to: toEmail,
            customerName: customerName || "Customer",
            orderNumber: order.orderNumber,
            courierName: body.courierName || "Our courier",
            trackingNumber: body.trackingNumber || "",
            trackingUrl: body.trackingUrl,
          }).catch(() => {})
        } else if (status === "DELIVERED") {
          sendOrderDelivered({
            to: toEmail,
            customerName: customerName || "Customer",
            orderNumber: order.orderNumber,
            productName: order.items[0]?.product?.name || "your order",
          }).catch(() => {})
        } else if (["CONFIRMED", "PROCESSING", "PACKED", "CANCELLED", "RETURNED"].includes(status)) {
          sendOrderStatusUpdate({
            to: toEmail,
            customerName: customerName || "Customer",
            orderNumber: order.orderNumber,
            status,
            note: body.note,
          }).catch(() => {})
        }
      }
    }

    return NextResponse.json({ ...order, waLink })
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 })
  }
}
