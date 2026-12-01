import { NextResponse } from "next/server"
import prisma from "@/lib/prisma"
import { requireAdmin } from "@/lib/adminAuth"
import { logAudit } from "@/lib/auditLog"
import { revalidatePath } from "next/cache"

const DEFAULT_WINDOW_DAYS = 7
const COURIER_NOTE_MAX = 470 // Steadfast truncates note at 480

async function getWindowDays(): Promise<number> {
  const row = await prisma.setting.findUnique({ where: { key: "exchange_window_days" } }).catch(() => null)
  const n = Number(row?.value)
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_WINDOW_DAYS
}

type ReturnLine = { orderItemId: string; newVariantId: string; quantity?: number }
type ExtraLine = { variantId: string; quantity?: number }

const qtyOf = (n: unknown) => Math.max(1, Math.floor(Number(n) || 1))

// POST /api/admin/orders/[id]/exchange
// [id] is the ORIGINAL (delivered) order. Body:
//   { returns: [{ orderItemId, newVariantId, quantity? }],   worn items coming back, each with its replacement (any product)
//     extras?: [{ variantId, quantity? }],                    extra paid items added to the same parcel
//     deliveryCharge?, note?, ignoreWindow? }
// Creates one linked EXCHANGE order for the replacement parcel and holds all its stock.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { error, session } = await requireAdmin()
  if (error) return error
  const { id } = await params

  try {
    const body = await req.json()
    const returns: ReturnLine[] = Array.isArray(body.returns) ? body.returns : []
    const extras: ExtraLine[] = Array.isArray(body.extras) ? body.extras : []
    const deliveryCharge = Math.max(0, Number(body.deliveryCharge) || 0)
    const adminNote = typeof body.note === "string" ? body.note.trim() : ""
    if (returns.length === 0) {
      return NextResponse.json({ error: "Pick at least one item that is coming back" }, { status: 400 })
    }
    if (returns.some((r) => !r.orderItemId || !r.newVariantId)) {
      return NextResponse.json({ error: "Every returned item needs a replacement" }, { status: 400 })
    }
    if (new Set(returns.map((r) => r.orderItemId)).size !== returns.length) {
      return NextResponse.json({ error: "An item was listed twice" }, { status: 400 })
    }

    const parent = await prisma.order.findUnique({
      where: { id },
      include: {
        items: true,
        statusLogs: { where: { status: "DELIVERED" }, orderBy: { createdAt: "desc" }, take: 1 },
      },
    })
    if (!parent) return NextResponse.json({ error: "Order not found" }, { status: 404 })
    if (parent.orderType === "EXCHANGE") {
      return NextResponse.json({ error: "An exchange order cannot itself be exchanged. Use the original order." }, { status: 400 })
    }
    const partial = parent.status === "PARTIALLY_DELIVERED"
    if (parent.status !== "DELIVERED" && !(partial && parent.partialItemsConfirmed)) {
      return NextResponse.json({ error: partial ? "Settle the partial delivery first (confirm which items were delivered)" : "Only delivered orders can be exchanged" }, { status: 400 })
    }

    // Time window, counted from the DELIVERED log (falls back to last update).
    const windowDays = await getWindowDays()
    const deliveredAt = parent.statusLogs[0]?.createdAt ?? parent.updatedAt
    const daysSince = (Date.now() - new Date(deliveredAt).getTime()) / 86_400_000
    if (!body.ignoreWindow && daysSince > windowDays) {
      return NextResponse.json(
        { error: `Exchange window closed: delivered ${Math.floor(daysSince)} days ago (limit ${windowDays} days).`, windowClosed: true },
        { status: 400 }
      )
    }

    // Worn items must be on this order and not already in another open exchange.
    const itemById = new Map(parent.items.map((i) => [i.id, i]))
    for (const r of returns) {
      const it = itemById.get(r.orderItemId)
      if (!it) return NextResponse.json({ error: "Item not found on this order" }, { status: 404 })
      // For a partially delivered order only the units the customer actually received can come back.
      const received = it.deliveredQuantity ?? it.quantity
      if (qtyOf(r.quantity) > received) {
        return NextResponse.json({ error: `${it.productName}: only ${received} delivered` }, { status: 400 })
      }
    }
    const open = await prisma.orderItem.findFirst({
      where: {
        exchangeReplacesItemId: { in: returns.map((r) => r.orderItemId) },
        order: { parentOrderId: parent.id, status: { not: "CANCELLED" } },
      },
      select: { productName: true, size: true, order: { select: { orderNumber: true } } },
    })
    if (open) {
      return NextResponse.json({ error: `${open.productName} (size ${open.size}) is already in exchange ${open.order.orderNumber}` }, { status: 400 })
    }

    // Load every variant being sent out (replacements + extras).
    const variantIds = [...new Set([...returns.map((r) => r.newVariantId), ...extras.map((x) => x.variantId)])]
    const variants = await prisma.productVariant.findMany({
      where: { id: { in: variantIds } },
      include: { product: { select: { id: true, name: true, price: true, isActive: true } } },
    })
    const vById = new Map(variants.map((v) => [v.id, v]))
    for (const vid of variantIds) {
      const v = vById.get(vid)
      if (!v) return NextResponse.json({ error: "A selected product/size no longer exists" }, { status: 404 })
      if (!v.product.isActive) return NextResponse.json({ error: `${v.product.name} is not active` }, { status: 400 })
    }
    for (const r of returns) {
      if (r.newVariantId === itemById.get(r.orderItemId)!.variantId) {
        return NextResponse.json({ error: "A replacement must be a different size, color or product" }, { status: 400 })
      }
    }

    const unitOf = (v: (typeof variants)[number]) => Number(v.price ?? v.product.price)
    const outLines = [
      ...returns.map((r) => ({ variant: vById.get(r.newVariantId)!, quantity: qtyOf(r.quantity), replaces: r.orderItemId })),
      ...extras.map((x) => ({ variant: vById.get(x.variantId)!, quantity: qtyOf(x.quantity), replaces: null as string | null })),
    ]

    // Credit for what comes back vs. price of what goes out.
    const credit = returns.reduce((s, r) => s + Number(itemById.get(r.orderItemId)!.price) * qtyOf(r.quantity), 0)
    const outgoing = outLines.reduce((s, l) => s + unitOf(l.variant) * l.quantity, 0)
    const diff = outgoing - credit
    const customerOwes = Math.max(0, diff)
    const customerRefund = Math.max(0, -diff)
    const total = customerOwes + deliveryCharge

    const exchange = await prisma.$transaction(async (tx) => {
      // Hold all outgoing stock now (summed per variant so repeats can't oversell).
      const need = new Map<string, number>()
      for (const l of outLines) need.set(l.variant.id, (need.get(l.variant.id) ?? 0) + l.quantity)
      for (const [vid, qty] of need) {
        const held = await tx.productVariant.updateMany({
          where: { id: vid, stock: { gte: qty } },
          data: { stock: { decrement: qty } },
        })
        if (held.count === 0) {
          const v = vById.get(vid)!
          throw new Error(`${v.product.name} size ${v.size} is out of stock`)
        }
      }

      let orderNumber = `EXC-${parent.orderNumber}`
      for (let n = 2; await tx.order.findUnique({ where: { orderNumber }, select: { id: true } }); n++) {
        orderNumber = `EXC-${parent.orderNumber}-${n}`
      }

      const label = (v: (typeof variants)[number]) => `${v.product.name} size ${v.size}${v.color ? ` ${v.color}` : ""}`
      const courierNote = [
        `EXCHANGE of ${parent.orderNumber}.`,
        `DELIVER: ${outLines.map((l) => `${l.quantity}x ${label(l.variant)}`).join("; ")}.`,
        `COLLECT worn: ${returns.map((r) => { const it = itemById.get(r.orderItemId)!; return `${qtyOf(r.quantity)}x ${it.productName} size ${it.size}` }).join("; ")}.`,
        total > 0 ? `Collect cash Tk ${Math.round(total)}.` : "No cash to collect.",
        adminNote,
      ].filter(Boolean).join(" ").slice(0, COURIER_NOTE_MAX)

      return tx.order.create({
        data: {
          orderNumber,
          orderType: "EXCHANGE",
          parentOrderId: parent.id,
          exchangeReturnStatus: "PENDING_PICKUP",
          exchangeRefundAmount: customerRefund > 0 ? customerRefund : null,
          userId: parent.userId,
          addressId: parent.addressId,
          isGuest: parent.isGuest,
          guestEmail: parent.guestEmail,
          status: "CONFIRMED",
          paymentMethod: "COD",
          paymentStatus: total > 0 ? "UNPAID" : "PAID",
          subtotal: customerOwes,
          shippingCharge: deliveryCharge,
          total,
          note: courierNote,
          shippingName: parent.shippingName,
          shippingPhone: parent.shippingPhone,
          shippingAddress: parent.shippingAddress,
          shippingArea: parent.shippingArea,
          shippingDistrict: parent.shippingDistrict,
          shippingDivision: parent.shippingDivision,
          items: {
            create: outLines.map((l) => ({
              productId: l.variant.productId,
              variantId: l.variant.id,
              quantity: l.quantity,
              price: unitOf(l.variant),
              productName: l.variant.product.name,
              size: l.variant.size,
              color: l.variant.color,
              exchangeReplacesItemId: l.replaces,
              exchangeReturnStatus: l.replaces ? "PENDING_PICKUP" : null,
            })),
          },
          statusLogs: {
            create: {
              status: "CONFIRMED",
              note: `Exchange for ${parent.orderNumber}: ${returns.length} item(s) back, ${outLines.length} going out`,
            },
          },
        },
      })
    })

    await prisma.orderStatusLog.create({
      data: { orderId: parent.id, status: parent.status, note: `Exchange started (${exchange.orderNumber})` },
    })

    await logAudit({
      actorId: session.user.id,
      actorEmail: session.user.email,
      actorRole: session.user.role,
      action: "order.exchange_created",
      entityType: "Order",
      entityId: parent.id,
      after: { exchangeOrder: exchange.orderNumber, returned: returns.length, extras: extras.length, deliveryCharge, customerOwes, customerRefund },
    })

    revalidatePath("/shop", "layout")
    return NextResponse.json({
      exchange,
      customerOwes,
      customerRefund,
      message:
        customerRefund > 0
          ? `Exchange created. The new items cost less: Tk ${Math.round(customerRefund)} is now tracked as a refund owed to the customer.`
          : "Exchange created.",
    })
  } catch (e: any) {
    return NextResponse.json({ error: e.message || "Failed to create exchange" }, { status: 400 })
  }
}

