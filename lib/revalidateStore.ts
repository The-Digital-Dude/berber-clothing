import { revalidatePath, revalidateTag } from "next/cache"

export type StoreTag = "site-settings" | "nav-categories" | "sitewide-sale" | "shop-filters"

// Called from admin routes after they change data that the storefront caches
// (see lib/siteData.ts). Expires the tagged caches immediately and marks the
// store pages stale so the next visit rebuilds them.
export function revalidateStoreData(...tags: StoreTag[]) {
  for (const tag of tags) revalidateTag(tag, { expire: 0 })
  revalidatePath("/", "layout")
}
