"use client";

import type { RewearPickupRequest } from "@/lib/validations";
import { calculateRewearPoints } from "@/lib/rewear/karma";
import { trpc } from "@/lib/trpc/client";
import { Button } from "@/components/ui/button-dash";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
} from "@/components/ui/dialog-dash";
import { Input } from "@/components/ui/input-general";
import { Icons } from "@/components/icons";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useRouter } from "next/navigation";
import { useMemo, useRef, useState } from "react";
import { toast } from "sonner";

type ProcessStatus = "in_progress" | "cancelled" | "completed";

function RewearRequestAction({
    request,
}: {
    request: RewearPickupRequest;
}) {
    const router = useRouter();
    const [open, setOpen] = useState(false);
    const actionButton = useRef<HTMLButtonElement>(null);
    const openingDialog = useRef(false);
    const [status, setStatus] = useState<ProcessStatus>(
        request.status === "cancelled" ? "cancelled" : "in_progress"
    );
    const [customerName, setCustomerName] = useState(request.fullName);
    const [email, setEmail] = useState(request.registeredEmail ?? "");
    const [mobile, setMobile] = useState(request.mobileNumber);
    const [customerId, setCustomerId] = useState(request.customerUserId ?? "");
    const [totalKg, setTotalKg] = useState(request.collectedWeightKg ?? "");
    const [recycledKg, setRecycledKg] = useState(request.recycledWeightKg ?? "");
    const [upcycledKg, setUpcycledKg] = useState(request.upcycledWeightKg ?? "");
    const mutation = trpc.general.rewear.processPickupRequest.useMutation();
    const retryEmail = trpc.general.rewear.retryImpactEmail.useMutation();

    const { preview, previewError } = useMemo(() => {
        if (status !== "completed" || [totalKg, recycledKg, upcycledKg].some((value) => !value.trim())) {
            return { preview: null, previewError: null };
        }
        try {
            const result = calculateRewearPoints({
                totalCollectedKg: totalKg,
                recycledKg,
                upcycledKg,
            });
            return { preview: result, previewError: null };
        } catch (error) {
            return {
                preview: null,
                previewError: error instanceof Error ? error.message : "Check the entered weights.",
            };
        }
    }, [status, totalKg, recycledKg, upcycledKg]);

    const inputClass = "rounded-md";
    const numberField = (
        label: string,
        value: string,
        setValue: (value: string) => void,
        suffix: string
    ) => (
        <label className="grid gap-1.5 text-sm font-medium">
            <span>{label}</span>
            <span className="relative block">
                <Input
                    className={`${inputClass} pr-10`}
                    inputMode="decimal"
                    value={value}
                    onChange={(event) => setValue(event.target.value)}
                    required
                />
                <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-xs text-muted-foreground">
                    {suffix}
                </span>
            </span>
        </label>
    );

    async function submit(event: React.FormEvent<HTMLFormElement>) {
        event.preventDefault();
        try {
            const result = await mutation.mutateAsync(
                status === "completed"
                    ? {
                          requestId: request.id,
                          status,
                          customerName,
                          registeredEmail: email,
                          mobileNumber: mobile,
                          customerId: customerId || undefined,
                          totalCollectedKg: totalKg,
                          recycledKg,
                          upcycledKg,
                      }
                    : { requestId: request.id, status }
            );
            if (status === "completed") {
                toast.success(`Credited ${result.points} Karma Points`);
                if (result.deliveryStatus === "skipped") {
                    toast.info("WhatsApp was skipped because the verified number or ReWear opt-in could not be confirmed.");
                }
            } else {
                toast.success(`Request marked ${status.replace("_", " ")}`);
            }
            setOpen(false);
            router.refresh();
        } catch (error) {
            toast.error(error instanceof Error ? error.message : "Could not update request");
        }
    }

    return (
        <>
            <DropdownMenu>
                <DropdownMenuTrigger asChild>
                    <Button ref={actionButton} variant="ghost" size="icon" aria-label={`Actions for ${request.fullName}`}>
                        <Icons.MoreHorizontal className="size-4" />
                    </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                    align="end"
                    onCloseAutoFocus={(event) => {
                        if (openingDialog.current) event.preventDefault();
                    }}
                >
                    <DropdownMenuItem onSelect={() => {
                        openingDialog.current = true;
                        setOpen(true);
                    }}>
                        <Icons.Pencil className="size-4" />
                        <span>{request.status === "completed" ? "View outcome" : "Update status / record impact"}</span>
                    </DropdownMenuItem>
                </DropdownMenuContent>
            </DropdownMenu>
            <Dialog open={open} onOpenChange={setOpen}>
                <DialogContent
                    className="max-h-[90dvh] w-[calc(100%_-_2rem)] max-w-2xl overflow-y-auto rounded-xl bg-white sm:p-6"
                    onCloseAutoFocus={(event) => {
                        event.preventDefault();
                        openingDialog.current = false;
                        actionButton.current?.focus();
                    }}
                >
                    <DialogHeader className="border-b pb-4 pr-6 text-left">
                        <DialogTitle>
                            {request.status === "completed" ? "ReWear pickup outcome" : "Update ReWear pickup"}
                        </DialogTitle>
                        <DialogDescription className="break-words">
                            {request.fullName} · {request.mobileNumber} · {request.locality} · {request.garmentCount}
                        </DialogDescription>
                    </DialogHeader>
                    {request.status === "completed" ? (
                        <div className="space-y-4">
                            <p className="rounded-lg bg-muted p-3 text-sm">
                                Completed · {request.awardedPoints} Karma Points (₹{request.awardedPoints})
                            </p>
                            <dl className="grid gap-2 text-sm sm:grid-cols-2">
                                <div>Total collected: {request.collectedWeightKg} kg</div>
                                <div>Account: {request.registeredEmail ?? "Verified mobile number"}</div>
                                <div>Recycled: {request.recycledWeightKg} kg ({request.recycledPercentage}%)</div>
                                <div>Upcycled: {request.upcycledWeightKg} kg ({request.upcycledPercentage}%)</div>
                            </dl>
                            {request.emailStatus && (
                                <p className="text-sm text-muted-foreground">
                                    {request.notificationChannel === "whatsapp" ? "WhatsApp" : "Impact email"}: {
                                        request.emailStatus === "sent" && request.notificationChannel === "whatsapp"
                                            ? "Submitted to Twilio"
                                            : request.emailStatus === "needs_review"
                                                ? "Needs review"
                                                : request.emailStatus === "skipped"
                                                    ? "Not sent (check consent and verified number)"
                                                    : request.emailStatus
                                    }
                                </p>
                            )}
                            {request.emailStatus === "exhausted" && request.emailOutboxId && (
                                <Button
                                    type="button"
                                    variant="outline"
                                    disabled={retryEmail.isPending}
                                    onClick={async () => {
                                        try {
                                            const result = await retryEmail.mutateAsync({
                                                outboxId: request.emailOutboxId!,
                                            });
                                            if (result.sent) toast.success("Notification submitted");
                                            else toast.info("Check the notification status for the retry outcome.");
                                            router.refresh();
                                        } catch (error) {
                                            toast.error(error instanceof Error ? error.message : "Could not retry notification");
                                        }
                                    }}
                                >
                                    {retryEmail.isPending ? "Retrying…" : "Retry notification"}
                                </Button>
                            )}
                            <Button type="button" variant="outline" onClick={() => setOpen(false)}>Close</Button>
                        </div>
                    ) : (
                        <form className="space-y-5" onSubmit={submit}>
                            <div className="grid gap-4 sm:grid-cols-2">
                                <label className="grid gap-1.5 text-sm font-medium">
                                    <span>Request status</span>
                                    <select
                                        className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                                        value={status}
                                        onChange={(event) => setStatus(event.target.value as ProcessStatus)}
                                    >
                                        <option value="in_progress">In Progress</option>
                                        <option value="completed">Completed</option>
                                        <option value="cancelled">Cancelled</option>
                                    </select>
                                </label>
                            </div>
                            {status === "completed" && (
                                <>
                                    <div className="grid items-start gap-4 sm:grid-cols-2">
                                        <label className="grid gap-1.5 text-sm font-medium">
                                            <span>Customer name</span>
                                            <Input className={inputClass} value={customerName} onChange={(event) => setCustomerName(event.target.value)} required />
                                        </label>
                                        <label className="grid gap-1.5 text-sm font-medium">
                                            <span>Registered email (optional)</span>
                                            <Input className={inputClass} type="email" value={email} onChange={(event) => setEmail(event.target.value)} aria-describedby={`rewear-email-hint-${request.id}`} />
                                            <span id={`rewear-email-hint-${request.id}`} className="text-xs font-normal text-muted-foreground">Leave blank to find the account by its verified mobile number.</span>
                                        </label>
                                        <label className="grid gap-1.5 text-sm font-medium">
                                            <span>Mobile number</span>
                                            <Input className={inputClass} value={mobile} onChange={(event) => setMobile(event.target.value)} required />
                                        </label>
                                        <label className="grid gap-1.5 text-sm font-medium">
                                            <span>Customer ID (optional)</span>
                                            <Input className={inputClass} value={customerId} onChange={(event) => setCustomerId(event.target.value)} />
                                        </label>
                                    </div>
                                    <div className="grid items-start gap-4 sm:grid-cols-3">
                                        {numberField("Total clothes collected", totalKg, setTotalKg, "kg")}
                                        {numberField("Weight recycled", recycledKg, setRecycledKg, "kg")}
                                        {numberField("Weight upcycled", upcycledKg, setUpcycledKg, "kg")}
                                    </div>
                                    <div className="rounded-lg border bg-muted/40 p-4 text-sm" aria-live="polite">
                                        <p className="font-semibold">Karma Points preview</p>
                                        <p className="mt-1 text-muted-foreground">
                                            Recycled kg × 15 + upcycled kg × 20, rounded once at the end.
                                        </p>
                                        <dl className="mt-3 grid grid-cols-2 gap-3">
                                            <div>
                                                <dt className="text-muted-foreground">Recycled</dt>
                                                <dd className="font-semibold">{preview ? `${preview.recycledPercentage}%` : "—"}</dd>
                                            </div>
                                            <div>
                                                <dt className="text-muted-foreground">Upcycled</dt>
                                                <dd className="font-semibold">{preview ? `${preview.upcycledPercentage}%` : "—"}</dd>
                                            </div>
                                        </dl>
                                        {preview ? (
                                            <p className="mt-3 text-lg font-bold">{preview.points.toString()} points · ₹{preview.points.toString()}</p>
                                        ) : (
                                            <p className={previewError ? "mt-3 text-destructive" : "mt-3 text-muted-foreground"}>
                                                {previewError ?? "Enter all three weights to calculate the preview."}
                                            </p>
                                        )}
                                    </div>
                                </>
                            )}
                            <footer className="flex flex-wrap justify-end gap-2 border-t pt-4">
                                <Button type="button" variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
                                <Button type="submit" disabled={mutation.isPending || (status === "completed" && !preview)}>
                                    {mutation.isPending ? "Saving…" : "Save request"}
                                </Button>
                            </footer>
                        </form>
                    )}
                </DialogContent>
            </Dialog>
        </>
    );
}

