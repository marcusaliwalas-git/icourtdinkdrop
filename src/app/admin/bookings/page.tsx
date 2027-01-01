import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { BookingsTable } from "./bookings-table";
import { getTenant } from "@/lib/tenant";
import { compareCourtName } from "@/lib/courts";

export const dynamic = "force-dynamic";

const STATUS_FILTERS = [
  { value: "active", label: "All active (pending + confirmed)" },
  { value: "pending", label: "Pending only" },
  { value: "confirmed", label: "Confirmed only" },
  { value: "all", label: "All statuses" },
] as const;

type StatusFilter = (typeof STATUS_FILTERS)[number]["value"];

const PAYMENT_FILTERS = [
  { value: "all", label: "All payments" },
  { value: "pending", label: "Pending payment (unpaid)" },
  { value: "cash", label: "Cash" },
  { value: "online", label: "Paid online" },
  { value: "complimentary", label: "Complimentary" },
] as const;

type PaymentFilter = (typeof PAYMENT_FILTERS)[number]["value"];

// Rows per page in the admin bookings table. Server-side paginated via `.range()` so the page stays
// fast no matter how many bookings a venue has (it previously loaded up to 500 at once).
const PAGE_SIZE = 50;

function statusesFor(filter: StatusFilter): string[] | null {
  switch (filter) {
    case "pending":
      return ["pending"];
    case "confirmed":
      return ["confirmed"];
    case "active":
      return ["pending", "confirmed"];
    case "all":
      return null;
  }
}

/** The page numbers to show in the pager: always the first, last, and current page with its immediate
 * neighbours, and an "ellipsis" marker wherever a run of pages is hidden. e.g. page 5 of 20 →
 * [1, "ellipsis", 4, 5, 6, "ellipsis", 20]. */
function pageItems(current: number, total: number): (number | "ellipsis")[] {
  const wanted = new Set<number>([1, total, current, current - 1, current + 1]);
  const shown = [...wanted].filter((p) => p >= 1 && p <= total).sort((a, b) => a - b);
  const items: (number | "ellipsis")[] = [];
  let prev = 0;
  for (const p of shown) {
    if (p - prev > 1) items.push("ellipsis");
    items.push(p);
    prev = p;
  }
  return items;
}

