import { expect, it } from "vitest";
import { selectComputer } from "../src/computer-selection.js";

const dashed = { name: "tidal-web", computerId: "computer_1" };
const spaced = { name: "My Computer", computerId: "computer_2" };
const digit = { name: "2fast", computerId: "computer_3" };

it.each([
  ["tidal-web", dashed],
  ["tidal_web", dashed],
  ["computer_1", dashed],
  ["My Computer", spaced],
  ["My_Computer", spaced],
  ["module_2fast", digit],
])("selects a Computer by any form it is shown in: %s", (given, computer) => {
  expect(selectComputer([dashed, spaced, digit], given)).toEqual({
    kind: "selected",
    computer,
  });
});

it("names the attached Computers when the name is unknown", () => {
  expect(selectComputer([dashed, spaced], "tidalweb")).toEqual({
    kind: "refused",
    reason:
      'No attached Computer is named "tidalweb". Attached Computers: "tidal-web", "My Computer".',
  });
  expect(selectComputer([], "tidal-web")).toEqual({
    kind: "refused",
    reason:
      'No attached Computer is named "tidal-web". No Computer is attached.',
  });
});

it("refuses a name two Computers share and says how to pick one", () => {
  const a = { name: "a-b", computerId: "computer_1" };
  const b = { name: "a_b", computerId: "computer_2" };
  expect(selectComputer([a, b], "a_b")).toEqual({
    kind: "refused",
    reason:
      '"a_b" could be more than one attached Computer: "a-b" (computer_1), "a_b" (computer_2). Use the id in brackets instead of the name.',
  });
  // Only one of them is ever written with a dash, and an id is always exact.
  expect(selectComputer([a, b], "a-b")).toEqual({
    kind: "selected",
    computer: a,
  });
  expect(selectComputer([a, b], "computer_2")).toEqual({
    kind: "selected",
    computer: b,
  });
});
