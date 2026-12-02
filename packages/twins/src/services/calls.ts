// Call Intelligence Digital Twins: Granola (notes, folders, transcript segments, incremental
// updated_after polling), Avoma (meetings, transcriptions, recordings), plus generic call-provider
// endpoints (Chorus, Fathom, and other configured call APIs).
import { sendJson, type CallsSeed, type GranolaNoteSeed, type ParsedRequest, type TwinClock } from "../types.ts";

type StoredGranolaNote = {
  id: string;
  title: string;
  folder_ids: string[];
  created_at: string;
  updated_at: string;
  owner: { name: string | null; email: string } | null;
  attendees: Array<{ name: string | null; email: string }>;
  calendar_event: { scheduled_start_time: string; scheduled_end_time: string; invitees: Array<{ name: string | null; email: string }> };
  summary_markdown: string | null;
  web_url: string;
  transcript: Array<{ source: "microphone" | "speaker"; text: string; start_timestamp: string; end_timestamp: string }>;
};

export class CallsTwin {
  granolaKey: string | null = null;
  granolaFolders: Array<{ id: string; name: string; parent_folder_id: string | null }> = [];
  granolaNotes: StoredGranolaNote[] = [];

  avomaKey: string | null = null;
  avomaMeetings: NonNullable<NonNullable<CallsSeed["avoma"]>["meetings"]> = [];

  providers: NonNullable<CallsSeed["providers"]> = {};
  private seq = 0;
  private clock: TwinClock;

  constructor(clock: TwinClock, seed?: CallsSeed) {
    this.clock = clock;
    this.reset(seed);
  }

  reset(seed?: CallsSeed) {
    this.seq = 0;
    this.granolaKey = seed?.granola?.apiKey ?? null;
    this.granolaFolders = (seed?.granola?.folders ?? [{ id: "fld_sales", name: "Sales Calls", parentId: null }]).map((f) => ({
      id: f.id,
      name: f.name,
      parent_folder_id: f.parentId ?? null,
    }));
    this.granolaNotes = [];
    for (const n of seed?.granola?.notes ?? []) this.addGranolaNote(n);

    this.avomaKey = seed?.avoma?.apiKey ?? null;
    this.avomaMeetings = [...(seed?.avoma?.meetings ?? [])];

    this.providers = {};
    for (const [name, cfg] of Object.entries(seed?.providers ?? {})) {
      this.providers[name] = { ...cfg, calls: [...(cfg.calls ?? [])] };
    }
  }

  addGranolaNote(n: GranolaNoteSeed): StoredGranolaNote {
    this.seq += 1;
    const id = n.id ?? `note_twin_${this.seq}`;
    const now = this.clock.now();
    const startIso = n.startAt ?? new Date(now - 30 * 60_000).toISOString();
    const endIso = n.endAt ?? new Date(now).toISOString();
    const updatedIso = n.updatedAt ?? new Date(this.clock.now()).toISOString();
    const startMs = Date.parse(startIso);
    const rec: StoredGranolaNote = {
      id,
      title: n.title,
      folder_ids: n.folderId ? [n.folderId] : ["fld_sales"],
      created_at: n.createdAt ?? startIso,
      updated_at: updatedIso,
      owner: n.owner ? { name: n.owner.name ?? null, email: n.owner.email } : { name: "Alex Demo", email: "demo@canoncrm.local" },
      attendees: (n.attendees ?? []).map((a) => ({ name: a.name ?? null, email: a.email })),
      calendar_event: {
        scheduled_start_time: startIso,
        scheduled_end_time: endIso,
        invitees: (n.attendees ?? []).map((a) => ({ name: a.name ?? null, email: a.email })),
      },
      summary_markdown: n.summary ?? null,
      web_url: n.webUrl ?? `https://app.granola.example/notes/${id}`,
      transcript: (n.transcript ?? []).map((seg, i) => ({
        source: seg.source,
        text: seg.text,
        start_timestamp: seg.startTimestamp ?? new Date(startMs + i * 15_000).toISOString(),
        end_timestamp: seg.endTimestamp ?? new Date(startMs + (i + 1) * 15_000).toISOString(),
      })),
    };
    const idx = this.granolaNotes.findIndex((x) => x.id === id);
    if (idx >= 0) this.granolaNotes[idx] = rec;
    else this.granolaNotes.push(rec);
    return rec;
  }

