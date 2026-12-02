// Slack Digital Twin: stateful Web API (/api/*) AND Incoming Webhooks (/services/*) sharing one
// channel + message store. A message posted through either `chat.postMessage` or an incoming webhook
// immediately appears in `conversations.history` and `search.messages`.
import { parseRequestBody, sendJson, sendText, type ParsedRequest, type SlackSeed, type TwinClock } from "../types.ts";

export type SlackChannel = { id: string; name: string };
export type SlackMessage = {
  channel: string;
  ts: string;
  text: string;
  user: string;
  thread_ts?: string;
  reactions: Array<{ name: string; users: string[] }>;
  viaWebhook?: string;
};
export type SlackUser = { id: string; name: string; real_name: string; profile: { email?: string } };

export class SlackTwin {
  channels: SlackChannel[] = [];
  messages: SlackMessage[] = [];
  users: SlackUser[] = [];
  private clock: TwinClock;

  constructor(clock: TwinClock, seed?: SlackSeed) {
    this.clock = clock;
    this.reset(seed);
  }

  reset(seed?: SlackSeed) {
    this.channels = (seed?.channels ?? [{ id: "C_GENERAL", name: "general" }, { id: "C_WEBHOOKS", name: "webhooks" }]).map((c) =>
      typeof c === "string" ? { id: c, name: c.toLowerCase().replace(/^c_/, "") } : c,
    );
    this.users = (seed?.users ?? [{ id: "U_CANON", name: "canon-bot", realName: "Canon Bot", email: "bot@twin.example" }]).map((u) => ({
      id: u.id,
      name: u.name,
      real_name: u.realName ?? u.name,
      profile: { ...(u.email ? { email: u.email } : {}) },
    }));
    this.messages = (seed?.messages ?? []).map((m) => ({
      channel: m.channel,
      ts: m.ts ?? (this.clock.now() / 1000).toFixed(6),
      text: m.text,
      user: m.user ?? "U_CANON",
      ...(m.threadTs ? { thread_ts: m.threadTs } : {}),
      reactions: [],
    }));
  }

  private ensureChannel(id: string) {
    if (!this.channels.some((c) => c.id === id)) {
      this.channels.push({ id, name: id.toLowerCase().replace(/^c_/, "") });
    }
  }

  handle(req: ParsedRequest): number {
    const { method, path, url, raw, res } = req;
    const body = parseRequestBody(raw, req.contentType);

    // Incoming Webhooks: https://hooks.slack.com/services/T.../B.../secret -> /slack/services/...
    if (path.startsWith("/services/") && method === "POST") {
      const text = typeof body.text === "string" ? body.text : "";
      if (!text) return sendText(res, 400, "no_text");
      const channel = typeof body.channel === "string" && body.channel ? body.channel : "C_WEBHOOKS";
      this.ensureChannel(channel);
      const ts = (this.clock.now() / 1000).toFixed(6);
      this.messages.push({ channel, ts, text, user: "U_CANON", reactions: [], viaWebhook: path });
      return sendText(res, 200, "ok");
    }

    // Slack Web API (/api/<method>)
    if (!req.headers.authorization?.startsWith("Bearer ")) {
      return sendJson(res, 200, { ok: false, error: "not_authed" });
    }
    const apiMethod = path.replace(/^\/api\//, "");
    const arg = (k: string) => String(body[k] ?? url.searchParams.get(k) ?? "");

    switch (apiMethod) {
      case "auth.test":
        return sendJson(res, 200, { ok: true, team: "Twin", user: "canon-bot", team_id: "T_TWIN", user_id: "U_CANON" });

      case "conversations.list":
        return sendJson(res, 200, { ok: true, channels: this.channels.map((c) => ({ ...c, is_channel: true })) });

      case "conversations.create": {
        const name = arg("name").trim();
        if (!name) return sendJson(res, 200, { ok: false, error: "invalid_name" });
        const id = `C_${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
        const ch = { id, name };
        this.channels.push(ch);
        return sendJson(res, 200, { ok: true, channel: ch });
      }

      case "chat.postMessage": {
        const channel = arg("channel");
        if (!channel) return sendJson(res, 200, { ok: false, error: "channel_not_found" });
        this.ensureChannel(channel);
        const ts = (this.clock.now() / 1000).toFixed(6);
        const threadTs = arg("thread_ts") || undefined;
        const message: SlackMessage = {
          channel,
          ts,
          text: arg("text"),
          user: "U_CANON",
          ...(threadTs ? { thread_ts: threadTs } : {}),
          reactions: [],
        };
        this.messages.push(message);
        return sendJson(res, 200, { ok: true, channel, ts, message: { type: "message", ...message } });
      }

      case "chat.update": {
        const channel = arg("channel");
        const ts = arg("ts");
        const msg = this.messages.find((m) => m.channel === channel && m.ts === ts);
        if (!msg) return sendJson(res, 200, { ok: false, error: "message_not_found" });
        msg.text = arg("text");
        return sendJson(res, 200, { ok: true, channel, ts, text: msg.text });
      }

      case "chat.delete": {
        const channel = arg("channel");
        const ts = arg("ts");
        const idx = this.messages.findIndex((m) => m.channel === channel && m.ts === ts);
        if (idx < 0) return sendJson(res, 200, { ok: false, error: "message_not_found" });
        this.messages.splice(idx, 1);
        return sendJson(res, 200, { ok: true, channel, ts });
      }

      case "conversations.history": {
        const channel = arg("channel");
        const limit = Number(arg("limit") || 100);
        const messages = this.messages
          .filter((m) => m.channel === channel)
          .slice()
          .reverse()
          .slice(0, limit)
          .map((m) => ({ type: "message", ...m }));
        return sendJson(res, 200, { ok: true, messages, has_more: false });
      }

      case "conversations.replies": {
        const channel = arg("channel");
        const ts = arg("ts");
        const messages = this.messages
          .filter((m) => m.channel === channel && (m.ts === ts || m.thread_ts === ts))
          .map((m) => ({ type: "message", ...m }));
        return sendJson(res, 200, { ok: true, messages, has_more: false });
      }

      case "search.messages": {
        const q = arg("query").toLowerCase();
        const matches = this.messages
          .filter((m) => m.text.toLowerCase().includes(q))
          .map((m) => ({
            type: "message",
            ...m,
            channel: { id: m.channel, name: this.channels.find((c) => c.id === m.channel)?.name ?? m.channel },
          }));
        return sendJson(res, 200, { ok: true, query: q, messages: { total: matches.length, matches } });
      }

      case "reactions.add": {
        const channel = arg("channel");
        const ts = arg("timestamp");
        const name = arg("name");
        const msg = this.messages.find((m) => m.channel === channel && m.ts === ts);
        if (!msg) return sendJson(res, 200, { ok: false, error: "message_not_found" });
        const existing = msg.reactions.find((r) => r.name === name);
        if (existing) {
          if (!existing.users.includes("U_CANON")) existing.users.push("U_CANON");
        } else {
          msg.reactions.push({ name, users: ["U_CANON"] });
        }
        return sendJson(res, 200, { ok: true });
      }

      case "users.list":
        return sendJson(res, 200, { ok: true, members: this.users });

      case "users.info": {
        const u = this.users.find((x) => x.id === arg("user"));
        return u ? sendJson(res, 200, { ok: true, user: u }) : sendJson(res, 200, { ok: false, error: "user_not_found" });
      }

      default:
        return sendJson(res, 200, { ok: false, error: "unknown_method" });
    }
  }

  state() {
    return { channels: this.channels, messages: this.messages, users: this.users };
  }
}
