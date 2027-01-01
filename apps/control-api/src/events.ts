import type { Db } from "./db.ts";

export type CallEvent = {
  seq: number | null;
  tenantId: string;
  callId: string | null;
  type: string;
  data: Record<string, unknown>;
  createdAt: string;
};

type EventRow = { seq: string | number; tenant_id: string; call_id: string | null; type: string; data: Record<string, unknown>; created_at: Date | string };

const MAX_REPLAY = 500;

export const toEvent = (row: EventRow): CallEvent => ({
  seq: Number(row.seq),
  tenantId: row.tenant_id,
  callId: row.call_id,
  type: row.type,
  data: row.data,
  createdAt: new Date(row.created_at).toISOString(),
});

export function createEventLog(db: Db, now: () => Date) {
  const listeners = new Set<(event: CallEvent) => void>();
  const publish = (event: CallEvent) => {
    for (const listener of listeners) listener(event);
  };
  return {
    publish,
    async append(tenantId: string, callId: string | null, type: string, data: Record<string, unknown>): Promise<CallEvent> {
      const { rows } = await db.query<EventRow>(
        "INSERT INTO call_events (tenant_id, call_id, type, data, created_at) VALUES ($1, $2, $3, $4, $5) RETURNING *",
        [tenantId, callId, type, JSON.stringify(data), now().toISOString()],
      );
      const event = toEvent(rows[0]!);
      publish(event);
      return event;
    },
    async since(tenantId: string, seq: number): Promise<CallEvent[]> {
      const { rows } = await db.query<EventRow>("SELECT * FROM call_events WHERE tenant_id = $1 AND seq > $2 ORDER BY seq LIMIT $3", [
        tenantId,
        seq,
        MAX_REPLAY,
      ]);
      return rows.map(toEvent);
    },
    subscribe(tenantId: string, listener: (event: CallEvent) => void): () => void {
      const scoped = (event: CallEvent) => {
        if (event.tenantId === tenantId) listener(event);
      };
      listeners.add(scoped);
      return () => void listeners.delete(scoped);
    },
  };
}

export type EventLog = ReturnType<typeof createEventLog>;
