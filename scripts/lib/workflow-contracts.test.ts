import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseYamlSafe } from '../yaml-safe.mjs';

interface WorkflowInput {
  description?: string;
  type?: string;
  required?: boolean;
  default?: string | boolean;
  options?: string[];
}

interface WorkflowStep {
  id?: string;
  name?: string;
  uses?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
  run?: string;
}

interface WorkflowJob {
  if?: string;
  permissions?: Record<string, string>;
  concurrency?: {
    group?: string;
    'cancel-in-progress'?: boolean;
  };
  env?: Record<string, string>;
  steps?: WorkflowStep[];
}

interface WorkflowTriggers {
  issues?: { types?: string[] };
  workflow_dispatch?: {
    inputs?: Record<string, WorkflowInput>;
  } | null;
  workflow_run?: {
    workflows?: string[];
    types?: string[];
  };
  [key: string]: unknown;
}

interface WorkflowDoc {
  on?: WorkflowTriggers;
  true?: WorkflowTriggers;
  concurrency?: {
    group?: string;
    'cancel-in-progress'?: boolean;
  };
  jobs: Record<string, WorkflowJob>;
}

function loadWorkflow(name: string): WorkflowDoc {
  const raw = readFileSync(`.github/workflows/${name}`, 'utf8');
  return parseYamlSafe(raw) as WorkflowDoc;
}

function getTriggers(wf: WorkflowDoc): WorkflowTriggers {
  const triggers = wf.on ?? wf.true;
  if (!triggers || typeof triggers !== 'object') {
    throw new Error('Workflow trigger definition (on:) is missing');
  }
  return triggers;
}

function ghaExpr(expression: string): string {
  return `\${{ ${expression} }}`;
}

