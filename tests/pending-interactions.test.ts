import { describe, expect, it, vi } from "vitest";
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import { createPendingInteractionNotifier, pendingRoute, preparePendingInteraction } from "../src/notifications/pending-interactions.js";

const companyId = "11111111-1111-4111-8111-111111111111";
const issueId = "22222222-2222-4222-8222-222222222222";
const firstId = "33333333-3333-4333-8333-333333333333";
const secondId = "44444444-4444-4444-8444-444444444444";
const issue = { id: issueId, companyId, identifier: "TEST-15", status: "in_review" };
const first = { id: firstId, companyId, issueId, kind: "request_confirmation", status: "pending", effectiveResolverPolicy: "human_only", summary: "PRIVATE", payload: { toolAction: { argumentsSummaryJson: "PRIVATE" } } };
const second = { ...first, id: secondId };
const config = { notifyOnPendingInteractions: true, approvalsChatId: "-1001234567890", approvalsTopicId: "7" };
const rt = { companyId, token: "fixture-not-a-real-token", publicUrl: "https://example.invalid", config };
const route = pendingRoute(rt)!;
const event = { eventId: firstId, eventType: "issue.updated", companyId, entityId: issueId, occurredAt: "2026-12-05T00:00:00Z", payload: {status:"in_review",_previous:{status:"in_review"}} } satisfies PluginEvent;

function fixture() {
  const values = new Map<string, unknown>();
  let interactions = [first];
  const get = vi.fn(async () => issue);
  const listInteractions = vi.fn(async () => interactions);
  const list = vi.fn(async ({status}: {status:string}) => status === "in_review" ? [issue] : []);
  const fetch = vi.fn(async () => new Response(JSON.stringify({ok:true,result:{message_id:123}})));
  const ctx = {
    issues: {get,listInteractions,list}, http:{fetch}, metrics:{write:vi.fn().mockResolvedValue(undefined)},
    state: {
      get: vi.fn(async ({scopeId,namespace,stateKey}: {scopeId:string;namespace:string;stateKey:string})=>values.get(scopeId+namespace+stateKey)??null),
      set: vi.fn(async ({scopeId,namespace,stateKey}: {scopeId:string;namespace:string;stateKey:string}, v:unknown)=>{values.set(scopeId+namespace+stateKey,v)}),
    },
    logger:{warn:vi.fn(),error:vi.fn(),info:vi.fn(),debug:vi.fn()},
  };
  return { ctx:ctx as unknown as PluginContext, fetch, list, get, listInteractions, values, setInteractions:(v:typeof interactions)=>{interactions=v} };
}