  handleGranola(req: ParsedRequest): number {
    const { method, path, url, res } = req;
    const auth = req.headers.authorization ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!token || (this.granolaKey && token !== this.granolaKey)) {
      return sendJson(res, 401, { error: "unauthorized" });
    }
    if (path === "/v1/folders" && method === "GET") {
      return sendJson(res, 200, { folders: this.granolaFolders, hasMore: false, cursor: null });
    }
    if (path === "/v1/notes" && method === "GET") {
      const updatedAfter = url.searchParams.get("updated_after");
      const afterMs = updatedAfter ? Date.parse(updatedAfter) : 0;
      const folderId = url.searchParams.get("folder_id");
      const pageSize = Math.max(1, Math.min(30, Number(url.searchParams.get("page_size") ?? 30)));
      const offset = Number(url.searchParams.get("cursor") ?? 0);
      const filtered = this.granolaNotes.filter(
        (n) => (!afterMs || Date.parse(n.updated_at) > afterMs) && (!folderId || n.folder_ids.includes(folderId)),
      );
      const page = filtered.slice(offset, offset + pageSize);
      const hasMore = offset + pageSize < filtered.length;
      return sendJson(res, 200, {
        notes: page.map((n) => ({ id: n.id, title: n.title, created_at: n.created_at, updated_at: n.updated_at })),
        hasMore,
        cursor: hasMore ? String(offset + pageSize) : null,
      });
    }
    const noteMatch = /^\/v1\/notes\/([^/]+)$/.exec(path);
    if (noteMatch && method === "GET") {
      const note = this.granolaNotes.find((n) => n.id === decodeURIComponent(noteMatch[1]!));
      if (!note) return sendJson(res, 404, { error: "not_found" });
      const includeTranscript = url.searchParams.get("include") === "transcript";
      return sendJson(res, 200, includeTranscript ? note : { ...note, transcript: undefined });
    }
    return sendJson(res, 404, { error: `Unknown Granola path ${method} ${path}` });
  }

  handleAvoma(req: ParsedRequest): number {
    const { method, path, res } = req;
    const auth = req.headers.authorization ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!token || (this.avomaKey && token !== this.avomaKey)) {
      return sendJson(res, 401, { detail: "Unauthorized" });
    }
    if ((path === "/v1/meetings/" || path === "/v1/meetings") && method === "GET") {
      return sendJson(res, 200, {
        results: this.avomaMeetings.map((m) => ({
          uuid: m.uuid,
          subject: m.subject,
          start_at: m.startAt ?? this.clock.nowIso(),
          duration: m.duration ?? 1800,
          attendees: m.attendees ?? [],
          transcript_ready: true,
          recording_uuid: m.recordingUrl ? `rec_${m.uuid}` : null,
        })),
        next: null,
      });
    }
    const trMatch = /^\/v1\/transcriptions\/([^/]+)\/?$/.exec(path);
    if (trMatch && method === "GET") {
      const m = this.avomaMeetings.find((x) => x.uuid === decodeURIComponent(trMatch[1]!));
      if (!m) return sendJson(res, 404, { detail: "Not found" });
      return sendJson(res, 200, {
        uuid: `tr_${m.uuid}`,
        meeting_uuid: m.uuid,
        speakers: m.speakers.map((s) => ({ id: s.id, email: s.email, name: s.name ?? null, is_rep: s.isRep })),
        transcript: m.transcript.map((seg, i) => ({
          speaker_id: seg.speakerId,
          transcript: seg.text,
          timestamps: seg.timestamps ?? [i * 10, i * 10 + 8],
        })),
      });
    }
    const recMatch = /^\/v1\/recordings\/([^/]+)\/?$/.exec(path);
    if (recMatch && method === "GET") {
      const id = decodeURIComponent(recMatch[1]!).replace(/^rec_/, "");
      const m = this.avomaMeetings.find((x) => x.uuid === id);
      if (!m) return sendJson(res, 404, { detail: "Not found" });
      return sendJson(res, 200, { meeting_uuid: m.uuid, audio_url: m.recordingUrl ?? null, video_url: null });
    }
    return sendJson(res, 404, { detail: `Unknown Avoma path ${method} ${path}` });
  }

  handleGenericProvider(provider: string, req: ParsedRequest): number {
    const { method, res } = req;
    const cfg = this.providers[provider] ?? { calls: [] };
    if (!req.headers.authorization) return sendJson(res, 401, { error: "unauthorized" });
    if (method === "GET") {
      return sendJson(res, 200, {
        calls: (cfg.calls ?? []).map((c) => ({
          id: c.id,
          title: c.title,
          startedAt: c.startedAt ?? this.clock.nowIso(),
          durationSeconds: c.durationSeconds ?? 1200,
          recordingUrl: c.recordingUrl,
          participants: c.participants ?? [],
          transcript: c.transcript,
        })),
      });
    }
    return sendJson(res, 404, { error: `Unknown ${provider} path` });
  }

  state() {
    return {
      granola: { folders: this.granolaFolders, notes: this.granolaNotes },
      avoma: { meetings: this.avomaMeetings },
      providers: this.providers,
    };
  }
}