describe('workflow contracts', () => {
  it('deploy workflows upload and download artifacts via non-hidden directories and pass BUNDLE_DIR', () => {
    const workflows = [
      { file: 'deploy-production.yml', deployStepId: 'deploy' },
      { file: 'deploy-production-manual.yml', deployStepId: 'execute' },
    ];
    expect(workflows.length).toBe(2);

    for (const { file, deployStepId } of workflows) {
      const wf = loadWorkflow(file);
      const buildSteps = wf.jobs['verify-and-build'].steps ?? [];
      const manifestStep = buildSteps.find((s) => s.id === 'manifest');
      expect(manifestStep).toBeDefined();
      expect(manifestStep?.env?.MANIFEST_OUT).toBe(
        'deploy-artifact/deploy-manifest.json',
      );
      expect(manifestStep?.run).toContain('mkdir -p deploy-artifact');
      expect(manifestStep?.run).toContain(
        'cp -R .target/dist deploy-artifact/dist',
      );

      const uploadStep = buildSteps.find(
        (s) =>
          typeof s.uses === 'string' &&
          s.uses.startsWith('actions/upload-artifact@'),
      );
      expect(uploadStep).toBeDefined();
      const uploadPath = String(uploadStep?.with?.path ?? '');
      expect(uploadPath).toBe('deploy-artifact');
      expect(uploadPath.startsWith('.')).toBe(false);

      const deploySteps = wf.jobs.deploy.steps ?? [];
      const downloadStep = deploySteps.find(
        (s) =>
          typeof s.uses === 'string' &&
          s.uses.startsWith('actions/download-artifact@'),
      );
      expect(downloadStep).toBeDefined();
      expect(downloadStep?.with?.path).toBe('deploy-bundle');

      const runStep = deploySteps.find((s) => s.id === deployStepId);
      expect(runStep).toBeDefined();
      expect(runStep?.env?.BUNDLE_DIR).toBe('deploy-bundle');
    }
  });

  it('deploy-production-manual.yml accepts target_deployment_id for single-target reconcile and passes SITE_URL to rollback', () => {
    const wf = loadWorkflow('deploy-production-manual.yml');
    const triggers = getTriggers(wf);
    const targetInput =
      triggers.workflow_dispatch?.inputs?.target_deployment_id;
    expect(targetInput).toBeDefined();
    expect(targetInput?.type).toBe('string');
    expect(targetInput?.required).toBe(false);
    expect(targetInput?.default).toBe('');

    const executeStep = (wf.jobs.deploy.steps ?? []).find(
      (s) => s.id === 'execute',
    );
    expect(executeStep).toBeDefined();
    expect(executeStep?.env?.TARGET_DEPLOYMENT_ID).toBe(
      ghaExpr('inputs.target_deployment_id'),
    );
    expect(executeStep?.env?.SITE_URL).toBe(ghaExpr('vars.SITE_URL'));
  });

  it('dependabot-auto-merge.yml grants actions: read and supports emergency-stop dispatch mode', () => {
    const wf = loadWorkflow('dependabot-auto-merge.yml');
    const triggers = getTriggers(wf);
    const modeInput = triggers.workflow_dispatch?.inputs?.mode;
    const prInput = triggers.workflow_dispatch?.inputs?.pr_number;

    expect(wf.jobs['auto-merge'].permissions?.actions).toBe('read');
    expect(modeInput?.type).toBe('choice');
    expect(modeInput?.default).toBe('evaluate');
    expect(modeInput?.options).toEqual(['evaluate', 'emergency-stop']);
    expect(prInput?.required).toBe(false);

    expect(wf.concurrency?.group).toContain(
      'dependabot-auto-merge-emergency-stop',
    );
    expect(wf.concurrency?.group).toContain('dependabot-auto-merge-pr-');

    const runStep = (wf.jobs['auto-merge'].steps ?? []).find(
      (s) =>
        typeof s.run === 'string' &&
        s.run.includes('dependabot-auto-merge.mjs'),
    );
    expect(runStep).toBeDefined();
    expect(runStep?.env?.DEPENDABOT_MODE).toBe(
      ghaExpr("inputs.mode || 'evaluate'"),
    );
  });

  it('verify-and-build jobs request actions: read to inspect same-repo evidence runs', () => {
    const files = ['deploy-production.yml', 'deploy-production-manual.yml'];
    expect(files.length).toBe(2);

    for (const file of files) {
      const wf = loadWorkflow(file);
      expect(wf.jobs['verify-and-build'].permissions?.actions).toBe('read');
    }
  });

  it('release-hold-status.yml re-checks stop confirmation on workflow_run completion and workflow_dispatch', () => {
    const wf = loadWorkflow('release-hold-status.yml');
    const triggers = getTriggers(wf);

    expect('workflow_dispatch' in triggers).toBe(true);
    expect(triggers.workflow_run).toEqual({
      workflows: ['Deploy Production', 'Deploy Production (Manual Operations)'],
      types: ['completed'],
    });

    const reportIf = String(wf.jobs.report.if ?? '');
    expect(reportIf).toContain("github.event_name == 'workflow_run'");
    expect(reportIf).toContain("github.event_name == 'workflow_dispatch'");
    expect(reportIf).toContain("github.event_name == 'issues'");

    const reportStep = (wf.jobs.report.steps ?? []).find(
      (s) => typeof s.run === 'string' && s.run.includes('hold-status'),
    );
    expect(reportStep).toBeDefined();
    expect(reportStep?.env?.HOLD_STATUS_TRIGGER).toBe(
      ghaExpr('github.event_name'),
    );
  });

  it('pr-verification.yml routes explicit pr_number dispatch under per-PR concurrency', () => {
    const wf = loadWorkflow('pr-verification.yml');
    const checkPr = wf.jobs['check-pr'];
    const checkAll = wf.jobs['check-all'];
    const checkPrIf = String(checkPr.if ?? '');
    const checkAllIf = String(checkAll.if ?? '');
    const prNumberExpr = ghaExpr(
      'github.event.pull_request.number || github.event.issue.number || inputs.pr_number',
    );

    expect(checkPrIf).toContain("github.event_name == 'workflow_dispatch'");
    expect(checkPrIf).toContain("inputs.pr_number != ''");
    expect(checkPr.concurrency?.group).toBe(
      `pr-verification-pr-${prNumberExpr}`,
    );
    expect(checkPr.env?.PR_NUMBER).toBe(prNumberExpr);

    expect(checkAllIf).toContain("github.event_name == 'push'");
    expect(checkAllIf).toContain("github.event_name == 'schedule'");
    expect(checkAllIf).toContain("inputs.pr_number == ''");
  });
});