describe("pending human interaction notifications", () => {
  it("uses explicit scoped routing and only a task reference", () => {
    const n=preparePendingInteraction(route,issue,first)!;
    expect(n.link).toBe("https://example.invalid/TEST/issues/TEST-15");
    expect(n.text).not.toContain("PRIVATE");
    expect(n.topicId).toBe(7);
    expect(preparePendingInteraction(route,issue,second)?.key).not.toBe(n.key);
  });
  it("requires an explicit supergroup, valid topic and opt-in", () => {
    for(const patch of [{notifyOnPendingInteractions:false},{approvalsChatId:""},{approvalsChatId:"123"},{approvalsTopicId:"oops"},{approvalsTopicId:"0"}])
      expect(pendingRoute({...rt,config:{...config,...patch}})).toBeNull();
    expect(pendingRoute({...rt, publicUrl:"http://example.invalid"})).toBeNull();
    for (const topic of ["007"," 7 ","7"]) expect(pendingRoute({...rt,config:{...config,approvalsTopicId:topic}})?.topicId).toBe(7);
  });
  it("suppresses foreign, hidden, settled, dismissed, and agent-only requests", () => {
    expect(preparePendingInteraction(route,{...issue,hiddenAt:new Date()},first)).toBeNull();
    for(const patch of [{companyId:secondId},{issueId:secondId},{status:"accepted"},{dismissedAt:new Date()},{addresseeAgentId:secondId},{effectiveResolverPolicy:"anyone"},{kind:"suggest_tasks"}])
      expect(preparePendingInteraction(route,issue,{...first,...patch})).toBeNull();
  });
  it("does not rely on issue status changes and deduplicates each interaction across restarts", async () => {
    const f=fixture();
    const worker=createPendingInteractionNotifier(f.ctx,()=>rt);
    await Promise.all([worker.onEvent(event), worker.onEvent(event)]);
    expect(f.fetch).toHaveBeenCalledTimes(1);
    expect([...f.values.values()]).toEqual([{phase:"published",messageId:123}]);
    f.setInteractions([first,second]);
    await worker.onEvent(event);
    expect(f.fetch).toHaveBeenCalledTimes(2);
    await createPendingInteractionNotifier(f.ctx,()=>rt).scan();
    expect(f.fetch).toHaveBeenCalledTimes(2);
    expect(f.values.size).toBe(2);
    expect([...f.values.values()]).toEqual([{phase:"published",messageId:123},{phase:"published",messageId:123}]);
  });
  it("retries after runtime replacement before the HTTP request starts", async () => {
    const f=fixture();
    let current=rt;
    f.listInteractions.mockImplementationOnce(async()=>[first]).mockImplementationOnce(async()=>{current={...rt};return [first]});
    const worker=createPendingInteractionNotifier(f.ctx,()=>current);
    await worker.onEvent(event);
    expect(f.fetch).not.toHaveBeenCalled();
    expect([...f.values.values()]).toEqual([{phase:"not-attempted"}]);
    await createPendingInteractionNotifier(f.ctx,()=>current).onEvent(event);
    expect(f.fetch).toHaveBeenCalledTimes(1);
    expect([...f.values.values()]).toEqual([{phase:"published",messageId:123}]);
  });
  it("preserves confirmed delivery if metrics are unavailable", async () => {
    const f=fixture();
    vi.mocked(f.ctx.metrics.write).mockRejectedValue(new Error("metrics unavailable"));
    await createPendingInteractionNotifier(f.ctx,()=>rt).onEvent(event);
    expect(f.fetch).toHaveBeenCalledTimes(1);
    expect([...f.values.values()]).toEqual([{phase:"published",messageId:123}]);
  });
  it("publishes and continues the notification queue when a metric RPC stalls", async () => {
    const f=fixture();
    let finishMetric!: () => void;
    const metric = new Promise<void>(resolve => { finishMetric = resolve; });
    vi.mocked(f.ctx.metrics.write).mockReturnValue(metric);
    f.setInteractions([first,second]);
    const worker=createPendingInteractionNotifier(f.ctx,()=>rt);
    let timer: ReturnType<typeof setTimeout>;
    try {
      const result = await Promise.race([
        worker.onEvent(event).then(() => "done"),
        new Promise(resolve => { timer = setTimeout(() => resolve("blocked"), 1000); }),
      ]);
      expect(result).toBe("done");
      expect(f.fetch).toHaveBeenCalledTimes(2);
      expect([...f.values.values()]).toEqual([{phase:"published",messageId:123},{phase:"published",messageId:123}]);
    } finally {
      clearTimeout(timer!);
      finishMetric();
    }
  });
  it("reconciles existing requests with a bounded company scan and ignores foreign events", async () => {
    const f=fixture();
    const worker=createPendingInteractionNotifier(f.ctx,()=>rt);
    await worker.onEvent({...event,companyId:secondId});
    expect(f.get).not.toHaveBeenCalled();
    await worker.scan();
    expect(f.list).toHaveBeenCalledTimes(5);
    expect(f.fetch).toHaveBeenCalledTimes(1);
    expect(f.list).toHaveBeenCalledWith({companyId,status:"in_review",limit:25,offset:0});
  });
  it("discovers an existing pending interaction in backlog via scheduled reconciliation", async () => {
    const f=fixture();
    const backlog={...issue,status:"backlog"};
    f.get.mockResolvedValue(backlog);
    f.list.mockImplementation(async ({status})=>status === "backlog" ? [backlog] : []);
    await createPendingInteractionNotifier(f.ctx,()=>rt).scan();
    expect(f.list).toHaveBeenCalledWith({companyId,status:"backlog",limit:25,offset:0});
    expect(f.fetch).toHaveBeenCalledTimes(1);
    expect([...f.values.values()]).toEqual([{phase:"published",messageId:123}]);
  });
  it("retries explicit rate-limit rejection after cooldown and restart without duplicating successful delivery", async () => {
    vi.useFakeTimers();
    try {
      const f=fixture();
      const reject=()=>new Response(JSON.stringify({ok:false,error_code:429,parameters:{retry_after:180}}),{status:429});
      f.fetch.mockImplementationOnce(async()=>reject());
      const start=Date.now();
      await createPendingInteractionNotifier(f.ctx,()=>rt).onEvent(event);
      expect(f.fetch).toHaveBeenCalledTimes(1);
      expect([...f.values.values()]).toEqual([{phase:"retryable",retryAt:start+180_000}]);
      const restarted=createPendingInteractionNotifier(f.ctx,()=>rt);
      await vi.advanceTimersByTimeAsync(179_999);
      await restarted.scan();
      expect(f.fetch).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await restarted.scan();
      await restarted.onEvent(event);
      expect(f.fetch).toHaveBeenCalledTimes(2);
      expect([...f.values.values()]).toEqual([{phase:"published",messageId:123}]);
    } finally { vi.useRealTimers(); }
  });
  it("keeps explicitly rejected non-rate-limited sends retryable at the scheduled cadence", async () => {
    vi.useFakeTimers();
    try {
      const f=fixture();
      f.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ok:false,error_code:403}),{status:403}));
      const worker=createPendingInteractionNotifier(f.ctx,()=>rt);
      const start=Date.now();
      await worker.onEvent(event);
      await worker.onEvent(event);
      expect(f.fetch).toHaveBeenCalledTimes(1);
      expect([...f.values.values()]).toEqual([{phase:"retryable",retryAt:start+120_000}]);
      await vi.advanceTimersByTimeAsync(120_000);
      await worker.scan();
      expect(f.fetch).toHaveBeenCalledTimes(2);
      expect([...f.values.values()]).toEqual([{phase:"published",messageId:123}]);
    } finally { vi.useRealTimers(); }
  });
  it("holds a malformed success response instead of assuming Telegram rejected it", async () => {
    const f=fixture();
    f.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ok:true})));
    const worker=createPendingInteractionNotifier(f.ctx,()=>rt);
    await worker.onEvent(event);
    await worker.scan();
    expect(f.fetch).toHaveBeenCalledTimes(1);
    expect([...f.values.values()]).toEqual([{phase:"uncertain"}]);
  });
  it("reconciles linked approval events, does not send payload arguments, and holds uncertain delivery", async () => {
    const f=fixture();
    f.fetch.mockRejectedValueOnce(new Error("network timeout"));
    const worker=createPendingInteractionNotifier(f.ctx,()=>rt);
    await worker.onEvent({...event,eventType:"approval.created",payload:{issueIds:[issueId,issueId],secret:"PRIVATE"}});
    expect(f.fetch).toHaveBeenCalledTimes(1);
    await worker.onEvent(event);
    expect(f.fetch).toHaveBeenCalledTimes(1);
    expect([...f.values.values()]).toEqual([{phase:"uncertain"}]);
  });
});