function KarmaRefundReviewQueue() {
    const router = useRouter();
    const { data } = trpc.general.rewear.listKarmaRefundReviews.useQuery();
    const [basisRupees, setBasisRupees] = useState<Record<string, string>>({});
    const [reason, setReason] = useState<Record<string, string>>({});
    const resolve = trpc.general.rewear.resolveKarmaRefundReview.useMutation();
    const utils = trpc.useUtils();
    if (!data?.length) return null;

    return (
        <section className="space-y-3 rounded-lg border border-amber-300 bg-amber-50 p-4">
            <div>
                <h2 className="font-semibold">Karma refund reviews ({data.length})</h2>
                <p className="text-sm text-muted-foreground">Enter the cumulative refunded eligible merchandise amount after discounts, excluding tax, delivery, fees, and Karma.</p>
            </div>
            {data.map((item) => (
                <form key={item.id} className="grid gap-2 rounded-md border bg-white p-3 md:grid-cols-[1fr_150px_1fr_auto] md:items-end" onSubmit={async (event) => {
                    event.preventDefault();
                    try {
                        await resolve.mutateAsync({
                            redemptionId: item.id,
                            eligibleMerchandiseRefundedPaise: Math.round(Number(basisRupees[item.id] ?? "0") * 100),
                            reason: reason[item.id] ?? "",
                        });
                        await utils.general.rewear.listKarmaRefundReviews.invalidate();
                        toast.success("Karma refund review saved");
                        router.refresh();
                    } catch (error) {
                        toast.error(error instanceof Error ? error.message : "Could not resolve refund review");
                    }
                }}>
                    <div className="text-sm">
                        <p className="font-medium">Checkout {item.providerOrderId ?? item.id}</p>
                        <p className="text-muted-foreground">{item.points} redeemed · eligible subtotal ₹{(item.eligibleMerchandisePaise / 100).toFixed(2)} · {item.reviewReason}</p>
                    </div>
                    <label className="grid gap-1 text-xs">Cumulative eligible refund (₹)<Input type="number" min="0" max={item.eligibleMerchandisePaise / 100} step="0.01" required value={basisRupees[item.id] ?? (item.refundedMerchandisePaise / 100).toFixed(2)} onChange={(event) => setBasisRupees((old) => ({ ...old, [item.id]: event.target.value }))} /></label>
                    <label className="grid gap-1 text-xs">Review note<Input minLength={3} maxLength={500} required value={reason[item.id] ?? ""} onChange={(event) => setReason((old) => ({ ...old, [item.id]: event.target.value }))} /></label>
                    <Button type="submit" disabled={resolve.isPending}>Save</Button>
                </form>
            ))}
        </section>
    );
}

