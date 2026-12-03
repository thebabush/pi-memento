import type { AgentMessage, AgentToolResult } from '@earendil-works/pi-agent-core';
import type { Api, AssistantMessage, Model, StopReason } from '@earendil-works/pi-ai';
import type { ExtensionAPI, ExtensionContext, SessionEntry, ToolInfo } from '@earendil-works/pi-coding-agent';
import { describe, expect, it } from 'vitest';
import contextTransactionsExtension from './extension.js';
import { asEntryId, asToolCallId, asTransactionId } from './ids.js';
import { TRANSACTION_ENTRY_TYPE, type TransactionEvent } from './types.js';

let clock = 0;

interface ToolCallPart {
  type: 'toolCall';
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

function messageEntry(id: string, message: AgentMessage): SessionEntry {
  return {
    type: 'message',
    id,
    parentId: null,
    timestamp: new Date(clock++).toISOString(),
    message,
  };
}

function userEntry(id: string, text: string): SessionEntry {
  return messageEntry(id, { role: 'user', content: text, timestamp: clock++ });
}

function assistantEntry(id: string, content: ({ type: 'text'; text: string } | ToolCallPart)[]): SessionEntry {
  return messageEntry(id, {
    role: 'assistant',
    content,
    provider: 'test',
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
    timestamp: clock++,
  } as AgentMessage);
}

function customEntry(id: string, customType: string, data: unknown): SessionEntry {
  return {
    type: 'custom',
    id,
    parentId: null,
    timestamp: new Date(clock++).toISOString(),
    customType,
    data,
  };
}

function toolCall(id: string, name: string): ToolCallPart {
  return { type: 'toolCall', id, name, arguments: {} };
}

function boundaryEntries(
  entryId: string,
  toolName: 'transaction_begin' | 'transaction_end',
  toolCallId: string,
  event: TransactionEvent,
): SessionEntry[] {
  return [
    assistantEntry(entryId, [toolCall(toolCallId, toolName)]),
    customEntry(`${entryId}-metadata`, TRANSACTION_ENTRY_TYPE, event),
    messageEntry(`${entryId}-result`, {
      role: 'toolResult',
      toolCallId,
      toolName,
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
      timestamp: clock++,
    }),
  ];
}

function linked(entries: SessionEntry[]): SessionEntry[] {
  return entries.map((entry, index) => ({ ...entry, parentId: entries[index - 1]?.id ?? null }));
}

function fakeModel(): Model<Api> {
  return {
    id: 'test-model',
    name: 'Test Model',
    api: 'anthropic-messages',
    provider: 'test',
    baseUrl: 'https://example.invalid',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 8_192,
  };
}

function completion(text: string, stopReason: StopReason = 'stop'): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: 'anthropic-messages',
    provider: 'test',
    model: 'test-model',
    usage: {
      input: 5,
      output: 7,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 12,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: clock++,
  };
}

interface AppendedEntry {
  customType: string;
  data: unknown;
}

interface RegisteredTool {
  name: string;
  description: ToolInfo['description'];
  parameters: ToolInfo['parameters'];
  promptGuidelines?: string[];
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: undefined,
    ctx: ExtensionContext,
  ) => Promise<AgentToolResult<unknown>>;
}

interface Harness {
  tools: Map<string, RegisteredTool>;
  handlers: Map<string, unknown>;
  appended: AppendedEntry[];
  entries: SessionEntry[];
}

function createHarness(initialEntries: SessionEntry[] = []): Harness {
  const tools = new Map<string, RegisteredTool>();
  const handlers = new Map<string, unknown>();
  const appended: AppendedEntry[] = [];
  const entries = [...initialEntries];
  const pi = {
    registerTool: (tool: RegisteredTool) => {
      tools.set(tool.name, tool);
    },
    on: (event: string, handler: unknown) => {
      handlers.set(event, handler);
    },
    appendEntry: (customType: string, data?: unknown) => {
      appended.push({ customType, data });
      entries.push({
        type: 'custom',
        id: `appended-${appended.length}`,
        parentId: entries.at(-1)?.id ?? null,
        timestamp: new Date(clock++).toISOString(),
        customType,
        data,
      });
    },
    getAllTools: () => [...tools.values()].map(({ name, description, parameters }) => ({ name, description, parameters })),
    getActiveTools: () => [...tools.keys()],
    getThinkingLevel: () => 'off',
  } as unknown as ExtensionAPI;
  contextTransactionsExtension(pi);
  return { tools, handlers, appended, entries };
}

