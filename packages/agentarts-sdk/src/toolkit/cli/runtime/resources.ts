/** runtime CLI definitions: parameters/interaction only, calls the operations layer. */
import { Command } from 'commander';
import type { RuntimeClient } from '../../../sdk/service/runtime-client.js';
import * as operations from '../../operations/runtime/index.js';
import { registerOperationCommands } from '../operation-commands.js';
import type { OperationCommand, OperationField } from '../operation-commands.js';

const chatContext: OperationField[] = [
  { key: 'runtimeName', flag: 'runtime-name', kind: 'string', required: true },
  { key: 'sessionId', flag: 'session-id', kind: 'string', required: true },
];
const chatOptions: OperationField = {
  key: 'options',
  flag: 'options',
  kind: 'object',
  required: false,
};
const chatTurnFields: OperationField[] = [
  ...chatContext,
  { key: 'body', flag: 'body', kind: 'object', required: true },
  chatOptions,
];

export const runtimeCommands: OperationCommand[] = [
  {
    name: 'invoke-chat',
    method: 'invokeChat',
    fields: chatTurnFields,
    destructive: false,
    session: false,
    dataEndpoint: true,
    run: (args, options) =>
      operations.invokeChat(args as Parameters<RuntimeClient['invokeChat']>, options),
  },
  {
    name: 'invoke-chat-playground',
    method: 'invokeChatPlayground',
    fields: chatTurnFields,
    destructive: false,
    session: false,
    dataEndpoint: true,
    isErrorResult: (events) => {
      if (!Array.isArray(events) || events.some((frame) => frame.event === 'chat.error'))
        return true;
      return !events.some(
        ({ event, data }) =>
          event === 'chat.final' ||
          event === 'chat.ask_user_question' ||
          (event === 'chat.interrupt_result' &&
            data?.success === true &&
            (data.intent === 'cancel' || data.intent === 'supplement')),
      );
    },
    run: (args, options) =>
      operations.invokeChatPlayground(
        args as Parameters<RuntimeClient['invokeChatPlayground']>,
        options,
      ),
  },
  {
    name: 'invoke-chat-interrupt',
    method: 'invokeChatInterrupt',
    fields: [
      ...chatContext,
      { key: 'body', flag: 'body', kind: 'object', required: false },
      chatOptions,
    ],
    destructive: false,
    session: false,
    dataEndpoint: true,
    run: (args, options) =>
      operations.invokeChatInterrupt(
        args as Parameters<RuntimeClient['invokeChatInterrupt']>,
        options,
      ),
  },
  {
    name: 'show-chat-history',
    method: 'showChatHistory',
    fields: [...chatContext, chatOptions],
    destructive: false,
    session: false,
    dataEndpoint: true,
    run: (args, options) =>
      operations.showChatHistory(args as Parameters<RuntimeClient['showChatHistory']>, options),
  },
  {
    name: 'ping',
    method: 'pingAgent',
    fields: [
      { key: 'port', flag: 'port', kind: 'number', required: false },
      { key: 'host', flag: 'host', kind: 'string', required: false },
      { key: 'timeout', flag: 'timeout', kind: 'number', required: false },
      { key: 'options', flag: 'options', kind: 'object', required: false },
    ],
    destructive: false,
    session: false,
    run: (args) => operations.pingAgent(args as Parameters<typeof operations.pingAgent>[0]),
  },
  {
    name: 'create',
    method: 'createAgent',
    fields: [
      { key: 'name', flag: 'name', kind: 'string', required: true },
      { key: 'options', flag: 'options', kind: 'object', required: false },
    ],
    destructive: false,
    session: false,
    run: (args, options) =>
      operations.createAgent(args as Parameters<RuntimeClient['createAgent']>, options),
  },
  {
    name: 'update',
    method: 'updateAgent',
    fields: [
      { key: 'agentId', flag: 'agent-id', kind: 'string', required: true },
      { key: 'options', flag: 'options', kind: 'object', required: false },
    ],
    destructive: false,
    session: false,
    run: (args, options) =>
      operations.updateAgent(args as Parameters<RuntimeClient['updateAgent']>, options),
  },
  {
    name: 'upsert',
    method: 'createOrUpdateAgent',
    fields: [
      { key: 'agentName', flag: 'agent-name', kind: 'string', required: true },
      { key: 'options', flag: 'options', kind: 'object', required: false },
    ],
    destructive: false,
    session: false,
    run: (args, options) =>
      operations.createOrUpdateAgent(
        args as Parameters<RuntimeClient['createOrUpdateAgent']>,
        options,
      ),
  },
  {
    name: 'list',
    method: 'getAgents',
    fields: [{ key: 'options', flag: 'options', kind: 'object', required: false }],
    destructive: false,
    session: false,
    run: (args, options) =>
      operations.getAgents(args as Parameters<RuntimeClient['getAgents']>, options),
  },
  {
    name: 'get',
    method: 'findAgentByName',
    fields: [{ key: 'agentName', flag: 'agent-name', kind: 'string', required: true }],
    destructive: false,
    session: false,
    run: (args, options) =>
      operations.findAgentByName(args as Parameters<RuntimeClient['findAgentByName']>, options),
  },
  {
    name: 'get-by-id',
    method: 'findAgentById',
    fields: [{ key: 'agentId', flag: 'agent-id', kind: 'string', required: true }],
    destructive: false,
    session: false,
    run: (args, options) =>
      operations.findAgentById(args as Parameters<RuntimeClient['findAgentById']>, options),
  },
  {
    name: 'delete',
    method: 'deleteAgentByName',
    fields: [{ key: 'agentName', flag: 'agent-name', kind: 'string', required: true }],
    destructive: true,
    session: false,
    run: (args, options) =>
      operations.deleteAgentByName(args as Parameters<RuntimeClient['deleteAgentByName']>, options),
  },
  {
    name: 'create-endpoint',
    method: 'createAgentEndpoint',
    fields: [
      { key: 'agentId', flag: 'agent-id', kind: 'string', required: true },
      { key: 'endpointName', flag: 'endpoint-name', kind: 'string', required: true },
      { key: 'options', flag: 'options', kind: 'object', required: false },
    ],
    destructive: false,
    session: false,
    run: (args, options) =>
      operations.createAgentEndpoint(
        args as Parameters<RuntimeClient['createAgentEndpoint']>,
        options,
      ),
  },
  {
    name: 'update-endpoint',
    method: 'updateAgentEndpoint',
    fields: [
      { key: 'agentId', flag: 'agent-id', kind: 'string', required: true },
      { key: 'endpointName', flag: 'endpoint-name', kind: 'string', required: true },
      { key: 'options', flag: 'options', kind: 'object', required: false },
    ],
    destructive: false,
    session: false,
    run: (args, options) =>
      operations.updateAgentEndpoint(
        args as Parameters<RuntimeClient['updateAgentEndpoint']>,
        options,
      ),
  },
  {
    name: 'delete-endpoint',
    method: 'deleteAgentEndpoint',
    fields: [
      { key: 'agentId', flag: 'agent-id', kind: 'string', required: true },
      { key: 'endpointName', flag: 'endpoint-name', kind: 'string', required: true },
    ],
    destructive: true,
    session: false,
    run: (args, options) =>
      operations.deleteAgentEndpoint(
        args as Parameters<RuntimeClient['deleteAgentEndpoint']>,
        options,
      ),
  },
  {
    name: 'get-endpoint',
    method: 'findAgentEndpoint',
    fields: [
      { key: 'agentId', flag: 'agent-id', kind: 'string', required: true },
      { key: 'endpointName', flag: 'endpoint-name', kind: 'string', required: true },
    ],
    destructive: false,
    session: false,
    run: (args, options) =>
      operations.findAgentEndpoint(args as Parameters<RuntimeClient['findAgentEndpoint']>, options),
  },
];

export function registerResourceCommands(command: Command): void {
  registerOperationCommands(command, runtimeCommands, { region: true });
}

export function createResourceCommand(): Command {
  const command = new Command('runtime').description('runtime resource and session management');
  registerResourceCommands(command);
  return command;
}