function StuckKarmaReservationQueue() {
    const { data } = trpc.general.rewear.listStuckKarmaReservations.useQuery(undefined, {
        refetchInterval: 60_000,
    });
    if (!data?.length) return null;
    return (
        <section className="space-y-2 rounded-lg border border-red-300 bg-red-50 p-4">
            <div>
                <h2 className="font-semibold">Checkout reservations needing payment review ({data.length})</h2>
                <p className="text-sm text-muted-foreground">Verify the provider payment state in Razorpay. Points remain reserved until an authoritative capture or failure; do not release them based only on age.</p>
            </div>
            {data.map((item) => (
                <div key={item.id} className="flex flex-wrap justify-between gap-2 rounded-md border bg-white p-3 text-sm">
                    <span className="font-medium">{item.providerOrderId ?? "Unbound checkout"}</span>
                    <span>{item.points} points held</span>
                    <span className="text-muted-foreground">Since {item.createdAt.toLocaleString()}</span>
                </div>
            ))}
        </section>
    );
}

export function RewearRequestsTable({
    data,
    count,
    page,
    pageSize,
}: {
    data: RewearPickupRequest[];
    count: number;
    page: number;
    pageSize: number;
}) {
    const totalPages = Math.max(1, Math.ceil(count / pageSize));
    const pageHref = (targetPage: number) =>
        targetPage === 1
            ? "/dashboard/general/rewear-requests"
            : `/dashboard/general/rewear-requests?page=${targetPage}`;
    const rangeStart = count === 0 ? 0 : (page - 1) * pageSize + 1;
    const rangeEnd = Math.min(page * pageSize, count);

    return (
        <div className="w-full min-w-0 space-y-4">
            <KarmaRefundReviewQueue />
            <StuckKarmaReservationQueue />
            <p className="text-sm text-muted-foreground">
                {count} pickup request{count === 1 ? "" : "s"} submitted
            </p>
            <p className="text-xs text-muted-foreground sm:hidden">
                Swipe the table sideways to see all request details.
            </p>
            <div
                aria-label="Rewear pickup requests table. Scroll horizontally to see all columns."
                className="w-full min-w-0 max-w-full overflow-x-auto overscroll-x-contain rounded-lg border bg-white"
                role="region"
                tabIndex={0}
            >
                <table className="w-full min-w-[1100px] text-sm">
                    <thead className="border-b bg-muted/40 text-left text-xs uppercase tracking-wide text-muted-foreground">
                        <tr>
                            <th className="p-4">Submitted</th>
                            <th className="p-4">Name</th>
                            <th className="p-4">Mobile</th>
                            <th className="p-4">Locality / PIN</th>
                            <th className="p-4">Garments</th>
                            <th className="p-4">Contact</th>
                            <th className="p-4">Status</th>
                            <th className="p-4">Karma</th>
                            <th className="p-4">Notes</th>
                            <th scope="col" className="sticky right-0 z-10 w-24 border-l bg-muted p-4 text-right">Actions</th>
                        </tr>
                    </thead>
                    <tbody>
                        {data.length ? (
                            data.map((request) => (
                                <tr key={request.id} className="border-b last:border-0">
                                    <td className="whitespace-nowrap p-4">{request.createdAt.toLocaleDateString()}</td>
                                    <td className="p-4 font-medium">{request.fullName}</td>
                                    <td className="p-4">{request.mobileNumber}</td>
                                    <td className="p-4">{request.locality}</td>
                                    <td className="p-4">{request.garmentCount}</td>
                                    <td className="p-4">{request.contactMethod}</td>
                                    <td className="whitespace-nowrap p-4">{request.status.replace("_", " ")}</td>
                                    <td className="whitespace-nowrap p-4">
                                        {request.awardedPoints ?? "—"}
                                        {request.emailStatus === "exhausted" && <span className="ml-1 text-xs text-destructive">Notification needs retry</span>}
                                        {request.emailStatus === "needs_review" && <span className="ml-1 text-xs text-destructive">Notification needs review</span>}
                                    </td>
                                    <td className="max-w-[220px] p-4 text-muted-foreground">{request.categoryNote || "—"}</td>
                                    <td className="sticky right-0 z-10 border-l bg-white px-4 py-2 text-right">
                                        <RewearRequestAction request={request} />
                                    </td>
                                </tr>
                            ))
                        ) : (
                            <tr>
                                <td colSpan={10} className="p-12 text-center text-muted-foreground">No Rewear pickup requests yet.</td>
                            </tr>
                        )}
                    </tbody>
                </table>
            </div>
            <nav aria-label="Rewear pickup requests pagination" className="flex flex-wrap items-center justify-between gap-3 text-sm">
                <p className="text-muted-foreground">Showing {rangeStart}–{rangeEnd} of {count}</p>
                <div className="flex items-center gap-2">
                    {page > 1 ? <a href={pageHref(page - 1)} className="rounded-md border px-3 py-2 hover:bg-accent">Previous</a> : <span className="rounded-md border px-3 py-2 text-muted-foreground" aria-disabled="true">Previous</span>}
                    <span className="text-muted-foreground">Page {page} of {totalPages}</span>
                    {page < totalPages ? <a href={pageHref(page + 1)} className="rounded-md border px-3 py-2 hover:bg-accent">Next</a> : <span className="rounded-md border px-3 py-2 text-muted-foreground" aria-disabled="true">Next</span>}
                </div>
            </nav>
        </div>
    );
}
