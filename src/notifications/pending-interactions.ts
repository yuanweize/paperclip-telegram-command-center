import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import { sendMessageWithOutcome } from "../telegram-api.js";
import { createDispatcher, isRoute, type Route, type Notice } from "./review-notifications.js";

type IssueRef = { id: string; companyId: string; identifier: string | null; hiddenAt?: unknown };
type InteractionRef = {
  id: string; companyId: string; issueId: string; kind: string; status: string;
  effectiveResolverPolicy?: string; addresseeAgentId?: string | null;
  addresseeUserId?: string | null; dismissedAt?: unknown;
};
type Runtime = { companyId: string; token: string; publicUrl: string; config: {
  notifyOnPendingInteractions: boolean; approvalsChatId: string; approvalsTopicId: string;
}};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const activeStatuses = ["in_review", "blocked", "in_progress", "todo", "backlog"] as const;
const humanKinds = new Set(["request_confirmation", "request_checkbox_confirmation", "ask_user_questions", "request_item_verdicts"]);
const PAGE_SIZE = 25;

export function pendingRoute(runtime: Runtime | null): Route | null {
  if (!runtime || runtime.config.notifyOnPendingInteractions !== true) return null;
  const configuredTopic = runtime.config.approvalsTopicId;
  if (typeof configuredTopic !== "string") return null;
  const raw = configuredTopic.trim();
  if (raw && !/^\d+$/.test(raw)) return null;
  const route = { enabled: true, companyId: runtime.companyId, chatId: runtime.config.approvalsChatId,
    topicId: raw ? Number(raw) : undefined, publicUrl: runtime.publicUrl };
  return isRoute(route) ? route : null;
}

export function preparePendingInteraction(route: Route, issue: IssueRef, interaction: InteractionRef): Notice | null {
  if (!isRoute(route) || issue.companyId !== route.companyId || interaction.companyId !== route.companyId ||
    interaction.issueId !== issue.id || !UUID.test(issue.id) || !UUID.test(interaction.id) ||
    issue.hiddenAt || interaction.dismissedAt || interaction.status !== "pending" ||
    !humanKinds.has(interaction.kind) || interaction.addresseeAgentId ||
    !(interaction.effectiveResolverPolicy === "human_only" || interaction.addresseeUserId) ||
    typeof issue.identifier !== "string" || !/^[A-Z][A-Z0-9]{0,15}-[0-9]+$/.test(issue.identifier)) return null;
  const prefix = issue.identifier.split("-")[0]!;
  return {
    key: [route.companyId, route.chatId, route.topicId ?? 0, issue.id, interaction.id, "pending-interaction"].join(":"),
    chatId: route.chatId, topicId: route.topicId,
    text: "Paperclip · Owner action required\n\n" + issue.identifier + "\n\nOpen the task to review the pending request. If formal board approval is required, review it before running the action.",
    link: new URL("/" + prefix + "/issues/" + issue.identifier, route.publicUrl).href,
  };
}

export function createPendingInteractionNotifier(ctx: Pick<PluginContext, "issues" | "state" | "http" | "logger" | "metrics">, runtime: () => Runtime | null) {
  const scope = (key: string) => ({ scopeKind: "company" as const, scopeId: key.split(":")[0]!, namespace: "pending-interaction-notices", stateKey: key });
  const dispatcher = createDispatcher({
    read: key => ctx.state.get(scope(key)),
    write: (key, value) => ctx.state.set(scope(key), value),
    send: async notice => {
      const current = runtime(), route = pendingRoute(current);
      if (!current || !route || route.companyId !== notice.key.split(":")[0] ||
          route.chatId !== notice.chatId || route.topicId !== notice.topicId ||
          new URL(notice.link).origin !== new URL(route.publicUrl).origin) return "not-attempted";
      const [, , , issueId, interactionId] = notice.key.split(":");
      let latest: Notice | null | undefined;
      try {
        const issue = await ctx.issues.get(issueId!, route.companyId);
        if (!issue) return "not-attempted";
        const interactions = await ctx.issues.listInteractions(issueId!, route.companyId);
        const interaction = interactions.find(item => item.id === interactionId);
        latest = interaction && preparePendingInteraction(route, issue, interaction);
      } catch {
        ctx.logger.warn("Pending interaction pre-send validation failed");
        return "not-attempted";
      }
      if (!latest || latest.key !== notice.key || runtime() !== current) return "not-attempted";
      return sendMessageWithOutcome(ctx as PluginContext, current.token, notice.chatId, latest.text, {
        messageThreadId: latest.topicId, inlineKeyboard: [[{ text: "Review in Paperclip", url: latest.link }]],
      });
    },
  });
  const inFlight = new Map<string, Promise<void>>();
  const offsets = new Map<string, number>();
  let scanning = false;

  async function reconcile(companyId: string, issueId: string) {
    const route = pendingRoute(runtime());
    if (!route || route.companyId !== companyId || !UUID.test(issueId)) return;
    const key = companyId + ":" + issueId;
    const existing = inFlight.get(key);
    if (existing) return existing;
    const work = (async () => {
      const issue = await ctx.issues.get(issueId, companyId);
      if (!issue || issue.companyId !== companyId || issue.hiddenAt) return;
      const interactions = await ctx.issues.listInteractions(issueId, companyId);
      for (const interaction of interactions) {
        const notice = preparePendingInteraction(route, issue, interaction);
        if (notice) await dispatcher(notice);
      }
    })().finally(() => inFlight.delete(key));
    inFlight.set(key, work);
    return work;
  }

  async function onEvent(event: PluginEvent) {
    const route = pendingRoute(runtime());
    if (!route || route.companyId !== event.companyId) return;
    const ids = event.eventType === "issue.updated" ? [event.entityId] :
      event.eventType === "approval.created" && event.payload && typeof event.payload === "object" &&
      Array.isArray((event.payload as {issueIds?: unknown}).issueIds) ?
        (event.payload as {issueIds: unknown[]}).issueIds.slice(0, 25) : [];
    for (const id of new Set(ids)) {
      if (typeof id !== "string" || !UUID.test(id)) continue;
      try { await reconcile(event.companyId, id); }
      catch { ctx.logger.warn("Pending interaction event reconciliation failed"); }
    }
  }

  async function scan() {
    const route = pendingRoute(runtime());
    if (!route || scanning) return;
    scanning = true;
    try {
      for (const status of activeStatuses) {
        if (pendingRoute(runtime())?.companyId !== route.companyId) break;
        const key = route.companyId + ":" + status;
        const offset = offsets.get(key) ?? 0;
        const issues = await ctx.issues.list({companyId: route.companyId, status, limit: PAGE_SIZE, offset});
        for (const issue of issues) {
          if (issue.companyId !== route.companyId) continue;
          try { await reconcile(route.companyId, issue.id); }
          catch { ctx.logger.warn("Pending interaction scan item failed"); }
        }
        offsets.set(key, issues.length < PAGE_SIZE ? 0 : offset + PAGE_SIZE);
      }
    } catch { ctx.logger.warn("Pending interaction scan failed"); }
    finally { scanning = false; }
  }

  return { onEvent, scan, reconcile };
}
