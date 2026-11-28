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

// POST /api/admin/orders/[id]/exchange
// [id] is the ORIGINAL (delivered) order. Body:
//   { orderItemId, newVariantId, quantity?, deliveryCharge?, note?, ignoreWindow? }
// Creates a linked EXCHANGE order for the replacement parcel and holds its stock.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { error, session } = await requireAdmin()
  if (error) return error
  const { id } = await params

  try {
    const body = await req.json()
    const { orderItemId, newVariantId } = body
    const deliveryCharge = Math.max(0, Number(body.deliveryCharge) || 0)
    const adminNote = typeof body.note === "string" ? body.note.trim() : ""
    if (!orderItemId || !newVariantId) {
      return NextResponse.json({ error: "Item and new size are required" }, { status: 400 })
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
    if (parent.status !== "DELIVERED") {
      return NextResponse.json({ error: "Only delivered orders can be exchanged" }, { status: 400 })
    }

    const item = parent.items.find((i) => i.id === orderItemId)
    if (!item) return NextResponse.json({ error: "Item not found on this order" }, { status: 404 })

    const quantity = Math.max(1, Math.min(item.quantity, Math.floor(Number(body.quantity) || 1)))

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

    const newVariant = await prisma.productVariant.findUnique({
      where: { id: newVariantId },
      include: { product: { select: { id: true, name: true, price: true } } },
    })
    if (!newVariant) return NextResponse.json({ error: "New size not found" }, { status: 404 })
    if (newVariant.productId !== item.productId) {
      return NextResponse.json({ error: "Exchanges are size/color swaps of the same product only" }, { status: 400 })
    }
    if (newVariant.id === item.variantId) {
      return NextResponse.json({ error: "Pick a different size or color" }, { status: 400 })
    }

    const open = await prisma.order.findFirst({
      where: { parentOrderId: parent.id, exchangeSourceItemId: item.id, status: { not: "CANCELLED" } },
      select: { orderNumber: true },
    })
    if (open) {
      return NextResponse.json({ error: `This item already has an exchange: ${open.orderNumber}` }, { status: 400 })
    }

    // Price difference per unit: positive = customer pays more, negative = customer is owed.
    const oldUnit = Number(item.price)
    const newUnit = Number(newVariant.price ?? newVariant.product.price)
    const unitDiff = newUnit - oldUnit
    const customerOwes = Math.max(0, unitDiff) * quantity
    const customerRefund = Math.max(0, -unitDiff) * quantity
    const total = customerOwes + deliveryCharge

    const exchange = await prisma.$transaction(async (tx) => {
      // Hold the replacement now so it can't be sold to someone else.
      const held = await tx.productVariant.updateMany({
        where: { id: newVariant.id, stock: { gte: quantity } },
        data: { stock: { decrement: quantity } },
      })
      if (held.count === 0) throw new Error(`Size ${newVariant.size} is out of stock`)

      let orderNumber = `EXC-${parent.orderNumber}`
      for (let n = 2; await tx.order.findUnique({ where: { orderNumber }, select: { id: true } }); n++) {
        orderNumber = `EXC-${parent.orderNumber}-${n}`
      }

      const courierNote = [
        `EXCHANGE of ${parent.orderNumber}: deliver ${item.productName} size ${newVariant.size}${newVariant.color ? ` (${newVariant.color})` : ""}`,
        `and COLLECT the worn ${item.productName} size ${item.size} from the customer to return to Berber.`,
        total > 0 ? `Collect cash Tk ${Math.round(total)}.` : "No cash to collect.",
        adminNote,
      ].filter(Boolean).join(" ").slice(0, COURIER_NOTE_MAX)

      return tx.order.create({
        data: {
          orderNumber,
          orderType: "EXCHANGE",
          parentOrderId: parent.id,
          exchangeSourceItemId: item.id,
          exchangeReturnStatus: "PENDING_PICKUP",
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
            create: {
              productId: item.productId,
              variantId: newVariant.id,
              quantity,
              price: newUnit,
              productName: item.productName,
              size: newVariant.size,
              color: newVariant.color,
            },
          },
          statusLogs: {
            create: {
              status: "CONFIRMED",
              note: `Exchange for ${parent.orderNumber}: size ${item.size} to ${newVariant.size}`,
            },
          },
        },
      })
    })

    await prisma.orderStatusLog.create({
      data: {
        orderId: parent.id,
        status: parent.status,
        note: `Exchange started (${exchange.orderNumber}): size ${item.size} to ${newVariant.size}`,
      },
    })

    await logAudit({
      actorId: session.user.id,
      actorEmail: session.user.email,
      actorRole: session.user.role,
      action: "order.exchange_created",
      entityType: "Order",
      entityId: parent.id,
      after: { exchangeOrder: exchange.orderNumber, from: item.size, to: newVariant.size, deliveryCharge, customerOwes, customerRefund },
    })

    revalidatePath("/shop", "layout")
    return NextResponse.json({
      exchange,
      customerOwes,
      customerRefund,
      message:
        customerRefund > 0
          ? `Exchange created. The new item costs less: refund Tk ${Math.round(customerRefund)} to the customer manually.`
          : "Exchange created.",
    })
  } catch (e: any) {
    return NextResponse.json({ error: e.message || "Failed to create exchange" }, { status: 400 })
  }
}

