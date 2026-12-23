import { expect, it, vi } from "vitest";
import { BrowserSessions } from "../src/ui/sessions.js";

function request(session: string, route = "events") {
  return new Request(
    `http://owner/browser/sessions/${encodeURIComponent(session)}/browser/${route}`,
  );
}

function hostFactory() {
  const cancelled = vi.fn();
  const open = vi.fn((sessionId: string) =>
    Promise.resolve({
      modules: [],
      fetch: (request: Request) => {
        if (new URL(request.url).pathname !== "/browser/events")
          return Promise.resolve(new Response(sessionId));
        return Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              start: (controller) => {
                controller.enqueue(new TextEncoder().encode(sessionId));
              },
              cancel: cancelled,
            }),
          ),
        );
      },
    }),
  );
  return { open, cancelled };
}

it("shares concurrent browser connections only within their persisted Session and releases idle hosts", async () => {
  const { open, cancelled } = hostFactory();
  const sessions = new BrowserSessions(open, (id) =>
    Promise.resolve(id !== "missing"),
  );
  expect((await sessions.fetch(request("missing"))).status).toBe(404);
  expect((await sessions.fetch(request("one", "claims"))).status).toBe(404);
  expect(open).not.toHaveBeenCalled();
  const [first, second, other] = await Promise.all([
    sessions.fetch(request("one")),
    sessions.fetch(request("one")),
    sessions.fetch(request("two")),
  ]);
  expect(open.mock.calls).toEqual([["one"], ["two"]]);
  await first.body?.cancel();
  expect(await (await sessions.fetch(request("one", "claims"))).text()).toBe(
    "one",
  );
  await second.body?.cancel();
  expect((await sessions.fetch(request("one", "claims"))).status).toBe(404);
  expect(await (await sessions.fetch(request("two", "results"))).text()).toBe(
    "two",
  );
  const reconnected = await sessions.fetch(request("one"));
  expect(open).toHaveBeenCalledTimes(3);
  const reconnectedReader = reconnected.body?.getReader();
  const otherReader = other.body?.getReader();
  await reconnectedReader?.read();
  await otherReader?.read();
  await sessions.close();
  expect(cancelled).toHaveBeenCalledTimes(4);
  expect(await reconnectedReader?.read()).toEqual({
    done: true,
    value: undefined,
  });
  expect(await otherReader?.read()).toEqual({
    done: true,
    value: undefined,
  });
});

it("a run lease retains its browser host after SSE disconnect, with idempotent finalization", async () => {
  const { open } = hostFactory();
  const sessions = new BrowserSessions(open, () => Promise.resolve(true));
  const first = await sessions.acquire("one");
  const second = await sessions.acquire("one");
  const connection = await sessions.fetch(request("one"));
  await connection.body?.cancel();
  first.release();
  first.release();
  expect(await (await sessions.fetch(request("one", "results"))).text()).toBe(
    "one",
  );
  second.release();
  expect((await sessions.fetch(request("one", "claims"))).status).toBe(404);
  const next = await sessions.acquire("one");
  expect(open).toHaveBeenCalledTimes(2);
  next.release();
});

it("closing releases browser streams and refuses later browser ingress and run leases", async () => {
  const { open, cancelled } = hostFactory();
  const sessions = new BrowserSessions(open, () => Promise.resolve(true));
  const response = await sessions.fetch(request("one"));
  expect(response.status).toBe(200);
  const reader = response.body?.getReader();
  await reader?.read();
  await Promise.all([sessions.close(), sessions.close()]);
  expect(cancelled).toHaveBeenCalledOnce();
  expect(await reader?.read()).toEqual({ done: true, value: undefined });
  expect((await sessions.fetch(request("one"))).status).toBe(410);
  await expect(sessions.acquire("one")).rejects.toThrow(
    "Browser host is closed",
  );
  expect(open).toHaveBeenCalledOnce();
});

