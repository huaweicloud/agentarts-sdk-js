import { randomUUID } from 'node:crypto';
import {
  RuntimeClient,
  type A2aSendParams,
  type RunAgentInput,
} from '@huaweicloud/agentarts-sdk/sdk/service';

const runtime = process.env.AGENTARTS_RUNTIME_NAME;
const dataEndpoint = process.env.AGENTARTS_RUNTIME_DATA_ENDPOINT;
const accessToken = process.env.AGENTARTS_PROTOCOL_TOKEN;
if (!runtime || !dataEndpoint || !accessToken) {
  throw new Error(
    'Set AGENTARTS_RUNTIME_NAME, AGENTARTS_RUNTIME_DATA_ENDPOINT and AGENTARTS_PROTOCOL_TOKEN',
  );
}
const client = new RuntimeClient({ dataEndpoint, accessToken });
const sessionId = randomUUID();
const options = { endpoint: process.env.AGENTARTS_ENDPOINT_NAME };

switch (process.argv[2]) {
  case 'a2a':
  case 'rest': {
    const binding = process.argv[2] === 'rest' ? 'HTTP+JSON' : 'JSONRPC';
    const card = await client.getA2aAgentCard(runtime, sessionId, options);
    console.log(card.name, card.version);
    const params: A2aSendParams = {
      message: { messageId: randomUUID(), role: 'ROLE_USER', parts: [{ text: 'Hello' }] },
    };
    const reply = await client.invokeA2a(
      runtime,
      sessionId,
      { method: 'SendMessage', params },
      {
        ...options,
        binding,
      },
    );
    if (reply.task) {
      const task = await client.invokeA2a(
        runtime,
        sessionId,
        {
          method: 'GetTask',
          params: { id: reply.task.id },
        },
        { ...options, binding },
      );
      console.log(task.id, task.status.state);
    } else {
      console.log(reply.message.parts);
    }
    break;
  }
  case 'agui': {
    const input: RunAgentInput = {
      threadId: randomUUID(),
      runId: randomUUID(),
      messages: [{ id: randomUUID(), role: 'user', content: 'Hello' }],
      tools: [],
      context: [],
    };
    const events = await client.invokeAgui(runtime, sessionId, input, options);
    for await (const event of events) {
      if (event.type === 'TEXT_MESSAGE_CONTENT') process.stdout.write(event.delta);
      if (event.type === 'TOOL_CALL_START') console.log('Tool requested', event.toolCallName);
      if (event.type === 'RUN_FINISHED') console.log('Finished', event.runId);
      if (event.type === 'RUN_ERROR') throw new Error(event.message);
    }
    break;
  }
  default:
    throw new Error('Choose a2a, rest or agui');
}
