import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// The ClawHub skill is where an OpenClaw agent learns the shell commands. If it pins a charter-mcp
// older than the one this repository publishes, or shows a flag that command line refuses, the agent
// follows it and stops. Everything the skill shows has to be the command line as it is.
const here = (path) => new URL(path, import.meta.url);
const skill = readFileSync(here('./charter-compute/SKILL.md'), 'utf8');
const cli = readFileSync(here('../mcp/src/cli.ts'), 'utf8');
const published = JSON.parse(readFileSync(here('../mcp/package.json'), 'utf8')).version;

/** The commands in the CLI's usage text: `charter-mcp <command> <arguments and options>`. */
function usage() {
  const text = cli.match(/export const USAGE = `([\s\S]*?)`;/)[1];
  const signatures = new Map();
  for (const line of text.split('\n')) {
    if (/^ {2}charter-mcp /.test(line)) {
      const [signature] = line.trim().split(/ {2,}/);
      const [, command = '', args = ''] = signature.match(/^charter-mcp(?: ([a-z-]+))?(?: (.*))?$/);
      signatures.set(command, args);
    } else if (/^ {2,}\[/.test(line) && signatures.size > 0) {
      const last = [...signatures.keys()].at(-1);
      signatures.set(last, `${signatures.get(last)} ${line.trim()}`);
    }
  }
  return signatures;
}

/** The option names a signature takes; the brackets of optional options are dropped. */
const optionsOf = (signature) => signature.replace(/[|[\]]/g, '').split(/\s+/);

// An exact version: ClawHub's scanner marks a skill suspicious when its command can fetch a release
// the skill never named (a range such as @0.10 did, 2026-12-10).
test('the skill pins the exact charter-mcp this repository publishes', () => {
  const pins = new Set([...skill.matchAll(/charter-mcp@([\d.]+)/g)].map((m) => m[1]));
  assert.deepEqual([...pins], [published]);
});

test('every command and flag the skill shows is one the command line takes', () => {
  const signatures = usage();
  const shown = [...skill.matchAll(/charter-mcp@[\d.]+ ([a-z-]+)([^\n`]*)/g)];
  assert.ok(shown.length > 0, 'the skill shows charter-mcp commands');
  for (const [, command, args] of shown) {
    const signature = signatures.get(command);
    assert.ok(signature !== undefined, `the CLI has no ${command} command`);
    for (const [flag] of args.matchAll(/--[\w-]+/g)) {
      assert.ok(optionsOf(signature).includes(flag), `the CLI's ${command} takes no ${flag}: charter-mcp ${command}${args}`);
    }
  }
});