function getTool(harness: Harness, name: string): RegisteredTool {
  const tool = harness.tools.get(name);
  if (!tool) throw new Error(`tool ${name} was not registered`);
  return tool;
}

interface StatusCall {
  key: string;
  text: string | undefined;
}

function toolContext(
  harness: Harness,
  leaf: SessionEntry | undefined,
  complete?: () => Promise<AssistantMessage>,
): { ctx: ExtensionContext; statuses: StatusCall[] } {
  const statuses: StatusCall[] = [];
  const modelCall =
    complete ?? (() => Promise.reject(new Error('the model should not have been called')));
  const ctx = {
    sessionManager: {
      getBranch: () => harness.entries,
      getLeafEntry: () => leaf,
      getSessionId: () => 'session-1',
    },
    getSystemPrompt: () => 'agent system prompt',
    ui: {
      setStatus: (key: string, text?: string) => {
        statuses.push({ key, text });
      },
    },
    model: fakeModel(),
    modelRegistry: {
      hasConfiguredAuth: () => true,
      complete: modelCall,
      getProvider: () => ({
        streamSimple: () => ({ result: modelCall }),
      }),
      getProviderAuth: () => Promise.resolve({ auth: { apiKey: 'test-key' } }),
    },
  } as unknown as ExtensionContext;
  return { ctx, statuses };
}

function resultText(result: AgentToolResult<unknown>): string {
  return result.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n');
}

function messageText(messages: readonly AgentMessage[]): string {
  return messages
    .flatMap((message) => {
      if (message.role === 'custom' || message.role === 'user') {
        return typeof message.content === 'string'
          ? [message.content]
          : message.content.filter((part) => part.type === 'text').map((part) => part.text);
      }
      if (message.role === 'assistant') {
        return message.content.filter((part) => part.type === 'text').map((part) => part.text);
      }
      if (message.role === 'toolResult') {
        return message.content.flatMap((part) => (part.type === 'text' ? [`${message.toolName}: ${part.text}`] : []));
      }
      return [];
    })
    .join('|');
}

function userMessage(text: string): AgentMessage {
  return { role: 'user', content: text, timestamp: clock++ };
}

function assistantCallMessage(toolCallId: string, name: string): AgentMessage {
  const entry = assistantEntry(`message-${clock++}`, [toolCall(toolCallId, name)]);
  if (entry.type !== 'message') throw new Error('expected a message entry');
  return entry.message;
}

function assistantTextMessage(text: string): AgentMessage {
  const entry = assistantEntry(`message-${clock++}`, [{ type: 'text', text }]);
  if (entry.type !== 'message') throw new Error('expected a message entry');
  return entry.message;
}

function toolResultMessage(toolCallId: string, toolName: string): AgentMessage {
  return {
    role: 'toolResult',
    toolCallId,
    toolName,
    content: [{ type: 'text', text: 'ok' }],
    isError: false,
    timestamp: clock++,
  };
}

type ContextHandler = (
  event: { type: 'context_with_system'; messages: AgentMessage[] },
  ctx: ExtensionContext,
) => { messages: AgentMessage[] };

interface ToolResultEvent {
  type: 'tool_result';
  toolName: string;
  toolCallId: string;
  input: Record<string, unknown>;
  content: { type: 'text'; text: string }[];
  isError: boolean;
}

type ToolResultHandler = (
  event: ToolResultEvent,
  ctx: ExtensionContext,
) => { content: { type: string; text?: string }[] } | undefined;

