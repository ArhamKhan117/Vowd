// Browser client for the live Luma sync routes. The API key goes up once (connect) and never
// comes back; every other call reads or changes Vowd's own records.
import type { LumaConnectionDto, LumaEventsDto, LumaPanelDto } from "@/lib/shared/api";
import { request } from "./api";

const enc = encodeURIComponent;

export const lumaApi = {
  panel: (eventId: string, signal?: AbortSignal) => request<LumaPanelDto>(`/api/host/events/${enc(eventId)}/luma`, { signal }),
  connect: (apiKey: string, csrf: string) => request<{ connection: LumaConnectionDto }>("/api/host/luma", { method: "POST", body: { apiKey }, csrf }),
  disconnect: (csrf: string) => request<{ connection: null }>("/api/host/luma", { method: "DELETE", csrf }),
  events: (eventId: string, signal?: AbortSignal) => request<LumaEventsDto>(`/api/host/luma/events?eventId=${enc(eventId)}`, { signal }),
  link: (eventId: string, lumaEventId: string, csrf: string) =>
    request<LumaPanelDto>(`/api/host/events/${enc(eventId)}/luma`, { method: "POST", body: { lumaEventId }, csrf }),
  unlink: (eventId: string, csrf: string) => request<LumaPanelDto>(`/api/host/events/${enc(eventId)}/luma`, { method: "DELETE", csrf }),
  syncNow: (eventId: string, csrf: string) => request<LumaPanelDto>(`/api/host/events/${enc(eventId)}/luma/sync`, { method: "POST", csrf }),
};
