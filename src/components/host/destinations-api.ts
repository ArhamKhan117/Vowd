// Browser client for forfeit destinations: named receiving nodes a host registers for kept
// bonds. The access token goes up once (add) and never comes back.
import type { AddDestinationRequest, DestinationDto, HostDto, NodeTestResult } from "@/lib/shared/api";
import { request } from "./api";

const enc = encodeURIComponent;

export interface DestinationsList {
  destinations: DestinationDto[];
  defaultDestinationId: string | null;
}

export const destinationsApi = {
  list: (signal?: AbortSignal) => request<DestinationsList>("/api/host/destinations", { signal }),
  add: (input: AddDestinationRequest, csrf: string) =>
    request<{ result: NodeTestResult & { hubChannelReady?: boolean }; destination: DestinationDto | null }>("/api/host/destinations", { method: "POST", body: input, csrf }),
  setDefault: (destinationId: string | null, csrf: string) => request<{ host: HostDto }>("/api/host/destinations", { method: "PATCH", body: { destinationId }, csrf }),
  remove: (id: string, csrf: string) => request<{ ok: true }>(`/api/host/destinations/${enc(id)}`, { method: "DELETE", csrf }),
};
