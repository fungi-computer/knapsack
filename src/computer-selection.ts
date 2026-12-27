import { executionAlias } from "@fungi.computer/mycelium";

/** What selection reads of one attached Computer. */
export type NamedComputer = Readonly<{ name: string; computerId: string }>;

/** The one Computer meant, or a refusal written for the Agent to act on. */
export type ComputerSelection<Computer extends NamedComputer> =
  | Readonly<{ kind: "selected"; computer: Computer }>
  | Readonly<{ kind: "refused"; reason: string }>;

/**
 * Find the attached Computer an Agent means. An Agent is shown a Computer as
 * its name (`tidal-web`), its spelling in execute code (`tidal_web`) and its
 * id, so every tool that takes a Computer accepts all three. This selects only
 * among the given Computers and grants nothing.
 */
export function selectComputer<Computer extends NamedComputer>(
  computers: readonly Computer[],
  given: string,
): ComputerSelection<Computer> {
  const matches = computers.filter(
    ({ name, computerId }) =>
      computerId === given || name === given || executionAlias(name) === given,
  );
  const [computer] = matches;
  if (computer === undefined)
    return {
      kind: "refused",
      reason: `No attached Computer is named "${given}". ${
        computers.length === 0
          ? "No Computer is attached."
          : `Attached Computers: ${computers.map(({ name }) => `"${name}"`).join(", ")}.`
      }`,
    };
  if (matches.length > 1)
    return {
      kind: "refused",
      reason: `"${given}" could be more than one attached Computer: ${matches
        .map(({ name, computerId }) => `"${name}" (${computerId})`)
        .join(", ")}. Use the id in brackets instead of the name.`,
    };
  return { kind: "selected", computer };
}
