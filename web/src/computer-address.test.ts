import { expect, test } from "vitest";
import { computerAddress } from "./computer-address";

test.each([
  ["192.168.1.5", "http://192.168.1.5:7878"],
  ["kitchen-pc.local:8000", "http://kitchen-pc.local:8000"],
  ["http://192.168.1.5:7878/", "http://192.168.1.5:7878"],
  ["https://kitchen-pc.local", "https://kitchen-pc.local"],
])("%s is a computer", (text, origin) => {
  expect(computerAddress(text)).toBe(origin);
});

test.each([
  "",
  "banana",
  "two words",
  "javascript:alert(1)",
  "javascript://kitchen-pc/%0Aalert(1)",
  "file:///etc/passwd",
  "http://user:pin@kitchen-pc",
  "http://kitchen-pc/#owner=x",
  "http://kitchen-pc/path",
])("%s is not", (text) => {
  expect(computerAddress(text)).toBeNull();
});
