#!/usr/bin/env node
// Minimal OpenAI HTTP runner. Emits Codex-style JSONL so the existing stream parser can consume it.
// Usage: node openai-http-runner.mjs --model <id> [--effort <e>] [--speed <s>] [--thread <id>] [--base-url <url>]  (prompt on stdin)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const argv = process.argv.slice(2);
if (argv.includes('--version')) {
  process.stdout.write('cospan-openai-http 1.0.0\n');
  process.exit(0);
}

function arg(name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');

const SYSTEM_PROMPT =
  'You are an expert engineering consultant reached through the OpenAI API. You have NO tool, shell or file access ' +
  'and cannot modify the user\'s files. Answer in text. When proposing code changes, give complete code in fenced ' +
  'blocks or unified diffs, naming the target file paths, so the caller can apply them.';

function threadsDir() {
  const home = process.env.COSPAN_LOCAL_HOME || process.env.COSPAN_HOME || path.join(os.homedir(), '.cospan-local');
  return path.join(home, 'openai-threads');
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

async function postJson(url, apiKey, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {}
  return { status: res.status, ok: res.ok, data, text };
}

function extractResponsesText(data) {
  if (typeof data?.output_text === 'string' && data.output_text) return data.output_text;
  const parts = [];
  for (const item of data?.output || []) {
    if (item?.type !== 'message') continue;
    for (const c of item.content || []) {
      if (typeof c?.text === 'string') parts.push(c.text);
    }
  }
  return parts.join('');
}

async function main() {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error('OPENAI_API_KEY is not set (configure it in the Cospan Local panel).');
  const model = arg('--model');
  if (!model) throw new Error('missing --model');
  const effort = arg('--effort');
  const speed = arg('--speed');
  const base = (arg('--base-url') || process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const prompt = (await readStdin()).trim();
  if (!prompt) throw new Error('empty prompt');

  const threadId = arg('--thread') || randomUUID();
  const dir = threadsDir();
  fs.mkdirSync(dir, { recursive: true });
  const threadFile = path.join(dir, `${threadId.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
  let history = [];
  if (arg('--thread') && fs.existsSync(threadFile)) {
    try {
      history = JSON.parse(fs.readFileSync(threadFile, 'utf8')).messages || [];
    } catch {}
  }
  const messages = [...history, { role: 'user', content: prompt }];
  emit({ type: 'thread.started', thread_id: threadId });

  const reqBase = { model };
  if (speed === 'fast') reqBase.service_tier = 'priority';

  let text = '';
  let usage = null;
  const r1 = await postJson(`${base}/responses`, apiKey, {
    ...reqBase,
    instructions: SYSTEM_PROMPT,
    input: messages,
    ...(effort ? { reasoning: { effort } } : {}),
  });
  if (r1.ok) {
    text = extractResponsesText(r1.data);
    usage = r1.data?.usage
      ? { input_tokens: r1.data.usage.input_tokens, output_tokens: r1.data.usage.output_tokens }
      : null;
  } else if (r1.status === 404 || r1.status === 405) {
    // Gateways without the Responses API: fall back to Chat Completions.
    const r2 = await postJson(`${base}/chat/completions`, apiKey, {
      ...reqBase,
      messages: [{ role: 'system', content: SYSTEM_PROMPT }, ...messages],
      ...(effort && effort !== 'none' ? { reasoning_effort: effort } : {}),
    });
    if (!r2.ok) throw new Error(`OpenAI API error ${r2.status}: ${r2.data?.error?.message || r2.text.slice(0, 300)}`);
    text = r2.data?.choices?.[0]?.message?.content || '';
    usage = r2.data?.usage
      ? { input_tokens: r2.data.usage.prompt_tokens, output_tokens: r2.data.usage.completion_tokens }
      : null;
  } else {
    throw new Error(`OpenAI API error ${r1.status}: ${r1.data?.error?.message || r1.text.slice(0, 300)}`);
  }
  if (!text) throw new Error('OpenAI API returned an empty response.');

  fs.writeFileSync(threadFile, JSON.stringify({ messages: [...messages, { role: 'assistant', content: text }] }));
  emit({ type: 'item.completed', item: { id: 'msg_1', type: 'agent_message', text } });
  emit({ type: 'turn.completed', usage: usage || {} });
}

main().catch((err) => {
  emit({ type: 'error', message: err?.message || String(err) });
  emit({ type: 'turn.failed', error: { message: err?.message || String(err) } });
  process.exit(1);
});
