export const moduleConfig = {
  "manifestVersion": 1,
  "version": "0.1.0",
  "provides": {
    "provider": "1.0.0"
  },
  "requires": {
    "kernel.agent": "^1.0.0",
    "kernel.lifecycle": "^1.1.0"
  },
  "name": "direct",
  "description": "Chat with an OpenAI-compatible model API without a local agent executable.",
  "entry": "index.ts",
  "register": true,
  "keepAlive": true,
  "effects": [
    "network"
  ],
  "uses": [
    "agent.register",
    "secrets.get",
    "runtime-callback.event"
  ],
  "secrets": [
    "direct_model_api"
  ],
  "tools": [
    {
      "name": "settings",
      "description": "Inspect, validate or test the model connection",
      "visibility": [
        "owner"
      ],
      "agentCallable": false,
      "parameters": {
        "type": "object",
        "properties": {
          "action": {
            "type": "string",
            "enum": ["read", "validate", "test-connection"]
          },
          "input": {
            "type": "object",
            "properties": {},
            "additionalProperties": true
          }
        },
        "required": [
          "action"
        ]
      },
      "output": {}
    },
    {
      "name": "health",
      "contract": "provider",
      "description": "Check model settings and credentials",
      "visibility": [
        "kernel"
      ],
      "readOnly": true,
      "parameters": {
        "type": "object",
        "properties": {},
        "required": []
      },
      "output": {}
    },
    {
      "name": "inspect",
      "contract": "provider",
      "description": "List the configured model",
      "visibility": [
        "kernel"
      ],
      "readOnly": true,
      "parameters": {
        "type": "object",
        "properties": {
          "query": {
            "type": "string"
          },
          "version": {
            "type": "number"
          },
          "args": {
            "type": "object",
            "properties": {},
            "additionalProperties": true
          },
          "configurationRevision": {
            "type": "string"
          },
          "operationId": {
            "type": "string"
          }
        },
        "required": [
          "query",
          "version"
        ]
      },
      "output": {}
    },
    {
      "name": "start",
      "contract": "provider",
      "description": "Start a model conversation turn",
      "visibility": [
        "kernel"
      ],
      "parameters": {
        "type": "object",
        "properties": {
          "operationId": {
            "type": "string"
          },
          "runId": {
            "type": "string"
          },
          "token": {
            "type": "string"
          },
          "lane": {
            "type": "string"
          },
          "cwd": {
            "type": "string"
          },
          "sessionDir": {
            "type": "string"
          },
          "prompt": {
            "type": "string"
          },
          "systemPrompt": {
            "type": "string"
          },
          "resources": {
            "type": "string"
          },
          "model": {
            "type": "string"
          },
          "configurationRevision": {
            "type": "string"
          },
          "callbacks": {
            "type": "string"
          },
          "sessionId": {
            "type": [
              "string",
              "null"
            ]
          },
          "deadline": {
            "type": [
              "string",
              "null"
            ]
          },
          "providerOptions": {
            "type": "object",
            "properties": {},
            "additionalProperties": true
          },
          "images": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {},
              "additionalProperties": true
            }
          },
          "extraTools": {
            "type": "array",
            "items": {
              "type": "string"
            }
          },
          "searchTools": {
            "type": "boolean"
          },
          "tools": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {},
              "additionalProperties": true
            }
          },
          "hostPaths": {
            "type": "array",
            "items": {
              "type": "string"
            }
          },
          "content": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {},
              "additionalProperties": true
            }
          }
        },
        "required": [
          "operationId",
          "sessionDir",
          "prompt",
          "systemPrompt",
          "callbacks",
          "deadline"
        ]
      },
      "output": {}
    },
    {
      "name": "status",
      "contract": "provider",
      "description": "Read the conversation turn outcome",
      "visibility": [
        "kernel"
      ],
      "readOnly": true,
      "parameters": {
        "type": "object",
        "properties": {
          "operationId": {
            "type": "string"
          }
        },
        "required": [
          "operationId"
        ]
      },
      "output": {}
    },
    {
      "name": "inject",
      "contract": "provider",
      "description": "Report that this provider does not support in-flight messages",
      "visibility": [
        "kernel"
      ],
      "parameters": {
        "type": "object",
        "properties": {
          "operationId": {
            "type": "string"
          },
          "message": {
            "type": "string"
          },
          "images": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {},
              "additionalProperties": true
            }
          }
        },
        "required": [
          "operationId"
        ]
      },
      "output": {}
    },
    {
      "name": "abort",
      "contract": "provider",
      "description": "Stop an in-flight model request",
      "visibility": [
        "kernel"
      ],
      "parameters": {
        "type": "object",
        "properties": {
          "operationId": {
            "type": "string"
          }
        },
        "required": [
          "operationId"
        ]
      },
      "output": {}
    },
    {
      "name": "release",
      "contract": "provider",
      "description": "Acknowledge a settled model request",
      "visibility": [
        "kernel"
      ],
      "parameters": {
        "type": "object",
        "properties": {
          "operationId": {
            "type": "string"
          }
        },
        "required": [
          "operationId"
        ]
      },
      "output": {}
    },
    {
      "name": "transcript",
      "contract": "provider",
      "description": "Read recent assistant replies",
      "visibility": [
        "kernel"
      ],
      "readOnly": true,
      "parameters": {
        "type": "object",
        "properties": {
          "sessionDir": {
            "type": "string"
          },
          "limit": {
            "type": "number"
          },
          "runId": {
            "type": "string"
          }
        },
        "required": [
          "sessionDir",
          "limit"
        ]
      },
      "output": {}
    }
  ],
  "metadata": {
    "schema": 1,
    "title": "Direct",
    "titleZh": "直连模型",
    "description": "直连兼容 OpenAI 的模型 API。",
    "descriptionEn": "Connect directly to an OpenAI-compatible model API.",
    "category": "Providers",
    "categoryZh": "执行提供方",
    "icon": "zap"
  }
};
