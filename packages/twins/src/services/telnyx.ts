// Telnyx Call Control v2 Digital Twin: stateful call legs, speak/hangup/bridge/record_start actions,
// telephony credentials + login tokens, recordings, AND real Ed25519 webhook signing & delivery
// (matching convex/lib/dialer/signature.ts verbatim — zero hardcoded key literals).
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { parseRequestBody, sendJson, type ParsedRequest, type TelnyxSeed, type TwinClock } from "../types.ts";

type CallLeg = {
  call_control_id: string;
  call_leg_id: string;
  to: string;
  from: string;
  connection_id: string;
  client_state: string;
  status: "initiated" | "answered" | "bridged" | "hung_up";
  recording: boolean;
  spoken: string[];
  bridgedWith?: string;
  createdAt: number;
};

type TelephonyCredential = {
  id: string;
  connection_id: string;
  name: string;
  sip_username: string;
  sip_password: string;
};

export class TelnyxTwin {
  apiKey: string | null = null;
  calls = new Map<string, CallLeg>();
  credentials = new Map<string, TelephonyCredential>();
  recordings = new Map<string, { downloadUrl: string; status: string }>();
  private readonly privateKey: KeyObject;
  readonly publicKeyBase64: string;
  private seq = 0;
  private clock: TwinClock;

  constructor(clock: TwinClock, seed?: TelnyxSeed) {
    this.clock = clock;
    // Generate an ephemeral Ed25519 keypair in memory (never stored on disk or in git).
    // Export SPKI DER base64 (44 bytes; convex/lib/dialer/signature.ts slices the 32-byte raw key).
    const pair = generateKeyPairSync("ed25519");
    this.privateKey = pair.privateKey;
    const spki = pair.publicKey.export({ type: "spki", format: "der" }) as Buffer;
    this.publicKeyBase64 = spki.subarray(spki.length - 32).toString("base64");
    this.reset(seed);
  }

  reset(seed?: TelnyxSeed) {
    this.seq = 0;
    this.apiKey = seed?.apiKey ?? null;
    this.calls.clear();
    this.credentials.clear();
    this.recordings.clear();
    for (const [id, rec] of Object.entries(seed?.recordings ?? {})) {
      this.recordings.set(id, { downloadUrl: rec.downloadUrl, status: rec.status ?? "completed" });
    }
  }

  private nextId(prefix: string) {
    this.seq += 1;
    return `${prefix}_twin_${this.seq}`;
  }

  /** Sign a Telnyx webhook payload with Ed25519 over `<timestamp>|<body>`. */
  signWebhook(body: string, timestamp = String(Math.floor(Date.now() / 1000))): { timestamp: string; signature: string } {
    const signature = sign(null, Buffer.from(`${timestamp}|${body}`, "utf8"), this.privateKey).toString("base64");
    return { timestamp, signature };
  }

