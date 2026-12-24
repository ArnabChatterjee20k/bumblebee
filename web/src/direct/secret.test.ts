import { expect, test } from "vitest";
import { isSameSecret } from "./secret";

test.each([
  ["2468", "2468", true],
  ["2469", "2468", false],
  ["246", "2468", false],
  ["24680", "2468", false],
  ["", "2468", false],
])("%s for %s", (given, expected, same) => expect(isSameSecret(given, expected)).toBe(same));
