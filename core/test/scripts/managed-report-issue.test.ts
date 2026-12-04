import { expect, test } from "bun:test";
import { escapeReportText } from "../../../scripts/managed-report-issue.ts";

test("keeps job names readable in the raw issue body", () => {
  expect(escapeReportText("unit-tests-linux-x64-shard (1, ubuntu-26.04)")).toBe(
    "unit-tests-linux-x64-shard (1, ubuntu&#45;26&#46;04)",
  );
});

test.each([
  ["a mention", "ping @everyone", "ping &#64;everyone"],
  ["HTML and a table pipe", "a | <img>", "a &#124; &#60;img&#62;"],
  ["a GH- issue reference", "see GH-123", "see GH&#45;123"],
  ["a commit SHA", "deadbeef1", "&#100;eadbeef1"],
  ["a URL", "https://x.test", "https&#58;//x&#46;test"],
])("encodes %s so GitHub cannot render or link it", (_, text, expected) => {
  expect(escapeReportText(text)).toBe(expected);
});
