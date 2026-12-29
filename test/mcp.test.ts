import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import type { FetchLike } from "@modelcontextprotocol/client";
import { directSandbox } from "@fungi.computer/mycelium/testing";
import {
  Mycelium,
  type ModuleRegistration,
  type MyceliumJsonValue,
} from "@fungi.computer/mycelium";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  Knapsack,
  McpServerUnavailableError,
  type McpServerConnection,
} from "../src/index.js";

const token = "fixture-bearer-0123456789abcdef"; //gitleaks:allow

/** A real SDK MCP server: one read tool, one write tool, one awkward name. */
function fixtureServer() {
  const calls: unknown[] = [];
  const server = new McpServer({ name: "fixture", version: "1" });
  server.registerTool(
    "add",
    {
      description: "Add two numbers.",
      inputSchema: z.object({ a: z.number(), b: z.number() }),
      outputSchema: z.object({ sum: z.number() }),
      annotations: { readOnlyHint: true },
    },
    ({ a, b }) => {
      calls.push({ a, b });
      return {
        content: [{ type: "text", text: String(a + b) }],
        structuredContent: { sum: a + b },
      };
    },
  );
  server.registerTool(
    "create-note",
    {
      description: "Create a note.",
      inputSchema: z.object({ text: z.string() }),
    },
    ({ text }) => {
      calls.push({ text });
      return { content: [{ type: "text", text: `saved ${text}` }] };
    },
  );
  server.registerTool(
    "fail",
    { description: "Always fails.", inputSchema: z.object({}) },
    () => ({ isError: true, content: [{ type: "text", text: "nope" }] }),
  );
  server.registerTool(
    "screenshot",
    {
      description: "Take pictures.",
      inputSchema: z.object({ data: z.string(), structured: z.boolean() }),
    },
    ({ data, structured }) => {
      const content = [
        { type: "text" as const, text: "the page" },
        {
          type: "image" as const,
          mimeType: "image/png",
          data,
        },
        {
          type: "image" as const,
          mimeType: "image/svg+xml",
          data: "PHN2Zy8+",
        },
      ];
      return structured
        ? { content, structuredContent: { title: "Home" } }
        : { content };
    },
  );
  return { server, calls };
}

/** Route the SDK transport's requests to in-process MCP handlers by host. */
function fixtureFetch() {
  const { server, calls } = fixtureServer();
  const open = createMcpHandler(() => server);
  const guarded = createMcpHandler(() => fixtureServer().server);
  const authorizations: (string | null)[] = [];
  const fetch: FetchLike = async (url, init) => {
    const request = new Request(url, init);
    const host = new URL(request.url).host;
    if (host === "open.test") return open.fetch(request);
    if (host === "guarded.test") {
      const authorization = request.headers.get("authorization");
      authorizations.push(authorization);
      if (authorization !== `Bearer ${token}`)
        return new Response(JSON.stringify({ error: "unauthorized" }), {
          status: 401,
          headers: { "www-authenticate": "Bearer" },
        });
      return guarded.fetch(request);
    }
    return Promise.reject(new TypeError("fetch failed"));
  };
  return { fetch, calls, authorizations };
}

function servers(...list: McpServerConnection[]) {
  return () => Promise.resolve({ version: "v1", servers: list });
}

const openServer: McpServerConnection = {
  id: "mcp-open",
  name: "notes",
  url: new URL("https://open.test/mcp"),
};

async function acquireModules(
  list: McpServerConnection[],
  fetch: FetchLike,
  unavailable: McpServerUnavailableError[] = [],
) {
  const source = Knapsack.mcpServers({
    id: "agent-mcp",
    read: servers(...list),
    subscribe: () => () => undefined,
    onUnavailable: (error) => unavailable.push(error),
    fetch,
  });
  return source.acquire({
    signal: new AbortController().signal,
    invalidate: () => undefined,
  });
}

/** Run one execute through Mycelium, calling the server module's operation. */
async function call(
  modules: readonly ModuleRegistration[],
  operation: string,
  input: MyceliumJsonValue,
): Promise<MyceliumJsonValue> {
  return (await callShowing(modules, operation, input)).value;
}

