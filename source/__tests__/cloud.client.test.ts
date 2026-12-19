import { describe, it, expect, vi } from "vitest";
import { CloudApiError, CloudClient, cloudEndpoint, parseSseStream, type CloudSessionEvent } from "../cloud/client.js";

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let idx = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx < chunks.length) {
        controller.enqueue(encoder.encode(chunks[idx++]!));
      } else {
        controller.close();
      }
    },
  });
}

describe("cloudEndpoint", () => {
  it("resolves /api/v1 paths over HTTPS and loopback HTTP", () => {
    expect(cloudEndpoint("https://cloud.agav.dev", "api/v1/projects").href).toBe(
      "https://cloud.agav.dev/api/v1/projects",
    );
    expect(cloudEndpoint("http://127.0.0.1:8787/base/", "/api/v1/projects").href).toBe(
      "http://127.0.0.1:8787/base/api/v1/projects",
    );
  });

  it("rejects insecure non-loopback HTTP and embedded credentials", () => {
    expect(() => cloudEndpoint("http://cloud.agav.dev", "api/v1/projects")).toThrow();
    expect(() => cloudEndpoint("https://user:pass@cloud.agav.dev", "api/v1/projects")).toThrow();
  });
});

describe("parseSseStream", () => {
  it("reassembles events split across arbitrary chunks and CRLF delimiters", async () => {
    const events: CloudSessionEvent[] = [];
    const e1 = JSON.stringify({ id: "1", session_id: "s", run_id: "r", seq: 1, event_type: "assistant.delta", payload: { delta: "Hi " }, created_at: "2026-01-01T00:00:00Z" });
    const e2 = JSON.stringify({ id: "2", session_id: "s", run_id: "r", seq: 2, event_type: "run.completed", payload: { output_text: "Hi !" }, created_at: "2026-01-01T00:00:01Z" });

    await parseSseStream(
      streamOf([
        `id: 1\nevent: assistant.delta\nda`,
        `ta: ${e1}\n\nid: 2\r\nevent: run.completed\r\ndata: ${e2}\r\n\r\n`,
      ]),
      (ev) => { events.push(ev); },
    );

    expect(events.map((e) => e.event_type)).toEqual(["assistant.delta", "run.completed"]);
    expect(events[0]!.payload).toEqual({ delta: "Hi " });
  });
});

describe("CloudClient", () => {
  it("sends Bearer auth, redirect:error, and streams SSE with X-Run-ID", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fakeFetch: typeof fetch = vi.fn(async (input, init = {}) => {
      const url = typeof input === "string" ? input : input.toString();
      seen.push({ url, init });
      if (url.endsWith("/api/v1/projects")) {
        return new Response(JSON.stringify({ projects: [{ id: "p1", org_id: "o1", slug: "demo", name: "Demo", status: "active", created_at: "", updated_at: "" }] }), { status: 200 });
      }
      if (url.endsWith("/messages")) {
        const frame = JSON.stringify({ id: "e1", session_id: "s1", run_id: "r1", seq: 1, event_type: "assistant.delta", payload: { delta: "ok" }, created_at: "" });
        return new Response(streamOf([`id: 1\nevent: assistant.delta\ndata: ${frame}\n\n`]), {
          status: 200,
          headers: { "content-type": "text/event-stream", "x-run-id": "r1" },
        });
      }
      return new Response(JSON.stringify({ error: "Not found." }), { status: 404 });
    });

    const client = new CloudClient({
      serverUrl: "http://127.0.0.1:8787",
      token: "tok-123",
      fetchImpl: fakeFetch,
    });

    const projects = await client.listProjects();
    expect(projects).toHaveLength(1);
    expect(projects[0]!.slug).toBe("demo");
    expect((seen[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer tok-123");
    expect(seen[0]!.init.redirect).toBe("error");

    const received: CloudSessionEvent[] = [];
    const { runId } = await client.streamMessage("p1", "s1", "hello", (ev) => { received.push(ev); });
    expect(runId).toBe("r1");
    expect(received).toHaveLength(1);
    expect(received[0]!.payload).toEqual({ delta: "ok" });

    await expect(client.getWorkspaceDiff("p1", "missing")).rejects.toMatchObject({
      name: "CloudApiError",
      status: 404,
      message: "Not found.",
    });
  });

  it("wraps network errors in CloudApiError without leaking the bearer token", async () => {
    const client = new CloudClient({
      serverUrl: "https://cloud.agav.dev",
      token: "super-secret-jwt",
      fetchImpl: vi.fn(async () => { throw new TypeError("fetch failed super-secret-jwt"); }),
    });
    await expect(client.listProjects()).rejects.toSatisfy((err: unknown) => {
      return err instanceof CloudApiError && !err.message.includes("super-secret-jwt");
    });
  });
});
