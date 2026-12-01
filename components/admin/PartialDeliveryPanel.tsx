"use client"

import { useState } from "react"
import { useRouter } from "next/navigation"
import { PackageX } from "lucide-react"
import { toast } from "sonner"
import { cn } from "@/lib/utils"

type Match =
  | { kind: "unique"; quantities: Record<string, number> }
  | { kind: "ambiguous"; count: number }
  | { kind: "none" }

export default function PartialDeliveryPanel({ order }: { order: any }) {
  const router = useRouter()
  const items: any[] = order.items ?? []
  const settled = !!order.partialItemsConfirmed
  const [busy, setBusy] = useState(false)
  const [amount, setAmount] = useState(order.partialCollectedAmount != null ? String(Math.round(Number(order.partialCollectedAmount))) : "")
  const [qty, setQty] = useState<Record<string, number>>(() => Object.fromEntries(items.map((i) => [i.id, i.quantity])))
  const [hint, setHint] = useState<string | null>(null)

  const hasPartialData = items.some((i) => i.deliveredQuantity != null)
  if (order.status !== "PARTIALLY_DELIVERED" && !hasPartialData) return null

  async function post(body: any) {
    setBusy(true)
    try {
      const res = await fetch(`/api/admin/orders/${order.id}/partial-delivery`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        toast.error(data.error || "Something went wrong")
        return null
      }
      return data
    } finally {
      setBusy(false)
    }
  }

  function applyMatch(m: Match) {
    if (m.kind === "unique") {
      setQty(m.quantities)
      setHint("Matched exactly one set of items to that amount. Check it, then confirm.")
    } else if (m.kind === "ambiguous") {
      setHint(`That amount fits ${m.count} different item combinations, so choose the delivered quantities yourself.`)
    } else {
      setHint("No combination of items adds up to that amount (discounts, delivery charges, or the customer taking nothing can cause this). Choose the delivered quantities yourself.")
    }
  }

  async function lookup() {
    const data = await post({ action: "lookup" })
    if (!data) return
    if (!data.found) {
      setHint(data.message)
      return
    }
    setAmount(String(Math.round(data.amount)))
    toast.success(`Steadfast collected ৳${Math.round(data.amount).toLocaleString()} for this parcel`)
    applyMatch(data.match)
  }

  async function suggest() {
    const data = await post({ action: "suggest", collectedAmount: amount })
    if (data) applyMatch(data.match)
  }

  async function confirm() {
    const returning = items.reduce((s, i) => s + (i.quantity - (qty[i.id] ?? 0)), 0)
    const ok = window.confirm(
      `Settle this order with ${returning} unit(s) NOT delivered?\n\nThose unit(s) go back into stock and the customer is emailed.`
    )
    if (!ok) return
    const data = await post({ action: "confirm", collectedAmount: amount, quantities: qty })
    if (data) {
      toast.success("Partial delivery settled, undelivered items restocked")
      router.refresh()
    }
  }

  return (
    <div className="rounded-2xl border border-orange-200 bg-orange-50/70 p-4 sm:p-5 space-y-3">
      <div className="flex items-center gap-2 flex-wrap">
        <span className="inline-flex items-center gap-1.5 rounded-full bg-orange-600 text-white text-xs font-bold px-2.5 py-1">
          <PackageX className="w-3.5 h-3.5" /> PARTIAL DELIVERY
        </span>
        <span className="text-xs text-orange-900/80">
          {settled
            ? "Settled: undelivered items were returned to stock."
            : "Steadfast delivered only part of this parcel. Settle which items arrived."}
        </span>
      </div>

      {settled ? (
        <>
          {order.partialCollectedAmount != null && (
            <p className="text-xs text-orange-900">
              Cash collected by courier: <b>৳{Math.round(Number(order.partialCollectedAmount)).toLocaleString()}</b> of ৳
              {Math.round(Number(order.total)).toLocaleString()}
            </p>
          )}
          <ul className="space-y-1 text-xs">
            {items.map((i) => (
              <li key={i.id}>
                <b>{i.productName}</b> size {i.size}: delivered {i.deliveredQuantity ?? i.quantity} of {i.quantity}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <>
          <div className="flex flex-wrap items-end gap-2">
            <label className="text-xs font-semibold text-orange-900">
              Cash Steadfast collected (৳)
              <input
                type="number"
                min={0}
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                placeholder="e.g. 1880"
                className="mt-1 block w-40 rounded-lg border border-zinc-200 px-2.5 py-1.5 text-sm"
              />
            </label>
            <button
              disabled={busy}
              onClick={lookup}
              className="px-3 py-1.5 rounded-lg bg-orange-600 text-white text-xs font-bold hover:bg-orange-700 disabled:opacity-50"
            >
              Look up from Steadfast
            </button>
            <button
              disabled={busy || !amount}
              onClick={suggest}
              className="px-3 py-1.5 rounded-lg border border-orange-300 bg-white text-xs font-bold text-orange-800 hover:bg-orange-100 disabled:opacity-50"
            >
              Match items from amount
            </button>
          </div>
          {hint && <p className="text-xs text-orange-900">{hint}</p>}
          <ul className="space-y-2">
            {items.map((i) => (
              <li key={i.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-white/80 border border-orange-100 p-2.5 text-xs">
                <span>
                  <b>{i.productName}</b> size {i.size}
                  {i.color ? ` · ${i.color}` : ""} · ৳{Number(i.price).toLocaleString()} each · ordered {i.quantity}
                </span>
                <label className="flex items-center gap-1.5 font-semibold">
                  Delivered
                  <input
                    type="number"
                    min={0}
                    max={i.quantity}
                    value={qty[i.id] ?? 0}
                    onChange={(e) =>
                      setQty((p) => ({
                        ...p,
                        [i.id]: Math.max(0, Math.min(i.quantity, Math.floor(Number(e.target.value) || 0))),
                      }))
                    }
                    className="w-16 rounded-md border border-zinc-200 px-2 py-1"
                  />
                </label>
              </li>
            ))}
          </ul>
          <button
            disabled={busy}
            onClick={confirm}
            className={cn("px-3.5 py-2 rounded-xl bg-orange-600 text-white text-xs font-bold hover:bg-orange-700", busy && "opacity-50")}
          >
            {busy ? "Saving…" : "Confirm delivered items and restock the rest"}
          </button>
        </>
      )}
    </div>
  )
}