describe('contextTransactionsExtension', () => {
  it('registers the transaction tools and handlers', () => {
    const harness = createHarness();

    expect([...harness.tools.keys()].sort()).toEqual([
      'context_recall',
      'context_search',
      'transaction_begin',
      'transaction_end',
      'transaction_status',
    ]);
    expect([...harness.handlers.keys()].sort()).toEqual([
      'context_with_system',
      'session_before_compact',
      'session_start',
      'session_tree',
      'tool_result',
    ]);
  });

  it('surfaces a trigger-condition guideline telling the model when to open a transaction', () => {
    const harness = createHarness();

    const guidelines = getTool(harness, 'transaction_begin').promptGuidelines ?? [];
    const trigger = guidelines.find((guideline) => /reverse engineering|exploratory|speculative/.test(guideline));

    expect(trigger).toBeDefined();
    expect(trigger).toMatch(/open a transaction/i);
  });

  it('nudges the model to open a transaction early on long tasks', () => {
    const harness = createHarness();

    const guidelines = getTool(harness, 'transaction_begin').promptGuidelines ?? [];
    const earlyOpen = guidelines.find((guideline) => /near the start|retroactively/.test(guideline));

    expect(earlyOpen).toBeDefined();
    expect(earlyOpen).toMatch(/long or multi-step/i);
  });

  it('tells the model to write searchable takeaways with concrete identifiers', () => {
    const harness = createHarness();

    const guidelines = getTool(harness, 'transaction_end').promptGuidelines ?? [];
    const searchable = guidelines.find((guideline) => /context_search/.test(guideline));

    expect(searchable).toBeDefined();
    expect(searchable).toMatch(/identifiers, error strings, and filenames/);
  });

  it('warns that a transaction does not roll back side effects', () => {
    const harness = createHarness();

    const guidelines = getTool(harness, 'transaction_begin').promptGuidelines ?? [];
    const caveat = guidelines.find((guideline) => /never rolls back the world|side effect/.test(guideline));

    expect(caveat).toBeDefined();
    expect(caveat).toMatch(/destructive or irreversible/i);
  });

  it('tells the model to nest aggressively inside an open transaction', () => {
    const harness = createHarness();

    const guidelines = getTool(harness, 'transaction_begin').promptGuidelines ?? [];
    const nesting = guidelines.find((guideline) => /Nest aggressively/.test(guideline));

    expect(nesting).toBeDefined();
    expect(nesting).toMatch(/sub-experiment/);
    expect(nesting).toMatch(/should have nested/);
  });

  it('tells the model to act on a carryforward and next action instead of re-verifying them', () => {
    const harness = createHarness();

    const guidelines = getTool(harness, 'transaction_end').promptGuidelines ?? [];
    const actOn = guidelines.find((guideline) => /re-verify/.test(guideline));

    expect(actOn).toBeDefined();
    expect(actOn).toMatch(/carryforward and next action/);
  });
});

describe('transaction_begin', () => {
  it('appends a begin event bound to the exclusive tool call', async () => {
    const harness = createHarness();
    const leaf = assistantEntry('leaf', [toolCall('call-1', 'transaction_begin')]);
    const { ctx, statuses } = toolContext(harness, leaf);

    const result = await getTool(harness, 'transaction_begin').execute('call-1', {}, undefined, undefined, ctx);

    expect(resultText(result)).toBe('Opened transaction call-1');
    expect(harness.appended).toEqual([
      {
        customType: TRANSACTION_ENTRY_TYPE,
        data: {
          version: 1,
          kind: 'begin',
          transactionId: 'call-1',
          boundaryToolCallId: 'call-1',
          boundaryEntryId: 'leaf',
        },
      },
    ]);
    expect(statuses).toEqual([{ key: 'context-transactions', text: 'transactions: 1 open' }]);
  });

  it('carries the trimmed purpose', async () => {
    const harness = createHarness();
    const leaf = assistantEntry('leaf', [toolCall('call-1', 'transaction_begin')]);
    const { ctx } = toolContext(harness, leaf);

    const result = await getTool(harness, 'transaction_begin').execute(
      'call-1',
      { purpose: '  explore hypothesis  ' },
      undefined,
      undefined,
      ctx,
    );

    expect(resultText(result)).toBe('Opened transaction call-1: explore hypothesis');
    expect(harness.appended[0]?.data).toMatchObject({ purpose: 'explore hypothesis' });
  });

  it('records the open transaction as the parent of a nested begin', async () => {
    const outerBegin: TransactionEvent = {
      version: 1,
      kind: 'begin',
      transactionId: asTransactionId('outer'),
      boundaryToolCallId: asToolCallId('outer-call'),
      boundaryEntryId: asEntryId('outer-entry'),
    };
    const harness = createHarness([customEntry('outer-metadata', TRANSACTION_ENTRY_TYPE, outerBegin)]);
    const leaf = assistantEntry('leaf', [toolCall('call-2', 'transaction_begin')]);
    const { ctx, statuses } = toolContext(harness, leaf);

    await getTool(harness, 'transaction_begin').execute('call-2', {}, undefined, undefined, ctx);

    expect(harness.appended[0]?.data).toEqual({
      version: 1,
      kind: 'begin',
      transactionId: 'call-2',
      parentTransactionId: 'outer',
      boundaryToolCallId: 'call-2',
      boundaryEntryId: 'leaf',
    });
    expect(statuses).toEqual([{ key: 'context-transactions', text: 'transactions: 2 open' }]);
  });

  it('rejects a begin with a sibling tool call and appends nothing', async () => {
    const harness = createHarness();
    const leaf = assistantEntry('leaf', [
      toolCall('call-1', 'transaction_begin'),
      toolCall('call-2', 'read_file'),
    ]);
    const { ctx, statuses } = toolContext(harness, leaf);

    await expect(
      getTool(harness, 'transaction_begin').execute('call-1', {}, undefined, undefined, ctx),
    ).rejects.toThrow('transaction_begin must be the only tool call in its assistant message');
    expect(harness.appended).toEqual([]);
    expect(statuses).toEqual([]);
  });
});

