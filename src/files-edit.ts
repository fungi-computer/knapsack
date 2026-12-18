import { z } from "zod";
import { pathSchema } from "./files-read.js";

/** Structured edit refusal, including its reason and affected path. */
export const filesEditFailureSchema = z.lazy(() =>
  z.strictObject({
    status: z.literal("failed"),
    error: z.strictObject({
      kind: z.enum([
        "not-found",
        "ambiguous",
        "file-too-large",
        "partial-character",
        "not-text",
        "unchanged",
        "conflict",
        "read-only",
      ]),
      path: pathSchema,
      message: z.string(),
    }),
  }),
);