it("failed stream admission releases the ephemeral host so reconnect can retry", async () => {
  const open = vi
    .fn()
    .mockResolvedValueOnce({
      modules: [],
      fetch: () => Promise.reject(new Error("host unavailable")),
    })
    .mockResolvedValue({
      modules: [],
      fetch: () => Promise.resolve(new Response(null, { status: 503 })),
    });
  const sessions = new BrowserSessions(open, () => Promise.resolve(true));
  await expect(sessions.fetch(request("one"))).rejects.toThrow(
    "host unavailable",
  );
  expect((await sessions.fetch(request("one", "claims"))).status).toBe(404);
  expect((await sessions.fetch(request("one"))).status).toBe(503);
  expect((await sessions.fetch(request("one", "claims"))).status).toBe(404);
  expect(open).toHaveBeenCalledTimes(2);
});

it("teardown refuses and cancels an event stream that finishes opening late", async () => {
  let complete: (response: Response) => void = () => {
    throw new Error("opening not started");
  };
  const cancelled = vi.fn();
  const open = vi.fn(() =>
    Promise.resolve({
      modules: [],
      fetch: () =>
        new Promise<Response>((resolve) => {
          complete = resolve;
        }),
    }),
  );
  const sessions = new BrowserSessions(open, () => Promise.resolve(true));
  const pending = sessions.fetch(request("one"));
  await vi.waitFor(() => {
    expect(open).toHaveBeenCalledOnce();
  });
  await sessions.close();
  complete(new Response(new ReadableStream<Uint8Array>({ cancel: cancelled })));
  expect((await pending).status).toBe(404);
  expect(cancelled).toHaveBeenCalledOnce();
  expect((await sessions.fetch(request("one", "claims"))).status).toBe(410);
});

it("teardown cannot reopen a host from a pending Session lookup", async () => {
  let complete: (exists: boolean) => void = () => {
    throw new Error("lookup not started");
  };
  const { open } = hostFactory();
  const sessions = new BrowserSessions(
    open,
    () =>
      new Promise<boolean>((resolve) => {
        complete = resolve;
      }),
  );
  const pending = sessions.fetch(request("one"));
  await sessions.close();
  complete(true);
  const response = await pending;
  try {
    expect(response.status).toBe(404);
    expect(open).not.toHaveBeenCalled();
  } finally {
    await response.body?.cancel();
  }
});

it("shares one lazy host initialization between concurrent run acquisitions", async () => {
  const ready =
    Promise.withResolvers<
      Awaited<ReturnType<ReturnType<typeof hostFactory>["open"]>>
    >();
  const { open: createHost } = hostFactory();
  const open = vi.fn(() => ready.promise);
  const sessions = new BrowserSessions(open, () => Promise.resolve(true));
  const first = sessions.acquire("one");
  const second = sessions.acquire("one");
  ready.resolve(await createHost("one"));
  const leases = await Promise.all([first, second]);
  expect(open).toHaveBeenCalledOnce();
  expect(leases.map((lease) => lease.modules)).toEqual([[], []]);
  for (const lease of leases) lease.release();
  await sessions.close();
});

it("refuses a run whose lazy host initialization finishes after close", async () => {
  const ready =
    Promise.withResolvers<
      Awaited<ReturnType<ReturnType<typeof hostFactory>["open"]>>
    >();
  const { open: createHost } = hostFactory();
  const sessions = new BrowserSessions(
    () => ready.promise,
    () => Promise.resolve(true),
  );
  const pending = sessions.acquire("one");
  await sessions.close();
  ready.resolve(await createHost("one"));
  await expect(pending).rejects.toThrow("Browser host is closed");
  expect((await sessions.fetch(request("one"))).status).toBe(410);
});

it("rechecks admission for every route even while a run retains the host", async () => {
  const { open } = hostFactory();
  let admitted = true;
  const sessions = new BrowserSessions(open, () => Promise.resolve(admitted));
  const lease = await sessions.acquire("one");
  try {
    expect(await (await sessions.fetch(request("one", "claims"))).text()).toBe(
      "one",
    );
    admitted = false;
    for (const route of ["events", "claims", "results"])
      expect((await sessions.fetch(request("one", route))).status).toBe(404);
    expect(open).toHaveBeenCalledOnce();
    admitted = true;
    expect(await (await sessions.fetch(request("one", "results"))).text()).toBe(
      "one",
    );
  } finally {
    lease.release();
    await sessions.close();
  }
});
