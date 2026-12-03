import type { JsonObject, SystemMessage } from '@earendil-works/pi-ai';
import type { ContextEditEntry, SessionEntry } from '@earendil-works/pi-coding-agent';
import { describe, expect, it } from 'vitest';
import { asEntryId, asToolCallId, asTransactionId } from '../ids.js';
import type { TransactionBeginEvent, TransactionEndEvent } from '../types.js';
import type { ForkItem, Item, ToolItem, TransactionItem } from './model.js';
import { buildSessionView, sessionTitle, summarizeToolCall } from './view.js';

const meta = { path: 'p/s.jsonl', id: 'sess', cwd: '/work/proj', modified: 0, running: false };

let clock = 0;
function base(id: string, parentId: string | null) {
  clock += 1;
  return { id, parentId, timestamp: new Date(clock * 1000).toISOString() };
}

function user(id: string, parentId: string | null, text: string): SessionEntry {
  return { ...base(id, parentId), type: 'message', message: { role: 'user', content: text, timestamp: clock } };
}

function assistant(
  id: string,
  parentId: string | null,
  text: string,
  calls: { id: string; name: string; args?: JsonObject }[] = [],
): SessionEntry {
  return {
    ...base(id, parentId),
    type: 'message',
    message: {
      role: 'assistant',
      content: [
        ...(text ? [{ type: 'text' as const, text }] : []),
        ...calls.map((call) => ({ type: 'toolCall' as const, id: call.id, name: call.name, arguments: call.args ?? {} })),
      ],
      api: 'anthropic-messages',
      provider: 'anthropic',
      model: 'test',
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'toolUse',
      timestamp: clock,
    },
  };
}

function system(id: string, parentId: string | null, patch: Omit<SystemMessage, 'role' | 'timestamp'>): SessionEntry {
  return { ...base(id, parentId), type: 'message', message: { role: 'system', ...patch, timestamp: clock } };
}

function tool(name: string) {
  return { name, description: `${name} tool`, parameters: { type: 'object', properties: {} } };
}

function edit(id: string, parentId: string, targetId: string, replacement: ContextEditEntry['replacement']): SessionEntry {
  return { ...base(id, parentId), type: 'context_edit', targetId, replacement };
}

function result(id: string, parentId: string, callId: string, toolName: string, text: string, isError = false): SessionEntry {
  return {
    ...base(id, parentId),
    type: 'message',
    message: { role: 'toolResult', toolCallId: callId, toolName, content: [{ type: 'text', text }], isError, timestamp: clock },
  };
}

function begin(id: string, parentId: string, tx: string, purpose?: string): SessionEntry {
  const data: TransactionBeginEvent = {
    version: 1,
    kind: 'begin',
    transactionId: asTransactionId(tx),
    ...(purpose && { purpose }),
    boundaryToolCallId: asToolCallId(`${tx}-begin`),
    boundaryEntryId: asEntryId(`${tx}-begin-entry`),
  };
  return { ...base(id, parentId), type: 'custom', customType: 'context-transaction', data };
}

function end(id: string, parentId: string, data: TransactionEndEvent): SessionEntry {
  return { ...base(id, parentId), type: 'custom', customType: 'context-transaction', data };
}

function endEvent(tx: string, rest: Partial<TransactionEndEvent> & Pick<TransactionEndEvent, 'disposition'>): TransactionEndEvent {
  const common = {
    version: 1 as const,
    kind: 'end' as const,
    transactionId: asTransactionId(tx),
    boundaryToolCallId: asToolCallId(`${tx}-end`),
    boundaryEntryId: asEntryId(`${tx}-end-entry`),
  };
  switch (rest.disposition) {
    case 'commit':
      return { ...common, disposition: 'commit' };
    case 'compact':
      return { ...common, disposition: 'compact', summary: rest.summary ?? 'summary', carryforward: rest.carryforward, next: rest.next };
    case 'squash':
      return { ...common, disposition: 'squash', result: rest.result ?? 'result', carryforward: rest.carryforward, next: rest.next };
    case 'revert':
      return { ...common, disposition: 'revert', carryforward: rest.carryforward ?? 'lesson', next: rest.next ?? 'next' };
  }
}

