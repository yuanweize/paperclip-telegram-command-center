import type { PluginContext } from "@paperclipai/plugin-sdk";
import { METRIC_NAMES } from "./constants.js";

const TELEGRAM_API = "https://api.telegram.org";

type InlineButton = {
  text: string;
  callback_data?: string;
  url?: string;
};

type InlineKeyboard = InlineButton[][];

export type SendMessageOptions = {
  parseMode?: "MarkdownV2" | "HTML";
  replyToMessageId?: number;
  messageThreadId?: number;
  inlineKeyboard?: InlineKeyboard;
  disableNotification?: boolean;
};

type SendOutcome = number | null | { retryAfterMs: number };

export async function sendMessage(
  ctx: PluginContext,
  token: string,
  chatId: string,
  text: string,
  options: SendMessageOptions = {},
): Promise<number | null> {
  const outcome = await sendMessageOutcome(ctx, token, chatId, text, options, true);
  return typeof outcome === "number" ? outcome : null;
}

// Durable notifications retry on a subsequent reconciliation, not while holding
// the worker's dispatch queue. A null result never proves non-delivery.
export function sendMessageWithOutcome(
  ctx: PluginContext,
  token: string,
  chatId: string,
  text: string,
  options: SendMessageOptions = {},
): Promise<SendOutcome> {
  return sendMessageOutcome(ctx, token, chatId, text, options, false);
}

