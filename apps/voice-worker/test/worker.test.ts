import assert from "node:assert/strict";
import { test } from "node:test";
import { isAgent } from "@livekit/agents";
import { ControlApi, ControlError } from "../src/control.ts";

test("the control client sends the worker secret and keeps the server's error code", async () => {
  let auth = "";
  const api = new ControlApi("http://control", "secret-123", (async (_url: string, init: RequestInit) => {
    auth = String((init.headers as Record<string, string>).authorization);
    return new Response(JSON.stringify({ error: { code: "pin_required", message: "PIN first" } }), { status: 403 });
  }) as typeof fetch);
  const error = await api.tool("c1", "calendar_list", {}).catch((caught) => caught);
  assert.ok(error instanceof ControlError);
  assert.equal(error.code, "pin_required");
  assert.equal(auth, "Bearer secret-123");
});

test("the agent module loads with the native LiveKit binding and the Gemini plugin", async () => {
  const module = await import("../src/main.ts");
  assert.ok(isAgent(module.default));
});