export default async function AdminBookingsPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string; court?: string; q?: string; from?: string; to?: string; payment?: string; page?: string }>;
}) {
  const params = await searchParams;
  const status = (STATUS_FILTERS.some((s) => s.value === params.status) ? params.status : "active") as StatusFilter;
  const payment = (PAYMENT_FILTERS.some((p) => p.value === params.payment) ? params.payment : "all") as PaymentFilter;
  const courtId = params.court ?? "all";
  const q = params.q?.trim() ?? "";
  const { from, to } = params;
  const requestedPage = Math.max(1, Math.floor(Number(params.page)) || 1);

  const supabase = await createClient();

  const venue = await getTenant();

  if (!venue) {
    return <p className="text-muted-foreground">Set up your venue first.</p>;
  }

  const { data: courts } = await supabase
    .from("courts")
    .select("id, name")
    .eq("venue_id", venue.id)
    .order("name");
  courts?.sort(compareCourtName); // natural order: Court 2 before Court 10

  let query = supabase
    .from("bookings")
    .select(
      "id, status, party_size, total_cents, payment_status, payment_method, source, guest_name, guest_phone, time_range, reference_code, booking_group_id, created_at, courts!inner(name, venue_id), profiles(full_name, phone, email)",
      { count: "exact" } // total matching rows, for pagination — the returned rows are just this page
    )
    .eq("courts.venue_id", venue.id) // scope to this venue — RLS alone pools all of a multi-venue admin's venues
    .order("time_range", { ascending: true });

  const statuses = statusesFor(status);
  if (statuses) query = query.in("status", statuses);
  // Payment filter mirrors the Payment column's method-or-status labelling:
  //  - pending: walk-in/prebook slots still owed at the venue (pay_at_venue)
  //  - cash / complimentary: matched by the recorded method
  //  - online: recorded method 'online' OR an online customer booking (paid_online, no method)
  if (payment === "pending") query = query.eq("payment_status", "pay_at_venue");
  else if (payment === "cash") query = query.eq("payment_method", "cash");
  else if (payment === "complimentary") query = query.eq("payment_method", "complimentary");
  else if (payment === "online") query = query.or("payment_method.eq.online,payment_status.eq.paid_online");
  if (courtId !== "all") query = query.eq("court_id", courtId);
  if (from || to) {
    const fromIso = from ? `${from}T00:00:00Z` : "-infinity";
    const toIso = to ? `${to}T23:59:59Z` : "infinity";
    query = query.filter("time_range", "ov", `[${fromIso},${toIso}]`);
  }

  if (q) {
    const { data: matchingProfiles } = await supabase
      .from("profiles")
      .select("id")
      .ilike("full_name", `%${q}%`);
    const profileIds = (matchingProfiles ?? []).map((p) => p.id);
    const orParts = [
      `guest_name.ilike.%${q}%`,
      `guest_phone.ilike.%${q}%`,
      `reference_code.ilike.%${q}%`,
    ];
    if (profileIds.length) orParts.push(`booked_by.in.(${profileIds.join(",")})`);
    query = query.or(orParts.join(","));
  }

  const offset = (requestedPage - 1) * PAGE_SIZE;
  query = query.range(offset, offset + PAGE_SIZE - 1);

  const { data: bookings, count } = await query;

  const total = count ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(requestedPage, totalPages);
  const shownCount = bookings?.length ?? 0;
  const shownFrom = shownCount === 0 ? 0 : offset + 1;
  const shownTo = offset + shownCount;

  function withParams(overrides: Record<string, string | undefined>): string {
    const next = new URLSearchParams();
    const merged = { status, payment, court: courtId, q, from, to, ...overrides };
    for (const [key, value] of Object.entries(merged)) {
      if (value && value !== "all" && value !== "") next.set(key, value);
    }
    const qs = next.toString();
    return qs ? `/admin/bookings?${qs}` : "/admin/bookings";
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-3">
        <div>
          <p className="font-mono text-xs tracking-[0.2em] text-primary uppercase">Bookings</p>
          <h1 className="mt-1 text-2xl font-bold">Active bookings</h1>
        </div>
        <Button asChild size="sm" variant="outline">
          <Link href={`/admin/bookings/export${from || to ? `?from=${from ?? ""}&to=${to ?? ""}` : ""}`}>
            Export CSV
          </Link>
        </Button>
      </div>

      <form
        key={`${status}-${payment}-${courtId}-${q}-${from ?? ""}-${to ?? ""}`}
        className="flex flex-wrap items-end gap-3 rounded-xl border border-white/[0.08] bg-card p-4"
      >
        <div className="flex flex-col gap-1.5">
          <label htmlFor="q" className="text-sm font-medium">
            Search
          </label>
          <Input id="q" name="q" placeholder="Name, phone, or reference" defaultValue={q} className="w-56" />
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor="status" className="text-sm font-medium">
            Status
          </label>
          <select
            id="status"
            name="status"
            defaultValue={status}
            className="h-9 w-56 rounded-lg border border-input bg-transparent px-3 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/40 dark:bg-input/30"
          >
            {STATUS_FILTERS.map((s) => (
              <option key={s.value} value={s.value} className="bg-card text-foreground">
                {s.label}
              </option>
            ))}
          </select>
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor="payment" className="text-sm font-medium">
            Payment
          </label>
          <select
            id="payment"
            name="payment"
            defaultValue={payment}
            className="h-9 w-52 rounded-lg border border-input bg-transparent px-3 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/40 dark:bg-input/30"
          >
            {PAYMENT_FILTERS.map((p) => (
              <option key={p.value} value={p.value} className="bg-card text-foreground">
                {p.label}
              </option>
            ))}
          </select>
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor="court" className="text-sm font-medium">
            Court
          </label>
          <select
            id="court"
            name="court"
            defaultValue={courtId}
            className="h-9 w-44 rounded-lg border border-input bg-transparent px-3 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/40 dark:bg-input/30"
          >
            <option value="all" className="bg-card text-foreground">
              All courts
            </option>
            {(courts ?? []).map((c) => (
              <option key={c.id} value={c.id} className="bg-card text-foreground">
                {c.name}
              </option>
            ))}
          </select>
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor="from" className="text-sm font-medium">
            From
          </label>
          <Input id="from" name="from" type="date" defaultValue={from ?? ""} className="w-40" />
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor="to" className="text-sm font-medium">
            To
          </label>
          <Input id="to" name="to" type="date" defaultValue={to ?? ""} className="w-40" />
        </div>
        <Button type="submit" size="sm">
          Apply filters
        </Button>
        {(status !== "active" || payment !== "all" || courtId !== "all" || q || from || to) && (
          <Button asChild type="button" size="sm" variant="ghost">
            <Link href="/admin/bookings">Reset</Link>
          </Button>
        )}
      </form>

      <p className="text-sm text-muted-foreground">
        {total === 0
          ? "No bookings"
          : shownCount === 0
            ? `${total} booking${total === 1 ? "" : "s"}`
            : `Showing ${shownFrom}–${shownTo} of ${total} booking${total === 1 ? "" : "s"}`}
        {statuses ? ` · ${statuses.join(" + ")}` : " · all statuses"}
      </p>

      <BookingsTable bookings={(bookings ?? []) as never} timezone={venue.timezone} />

      {totalPages > 1 && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-xs text-muted-foreground">
            Page {page} of {totalPages}
          </p>
          <div className="flex flex-wrap items-center gap-1.5">
            {page > 1 ? (
              <Button asChild size="sm" variant="outline">
                <Link href={withParams({ page: page - 1 === 1 ? undefined : String(page - 1) })}>← Previous</Link>
              </Button>
            ) : (
              <Button size="sm" variant="outline" disabled>
                ← Previous
              </Button>
            )}
            {pageItems(page, totalPages).map((item, i) =>
              item === "ellipsis" ? (
                <span key={`gap-${i}`} className="px-1 text-sm text-muted-foreground" aria-hidden>
                  …
                </span>
              ) : item === page ? (
                <Button key={item} size="sm" variant="default" className="pointer-events-none min-w-9" aria-current="page">
                  {item}
                </Button>
              ) : (
                <Button key={item} asChild size="sm" variant="outline" className="min-w-9">
                  <Link href={withParams({ page: item === 1 ? undefined : String(item) })} aria-label={`Go to page ${item}`}>
                    {item}
                  </Link>
                </Button>
              )
            )}
            {page < totalPages ? (
              <Button asChild size="sm" variant="outline">
                <Link href={withParams({ page: String(page + 1) })}>Next →</Link>
              </Button>
            ) : (
              <Button size="sm" variant="outline" disabled>
                Next →
              </Button>
            )}
          </div>
        </div>
      )}

      {/* Quick links to re-run common views without retyping filters. */}
      <div className="flex gap-3 text-xs text-muted-foreground">
        <Link href={withParams({ status: "pending" })} className="underline underline-offset-2 hover:text-foreground">
          Just pending
        </Link>
        <Link href={withParams({ status: "confirmed" })} className="underline underline-offset-2 hover:text-foreground">
          Just confirmed
        </Link>
        <Link href={withParams({ status: "active" })} className="underline underline-offset-2 hover:text-foreground">
          All active
        </Link>
      </div>
    </div>
  );
}