async function sendMessageOutcome(
  ctx: PluginContext,
  token: string,
  chatId: string,
  text: string,
  options: SendMessageOptions,
  retryLocally: boolean,
): Promise<SendOutcome> {
  // Metrics are observational; an unavailable metrics service must not
  // turn a confirmed Telegram delivery into an ambiguous result or
  // hold the serial notification dispatch queue.
  const recordMetric = async (name: string) => {
    try { await ctx.metrics.write(name, 1); }
    catch {
      // Logging is observational too; avoid rejecting this background task.
      try { ctx.logger.warn("Telegram send metric unavailable"); } catch { /* no-op */ }
    }
  };
  const body: Record<string, unknown> = {
    chat_id: chatId,
    text,
  };

  if (options.parseMode) body.parse_mode = options.parseMode;
  if (options.replyToMessageId) body.reply_to_message_id = options.replyToMessageId;
  if (options.messageThreadId) body.message_thread_id = options.messageThreadId;
  if (options.disableNotification) body.disable_notification = true;

  if (options.inlineKeyboard) {
    body.reply_markup = {
      inline_keyboard: options.inlineKeyboard,
    };
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await ctx.http.fetch(`${TELEGRAM_API}/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

      const data = (await res.json()) as {
        ok: boolean;
        result?: { message_id: number };
        description?: string;
        parameters?: { retry_after?: number };
      };

      if (data.ok === false) {
        const retryAfter = data.parameters?.retry_after ?? 0;
        const wait = Number.isSafeInteger(retryAfter) && retryAfter > 0 && retryAfter <= 2_147_483
          ? retryAfter * 1000 : 0;
        if (retryLocally && wait > 0 && attempt < 2) {
          ctx.logger.warn("Telegram rate limited, retrying", { retryAfter, attempt });
          await new Promise((r) => setTimeout(r, wait));
          continue;
        }

        if (retryLocally && options.parseMode === "MarkdownV2") {
          ctx.logger.warn("MarkdownV2 send failed, retrying as plain text", {
            error: data.description,
          });
          return sendMessageOutcome(ctx, token, chatId, stripMarkdown(text), {
            ...options,
            parseMode: undefined,
          }, true);
        }
        ctx.logger.error("Telegram sendMessage failed", { error: data.description });
        void recordMetric(METRIC_NAMES.failed);
        return { retryAfterMs: wait };
      }

      const messageId = data.result?.message_id;
      if (data.ok !== true || typeof messageId !== "number" || !Number.isSafeInteger(messageId) || messageId <= 0) {
        void recordMetric(METRIC_NAMES.failed);
        return null;
      }
      void recordMetric(METRIC_NAMES.sent);
      return messageId;
    } catch (err) {
      ctx.logger.error("Telegram API error", { error: String(err) });
      void recordMetric(METRIC_NAMES.failed);
      return null;
    }
  }
  return null;
}

export async function editMessage(
  ctx: PluginContext,
  token: string,
  chatId: string,
  messageId: number,
  text: string,
  options: { parseMode?: "MarkdownV2" | "HTML"; inlineKeyboard?: InlineKeyboard } = {},
): Promise<boolean> {
  const body: Record<string, unknown> = {
    chat_id: chatId,
    message_id: messageId,
    text,
  };

  if (options.parseMode) body.parse_mode = options.parseMode;
  if (options.inlineKeyboard) {
    body.reply_markup = { inline_keyboard: options.inlineKeyboard };
  } else {
    body.reply_markup = { inline_keyboard: [] };
  }

  try {
    const res = await ctx.http.fetch(`${TELEGRAM_API}/bot${token}/editMessageText`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = (await res.json()) as { ok: boolean };
    return data.ok;
  } catch (err) {
    ctx.logger.error("Telegram editMessage failed", { error: String(err) });
    return false;
  }
}

export async function answerCallbackQuery(
  ctx: PluginContext,
  token: string,
  callbackQueryId: string,
  text: string,
): Promise<void> {
  try {
    const res = await ctx.http.fetch(`${TELEGRAM_API}/bot${token}/answerCallbackQuery`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        callback_query_id: callbackQueryId,
        text,
      }),
    });
    const data = (await res.json()) as { ok: boolean; description?: string; error_code?: number };
    if (!data.ok) {
      ctx.logger.error("Telegram answerCallbackQuery rejected", {
        callbackQueryId,
        error_code: data.error_code,
        description: data.description,
      });
    }
  } catch (err) {
    ctx.logger.error("Telegram answerCallbackQuery failed", { error: String(err) });
  }
}

export async function setMyCommands(
  ctx: PluginContext,
  token: string,
  commands: Array<{ command: string; description: string }>,
): Promise<boolean> {
  try {
    const res = await ctx.http.fetch(`${TELEGRAM_API}/bot${token}/setMyCommands`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ commands }),
    });
    const data = (await res.json()) as { ok: boolean };
    return data.ok;
  } catch (err) {
    ctx.logger.error("Telegram setMyCommands failed", { error: String(err) });
    return false;
  }
}

export async function sendChatAction(
  ctx: PluginContext,
  token: string,
  chatId: string,
  action: "typing" = "typing",
): Promise<void> {
  try {
    await ctx.http.fetch(`${TELEGRAM_API}/bot${token}/sendChatAction`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, action }),
    });
  } catch {
    // Typing indicator failures are non-critical
  }
}

/**
 * Check if a chat is a forum (has topics enabled).
 * Caches the result per chatId for the lifetime of the process.
 */
const forumCache = new Map<string, boolean>();

export async function isForum(
  ctx: PluginContext,
  token: string,
  chatId: string,
): Promise<boolean> {
  const cached = forumCache.get(chatId);
  if (cached !== undefined) return cached;

  try {
    const res = await ctx.http.fetch(`${TELEGRAM_API}/bot${token}/getChat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId }),
    });
    const data = (await res.json()) as { ok: boolean; result?: { is_forum?: boolean } };
    const result = data.ok && data.result?.is_forum === true;
    forumCache.set(chatId, result);
    return result;
  } catch {
    return false;
  }
}

/** General topic thread ID for forum groups. */
export const GENERAL_TOPIC_THREAD_ID = 1;

// MarkdownV2 requires escaping these characters
const MD_ESCAPE_CHARS = /([_*\[\]()~`>#+\-=|{}.!\\])/g;

export function escapeMarkdownV2(text: string): string {
  return text.replace(MD_ESCAPE_CHARS, "\\$1");
}

export function truncateAtWord(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  const truncated = text.slice(0, maxLen);
  const lastSpace = truncated.lastIndexOf(" ");
  return (lastSpace > maxLen * 0.7 ? truncated.slice(0, lastSpace) : truncated) + "...";
}

function stripMarkdown(text: string): string {
  return text
    .replace(/\\([_*\[\]()~`>#+\-=|{}.!\\])/g, "$1")
    .replace(/[*_`~]/g, "");
}
