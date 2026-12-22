import { defineWorkflow, inputStep, outputStep, toolStep } from '@future-agi/omega-core';

// A per-cycle pipeline graph with named steps. Tool implementations are supplied
// by the caller (in src/night.js) under tool names: watcher, doctor, fixer, prover, pr.
export function createCycleWorkflow() {
  const workflow = defineWorkflow({
    id: 'querynight-cycle',
    name: 'QueryNight per-cycle pipeline',
    steps: [
      inputStep('input'),
      toolStep('watcher', 'watcher', {
        arguments: { runId: '{{input.runId}}', cycleId: '{{input.cycleId}}' },
      }),
      toolStep('doctor', 'doctor', {
        arguments: { runId: '{{input.runId}}', cycleId: '{{input.cycleId}}' },
      }),
      toolStep('fixer', 'fixer', {
        arguments: { runId: '{{input.runId}}', cycleId: '{{input.cycleId}}' },
      }),
      toolStep('prover', 'prover', {
        arguments: {
          runId: '{{input.runId}}',
          cycleId: '{{input.cycleId}}',
          fromFixer: '{{nodes.fixer.content}}',
        },
      }),
      toolStep('pr', 'pr', {
        arguments: {
          runId: '{{input.runId}}',
          cycleId: '{{input.cycleId}}',
          fromProver: '{{nodes.prover.content}}',
        },
      }),
      outputStep('output', { inputFrom: '{{nodes.pr.content}}' }),
    ],
  });

  return workflow; // OmegaWorkflow
}
