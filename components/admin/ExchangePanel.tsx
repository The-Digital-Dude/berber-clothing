"use client"

import { useState } from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { ArrowLeftRight, X } from "lucide-react"
import { toast } from "sonner"
import { cn } from "@/lib/utils"

const RETURN_LABEL: Record<string, string> = {
  PENDING_PICKUP: "Waiting for the worn item to come back",
  RECEIVED_RESTOCKED: "Worn item received and restocked",
  RECEIVED_DAMAGED: "Worn item received, not restocked",
}

type Props = {
  order: any // serialized order incl. items[].product.variants, exchanges[], parentOrder
  windowDays: number
}

export default function ExchangePanel({ order, windowDays }: Props) {
  const router = useRouter()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [itemId, setItemId] = useState<string>(order.items?.[0]?.id ?? "")
  const [variantId, setVariantId] = useState("")
  const [quantity, setQuantity] = useState(1)
  const [deliveryCharge, setDeliveryCharge] = useState("0")
  const [note, setNote] = useState("")

  const isExchange = order.orderType === "EXCHANGE"
  const exchanges: any[] = order.exchanges ?? []
  const activeBySource = new Set(
    exchanges.filter((e) => e.status !== "CANCELLED").map((e) => e.exchangeSourceItemId)
  )

  const item = order.items?.find((i: any) => i.id === itemId)
  const options: any[] = (item?.product?.variants ?? []).filter((v: any) => v.id !== item?.variantId)
  const picked = options.find((v: any) => v.id === variantId)
  const oldUnit = Number(item?.price ?? 0)
  const newUnit = picked ? Number(picked.price ?? item?.product?.price ?? 0) : oldUnit
  const diff = (newUnit - oldUnit) * quantity
  const delivery = Math.max(0, Number(deliveryCharge) || 0)
  const collect = Math.max(0, diff) + delivery

  async function call(url: string, method: string, body: any, ok: string) {
    setBusy(true)
    try {
      const res = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        toast.error(data.error || "Something went wrong")
        return null
      }
      toast.success(data.message || ok)
      router.refresh()
      return data
    } finally {
      setBusy(false)
    }
  }

  async function submit() {
    if (!itemId || !variantId) return toast.error("Pick the item and the new size")
    const data = await call(
      `/api/admin/orders/${order.id}/exchange`,
      "POST",
      { orderItemId: itemId, newVariantId: variantId, quantity, deliveryCharge: delivery, note },
      "Exchange created"
    )
    if (data) {
      setOpen(false)
      if (data.exchange?.id) router.push(`/admin/orders/${data.exchange.id}`)
    }
  }

  // ---------- Exchange order: banner ----------
  if (isExchange) {
    const status = order.exchangeReturnStatus as string | null
    return (
      <div className="rounded-2xl border border-violet-200 bg-violet-50/70 p-4 sm:p-5 flex flex-col gap-3">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-violet-600 text-white text-xs font-bold px-2.5 py-1">
            <ArrowLeftRight className="w-3.5 h-3.5" /> EXCHANGE
          </span>
          {order.parentOrder && (
            <span className="text-sm text-violet-900">
              replaces an item of{" "}
              <Link href={`/admin/orders/${order.parentOrder.id}`} className="font-mono font-bold underline">
                {order.parentOrder.orderNumber}
              </Link>
            </span>
          )}
        </div>
        <p className="text-xs text-violet-900/80">
          {status ? RETURN_LABEL[status] : "No returned item expected"}. Cash to collect on delivery: Tk {Math.round(Number(order.total))}.
        </p>
        <div className="flex gap-2 flex-wrap">
          {status === "PENDING_PICKUP" && (
            <>
              <button
                disabled={busy}
                onClick={() => call(`/api/admin/orders/${order.id}/exchange`, "PATCH", { action: "received", resellable: true }, "Restocked")}
                className="px-3 py-1.5 rounded-xl bg-emerald-600 text-white text-xs font-bold hover:bg-emerald-700 disabled:opacity-50"
              >
                Worn item received, restock
              </button>
              <button
                disabled={busy}
                onClick={() => call(`/api/admin/orders/${order.id}/exchange`, "PATCH", { action: "received", resellable: false }, "Marked received, not restocked")}
                className="px-3 py-1.5 rounded-xl border border-zinc-300 bg-white text-xs font-bold text-zinc-700 hover:bg-zinc-50 disabled:opacity-50"
              >
                Received, do not restock
              </button>
            </>
          )}
          {["PENDING", "CONFIRMED", "PACKED"].includes(order.status) && (
            <button
              disabled={busy}
              onClick={() => confirm("Cancel this exchange and release the held stock?") && call(`/api/admin/orders/${order.id}/exchange`, "PATCH", { action: "cancel" }, "Exchange cancelled")}
              className="px-3 py-1.5 rounded-xl border border-rose-200 bg-white text-xs font-bold text-rose-700 hover:bg-rose-50 disabled:opacity-50"
            >
              Cancel exchange
            </button>
          )}
        </div>
      </div>
    )
  }

  // ---------- Regular order ----------
  if (order.status !== "DELIVERED" && exchanges.length === 0) return null

  return (
    <>
      <div className="rounded-2xl border border-zinc-200/80 bg-white p-4 sm:p-5 flex flex-col gap-3">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-2 text-sm font-bold text-zinc-900">
            <ArrowLeftRight className="w-4 h-4 text-violet-600" /> Exchanges
          </div>
          {order.status === "DELIVERED" && (
            <button
              onClick={() => setOpen(true)}
              className="px-3.5 py-1.5 rounded-xl bg-violet-600 text-white text-xs font-bold hover:bg-violet-700"
            >
              Start exchange
            </button>
          )}
        </div>
        {exchanges.length === 0 ? (
          <p className="text-xs text-zinc-500">No exchanges yet. Window: {windowDays} days after delivery.</p>
        ) : (
          <ul className="divide-y divide-zinc-100">
            {exchanges.map((e) => (
              <li key={e.id} className="py-2 flex items-center justify-between gap-3 text-sm">
                <Link href={`/admin/orders/${e.id}`} className="font-mono font-bold text-violet-700 underline">
                  {e.orderNumber}
                </Link>
                <span className="text-xs text-zinc-500">
                  {e.status}
                  {e.exchangeReturnStatus ? ` · ${RETURN_LABEL[e.exchangeReturnStatus]}` : ""}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {open && (
        <div className="fixed inset-0 z-[100] bg-black/40 flex items-center justify-center p-4" onClick={() => !busy && setOpen(false)}>
          <div className="bg-white rounded-2xl w-full max-w-md p-5 space-y-4 max-h-[90vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <h2 className="font-black text-lg text-zinc-900">Start exchange</h2>
              <button onClick={() => setOpen(false)} className="p-1 rounded-lg hover:bg-zinc-100"><X className="w-4 h-4" /></button>
            </div>

            <label className="block text-xs font-semibold text-zinc-600">
              Item coming back
              <select
                value={itemId}
                onChange={(e) => { setItemId(e.target.value); setVariantId(""); setQuantity(1) }}
                className="mt-1 w-full rounded-xl border border-zinc-200 px-3 py-2 text-sm"
              >
                {order.items.map((i: any) => (
                  <option key={i.id} value={i.id} disabled={activeBySource.has(i.id)}>
                    {i.productName} · size {i.size}{i.color ? ` · ${i.color}` : ""}{activeBySource.has(i.id) ? " (already exchanging)" : ""}
                  </option>
                ))}
              </select>
            </label>

            <label className="block text-xs font-semibold text-zinc-600">
              New size / color
              <select
                value={variantId}
                onChange={(e) => setVariantId(e.target.value)}
                className="mt-1 w-full rounded-xl border border-zinc-200 px-3 py-2 text-sm"
              >
                <option value="">Select…</option>
                {options.map((v: any) => (
                  <option key={v.id} value={v.id} disabled={v.stock < 1}>
                    Size {v.size}{v.color ? ` · ${v.color}` : ""} — {v.stock > 0 ? `${v.stock} in stock` : "out of stock"}
                  </option>
                ))}
              </select>
            </label>

            {item?.quantity > 1 && (
              <label className="block text-xs font-semibold text-zinc-600">
                Quantity
                <input type="number" min={1} max={item.quantity} value={quantity}
                  onChange={(e) => setQuantity(Math.max(1, Math.min(item.quantity, Number(e.target.value) || 1)))}
                  className="mt-1 w-full rounded-xl border border-zinc-200 px-3 py-2 text-sm" />
              </label>
            )}

            <label className="block text-xs font-semibold text-zinc-600">
              Delivery charge for the exchange parcel (Tk) — you decide each time
              <input type="number" min={0} value={deliveryCharge} onChange={(e) => setDeliveryCharge(e.target.value)}
                className="mt-1 w-full rounded-xl border border-zinc-200 px-3 py-2 text-sm" />
            </label>

            <label className="block text-xs font-semibold text-zinc-600">
              Note for the rider (optional)
              <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={150}
                className="mt-1 w-full rounded-xl border border-zinc-200 px-3 py-2 text-sm" />
            </label>

            {picked && (
              <div className="rounded-xl bg-zinc-50 border border-zinc-200 p-3 text-xs space-y-1">
                <div className="flex justify-between"><span>Price difference</span><b>{diff > 0 ? `+Tk ${Math.round(diff)}` : diff < 0 ? `-Tk ${Math.round(-diff)}` : "none"}</b></div>
                <div className="flex justify-between"><span>Delivery charge</span><b>Tk {Math.round(delivery)}</b></div>
                <div className="flex justify-between border-t border-zinc-200 pt-1"><span>Rider collects (COD)</span><b>Tk {Math.round(collect)}</b></div>
                {diff < 0 && <p className="text-amber-700 pt-1">New item is cheaper: refund Tk {Math.round(-diff)} to the customer manually.</p>}
              </div>
            )}

            <p className="text-[11px] text-zinc-500">
              The new size is held in stock immediately. The worn item goes back to stock only when you mark it received. Then dispatch the exchange order to Steadfast as usual: it is booked as a Steadfast exchange parcel, so the rider delivers the new size and brings back the worn one.
            </p>

            <button
              disabled={busy || !variantId}
              onClick={submit}
              className={cn("w-full rounded-xl bg-violet-600 text-white font-bold py-2.5 text-sm hover:bg-violet-700", (busy || !variantId) && "opacity-50")}
            >
              {busy ? "Creating…" : "Create exchange order"}
            </button>
          </div>
        </div>
      )}
    </>
  )
}
