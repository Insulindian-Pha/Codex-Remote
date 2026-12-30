'use strict'

const ORCHESTRATION_TOOL_NAMES = new Set([
  'agent_spawn',
  'agent_wait',
  'agent_message',
  'agent_stop',
  'agent_review',
  'agent_board_read',
  'agent_board_post',
])

function isOrchestrationTool(name) {
  return ORCHESTRATION_TOOL_NAMES.has(name)
}

function buildOrchestrationTools() {
  return [
    {
      name: 'agent_spawn',
      description:
        'Spawn a child agent (Codex or AGY) to work in parallel on a focused subtask. Returns immediately with agentId so you can spawn multiple agents and later join with agent_wait.',
      inputSchema: {
        type: 'object',
        properties: {
          role: {
            type: 'string',
            description:
              'Short role label such as researcher, coder, reviewer, tester, designer.',
          },
          task: {
            type: 'string',
            description:
              'Clear, self-contained task prompt with acceptance criteria and expected deliverable.',
          },
          provider: {
            type: 'string',
            enum: ['same', 'other', 'codex', 'agy'],
            description:
              'Engine for the child agent: "same" (default), "other" (cross-engine: Codex<->AGY), "codex", or "agy".',
          },
          isolation: {
            type: 'string',
            enum: ['shared', 'worktree'],
            description:
              'Workspace isolation: "shared" (default, parent checkout protected by file-level write locks) or "worktree" (new isolated Git worktree branch from HEAD).',
          },
          runtimeMode: {
            type: 'string',
            enum: ['inherit', 'ask', 'auto', 'full', 'approval-required', 'auto-accept-edits', 'full-access'],
            description:
              'Permission mode for the child agent: "inherit" (default, same as parent), "ask"/"approval-required" (pause for human approval on writes and commands), "auto"/"auto-accept-edits" (auto writes, ask on commands), or "full"/"full-access". Narrow modes pause for human approval, not read-only. Requesting a mode above parent is rejected.',
          },
          model: {
            type: 'string',
            description:
              'Optional model id override. Omit (recommended) to use the target provider configured default model; never guess model names for another provider.',
          },
          effort: {
            type: 'string',
            description: 'Optional reasoning effort override (e.g. low, medium, high).',
          },
          title: {
            type: 'string',
            description: 'Optional short display title for the child task.',
          },
          files: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional list of relative file paths to highlight for the child agent.',
          },
        },
        required: ['role', 'task'],
        additionalProperties: false,
      },
    },
    {
      name: 'agent_wait',
      description:
        'Wait for one or more spawned child agents to finish and collect their summaries, modified files, and status. Releases your concurrency slot while waiting to prevent deadlocks.',
      inputSchema: {
        type: 'object',
        properties: {
          agentIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Array of child agentIds returned by agent_spawn.',
          },
          waitMode: {
            type: 'string',
            enum: ['all', 'any'],
            description: 'Wait for "all" (default) or "any" of the listed agents to complete.',
          },
          timeoutSec: {
            type: 'number',
            description: 'Optional timeout in seconds (default 600, max 1800).',
          },
        },
        required: ['agentIds'],
        additionalProperties: false,
      },
    },
    {
      name: 'agent_message',
      description:
        'Send follow-up instructions to an existing child agent, reusing its conversation context instead of starting over.',
      inputSchema: {
        type: 'object',
        properties: {
          agentId: {
            type: 'string',
            description: 'Target child agentId.',
          },
          message: {
            type: 'string',
            description: 'Follow-up instruction or correction for the child agent.',
          },
        },
        required: ['agentId', 'message'],
        additionalProperties: false,
      },
    },
    {
      name: 'agent_stop',
      description:
        'Stop a running or queued child agent (and any of its nested children).',
      inputSchema: {
        type: 'object',
        properties: {
          agentId: {
            type: 'string',
            description: 'Target child agentId to stop.',
          },
        },
        required: ['agentId'],
        additionalProperties: false,
      },
    },
    {
      name: 'agent_review',
      description:
        'Run an automated cross-engine adversarial code review (e.g. Codex code reviewed by AGY, or AGY code reviewed by Codex) in readonly mode on the current workspace or a child agent worktree.',
      inputSchema: {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            description:
              'Target to review: "current" (default, parent workspace) or a child agentId.',
          },
          reviewer: {
            type: 'string',
            enum: ['other', 'codex', 'agy'],
            description: 'Reviewer engine (default "other" = opposite engine).',
          },
          focus: {
            type: 'string',
            description:
              'Optional review focus (e.g. security, concurrency, edge cases, API compatibility).',
          },
        },
        required: [],
        additionalProperties: false,
      },
    },
    {
      name: 'agent_board_read',
      description:
        'Read shared blackboard entries (interface contracts, research findings, decisions, file claims) for this orchestration group.',
      inputSchema: {
        type: 'object',
        properties: {
          category: {
            type: 'string',
            enum: ['contract', 'finding', 'decision', 'file_claim', 'note'],
            description: 'Optional category filter.',
          },
        },
        required: [],
        additionalProperties: false,
      },
    },
    {
      name: 'agent_board_post',
      description:
        'Post a shared contract, finding, architectural decision, or file ownership claim to the orchestration blackboard so sibling agents stay aligned.',
      inputSchema: {
        type: 'object',
        properties: {
          category: {
            type: 'string',
            enum: ['contract', 'finding', 'decision', 'file_claim', 'note'],
            description: 'Entry category.',
          },
          key: {
            type: 'string',
            description: 'Short unique key (e.g. "api/auth-schema" or "file/src/app.js").',
          },
          content: {
            type: 'string',
            description: 'Concise content to share with sibling agents.',
          },
        },
        required: ['category', 'key', 'content'],
        additionalProperties: false,
      },
    },
  ]
}

function buildOrchestrationInstructions() {
  return (
    'Multi-agent orchestration tools are available: agent_spawn, agent_wait, agent_message, agent_stop, agent_review, agent_board_read, agent_board_post. ' +
    'For complex tasks that benefit from parallel exploration, independent module implementation, or cross-engine adversarial review (Codex <-> AGY), you may spawn focused child agents with agent_spawn, coordinate via agent_board_post/read, and collect results with agent_wait. ' +
    'Use isolation: "shared" (default, same workspace protected by file locks) or "worktree" (isolated Git worktree branch). ' +
    'Omit runtimeMode (defaults to "inherit") unless you want a narrower supervised child ("ask" / "auto"); narrow modes pause for human approval rather than blocking shell commands, and requesting a runtimeMode above your own is rejected. ' +
    'Ordinary single-file or simple tasks do not need subagents.'
  )
}

module.exports = {
  ORCHESTRATION_TOOL_NAMES,
  isOrchestrationTool,
  buildOrchestrationTools,
  buildOrchestrationInstructions,
}
