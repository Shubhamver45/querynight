import {
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
} from '@future-agi/omega-core/framework';

const ANY_OBJECT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
};

/**
 * Creates a real, executable 7-stage QueryNight OmegaWorkflow compiled with
 * `defineWorkflow` + `@future-agi/omega-core/framework` `toolStep`s:
 *   input -> watcher -> doctor -> fixer -> prover -> sonar_validation -> draft_pr -> morning_report -> output
 *
 * Every handler supplied via `handlers` executes inside Omega's `AgentWorkflowRunner`
 * with synchronous checkpointing (`FileWorkflowRunStore` + `createWorkflowCheckpointer`)
 * so completed steps never repeat after crash recovery.
 */
export function createCycleWorkflow(handlers = {}) {
  const noop = (name) => async (args) => ({ skipped: true, step: name, args });

  const makeTool = (name, description, fn, { readOnly = false, idempotent = true } = {}) =>
    tool({
      name,
      description,
      inputSchema: ANY_OBJECT_SCHEMA,
      annotations: {
        readOnly,
        idempotent,
        destructive: false,
      },
      execute: async (args) => (fn ? fn(args) : noop(name)(args)),
    });

  const watcherTool = makeTool(
    'querynight_watcher',
    'Measure SQL query median timings in read-only mode with warm-up runs and detect slow queries.',
    handlers.watcher,
    { readOnly: true, idempotent: true },
  );

  const doctorTool = makeTool(
    'querynight_doctor',
    'Inspect MySQL table schemas, existing indexes, and EXPLAIN plans without mutating the database.',
    handlers.doctor,
    { readOnly: true, idempotent: true },
  );

  const fixerTool = makeTool(
    'querynight_fixer',
    'Run Tirion in isolated git worktrees to optimize slow queries and generate index + rollback migrations.',
    handlers.fixer,
    { readOnly: false, idempotent: true },
  );

  const proverTool = makeTool(
    'querynight_prover',
    'Clone production database to isolated test DB, validate exact row equivalence, NULL/ORDER safety, rollback SQL, and >=2x speedup.',
    handlers.prover,
    { readOnly: false, idempotent: true },
  );

  const sonarTool = makeTool(
    'querynight_sonar_validation',
    'Query SonarCloud analysis & PR checks against exact commit SHA and coordinate bounded retries.',
    handlers.sonarValidation,
    { readOnly: true, idempotent: true },
  );

  const prTool = makeTool(
    'querynight_draft_pr',
    'Open or reuse non-duplicate draft GitHub PR once proof and quality checks pass; never auto-merge.',
    handlers.draftPr,
    { readOnly: false, idempotent: true },
  );

  const reportTool = makeTool(
    'querynight_morning_report',
    'Synthesize persisted overnight telemetry into morning-report.md, JSON, and HTML.',
    handlers.morningReport,
    { readOnly: false, idempotent: true },
  );

  return defineWorkflow({
    id: 'querynight-cycle-v2',
    name: 'QueryNight Durable Cycle Pipeline',
    version: '2.0.0',
    description:
      '7-step durable workflow connecting Watcher, Doctor, Fixer (Tirion), Prover, SonarQube Validation, Draft PR, and Morning Report.',
    steps: [
      inputStep('input'),
      toolStep('watcher', watcherTool, {
        label: 'Watcher Step',
        arguments: {
          runId: '{{input.runId}}',
          cycleId: '{{input.cycleId}}',
        },
      }),
      toolStep('doctor', doctorTool, {
        label: 'Doctor Step',
        arguments: {
          runId: '{{input.runId}}',
          cycleId: '{{input.cycleId}}',
          watcher: '{{nodes.watcher.content}}',
        },
      }),
      toolStep('fixer', fixerTool, {
        label: 'Fixer Step',
        arguments: {
          runId: '{{input.runId}}',
          cycleId: '{{input.cycleId}}',
          watcher: '{{nodes.watcher.content}}',
          doctor: '{{nodes.doctor.content}}',
        },
      }),
      toolStep('prover', proverTool, {
        label: 'Prover Step',
        arguments: {
          runId: '{{input.runId}}',
          cycleId: '{{input.cycleId}}',
          watcher: '{{nodes.watcher.content}}',
          fixer: '{{nodes.fixer.content}}',
        },
      }),
      toolStep('sonar_validation', sonarTool, {
        label: 'SonarQube Validation Step',
        arguments: {
          runId: '{{input.runId}}',
          cycleId: '{{input.cycleId}}',
          fixer: '{{nodes.fixer.content}}',
          prover: '{{nodes.prover.content}}',
        },
      }),
      toolStep('draft_pr', prTool, {
        label: 'Draft PR Step',
        arguments: {
          runId: '{{input.runId}}',
          cycleId: '{{input.cycleId}}',
          prover: '{{nodes.prover.content}}',
          sonar: '{{nodes.sonar_validation.content}}',
        },
      }),
      toolStep('morning_report', reportTool, {
        label: 'Morning Report Step',
        arguments: {
          runId: '{{input.runId}}',
          cycleId: '{{input.cycleId}}',
          watcher: '{{nodes.watcher.content}}',
          prover: '{{nodes.prover.content}}',
          sonar: '{{nodes.sonar_validation.content}}',
          draftPr: '{{nodes.draft_pr.content}}',
        },
      }),
      outputStep('output', {
        inputFrom: 'nodes.morning_report.content',
      }),
    ],
  });
}