describe('transaction_end', () => {
  function openBegin(transactionId: string): TransactionEvent {
    return {
      version: 1,
      kind: 'begin',
      transactionId: asTransactionId(transactionId),
      boundaryToolCallId: asToolCallId(`${transactionId}-begin-call`),
      boundaryEntryId: asEntryId(`${transactionId}-begin-entry`),
    };
  }

  it('throws when there is no open transaction', async () => {
    const harness = createHarness();
    const leaf = assistantEntry('end-leaf', [toolCall('end-call', 'transaction_end')]);
    const { ctx } = toolContext(harness, leaf);

    await expect(
      getTool(harness, 'transaction_end').execute('end-call', { disposition: 'commit' }, undefined, undefined, ctx),
    ).rejects.toThrow('There is no open transaction to close');
    expect(harness.appended).toEqual([]);
  });

  it('appends a commit end event for the innermost open transaction', async () => {
    const harness = createHarness([customEntry('begin-metadata', TRANSACTION_ENTRY_TYPE, openBegin('tx'))]);
    const leaf = assistantEntry('end-leaf', [toolCall('end-call', 'transaction_end')]);
    const { ctx, statuses } = toolContext(harness, leaf);

    const result = await getTool(harness, 'transaction_end').execute(
      'end-call',
      { disposition: 'commit' },
      undefined,
      undefined,
      ctx,
    );

    expect(resultText(result)).toBe('Closed transaction tx with disposition commit');
    expect(harness.appended).toEqual([
      {
        customType: TRANSACTION_ENTRY_TYPE,
        data: {
          version: 1,
          kind: 'end',
          transactionId: 'tx',
          disposition: 'commit',
          boundaryToolCallId: 'end-call',
          boundaryEntryId: 'end-leaf',
        },
      },
    ]);
    expect(statuses).toEqual([{ key: 'context-transactions', text: undefined }]);
  });

  it('rejects a result with a non-squash disposition', async () => {
    const harness = createHarness([customEntry('begin-metadata', TRANSACTION_ENTRY_TYPE, openBegin('tx'))]);
    const leaf = assistantEntry('end-leaf', [toolCall('end-call', 'transaction_end')]);
    const { ctx } = toolContext(harness, leaf);

    await expect(
      getTool(harness, 'transaction_end').execute(
        'end-call',
        { disposition: 'revert', result: 'not allowed' },
        undefined,
        undefined,
        ctx,
      ),
    ).rejects.toThrow('result is only valid with the squash disposition');
    expect(harness.appended).toEqual([]);
  });

  it('rejects a squash without a result', async () => {
    const harness = createHarness([customEntry('begin-metadata', TRANSACTION_ENTRY_TYPE, openBegin('tx'))]);
    const leaf = assistantEntry('end-leaf', [toolCall('end-call', 'transaction_end')]);
    const { ctx } = toolContext(harness, leaf);

    await expect(
      getTool(harness, 'transaction_end').execute(
        'end-call',
        { disposition: 'squash', result: '   ' },
        undefined,
        undefined,
        ctx,
      ),
    ).rejects.toThrow('A squash disposition requires a non-empty result');
    expect(harness.appended).toEqual([]);
  });

  it('rejects a carryforward with the commit disposition', async () => {
    const harness = createHarness([customEntry('begin-metadata', TRANSACTION_ENTRY_TYPE, openBegin('tx'))]);
    const leaf = assistantEntry('end-leaf', [toolCall('end-call', 'transaction_end')]);
    const { ctx } = toolContext(harness, leaf);

    await expect(
      getTool(harness, 'transaction_end').execute(
        'end-call',
        { disposition: 'commit', carryforward: 'lesson' },
        undefined,
        undefined,
        ctx,
      ),
    ).rejects.toThrow('carryforward is only valid with compact, squash, or revert');
    expect(harness.appended).toEqual([]);
  });

  it('rejects a revert without a carryforward takeaway', async () => {
    const harness = createHarness([customEntry('begin-metadata', TRANSACTION_ENTRY_TYPE, openBegin('tx'))]);
    const leaf = assistantEntry('end-leaf', [toolCall('end-call', 'transaction_end')]);
    const { ctx } = toolContext(harness, leaf);

    await expect(
      getTool(harness, 'transaction_end').execute(
        'end-call',
        { disposition: 'revert', carryforward: '   ' },
        undefined,
        undefined,
        ctx,
      ),
    ).rejects.toThrow('A revert disposition requires a non-empty carryforward takeaway');
    expect(harness.appended).toEqual([]);
  });

  it('rejects a revert without a next action and appends nothing', async () => {
    const harness = createHarness([customEntry('begin-metadata', TRANSACTION_ENTRY_TYPE, openBegin('tx'))]);
    const leaf = assistantEntry('end-leaf', [toolCall('end-call', 'transaction_end')]);
    const { ctx } = toolContext(harness, leaf);

    await expect(
      getTool(harness, 'transaction_end').execute(
        'end-call',
        { disposition: 'revert', carryforward: 'lesson', next: '   ' },
        undefined,
        undefined,
        ctx,
      ),
    ).rejects.toThrow('A revert disposition requires a non-empty next action');
    expect(harness.appended).toEqual([]);
  });

  it('rejects a next action with the commit disposition', async () => {
    const harness = createHarness([customEntry('begin-metadata', TRANSACTION_ENTRY_TYPE, openBegin('tx'))]);
    const leaf = assistantEntry('end-leaf', [toolCall('end-call', 'transaction_end')]);
    const { ctx } = toolContext(harness, leaf);

    await expect(
      getTool(harness, 'transaction_end').execute(
        'end-call',
        { disposition: 'commit', next: 'do the thing' },
        undefined,
        undefined,
        ctx,
      ),
    ).rejects.toThrow('next is only valid with compact, squash, or revert');
    expect(harness.appended).toEqual([]);
  });

  it('appends a revert event carrying the trimmed takeaway and next action', async () => {
    const harness = createHarness([customEntry('begin-metadata', TRANSACTION_ENTRY_TYPE, openBegin('tx'))]);
    const leaf = assistantEntry('end-leaf', [toolCall('end-call', 'transaction_end')]);
    const { ctx } = toolContext(harness, leaf);

    const result = await getTool(harness, 'transaction_end').execute(
      'end-call',
      {
        disposition: 'revert',
        carryforward: '  the BLE app fakes its checksum  ',
        next: '  read the checksum from the firmware instead  ',
      },
      undefined,
      undefined,
      ctx,
    );

    expect(resultText(result)).toBe(
      'Closed transaction tx with disposition revert\nIts body is removed from your context.\n' +
        'Carryforward: the BLE app fakes its checksum\nNext action: read the checksum from the firmware instead',
    );
    expect(harness.appended).toEqual([
      {
        customType: TRANSACTION_ENTRY_TYPE,
        data: {
          version: 1,
          kind: 'end',
          transactionId: 'tx',
          disposition: 'revert',
          carryforward: 'the BLE app fakes its checksum',
          next: 'read the checksum from the firmware instead',
          boundaryToolCallId: 'end-call',
          boundaryEntryId: 'end-leaf',
        },
      },
    ]);
  });

  it('carries an optional next action on squash', async () => {
    const harness = createHarness([customEntry('begin-metadata', TRANSACTION_ENTRY_TYPE, openBegin('tx'))]);
    const leaf = assistantEntry('end-leaf', [toolCall('end-call', 'transaction_end')]);
    const { ctx } = toolContext(harness, leaf);

    await getTool(harness, 'transaction_end').execute(
      'end-call',
      { disposition: 'squash', result: 'final answer', next: '  wire it up  ' },
      undefined,
      undefined,
      ctx,
    );

    expect(harness.appended[0]?.data).toMatchObject({ disposition: 'squash', result: 'final answer', next: 'wire it up' });
    expect(harness.appended[0]?.data).not.toHaveProperty('carryforward');
  });

  it('appends a squash event with the trimmed result and carryforward', async () => {
    const harness = createHarness([customEntry('begin-metadata', TRANSACTION_ENTRY_TYPE, openBegin('tx'))]);
    const leaf = assistantEntry('end-leaf', [toolCall('end-call', 'transaction_end')]);
    const { ctx } = toolContext(harness, leaf);

    const result = await getTool(harness, 'transaction_end').execute(
      'end-call',
      { disposition: 'squash', result: '  final answer  ', carryforward: '  lesson  ' },
      undefined,
      undefined,
      ctx,
    );

    expect(resultText(result)).toBe(
      'Closed transaction tx with disposition squash\nIts body is replaced in your context by this result:\n' +
        'final answer\nCarryforward: lesson',
    );
    expect(harness.appended).toEqual([
      {
        customType: TRANSACTION_ENTRY_TYPE,
        data: {
          version: 1,
          kind: 'end',
          transactionId: 'tx',
          disposition: 'squash',
          result: 'final answer',
          carryforward: 'lesson',
          boundaryToolCallId: 'end-call',
          boundaryEntryId: 'end-leaf',
        },
      },
    ]);
  });

  function compactBranch(): SessionEntry[] {
    const begin: TransactionEvent = {
      version: 1,
      kind: 'begin',
      transactionId: asTransactionId('begin-call'),
      boundaryToolCallId: asToolCallId('begin-call'),
      boundaryEntryId: asEntryId('begin-entry'),
    };
    return linked([
      userEntry('before', 'durable before text'),
      ...boundaryEntries('begin-entry', 'transaction_begin', 'begin-call', begin),
      userEntry('inside', 'inside the transaction body'),
      assistantEntry('end-leaf', [toolCall('end-call', 'transaction_end')]),
    ]);
  }

  it('compacts with the generated summary and reports its usage', async () => {
    const harness = createHarness(compactBranch());
    const leaf = harness.entries.at(-1);
    const { ctx, statuses } = toolContext(harness, leaf, () =>
      Promise.resolve(completion('generated transaction summary')),
    );

    const result = await getTool(harness, 'transaction_end').execute(
      'end-call',
      { disposition: 'compact' },
      undefined,
      undefined,
      ctx,
    );

    expect(resultText(result)).toBe(
      'Closed transaction begin-call with disposition compact\n' +
        'Its body is replaced in your context by this summary:\ngenerated transaction summary',
    );
    expect(result.usage).toMatchObject({ input: 5, output: 7, totalTokens: 12 });
    expect(harness.appended).toEqual([
      {
        customType: TRANSACTION_ENTRY_TYPE,
        data: {
          version: 1,
          kind: 'end',
          transactionId: 'begin-call',
          disposition: 'compact',
          summary: 'generated transaction summary',
          boundaryToolCallId: 'end-call',
          boundaryEntryId: 'end-leaf',
        },
      },
    ]);
    expect(statuses).toEqual([{ key: 'context-transactions', text: undefined }]);
  });

  it('leaves the transaction open when compact summarization fails', async () => {
    const harness = createHarness(compactBranch());
    const leaf = harness.entries.at(-1);
    const { ctx, statuses } = toolContext(harness, leaf, () =>
      Promise.reject(new Error('summarizer exploded')),
    );

    await expect(
      getTool(harness, 'transaction_end').execute('end-call', { disposition: 'compact' }, undefined, undefined, ctx),
    ).rejects.toThrow('summarizer exploded');
    expect(harness.appended).toEqual([]);
    expect(statuses).toEqual([]);
  });
});