// PATCH /api/admin/orders/[id]/exchange
// [id] is the EXCHANGE order. Body: { action: "received", resellable: boolean } | { action: "cancel" }
export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { error, session } = await requireAdmin()
  if (error) return error
  const { id } = await params

  try {
    const { action, resellable } = await req.json()
    const exchange = await prisma.order.findUnique({
      where: { id },
      include: { items: true },
    })
    if (!exchange || exchange.orderType !== "EXCHANGE") {
      return NextResponse.json({ error: "Exchange order not found" }, { status: 404 })
    }
    const replacement = exchange.items[0]

    if (action === "received") {
      if (exchange.exchangeReturnStatus !== "PENDING_PICKUP") {
        return NextResponse.json({ error: "Returned item was already processed" }, { status: 400 })
      }
      const source = exchange.exchangeSourceItemId
        ? await prisma.orderItem.findUnique({ where: { id: exchange.exchangeSourceItemId } })
        : null
      const qty = replacement?.quantity ?? 1
      const status = resellable ? "RECEIVED_RESTOCKED" : "RECEIVED_DAMAGED"

      await prisma.$transaction(async (tx) => {
        if (resellable && source) {
          await tx.productVariant.update({ where: { id: source.variantId }, data: { stock: { increment: qty } } })
        }
        await tx.order.update({ where: { id }, data: { exchangeReturnStatus: status } })
        await tx.orderStatusLog.create({
          data: {
            orderId: id,
            status: exchange.status,
            note: resellable
              ? `Returned item (size ${source?.size ?? "?"}) received and restocked`
              : `Returned item (size ${source?.size ?? "?"}) received, NOT restocked (worn/damaged)`,
          },
        })
      })

      await logAudit({
        actorId: session.user.id, actorEmail: session.user.email, actorRole: session.user.role,
        action: "order.exchange_return_received", entityType: "Order", entityId: id, after: { status },
      })
      revalidatePath("/shop", "layout")
      return NextResponse.json({ ok: true, exchangeReturnStatus: status })
    }

    if (action === "cancel") {
      if (exchange.status === "CANCELLED") {
        return NextResponse.json({ error: "Already cancelled" }, { status: 400 })
      }
      if (["SHIPPED", "DELIVERED"].includes(exchange.status)) {
        return NextResponse.json({ error: "Already with the courier. Cancel the parcel in Steadfast first." }, { status: 400 })
      }
      await prisma.$transaction(async (tx) => {
        if (replacement) {
          await tx.productVariant.update({ where: { id: replacement.variantId }, data: { stock: { increment: replacement.quantity } } })
        }
        await tx.order.update({ where: { id }, data: { status: "CANCELLED", exchangeReturnStatus: null } })
        await tx.orderStatusLog.create({ data: { orderId: id, status: "CANCELLED", note: "Exchange cancelled, replacement stock released" } })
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
