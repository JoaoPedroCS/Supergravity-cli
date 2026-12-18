import { isRecord } from "../../src/util/guards.js";

type Check = (value: unknown, path: string) => void;

function requireType(test: (value: unknown) => boolean, expected: string): Check {
  return (value, path) => {
    if (!test(value)) throw new Error(`${path}: expected ${expected}`);
  };
}

const string = requireType((v) => typeof v === "string", "string");
const number = requireType(Number.isFinite, "number");

function optional(check: Check): Check {
  return (value, path) => {
    if (value !== undefined) check(value, path);
  };
}

function arrayOf(check: Check): Check {
  return (value, path) => {
    if (!Array.isArray(value)) throw new Error(`${path}: expected array`);
    value.forEach((item, i) => check(item, `${path}[${i}]`));
  };
}

function fields(shape: Record<string, Check>): Check {
  return (value, path) => {
    if (!isRecord(value)) throw new Error(`${path}: expected object`);
    for (const [key, check] of Object.entries(shape)) check(value[key], `${path}.${key}`);
  };
}

const models = fields({
  currentModelId: string,
  availableModels: arrayOf(fields({ modelId: string, name: string })),
});
const configOptions = arrayOf(fields({ id: string, currentValue: string }));
const settings = {
  models: optional(models),
  modes: optional(fields({ currentModeId: string, availableModes: arrayOf(fields({ id: string, name: string })) })),
  configOptions: optional(configOptions),
};
const setup = fields({ sessionId: string, ...settings });
const restore = fields({ sessionId: optional(string), ...settings });
const object = fields({});
const initialize = fields({
  protocolVersion: number,
  agentCapabilities: optional(object),
  agentInfo: optional(fields({ name: string, version: string })),
  authMethods: optional(arrayOf(fields({ id: string, name: string }))),
});
const tool = fields({ toolCallId: string, status: optional(string), title: optional(string), name: optional(string) });

const toolUpdate: Check = (value, path) => {
  tool(value, path);
  if (isRecord(value) && value.sessionUpdate === "tool_call") string(value.title, `${path}.title`);
};

const update: Check = (value, path) => {
  if (!isRecord(value)) throw new Error(`${path}: expected object`);
  string(value.sessionUpdate, `${path}.sessionUpdate`);
  switch (value.sessionUpdate) {
    case "tool_call":
    case "tool_call_update":
      toolUpdate(value, path);
      break;
    case "agent_message_chunk":
    case "agent_thought_chunk":
    case "user_message_chunk":
      fields({ content: fields({ type: string }) })(value, path);
      if (isRecord(value.content) && value.content.type === "text") string(value.content.text, `${path}.content.text`);
      break;
    case "available_commands_update":
      fields({ availableCommands: arrayOf(fields({ name: string, description: string })) })(value, path);
      break;
    case "usage_update":
      fields({ used: number, size: number })(value, path);
      break;
    case "current_mode_update":
      string(value.currentModeId ?? value.modeId, `${path}.currentModeId`);
      break;
    case "config_option_update":
      if ("configOptions" in value) configOptions(value.configOptions, `${path}.configOptions`);
      else fields({ configId: string, value: string })(value, path);
      break;
  }
};

const notification = fields({ sessionId: string, update });
const replies = new Map<string, Check>([
  ["initialize", initialize],
  ["session/new", setup],
  ["session/fork", setup],
  ["session/load", restore],
  ["session/resume", restore],
  ["session/prompt", fields({ stopReason: string })],
  ["session/list", fields({ sessions: arrayOf(fields({ sessionId: string, cwd: string })) })],
  ["session/set_config_option", fields({ configOptions: optional(configOptions) })],
  ["session/update", notification],
]);

export function checkAgyPayload(method: string, payload: unknown): void {
  (replies.get(method) ?? object)(payload, method);
}

const envelopes = arrayOf(
  fields({
    jsonrpc: requireType((v) => v === "2.0", "2.0"),
    method: requireType((v) => v === "session/update", "session/update"),
    params: notification,
  }),
);
const tools = arrayOf((value, path) => {
  fields({ sessionUpdate: requireType((v) => v === "tool_call" || v === "tool_call_update", "tool call") })(
    value,
    path,
  );
  toolUpdate(value, path);
});
const toolCapture = fields({ updates: tools });

export const agyFixtures = {
  "fork-and-resume.json": fields({
    initialize,
    forkResponse: setup,
    forkLoadResponse: restore,
    forkLoadUpdates: envelopes,
    resumeResponse: restore,
  }),
  "load-after-external-turn.json": fields({ updates: envelopes }),
  "models-baseline-1.5.25.synthetic.json": fields({
    _synthetic: requireType((v) => v === true, "true"),
    agyVersion: string,
    models,
    configOptions,
  }),
  "subagent-tool-calls.json": toolCapture,
  "swarm-live.json": toolCapture,
  "task-steps-live.json": fields({ updates: tools, replayUpdates: tools }),
  "tool-calls-1.5.25.json": toolCapture,
};