function only<T extends Item['kind']>(items: readonly Item[], kind: T): Extract<Item, { kind: T }>[] {
  return items.filter((item): item is Extract<Item, { kind: T }> => item.kind === kind);
}

describe('buildSessionView', () => {
  it('pairs tool calls with their results and keeps text in order', () => {
    const entries = [
      user('u1', null, 'find the bug'),
      assistant('a1', 'u1', 'Looking.', [{ id: 'c1', name: 'bash', args: { command: 'rg -n bug src/' } }]),
      result('r1', 'a1', 'c1', 'bash', 'src/a.ts:1: bug'),
      assistant('a2', 'r1', 'Found it.'),
    ];
    const view = buildSessionView(entries, meta);
    expect(view.items.map((item) => item.kind)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    const [tool] = only(view.items, 'tool');
    expect(tool).toMatchObject({ name: 'bash', summary: 'rg -n bug src/', output: 'src/a.ts:1: bug', isError: false });
    expect(tool?.tokens).toBe(Math.ceil('src/a.ts:1: bug'.length / 4));
    expect(view).toMatchObject({ title: 'find the bug', project: 'proj', entries: 4, transactions: 0 });
  });

  it('nests transaction bodies in cards, hides the transaction tools, and keeps the takeaway', () => {
    const entries = [
      user('u1', null, 'go'),
      assistant('a1', 'u1', '', [{ id: 'T1-begin', name: 'transaction_begin' }]),
      begin('b1', 'a1', 'T1', 'outer'),
      result('r1', 'b1', 'T1-begin', 'transaction_begin', 'Opened T1'),
      assistant('a2', 'r1', '', [{ id: 'c1', name: 'read', args: { path: 'src/a.ts' } }]),
      result('r2', 'a2', 'c1', 'read', 'contents'),
      assistant('a3', 'r2', '', [{ id: 'T2-begin', name: 'transaction_begin' }]),
      begin('b2', 'a3', 'T2', 'inner'),
      assistant('a4', 'b2', '', [{ id: 'c2', name: 'bash', args: { command: 'false' } }]),
      result('r3', 'a4', 'c2', 'bash', 'boom', true),
      end('e2', 'r3', endEvent('T2', { disposition: 'revert', carryforward: 'not XOR', next: 'try RC4' })),
      end('e1', 'e2', endEvent('T1', { disposition: 'compact', summary: 'it is RC4' })),
      assistant('a5', 'e1', 'Done.'),
    ];
    const view = buildSessionView(entries, meta);
    expect(view.items.map((item) => item.kind)).toEqual(['user', 'transaction', 'assistant']);
    const [outer] = only(view.items, 'transaction');
    expect(outer).toMatchObject({ purpose: 'outer', disposition: 'compact', takeaway: 'it is RC4', steps: 2, split: false });
    expect(outer?.children.map((item) => item.kind)).toEqual(['tool', 'transaction']);
    const [inner] = only(outer?.children ?? [], 'transaction');
    expect(inner).toMatchObject({ purpose: 'inner', disposition: 'revert', steps: 1 });
    expect(inner?.takeaway).toBe('Carryforward: not XOR\nNext: try RC4');
    expect(only(inner?.children ?? [], 'tool')[0]).toMatchObject({ isError: true, output: 'boom' });
    expect(view.transactions).toBe(2);
  });

  it('leaves a transaction with no end open', () => {
    const entries = [user('u1', null, 'go'), begin('b1', 'u1', 'T1', 'exploring'), user('u2', 'b1', 'more')];
    const [card] = only(buildSessionView(entries, meta).items, 'transaction');
    expect(card).toMatchObject({ disposition: 'open', takeaway: '' });
    expect(card?.children.map((item) => item.kind)).toEqual(['user']);
  });

  it('splits branches into lanes and marks the one holding the latest entry', () => {
    const entries = [
      user('u1', null, 'start'),
      assistant('a1', 'u1', 'ok'),
      user('u2', 'a1', 'first idea'),
      assistant('a2', 'u2', 'tried it'),
      user('u3', 'a1', 'second idea'),
    ];
    const view = buildSessionView(entries, meta);
    expect(view.items.map((item) => item.kind)).toEqual(['user', 'assistant', 'fork']);
    const [fork] = only(view.items, 'fork');
    expect(fork?.lanes.map((lane) => [lane.label, lane.current])).toEqual([
      ['first idea', false],
      ['second idea', true],
    ]);
  });

  it('marks a transaction open across a branch point as split and notes the close inside the lane', () => {
    const entries = [
      user('u1', null, 'start'),
      begin('b1', 'u1', 'T1', 'explore'),
      user('u2', 'b1', 'line A'),
      end('e1', 'u2', endEvent('T1', { disposition: 'squash', result: 'A wins' })),
      user('u3', 'b1', 'line B'),
    ];
    const view = buildSessionView(entries, meta);
    const [card] = only(view.items, 'transaction');
    expect(card).toMatchObject({ split: true, disposition: 'open' });
    const fork: ForkItem | undefined = only(card?.children ?? [], 'fork')[0];
    const laneA = fork?.lanes[0]?.items ?? [];
    expect(only(laneA, 'note')[0]).toMatchObject({ label: 'Closed transaction T1 (squash)', text: 'A wins' });
  });

  it('flags tool calls without a result as running only while the session is live', () => {
    const entries = [user('u1', null, 'go'), assistant('a1', 'u1', '', [{ id: 'c1', name: 'bash', args: { command: 'sleep 9' } }])];
    const live: ToolItem | undefined = only(buildSessionView(entries, { ...meta, running: true }).items, 'tool')[0];
    const done: ToolItem | undefined = only(buildSessionView(entries, meta).items, 'tool')[0];
    expect(live?.running).toBe(true);
    expect(done?.running).toBe(false);
  });

  it('sums steps and tokens bottom up', () => {
    const entries = [
      user('u1', null, 'go'),
      begin('b1', 'u1', 'T1'),
      assistant('a1', 'b1', '', [{ id: 'c1', name: 'bash', args: { command: 'x' } }]),
      result('r1', 'a1', 'c1', 'bash', 'x'.repeat(400)),
      end('e1', 'r1', endEvent('T1', { disposition: 'commit' })),
    ];
    const card: TransactionItem | undefined = only(buildSessionView(entries, meta).items, 'transaction')[0];
    expect(card).toMatchObject({ steps: 1, tokens: 100, disposition: 'commit', takeaway: '' });
  });

  it('shows the leading system message as the prompt and later ones as patches', () => {
    const entries = [
      system('s1', null, {
        content: '',
        sections: { preamble: 'You are an expert.', skills: '<skills>a</skills>', cwd: '/work/proj' },
        toolsAdded: [tool('read'), tool('bash'), tool('write')],
      }),
      user('u1', 's1', 'go'),
      system('s2', 'u1', {
        content: '',
        sections: { skills: '<skills>b</skills>', cwd: null },
        toolsAdded: [tool('grep')],
        toolsRemoved: [{ name: 'write' }],
      }),
    ];
    const view = buildSessionView(entries, meta);
    expect(view.items.map((item) => item.kind)).toEqual(['system', 'user', 'system']);
    const [initial, patch] = only(view.items, 'system');
    expect(initial).toMatchObject({ id: 's1', summary: 'System prompt · 3 sections · 3 tools' });
    expect(initial?.text).toBe(
      '## preamble\nYou are an expert.\n\n## skills\n<skills>a</skills>\n\n## cwd\n/work/proj\n\nTools added: read, bash, write',
    );
    expect(patch).toMatchObject({ id: 's2', summary: 'Prompt change: sections skills updated, cwd removed; tools +grep −write' });
    expect(patch?.text).toBe('## skills\n<skills>b</skills>\n\n## cwd (removed)\n\nTools added: grep\n\nTools removed: write');
    expect(view.title).toBe('go');
  });

  it('treats the first system message in each branch after a fork as a patch of the shared prompt', () => {
    const entries = [
      system('s1', null, { content: 'base', toolsAdded: [tool('read')] }),
      user('u1', 's1', 'a'),
      system('s2', 's1', { content: 'more' }),
    ];
    const [fork] = only(buildSessionView(entries, meta).items, 'fork');
    expect(only(fork?.lanes[1]?.items ?? [], 'system')[0]?.summary).toBe('Prompt change: instructions added');
  });

  it('leaves system messages out of steps and tokens', () => {
    const big = 'x'.repeat(4000);
    const withoutPrompt = [
      user('u1', null, 'go'),
      begin('b1', 'u1', 'T1'),
      assistant('a1', 'b1', '', [{ id: 'c1', name: 'bash', args: { command: 'x' } }]),
      result('r1', 'a1', 'c1', 'bash', 'x'.repeat(400)),
      end('e1', 'r1', endEvent('T1', { disposition: 'commit' })),
    ];
    const withPrompt = [
      system('s0', null, { content: big, toolsAdded: [tool('bash')] }),
      user('u1', 's0', 'go'),
      begin('b1', 'u1', 'T1'),
      system('s1', 'b1', { content: '', sections: { notes: big } }),
      assistant('a1', 's1', '', [{ id: 'c1', name: 'bash', args: { command: 'x' } }]),
      result('r1', 'a1', 'c1', 'bash', 'x'.repeat(400)),
      end('e1', 'r1', endEvent('T1', { disposition: 'commit' })),
    ];
    const plain = buildSessionView(withoutPrompt, meta);
    const prompted = buildSessionView(withPrompt, meta);
    const card: TransactionItem | undefined = only(prompted.items, 'transaction')[0];
    expect(card).toMatchObject({ steps: 1, tokens: 100 });
    expect(card?.children.map((item) => item.kind)).toEqual(['system', 'tool']);
    expect(prompted.tokens).toBe(plain.tokens);
  });

  it('shows an omitted tool result where the edit sits, naming the call', () => {
    const entries = [
      user('u1', null, 'please run the tests\nand fix them'),
      assistant('a1', 'u1', '', [{ id: 'c1', name: 'bash', args: { command: 'npm test' } }]),
      result('r1', 'a1', 'c1', 'bash', 'lots of output'),
      edit('x1', 'r1', 'r1', null),
      edit('x2', 'x1', 'u1', null),
    ];
    const view = buildSessionView(entries, meta);
    expect(view.items.map((item) => item.kind)).toEqual(['user', 'tool', 'edit', 'edit']);
    const [omitResult, omitUser] = only(view.items, 'edit');
    expect(omitResult).toEqual({ kind: 'edit', id: 'x1', action: 'omitted', target: 'tool result of bash (npm test)' });
    expect(omitUser?.target).toBe('user message "please run the tests …"');
  });

  it('shows a replacement with its text, images as a marker', () => {
    const entries = [
      user('u1', null, 'go'),
      assistant('a1', 'u1', 'A long answer.'),
      edit('x1', 'a1', 'a1', { content: [{ type: 'text', text: 'Short answer.' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }] }),
      edit('x2', 'x1', 'u1', { content: 'go now' }),
    ];
    const [replaced, plain] = only(buildSessionView(entries, meta).items, 'edit');
    expect(replaced).toMatchObject({ action: 'replaced', target: 'assistant message "A long answer."', text: 'Short answer.\n[image]' });
    expect(plain).toMatchObject({ action: 'replaced', target: 'user message "go"', text: 'go now' });
  });

  it('marks non-text parts of a replacement instead of dropping them', () => {
    const entries = [
      user('u1', null, 'go'),
      assistant('a1', 'u1', 'thinking out loud', [{ id: 'c1', name: 'bash', args: { command: 'ls' } }]),
      edit('x1', 'a1', 'a1', {
        content: [
          { type: 'thinking', thinking: 'hidden' },
          { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } },
        ],
      }),
    ];
    expect(only(buildSessionView(entries, meta).items, 'edit')[0]).toMatchObject({
      action: 'replaced',
      text: '[thinking]\n[tool call bash]',
    });
  });

  it('says so when an edit targets an unknown entry', () => {
    const entries = [user('u1', null, 'go'), edit('x1', 'u1', 'nope', null)];
    expect(only(buildSessionView(entries, meta).items, 'edit')[0]?.target).toBe('unknown entry nope');
  });

  it('nests an edit inside its transaction without changing steps or tokens', () => {
    const body = (tail: SessionEntry[]) => [
      user('u1', null, 'go'),
      begin('b1', 'u1', 'T1'),
      assistant('a1', 'b1', '', [{ id: 'c1', name: 'bash', args: { command: 'x' } }]),
      result('r1', 'a1', 'c1', 'bash', 'x'.repeat(400)),
      ...tail,
    ];
    const plain = buildSessionView(body([end('e1', 'r1', endEvent('T1', { disposition: 'commit' }))]), meta);
    const edited = buildSessionView(
      body([
        edit('x1', 'r1', 'r1', { content: 'y'.repeat(4000) }),
        end('e1', 'x1', endEvent('T1', { disposition: 'commit' })),
      ]),
      meta,
    );
    const card: TransactionItem | undefined = only(edited.items, 'transaction')[0];
    expect(card?.children.map((item) => item.kind)).toEqual(['tool', 'edit']);
    expect(card).toMatchObject({ steps: 1, tokens: 100 });
    expect(edited.tokens).toBe(plain.tokens);
  });

  it('keeps an edit made after a fork in its own lane', () => {
    const entries = [
      user('u1', null, 'go'),
      assistant('a1', 'u1', 'first'),
      user('u2', 'a1', 'left'),
      user('u3', 'a1', 'right'),
      edit('x1', 'u3', 'a1', null),
    ];
    const [fork] = only(buildSessionView(entries, meta).items, 'fork');
    const [left, right] = fork?.lanes ?? [];
    expect(only(left?.items ?? [], 'edit')).toEqual([]);
    expect(only(right?.items ?? [], 'edit')).toMatchObject([{ id: 'x1', action: 'omitted', target: 'assistant message "first"' }]);
  });
});

describe('summarizeToolCall', () => {
  it('prefers the command or path, then any string, then compact JSON', () => {
    expect(summarizeToolCall('bash', { command: 'ls\npwd' })).toBe('ls …');
    expect(summarizeToolCall('read', { path: 'src/a.ts', offset: 3 })).toBe('src/a.ts');
    expect(summarizeToolCall('custom', { name: 'x' })).toBe('x');
    expect(summarizeToolCall('custom', { n: 1 })).toBe('{"n":1}');
    expect(summarizeToolCall('status', {})).toBe('status');
  });
});

describe('sessionTitle', () => {
  it('uses the session name when set, else the first user message', () => {
    const entries = [user('u1', null, 'first line\nsecond')];
    expect(sessionTitle(entries)).toBe('first line …');
    expect(sessionTitle([...entries, { ...base('i1', 'u1'), type: 'session_info', name: 'Named' }])).toBe('Named');
    expect(sessionTitle([])).toBe('Untitled session');
  });
});
