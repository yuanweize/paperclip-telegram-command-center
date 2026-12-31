import { escapeMarkdownV2 } from "../telegram-api.js";
export type ReviewState = "in_review" | "blocked";
export type Route = { enabled: boolean; companyId: string; chatId: string; topicId?: number; publicUrl: string };
export type Snapshot = { id: string; companyId: string; identifier: string; status: string; statusVersion?: number; updatedAt?: string | Date; unblockDescriptor?: unknown; hiddenAt?: unknown };
export type Event = { companyId: string; entityId?: string; eventType: string; payload: unknown };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isRoute(value: unknown): value is Route {
  if (!value || typeof value !== "object") return false;
  const r = value as Route;
  if (r.enabled !== true || typeof r.companyId !== "string" || !uuid.test(r.companyId) || typeof r.chatId !== "string" || !/^-100[0-9]{5,}$/.test(r.chatId) || typeof r.publicUrl !== "string") return false;
  if (r.topicId !== undefined && (!Number.isSafeInteger(r.topicId) || r.topicId <= 0)) return false;
  try { const u = new URL(r.publicUrl); return u.protocol === "https:" && !u.username && !u.password && u.pathname === "/" && !u.search && !u.hash; } catch { return false; }
}
export function eventMatches(route: Route, event: Event): boolean {
  if (!isRoute(route) || event.companyId !== route.companyId || event.eventType !== "issue.updated" || !event.entityId || !uuid.test(event.entityId)) return false;
  if (!event.payload || typeof event.payload !== "object") return false;
  const p = event.payload as {status?: string; _previous?: {status?: string}};
  return (p.status === "in_review" || p.status === "blocked") && p._previous?.status !== p.status;
}
export function prepareReview(route: Route, event: Event, snapshot: Snapshot | null, hasPendingReview: boolean) {
  if (!eventMatches(route, event) || !snapshot || snapshot.companyId !== route.companyId || snapshot.id !== event.entityId || snapshot.hiddenAt || !/^[A-Z][A-Z0-9]{0,15}-[0-9]+$/.test(snapshot.identifier)) return null;
  const expected = (event.payload as {status: string}).status;
  if (snapshot.status !== expected) return null;
  if (snapshot.status === "in_review" && !hasPendingReview) return null;
  if (snapshot.status === "blocked" && (!snapshot.unblockDescriptor || typeof snapshot.unblockDescriptor !== "object" || (snapshot.unblockDescriptor as {owner?: unknown}).owner !== "board")) return null;
  const version = Number.isSafeInteger(snapshot.statusVersion) && snapshot.statusVersion! >= 0 ? String(snapshot.statusVersion) : null;
  // A real status version is required. A generic updatedAt could change on unrelated comments.
  if (!version) return null;
  const label = snapshot.status === "in_review" ? "Review required" : "Owner action required";
  return {
    key: [route.companyId, route.chatId, route.topicId ?? 0, snapshot.id, version, snapshot.status].join(":"),
    chatId: route.chatId,
    topicId: route.topicId,
    text: "*"+escapeMarkdownV2("Paperclip · "+label)+"*\n\n"+escapeMarkdownV2(snapshot.identifier)+"\n\n"+escapeMarkdownV2("Open Paperclip to review this item."),
    link: new URL("/issues/"+snapshot.id, route.publicUrl).href,
  };
}
export type Notice = NonNullable<ReturnType<typeof prepareReview>>;
export type Delivery =
  | {phase:"sending"|"published"|"uncertain"|"not-attempted"; messageId?:number}
  | {phase:"retryable"; retryAt:number};
type SendResult = number | null | "not-attempted" | { retryAfterMs: number };
export type DeliveryIO = {read:(key:string)=>Promise<unknown>; write:(key:string,value:Delivery)=>Promise<void>; send:(notice:Notice)=>Promise<SendResult>};
const MIN_REJECTION_COOLDOWN_MS = 120_000;
export function createDispatcher(io: DeliveryIO) {
  // Serialization within one worker. Persistent sending claim survives restart.
  // Multi-worker lease is a deployment gate; do not run multiple dispatchers on the same route.
  let tail: Promise<unknown> = Promise.resolve();
  return (notice: Notice): Promise<"duplicate"|"published"|"uncertain"|"not-attempted"|"retryable"> => {
    const next = tail.then(async () => {
      const stored = await io.read(notice.key);
      if (stored !== null) {
        const previous = stored && typeof stored === "object" ? stored as Delivery : null;
        const retryAllowed = previous?.phase === "not-attempted" ||
          (previous?.phase === "retryable" && Number.isSafeInteger(previous.retryAt) && previous.retryAt <= Date.now());
        if (!retryAllowed) return "duplicate" as const;
      }
      await io.write(notice.key,{phase:"sending"});
      let id: SendResult;
      try { id=await io.send(notice); } catch { id=null; }
      if (id === "not-attempted") { await io.write(notice.key,{phase:"not-attempted"}); return "not-attempted" as const; }
      if (typeof id === "object" && id !== null) {
        const retryAt = Date.now() + Math.max(MIN_REJECTION_COOLDOWN_MS, id.retryAfterMs);
        await io.write(notice.key,{phase:"retryable",retryAt});
        return "retryable" as const;
      }
      if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) { await io.write(notice.key,{phase:"uncertain"}); return "uncertain" as const; }
      await io.write(notice.key,{phase:"published",messageId:id});
      return "published" as const;
    });
    tail=next.catch(()=>undefined);
    return next;
  };
}