describe('transaction_status', () => {
  it('lists open transactions with purposes and diagnostics', async () => {
    const openBegin: TransactionEvent = {
      version: 1,
      kind: 'begin',
      transactionId: asTransactionId('tx-a'),
      purpose: 'find the bug',
      boundaryToolCallId: asToolCallId('begin-call'),
      boundaryEntryId: asEntryId('begin-entry'),
    };
    const ghostEnd: TransactionEvent = {
      version: 1,
      kind: 'end',
      transactionId: asTransactionId('ghost'),
      disposition: 'commit',
      boundaryToolCallId: asToolCallId('ghost-call'),
      boundaryEntryId: asEntryId('ghost-entry'),
    };
    const harness = createHarness([
      customEntry('begin-metadata', TRANSACTION_ENTRY_TYPE, openBegin),
      customEntry('ghost-metadata', TRANSACTION_ENTRY_TYPE, ghostEnd),
    ]);
    const { ctx } = toolContext(harness, undefined);

    const result = await getTool(harness, 'transaction_status').execute(
      'status-call',
      {},
      undefined,
      undefined,
      ctx,
    );

    const parsed = JSON.parse(resultText(result)) as { open: unknown; diagnostics: unknown };
    expect(parsed.open).toEqual([{ transactionId: 'tx-a', purpose: 'find the bug' }]);
    expect(parsed.diagnostics).toMatchObject([{ code: 'unknown_end', transactionId: 'ghost' }]);
    expect(harness.appended).toEqual([]);
  });
});

