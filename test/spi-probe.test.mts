import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

test("only a targeted App probe yields a read-only receipt", () => {
  const workflow = readFileSync(".github/workflows/spi-probe.yml", "utf8");
  assert.match(workflow, /types: \[harness-spi-probe\]/);
  assert.match(workflow, /permissions: \{\}/);
  assert.doesNotMatch(workflow, /uses:|secrets\.|gh api/);
  const script = workflow.split("run: |\n")[1];
  if (!script) throw new Error("Missing receipt step");
  const repository = "Helms-AI/harness-spi-architect";
  const event = {
    action: "harness-spi-probe",
    sender: { login: "helms-ai-site-sync[bot]", id: 368353601, type: "Bot" },
    client_payload: { source: "Helms-AI/harness-spi", target: repository, probe_id: "123-1" }
  };
  const receive = (input: typeof event): number | null => {
    return spawnSync("bash", ["-eo", "pipefail", "-c", script], {
      input: JSON.stringify(input),
      env: { PATH: process.env.PATH, GITHUB_EVENT_PATH: "-", GITHUB_REPOSITORY: repository, GITHUB_STEP_SUMMARY: "/dev/null" }
    }).status;
  };
  assert.equal(receive(event), 0);
  assert.equal(receive({ ...event, sender: { ...event.sender, id: 1 } }), 1);
  assert.equal(receive({ ...event, action: "harness-spi-published" }), 1);
  for (const change of [{ target: "other" }, { source: "other" }, { probe_id: "123-1\nextra" }]) {
    assert.equal(receive({ ...event, client_payload: { ...event.client_payload, ...change } }), 1);
  };
});
