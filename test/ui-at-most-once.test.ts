import { createWhistle, WhistleAgentAuthority } from "@fungi.computer/whistle";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import { describe, expect, it } from "vitest";
import { handleBrowserRequest } from "../src/ui/browser.js";
import { make, type UiHostError } from "../src/ui/effect.js";
import { uiWireIds, type BrowserRequest } from "../src/ui/wire.js";

const openWindow: BrowserRequest = {
  type: "execute",
  command: { namespace: "once", id: "open-window" },
};
function failureFrom<A>(exit: Exit.Exit<A, UiHostError>): UiHostError {
  if (Exit.isSuccess(exit))
    throw new Error("Expected an indeterminate browser execution");
  const failure = Cause.findErrorOption(exit.cause);
  if (Option.isNone(failure))
    throw new Error("Expected a typed browser failure");
  return failure.value;
}
function windowFixture() {
  let executions = 0;
  const whistle = createWhistle();
  whistle.contribute({
    sourceId: "once",
    namespace: "once",
    agentAuthority: new WhistleAgentAuthority("automatic"),
    commands: [
      {
        id: "open-window",
        title: "Open window",
        category: "navigation",
        projections: { agent: {} },
        handler: () => {
          executions += 1;
          return { opened: true };
        },
      },
    ],
  });
  return { whistle, executions: () => executions };
}

describe("side-effectful browser requests run at most once", () => {
  for (const mode of ["disconnect", "lease-reclaim", "late-result"] as const)
    it(`does not repeat a completed window action after ${mode} loses its acknowledgement`, async () => {
      const fixture = windowFixture();
      try {
        const outcome = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const host = yield* make({ claimLeaseMs: 100 });
              const lostScope = yield* Scope.make();
              const lost = yield* host.connect().pipe(Scope.provide(lostScope));
              const live = yield* host.connect();
              const pending = yield* Effect.forkChild(host.request(openWindow));
              const firstDelivery = yield* lost.take;
              const otherDelivery = yield* live.take;
              const firstClaim = yield* host.claim({
                attemptId: uiWireIds.attempt.generate(),
                connectionId: lost.id,
                requestId: firstDelivery.requestId,
              });
              if (firstClaim.status !== "claimed")
                throw new Error("The first tab must own the request");
              const firstReply = yield* handleBrowserRequest(
                {
                  baseUrl: "https://fixture.invalid",
                  whistle: fixture.whistle,
                },
                firstDelivery,
              );
              if (mode === "disconnect")
                yield* Scope.close(lostScope, Exit.void);
              else {
                yield* Effect.sleep("125 millis");
                if (mode === "late-result")
                  yield* host.acceptResult({
                    ...firstReply,
                    claimId: firstClaim.claimId,
                  });
              }
              const secondClaim = yield* host.claim({
                attemptId: uiWireIds.attempt.generate(),
                connectionId: live.id,
                requestId: otherDelivery.requestId,
              });
              if (secondClaim.status === "claimed") {
                const repeated = yield* handleBrowserRequest(
                  {
                    baseUrl: "https://fixture.invalid",
                    whistle: fixture.whistle,
                  },
                  otherDelivery,
                );
                yield* host.acceptResult({
                  ...repeated,
                  claimId: secondClaim.claimId,
                });
              }
              const stale = yield* host.acceptResult({
                ...firstReply,
                claimId: firstClaim.claimId,
              });
              const result = yield* Fiber.await(pending);
              yield* Scope.close(lostScope, Exit.void);
              return { secondClaim, stale, result };
            }).pipe(Effect.timeout("1 second")),
          ),
        );
        expect(fixture.executions()).toBe(1);
        expect(outcome.secondClaim).toEqual({ status: "skipped" });
        expect(outcome.stale).toEqual({ status: "ignored" });
        expect(failureFrom(outcome.result).code).toBe(
          "browser_execution_indeterminate",
        );
      } finally {
        fixture.whistle.close();
      }
    });

  it("lets another connected tab perform work that had not been claimed", async () => {
    const fixture = windowFixture();
    try {
      const result = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const host = yield* make();
            const lostScope = yield* Scope.make();
            const lost = yield* host.connect().pipe(Scope.provide(lostScope));
            const live = yield* host.connect();
            const pending = yield* Effect.forkChild(host.request(openWindow));
            yield* lost.take;
            const delivery = yield* live.take;
            yield* Scope.close(lostScope, Exit.void);
            const claim = yield* host.claim({
              attemptId: uiWireIds.attempt.generate(),
              connectionId: live.id,
              requestId: delivery.requestId,
            });
            if (claim.status !== "claimed")
              throw new Error("Unclaimed work must remain available");
            const reply = yield* handleBrowserRequest(
              { baseUrl: "https://fixture.invalid", whistle: fixture.whistle },
              delivery,
            );
            yield* host.acceptResult({ ...reply, claimId: claim.claimId });
            return yield* Fiber.join(pending);
          }).pipe(Effect.timeout("1 second")),
        ),
      );
      expect(fixture.executions()).toBe(1);
      expect(result).toMatchObject({
        type: "execute",
        outcome: { status: "handled" },
      });
    } finally {
      fixture.whistle.close();
    }
  });
});