describe('context_with_system handler', () => {
  it('projects a reverted transaction out of the messages', () => {
    const begin: TransactionEvent = {
      version: 1,
      kind: 'begin',
      transactionId: asTransactionId('tx'),
      boundaryToolCallId: asToolCallId('begin-call'),
      boundaryEntryId: asEntryId('begin-entry'),
    };
    const end: TransactionEvent = {
      version: 1,
      kind: 'end',
      transactionId: asTransactionId('tx'),
      disposition: 'revert',
      carryforward: 'the pairing handshake is not GATT-based',
      boundaryToolCallId: asToolCallId('end-call'),
      boundaryEntryId: asEntryId('end-entry'),
    };
    const harness = createHarness([
      customEntry('begin-metadata', TRANSACTION_ENTRY_TYPE, begin),
      customEntry('end-metadata', TRANSACTION_ENTRY_TYPE, end),
    ]);
    const messages: AgentMessage[] = [
      userMessage('hello before'),
      assistantCallMessage('begin-call', 'transaction_begin'),
      toolResultMessage('begin-call', 'transaction_begin'),
      assistantTextMessage('reverted body secret'),
      assistantCallMessage('end-call', 'transaction_end'),
      toolResultMessage('end-call', 'transaction_end'),
      userMessage('after the transaction'),
    ];
    const { ctx, statuses } = toolContext(harness, undefined);

    const handler = harness.handlers.get('context_with_system') as ContextHandler;
    const result = handler({ type: 'context_with_system', messages }, ctx);

    expect(messageText(result.messages)).toBe(
      'hello before|transaction_begin: ok|' +
        'transaction_end: Closed transaction tx with disposition revert\nIts body is removed from your context.\n' +
        'Carryforward: the pairing handshake is not GATT-based|after the transaction',
    );
    expect(messageText(result.messages)).not.toContain('reverted body secret');
    expect(statuses).toEqual([]);
  });

  it('leaves closed bodies in place when projection is switched off', () => {
    const begin: TransactionEvent = {
      version: 1,
      kind: 'begin',
      transactionId: asTransactionId('tx'),
      boundaryToolCallId: asToolCallId('begin-call'),
      boundaryEntryId: asEntryId('begin-entry'),
    };
    const end: TransactionEvent = {
      version: 1,
      kind: 'end',
      transactionId: asTransactionId('tx'),
      disposition: 'revert',
      carryforward: 'the pairing handshake is not GATT-based',
      boundaryToolCallId: asToolCallId('end-call'),
      boundaryEntryId: asEntryId('end-entry'),
    };
    process.env.PI_MEMENTO_PROJECTION = 'off';
    const harness = createHarness([
      customEntry('begin-metadata', TRANSACTION_ENTRY_TYPE, begin),
      customEntry('end-metadata', TRANSACTION_ENTRY_TYPE, end),
    ]);
    const messages: AgentMessage[] = [
      userMessage('hello before'),
      assistantCallMessage('begin-call', 'transaction_begin'),
      toolResultMessage('begin-call', 'transaction_begin'),
      assistantTextMessage('reverted body secret'),
      assistantCallMessage('end-call', 'transaction_end'),
      toolResultMessage('end-call', 'transaction_end'),
      userMessage('after the transaction'),
    ];
    delete process.env.PI_MEMENTO_PROJECTION;
    const { ctx } = toolContext(harness, undefined);

    const handler = harness.handlers.get('context_with_system') as ContextHandler;
    const result = handler({ type: 'context_with_system', messages }, ctx);

    expect(result.messages).toEqual(messages);
  });

  it('returns the messages unchanged and disables projection on inconsistent metadata', () => {
    const ghostEnd: TransactionEvent = {
      version: 1,
      kind: 'end',
      transactionId: asTransactionId('ghost'),
      disposition: 'commit',
      boundaryToolCallId: asToolCallId('ghost-call'),
      boundaryEntryId: asEntryId('ghost-entry'),
    };
    const harness = createHarness([customEntry('ghost-metadata', TRANSACTION_ENTRY_TYPE, ghostEnd)]);
    const messages: AgentMessage[] = [userMessage('hello'), assistantTextMessage('world')];
    const { ctx, statuses } = toolContext(harness, undefined);

    const handler = harness.handlers.get('context_with_system') as ContextHandler;
    const result = handler({ type: 'context_with_system', messages }, ctx);

    expect(result.messages).toEqual(messages);
    expect(statuses).toEqual([{ key: 'context-transactions', text: 'transactions: projection disabled' }]);
  });
});