// PATCH /api/admin/orders/[id]/exchange
// [id] is the EXCHANGE order. Body:
//   { action: "received", itemId, resellable }   one worn item came back (itemId = the replacement line on this order)
//   { action: "cancel" }
//   { action: "refund_paid", method }   the price-difference refund was paid to the customer
export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { error, session } = await requireAdmin()
  if (error) return error
  const { id } = await params

  try {
    const { action, itemId, resellable, method } = await req.json()
    const exchange = await prisma.order.findUnique({ where: { id }, include: { items: true } })
    if (!exchange || exchange.orderType !== "EXCHANGE") {
      return NextResponse.json({ error: "Exchange order not found" }, { status: 404 })
    }

    if (action === "received") {
      const line = exchange.items.find((i) => i.id === itemId)
      if (!line || !line.exchangeReplacesItemId) {
        return NextResponse.json({ error: "Returned item not found on this exchange" }, { status: 404 })
      }
      if (line.exchangeReturnStatus !== "PENDING_PICKUP") {
        return NextResponse.json({ error: "This returned item was already processed" }, { status: 400 })
      }
      const source = await prisma.orderItem.findUnique({ where: { id: line.exchangeReplacesItemId } })
      const status = resellable ? "RECEIVED_RESTOCKED" : "RECEIVED_DAMAGED"
      // The worn quantity equals what the customer swapped, capped at what they bought.
      const qty = Math.min(line.quantity, source?.quantity ?? line.quantity)

      await prisma.$transaction(async (tx) => {
        if (resellable && source) {
          await tx.productVariant.update({ where: { id: source.variantId }, data: { stock: { increment: qty } } })
        }
        await tx.orderItem.update({ where: { id: line.id }, data: { exchangeReturnStatus: status } })
        const stillPending = exchange.items.some(
          (i) => i.id !== line.id && i.exchangeReplacesItemId && i.exchangeReturnStatus === "PENDING_PICKUP"
        )
        await tx.order.update({ where: { id }, data: { exchangeReturnStatus: stillPending ? "PENDING_PICKUP" : "RECEIVED" } })
        await tx.orderStatusLog.create({
          data: {
            orderId: id,
            status: exchange.status,
            note: resellable
              ? `Returned ${source?.productName ?? "item"} (size ${source?.size ?? "?"}) received and restocked`
              : `Returned ${source?.productName ?? "item"} (size ${source?.size ?? "?"}) received, NOT restocked (worn/damaged)`,
          },
        })
      })

      await logAudit({
        actorId: session.user.id, actorEmail: session.user.email, actorRole: session.user.role,
        action: "order.exchange_return_received", entityType: "Order", entityId: id, after: { itemId, status },
      })
      revalidatePath("/shop", "layout")
      return NextResponse.json({ ok: true, exchangeReturnStatus: status })
    }

    if (action === "refund_paid") {
      if (!exchange.exchangeRefundAmount || Number(exchange.exchangeRefundAmount) <= 0) {
        return NextResponse.json({ error: "No refund is owed on this exchange" }, { status: 400 })
      }
      if (exchange.exchangeRefundPaidAt) {
        return NextResponse.json({ error: "Refund already marked as paid" }, { status: 400 })
      }
      const m = ["BKASH", "NAGAD", "BANK", "CASH", "OTHER"].includes(method) ? method : "OTHER"
      await prisma.$transaction([
        prisma.order.update({ where: { id }, data: { exchangeRefundPaidAt: new Date(), exchangeRefundMethod: m } }),
        prisma.orderStatusLog.create({
          data: { orderId: id, status: exchange.status, note: `Refund of Tk ${Math.round(Number(exchange.exchangeRefundAmount))} paid to customer via ${m}` },
        }),
      ])
      await logAudit({
        actorId: session.user.id, actorEmail: session.user.email, actorRole: session.user.role,
        action: "order.exchange_refund_paid", entityType: "Order", entityId: id,
        after: { amount: Number(exchange.exchangeRefundAmount), method: m },
      })
      return NextResponse.json({ ok: true })
    }

    if (action === "cancel") {
      if (exchange.status === "CANCELLED") {
        return NextResponse.json({ error: "Already cancelled" }, { status: 400 })
      }
      if (["SHIPPED", "DELIVERED"].includes(exchange.status)) {
        return NextResponse.json({ error: "Already with the courier. Cancel the parcel in Steadfast first." }, { status: 400 })
      }
      await prisma.$transaction(async (tx) => {
        for (const it of exchange.items) {
          await tx.productVariant.update({ where: { id: it.variantId }, data: { stock: { increment: it.quantity } } })
        }
        await tx.order.update({ where: { id }, data: { status: "CANCELLED", exchangeReturnStatus: null, ...(exchange.exchangeRefundPaidAt ? {} : { exchangeRefundAmount: null }) } })
        await tx.orderStatusLog.create({ data: { orderId: id, status: "CANCELLED", note: "Exchange cancelled, held stock released" } })
      })
      await logAudit({
        actorId: session.user.id, actorEmail: session.user.email, actorRole: session.user.role,
        action: "order.exchange_cancelled", entityType: "Order", entityId: id,
      })
      revalidatePath("/shop", "layout")
      return NextResponse.json({ ok: true })
    }

    return NextResponse.json({ error: "Unknown action" }, { status: 400 })
  } catch (e: any) {
    return NextResponse.json({ error: e.message || "Failed" }, { status: 400 })
  }
}
