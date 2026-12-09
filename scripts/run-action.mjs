#!/usr/bin/env node
/**
 * Safely adapt the action's legacy command-string input into argv.
 * No shell is involved: user input is never interpolated into a command.
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

function tokenize(input) {
  const args = [];
  let token = "";
  let quote = null;
  let escaped = false;
  let started = false;

  for (const ch of input) {
    if (escaped) {
      token += ch;
      escaped = false;
      started = true;
      continue;
    }
    if (ch === "\\\\" && quote !== "'") {
      escaped = true;
      started = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else token += ch;
      started = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
    } else if (/\\s/.test(ch)) {
      if (started) args.push(token);
      token = "";
      started = false;
    } else {
      token += ch;
      started = true;
    }
  }

  if (escaped) throw new Error("command ends with an incomplete escape");
  if (quote) throw new Error("command contains an unmatched quote");
  if (started) args.push(token);
  if (args.length === 0) throw new Error("evmsec args must not be empty");
  return args;
}

const actionPath = process.env.EVMSEC_ACTION_PATH;
const rawArgs = process.env.EVMSEC_ACTION_ARGS;
if (!actionPath || rawArgs === undefined) {
  console.error("evmsec action: missing internal action environment");
  process.exit(2);
}

let args;
try {
  args = tokenize(rawArgs);
} catch (error) {
  console.error(`evmsec action: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(2);
}

const cli = resolve(actionPath, "dist/index.js");
const result = spawnSync(process.execPath, [cli, ...args], {
  stdio: "inherit",
  shell: false,
});
if (result.error) {
  console.error(`evmsec action: failed to start CLI: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