  /** Deliver a real Ed25519-signed Telnyx webhook event to Canon's `/telnyx/webhook`. */
  async deliverWebhook(opts: {
    url: string;
    eventType: string;
    callControlId: string;
    clientState?: string;
    hangupCause?: string;
    recordingId?: string;
    transcript?: string;
    machineResult?: string;
    tamperSignature?: boolean;
  }) {
    const leg = this.calls.get(opts.callControlId);
    const clientState = opts.clientState ?? leg?.client_state ?? "";
    const payload = JSON.stringify({
      data: {
        event_type: opts.eventType,
        id: this.nextId("evt"),
        occurred_at: this.clock.nowIso(),
        payload: {
          call_control_id: opts.callControlId,
          call_leg_id: leg?.call_leg_id ?? opts.callControlId,
          client_state: clientState,
          ...(opts.hangupCause ? { hangup_cause: opts.hangupCause } : {}),
          ...(opts.recordingId ? { recording_id: opts.recordingId } : {}),
          ...(opts.transcript ? { transcription_data: { transcript: opts.transcript } } : {}),
          ...(opts.machineResult ? { result: opts.machineResult } : {}),
        },
      },
    });
    const { timestamp, signature } = this.signWebhook(payload);
    const sigHeader = opts.tamperSignature ? Buffer.alloc(64, 1).toString("base64") : signature;
    const response = await fetch(opts.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "telnyx-timestamp": timestamp,
        "telnyx-signature-ed25519": sigHeader,
      },
      body: payload,
    });
    return { status: response.status, body: await response.text() };
  }

  handle(req: ParsedRequest): number {
    const { method, path, raw, res } = req;
    const auth = req.headers.authorization ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!token || (this.apiKey && token !== this.apiKey)) {
      return sendJson(res, 401, { errors: [{ code: "10009", title: "Authentication failed" }] });
    }
    const body = parseRequestBody(raw, req.contentType);

    if (path === "/v2/calls" && method === "POST") {
      const id = this.nextId("v3:call");
      const leg: CallLeg = {
        call_control_id: id,
        call_leg_id: this.nextId("leg"),
        to: String(body.to ?? ""),
        from: String(body.from ?? ""),
        connection_id: String(body.connection_id ?? ""),
        client_state: String(body.client_state ?? ""),
        status: "initiated",
        recording: false,
        spoken: [],
        createdAt: this.clock.now(),
      };
      this.calls.set(id, leg);
      return sendJson(res, 200, { data: { call_control_id: leg.call_control_id, call_leg_id: leg.call_leg_id, is_alive: true } });
    }

    const actionMatch = /^\/v2\/calls\/([^/]+)\/actions\/(speak|hangup|bridge|record_start)$/.exec(path);
    if (actionMatch && method === "POST") {
      const legId = decodeURIComponent(actionMatch[1]!);
      const action = actionMatch[2]!;
      const leg = this.calls.get(legId);
      if (!leg) return sendJson(res, 422, { errors: [{ code: "90018", title: "Call has already ended" }] });
      if (action === "speak") leg.spoken.push(String(body.payload ?? ""));
      if (action === "hangup") leg.status = "hung_up";
      if (action === "bridge") {
        leg.status = "bridged";
        leg.bridgedWith = String(body.call_control_id ?? "");
      }
      if (action === "record_start") leg.recording = true;
      return sendJson(res, 200, { data: { result: "ok" } });
    }

    const recMatch = /^\/v2\/recordings\/([^/]+)$/.exec(path);
    if (recMatch && method === "GET") {
      const rec = this.recordings.get(decodeURIComponent(recMatch[1]!));
      if (!rec) return sendJson(res, 404, { errors: [{ code: "10005", title: "Resource not found" }] });
      return sendJson(res, 200, { data: { status: rec.status, download_urls: { mp3: rec.downloadUrl } } });
    }

    if (path === "/v2/telephony_credentials" && method === "POST") {
      const id = this.nextId("cred");
      const cred: TelephonyCredential = {
        id,
        connection_id: String(body.connection_id ?? ""),
        name: String(body.name ?? "rep"),
        sip_username: `twin_sip_${this.seq}`,
        sip_password: `twin_pw_${this.seq}`,
      };
      this.credentials.set(id, cred);
      return sendJson(res, 201, { data: cred });
    }
    const credToken = /^\/v2\/telephony_credentials\/([^/]+)\/token$/.exec(path);
    if (credToken && method === "POST") {
      const cred = this.credentials.get(decodeURIComponent(credToken[1]!));
      if (!cred) return sendJson(res, 404, { errors: [{ code: "10005", title: "Resource not found" }] });
      res.writeHead(201, { "content-type": "text/plain" });
      res.end(`twin.jwt.${cred.id}`);
      return 201;
    }
    const credDel = /^\/v2\/telephony_credentials\/([^/]+)$/.exec(path);
    if (credDel && method === "DELETE") {
      this.credentials.delete(decodeURIComponent(credDel[1]!));
      return sendJson(res, 200, { data: { result: "ok" } });
    }

    return sendJson(res, 404, { errors: [{ code: "10005", title: `Unknown Telnyx route ${method} ${path}` }] });
  }

  state() {
    return {
      publicKeyBase64: this.publicKeyBase64,
      calls: [...this.calls.values()],
      credentials: [...this.credentials.values()],
      recordings: Object.fromEntries(this.recordings.entries()),
    };
  }
}