describe('tool_result handler', () => {
  const begin: TransactionEvent = {
    version: 1,
    kind: 'begin',
    transactionId: asTransactionId('tx'),
    purpose: 'chase the checksum',
    boundaryToolCallId: asToolCallId('begin-call'),
    boundaryEntryId: asEntryId('begin-entry'),
  };

  function toolCallEntries(id: string): SessionEntry[] {
    return [
      assistantEntry(`${id}-call`, [toolCall(id, 'read_file')]),
      messageEntry(`${id}-result`, toolResultMessage(id, 'read_file')),
    ];
  }

  function openBranch(persistedCalls: number): SessionEntry[] {
    const entries = [
      userEntry('before', 'start'),
      ...boundaryEntries('begin-entry', 'transaction_begin', 'begin-call', begin),
    ];
    for (let index = 0; index < persistedCalls; index += 1) entries.push(...toolCallEntries(`call-${index}`));
    return linked(entries);
  }

  function toolResultEvent(toolName = 'read_file'): ToolResultEvent {
    return {
      type: 'tool_result',
      toolName,
      toolCallId: 'call-now',
      input: {},
      content: [{ type: 'text', text: 'file contents' }],
      isError: false,
    };
  }

  function withNudgeEvery<T>(value: string | undefined, fn: () => T): T {
    const previous = process.env.PI_MEMENTO_NUDGE_EVERY;
    if (value === undefined) delete process.env.PI_MEMENTO_NUDGE_EVERY;
    else process.env.PI_MEMENTO_NUDGE_EVERY = value;
    try {
      return fn();
    } finally {
      if (previous === undefined) delete process.env.PI_MEMENTO_NUDGE_EVERY;
      else process.env.PI_MEMENTO_NUDGE_EVERY = previous;
    }
  }

  function deliver(harness: Harness, event = toolResultEvent()) {
    const { ctx } = toolContext(harness, undefined);
    const handler = harness.handlers.get('tool_result') as ToolResultHandler;
    return handler(event, ctx);
  }

  it('returns undefined when no transaction is open', () => {
    const harness = createHarness(
      linked([userEntry('before', 'start'), ...toolCallEntries('call-0'), ...toolCallEntries('call-1')]),
    );

    expect(withNudgeEvery('3', () => deliver(harness))).toBeUndefined();
  });

  it('returns undefined below the threshold', () => {
    const harness = createHarness(openBranch(1));

    expect(withNudgeEvery('3', () => deliver(harness))).toBeUndefined();
  });

  it('appends the nudge to the result at the threshold, naming the purpose', () => {
    // Two persisted results plus the one being delivered reach the threshold.
    const harness = createHarness(openBranch(2));

    const result = withNudgeEvery('3', () => deliver(harness));

    expect(result?.content).toHaveLength(2);
    expect(result?.content[0]).toEqual({ type: 'text', text: 'file contents' });
    expect(result?.content[1]?.text).toContain(
      '[memento] 3 tool calls since the last boundary of transaction "chase the checksum"',
    );
    expect(result?.content[1]?.text).toContain('open a nested transaction_begin now');
    expect(harness.appended).toEqual([]);
  });

  it('nudges every 20 tool calls by default', () => {
    const harness = createHarness(openBranch(19));

    const result = withNudgeEvery(undefined, () => deliver(harness));

    expect(result?.content[1]?.text).toContain('[memento] 20 tool calls');
  });

  it("ignores memento's own tools", () => {
    const harness = createHarness(openBranch(2));

    expect(withNudgeEvery('3', () => deliver(harness, toolResultEvent('context_search')))).toBeUndefined();
    expect(withNudgeEvery('3', () => deliver(harness, toolResultEvent('transaction_status')))).toBeUndefined();
  });

  it('is disabled by PI_MEMENTO_NUDGE_EVERY=0', () => {
    const harness = createHarness(openBranch(2));

    expect(withNudgeEvery('0', () => deliver(harness))).toBeUndefined();
  });
});