/** The value the guest gets, and the images the model gets beside it. */
async function callShowing(
  modules: readonly ModuleRegistration[],
  operation: string,
  input: MyceliumJsonValue,
) {
  let value: MyceliumJsonValue = null;
  const runtime = await Mycelium.make({
    modules,
    sandbox: directSandbox(async (bindings) => {
      const binding = Object.values(bindings)
        .map((operations) => operations[operation])
        .find((candidate) => candidate !== undefined);
      if (binding === undefined) throw new Error(`No ${operation} binding`);
      value = await binding(input);
      return null;
    }),
  });
  const lease = await runtime.acquire();
  try {
    const prepared = await Effect.runPromise(
      lease.executeTool.prepare({
        type: "toolCall",
        id: "call",
        name: "execute",
        arguments: { code: `return mcp.${operation}(input)` },
      }),
    );
    const events = await Effect.runPromise(
      Stream.runCollect(prepared.execute()),
    );
    const failed = JSON.stringify(events).includes('"isError":true');
    if (failed) throw new Error(`execute failed: ${JSON.stringify(events)}`);
    const images = events.flatMap((event) =>
      event.type === "result"
        ? event.result.content.filter((part) => part.type === "image")
        : [],
    );
    return { value, images };
  } finally {
    await lease.release();
    await runtime.close();
  }
}

/** Every MCP result says the server wrote it. */
const outside = <Value>(value: Value) => ({
  textSource: "third_party",
  value,
});

describe("Knapsack.mcpServers", () => {
  it("lists a no-auth server's tools and calls them from codemode", async () => {
    const { fetch, calls } = fixtureFetch();
    const acquired = await acquireModules([openServer], fetch);
    try {
      expect(acquired.snapshot.version).toMatch(/^mcp-[0-9a-f]{64}$/u);
      expect(acquired.snapshot.modules).toHaveLength(1);
      const runtime = await Mycelium.make({
        modules: acquired.snapshot.modules,
        sandbox: directSandbox(() => Promise.resolve(null)),
      });
      const lease = await runtime.acquire();
      try {
        const types = lease.catalog.describe({ path: "mcp.notes.add" }).types;
        expect(types).toContain("a: number");
        expect(types).toContain("b: number");
        expect(
          lease.catalog.describe({ path: "mcp.notes.create_note" }).types,
        ).toContain("text: string");
      } finally {
        await lease.release();
        await runtime.close();
      }

      const sum = await call(acquired.snapshot.modules, "add", { a: 2, b: 3 });
      expect(sum).toEqual(outside({ sum: 5 }));
      const note = await call(acquired.snapshot.modules, "create_note", {
        text: "hi",
      });
      expect(note).toEqual(
        outside({
          isError: false,
          content: [{ type: "text", text: "saved hi" }],
        }),
      );
      const failed = await call(acquired.snapshot.modules, "fail", {});
      expect(failed).toEqual(
        outside({
          isError: true,
          content: [{ type: "text", text: "nope" }],
        }),
      );
      expect(calls).toEqual([{ a: 2, b: 3 }, { text: "hi" }]);
    } finally {
      await acquired.release();
    }
  });

  it("shows the model a tool's pictures and keeps their bytes out of the value", async () => {
    const { fetch } = fixtureFetch();
    const acquired = await acquireModules([openServer], fetch);
    const shoot = (data: string, structured: boolean) =>
      callShowing(acquired.snapshot.modules, "screenshot", {
        data,
        structured,
      });
    const png = (characters: number) => "iVBORw0KGgoA".padEnd(characters, "A");
    const shown = { ref: "img_0", mimeType: "image/png", bytes: 300_000 };
    const drawing = {
      type: "image",
      mimeType: "image/svg+xml",
      bytes: 6,
      note: "Not shown: the data is not a PNG, JPEG, GIF or WebP image.",
    };
    const picture = {
      type: "image",
      mimeType: "image/png",
      data: png(400_000),
    };
    try {
      expect(await shoot(png(400_000), false)).toEqual({
        value: outside({
          isError: false,
          content: [
            { type: "text", text: "the page" },
            { type: "image", ...shown },
            drawing,
          ],
        }),
        images: [picture],
      });
      expect(await shoot(png(400_000), true)).toEqual({
        value: outside({
          isError: false,
          content: [
            { type: "text", text: "the page" },
            { type: "image", ...shown },
            drawing,
          ],
          structuredContent: { title: "Home" },
        }),
        images: [picture],
      });
      // The tool already ran: a picture that does not fit costs only itself.
      const heavy = await shoot(png(4_000_000), false);
      expect(heavy.images).toEqual([]);
      expect(heavy.value).toMatchObject(
        outside({
          content: [
            { type: "text", text: "the page" },
            { mimeType: "image/png", bytes: 3_000_000 },
            drawing,
          ],
        }),
      );
      expect(JSON.stringify(heavy.value)).toContain("Not shown:");
      expect(JSON.stringify(heavy.value).length).toBeLessThan(1_000);
      // The bytes decide: a JPEG labelled as PNG is shown as what it is.
      const jpeg = "/9j/4AAQSkZJRgABAQAA";
      const wrapped = `${jpeg.slice(0, 7)}\r\n${jpeg.slice(7)}\n`;
      for (const data of [jpeg, wrapped])
        expect((await shoot(data, false)).images).toEqual([
          { type: "image", mimeType: "image/jpeg", data: jpeg },
        ]);
      // An error page or nothing at all would break the chat for good.
      for (const data of [btoa("<html>Sign in first</html>"), ""]) {
        const { images, value } = await shoot(data, false);
        expect(images).toEqual([]);
        expect(JSON.stringify(value)).toContain("the data is not a PNG");
      }
    } finally {
      await acquired.release();
    }
  });

  it("validates arguments against the advertised schema before calling", async () => {
    const { fetch, calls } = fixtureFetch();
    const acquired = await acquireModules([openServer], fetch);
    try {
      await expect(
        call(acquired.snapshot.modules, "add", { a: "two", b: 3 }),
      ).rejects.toThrow();
      expect(calls).toEqual([]);
    } finally {
      await acquired.release();
    }
  });

  it("sends the host-held bearer and fails closed without it", async () => {
    const { fetch, authorizations } = fixtureFetch();
    const unavailable: McpServerUnavailableError[] = [];
    const guarded = {
      id: "mcp-guarded",
      name: "guarded",
      url: new URL("https://guarded.test/mcp"),
    };
    const refused = await acquireModules([guarded], fetch, unavailable);
    expect(refused.snapshot.modules).toEqual([]);
    expect(unavailable.map((error) => [error.serverId, error.reason])).toEqual([
      ["mcp-guarded", "unauthorized"],
    ]);
    await refused.release();

    const admitted = await acquireModules(
      [{ ...guarded, headers: { authorization: `Bearer ${token}` } }],
      fetch,
    );
    try {
      expect(admitted.snapshot.modules).toHaveLength(1);
      expect(JSON.stringify(admitted.snapshot)).not.toContain(token);
      expect(
        await call(admitted.snapshot.modules, "add", { a: 1, b: 1 }),
      ).toEqual(outside({ sum: 2 }));
    } finally {
      await admitted.release();
    }
    expect(authorizations[0]).toBeNull();
    expect(
      authorizations.slice(1).every((value) => value === `Bearer ${token}`),
    ).toBe(true);
  });

  it("drops an unreachable server and keeps the others", async () => {
    const { fetch } = fixtureFetch();
    const unavailable: McpServerUnavailableError[] = [];
    const acquired = await acquireModules(
      [
        {
          id: "mcp-down",
          name: "down",
          url: new URL("https://down.test/mcp"),
        },
        openServer,
      ],
      fetch,
      unavailable,
    );
    try {
      expect(acquired.snapshot.modules).toHaveLength(1);
      expect(unavailable).toHaveLength(1);
      expect(unavailable[0]).toBeInstanceOf(McpServerUnavailableError);
      expect(unavailable[0]?.serverId).toBe("mcp-down");
      expect(unavailable[0]?.reason).toBe("rejected");
    } finally {
      await acquired.release();
    }
  });
});
